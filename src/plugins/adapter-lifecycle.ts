import fs from 'node:fs';
import path from 'node:path';
import { pluginLogger, type Context } from '../contracts.ts';
import * as onebotAdapterPlugin from './adapter-onebot/index.ts';
import * as telegramAdapterPlugin from './adapter-telegram/index.ts';
import { redactLogText } from './logging/index.ts';
import { CoreConfigActivationError, disposePluginFiber } from './webui/plugin-utils.ts';


function createAdapterLifecycle<Config extends Record<string, unknown>>(options: {
  name: string;
  mount: (config: Config, requireConnection: boolean) => PromiseLike<Context['fiber']> & Context['fiber'];
  fingerprint: (config: Config) => string;
  updateConfig: (config: Config) => void;
  canUpdateConfig?: () => boolean;
  runtimeError?: () => string | undefined;
  log: ReturnType<typeof pluginLogger>;
}) {
  let active: { fiber: Context['fiber']; config: Config; fingerprint: string } | undefined;
  let queue = Promise.resolve();
  let failure: string | undefined;
  let disposalFailure: CoreConfigActivationError | undefined;
  let stopped = false;

  const errorText = (error: unknown, configs: Config[]) => {
    let message = error instanceof Error ? error.message : String(error);
    for (const config of configs) {
      for (const key of ['botToken', 'accessToken']) {
        const secret = config[key];
        if (typeof secret === 'string' && secret) message = message.replaceAll(secret, '[REDACTED]');
      }
    }
    return redactLogText(message);
  };

  const dispose = async (fiber: Context['fiber'], config: Config) => {
    try {
      if (fiber.parent?.fiber?.state === 2) {
        await disposePluginFiber(fiber);
      } else {
        await fiber.dispose();
      }
    } catch (error) {
      failure = `${options.name} 卸载失败，无法确认连接是否已关闭: ${errorText(error, [config])}`;
      disposalFailure = new CoreConfigActivationError(failure);
      options.log.error(failure);
      throw disposalFailure;
    }
    active = undefined;
  };

  const mount = async (config: Config, requireConnection: boolean) => {
    const fingerprint = options.fingerprint(config);
    const candidate = options.mount(config, requireConnection);
    active = { fiber: candidate, config, fingerprint };
    try {
      const fiber = await candidate;
      active = { fiber, config, fingerprint };
      failure = undefined;
    } catch (error) {
      try {
        await dispose(candidate, config);
      } catch {
        failure = `${options.name} 启动失败: ${errorText(error, [config])}; ${failure}`;
        disposalFailure = new CoreConfigActivationError(failure);
        throw disposalFailure;
      }
      throw error;
    }
  };

  return {
    status(): { status: 'running' } | { status: 'failed'; error: string } {
      const error = failure ?? options.runtimeError?.();
      return error ? { status: 'failed', error: errorText(error, active ? [active.config] : []) } : { status: 'running' };
    },
    async start(config: Config) {
      const task = queue.then(async () => {
        if (stopped) throw new Error(`${options.name} has stopped`);
        try {
          await mount(config, false);
        } catch (error) {
          failure = errorText(error, [config]);
          options.log.error(`${options.name} 启动失败`, failure);
        }
      });
      queue = task.catch(() => {});
      await task;
    },
    hotReload(config: Config): Promise<void> {
      const task = queue.then(async () => {
        if (stopped) throw new CoreConfigActivationError(`${options.name} has stopped`);
        if (disposalFailure) throw disposalFailure;
        const previous = active;
        if (previous?.fingerprint === options.fingerprint(config) && options.canUpdateConfig?.() !== false) {
          options.updateConfig(config);
          previous.config = config;
          return;
        }
        if (previous) await dispose(previous.fiber, previous.config);
        try {
          await mount(config, true);
        } catch (error) {
          if (disposalFailure) throw disposalFailure;
          const activationError = errorText(error, [config, ...(previous ? [previous.config] : [])]);
          failure = `${options.name} 热重连失败: ${activationError}`;
          options.log.error(`${options.name} 热重连失败`, activationError);
          let restored = false;
          if (previous) {
            try {
              await mount(previous.config, true);
              restored = true;
            } catch (restoreError) {
              failure = `${options.name} 热重连失败: ${activationError}; 恢复上一连接配置失败: ${errorText(restoreError, [config, previous.config])}`;
              if (disposalFailure) disposalFailure = new CoreConfigActivationError(failure);
              options.log.error(`${options.name} 恢复上一连接配置失败`, failure);
            }
          }
          throw new CoreConfigActivationError(
            restored ? `${options.name} 热重连失败，已恢复上一连接配置: ${activationError}` : failure ?? activationError,
            restored,
          );
        }
      });
      queue = task.catch(() => {});
      return task;
    },
    async stop(): Promise<void> {
      stopped = true;
      const task = queue.then(async () => {
        if (active) await dispose(active.fiber, active.config);
      });
      queue = task.catch(() => {});
      await task;
    },
  };
}

