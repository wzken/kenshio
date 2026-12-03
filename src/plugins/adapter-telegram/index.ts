import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { pluginLogger, type Context, type PluginConfigSchema } from '../../contracts.ts';
import type { ScopedMediaVault } from '../../runtime/media-vault.ts';
import { normalizeTelegramMessage, writeTelegramPhoto, type NormalizedTelegramMessage } from './normalize.ts';
import { createTelegramSender } from './send.ts';
import { TELEGRAM_API_BASE_URL, TelegramTransport, TelegramTransportError, validateTelegramApiBaseUrl, type TelegramTransportOptions } from './transport.ts';

export const name = 'adapter-telegram';
export const inject = ['platform', 'ingress', 'pipeline'];

const MAX_ORDINARY_UPDATES = 64;

export const schema: PluginConfigSchema = {
  title: 'Telegram Bot 适配器',
  fields: {
    enabled: { type: 'boolean', label: '启用 Telegram', default: false },
    botToken: { type: 'string', label: 'Bot Token', secret: true, default: '' },
    apiBaseUrl: { type: 'string', label: 'Bot API 地址', default: TELEGRAM_API_BASE_URL },
    pollTimeoutSec: { type: 'number', label: '长轮询超时（秒）', default: 25, slider: { min: 5, max: 50, step: 1 } },
    replyWithQuote: { type: 'boolean', label: '回复时引用原消息', default: false },
    allowGroups: { type: 'boolean', label: '处理群聊消息', default: true },
    allowedChatIds: { type: 'string', label: '聊天 ID 白名单（逗号分隔）', default: '' },
    downloadMedia: { type: 'boolean', label: '下载入站图片', default: true },
  },
};

interface TelegramConfig extends Partial<TelegramTransportOptions> {
  enabled?: boolean;
  replyWithQuote?: boolean;
  allowGroups?: boolean;
  allowedChatIds?: string;
  downloadMedia?: boolean;
  dataDir?: string;
}

interface TelegramStatus {
  enabled: boolean;
  configured: boolean;
  state: 'disabled' | 'connecting' | 'polling' | 'retrying' | 'error' | 'stopped';
  botUsername: string | null;
  botId: string | null;
  lastPollAt: number | null;
  lastError: string | null;
}

declare module '@deepseek-ai/cordis' {
  interface Context { telegramAdapter: { status(): TelegramStatus } }
}

export const disabledTelegramStatus: TelegramStatus = Object.freeze({
  enabled: false, configured: false, state: 'disabled', botUsername: null, botId: null, lastPollAt: null, lastError: null,
});

function safeError(error: unknown): string {
  return error instanceof TelegramTransportError ? error.message : 'Telegram 适配器运行失败';
}

export async function testTelegramConnection(saved: Record<string, unknown>, temporary: Record<string, unknown>) {
  if ((temporary.botToken !== undefined && typeof temporary.botToken !== 'string')
    || (temporary.apiBaseUrl !== undefined && typeof temporary.apiBaseUrl !== 'string')) {
    return { ok: false, error: 'botToken 和 apiBaseUrl 必须为字符串' } as const;
  }
  const savedBase = typeof saved.apiBaseUrl === 'string' ? saved.apiBaseUrl : TELEGRAM_API_BASE_URL;
  const testBase = typeof temporary.apiBaseUrl === 'string' ? temporary.apiBaseUrl : savedBase;
  const savedToken = typeof saved.botToken === 'string' ? saved.botToken : '';
  const testToken = typeof temporary.botToken === 'string' ? temporary.botToken : savedToken;
  let transport: TelegramTransport | undefined;
  try {
    if (temporary.botToken === undefined && temporary.apiBaseUrl !== undefined
      && validateTelegramApiBaseUrl(testBase).href !== validateTelegramApiBaseUrl(savedBase).href) {
      return { ok: false, error: '测试其他 Bot API 地址时必须同时提供 botToken' } as const;
    }
    transport = new TelegramTransport({ botToken: testToken, apiBaseUrl: testBase, requestTimeoutMs: 5_000 });
    return { ok: true, ...await transport.getMe() } as const;
  } catch (error) {
    return { ok: false, error: safeError(error) } as const;
  } finally {
    transport?.dispose();
  }
}

