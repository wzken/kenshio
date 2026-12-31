import type { ChatType, ForwardNode } from '../contracts.ts';
import type { Endpoint, ScopeKey, SenderRole } from '../ledger/contracts.ts';

// ---------- 统一接入枢纽（PlatformManager） ----------

export type PlatformCapability =
  | 'streaming'
  | 'quote'
  | 'forward'
  | 'segmentedReply'
  | 'richSegments'
  | 'actions';

export interface AdapterCapabilities {
  streaming: boolean;
  quote: boolean;
  forward: boolean;
  segmentedReply: boolean;
  richSegments: boolean;
  nativeImages?: boolean;
  nativeRecords?: boolean;
  /** 适配器支持的原始动作白名单（callRawAction 只放行这里列出的动作）。 */
  actions: readonly string[];
}

export type DeliverableKind = 'markdown' | 'code' | 'image' | 'table' | 'file';

/** 显式交稿产物。`path` 必须已由工具侧锁定在会话工作区或受控 spill 目录内。 */
export interface Deliverable {
  path: string;
  title?: string;
  mime?: string;
  kind: DeliverableKind;
}

/**
 * WebChat 内联动作卡片协议（fenced block `action-card`）。
 * 卡片本身零副作用：只有用户点击后才会发送 prompt 或导航到白名单 Studio 路由。
 */
export type ActionCardAction =
  | { label: string; kind: 'prompt'; prompt: string }
  | { label: string; kind: 'navigate'; route: string }
  | { label: string; kind: 'approval'; requestId: string; allow: boolean };

export interface ActionCard {
  title: string;
  description?: string;
  actions: ActionCardAction[];
}

/** 出站消息（v2 原语）；能力协商按字段映射到 AdapterCapabilities。 */
export interface OutboundMessage {
  text?: string;
  textAsVoiceFallback?: boolean;
  /** 分段气泡；需要 `segmentedReply` 能力，否则合并为单条。 */
  segments?: readonly string[];
  /** 与 `segments` 对齐的泡间延迟（毫秒）；首元素不参与等待，适配器可裁剪上限。 */
  segmentDelaysMs?: readonly number[];
  quote?: boolean | string;
  forward?: boolean;
  forwardNodes?: readonly ForwardNode[];
  images?: readonly string[];
  /** 显式交稿产物；不支持预览的适配器自动降级为 `files`。 */
  deliverables?: readonly Deliverable[];
  videos?: readonly string[];
  records?: readonly string[];
  files?: readonly { name?: string; file?: string; url?: string }[];
  faces?: readonly number[];
  ats?: readonly string[];
  jsonCards?: readonly string[];
  shares?: readonly { url: string; title?: string; content?: string; image?: string }[];
  /** 流式增量渲染；需要 `streaming` 能力，否则缓冲后一次投递。 */
  stream?: boolean;
}

export interface DeliveryTarget {
  adapterId: string;
  endpoint: Endpoint;
  scopeKey: ScopeKey;
  chatType: ChatType;
  targetId: string;
  threadId?: string;
  /** 原入站消息，用于适配器的默认引用策略。 */
  replyToMessageId?: string;
  /** Cancels delivery steps that have not started. */
  signal?: AbortSignal;
}

export type AdapterSendResult =
  | { messageId?: string }
  /** The adapter can prove it did not start any part of this delivery. */
  | { notSent: string };

/**
 * 平台按需引用解析结果（只读、轻量）。
 * 仅由 TurnRunner 在门控通过后调用；归一化阶段绝不触发。
 */
export interface PlatformReferenceOptions {
  signal?: AbortSignal;
  /** 单次拉取上限；适配器/PlatformManager 双保险。 */
  timeoutMs?: number;
}

export interface ResolvedReplyMessage {
  messageId: string;
  senderId?: string;
  senderName?: string;
  text?: string;
  images?: readonly string[];
  /** 语音/文件等非文本标记，避免转发内大批量媒体拖慢链路。 */
  flags?: readonly string[];
}

export interface ResolvedForwardNode {
  senderName?: string;
  text?: string;
  images?: readonly string[];
  flags?: readonly string[];
  /** 嵌套合并转发 ID；由 TurnRunner 递归解析并做深度/环路护栏。 */
  forwardId?: string;
  forwardIds?: readonly string[];
}

