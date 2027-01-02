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
import { reviewOutboundText } from '../../engine/outbound-safety.ts';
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
import { createTelegramInbox } from './inbox.ts';
import { normalizeTelegramMessage } from './normalize.ts';
import { telegramRouting } from './routing.ts';
import { createTelegramSender } from './send.ts';
import { TELEGRAM_API_BASE_URL, TelegramTransport, TelegramTransportError, telegramTransportTiming, validateTelegramApiBaseUrl, type TelegramTransportOptions } from './transport.ts';

export const name = 'adapter-telegram';
export const inject = ['platform', 'ingress', 'pipeline'];

const BUSY = '当前消息队列已满，这条请求未受理。请稍后重新发送。';
const EDIT = '编辑不会重新执行或确认请求，也不能撤销已发生的操作。请先核对原请求的结果，如需修改，请另发一条新消息说明。';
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
  permitsPrivateChat?(chatId: string, botId: string): boolean;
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
    permitsPrivateChat: (chatId, botId) => status.state === 'polling' && status.botId === botId
      && !transport.signal.aborted && /^[1-9]\d*$/.test(chatId) && Number.isSafeInteger(Number(chatId))
      && (!strategy.allowedChatIds.size || strategy.allowedChatIds.has(chatId)),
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

  const routing = telegramRouting(ctx);
  // Remember only native addresses, not content. An edit may have removed the @.
  const addressed = new Set<string>();
  const address = (event: UnifiedMessageEvent) => JSON.stringify([event.sessionId, event.threadId, event.senderId, event.messageId]);
  const rememberAddress = (event: UnifiedMessageEvent) => {
    if (event.chatType !== 'group' || !(event.isAtBot || event.isReplyToBot) || event.synthetic || event.forwarded) return;
    const key = address(event);
    if (addressed.has(key)) return;
    if (addressed.size >= 512) addressed.delete(addressed.values().next().value!);
    addressed.add(key);
  };
  // Never let a slow notice hold the polling cursor (and thus approvals/stop).
  const notices = new Map<string, Promise<void>>();
  const notify = (event: UnifiedMessageEvent, text: string) => {
    if (transport.signal.aborted || event.synthetic || event.forwarded
      || (!addressed.has(address(event)) && !routing.directed(event))) return;
    const key = JSON.stringify([event.sessionId, event.threadId, event.senderId, text]);
    if (notices.has(key)) return;
    if (notices.size >= 64) {
      log.warn('Telegram 提示积压，未能发送请求未受理提示');
      return;
    }
    const deliver = async () => {
      const rule = ctx.get('governance')?.getRule(event.sessionId, event.chatType);
      if (rule && (!rule.enabled || rule.mode === 'deny')) return;
      if (await pipeline.runGuards?.({ ...event, text: '', quoted: undefined, reply: async () => {} })) return;
      if (transport.signal.aborted) return;
      const config = pipeline.getConfig?.();
      const reviewed = config?.alsoUseInResponse ? reviewOutboundText(text, pipeline.getSafetyPolicy?.()
        ?? { blockedWords: config.blockedWords, replyText: config.safetyReplyText }).text : text;
      await event.reply({ text: reviewed, quote: false });
    };
    notices.set(key, deliver().catch(() => {
      if (!transport.signal.aborted) log.warn('Telegram 请求未受理提示发送失败');
    }).finally(() => notices.delete(key)));
  };
  const inbox = createTelegramInbox({
    transport, downloadMedia: () => strategy.downloadMedia,
    submit: event => {
      rememberAddress(event);
      return ingress.submit(event, transport.signal);
    },
    allowReplacement: routing.allowReplacement,
    refused: event => notify(event, EDIT),
    warn: text => log.warn(text),
  });
  let queueFull = false;
  const stop = () => {
    transport.dispose();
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
      const packet = update as { message?: unknown; edited_message?: unknown };
      const edited = Object.hasOwn(packet, 'edited_message');
      const raw = edited ? packet.edited_message : packet.message;
      const message = normalizeTelegramMessage({
        raw, edited, adapterId, botId: status.botId, botUsername: status.botUsername, sanitize,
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
      const { event } = message;
      if (edited) {
        if (inbox.replace(message)) return;
        // An unrecognised source may already have executed before a restart.
        // Neither the edited command nor the original is ever resubmitted.
        const { platform, scopeKey, messageId, senderId, threadId } = event;
        if (!scopeKey || !messageId || event.synthetic || event.forwarded) return;
        try {
          ingress.invalidateSource?.({ platform, scopeKey, messageId, senderId, threadId, kind: 'edit' });
        } finally {
          notify(event, EDIT);
        }
        return;
      }
      noteGroupArrival(platform, event, (raw as { date?: unknown })?.date);
      if (routing.control(event)) {
        inbox.scrubQuote(event);
        rememberAddress(event);
        await ingress.submit(event, transport.signal, { controlOnly: true });
      } else if (!inbox.enqueue(message, routing.steerable(event, raw, status.botUsername))) {
        if (!queueFull) log.warn('Telegram 普通消息队列已满，未受理超量消息');
        queueFull = true;
        notify(event, BUSY);
      } else {
        // An edit can remove the mention before a queued message or photo reaches submit.
        rememberAddress(event);
        queueFull = false;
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
    await Promise.all([polling, inbox.settled(), ...notices.values()]);
  };
  ctx.on('bot/before-shutdown', shutdown);
  ctx.effect(() => shutdown);
  return startup?.promise;
}
