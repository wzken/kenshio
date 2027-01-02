import type { Database } from 'better-sqlite3';
import type { ModelTaskRole } from './shared/model-roles.ts';
export type { ModelTaskRole } from './shared/model-roles.ts';
import type {
  AtomRecord,
  CognitiveLedger,
  Distiller,
  PersonaEvolutionRecord,
  RecentHistoryService,
  RecallService,
  ScopeKey,
  SupersedeResult,
  SupersedeRollbackResult,
  WorkingMemoryAssembler,
} from './ledger/contracts.ts';
import type { MediaAsset, MediaVault } from './runtime/media-contracts.ts';
import type {
  Deliverable,
  DeliveryReceipt,
  InboundFile,
  InboundMedia,
  InboundMessage,
  PlatformManager,
  PlatformNotice,
} from './runtime/platform-contracts.ts';
import type {
  StoppableActorScheduler,
  ExplicitStateGraph,
  GraphStepRecord,
  ProactiveScheduler,
  TurnIngress,
} from './engine/contracts.ts';
import type { PipelineRuntimeConfig } from './engine/reply-format.ts';

export type {
  Visibility,
  ScopeKey,
  Endpoint,
  SenderRole,
  ScopeParts,
  EndpointParts,
  PrivacyViewer,
  PrivacyClause,
  PrivacyClauseOptions,
  MemberAliasInput,
  PrivacyWall,
  AtomKind,
  LinkRelation,
  FollowupDirective,
  AtomRecord,
  UtteranceInput,
  ClaimInput,
  DirectiveInput,
  LinkRecord,
  LinkInput,
  SupersedeInput,
  SupersedeResult,
  SupersedeRollbackResult,
  SupersedeBatchRollbackResult,
  MemorySourceTrust,
  ForgetClaimInput,
  MemberAliasRecord,
  LedgerKindStat,
  LedgerScopeOverview,
  LedgerScopeHealth,
  CoreBlock,
  CoreBlockUpsert,
  CoreBlockStore,
  PersonaRecord,
  PersonaPreferences,
  PersonaMemoryMode,
  PersonaContext,
  PersonaCreateInput,
  PersonaPatch,
  PersonaToolMode,
  PersonaEvolutionRecord,
  PersonaEvolutionInput,
  PersonaStore,
  RecentAtomsOptions,
  CognitiveLedger,
  WorkingMemorySegmentName,
  WorkingMemorySegment,
  CurrentStimulus,
  WorkingMemoryInput,
  WorkingMemoryFrame,
  WorkingMemoryAssembler,
  WorkingMemoryOptions,
  RecentHistoryWindow,
  Segment4PromptOptions,
  RecallPath,
  RecallQuery,
  RecallHit,
  RecallFunnel,
  RecallDebug,
  RecallResult,
  RecentHistoryService,
  RecallService,
  RecallOptions,
  DistillClaimCategory,
  DistillClaimDraft,
  DistillRelationDraft,
  DistillSupersedeDraft,
  DistillOutput,
  DistillSkipReason,
  DistillBudgetSnapshot,
  DistillResult,
  Distiller,
  DistillerOptions,
} from './ledger/contracts.ts';
export { ADMIN_DIRECTORY_PATH, MEMBER_ALIAS_TTL_MS, PERSONA_SELF_SCOPE_RE } from './ledger/contracts.ts';
export type {
  MediaRole,
  MediaReviewStatus,
  MediaKind,
  MediaAsset,
  MediaPutInput,
  MediaSearchQuery,
  MediaMemeQuery,
  MediaMemeDigest,
  MediaEnrichOptions,
  MediaEnricherInput,
  MediaVisionResult,
  MediaAsrResult,
  MediaEnrichers,
  MediaEnrichOutcome,
  MediaImportResult,
  MediaRejectDetail,
  MediaAssetPatch,
  MediaPruneOutcome,
  MediaStats,
  MediaSort,
  MediaListQuery,
  MediaListResult,
  MediaBatchAction,
  MediaBatchOutcome,
  MediaBundleAsset,
  MediaBundleManifest,
  MediaVectorIndexOptions,
  MediaVectorStatus,
  MediaEmbedDocumentInput,
  MediaVaultOptions,
  MediaVault,
} from './runtime/media-contracts.ts';
export { MEDIA_BUNDLE_MANIFEST, MEDIA_VEC_TABLE, MEDIA_FTS_TABLE } from './runtime/media-contracts.ts';
export type {
  PlatformCapability,
  AdapterCapabilities,
  DeliverableKind,
  Deliverable,
  ActionCardAction,
  ActionCard,
  OutboundMessage,
  DeliveryTarget,
  AdapterSendResult,
  PlatformReferenceOptions,
  ResolvedReplyMessage,
  ResolvedForwardNode,
  PlatformAdapter,
  AdapterInfo,
  PlatformNotice,
  PlatformNoticeKind,
  InboundNoticeInput,
  InboundFile,
  InboundMedia,
  InboundMessageInput,
  InboundMessage,
  InboundRejectReason,
  InboundOutcome,
  PlatformErrorCode,
  PlatformError,
  DeliveryRequest,
  DeliveryReceipt,
  PlatformManagerOptions,
  PlatformManager,
} from './runtime/platform-contracts.ts';
export type {
  GraphNodeId,
  GraphNodeSpec,
  GraphTerminalId,
  GraphTerminalSpec,
  GraphEdgeSpec,
  GraphTopology,
  GraphRoute,
  GraphStepOutcome,
  GraphStepRecord,
  ExplicitStateGraph,
  ImpulseKind,
  ImpulseImage,
  TurnIngress,
  UnifiedImpulse,
  KernelEffect,
  EffectOutcome,
  EffectDispatcher,
  ActorJob,
  ActorJobStatus,
  ActorJobResult,
  ActorRunnerContext,
  ActorRunner,
  ActorSchedulerOptions,
  ActorScheduler,
  StoppableActorScheduler,
  BuiltinToolResult,
  BuiltinToolOptions,
  BuiltinToolRegistry,
  GateTraceEntry,
  TraceSegmentToken,
  TurnTraceRecord,
  ReplayOptions,
  ReplayPredictedRoute,
  ReplaySegment,
  ReplayRecallHit,
  ReplaySegmentDiff,
  ReplayGateDiff,
  ReplayDiffSummary,
  ReplayResult,
  ProactiveQuietHours,
  ProactiveActionTier,
  ProactiveMotive,
  ProactiveRhythmState,
  ProactiveDeliveryTier,
  ProactiveConfig,
  ProactiveRhythmConfig,
  ProactiveFollowUpConfig,
  ProactiveUnansweredQuestionConfig,
  ProactiveMemorySurpriseConfig,
  ProactiveInterestConfig,
  ProactiveIcebreakConfig,
  ProactiveJudgeConfig,
  ProactiveActionsConfig,
  ProactiveHushConfig,
  ProactivePolicyContext,
  ProactivePolicyDecision,
  ProactivePolicy,
  ProactiveFeedbackRecord,
  ProactiveFeedbackOptions,
  ProactiveTickResult,
  ProactiveScheduler,
  ProactiveFeedback,
  DecorateOptions,
  DecoratedReply,
} from './engine/contracts.ts';
export { GRAPH_TOPOLOGY_VERSION, normalizeProactiveConfig } from './engine/contracts.ts';
export type { PipelineRuntimeConfig } from './engine/reply-format.ts';

// ===== 宿主运行时类型（业务插件使用 #kenshio/sdk）=====
export { Context, Service } from './host/context.ts';

