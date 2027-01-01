import { realpathSync } from 'node:fs';
import path from 'node:path';
import {
  pluginLogger,
  type Context,
  type PluginConfigSchema,
  type TurnCompleted,
  type TurnStarted,
  type UnifiedMessageEvent,
} from '../../contracts.ts';
import { botInstanceRoute } from '../../engine/scope.ts';
import { noteGroupArrival } from '../../engine/social-arrival.ts';
import { scopeHashOf, workspaceDirOf } from '../../shared/workspace.ts';
import type { ScopedMediaVault } from '../../runtime/media-vault.ts';
import {
  mapDeliveryContentPaths,
  normalizePathMappings,
} from '../adapter-path-mapping.ts';
import {
  normalizePreAckEmoji,
  pickPreAckEmoji,
} from '../adapter-pre-ack.ts';
import { normalizeTelegramMessage, writeTelegramPhoto, type NormalizedTelegramMessage } from './normalize.ts';
import { createTelegramSender } from './send.ts';
import { TELEGRAM_API_BASE_URL, TelegramTransport, TelegramTransportError, telegramTransportTiming, validateTelegramApiBaseUrl, type TelegramTransportOptions } from './transport.ts';

export const name = 'adapter-telegram';
export const inject = ['platform', 'ingress', 'pipeline'];

const MAX_ORDINARY_UPDATES = 64;
// Telegram's getUpdates cursor belongs to the token, not the local instance id.
const pollingTokens = new WeakMap<Context, Set<string>>();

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
    preAckEmoji: {
      type: 'json',
      label: '思考前贴表情',
      default: { enable: false, emojis: ['✍️'] },
      help: 'Telegram: { "enable": true, "emojis": ["✍️"] }；回合结束后默认撤回，可加 "keepOnComplete": true 保留。',
    },
    pathMapping: {
      type: 'json',
      label: '容器媒体路径映射',
      default: [],
      advanced: true,
      help: '例如 [{ "from": "/app/data", "to": "D:/kenshio/data" }]；最长前缀优先，仅映射路径段边界。',
    },
  },
};