export function createOneBotLifecycle(ctx: Context) {
  const lifecycle = createAdapterLifecycle({
    name: onebotAdapterPlugin.name,
    mount: (config, requireConnection) => ctx.plugin(onebotAdapterPlugin, { ...config, requireConnection }),
    fingerprint: onebotAdapterPlugin.connectionFingerprint,
    updateConfig: (config) => ctx.get('onebotAdapter')?.updateConfig(config),
    log: pluginLogger(ctx, onebotAdapterPlugin.name),
  });
  return lifecycle;
}

export function createTelegramLifecycle(ctx: Context, dataDir: string) {
  const lifecycle = createAdapterLifecycle({
    name: telegramAdapterPlugin.name,
    mount: (config, requireConnection) => ctx.plugin(telegramAdapterPlugin, { ...config, dataDir, requireConnection }),
    fingerprint: telegramAdapterPlugin.connectionFingerprint,
    updateConfig: (config) => ctx.get('telegramAdapter')?.updateConfig(config),
    canUpdateConfig: () => ctx.get('telegramAdapter')?.status().state !== 'error',
    runtimeError: () => {
      const status = ctx.get('telegramAdapter')?.status();
      return status?.state === 'error' ? status.lastError ?? 'Telegram connection failed' : undefined;
    },
    log: pluginLogger(ctx, telegramAdapterPlugin.name),
  });
  return lifecycle;
}



export interface AdapterLifecycleConfig {
  dataDir: string;
  onebot: Record<string, unknown>;
  telegram: Record<string, unknown>;
}

export interface AdapterLifecycleService {
  onebot: ReturnType<typeof createOneBotLifecycle>;
  telegram: ReturnType<typeof createTelegramLifecycle>;
  updateConfig(config: { onebot: Record<string, unknown>; telegram: Record<string, unknown> }): void;
}

export const name = 'adapter-lifecycle';
export const inject = ['platform', 'ingress', 'pipeline', 'storage', 'logs'];
export const provide = 'adapterLifecycle';
export const TELEGRAM_CONTROL_ROUTES = [
  { method: 'GET', path: '/api/adapters/telegram/status' },
  { method: 'POST', path: '/api/adapters/telegram/test' },
] as const;

function savedTelegramConfig(dataDir: string): Record<string, unknown> {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dataDir, 'plugin-configs.json'), 'utf8')) as
      Record<string, { config?: Record<string, unknown> }> | null;
    return data?.[telegramAdapterPlugin.name]?.config ?? {};
  } catch {
    return {};
  }
}

export async function apply(ctx: Context, config: AdapterLifecycleConfig): Promise<void> {
  const onebot = createOneBotLifecycle(ctx);
  const telegram = createTelegramLifecycle(ctx, config.dataDir);
  const service: AdapterLifecycleService = {
    onebot,
    telegram,
    updateConfig(next) {
      void Promise.all([onebot.hotReload(next.onebot), telegram.hotReload(next.telegram)]);
    },
  };
  ctx.provide('adapterLifecycle', service);
  const start = async () => {
    await onebot.start(config.onebot);
    await telegram.start(config.telegram);
  };
  await start();
  void ctx.inject(['webui'], (child) => {
    const [status, test] = TELEGRAM_CONTROL_ROUTES;
    child.webui.registerRoute(name, status.method, status.path, () =>
      ctx.get('telegramAdapter')?.status() ?? telegramAdapterPlugin.disabledTelegramStatus);
    child.webui.registerRoute(name, test.method, test.path, (request) =>
      telegramAdapterPlugin.testTelegramConnection(savedTelegramConfig(config.dataDir), request.body ?? {}));
  });
  ctx.on('bot/before-shutdown', async () => {
    await Promise.all([onebot.stop(), telegram.stop()]);
  });
  ctx.effect(() => async () => {
    await Promise.all([onebot.stop(), telegram.stop()]);
  });
}