// ===== 日志 =====
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export interface PluginLogger {
  debug(message: string, ...rest: unknown[]): void;
  info(message: string, ...rest: unknown[]): void;
  warn(message: string, ...rest: unknown[]): void;
  error(message: string, ...rest: unknown[]): void;
  /** 当前生效级别（低于它的调用会被丢弃） */
  readonly level: LogLevel;
}
export interface LoggerService {
  /** 按插件名取隔离 logger：输出统一带 `[plugin:<name>]` 前缀 */
  forPlugin(name: string): PluginLogger;
  /** 设置单插件级别（null = 恢复默认） */
  setLevel(name: string, level: LogLevel | null): void;
  listLevels(): Record<string, LogLevel>;
  readonly defaultLevel: LogLevel;
  updateConfig(config: Record<string, unknown>): void;
}

// ===== 契约版本 =====
/**
 * 插件契约版本。破坏性改动（改签名/删字段/改语义）必须 +1；
 * 发行包的 minCoreVersion 必须精确等于宿主契约版本。
 *
 * v2：认知内核改为「单文件 SQLite 认知 DAG（CognitiveLedger）+ 8 节点显式状态图
 * （ExplicitStateGraph）+ 统一接入枢纽（PlatformManager）+ 多模态资产库（MediaVault）」。
 * 领域声明分别由 ledger、engine 与 runtime 维护，插件公共面由 sdk.ts 显式导出。
 */
export const CONTRACT_VERSION = 3;

/** 原生源码可声明元信息；发行包只采用已审核的清单。 */
export interface PluginManifest {
  id?: string;
  permissions?: string[];
  /** 插件自身版本（语义化版本字符串，自由格式） */
  version?: string;
  /** 发行包必填，必须等于 CONTRACT_VERSION。 */
  minCoreVersion?: number;
  author?: string;
  /** 仓库地址，用于"检查更新"入口 */
  repo?: string;
  description?: string;
}

// ===== 核心共享工具（通过 SDK 提供给插件）=====
export { pluginLogger, writeJsonAtomic } from './plugin-kit.ts';
/** 检索通用工具：业务插件不深引核心实现时也能复用同一套 FTS/RRF。 */
export { buildFtsMatchQuery, rrfFuse } from './plugins/storage-sqlite/segmenter.ts';
export type { RankedCandidate } from './plugins/storage-sqlite/segmenter.ts';
/** 出网 SSRF 判定：业务插件只经公开契约复用，不深引 `src/runtime/`。 */
export {
  isIpLiteral,
  isPrivateAddress,
  resolveHostAddresses,
} from './runtime/net-guard.ts';

// ===== 消息 =====
export type ChatType = 'group' | 'private';
export interface RichMessageParts {
  /** 仅在语音确定未发出时回退到已审核文本。 */
  textAsVoiceFallback?: boolean;
  /** @ 目标 QQ（OneBot `at` 段）。 */
  ats?: string[];
  /** QQ 表情 ID（OneBot `face` 段）。 */
  faces?: number[];
  /** 语音文件/URL（OneBot `record` 段）。 */
  records?: string[];
  /** 文件（OneBot `file` 段），file/url 二选一。 */
  files?: { name?: string; file?: string; url?: string }[];
  /** 原始 JSON 卡片字符串（OneBot `json` 段）。 */
  jsonCards?: string[];
  /** 链接分享卡片（OneBot `share` 段）。 */
  shares?: { url: string; title?: string; content?: string; image?: string }[];
}
export interface ForwardNode extends RichMessageParts {
  uin?: string;
  name?: string;
  text?: string;
  images?: string[];
  videos?: string[];
}
export type ReplyContent =
  | string
  | (RichMessageParts & {
      text?: string;
      images?: string[];
      /**
       * 显式交稿产物：由 `present_artifact` 等工具返回。
       * WebChat 用它在右侧产物抽屉中打开预览；IM 渠道降级为 `files` 附件。
       */
      deliverables?: Deliverable[];
      /**
       * 生成型工具请求模型进行视觉自检的本地图片（至多 1 张）。
       * 这条链路与 `images` 的盲发队列互不混用：图片只注入下一轮模型消息，不直接投递。
       */
      reviewImages?: string[];
      /** 视频链接（http(s) 或 file://）；平台不支持时由适配器降级为链接文本。 */
      videos?: string[];
      quote?: boolean | string;
      forward?: boolean;
      forwardNodes?: ForwardNode[];
    });
export type ProgressEvent = {
  kind: 'delta' | 'reasoning' | 'tool_start' | 'tool_end';
  text?: string;
  tool?: string;
};
export interface MessageSegment {
  type: string;
  data: Record<string, unknown>;
}
export interface QuotedMessage {
  messageId?: string;
  senderId?: string;
  senderName?: string;
  text?: string;
  images?: { url?: string; path?: string }[];
  videos?: { url?: string; path?: string }[];
  records?: string[];
  files?: { name?: string; url?: string }[];
  faces?: number[];
  jsonCards?: string[];
  shares?: { url: string; title?: string }[];
}
export interface PlatformNoticeEvent {
  platform: string;
  kind: string;
  sessionId?: string;
  groupId?: string;
  userId?: string;
  targetId?: string;
  messageId?: string;
  raw?: unknown;
}
export interface UnifiedMessageEvent {
  platform: string;
  chatType: ChatType;
  /** 适配器视角的会话键（`group:<gid>` / `private:<uid>`）；仅供插件历史与 WebChat 使用。 */
  sessionId: string;
  /**
   * 认知作用域（`<network>:<chatType>:<targetId>`）。
   * 适配器可显式填；缺省由内核 `scopeKeyOf(event)` 从 platform/groupId/senderId 推导。
   * 禁止把 `sessionId` 当 `scopeKey` 传给账本/媒体/隐私墙。
   */
  scopeKey?: ScopeKey;
  groupId?: string;
  groupName?: string;
  messageId?: string;
  /** 可选的传输话题 ID；同一会话内的话题共享认知作用域。 */
  threadId?: string;
  senderId: string;
  senderName: string;
  senderRole?: 'owner' | 'admin' | 'member';
  isAtBot: boolean;
  /** Adapter-confirmed bot identity for interpreting structured mentions. */
  botUid?: string;
  isReplyToBot: boolean;
  /** 本条消息是否包含 `@全体成员`；WakeGate 用它执行群聊忽略策略。 */
  mentionsAll?: boolean;
  /**
   * 仅写账本、绝不唤醒模型（QQ 平台通知的 context 模式）。
   * WakeGate 命中后直接进入 observe_branch；不得用于用户消息。
   */
  observeOnly?: boolean;
  text: string;
  /** 被回复消息 ID（OneBot reply）；归一化阶段只记录，不拉取正文。 */
  replyToId?: string;
  /** 合并转发 ID（OneBot forward）；归一化阶段只记录，不拉取正文。 */
  forwardIds?: string[];
  /** 平台标记的转发或代发，不证明正文出自当前发送者。不同于合成消息，仍须经过治理。 */
  forwarded?: boolean;
  /** 入站图片；data/mime 用于 WebChat 真机上传，url 用于远程图片；path 永不读取。 */
  images?: (InboundMedia & { path?: string })[];
  /** 入站语音（OneBot record）；与 images 一样由 ingress 转成 PlatformManager 媒体。 */
  audios?: InboundMedia[];
  /** 入站数据文件（WebChat 上传等）；由 ext-workspace 落到当前会话 inbox/。 */
  files?: InboundFile[];
  quoted?: QuotedMessage;
  segments?: MessageSegment[];
  raw?: unknown;
  synthetic?: boolean;
  /** Set by the trusted ingress adapter for authenticated human input carried as a synthetic event. */
  humanInput?: true;
  skipMemory?: boolean;
  /** Model usage attribution supplied by the trusted scheduled producer. Grants no permissions. */
  callerId?: string;
  onProgress?: (ev: ProgressEvent) => void;
  /** 仅面向本次网页输入的执行摘要；返回不代表外部动作已确认。 */
  onToolSettled?(completion: ToolCompletion & { executed: boolean; actionStatus?: ToolActionResult['status'] }): void;
  /** Trusted in-process Cron continuations only, after normal turn gates. */
  onScheduledContext?(req: PipelineRequest, signal: AbortSignal): Promise<void>;
  reply(content: ReplyContent): Promise<void>;
}