export interface TelegramConfig extends Partial<TelegramTransportOptions> {
  instanceId?: string;
  onInstanceReady?: (service: TelegramAdapterService) => void;
  enabled?: boolean;
  replyWithQuote?: boolean;
  allowGroups?: boolean;
  allowedChatIds?: string;
  downloadMedia?: boolean;
  preAckEmoji?: unknown;
  pathMapping?: unknown;
  dataDir?: string;
  requireConnection?: boolean;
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

export interface TelegramAdapterService {
  status(): TelegramStatus;
  updateConfig(config: TelegramConfig): void;
}

declare module '../../host/context.ts' {
  interface Context {
    telegramAdapter: TelegramAdapterService;
  }
}

export const disabledTelegramStatus: TelegramStatus = Object.freeze({
  enabled: false, configured: false, state: 'disabled', botUsername: null, botId: null, lastPollAt: null, lastError: null,
});

function safeError(error: unknown): string {
  return error instanceof TelegramTransportError ? error.message : 'Telegram 适配器运行失败';
}

export function connectionFingerprint(config: TelegramConfig): string {
  return JSON.stringify({
    enabled: config.enabled === true,
    botToken: config.botToken?.trim() ?? '',
    apiBaseUrl: (config.apiBaseUrl ?? TELEGRAM_API_BASE_URL).trim().replace(/\/+$/, ''),
    ...telegramTransportTiming(config),
  });
}

function strategyConfig(config: TelegramConfig) {
  const allowedChatIds = new Set((config.allowedChatIds ?? '').split(',').map((id) => id.trim()).filter(Boolean));
  if ([...allowedChatIds].some((id) => !/^-?[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))) {
    throw new Error('Telegram allowedChatIds 必须为逗号分隔的有效聊天 ID');
  }
  return {
    allowedChatIds,
    allowGroups: config.allowGroups !== false,
    replyWithQuote: config.replyWithQuote === true,
    downloadMedia: config.downloadMedia !== false,
    preAckEmoji: normalizePreAckEmoji(config.preAckEmoji, { emojis: ['✍️'] }),
    pathMapping: normalizePathMappings(config.pathMapping),
  };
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

export async function apply(ctx: Context, config: TelegramConfig): Promise<void> {
  const { adapterId, network } = botInstanceRoute('telegram', config.instanceId);
  const token = config.botToken?.trim() ?? '';
  const enabled = config.enabled === true;
  const status: TelegramStatus = { ...disabledTelegramStatus, enabled, configured: Boolean(token), state: enabled ? 'connecting' : 'disabled' };
  let strategy = strategyConfig({});
  const service: TelegramAdapterService = {
    status: () => ({ ...status }),
    updateConfig: (next) => { strategy = strategyConfig(next); },
  };
  if (config.instanceId === undefined) ctx.provide('telegramAdapter', service);
  else config.onInstanceReady?.(service);
  if (!status.enabled) return;

  const log = pluginLogger(ctx, `adapter-${adapterId}`);
  const fail = (message: string) => {
    status.state = 'error';
    status.lastError = message;
    log.error(message);
  };
  try {
    strategy = strategyConfig(config);
  } catch (error) {
    if (config.requireConnection) throw error;
    fail(error instanceof Error ? error.message : safeError(error));
    return;
  }

  const tokens = pollingTokens.get(ctx.root) ?? new Set<string>();
  if (tokens.has(token)) {
    const message = 'Telegram Bot Token 已由其他实例使用';
    if (config.requireConnection) throw new Error(message);
    fail(message);
    return;
  }
  let transport: TelegramTransport;
  try {
    transport = new TelegramTransport({ ...config, botToken: token, apiBaseUrl: config.apiBaseUrl ?? TELEGRAM_API_BASE_URL });
  } catch (error) {
    if (config.requireConnection) throw error;
    fail(safeError(error));
    return;
  }

  pollingTokens.set(ctx.root, tokens);
  tokens.add(token);
  const releaseToken = ctx.effect(() => () => { tokens.delete(token); });
  const { platform, ingress, pipeline } = ctx;
  const encodedToken = encodeURIComponent(token);
  const sanitize = (text: string) => text.replaceAll(token, '[redacted]').replaceAll(encodedToken, '[redacted]');
  const dataDir = path.resolve(config.dataDir ?? 'data');
  const mediaRoot = path.join(dataDir, 'media', 'blobs');
  const speechRoot = path.join(dataDir, 'cache', 'ext-tts');
  const media = ctx.get('media') as ScopedMediaVault | undefined;
  const sender = createTelegramSender({
    signal: transport.signal,
    get replyWithQuote() { return strategy.replyWithQuote; },
    call: (method, payload, signal) => transport.call(method, payload, signal),
    mediaRoots(scopeKey, kind) {
      const roots = kind === 'audio' ? [speechRoot] : [workspaceDirOf(dataDir, scopeKey), mediaRoot];
      return roots.filter((root) => {
        try { return path.relative(root, realpathSync(root)) === ''; } catch { return false; }
      });
    },
    authorizeMedia(scopeKey, resolvedPath, kind) {
      if (kind === 'audio') {
        const filename = path.relative(speechRoot, resolvedPath);
        const prefix = `${scopeHashOf(scopeKey)}-`;
        return filename.startsWith(prefix) && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.(mp3|opus|wav)$/.test(filename.slice(prefix.length));
      }
      const relative = path.relative(mediaRoot, resolvedPath);
      if (relative.startsWith('..') || path.isAbsolute(relative)) return true;
      const sha = /^([a-f0-9]{64})\.[a-z0-9]+$/.exec(path.basename(relative))?.[1];
      if (!sha || !media) return false;
      // A public row may be a group-only copy or have lost its source grant.
      return [media.get(sha, scopeKey), media.get(sha, 'global')].some((asset) => asset?.kind === 'image'
        && asset.reviewStatus === 'approved' && media.readable(sha, asset.scopeKey, scopeKey)
        && path.relative(media.blobPath(asset.sha256, asset.ext), resolvedPath) === '');
    },
  });
  const send = (target: Parameters<typeof sender.send>[0], content: Parameters<typeof sender.send>[1]) =>
    sender.send(target, mapDeliveryContentPaths(content, strategy.pathMapping));

  const reactionKey = (event: UnifiedMessageEvent): string =>
    `${event.sessionId}:${event.messageId ?? ''}`;
  const telegramChatId = (event: UnifiedMessageEvent): number | undefined => {
    const prefix = `${network}:${event.chatType}:`;
    const raw = event.groupId ?? (event.sessionId.startsWith(prefix) ? event.sessionId.slice(prefix.length) : '');
    if (!/^-?[1-9]\d*$/.test(raw)) return undefined;
    const id = Number(raw);
    return Number.isSafeInteger(id) ? id : undefined;
  };
  let unregister: (() => void) | undefined;
  const preAckReactions = new Map<string, { chatId: number; messageId: number; keepOnComplete: boolean }>();
  const setReaction = async (
    chatId: number,
    messageId: number,
    emoji?: string,
  ): Promise<void> => {
    await transport.call('setMessageReaction', {
      chat_id: chatId,
      message_id: messageId,
      reaction: emoji ? [{ type: 'emoji', emoji }] : [],
    });
  };
  ctx.on('turn/started', (turn: TurnStarted) => {
    const { event } = turn;
    if (!unregister || transport.signal.aborted || event.platform !== adapterId || !event.messageId) return;
    const messageId = Number(event.messageId);
    if (!/^[1-9]\d*$/.test(event.messageId) || !Number.isSafeInteger(messageId)) return;
    const chatId = telegramChatId(event);
    const emoji = pickPreAckEmoji(strategy.preAckEmoji);
    if (!chatId || !emoji) return;
    const key = reactionKey(event);
    preAckReactions.set(key, { chatId, messageId, keepOnComplete: strategy.preAckEmoji.keepOnComplete });
    void setReaction(chatId, messageId, emoji).catch((error) => {
      preAckReactions.delete(key);
      log.warn('Telegram 预回应表情设置失败（忽略）', error);
    });
  });
  ctx.on('turn/completed', (turn: TurnCompleted) => {
    const { event } = turn;
    if (!unregister || transport.signal.aborted || event.platform !== adapterId || !event.messageId) return;
    const key = reactionKey(event);
    const pending = preAckReactions.get(key);
    if (!pending) return;
    preAckReactions.delete(key);
    if (pending.keepOnComplete) return;
    void setReaction(pending.chatId, pending.messageId).catch((error) => {
      log.warn('Telegram 预回应表情撤回失败（忽略）', error);
    });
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
          if (next.photoFileId && strategy.downloadMedia) {
            try {
              photo = await writeTelegramPhoto(await transport.downloadPhoto(next.photoFileId));
              next.event.images = [photo.image];
            } catch {
              if (!transport.signal.aborted) log.warn('Telegram 入站图片下载失败');
            }
          }
          if (!transport.signal.aborted) await ingress.submit(next.event, transport.signal);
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
  const stop = () => {
    transport.dispose();
    ordinaryQueue.length = 0;
    unregister?.();
    unregister = undefined;
  };
  const startup = config.requireConnection ? Promise.withResolvers<void>() : undefined;
  let started = false;
  const polling = transport.run({
    onReady(identity) {
      unregister = platform.registerAdapter({
        id: adapterId, network, selfId: identity.botId,
        capabilities: { streaming: false, quote: true, forward: false, segmentedReply: true, richSegments: false,
          nativeImages: true, nativeRecords: true, actions: [] },
        send,
        close: () => transport.dispose(),
      });
      status.botUsername = identity.botUsername;
      status.botId = identity.botId;
    },
    onPoll(at) {
      started = true;
      startup?.resolve();
      status.lastPollAt = at;
      status.state = 'polling';
      status.lastError = null;
    },
    async onUpdate(update) {
      if (!status.botId || !status.botUsername) return;
      const raw = (update as { message?: unknown }).message;
      const message = normalizeTelegramMessage({
        raw, adapterId, botId: status.botId, botUsername: status.botUsername, sanitize,
        wakePrefixes: pipeline.getConfig?.().wakePrefixes,
        allowGroups: strategy.allowGroups, allowedChatIds: strategy.allowedChatIds, isBotMessage: sender.isBotMessage,
        async reply(route, content) {
          const receipt = await platform.deliver({
            adapterId, scopeKey: `${network}:${route.chatType}:${route.chatId}`,
            threadId: route.threadId, replyToMessageId: route.messageId, signal: transport.signal,
            content: typeof content === 'string' ? { text: content } : content,
          });
          if (!receipt.ok) throw new Error('Telegram 回复投递失败');
        },
      });
      if (!message) return;
      noteGroupArrival(platform, message.event, (raw as { date?: unknown })?.date);
      if (pipeline.isSlashOnlyCommand(message.event.text, message.event.chatType, message.event.isAtBot)) {
        await ingress.submit(message.event, transport.signal, { controlOnly: true });
      } else {
        enqueueOrdinaryUpdate(message);
      }
    },
    onError(error, retrying) {
      if (startup && !started) {
        startup.reject(error);
        stop();
        return;
      }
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
  }, config.requireConnection).catch((error: unknown) => {
    startup?.reject(error);
    fail(safeError(error));
    stop();
  }).finally(() => {
    void releaseToken();
    startup?.reject(new TelegramTransportError('aborted'));
  });
  const shutdown = async () => {
    stop();
    if (status.state !== 'error') status.state = 'stopped';
    await Promise.all([polling, ordinaryWorker]);
  };
  ctx.on('bot/before-shutdown', shutdown);
  ctx.effect(() => shutdown);
  return startup?.promise;
}
