import {
  Context,
  pluginLogger,
  type AdapterSendResult,
  type OutboundMessage,
  type PlatformAdapter,
  type PluginConfigSchema,
  type TurnCompleted,
  type TurnStarted,
  type UnifiedMessageEvent,
  type ReplyContent,
} from '../../contracts.ts';
import { botInstanceRoute } from '../../engine/scope.ts';
import { markTransportInput } from '../../engine/transport-steer.ts';
import type { DeliveryGate } from '../jobs/delivery.ts';
import {
  mapDeliveryContentPaths,
  normalizePathMappings,
} from '../adapter-path-mapping.ts';
import {
  normalizePreAckEmoji,
  pickPreAckEmoji,
} from '../adapter-pre-ack.ts';
import {
  buildOneBotFileUploadRequests,
  buildOneBotSendPlan,
  normalizeOneBotMessage,
  normalizeOneBotNotice,
  qqId,
  resolveForwardFromRaw,
  resolveReplyFromRaw,
  waitForSegmentDelay,
  type OneBotRawEvent,
  type OneBotRawMessage,
} from './normalize.ts';
import { OneBotWsTransport } from './transport.ts';

export const name = 'adapter-onebot';
export const inject: string[] = ['pipeline'];

/** An explicit rejection from the bridge, distinct from an unknown delivery outcome. */
class OneBotActionRejected extends Error {}

function onlineStatus(value: unknown): boolean | undefined {
  if (!value || typeof value !== 'object') return;
  const { online, good } = value as Record<string, unknown>;
  if (online === false || good === false) return false;
  return online === true || (online === undefined && good === true) ? true : undefined;
}