export function apply(ctx: Context, config: TelegramConfig) {
  const token = config.botToken?.trim() ?? '';
  const enabled = config.enabled === true;
  const status: TelegramStatus = { ...disabledTelegramStatus, enabled, configured: Boolean(token), state: enabled ? 'connecting' : 'disabled' };
  ctx.provide('telegramAdapter', { status: () => ({ ...status }) });
  if (!status.enabled) return;

  const log = pluginLogger(ctx, name);
  const fail = (message: string) => {
    status.state = 'error';
    status.lastError = message;
    log.error(message);
  };
  const allowedChatIds = new Set((config.allowedChatIds ?? '').split(',').map((id) => id.trim()).filter(Boolean));
  if ([...allowedChatIds].some((id) => !/^-?[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))) {
    fail('Telegram allowedChatIds 必须为逗号分隔的有效聊天 ID');
    return;
  }

  let transport: TelegramTransport;
  try {
    transport = new TelegramTransport({ ...config, botToken: token, apiBaseUrl: config.apiBaseUrl ?? TELEGRAM_API_BASE_URL });
  } catch (error) {
    fail(safeError(error));
    return;
  }

  const { platform, ingress, pipeline } = ctx;
  const encodedToken = encodeURIComponent(token);
  const sanitize = (text: string) => text.replaceAll(token, '[redacted]').replaceAll(encodedToken, '[redacted]');
  const dataDir = path.resolve(config.dataDir ?? 'data');
  const mediaRoot = path.join(dataDir, 'media', 'blobs');
  const media = ctx.get('media') as ScopedMediaVault | undefined;
  const sender = createTelegramSender({
    signal: transport.signal,
    replyWithQuote: config.replyWithQuote,
    call: (method, payload, signal) => transport.call(method, payload, signal),
    mediaRoots(scopeKey) {
      const hash = createHash('sha256').update(scopeKey).digest('hex').slice(0, 16);
      return [path.join(dataDir, 'workspaces', hash), mediaRoot].filter((root) => {
        try { return path.relative(root, realpathSync(root)) === ''; } catch { return false; }
      });
    },
    authorizeMedia(scopeKey, resolvedPath) {
      const relative = path.relative(mediaRoot, resolvedPath);
      if (relative.startsWith('..') || path.isAbsolute(relative)) return true;
      const sha = /^([a-f0-9]{64})\.[a-z0-9]+$/.exec(path.basename(relative))?.[1];
      if (!sha || !media) return false;
      return [media.get(sha, scopeKey), media.get(sha, 'global')].some((asset) => asset?.kind === 'image'
        && (asset.scopeKey === scopeKey || (String(asset.scopeKey) === 'global' && asset.visibility === 'public'))
        && path.relative(media.blobPath(asset.sha256, asset.ext), resolvedPath) === '');
    },
  });

  const ordinaryQueue: NormalizedTelegramMessage[] = [];
  let ordinaryWorker: Promise<void> | undefined;
  let queueFull = false;
  const onUpdateFailure = () => {
    if (!transport.signal.aborted) log.warn(new TelegramTransportError('update-handler').message);
  };
  const drainOrdinaryQueue = async () => {
    try {
      while (!transport.signal.aborted) {
        const next = ordinaryQueue.shift();
        if (!next) return;
        queueFull = false;
        let photo: Awaited<ReturnType<typeof writeTelegramPhoto>> | undefined;
        try {
          if (next.photoFileId && config.downloadMedia !== false) {
            try {
              photo = await writeTelegramPhoto(await transport.downloadPhoto(next.photoFileId));
              next.event.images = [photo.image];
            } catch {
              if (!transport.signal.aborted) log.warn('Telegram 入站图片下载失败');
            }
          }
          await ingress.submit(next.event, transport.signal);
        } catch {
          onUpdateFailure();
        } finally {
          await photo?.cleanup().catch(() => log.warn('Telegram 临时图片清理失败'));
        }
      }
    } finally {
      ordinaryWorker = undefined;
    }
  };
  const enqueueOrdinaryUpdate = (message: NormalizedTelegramMessage) => {
    // Keep ordinary updates in order, with one active and up to 63 waiting.
    // A full queue must not stop polling because a later update may approve the active turn.
    if (ordinaryQueue.length + (ordinaryWorker ? 1 : 0) >= MAX_ORDINARY_UPDATES) {
      if (!queueFull) log.warn('Telegram 普通消息处理队列已满，跳过超量消息');
      queueFull = true;
      return;
    }
    ordinaryQueue.push(message);
    if (!ordinaryWorker) {
      ordinaryWorker = drainOrdinaryQueue().catch(onUpdateFailure);
    }
  };
  let unregister: (() => void) | undefined;
  const stop = () => {
    transport.dispose();
    ordinaryQueue.length = 0;
    unregister?.();
    unregister = undefined;
  };
  const polling = transport.run({
    onReady(identity) {
      unregister = platform.registerAdapter({
        id: 'telegram', network: 'telegram', selfId: identity.botId,
        capabilities: { streaming: false, quote: true, forward: false, segmentedReply: true, richSegments: false, actions: [] },
        send: sender.send,
        close: () => transport.dispose(),
      });
      status.botUsername = identity.botUsername;
      status.botId = identity.botId;
      status.state = 'polling';
      status.lastError = null;
    },
    onPoll(at) {
      status.lastPollAt = at;
      status.state = 'polling';
      status.lastError = null;
    },
    async onUpdate(update) {
      if (!status.botId || !status.botUsername) return;
      const raw = (update as { message?: unknown }).message;
      const message = normalizeTelegramMessage({
        raw, botId: status.botId, botUsername: status.botUsername, sanitize,
        stripWakeMention: Boolean(pipeline.getConfig?.().chatWakePrefix),
        allowGroups: config.allowGroups, allowedChatIds, isBotMessage: sender.isBotMessage,
        async reply(route, content) {
          const receipt = await platform.deliver({
            adapterId: 'telegram', scopeKey: `telegram:${route.chatType}:${route.chatId}`,
            threadId: route.threadId, replyToMessageId: route.messageId, signal: transport.signal,
            content: typeof content === 'string' ? { text: content } : content,
          });
          if (!receipt.ok) throw new Error('Telegram 回复投递失败');
        },
      });
      if (!message) return;
      if (pipeline.isSlashOnlyCommand(message.event.text)) {
        await ingress.submit(message.event, transport.signal, { controlOnly: true });
      } else {
        enqueueOrdinaryUpdate(message);
      }
    },
    onError(error, retrying) {
      if (!retrying) {
        fail(safeError(error));
        stop();
        return;
      }
      if (status.lastError !== error.message) log.warn(error.message);
      status.state = 'retrying';
      status.lastError = error.message;
    },
    onUpdateError: (error) => log.warn(error.message),
  }).catch((error) => {
    fail(safeError(error));
    stop();
  });
  const shutdown = async () => {
    stop();
    if (status.state !== 'error') status.state = 'stopped';
    await Promise.all([polling, ordinaryWorker]);
  };
  ctx.on('bot/before-shutdown', shutdown);
  ctx.effect(() => shutdown);
}