// ===== 模型 =====
export interface ModelCallParams {
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  /**
   * 思考程度（provider-specific）。语义由各 provider/网关决定：OpenAI 支持
   * minimal/low/medium/high，Anthropic 把 low/medium/high 映射为推理预算，
   * 自建网关可能有自定义档位（如 none/ultra）。因此这里是字符串而非固定白名单；
   * 通用快捷值为 'low' | 'medium' | 'high'。
   */
  reasoningEffort?: string;
}
export interface ModelSlotValue {
  uid: string;
  fallbackUid?: string;
  params?: ModelCallParams;
}
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; path?: string; url?: string };
export interface ToolCall {
  id: string;
  /** Only carried between Gemini's matching call and response; never synthesize it. */
  geminiCallId?: string;
  name: string;
  args: unknown;
  /**
   * 驱动解析工具参数失败时的原因。
   * 存在该字段时 reason-loop 绝不执行该调用，只回传结构化纠错提示。
   */
  parseError?: string;
}
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ContentPart[];
  toolCallId?: string;
  toolCalls?: ToolCall[];
  /** 同轮 assistant 思考内容；OpenAI 兼容端点按需回传为 reasoning_content。 */
  reasoning?: string;
  name?: string;
}
type LlmPriority = 'interactive' | 'background';

export interface ChatRequest {
  /** Host-only counter shared across attempts; never serialized to a provider. */
  attemptBudget?: { take(): void };
  /** Actual transport adapter, when known. Never inferred from a chat id. */
  botId?: string;
  /** Defaults to interactive. Background work yields to active interactive requests. */
  priority?: LlmPriority;
  model?: ModelSlotValue;
  task: ModelTaskRole;
  sessionId: string;
  /**
   * 调用方归因（`chat` / `proactive` / `ext-cron` / `ext-research` / `distill` 等）。
   * 缺省由路由器按 task/session 推导；显式给出时以调用方为准。
   */
  callerId?: string;
  systemPrompt?: string;
  /** 真实系统前缀分块；Anthropic 按块打 cache_control，其他协议按顺序拼成 system 消息。 */
  systemBlocks?: readonly { text: string; cache?: boolean }[];
  messages: ChatMessage[];
  tools?: ToolSchema[];
  /** 末轮禁止工具调用时仍保留 tools 声明，只通过该字段约束模型行为。 */
  toolChoice?: 'auto' | 'none';
  onDelta?: (chunk: { text?: string; reasoning?: string }) => void;
  signal?: AbortSignal;
}
export interface LlmUsage {
  botId?: string;
  modelUid: string;
  task: ModelTaskRole;
  sessionId: string;
  /** 调用方归因；缺省按 task/session 推导，用于观测聚合。 */
  callerId?: string;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  latencyMs: number;
  /** 首字延迟：从发起请求到收到第一个有效增量帧的毫秒数；非流式调用缺省。 */
  ttftMs?: number;
}
export type ChatFinishReason =
  | 'stop'
  | 'length'
  | 'tool_calls'
  | 'content_filter'
  | 'unknown';
export interface ChatResult {
  text: string;
  reasoning?: string;
  toolCalls?: ToolCall[];
  /** 各协议归一化后的停止原因；`length` 时 toolCalls 已被驱动剥离。 */
  finishReason?: ChatFinishReason;
  usage?: LlmUsage;
}

export type JudgeQuestion =
  | { kind: 'choice'; instruction: string; criteria: Record<string, string> }
  | { kind: 'boolean'; instruction: string }
  | { kind: 'score'; instruction: string; criteria: string[] };
export type JudgeAnswer =
  | { kind: 'choice'; choice: string; confidence: number; probabilities?: Record<string, number> }
  | { kind: 'boolean'; probability: number }
  | { kind: 'score'; score: number; confidence: number };
export interface JudgeRequest {
  attemptBudget?: ChatRequest['attemptBudget'];
  priority?: LlmPriority;
  questions: Record<string, JudgeQuestion>;
  state: unknown;
  model?: ModelSlotValue;
  signal?: AbortSignal;
}

export interface EmbedProfile {
  id: string;
  modality: 'text' | 'vision';
  /** 实际使用的模型 uid（`endpointId/modelId`）。换同名同维度模型时靠它触发向量重建。 */
  modelUid?: string;
  dim: number;
  mrl: boolean;
  hotDim: number;
  coldDim: number;
  coldType: 'float' | 'int8';
  queryPrefix: string;
  docPrefix: string;
  maxTokens: number;
}
export interface EmbedRequest {
  texts: string[];
  kind: 'query' | 'document';
  modality?: 'text' | 'vision';
  signal?: AbortSignal;
}
export interface EmbedResult {
  vectors: Float32Array[];
  profile: EmbedProfile;
}

/**
 * 语音转写请求：音频以内存字节传入，不复用 `ContentPart`（聊天协议没有 audio）。
 * `mimeType` 用于 multipart 的 `Content-Type` 与文件名后缀，`model` 可覆盖 `roles.asr`。
 */
export interface LlmTranscribeRequest {
  audio: Uint8Array | Buffer;
  mimeType: string;
  filename?: string;
  language?: string;
  prompt?: string;
  /** 显式模型 uid（`endpointId/modelId`）；缺省走 `endpoints.json` 的 `roles.asr`。 */
  model?: string;
  signal?: AbortSignal;
  /** 单次转写应用层超时（毫秒）；缺省由 llm-router 决定。 */
  timeoutMs?: number;
}
export interface LlmTranscribeResult {
  text: string;
  language?: string;
  durationSec?: number;
  /** 实际使用的模型 uid。 */
  model: string;
}

// ===== 工具 =====
export type JsonSchema = Record<string, unknown>;
export interface ToolSchema {
  name: string;
  description: string;
  parameters: JsonSchema;
}
/** An explicit business result, not inferred from a successful plugin return. */
export interface ToolActionResult {
  status: 'confirmed' | 'rejected' | 'unknown';
  summary: string;
  resourceId?: string;
  resourceCreatedAt?: number;
  nextRunAt?: number;
}
export interface ToolCallContext {
  event?: UnifiedMessageEvent;
  signal: AbortSignal;
  reportAction?(result: ToolActionResult): void;
  /** Recheck the live execution policy after waiting and immediately before a write. */
  assertAuthorized?(): void;
}
export interface ToolSpec<A = Record<string, unknown>> extends ToolSchema {
  /** Optional write intent. Not a grant and not part of the tool schema sent to a model. */
  action?: { kind: string; intent?(args: A): unknown };
  slashCommand?: string;
  /** Human input through handleControl only. Tool policies cannot expose it to the model. */
  slashOnly?: boolean;
  triggers?: string[];
  scope?: 'all' | 'group' | 'private';
  adminOnly?: boolean;
  resident?: boolean;
  timeoutMs?: number;
  execute(args: A, call: ToolCallContext): Promise<string | ReplyContent>;
}
export type ToolPolicy = Partial<
  Pick<ToolSpec, 'scope' | 'adminOnly' | 'triggers' | 'resident' | 'timeoutMs'>
> & {
  enabled?: boolean;
  slashAlias?: string;
};
export interface ToolInfo {
  name: string;
  plugin: string;
  spec: ToolSpec;
  policy?: ToolPolicy;
  conflictAlias?: string;
}