export const schema: PluginConfigSchema = {
  title: 'OneBot v11 协议适配器',
  fields: {
    mode: {
      type: 'select',
      label: '连接模式',
      options: ['disabled', 'forward', 'reverse'],
      labels: ['未启用', '正向 WebSocket（客户端）', '反向 WebSocket（服务端）'],
      default: 'disabled',
    },
    wsUrl: {
      type: 'string',
      label: '正向 WS 地址（如 ws://127.0.0.1:3001）',
      default: '',
    },
    reverseHost: {
      type: 'string',
      label: '反向 WS 监听地址',
      default: '127.0.0.1',
    },
    reversePort: {
      type: 'number',
      label: '反向 WS 监听端口',
      default: 6199,
    },
    reversePath: {
      type: 'string',
      label: '反向 WS 路径',
      default: '/onebot/v11/ws',
    },
    accessToken: {
      type: 'string',
      label: 'Access Token（Bearer 鉴权）',
      default: '',
      secret: true,
    },
    actionTimeoutMs: {
      type: 'number',
      label: 'Action 调用超时（毫秒）',
      default: 15_000,
    },
    handshakeTimeoutMs: {
      type: 'number',
      label: '正向 WS 握手超时（毫秒）',
      default: 10_000,
      slider: { min: 1000, max: 60_000, step: 1000 },
      help: 'TCP 已连但 WebSocket Upgrade 迟迟不完成时，超过该时长按连接错误处理并自动重连；避免适配器永久停在 CONNECTING。',
    },
    forwardThresholdChars: {
      type: 'number',
      label: '群聊超长消息自动合并转发字符数（0 关闭）',
      default: 1500,
    },
    replyWithQuote: {
      type: 'boolean',
      label: '回复时引用原消息',
      default: false,
      help: '默认关闭；开启后群聊/私聊回复都会带引用框。显式 quote 的回复不受此开关影响。',
    },
    allowSelfMessage: {
      type: 'boolean',
      label: '允许处理机器人自身回显消息（谨慎开启，防回环）',
      default: false,
    },
    preAckEmoji: {
      type: 'json',
      label: '思考前贴表情',
      default: { enable: false, emojis: [] },
      help: 'OneBot: { "enable": true, "emojis": ["76"] }；回合结束后默认撤回，可加 "keepOnComplete": true 保留。',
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

export interface OneBotAdapterConfig {
  instanceId?: string;
  onInstanceReady?: (service: OneBotAdapterService) => void;
  mode?: 'disabled' | 'forward' | 'reverse';
  wsUrl?: string;
  reverseHost?: string;
  reversePort?: number;
  reversePath?: string;
  accessToken?: string;
  actionTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  heartbeatTimeoutMs?: number;
  forwardThresholdChars?: number;
  replyWithQuote?: boolean;
  allowSelfMessage?: boolean;
  preAckEmoji?: unknown;
  pathMapping?: unknown;
  onReverseListening?: (port: number) => void;
  onServerError?: (err: Error) => void;
  requireConnection?: boolean;
}

export interface OneBotAdapterService {
  updateConfig(config: OneBotAdapterConfig): void;
  status(): { state: OneBotWsTransport['state']; mode: 'forward' | 'reverse' | 'disabled' };
}

declare module '../../host/context.ts' {
  interface Context { onebotAdapter: OneBotAdapterService }
}

function connectionConfig(config: OneBotAdapterConfig) {
  if (config.mode === undefined && config.wsUrl) throw new Error('OneBot 连接需要明确指定 mode');
  return {
    mode: config.mode ?? 'disabled',
    wsUrl: config.wsUrl ?? '',
    reverseHost: config.reverseHost ?? '127.0.0.1',
    reversePort: config.reversePort ?? 6199,
    reversePath: config.reversePath ?? '/onebot/v11/ws',
    accessToken: config.accessToken?.trim() ?? '',
    reconnectBaseMs: Math.max(50, config.reconnectBaseMs ?? 1000),
    reconnectMaxMs: Math.max(50, config.reconnectMaxMs ?? 30_000),
    handshakeTimeoutMs: Math.max(100, Math.floor(Number(config.handshakeTimeoutMs) || 10_000)),
    heartbeatTimeoutMs: config.heartbeatTimeoutMs,
  } as const;
}

export function connectionFingerprint(config: OneBotAdapterConfig): string {
  return JSON.stringify(connectionConfig(config));
}

function strategyConfig(config: OneBotAdapterConfig) {
  return {
    actionTimeoutMs: Math.max(100, config.actionTimeoutMs ?? 15_000),
    forwardThresholdChars: config.forwardThresholdChars ?? 1500,
    replyWithQuote: config.replyWithQuote === true,
    allowSelfMessage: config.allowSelfMessage === true,
    preAckEmoji: normalizePreAckEmoji(config.preAckEmoji, { emojis: [] }),
    pathMapping: normalizePathMappings(config.pathMapping),
  };
}

export interface OneBotVersionInfo {
  appName: string;
  appVersion: string;
  protocolVersion: string;
  dialect: 'napcat' | 'snowluma' | 'lagrange' | 'unknown';
}

interface PendingAction {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function detectDialect(appName: string): OneBotVersionInfo['dialect'] {
  const lower = appName.toLowerCase();
  if (lower.includes('napcat')) return 'napcat';
  if (lower.includes('snowluma') || lower.includes('llonebot') || lower.includes('lucky')) {
    return 'snowluma';
  }
  if (lower.includes('lagrange')) return 'lagrange';
  return 'unknown';
}

/**
 * OneBot v11 + NapCat/SnowLuma 出站动作白名单。
 *
 * 只放行聊天闭环、群管、文件目录与只读媒体能力；凭据读取、进程重启、
 * QQ 空间、闪传/在线文件、私有流式传输等危险动作永不进入这里。
 */
export const ONEBOT_ACTIONS = [
  // status
  'get_login_info', 'get_version_info', 'get_status', 'get_group_list',
  'get_group_member_list', 'get_group_member_info', 'get_stranger_info', 'get_friend_list',
  'can_send_image', 'can_send_record', 'get_group_at_all_remain', 'get_group_honor_info',
  'get_essence_msg_list', 'get_group_shut_list', 'get_recent_contact', 'get_group_info_ex',
  // send
  'send_group_msg', 'send_private_msg',
  // file
  'get_group_file_system_info', 'get_group_root_files', 'get_group_files_by_folder',
  'get_group_file_url', 'upload_group_file', 'delete_group_file', 'create_group_file_folder',
  'delete_group_folder', 'move_group_file', 'rename_group_file', 'upload_private_file',
  'get_private_file_url',
  // account
  'set_qq_profile', 'set_qq_avatar', 'set_online_status',
  // media
  'get_image', 'get_record', 'fetch_ptt_text',
  // friend / interact
  'send_like', 'set_friend_remark', 'send_poke', 'group_poke', 'friend_poke',
  'set_msg_emoji_like',
  // message
  'get_msg', 'get_forward_msg', 'get_group_msg_history', 'get_friend_msg_history',
  'delete_msg', 'send_group_forward_msg', 'send_private_forward_msg', 'mark_msg_as_read',
  '_get_group_notice', 'get_group_system_msg',
  // group
  'get_group_info', 'set_essence_msg', 'delete_essence_msg', '_send_group_notice',
  '_del_group_notice', 'set_group_card', 'set_group_kick', 'set_group_ban',
  'set_group_whole_ban', 'set_group_name', 'set_group_leave', 'set_group_admin',
  'set_group_special_title', 'set_group_portrait', 'set_group_sign', 'send_group_sign',
  // request
  'delete_friend', 'set_friend_add_request', 'set_group_add_request',
] as const;

/** 把 AstrBot `reply_with_quote` 策略应用到回复内容；显式 quote 永远优先。 */
function pttTextOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ['text', 'ptt_text'] as const) {
    const text = record[key];
    if (typeof text === 'string' && text.trim()) return text.trim();
  }
  return pttTextOf(record.data) ?? pttTextOf(record.result);
}

export function applyReplyQuotePolicy(
  content: ReplyContent,
  replyWithQuote: boolean,
): ReplyContent {
  return typeof content === 'string'
    ? { text: content, quote: replyWithQuote }
    : { ...content, quote: content.quote ?? replyWithQuote };
}

export async function apply(ctx: Context, config: OneBotAdapterConfig = {}): Promise<void> {
  const route = botInstanceRoute('onebot', config.instanceId);
  const { adapterId, network } = route;
  let strategy = strategyConfig(config);
  const connection = connectionConfig(config);
  const log = pluginLogger(ctx, `adapter-${adapterId}`);

  let echoSeq = 1;
  const echoPrefix = config.instanceId === undefined ? 'ks' : `ks_${adapterId}`;
  let selfId = '';
  let versionInfo: OneBotVersionInfo | undefined;

  const pendingActions = new Map<string, PendingAction>();
  // 群名查询和 ingress 门控都可能异步。只跟踪在途标识，不为撤回保留正文。
  const pendingInputs = new Map<string, AbortController>();
  const groupNameCache = new Map<string, { name: string; expiresAt: number }>();
  /** 分段发泡的取消源：断连/卸载时中止剩余的泡间等待。 */
  let sendAbort = new AbortController();
  /** Bot 已发消息 ID 的本地 LRU：用于 isReplyToBot 判定，避免归一化阶段 get_msg。 */
  const sentMessageIds = new Set<string>();
  const rememberSentMessage = (messageId: unknown): void => {
    const id = messageId === undefined || messageId === null ? '' : String(messageId).trim();
    if (!id) return;
    sentMessageIds.delete(id);
    sentMessageIds.add(id);
    while (sentMessageIds.size > 256) {
      const oldest = sentMessageIds.values().next().value;
      if (oldest === undefined) break;
      sentMessageIds.delete(oldest);
    }
  };
  const isBotMessageId = (messageId: string): boolean => sentMessageIds.has(String(messageId).trim());

  const rejectAllPending = (reason: string) => {
    for (const [echo, item] of pendingActions.entries()) {
      clearTimeout(item.timer);
      item.reject(Object.assign(new Error(reason), { code: 'ADAPTER_DISCONNECTED' }));
      pendingActions.delete(echo);
    }
  };

  // 先声明后赋值：transport 在下方创建（需要引用上面的回调），无法写成 const 初始化
  // eslint-disable-next-line prefer-const
  let transport: OneBotWsTransport;

  const callAction = (
    action: string,
    params: Record<string, unknown> = {},
    timeoutMs = strategy.actionTimeoutMs,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      if (!transport.isOpen) {
        reject(Object.assign(new Error(`OneBot WebSocket is not connected (action=${action})`), { code: 'ADAPTER_DISCONNECTED' }));
        return;
      }
      if (!ready && !/^(?:_?get_|can_|fetch_ptt_text$)/.test(action)) {
        reject(Object.assign(new Error('OneBot account is not ready'), { code: 'ADAPTER_DISCONNECTED' }));
        return;
      }
      const echo = `${echoPrefix}_${Date.now()}_${echoSeq++}`;
      const clear = () => {
        clearTimeout(timer);
        pendingActions.delete(echo);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        clear();
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        clear();
        reject(Object.assign(new Error(`OneBot action "${action}" timed out after ${timeoutMs}ms`), { code: 'ACTION_TIMEOUT' }));
      }, timeoutMs);

      pendingActions.set(echo, {
        resolve: (value) => { clear(); resolve(value); },
        reject: (error) => { clear(); reject(error); },
        timer,
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        transport.sendJson({ action, params, echo });
      } catch (err) {
        clear();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  const sendReply = async (
    sessionId: string,
    content: ReplyContent | OutboundMessage,
    replyToMessageId?: string,
    signal: AbortSignal = sendAbort.signal,
  ): Promise<AdapterSendResult> => {
    if (!transport.isOpen) return { notSent: 'OneBot WebSocket is not connected' };
    if (!ready) return { notSent: 'OneBot account is not ready' };
    const { actionTimeoutMs, pathMapping, forwardThresholdChars } = strategy;
    const mappedContent = mapDeliveryContentPaths(content, pathMapping);
    const plan = buildOneBotSendPlan({
      sessionId,
      content: mappedContent,
      replyToMessageId,
      selfId,
      forwardThresholdChars,
    });
    const files = typeof mappedContent === 'string' ? [] : (mappedContent.files ?? []);
    const uploads = buildOneBotFileUploadRequests({ sessionId, files });
    if (plan.requests.length === 0 && uploads.length === 0) {
      return { notSent: files.length ? 'OneBot file was rejected' : 'Empty OneBot message' };
    }
    let firstMessageId: string | undefined;
    for (let index = 0; index < plan.requests.length; index += 1) {
      if (index > 0) {
        const ready = await waitForSegmentDelay(plan.delaysMs[index] ?? 0, signal);
        if (!ready) throw new Error('OneBot segmented send cancelled');
      }
      if (signal.aborted) throw new Error('OneBot segmented send cancelled');
      const req = plan.requests[index]!;
      const result = await callAction(req.action, req.params, actionTimeoutMs, signal);
      if (result && typeof result === 'object') {
        const messageId = (result as { message_id?: unknown }).message_id;
        if (messageId !== undefined && messageId !== null && String(messageId).trim()) {
          firstMessageId ??= String(messageId).trim();
          rememberSentMessage(messageId);
        }
      }
    }

    // 文件：OneBot 用独立的 upload_group_file / upload_private_file 动作，
    // 不能塞进消息段（部分协议端会静默丢弃）。逐个投递，单个失败降级为 file 段。
    const isGroup = sessionId.startsWith('group:');
    const targetIdRaw = sessionId.replace(/^(group|private):/, '');
    const numericId = /^\d+$/.test(targetIdRaw) ? Number(targetIdRaw) : targetIdRaw;
    for (const upload of uploads) {
      signal.throwIfAborted();
      try {
        await callAction(upload.action, upload.params, actionTimeoutMs, signal);
      } catch (err) {
        signal.throwIfAborted();
        if (!(err instanceof OneBotActionRejected)) throw err;
        log.warn(`文件上传失败（尝试 file 段降级）: ${upload.params.name}`, err);
        const fallbackFile = String(upload.params.file ?? '');
        if (!fallbackFile) continue;
        try {
          await callAction(isGroup ? 'send_group_msg' : 'send_private_msg', {
            ...(isGroup ? { group_id: numericId } : { user_id: numericId }),
            message: [{
              type: 'file',
              data: { file: fallbackFile, ...(upload.params.name ? { name: upload.params.name } : {}) },
            }],
          }, actionTimeoutMs, signal);
        } catch (fallbackErr) {
          signal.throwIfAborted();
          throw new Error('OneBot file upload and fallback failed', { cause: fallbackErr });
        }
      }
    }
    if (uploads.length < files.length) throw new Error('OneBot file was rejected');
    return firstMessageId ? { messageId: firstMessageId } : {};
  };

  /** 仅按需路径调用：单次 3s 上限，由 PlatformManager/TurnRunner 再套整体预算。 */
  const resolveReplyMessageById = async (
    messageId: string,
  ): Promise<ReturnType<typeof resolveReplyFromRaw> | undefined> => {
    const numId = /^-?\d+$/.test(messageId) ? Number(messageId) : messageId;
    const data = await callAction('get_msg', { message_id: numId }, 3000);
    return data && typeof data === 'object'
      ? resolveReplyFromRaw(data as OneBotRawMessage, messageId)
      : undefined;
  };

  const resolveForwardMessageById = async (
    forwardId: string,
  ): Promise<ReturnType<typeof resolveForwardFromRaw>> => {
    const data = await callAction('get_forward_msg', { id: forwardId }, 3000);
    return resolveForwardFromRaw(data);
  };

  /** SILK/AMR 转码：get_record 是扩展动作，3s 内拿不到就回退原链接，绝不卡住入站。 */
  const getRecordForAsr = (file: string, signal: AbortSignal): Promise<unknown> =>
    callAction('get_record', { file, out_format: 'mp3' }, Math.min(strategy.actionTimeoutMs, 3000), signal);

  const getGroupNameCached = async (groupId: string): Promise<string | undefined> => {
    const now = Date.now();
    const cached = groupNameCache.get(groupId);
    if (cached && cached.expiresAt > now) return cached.name;
    const numId = /^\d+$/.test(groupId) ? Number(groupId) : groupId;
    const data = (await callAction('get_group_info', { group_id: numId })) as
      | { group_name?: string }
      | undefined;
    const resolved = data?.group_name?.trim();
    if (resolved) {
      groupNameCache.set(groupId, { name: resolved, expiresAt: now + 10 * 60_000 });
    }
    return resolved;
  };

  const probeVersionInfo = async (signal: AbortSignal) => {
    try {
      const data = (await callAction('get_version_info', {})) as Record<string, unknown> | undefined;
      if (!signal.aborted && data && typeof data === 'object') {
        const appName = String(data.app_name ?? 'unknown');
        versionInfo = {
          appName,
          appVersion: String(data.app_version ?? ''),
          protocolVersion: String(data.protocol_version ?? '11'),
          dialect: detectDialect(appName),
        };
      }
    } catch {
      // Non-fatal
    }
  };

  let disconnectedAt = 0;
  let disconnectedReason = '';
  const lifetime = new AbortController();
  let ready = false;
  let offline = false;
  // selfId 固定本条 socket 的账号以检测换号；离线后必须重新取得身份证据。
  let accountVerified = false;
  let lastAccountId: string | undefined;
  // 回合按账号而不是 socket 存活。断线暂停发送；只有确认同号后，旧回合才能继续。
  let account = new AbortController();
  const retireAccount = () => {
    account.abort();
    account = new AbortController();
    lastAccountId = undefined;
  };
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  let activeProbe: AbortController | undefined;
  const cancelProbe = () => {
    activeProbe?.abort();
    activeProbe = undefined;
  };
  const clearProbeTimer = () => {
    clearTimeout(probeTimer);
    probeTimer = undefined;
  };
  const gate: DeliveryGate = {
    get ready() { return ready && transport.isOpen; },
    get accountId() { return selfId || (!ready ? lastAccountId : undefined); },
    signal: lifetime.signal,
  };
  ctx.on('platform/delivery-gate', id => id === adapterId ? gate : undefined);

  const acceptAccount = (id: string) => {
    if (lastAccountId && lastAccountId !== id) retireAccount();
    if (selfId && selfId !== id) {
      transport.disconnectChangedAccount();
      return false;
    }
    selfId = lastAccountId = id;
    accountVerified = true;
    return true;
  };

  // 状态只说明在线，不能证明仍是原账号。无身份的在线帧也不能作废在途登录查询。
  const awaitingAccount = () => !accountVerified && !!lastAccountId;
  const setOnline = (online: boolean) => {
    if (!transport.isOpen || lifetime.signal.aborted) return;
    if (online && awaitingAccount()) {
      if (!offline) return; // 同一在线期的心跳不能重启登录查询，也不能绕过失败后的退避。
      // 离线期只可能在等计时器或 get_status；恢复信号比在途状态更新。
      offline = false;
      cancelProbe();
      void probeAccount();
      return;
    }
    cancelProbe();
    offline = !online;
    if (!online) {
      ready = accountVerified = false;
      sendAbort.abort();
      scheduleProbe();
    } else if (!ready) {
      ready = true;
      clearProbeTimer();
      if (sendAbort.signal.aborted) sendAbort = new AbortController();
      ctx.emit('platform/delivery-ready', adapterId);
    }
  };

  // 无心跳的桥可用只读探测恢复；只有未就绪时复查，不轮询正常账号。
  function scheduleProbe() {
    if (ready || probeTimer || activeProbe || !transport.isOpen || lifetime.signal.aborted) return;
    probeTimer = setTimeout(() => {
      void probeAccount();
    }, 10_000);
    probeTimer.unref?.();
  }

  async function probeAccount(onConnect = false): Promise<Record<string, unknown> | undefined> {
    if (ready || activeProbe || !transport.isOpen || lifetime.signal.aborted) return;
    clearProbeTimer();
    const probe = activeProbe = new AbortController();
    const current = () => activeProbe === probe && transport.isOpen && !lifetime.signal.aborted;
    const query = (action: 'get_login_info' | 'get_status') =>
      callAction(action, {}, Math.min(strategy.actionTimeoutMs, 5000), probe.signal).catch(() => undefined);
    try {
      // 只有初连或未知账号允许登录失败后回落到状态；恢复验号失败交给下一轮计时。
      const fallbackToStatus = !offline && (onConnect || !lastAccountId);
      if (offline) {
        const online = onlineStatus(await query('get_status'));
        if (!current() || online === undefined) return;
        if (!online || accountVerified) {
          setOnline(online);
          return;
        }
        offline = false;
      }
      const login = await query('get_login_info') as Record<string, unknown> | undefined;
      if (!current()) return;
      if (onlineStatus(login) === false) {
        setOnline(false);
        return;
      }
      const id = qqId(login?.user_id);
      if (id && acceptAccount(id)) {
        setOnline(true);
        return login;
      }
      if (!fallbackToStatus || !current()) return;
      const online = onlineStatus(await query('get_status'));
      if (current() && online !== undefined) setOnline(online);
    } finally {
      // 旧连接或旧离线期的清理不能撤掉新探测，也不能提前安排下一次重试。
      if (activeProbe === probe) {
        activeProbe = undefined;
        scheduleProbe();
      }
    }
  }

  /**
   * 接入提醒：连接建立（含 NapCat 自动重连）写入运行日志（WebUI 日志流可见）。
   * 断开时通道已断，因此不尝试发消息，只记 warn 日志；断开时间/原因留到下一次接入日志里说明。
   */
  const announceConnected = async (signal: AbortSignal): Promise<void> => {
    const [, login] = await Promise.all([probeVersionInfo(signal), probeAccount(true)]);
    if (signal.aborted || !gate.ready) return;
    const uin = String(login?.user_id ?? '') || selfId || '未知';
    const nickname = typeof login?.nickname === 'string' ? login.nickname.trim() : '';
    const app = versionInfo ? `${versionInfo.appName} ${versionInfo.appVersion}`.trim() : '未知协议端';
    const lastBreak = disconnectedAt
      ? ` · 上次断开 ${new Date(disconnectedAt).toLocaleString('zh-CN', { hour12: false })}${disconnectedReason ? `（${disconnectedReason}）` : ''}`
      : ' · 本次启动后首次接入';
    log.info(`OneBot 已接入：QQ ${uin}${nickname ? `（${nickname}）` : ''} · ${app}${lastBreak}`);
  };

  const handleIncomingFrame = async (rawText: string) => {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      return;
    }

    if (!payload || typeof payload !== 'object' || lifetime.signal.aborted) return;
    if (typeof payload.echo === 'string' && pendingActions.has(payload.echo)) {
      const pending = pendingActions.get(payload.echo)!;
      pendingActions.delete(payload.echo);
      clearTimeout(pending.timer);
      if (payload.status === 'ok' && payload.retcode === 0) {
        pending.resolve(payload.data);
      } else if (payload.status === 'failed' && typeof payload.retcode === 'number'
        && payload.retcode !== 0 && payload.retcode !== 1) {
        const msg = String(payload.wording ?? payload.message ?? `retcode=${payload.retcode}`);
        // Some bridges use the same retcode for a disabled action and one they
        // do not implement. Classify only the documented, explicit responses.
        const failure = new OneBotActionRejected(`OneBot action failed: ${msg}`);
        if (payload.retcode === 1404 && msg === 'NERONET_ACTION_DISABLED') Object.assign(failure, { code: 'ACTION_DISABLED' });
        if (payload.retcode === 1404 && msg === 'NERONET_ACTION_NOT_SUPPORTED') Object.assign(failure, { code: 'ACTION_UNSUPPORTED' });
        pending.reject(failure);
      } else {
        pending.reject(new Error('Unconfirmed OneBot action result'));
      }
      return;
    }

    const postType = payload.post_type;
    if (!postType || !transport.isOpen) return;
    const frameSelf = qqId(payload.self_id);
    if (frameSelf && !acceptAccount(frameSelf)) return;
    const effectiveSelfId = selfId
      || (payload.self_id !== undefined ? String(payload.self_id) : '');

    // OneBot 的 message_sent 与部分协议端的自身 message 回显都必须挡在主链最前端，
    // 否则会被当作群友发言写入旁听流水，污染记忆与决策链路。
    if (!strategy.allowSelfMessage) {
      if (postType === 'message_sent') return;
      if (
        postType === 'message'
        && effectiveSelfId
        && payload.user_id !== undefined
        && String(payload.user_id) === effectiveSelfId
      ) {
        return;
      }
    }

    if (postType === 'meta_event') {
      if (payload.meta_event_type === 'heartbeat') {
        transport.resetHeartbeatWatchdog(
          typeof payload.interval === 'number' ? payload.interval : undefined,
        );
        const online = onlineStatus(payload.status);
        if (online !== undefined) setOnline(online);
        else if (!offline && frameSelf && payload.status === undefined) setOnline(true);
      } else if (payload.meta_event_type === 'lifecycle') {
        if (payload.sub_type === 'disable') setOnline(false);
        if (payload.sub_type === 'enable') setOnline(true);
      }
      return;
    }

    if (postType === 'notice' || postType === 'request') {
      if (postType === 'notice' && payload.notice_type === 'bot_offline') setOnline(false);
      if (postType === 'notice' && payload.notice_type === 'bot_status') {
        const online = onlineStatus(payload.status) ?? onlineStatus(payload);
        if (online !== undefined) setOnline(online);
      }
      const notice = normalizeOneBotNotice(payload as OneBotRawEvent, route);
      if (notice) {
        if (postType === 'notice' && (payload.notice_type === 'group_recall' || payload.notice_type === 'friend_recall')
          && notice.messageId && notice.userId) {
          // user_id 是原作者，operator_id 可能是群管理者。仅使对应来源失效，不代人取消后台任务。
          const session = notice.groupId ? `group:${notice.groupId}` : `private:${notice.userId}`;
          const invalidated = ctx.get('ingress')?.invalidateSource?.({
            platform: adapterId, kind: 'recall', senderId: notice.userId, messageId: notice.messageId,
            scopeKey: notice.groupId ? `${network}:group:${notice.groupId}` : `${network}:private:${notice.userId}`,
          });
          if (!invalidated) pendingInputs.get(`${session}:${notice.userId}:${notice.messageId}`)?.abort();
        }
        // 退群收权走 PlatformManager → onNotice → PrivacyWall.handleNotice；
        // 失败不影响后续 bot/platform-event 派发（qq-sense / qq-notify 仍要收到）。
        try {
          const platform = ctx.get('platform') as { ingestNotice?: (input: { adapterId: string; raw: unknown }) => unknown } | undefined;
          platform?.ingestNotice?.({ adapterId, raw: notice.raw });
        } catch (err) {
          log.error('notice ingest failed', err);
        }
        const callbacks = ctx.events.dispatch('parallel', ['bot/platform-event', notice]);
        await Promise.all(
          callbacks.map(async (cb) => {
            try {
              await cb(notice);
            } catch (err) {
              log.error('bot/platform-event listener error', err);
            }
          }),
        );
      }
      return;
    }

    if (postType === 'message') {
      if (awaitingAccount()) return;
      const rawMsg = payload as OneBotRawMessage;
      const isGroup = rawMsg.message_type === 'group';
      if ((isGroup ? qqId(rawMsg.group_id) : rawMsg.message_type === 'private') && qqId(rawMsg.user_id) && rawMsg.message_id !== undefined) {
        setOnline(true);
      }
      const msgId = rawMsg.message_id !== undefined ? String(rawMsg.message_id) : undefined;
      const targetSessionId = isGroup
        ? `group:${rawMsg.group_id ?? 'unknown'}`
        : `private:${rawMsg.user_id ?? 'unknown'}`;

      const key = msgId && `${targetSessionId}:${rawMsg.user_id}:${msgId}`;
      if (key && pendingInputs.has(key)) return;
      const input = new AbortController();
      if (key) pendingInputs.set(key, input);
      const accountSignal = account.signal;
      const signal = AbortSignal.any([lifetime.signal, accountSignal, input.signal]);
      const connectionSignal = sendAbort.signal;
      try {
        const event = await normalizeOneBotMessage({
          raw: rawMsg, route, selfId, isBotMessageId,
          getGroupName: getGroupNameCached,
          getRecord: getRecordForAsr,
          replyFn: async (content) => {
            const normalized = applyReplyQuotePolicy(content, strategy.replyWithQuote);
            const result = await sendReply(targetSessionId, normalized, msgId, AbortSignal.any([sendAbort.signal, signal]));
            if ('notSent' in result) throw new Error(result.notSent);
          },
        });
        if (signal.aborted || connectionSignal.aborted) return;
        const ingress = ctx.get('ingress');
        if (!ingress) throw new Error('ingress 未装配：入站主链缺失（v1 dispatch 已在 2.1.11 移除）');
        if (accountVerified && selfId && event.botUid === selfId && qqId(rawMsg.user_id)
          && (typeof rawMsg.message_id === 'string' || Number.isSafeInteger(rawMsg.message_id)) && msgId && /^[\w-]{1,128}$/.test(msgId)
          && (isGroup ? qqId(rawMsg.group_id) : rawMsg.message_type === 'private')) {
          markTransportInput(event, accountSignal, signal);
        }
        await ingress.submit(event, signal);
      } finally {
        if (key) pendingInputs.delete(key);
      }
    }
  };

  transport = new OneBotWsTransport({
    ...connection,
    onReverseListening: config.onReverseListening,
    onServerError: config.onServerError,
    onFrame: (text) => {
      void handleIncomingFrame(text).catch((err) => {
        log.error('frame processing error', err);
      });
    },
    onConnected: () => {
      sendAbort = new AbortController();
      void announceConnected(sendAbort.signal).catch((error) => log.warn('OneBot 接入通知失败', error));
    },
    onDisconnected: (reason) => {
      cancelProbe();
      ready = offline = accountVerified = false;
      clearProbeTimer();
      if (!lastAccountId) retireAccount();
      selfId = '';
      versionInfo = undefined;
      sentMessageIds.clear();
      groupNameCache.clear();
      preAckReactions.clear();
      sendAbort.abort();
      if (!lifetime.signal.aborted) sendAbort = new AbortController();
      disconnectedAt = Date.now();
      disconnectedReason = reason;
      if (!lifetime.signal.aborted) log.warn(`OneBot 连接断开：${reason}（协议端会自动重连）`);
      rejectAllPending(reason);
    },
  });

  const shutdown = () => {
    lifetime.abort();
    sendAbort.abort();
    return transport.dispose();
  };
  ctx.effect(() => shutdown);
  const service: OneBotAdapterService = {
    updateConfig: (next) => { strategy = strategyConfig(next); },
    status: () => ({ mode: connection.mode, state: transport.isOpen && !ready ? offline ? 'unavailable' : 'connecting' : transport.state }),
  };
  if (config.instanceId === undefined) ctx.provide('onebotAdapter', service);
  else config.onInstanceReady?.(service);

  const preAckReactions = new Map<string, { messageId: string; emoji: string; keepOnComplete: boolean }>();
  const preAckKey = (event: UnifiedMessageEvent): string =>
    `${event.sessionId}:${event.messageId ?? ''}`;
  ctx.on('turn/started', (turn: TurnStarted) => {
    const { event } = turn;
    if (lifetime.signal.aborted || event.platform !== adapterId || !event.messageId) return;
    const emoji = pickPreAckEmoji(strategy.preAckEmoji);
    if (!emoji) return;
    const key = preAckKey(event);
    preAckReactions.set(key, { messageId: event.messageId, emoji, keepOnComplete: strategy.preAckEmoji.keepOnComplete });
    const messageId = /^-?\d+$/.test(event.messageId) ? Number(event.messageId) : event.messageId;
    void callAction('set_msg_emoji_like', {
      message_id: messageId,
      emoji_id: emoji,
      set: true,
    }, Math.min(strategy.actionTimeoutMs, 3000)).catch((error) => {
      preAckReactions.delete(key);
      log.warn('预回应表情设置失败（忽略）', error);
    });
  });
  ctx.on('turn/completed', (turn: TurnCompleted) => {
    const { event } = turn;
    if (lifetime.signal.aborted || event.platform !== adapterId || !event.messageId) return;
    const key = preAckKey(event);
    const pending = preAckReactions.get(key);
    if (!pending) return;
    preAckReactions.delete(key);
    if (pending.keepOnComplete) return;
    const messageId = /^-?\d+$/.test(pending.messageId)
      ? Number(pending.messageId)
      : pending.messageId;
    void callAction('set_msg_emoji_like', {
      message_id: messageId,
      emoji_id: pending.emoji,
      set: false,
    }, Math.min(strategy.actionTimeoutMs, 3000)).catch((error) => {
      log.warn('预回应表情撤回失败（忽略）', error);
    });
  });

  const platform = ctx.get('platform');
  if (platform) {
    const adapter: PlatformAdapter = {
      id: adapterId,
      network,
      close: shutdown,
      capabilities: {
        streaming: false,
        quote: true,
        forward: true,
        segmentedReply: true,
        richSegments: true,
        actions: [
          ...ONEBOT_ACTIONS,
        ],
      },
      send: async (target, content) => {
        const signal = target.signal ? AbortSignal.any([sendAbort.signal, target.signal]) : sendAbort.signal;
        if (target.signal?.aborted) return { notSent: 'delivery_cancelled' };
        return sendReply(
          `${target.chatType}:${target.targetId}`,
          { ...content, quote: content.quote ?? strategy.replyWithQuote },
          target.replyToMessageId,
          signal,
        );
      },
      callRawAction: (action, params) => callAction(action, params ?? {}),
      async fetchVoiceTranscript(messageId, signal) {
        const message_id = /^-?\d+$/.test(messageId) ? Number(messageId) : messageId;
        return pttTextOf(await callAction('fetch_ptt_text', { message_id }, 3000, signal));
      },
      resolveReplyMessage: (messageId) => resolveReplyMessageById(messageId),
      resolveForwardMessage: (forwardId) => resolveForwardMessageById(forwardId),
    };
    const disposePlatform = platform.registerAdapter(adapter);
    ctx.effect(() => () => {
      void disposePlatform();
    });
  }

  if (config.requireConnection) return transport.startConnected();
  transport.start();
}
