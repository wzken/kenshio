import fs from 'node:fs';
import path from 'node:path';
import type { Context, LifecycleService, MessageTarget } from '../contracts.ts';

export interface RebootTicket {
  at: string;
  exitCode: 42 | 43;
  reason?: string;
  replyTo?: MessageTarget;
}

export interface LifecyclePluginConfig {
  dataDir?: string;
  safeMode?: boolean;
  shutdownTimeoutMs?: number;
  registerSignalHandlers?: boolean;
  exitFn?: (code: number) => never;
  ticketMaxAgeMs?: number;
  ticketRetryIntervalMs?: number;
  ticketMaxRetries?: number;
  now?: () => number;
}

export const name = 'lifecycle';
export const provide = 'lifecycle';
export const inject: string[] = [];

const DEFAULT_TICKET_MAX_AGE_MS = 10 * 60 * 1000;
const DEFAULT_TICKET_RETRY_INTERVAL_MS = 2_000;
const DEFAULT_TICKET_MAX_RETRIES = 15;
const MAX_TICKET_RETRY_DELAY_MS = 15_000;

function writeJsonAtomic(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function removeTicketFile(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore if already removed.
  }
}

function readTicket(filePath: string): RebootTicket | null {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') return null;
    const exitCode = raw.exitCode === 43 ? 43 : 42;
    const replyTo =
      raw.replyTo &&
      typeof raw.replyTo === 'object' &&
      typeof (raw.replyTo as Record<string, unknown>).platform === 'string' &&
      typeof (raw.replyTo as Record<string, unknown>).sessionId === 'string'
        ? {
            platform: (raw.replyTo as Record<string, unknown>).platform as string,
            sessionId: (raw.replyTo as Record<string, unknown>).sessionId as string,
          }
        : undefined;
    return {
      at: typeof raw.at === 'string' ? raw.at : new Date().toISOString(),
      exitCode,
      reason: typeof raw.reason === 'string' ? raw.reason : undefined,
      replyTo,
    };
  } catch {
    return null;
  }
}

export function apply(ctx: Context, config: LifecyclePluginConfig = {}) {
  const rootDir = process.env.KENSHIO_ROOT_DIR ?? process.cwd();
  const dataDir = config.dataDir ?? path.join(rootDir, 'data');
  const ticketPath = path.join(dataDir, 'reboot-ticket.json');
  const safeMode = config.safeMode ?? process.env.KENSHIO_SAFE_MODE === '1';
  const shutdownTimeoutMs = config.shutdownTimeoutMs ?? 10_000;
  const exitFn = config.exitFn ?? ((code: number) => process.exit(code));
  const registerSignalHandlers = config.registerSignalHandlers ?? true;
  const ticketMaxAgeMs = config.ticketMaxAgeMs ?? DEFAULT_TICKET_MAX_AGE_MS;
  const ticketRetryIntervalMs = Math.max(
    1,
    config.ticketRetryIntervalMs ?? DEFAULT_TICKET_RETRY_INTERVAL_MS,
  );
  const ticketMaxRetries = Math.max(1, Math.floor(config.ticketMaxRetries ?? DEFAULT_TICKET_MAX_RETRIES));
  const nowFn = config.now ?? (() => Date.now());

  let shutdownPromise: Promise<never> | undefined;

  async function runShutdownHooks(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const callbacks = ctx.events.dispatch('parallel', ['bot/before-shutdown']);
      if (callbacks.length === 0) return;
      const allHooks = Promise.allSettled(
        callbacks.map((cb) =>
          Promise.resolve()
            .then(() => cb())
            .catch((err) => {
              console.error('[lifecycle] bot/before-shutdown hook error:', err);
              throw err;
            }),
        ),
      );
      await Promise.race([
        allHooks,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, shutdownTimeoutMs);
          timer.unref();
        }),
      ]);
    } catch (err) {
      console.error('[lifecycle] runShutdownHooks error:', err);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function disposeRootWithTimeout(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        ctx.root.fiber.dispose(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, shutdownTimeoutMs);
          timer.unref();
        }),
      ]);
    } catch (err) {
      console.error('[lifecycle] root fiber dispose error:', err);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function gracefulExit(exitCode: number): Promise<never> {
    if (!shutdownPromise) {
      shutdownPromise = (async () => {
        await runShutdownHooks();
        await disposeRootWithTimeout();
        return exitFn(exitCode);
      })();
    }
    return shutdownPromise;
  }

  const service: LifecycleService = {
    get safeMode() {
      return safeMode;
    },
    async restartBot(opt) {
      const exitCode: 42 | 43 = opt?.exitCode ?? 42;
      if (opt?.replyTo || opt?.reason) {
        const ticket: RebootTicket = {
          at: new Date(nowFn()).toISOString(),
          exitCode,
          reason: opt.reason,
          replyTo: opt.replyTo,
        };
        writeJsonAtomic(ticketPath, ticket);
      }
      return gracefulExit(exitCode);
    },
  };

  ctx.provide('lifecycle', service);

  // When pipeline becomes available (M1+), deliver reboot-ticket acknowledgement with finite
  // retries and remove the ticket ONLY after successful delivery (or when expired >10min).
  ctx.inject(['pipeline'], (pCtx) => {
    const ticket = readTicket(ticketPath);
    if (!ticket) return;

    const parsedAt = Date.parse(ticket.at);
    const initialAgeMs = Number.isFinite(parsedAt) ? nowFn() - parsedAt : Number.POSITIVE_INFINITY;
    if (initialAgeMs > ticketMaxAgeMs) {
      removeTicketFile(ticketPath);
      return;
    }

    if (!ticket.replyTo) {
      removeTicketFile(ticketPath);
      return;
    }

    const target = ticket.replyTo;
    const msg = ticket.reason
      ? `Kenshio 重启完成（${ticket.reason}）`
      : 'Kenshio 重启完成，已恢复在线。';

    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;

    const scheduleRetry = (delayMs: number) => {
      if (disposed) return;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        void tryDeliver();
      }, delayMs);
      retryTimer.unref();
    };

    const tryDeliver = async () => {
      if (disposed) return;
      if (nowFn() - parsedAt > ticketMaxAgeMs) {
        if (readTicket(ticketPath)?.at === ticket.at) {
          removeTicketFile(ticketPath);
        }
        return;
      }

      attempt++;
      try {
        const platform = pCtx.get('platform');
        if (!platform) throw new Error('平台枢纽未装配');
        const receipt = await platform.deliverToSession(target.platform, target.sessionId, msg);
        if (!receipt.ok) throw new Error(receipt.error ?? '重启回执投递失败');
        if (readTicket(ticketPath)?.at === ticket.at) {
          removeTicketFile(ticketPath);
        }
      } catch (err) {
        if (disposed) return;
        if (attempt < ticketMaxRetries) {
          const nextDelay = Math.min(ticketRetryIntervalMs * attempt, MAX_TICKET_RETRY_DELAY_MS);
          scheduleRetry(nextDelay);
        } else {
          console.warn(
            `[lifecycle] failed to send reboot confirmation after ${attempt} attempts:`,
            err,
          );
        }
      }
    };

    pCtx.effect(() => {
      void tryDeliver();
      return () => {
        disposed = true;
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = undefined;
        }
      };
    });
  });

  if (registerSignalHandlers) {
    ctx.effect(() => {
      const onSigTerm = () => {
        void gracefulExit(0);
      };
      process.on('SIGTERM', onSigTerm);
      return () => {
        process.off('SIGTERM', onSigTerm);
      };
    });
  }
}