// ===== 流水线请求 =====
export interface Decision {
  model?: ModelSlotValue;
  personaId?: string;
  allowedTools?: string[];
  /** 人格自定义报错文案（模型调用失败时优先于默认提示）。 */
  customErrorMessage?: string;
  abort?: boolean;
  decidedBy: Record<string, string>;
}
export interface PipelineRequest {
  signal?: AbortSignal;
  platformScopeKey?: ScopeKey;
  event: UnifiedMessageEvent;
  decision: Decision;
  contextSlots: Record<string, string>;
  tools: ToolSpec[];
  history: ChatMessage[];
}
/**
 * 单轮 turn 的真实计量信息：供 `bot/after-llm` 监听方（如 ext-observability）
 * 记录 prompt/completion/cached tokens 与各阶段耗时，不再依赖估算。
 */
export interface TurnMeta {
  usage?: LlmUsage;
  timings: {
    compileMs: number;
    reasonMs: number;
    totalMs: number;
  };
}

export interface TraceRecord {
  sessionId: string;
  stages: { name: string; ms: number; note?: string }[];
  droppedTools: number;
  usage?: LlmUsage;
}

// ===== 审批（高危操作的人工/策略确认）=====
/**
 * 闭合的审批结果：
 * - `allowed-once`：**只**授权本次请求（不可当令牌复用）；
 * - `rejected`：明确拒绝；
 * - `cancelled`：请求被撤回/超时；
 * - `unavailable`：没有可用的应答者（调用方必须按拒绝处理，fail-closed）。
 */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';
export type ApprovalPolicy = 'ask' | 'never';
export interface ApprovalRequest {
  /** 请求来源（工具名、操作名），用于审计与人读 */
  readonly action: string;
  /** 面向审批人的简要说明 */
  readonly summary: string;
  /** 结构化参数（会被截断/序列化后展示），不要放密钥 */
  readonly details?: unknown;
  readonly sessionId?: string;
  readonly requesterId?: string;
  /** 超时毫秒数，超时按 `cancelled` 结算 */
  readonly timeoutMs?: number;
  /** 排队时回调审批 id，调用方可先返回"待审批 id"稍后再裁决 */
  onPending?: (requestId: string) => void;
  /**
   * 该请求必须等人工/外部裁决（即使当前还没有人订阅待决策队列）。
   * 默认 false：无人订阅且无应答者时立即 `unavailable`，避免无人值守白等超时。
   */
  waitForHuman?: boolean;
}
/** 应答者：返回 `allowed-once` 才算同意；其余（含抛错）都按拒绝处理。 */
export type ApprovalAnswerer = (request: ApprovalRequest) => Promise<ApprovalOutcome> | ApprovalOutcome;
export interface ApprovalDiffEntry {
  readonly field: string;
  readonly before: unknown;
  readonly after: unknown;
}
export interface PendingApproval {
  requestId: string;
  action: string;
  summary: string;
  details?: unknown;
  sessionId?: string;
  requesterId?: string;
  createdAt: number;
  kind?: 'blocking' | 'proposal';
  category?: string;
  expiresAt?: number;
  diff?: readonly ApprovalDiffEntry[];
}
export interface ApprovalProposalApplication {
  applied: boolean;
  summary?: string;
  requiresRestart?: boolean;
  error?: string;
}
export interface ApprovalProposalInput {
  action: string;
  summary: string;
  category?: string;
  sessionId?: string;
  requesterId?: string;
  /** Defaults to five minutes and is capped at fifteen minutes. */
  ttlMs?: number;
  diff?: readonly ApprovalDiffEntry[];
  onApprove(): ApprovalProposalApplication | Promise<ApprovalProposalApplication>;
}
export type ApprovalProposalRegistration =
  | { ok: true; requestId: string; expiresAt: number }
  | { ok: false; error: string };
export type ApprovalDecisionResult = {
  ok: boolean;
  allow: boolean;
  kind?: 'blocking' | 'proposal';
  applied?: boolean;
  summary?: string;
  requiresRestart?: boolean;
  error?: string;
};
export interface ApprovalService {
  /** 发起一次审批；结果闭合且 fail-closed。 */
  request(req: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalOutcome>;
  /** 当前等待人工决策的审批（WebUI 审批卡片/命令使用） */
  listPending(): PendingApproval[];
  /** 注册非阻塞提案，仅在人工批准之后执行回调。 */
  registerProposal(input: ApprovalProposalInput): ApprovalProposalRegistration;
  /** 同步认领正在等待的阻塞请求。不能用于异步配置提案。 */
  claimBlocking(requestId: string, allow: boolean, reason?: string): boolean;
  decideWithResult(requestId: string, allow: boolean, reason?: string): Promise<ApprovalDecisionResult>;
  /** 注册应答者（UI、QQ 确认码、自动化桥都可挂），返回注销函数 */
  registerAnswerer(answerer: ApprovalAnswerer, priority?: number): () => void;
  /** 按会话读取策略：ask（默认）/ never（无人值守，一律拒绝） */
  effectivePolicy(sessionId?: string): ApprovalPolicy;
  setPolicy(sessionId: string, policy: ApprovalPolicy): void;
  updateConfig(config: Record<string, unknown>): void;
}

// ===== 会话治理（核心策略，插件只配置）=====
export type GovernanceWakeMode = 'inherit' | 'always' | 'at_only' | 'command_only';
export interface GovernanceRule {
  id?: string;
  name?: string;
  sessionId: string;
  enabled: boolean;
  mode: 'allow' | 'deny';
  wakeMode: GovernanceWakeMode;
  /** 仅覆盖会话元数据，拦截、唤醒与限流策略仍由通配规则决定。 */
  inheritPolicy?: boolean;
  rateLimitPerMin?: number;
  /** 以下为会话级覆盖，由 ext-session-rules 在 decide 阶段消费；核心只负责存储。 */
  modelOverride?: ModelSlotValue;
  personaId?: string;
  disabledPlugins?: string[];
  /** 会话变量（/set、/unset），供插件按 sessionId 读取。 */
  variables?: Record<string, string>;
  updatedAt?: string;
}
export interface GovernanceActiveSession {
  sessionId: string;
  platform: string;
  chatType: ChatType;
  groupId?: string;
  groupName?: string;
  lastSender?: string;
  lastSeenAt: string;
  messageCount: number;
}
export interface GovernanceService {
  getRule(sessionId: string, chatType: ChatType): GovernanceRule | undefined;
  /** Read-only address and membership check before an optional group interaction. */
  permitsGroupInteraction?(event: UnifiedMessageEvent): boolean;
  /** Recheck private address policy only. Not proof of authorship or permission to send. */
  permitsPrivateInteraction?(sessionId: string, senderId: string, platform: string): boolean;
  /** Pure revocation check for a previously admitted action; no quota debit or wake change. */
  permitsPendingAction?(event: UnifiedMessageEvent, plugin: string): boolean;
  listRules(): GovernanceRule[];
  upsertRule(input: Record<string, unknown>): GovernanceRule;
  deleteRule(id: string): boolean;
  listActive(): GovernanceActiveSession[];
  readonly defaultRateLimitPerMin: number;
  /** 陌生私聊每日回复上限（0 = 不限）；与守卫内部计数器同源。 */
  readonly strangerPrivateDailyLimit: number;
  /**
   * 治理运行时计数（只读快照）：供 `GovernanceGate` 在**守卫之前**做状态门控。
   * 计数由治理守卫在放行时递增；门控只读不写，确保同一条消息只被计一次。
   */
  counters(input: { sessionId: string; scopeKey: ScopeKey; senderId?: string; now: number }): GovernanceCounters;
  updateConfig(config: Record<string, unknown>): void;
}

export interface GovernanceCounters {
  /** 该会话最近 60s 内已放行的触发次数。 */
  sentThisMinute: number;
  /** 该网络内该发送者当日已放行的陌生私聊回复次数。 */
  privateMessagesToday: number;
}

// ===== 工具拦截（插件可插的执行策略链）=====
/** 一次工具调用的只读上下文（拦截链与后置钩子共享）。 */
export interface ToolExecution {
  readonly toolName: string;
  readonly plugin: string;
  readonly args: unknown;
  readonly event?: UnifiedMessageEvent;
  /** `/stop`、Actor 取消等调用方中断信号；前置/后置策略应尽快停止副作用。 */
  readonly signal?: AbortSignal;
}
/**
 * 前置决策（闭合联合类型，fail-closed 由调用方决定）：
 * - `allow`：放行；
 * - `deny`：拒绝执行，`reason` 会作为工具结果回填给模型（让它知道为什么被拒）；
 * - `ask`：需要人工/策略审批（未接审批服务时按拒绝处理）。
 */
export type ToolDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string }
  | { kind: 'ask'; reason?: string };