export interface PlatformAdapter {
  readonly id: string;
  /** 逻辑记忆域，例如 `qq`、`web` 或 `telegram`，可与适配器 ID 不同。 */
  readonly network: string;
  /** Bot 自身账号 ID：用于入站防自回环。 */
  readonly selfId?: string;
  readonly capabilities: AdapterCapabilities;
  send(target: DeliveryTarget, content: OutboundMessage): Promise<AdapterSendResult | void>;
  /** 原生流式输出（可选）；仅 capabilities.streaming=true 的适配器实现。 */
  sendStream?(
    target: DeliveryTarget,
    chunks: AsyncIterable<string>,
  ): Promise<AdapterSendResult | void>;
  callRawAction?(action: string, params?: Record<string, unknown>): Promise<unknown>;
  fetchVoiceTranscript?(messageId: string, signal: AbortSignal): Promise<string | undefined>;
  /** 按需解析被引用消息；缺省表示适配器不支持，TurnRunner 会优雅降级。 */
  resolveReplyMessage?(
    messageId: string,
    options?: PlatformReferenceOptions,
  ): Promise<ResolvedReplyMessage | undefined>;
  /** 按需解析合并转发；返回单层节点，嵌套 forwardId 由 TurnRunner 递归处理。 */
  resolveForwardMessage?(
    forwardId: string,
    options?: PlatformReferenceOptions,
  ): Promise<readonly ResolvedForwardNode[] | undefined>;
  close?(): Promise<void> | void;
}

export interface AdapterInfo {
  id: string;
  network: string;
  selfId?: string;
  capabilities: AdapterCapabilities;
}

export interface PlatformNotice {
  adapterId: string;
  /** 归一化后的标准类型；未知原始类型统一为 `unknown` 并保留 raw。 */
  kind: PlatformNoticeKind;
  /** 原始 notice_type（诊断用）。 */
  rawKind?: string;
  scopeKey: ScopeKey;
  endpoint?: Endpoint;
  groupId?: string;
  /** 触发事件的主体（如退群者）。 */
  actorId?: string;
  /** 被操作对象（如被禁言者）。 */
  userId?: string;
  messageId?: string;
  receivedAt: number;
  raw?: unknown;
}

export type PlatformNoticeKind =
  | 'group_increase'
  | 'group_decrease'
  | 'group_admin'
  | 'group_recall'
  | 'group_mute'
  | 'friend_add'
  | 'friend_remove'
  | 'unknown';

export interface InboundNoticeInput {
  adapterId: string;
  chatType?: ChatType;
  targetId?: string;
  groupId?: string;
  userId?: string;
  /** 平台原始事件；归一化在 PlatformManager 内完成。 */
  raw: unknown;
  receivedAt?: number;
}

export interface InboundFile {
  /** 原始文件名；落盘前必须再做 basename/字符清洗。 */
  name: string;
  data?: Uint8Array;
  mime?: string;
}

export interface InboundMedia {
  /** 通过回合初步门控后才解析的语音；返回值仍须通过媒体校验。 */
  resolve?: (signal: AbortSignal) => Promise<InboundMedia | undefined>;
  /** 远程地址（可选）；只允许 http(s) 且必须通过 SSRF 校验。 */
  url?: string;
  /** 已下载字节（可选）；有它时做 10MB 上限与 magic bytes 校验。 */
  data?: Uint8Array;
  /** 适配器声明的 MIME；与实际 magic bytes 不符即拒绝。 */
  mime?: string;
  ext?: string;
  /** 协议端声明的（动画）表情包：QQ `image` 段 `sub_type=1` 或 `summary` 含「表情」。 */
  isAnimatedMeme?: boolean;
  /** 协议端原始摘要，如 `[动画表情]`；仅作提示，不参与检索排序。 */
  summary?: string;
  /** 媒体来源类型：普通图片 / QQ 表情 / QQ 商城表情（mface）。 */
  sourceKind?: 'image' | 'qq_meme' | 'qq_mface';
}

export interface InboundMessageInput {
  adapterId: string;
  chatType: ChatType;
  /** 群号或用户 ID。 */
  targetId: string;
  messageId: string;
  senderId: string;
  senderName?: string;
  /** 仅上下文，永不授权。 */
  senderRole?: SenderRole;
  text?: string;
  media?: readonly InboundMedia[];
  /** 被回复消息 ID（轻量引用，不触发网络拉取）。 */
  replyToId?: string;
  /** 合并转发 ID（轻量引用，不触发网络拉取）。 */
  forwardIds?: readonly string[];
  receivedAt?: number;
  raw?: unknown;
}

export interface InboundMessage {
  adapterId: string;
  endpoint: Endpoint;
  scopeKey: ScopeKey;
  chatType: ChatType;
  targetId: string;
  messageId: string;
  senderId: string;
  senderName?: string;
  senderRole?: SenderRole;
  text: string;
  media: readonly InboundMedia[];
  replyToId?: string;
  forwardIds?: readonly string[];
  receivedAt: number;
  raw?: unknown;
}

export type InboundRejectReason =
  | 'duplicate'
  | 'self-loop'
  | 'adapter-unknown'
  | 'invalid-endpoint'
  | 'media-too-large'
  | 'media-magic-mismatch'
  | 'ssrf-blocked'
  | 'empty';