/** 后置决策：接受原结果，或用纠错反馈替换（例如脱敏/风控拦截）。 */
export type ToolResultDecision =
  | { kind: 'accept' }
  | { kind: 'block'; feedback: string };

/** 工具调用终态，仅含统计字段，监听器不能影响执行结果。 */
export interface ToolCompletion {
  toolName: string;
  outcome: 'success' | 'error' | 'timeout' | 'denied' | 'cancelled';
  durationMs: number;
  finishedAt: number;
}

// ===== 后台任务（长任务 seam）=====
export type JobStatus = 'running' | 'stopping' | 'completed' | 'killed' | 'failed';
export interface JobHandle {
  readonly id: string;
  /** 取消/超时/关机信号：长任务必须透传给 fetch/worker 并尽快退出。 */
  readonly signal: AbortSignal;
  /** 覆盖式进度行（如 `3/10 上传中`），供 WebUI 与 /jobs 展示。 */
  progress(line: string): void;
  /** 追加输出片段（有界环，超出淘汰最旧内容）。 */
  append(chunk: string): void;
}
export interface JobSpec {
  /** 任务类型，同时作为 id 前缀（`cli`、`video`、`crawl`…）。 */
  kind: string;
  /** 面向用户的一行描述。 */
  label: string;
  /** 拥有者会话：用于结果投递、并发配额与访问边界。 */
  owner?: string;
  /**
   * 拥有者会话的 v2 作用域键（`qq:group:100` / `web:private:u1`）。
   *
   * 结果投递优先用它定位适配器；缺省时按 `ownerAdapterId` + `owner` 派生。
   * 显式给出可保证跨平台（Milky/WebChat）不投错端。
   */
  ownerScopeKey?: ScopeKey;
  /** 拥有者会话的适配器 ID，缺省按作用域网络选择。 */
  ownerAdapterId?: string;
  /** 回推原会话时保留传输话题。 */
  ownerThreadId?: string;
  /** 最长运行时间（默认 10 分钟，上限 30 分钟）；超时按 killed 结算。 */
  maxDurationMs?: number;
  /** 终态结果的投递内容；缺省时不主动投递（调用方自行处理）。 */
  deliver?: (result: { status: JobStatus; value?: unknown; error?: string; termination?: 'cancelled' | 'timeout' | 'shutdown' }) => ReplyContent | undefined;
  onDelivery?: (state: 'delivered' | 'failed' | 'unknown' | 'skipped') => void;
  canDeliver?: () => boolean;
  run(job: JobHandle): Promise<unknown>;
}
export interface JobInfo {
  id: string;
  kind: string;
  label: string;
  status: JobStatus;
  owner?: string;
  progress?: string;
  output: string;
  startedAt: number;
  finishedAt?: number;
  detail?: string;
}
export type JobEvent =
  | { type: 'registered'; at: number; job: JobInfo }
  | { type: 'output'; at: number; job: JobInfo; chunk: string }
  | { type: 'settled'; at: number; job: JobInfo };

export interface JobService {
  /** 立即返回 jobId（毫秒级），实际工作在后台上跑；配额/参数不合法时同步抛错。 */
  start(spec: JobSpec): string;
  list(filter?: { owner?: string; status?: JobStatus }): JobInfo[];
  get(id: string): JobInfo | undefined;
  /** 请求取消；返回是否命中了在途任务。 */
  cancel(id: string, reason?: string): boolean;
  /** 单一事件流：注册、增量输出与终态结算；返回取消订阅函数。 */
  subscribe(listener: (event: JobEvent) => void): () => void;
  updateConfig(config: Record<string, unknown>): void;
}

// ===== 服务 =====
export interface MessageTarget {
  platform: string;
  sessionId: string;
}
/**
 * 回合规则返回值：v2 显式单轮决策（取代 v1 `pipeline.decide` 优先级链）。
 *
 * 只允许写受控字段；allowedTools 按集合交集收紧，空数组拒绝全部工具。
 * 其余字段按规则注册顺序「首个写入者锁定」，后注册者不得覆盖。
 */
export interface TurnRouting {
  model?: ModelSlotValue;
  personaId?: string;
  allowedTools?: string[];
  /** 非空即终止本轮（原因写入 step trace）。 */
  halt?: string;
}
/** 回合规则：插件向 v2 主链提供本轮的模型/人格/工具白名单。 */
export interface TurnRule {
  /** 规则所有者（插件名），写入 `decision.decidedBy` 做溯源。 */
  readonly id: string;
  resolve(
    req: PipelineRequest,
  ): TurnRouting | undefined | void | Promise<TurnRouting | undefined | void>;
}
/**
 * v2 回合开始信号：由 TurnRunner 在进入 8 节点后发出。
 *
 * `/stop` 用它做归属校验（只有触发者本人或 Bot 管理员能中止本轮），
 * 不依赖任何 v1 执行器内部状态。
 */
export interface TurnStarted {
  event: UnifiedMessageEvent;
  platformScopeKey: ScopeKey;
  scopeKey: ScopeKey;
}
/**
 * v2 回合结束信号：治理计数、连聊窗口与统计的唯一信号源。
 *
 * 取代 v1 的回复提交事件：只在 `atomic_commit` 真正成功后发出，
 * 被 after-llm 取消或投递失败的回合不会误计数。
 */
export interface TurnCompleted {
  event: UnifiedMessageEvent;
  scopeKey: ScopeKey;
  /** `committed` 才会被治理/统计计入；blocked/failed 仅用于清理在途状态。 */
  outcome: 'committed' | 'blocked' | 'failed';
  /** 已提交的回复（仅 `committed` 时存在）。 */
  content?: ReplyContent;
  committedAt: number;
}
export interface WaitNextReplyOptions {
  sessionId: string;
  senderId?: string;
  /** 默认 60s，最终钳制在 1s..300s。 */
  timeoutMs?: number;
  signal?: AbortSignal;
  filter?: (event: UnifiedMessageEvent) => boolean;
  /** 默认 ['取消', '/cancel', '算了']；命中后消费该消息并返回 null。 */
  cancelWords?: string[];
}
export interface PipelineService {
  /**
   * 开始一段新对话：v2 没有「可变会话历史」，本方法只广播
   * `bot/session-reset` 让适配器/插件清理各自的短程状态。
   */
  newConversation(sessionId: string): void;
  /** 回合前守卫：按注册顺序执行，返回 false 即终止本轮。 */
  registerGuard(
    name: string,
    fn: (event: UnifiedMessageEvent) => boolean | void | Promise<boolean | void>,
  ): () => void;
  /**
   * 执行全部回合前守卫（v2 在 governance 节点之后调用）；返回首个终止者的名称。
   * SafetyGate 仍先于所有守卫且不可绕过。
   */
  runGuards(event: UnifiedMessageEvent): Promise<string | undefined>;
  /** 显式回合规则（模型/人格/工具白名单）：首个写入字段锁定，无优先级竞争。 */
  registerTurnRule(rule: TurnRule): () => void;
  registerTool(spec: ToolSpec): () => void;
  invokeTool(name: string, args: unknown, event?: UnifiedMessageEvent, signal?: AbortSignal): Promise<string | ReplyContent>;
  listTools(): ToolInfo[];
  setToolPolicy(name: string, policy: ToolPolicy | null): void;
  setToolPolicySourceAvailable(source: string, available: boolean | null): boolean | undefined;
  suspendToolPolicySource(source: string): void;

  // ---- v2 主线复用的控制面（不跑 LLM 主流程）----
  /** Match a registered human-only slash command before an adapter's ordinary turn queue. */
  isSlashOnlyCommand(text: string, chatType?: ChatType, isAtBot?: boolean): boolean;
  /**
   * 0-token 控制面：SafetyGate → 斜杠直通。
   * 返回 true 表示该事件已被消费（调用方不得再进状态图）。
   */
  handleControl(event: UnifiedMessageEvent, signal?: AbortSignal): Promise<boolean>;
  /**
   * SafetyGate 的实时策略源（与 `handleControl` 同一份配置）：
   * 主链每轮动态读取，配置热更新后无需重建 runner 即可生效。
   */
  getSafetyPolicy?(): { blockedWords: readonly string[]; replyText: string };
  /** 当前生效的流水线运行配置快照；TurnRunner 每轮动态读取。 */
  getConfig?(): PipelineRuntimeConfig;
  /** 配置中心保存后原子替换运行配置；非法字段回退到安全默认值。 */
  updateConfig?(raw: Record<string, unknown>): void;
  /** 按注册顺序执行回合规则；返回 halt 原因（无则 undefined）。 */
  runTurnRules(req: PipelineRequest, signal?: AbortSignal): Promise<string | undefined>;
  /** 按本轮 event/decision 选出可用工具（resident 工具恒在）。 */
  selectTools(
    event: UnifiedMessageEvent,
    decision: Decision,
    isAdmin: boolean,
  ): { tools: ToolSpec[]; droppedTools: number };
  /**
   * 等待同一会话/发送者的下一条消息。超时、取消词、signal 中止、会话重置、
   * 插件卸载或同键重复注册都会以 null 结算，避免插件自建 Map + 定时器泄漏。
   */
  waitNextReply(options: WaitNextReplyOptions): Promise<UnifiedMessageEvent | null>;
  /** TurnRunner 在 SafetyGate 之后调用；命中并消费时返回 true。 */
  consumePendingWaiter?(event: UnifiedMessageEvent): boolean;
  /** 带完整权限链执行工具；`signal` 透传到工具与审批。 */
  runTool(
    name: string,
    args: unknown,
    event: UnifiedMessageEvent,
    signal?: AbortSignal,
  ): Promise<string | ReplyContent>;
}
export interface LlmService {
  chat(req: ChatRequest): Promise<ChatResult>;
  /** 解析任务首选模型的容量/能力；未配置可用模型时抛 NoModelConfiguredError。 */
  resolveModelInfo(task: ModelTaskRole, model?: string): ModelInfo;
  judge(req: JudgeRequest): Promise<Record<string, JudgeAnswer>>;
  embed(req: EmbedRequest): Promise<EmbedResult>;
  embedProfile(modality?: 'text' | 'vision'): EmbedProfile | undefined;
  /**
   * 语音转写（OpenAI 兼容 `POST /audio/transcriptions`）。
   * 未配置 `roles.asr` 时抛出可区分的 `AsrNotConfiguredError`，调用方按"可选能力未启用"降级。
   */
  transcribe(req: LlmTranscribeRequest): Promise<LlmTranscribeResult>;
  updateConfig?(config: Record<string, unknown>): void;
}
export interface ModelInfoCapabilities {
  vision: boolean;
  tools: boolean;
  jsonMode: boolean;
  reasoning: boolean;
  embedding: boolean;
  decision?: boolean;
}
export interface ModelInfo {
  uid: string;
  contextWindow?: number;
  maxTokens?: number;
  capabilities: ModelInfoCapabilities;
}
export interface PluginCache {
  get<T = unknown>(key: string): T | undefined;
  set(key: string, value: unknown, ttlMs?: number): void;
  del(key: string): void;
  readonly dir: string;
  writeFile(relPath: string, data: string | Uint8Array): string;
  readFile(relPath: string): Buffer | undefined;
  removeFile(relPath: string): void;
  pruneFiles(maxAgeMs: number): number;
  clear(): void;
}
export interface StorageService {
  db: Database;
  /** 数据根目录（data/）：仅供需读取 system.json 等核心配置的插件使用。 */
  readonly dataDir: string;
  /** sqlite-vec 是否可用；不可用时插件应自动降级到 FTS/关键词。 */
  readonly vecAvailable: boolean;
  /** 仅在标记和全部表均不存在时一次建齐；已有结构须为当前版本。 */
  ensureSchema(owner: string, version: number, tables: readonly string[], ddl: readonly string[]): void;
  /** 核心 schema 元数据（如 embedding profile 签名）。 */
  getMeta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
  cache(owner: string): PluginCache;
  pluginDataDir(owner: string): string;
  segment(text: string): string;
  privacyClause(event: UnifiedMessageEvent, alias?: string): { sql: string; params: unknown[] };
  createVectorTable(name: string, dim: number, type: 'float' | 'int8'): void;
  /** 清理过期 plugin_cache 行，返回删除条数。 */
  pruneExpiredCache(): number;
  /** 按批清理截止时间之前已完成的回合追踪。 */
  pruneTurnTraces(cutoffMs: number, batchLimit: number): number;
  /** 按容量上限裁剪 cache/ 与 media-cache/，返回释放字节数。 */
  pruneCacheStorage(maxMb: number): number;
  /** 清理 data/workspaces 下超过 maxAgeMs 未修改/未访问的文件与空目录，返回删除文件数。 */
  pruneWorkspaces(maxAgeMs: number): number;
}
export interface ExtPage {
  pluginName: string;
  title: string;
  group?: 'extension' | 'cognitive';
  icon?: string;
  tooltip?: string;
  /**
   * 内置 React 视图键（如 `cron` / `knowledge-base`）。
   * 声明后 WebUI 直接在宿主 SPA 内渲染对应视图，不再签发 iframe 令牌；
   * 键到组件的映射由前端通用注册表完成，宿主不按插件 ID 硬编码。
   */
  view?: string;
  html?: string;
  htmlFile?: string;
}
/**
 * 扩展页路由收到的请求/响应。
 *
 * 只声明插件**实际会用到**的成员（rest 参数、查询串、请求体、SSE 写头/写块/结束），
 * 真实对象是 `http.IncomingMessage` / `http.ServerResponse`，在 webui 内部边界处一次性转换。
 * 这样插件侧不再需要 `any`，也不会被 Node 类型细节污染。
 */
export interface WebuiRequest {
  params?: Record<string, string>;
  query?: Record<string, string | undefined>;
  body?: Record<string, unknown>;
  headers?: Record<string, string | string[] | undefined>;
  method?: string;
  url?: string;
  off?(event: string, listener: () => void): unknown;
  on?(event: string, listener: () => void): unknown;
  once?(event: string, listener: () => void): unknown;
}
export interface WebuiResponse {
  writeHead?(status: number, headers?: Record<string, string | number | string[]>): unknown;
  write?(chunk: string | Uint8Array): unknown;
  end?(chunk?: string | Uint8Array): unknown;
  writableEnded?: boolean;
  headersSent?: boolean;
  destroyed?: boolean;
  off?(event: string, listener: () => void): unknown;
  once?(event: string, listener: () => void): unknown;
}