export interface InboundOutcome {
  accepted: boolean;
  reason?: InboundRejectReason;
  message?: InboundMessage;
}

export type PlatformErrorCode =
  | 'ADAPTER_UNKNOWN'
  | 'ADAPTER_DUPLICATE'
  | 'ENDPOINT_INVALID'
  | 'SCOPE_INVALID'
  | 'DELIVERY_FAILED'
  | 'ACTION_UNSUPPORTED'
  | 'ACTION_TIMEOUT'
  | 'ADAPTER_DISCONNECTED'
  | 'MEDIA_REJECTED';

export interface PlatformError extends Error {
  readonly code: PlatformErrorCode;
}

export interface DeliveryRequest {
  scopeKey: ScopeKey;
  content: OutboundMessage;
  signal?: AbortSignal;
  threadId?: string;
  replyToMessageId?: string;
  /** 强制指定适配器；缺省按网络挑一个能力最匹配的。 */
  adapterId?: string;
  /** 期望能力；缺能力时按降级策略处理并在回执里记录。 */
  require?: readonly PlatformCapability[];
}

export interface DeliveryReceipt {
  ok: boolean;
  adapterId: string;
  endpoint: Endpoint;
  scopeKey: ScopeKey;
  messageId?: string;
  /** 本次实际被降级的能力（空数组表示原样投递）。 */
  degraded: readonly PlatformCapability[];
  latencyMs: number;
  error?: string;
  /** The adapter began sending and cannot confirm that nothing reached the recipient. */
  deliveryUnknown?: true;
}

export interface PlatformManagerOptions {
  now?: () => number;
  /** 入站幂等 LRU 容量（默认 2048）。 */
  dedupeLimit?: number;
  /** 入站媒体上限（默认 10MB）。 */
  maxInboundMediaBytes?: number;
  /** 入站音频上限（默认 15MB）；音频在 magic bytes 判定为 audio 后使用该上限。 */
  maxInboundAudioBytes?: number;
  /** callRawAction 默认超时（默认 10s）。 */
  actionTimeoutMs?: number;
  /** SSRF 校验的 DNS 解析器（测试注入；缺省用 node:dns）。 */
  resolveHostAddresses?: (host: string) => Promise<readonly string[]>;
  onInbound?: (message: InboundMessage) => void | Promise<void>;
  onNotice?: (notice: PlatformNotice) => void | Promise<void>;
}

/**
 * 统一接入枢纽：
 * - 传输地址 endpoint 与认知作用域 scopeKey 彻底解耦（换协议零丢记忆）；
 * - 投递按适配器能力自动降级并统一返回 DeliveryReceipt；
 * - 入站公共防护（幂等/自回环/媒体校验/notice 归一化/超时与断连清理）下沉到本层。
 */
export interface PlatformManager {
  registerAdapter(adapter: PlatformAdapter): () => void;
  removeAdapter(adapterId: string): Promise<void>;
  listAdapters(): readonly AdapterInfo[];
  scopeKeyFor(adapterId: string, endpoint: Endpoint): ScopeKey;
  scopeKeyForSession(adapterId: string, sessionId: string): ScopeKey;
  endpointFor(adapterId: string, scopeKey: ScopeKey): Endpoint;
  endpointsFor(scopeKey: ScopeKey): readonly Endpoint[];
  onInbound(handler: (message: InboundMessage) => void | Promise<void>): () => void;
  onNotice(handler: (notice: PlatformNotice) => void | Promise<void>): () => void;
  ingest(input: InboundMessageInput): Promise<InboundOutcome>;
  ingestNotice(input: InboundNoticeInput): PlatformNotice;
  deliver(request: DeliveryRequest): Promise<DeliveryReceipt>;
  /**
   * 按「适配器 + 会话键」投递：`sessionId` 可以是 `group:<gid>` / `private:<uid>`
   * 或已是三段式 scopeKey。适配器未注册时 fail-closed（reject），
   * 供仍以会话键寻址的插件（定时任务结果、管理通知）走统一接入层。
   */
  deliverToSession(
    adapterId: string,
    sessionId: string,
    content: OutboundMessage | string,
  ): Promise<DeliveryReceipt>;
  callRawAction(
    adapterId: string,
    action: string,
    params?: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<unknown>;
  fetchVoiceTranscript(adapterId: string, messageId: string, signal: AbortSignal): Promise<string | undefined>;
  /** 可选的按需引用解析：未实现/不支持/超时统一返回 undefined，不抛异常。 */
  resolveReplyMessage(
    adapterId: string,
    messageId: string,
    options?: PlatformReferenceOptions,
  ): Promise<ResolvedReplyMessage | undefined>;
  resolveForwardMessage(
    adapterId: string,
    forwardId: string,
    options?: PlatformReferenceOptions,
  ): Promise<readonly ResolvedForwardNode[] | undefined>;
  close(): Promise<void>;
}