export interface WebuiService {
  /** WebUI 登录与维护共用的状态；未提供时不得启用维护插件。 */
  readonly totpState?: import('./plugins/webui/totp-state.ts').TotpStateStore;
  registerPage(page: ExtPage): () => void;
  /**
   * WebUI 是否处于"鉴权已关闭"模式（`authDisabled=true`）。
   *
   * 无鉴权时 Carrier 只开放状态 GET 路由，其他 API 请求统一返回 403。
   */
  isAuthDisabled(): boolean;
  registerRoute(
    plugin: string,
    method: string,
    subPath: string,
    handler: (req: WebuiRequest, res: WebuiResponse) => unknown,
    options?: { maxBodyBytes?: number; streamUpload?: boolean },
  ): () => void;
  registerAction(
    plugin: string,
    action: { id: string; label: string; run(): Promise<string> },
  ): () => void;
  registerAuthHook(fn: (req: WebuiRequest) => Promise<boolean>): () => void;
  /** 吊销内存中的 WebUI 会话与扩展令牌，不重建落盘的会话文件。 */
  invalidateSessions(): void;
}
export interface LifecycleService {
  readonly safeMode: boolean;
  restartBot(opt?: {
    exitCode?: 42 | 43;
    reason?: string;
    replyTo?: MessageTarget;
  }): Promise<never>;
}
export interface PluginManagerService {
  inspectPackage(request: Record<string, unknown>): Promise<import('./plugins/webui/plugin-install.ts').PackagePreview>;
  installPackage(request: Record<string, unknown>): Promise<{ ok: true; id: string; enabled: boolean }>;
  previewRemoval(id: string): Promise<import('./plugins/webui/plugin-removal.ts').RemovalPreview>;
  removePlugin(id: string, request: Record<string, unknown>): Promise<import('./plugins/webui/plugin-removal.ts').RemovalResult>;
  loadAllUserPlugins(): Promise<void>;
  list(): { file: string; enabled: boolean; status: 'running' | 'failed' | 'disabled' }[];
  listDetailed(): import('./plugins/webui/plugin-utils.ts').DetailedPluginInfo[];
  listSnapshots(file: string): string[];
  savePluginConfig(idOrFile: string, config: Record<string, unknown>, expectedConfig?: Record<string, unknown>): Promise<import('./plugins/webui/plugin-utils.ts').ConfigActivationResult>;
  reloadSavedConfigs(): Promise<Omit<import('./plugins/webui/plugin-utils.ts').ConfigActivationResult, 'reloaded'>>;
  readSavedConfigsForUpdate(): Record<string, import('./runtime/plugin-config-file.ts').SavedPluginConfig>;
  secretKeysForPlugin(idOrName: string): string[] | undefined;
  reload(file: string): Promise<void>;
  setEnabled(file: string, on: boolean): Promise<void>;
  snapshot(file: string): Promise<string>;
  rollback(file: string, ts?: string): Promise<void>;
  /** 读取指定的非密钥 Schema 字段，未保存的字段省略。 */
  getConfigFields(idOrFile: string, fields: readonly string[]): Record<string, unknown>;
  /** 在保存锁内比较已批准字段的旧值，仅合并本次变更。 */
  patchConfigFields(idOrFile: string, patch: Record<string, unknown>, expected: Record<string, unknown>): Promise<{ reloaded: boolean; requiresRestart: boolean }>;
}
export interface AuthService {
  isAdmin(event: Pick<UnifiedMessageEvent, 'platform' | 'senderId'>): boolean;
}

export interface SandboxResponse {
  ok: boolean;
  exitCode: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  changedFiles: Array<{ path: string; size: number }>;
}

export interface LocalSandboxRequest {
  scopeHash: string;
  language: 'python' | 'bash';
  code: string;
  timeoutSec: number;
  signal: AbortSignal;
}

export interface LocalSandboxService {
  available(): Promise<boolean>;
  unavailableReason?(): string | undefined;
  execute(request: LocalSandboxRequest): Promise<SandboxResponse>;
}

declare module './host/context.ts' {
  interface Context {
    pipeline: PipelineService;
    llm: LlmService;
    storage: StorageService;
    webui: WebuiService;
    lifecycle: LifecycleService;
    pluginManager: PluginManagerService;
    updates: {
      status(): import('./shared/update.ts').UpdateStatus;
      act(action: import('./shared/update.ts').UpdateAction): Promise<import('./shared/update.ts').UpdateStatus>;
    };
    auth: AuthService;
    jobs: JobService;
    approval: ApprovalService;
    readonly localSandbox: LocalSandboxService;
    governance: GovernanceService;
    /** 插件日志服务（`ctx.logger` 记录宿主诊断，故命名 `ctx.logs`） */
    logs: LoggerService;
  }
  interface Events {
    /**
     * 入站净化（v2 主链在 `platform.ingest` 之前广播）：监听方可原地清洗
     * `event.text`，保证后续落账、工作记忆与模型上下文看到的是同一份净化文本。
     *
     * 仅用于**平台层已知的伪造标记**（如用户手打的 `<qq_verified_components/>`），
     * 不得在此做业务改写或阻断；权限/拦截请用 `pipeline.registerGuard`。
     */
    'bot/inbound-sanitize'(event: UnifiedMessageEvent): void;
    'bot/message-observe'(event: UnifiedMessageEvent): void;
    'bot/platform-event'(event: PlatformNoticeEvent): void | Promise<void>;
    'bot/prepare-context'(req: PipelineRequest): void | Promise<void>;
    'bot/after-llm'(
      req: PipelineRequest,
      reply: ReplyContent,
      meta?: TurnMeta,
    ): ReplyContent | null | void | Promise<ReplyContent | null | void>;
    /** v2 回合开始（`/stop` 归属校验与观测用）。 */
    'turn/started'(turn: TurnStarted): void;
    /** 通过安全与会话访问检查的真人群聊旁听消息。 */
    'turn/observed'(turn: { event: UnifiedMessageEvent; scopeKey: ScopeKey }): void;
    /** v2 回合已提交（回复投递成功）：治理计数与连聊窗口的唯一信号源。 */
    'turn/completed'(turn: TurnCompleted): void;
    'bot/trace'(trace: TraceRecord): void;
    /** 跨插件控制面：QQ 感知状态/配置；由 ext-qq-sense 监听并同步回包。 */
    'qq/sense-control'(request: {
      op: 'snapshot' | 'configure' | 'clear';
      config?: Record<string, unknown>;
      reply(state: Record<string, unknown>): void;
    }): void;
    /** 跨插件控制面：QQ 动作快照/审计/审批；由 ext-qq-actions 监听并同步回包。 */
    'qq/actions-control'(request: {
      op: 'snapshot' | 'audit' | 'decide';
      action?: string;
      groupId?: string;
      id?: string;
      approve?: boolean;
      /**
       * 裁决来源（v2.1.10）：由**已鉴权的 WebUI 代理路由**（`ext-qq-notify`）填写，
       * 携带真实来源标识与"该请求已经过主会话鉴权"的声明。`ext-qq-actions` 在
       * 缺失该字段时 fail-closed（拒绝直接放行），并把 `id` 写进审计而不是硬编码
       * `'qq-social'`。内核级 fiber 身份校验留待控制面服务化（审计第 1 批）。
       */
      actor?: { id: string; source: 'webui'; authenticated: boolean };
      limit?: number;
      offset?: number;
      reply(state: Record<string, unknown>): void;
    }): void;
    /** 跨插件控制面：人格学习摘要/学习/提案/清理；由 ext-persona-learn 监听并同步回包。 */
    'persona/learn-control'(request: {
      op: 'summary' | 'learn' | 'propose' | 'clear-samples' | 'delete-feature' | 'verify';
      scopeKey?: string;
      featureId?: string;
      personaId?: string;
      reply(state: Record<string, unknown>): void;
    }): void;
    /** 跨插件控制面：人格演化候选提交；由 ext-persona-evolve 监听并回包。 */
    'persona/evolution-submit'(request: {
      input: Record<string, unknown>;
      reply(result: string): void;
    }): void;
    'bot/session-reset'(sessionId: string): void;
    'bot/before-shutdown'(): Promise<void>;
    'llm/usage'(usage: LlmUsage): void;
    'llm/attempt'(attempt: { modelUid: string; sessionId?: string; callerId?: string; botId?: string; success: boolean; latencyMs: number; ttftMs?: number;
      code?: string; filterStage?: 'input' | 'output' | 'unknown' }): void;
    'plugin/reloaded'(file: string): void;
    /** 统一日志出口：webui 订阅后推入日志流，插件日志因此可在网页按插件过滤 */
    'log/entry'(entry: { level: LogLevel; plugin: string; message: string; ts: number }): void;
    /** 审批审计对：asked 与 decided 共用 requestId */
    'approval/asked'(request: ApprovalRequest & { requestId: string }): void;
    'approval/decided'(result: {
      requestId: string;
      outcome: ApprovalOutcome;
      action: string;
      /** 人工拒绝/批准时填写的原因，脱敏后进入审计事件。 */
      reason?: string;
    }): void;
    /**
     * 工具执行前置策略链按注册顺序执行，任一 deny 即否决执行。
     * allow、undefined 与 ask 获批 allowed-once 后均继续检查后续监听器。
     * ask 未获批、监听器异常或超时均拒绝执行。
     * 内置的 adminOnly/scope/allowedTools 校验在事件链**之前**执行且不可绕过。
     */
    'tools/pre-execute'(exec: ToolExecution): ToolDecision | undefined | Promise<ToolDecision | undefined>;
    /** 同步单调守卫：返回 deny 否决执行，undefined 表示弃权。 */
    'tools/guard'(exec: ToolExecution): { deny: string } | void;
    /** 只读的调用终态统计，覆盖策略拒绝、执行异常、超时和取消。 */
    'tools/settled'(completion: ToolCompletion): void;
    /**
     * 工具执行后置策略链：返回 `block` 可把结果替换为纠错反馈（不写入工具输出，
     * 模型只看到 feedback），用于脱敏、内容审核与"结果不合格重试"提示。
     */
    'tools/post-execute'(
      exec: ToolExecution,
      result: string | ReplyContent,
    ): ToolResultDecision | undefined | Promise<ToolResultDecision | undefined>;
  }
}

// =====================================================================
// v2 契约（CONTRACT_VERSION = 2）
//
// 五层正交内核的公共面：
// - CognitiveLedger：纯认知 DAG（atoms + links + core_blocks + personas/隐私墙）；
// - PlatformManager：统一接入枢纽（endpoint 与 scopeKey 双轨寻址 + 能力协商）；
// - MediaVault：内容寻址多模态资产库（M2 实现，M1 定契约）；
// - ExplicitStateGraph：8 节点显式状态图（M3 实现，M1 定契约）。
//
// 约定：所有对外结构使用 camelCase；数据库列使用 snake_case，由实现层映射。
// 业务插件只能经由 #kenshio/sdk 访问公共契约。
// =====================================================================






declare module './host/context.ts' {
  interface Context {
    /** v2 认知 DAG 账本（M1 提供）。 */
    cognitive: CognitiveLedger;
    /** 常驻会话能力。平台与多媒体只需要此边界，不消费事实库和检索器。 */
    sessionAccess: Pick<CognitiveLedger, 'personas' | 'privacy' | 'longTermMode'>;
    /** 由可选的长期记忆提供者独立装配。 */
    longTermMemory: import('./ledger/contracts.ts').LongTermMemoryService;
    /** 入站统一入口，适配器只经此服务发起回合。 */
    ingress: TurnIngress;
    /** Optional local clarification, owned by the enabled scheduling provider. */
    reminderDialog: {
      /** Read-only owner projection; never a resend, nor proof of delivery. */
      checkCreation?(event: UnifiedMessageEvent, id: string, createdAt: number, signal: AbortSignal): Promise<'enabled' | 'disabled' | undefined>;
      clearDraft?(event: UnifiedMessageEvent): void;
      invalidate?(notice: { platform: string; scopeKey: string; messageId: string; senderId: string; threadId?: string }): boolean;
      candidate(event: UnifiedMessageEvent, text: string, now: number): boolean;
      inspect(event: UnifiedMessageEvent, text: string, now: number, mode: 'authorized' | 'discard'): undefined
        | { text: string; delivered?(messageId?: string): void }
        | { args: { action: 'message'; payload: string; runAt: number } };
    };
    /** v2 统一接入枢纽（M1 提供）。 */
    platform: PlatformManager;
    /** v2 多模态资产库（M2 提供）。 */
    media: MediaVault;
    /** v2 4 段式工作记忆装配器（M2 提供）。 */
    workingMemory: WorkingMemoryAssembler;
    recentHistory: RecentHistoryService;
    embeddingBackfill?: import('./ledger/embedding-backfill.ts').EmbeddingBackfill;
    /** v2 本地四路自动召回（M2 提供）。 */
    recall: RecallService;
    /** v2 单一云端 Distiller（M2 提供）。 */
    distiller: Distiller;
    /** v2 8 节点显式状态图（M3 提供）。 */
    graph: ExplicitStateGraph;
    /** v2 按 scope 串行化的 Actor 队列（M4 提供；可缺省用于纯单元测试）。 */
    actor?: StoppableActorScheduler & import('./engine/actor.ts').ControlledSteerScheduler;
    adapterLifecycle: import('./plugins/adapter-lifecycle.ts').AdapterLifecycleService;
    effects: import('./engine/contracts.ts').EffectDispatcher;
    feedback?: import('./engine/contracts.ts').ProactiveFeedback;
    /** v2 主动调度器（M6 提供）。 */
    proactive?: ProactiveScheduler;
  }
  interface Events {
    'cognitive/atom-appended'(atom: AtomRecord): void;
    'cognitive/superseded'(result: SupersedeResult): void;
    'cognitive/supersede-rolled-back'(result: SupersedeRollbackResult): void;
    'cognitive/persona-evolution-proposed'(record: PersonaEvolutionRecord): void;
    'platform/inbound'(message: InboundMessage): void;
    'platform/notice'(notice: PlatformNotice): void;
    'platform/delivered'(receipt: DeliveryReceipt): void;
    'media/ingested'(asset: MediaAsset): void;
    'media/reviewed'(asset: MediaAsset): void;
    'graph/step'(step: GraphStepRecord): void;
  }
}

// ===== 插件配置 Schema =====
interface SchemaFieldCommon {
  label: string;
  help?: string;
  group?: string;
  /** 保存后必须重启对应模块才能安全生效。 */
  requiresRestart?: boolean;
  /** 前端配置表单默认折叠为高级项。 */
  advanced?: boolean;
}

export type SchemaField = SchemaFieldCommon & (
  | {
      type: 'string' | 'textarea' | 'string[]';
      default?: unknown;
      secret?: boolean;
    }
  | {
      type: 'number';
      default?: number;
      min?: number;
      max?: number;
      integer?: boolean;
      slider?: { min: number; max: number; step?: number };
    }
  | { type: 'boolean'; default?: boolean }
  | {
      type: 'select';
      options: string[];
      labels?: string[];
      default?: string;
    }
  | {
      type: 'model';
      default?: ModelSlotValue;
      modelFilter?: { task?: ModelTaskRole; capability?: string };
    }
  | {
      type: 'persona';
      default?: string;
    }
  | {
      type: 'scope';
      multiple?: boolean;
      default?: string | string[];
    }
  | {
      type: 'json';
      default?: unknown;
    }
);
export interface PluginConfigSchema {
  title: string;
  fields: Record<string, SchemaField>;
}
