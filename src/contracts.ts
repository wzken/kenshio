import type { Database } from 'better-sqlite3';

// ===== 内核转发（插件唯一的 Cordis 入口）=====
export { Context, Service } from '@deepseek-ai/cordis';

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
}

// ===== 契约版本 =====
/**
 * 插件契约版本。破坏性改动（改签名/删字段/改语义）必须 +1；
 * 新增事件、新增可选服务、新增可选字段属于向后兼容，不递增。
 * 业务插件可用 `minCoreVersion` 声明所需最低契约版本，加载器会拒绝不满足的插件。
 *
 * v2：认知内核改为「单文件 SQLite 认知 DAG（CognitiveLedger）+ 8 节点显式状态图
 * （ExplicitStateGraph）+ 统一接入枢纽（PlatformManager）+ 多模态资产库（MediaVault）」。
 * 文末的 v2 契约段落是 M1 起新增的权威面；v1 段落保留到 M6 清场。
 */
export const CONTRACT_VERSION = 2;

/** 插件可选声明的清单元信息（也可写在 `plugin.json` 里，两者取并集）。 */
export interface PluginManifest {
  /** 插件自身版本（语义化版本字符串，自由格式） */
  version?: string;
  /** 需要的最低契约版本（整数；缺省视为 0） */
  minCoreVersion?: number;
  author?: string;
  /** 仓库地址，用于"检查更新"入口 */
  repo?: string;
  description?: string;
}

// ===== 插件安全工具（原子写等，插件仍只依赖本文件）=====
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
  senderId: string;
  senderName: string;
  senderRole?: 'owner' | 'admin' | 'member';
  isAtBot: boolean;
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
  skipMemory?: boolean;
  onProgress?: (ev: ProgressEvent) => void;
  reply(content: ReplyContent): Promise<void>;
}

// ===== 模型 =====
export type ModelTaskRole =
  | 'chat'
  | 'vision'
  | 'asr'
  | 'distill'
  | 'judge'
  | 'coding'
  | 'embed_text'
  | 'embed_vision';
export interface ModelCallParams {
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  /**
   * 思考程度（provider-specific）。语义由各 provider/网关决定：OpenAI 支持
   * minimal/low/medium/high，Anthropic 把 low/medium/high 映射为推理预算，
   * 自建网关可能有自定义档位（如 none/ultra）。因此这里是字符串而非固定白名单；
   * 通用快捷值仍为 'low' | 'medium' | 'high'（兼容旧数据）。
   */
  reasoningEffort?: string;
}
export interface ModelSlotValue {
  uid: string;
  params?: ModelCallParams;
}
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; path?: string; url?: string };
export interface ToolCall {
  id: string;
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
export interface ChatRequest {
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
export interface ToolCallContext {
  event?: UnifiedMessageEvent;
  signal: AbortSignal;
}
export interface ToolSpec<A = Record<string, unknown>> extends ToolSchema {
  slashCommand?: string;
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
  systemPrompt?: string;
  allowedTools?: string[];
  /** 人格的 few-shot 起始对话（成对 user/assistant），只进本轮消息、不进 systemPrompt。 */
  beginDialogs?: ChatMessage[];
  /** 人格自定义报错文案（模型调用失败时优先于默认提示）。 */
  customErrorMessage?: string;
  abort?: boolean;
  decidedBy: Record<string, string>;
}
export interface PipelineRequest {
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
export interface PendingApproval {
  requestId: string;
  action: string;
  summary: string;
  details?: unknown;
  sessionId?: string;
  requesterId?: string;
  createdAt: number;
}
export interface ApprovalService {
  /** 发起一次审批；结果闭合且 fail-closed。 */
  request(req: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalOutcome>;
  /** 当前等待人工决策的审批（WebUI 审批卡片/命令使用） */
  listPending(): PendingApproval[];
  /** 由人工/外部通道裁决；返回是否命中在途请求。 */
  decide(requestId: string, allow: boolean, reason?: string): boolean;
  /** 注册应答者（UI、QQ 确认码、自动化桥都可挂），返回注销函数 */
  registerAnswerer(answerer: ApprovalAnswerer, priority?: number): () => void;
  /** 按会话读取策略：ask（默认）/ never（无人值守，一律拒绝） */
  effectivePolicy(sessionId?: string): ApprovalPolicy;
  setPolicy(sessionId: string, policy: ApprovalPolicy): void;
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
  listRules(): GovernanceRule[];
  upsertRule(input: Record<string, unknown>): GovernanceRule;
  deleteRule(id: string): boolean;
  listActive(): GovernanceActiveSession[];
  readonly defaultRateLimitPerMin: number;
  /** 陌生私聊每日回复上限（0 = 不限）；与守卫内部计数器同源。 */
  readonly strangerPrivateDailyLimit?: number;
  /**
   * 治理运行时计数（只读快照）：供 `GovernanceGate` 在**守卫之前**做状态门控。
   * 计数由治理守卫在放行时递增；门控只读不写，确保同一条消息只被计一次。
   */
  counters?(input: { sessionId: string; senderId?: string; now: number }): GovernanceCounters;
}

export interface GovernanceCounters {
  /** 该会话最近 60s 内已放行的触发次数。 */
  sentThisMinute: number;
  /** 该发送者当日已放行的陌生私聊回复次数。 */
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
  /** 拥有者会话的适配器 ID（缺省沿用 `onebot` 兼容旧调用）。 */
  ownerAdapterId?: string;
  /** 最长运行时间（默认 10 分钟，上限 30 分钟）；超时按 killed 结算。 */
  maxDurationMs?: number;
  /** 终态结果的投递内容；缺省时不主动投递（调用方自行处理）。 */
  deliver?: (result: { status: JobStatus; value?: unknown; error?: string }) => ReplyContent | undefined;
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
}

// ===== 服务 =====
export interface MessageTarget {
  platform: string;
  sessionId: string;
}
/**
 * 回合规则返回值：v2 显式单轮决策（取代 v1 `pipeline.decide` 优先级链）。
 *
 * 只允许写受控字段；字段按规则注册顺序「首个写入者锁定」，后注册者不得覆盖，
 * 因此不存在 v1 那种按 priority 抢占的隐式竞争。
 */
export interface TurnRouting {
  model?: ModelSlotValue;
  personaId?: string;
  systemPrompt?: string;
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
  invokeTool(name: string, args: unknown, event?: UnifiedMessageEvent): Promise<string | ReplyContent>;
  listTools(): ToolInfo[];
  setToolPolicy(name: string, policy: ToolPolicy | null): void;

  // ---- v2 主线复用的控制面（不跑 LLM 主流程）----
  /**
   * 0-token 控制面：SafetyGate → 斜杠直通。
   * 返回 true 表示该事件已被消费（调用方不得再进状态图）。
   */
  handleControl(event: UnifiedMessageEvent): Promise<boolean>;
  /**
   * SafetyGate 的实时策略源（与 `handleControl` 同一份配置）：
   * 主链每轮动态读取，配置热更新后无需重建 runner 即可生效。
   */
  getSafetyPolicy?(): { blockedWords: readonly string[]; replyText: string };
  /** 按注册顺序执行回合规则；返回 halt 原因（无则 undefined）。 */
  runTurnRules(req: PipelineRequest): Promise<string | undefined>;
  /** 按本轮 event/decision 选出可用工具（resident 工具恒在）。 */
  selectTools(
    event: UnifiedMessageEvent,
    decision: Decision,
    isAdmin: boolean,
  ): { tools: ToolSpec[]; droppedTools: number };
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
  migrate(owner: string, version: number, ddl: string[]): void;
  /** 核心 schema 元数据（如 embedding profile 签名、迁移版本）。 */
  getMeta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
  cache(owner: string): PluginCache;
  pluginDataDir(owner: string): string;
  segment(text: string): string;
  privacyClause(event: UnifiedMessageEvent, alias?: string): { sql: string; params: unknown[] };
  createVectorTable(name: string, dim: number, type: 'float' | 'int8'): void;
  /** 清理过期 plugin_cache 行，返回删除条数。 */
  pruneExpiredCache(): number;
  /** 按容量上限裁剪 cache/ 与 media-cache/，返回释放字节数。 */
  pruneCacheStorage(maxMb: number): number;
  /** 清理 data/workspaces 下超过 maxAgeMs 未修改/未访问的文件与空目录，返回删除文件数。 */
  pruneWorkspaces(maxAgeMs: number): number;
}
export interface ExtPage {
  pluginName: string;
  title: string;
  group?: 'extension';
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
  registerPage(page: ExtPage): () => void;
  /**
   * WebUI 是否处于"鉴权已关闭"模式（`authDisabled=true`）。
   *
   * 扩展插件用它在**写路由**入口做 fail-closed：无鉴权时任何人都能访问 `/api/ext/*`，
   * 因此凡是会落盘/装代码/改配置的路由都必须直接 403。
   *
   * v2.1.10 起为**必需**成员：主分发器（`api-routes.ts`）在转发 `/api/ext/*`、
   * `/api/cognitive/*`、`/api/media/*` 与主控制台写接口前统一按它拦截，
   * 插件与 Studio 模块必须与内核同一口径，不允许再用"可选/缺失即放行"的模糊实现。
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
  list(): { file: string; enabled: boolean; status: 'running' | 'failed' | 'disabled' }[];
  reload(file: string): Promise<void>;
  setEnabled(file: string, on: boolean): Promise<void>;
  snapshot(file: string): Promise<string>;
  rollback(file: string, ts?: string): Promise<void>;
}
export interface AuthService {
  isAdmin(event: UnifiedMessageEvent): boolean;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    pipeline: PipelineService;
    llm: LlmService;
    storage: StorageService;
    webui: WebuiService;
    lifecycle: LifecycleService;
    pluginManager: PluginManagerService;
    auth: AuthService;
    jobs: JobService;
    approval: ApprovalService;
    governance: GovernanceService;
    /** 插件日志服务（`ctx.logger` 已被 Cordis 占用，故命名 `ctx.logs`） */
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
      op: 'summary' | 'learn' | 'propose' | 'clear-samples' | 'delete-feature';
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
    'plugin/reloaded'(file: string): void;
    /** 统一日志出口：webui 订阅后推入日志流，插件日志因此可在网页按插件过滤 */
    'log/entry'(entry: { level: LogLevel; plugin: string; message: string; ts: number }): void;
    /** 审批审计对：asked 与 decided 共用 requestId */
    'approval/asked'(request: ApprovalRequest & { requestId: string }): void;
    'approval/decided'(result: {
      requestId: string;
      outcome: ApprovalOutcome;
      action: string;
      /** 人工拒绝/批准时填写的原因，原样进入审计事件。 */
      reason?: string;
    }): void;
    /**
     * 工具执行前置策略链（按注册顺序，首个返回值生效）：
     * 返回 `allow`/`deny`/`ask` 决策；返回 `undefined` 交给下一个监听器。
     * 内置的 adminOnly/scope/allowedTools 校验在事件链**之前**执行且不可绕过。
     */
    'tools/pre-execute'(exec: ToolExecution): ToolDecision | undefined | Promise<ToolDecision | undefined>;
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
// 业务插件只能经由本文件访问内核，禁止深引 src/ledger/**、src/engine/**、src/runtime/**。
// =====================================================================

// ---------- 作用域 / 可见性 / 隐私墙 ----------

/** 隐私可见性：public 全局公开；group_shared 群内共享；private 仅本人。 */
export type Visibility = 'public' | 'group_shared' | 'private';

/**
 * 认知作用域：`<network>:<chatType>:<targetId>`。
 * network 是**逻辑记忆域**，只允许 `qq` / `web`：OneBot v11 与 Milky 共享 `qq:`，
 * WebChat 适配器使用 `web:`（`webchat` 只作为 adapterId，不进入 scopeKey）。
 */
export type ScopeKey = `${string}:${ChatType}:${string}`;

/** 传输地址：`<adapterId>:<chatType>:<targetId>`；与 scopeKey 一一解耦。 */
export type Endpoint = `${string}:${ChatType}:${string}`;

/**
 * 发送者的群角色。**仅作为聊天上下文记录**；
 * 任何权限判定都不得使用它（管理员唯一信源是 `data/admins.json`）。
 */
export type SenderRole = 'owner' | 'admin' | 'member';

/** 管理员名单唯一信源（相对数据根目录）。 */
export const ADMIN_DIRECTORY_PATH = 'data/admins.json';

/** 私聊跨群召回的成员授权 TTL：30 天（按 `member_aliases.last_seen` 计算）。 */
export const MEMBER_ALIAS_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface ScopeParts {
  network: string;
  chatType: ChatType;
  targetId: string;
}

export interface EndpointParts {
  adapterId: string;
  chatType: ChatType;
  targetId: string;
}

/** 检索视角：群聊看本群与 public；私聊看本人 private、public 与授权群。 */
export interface PrivacyViewer {
  scopeKey: ScopeKey;
  network: string;
  chatType: ChatType;
  /** 私聊视角的用户 uid；群聊视角可省略。 */
  uid?: string;
  /** 回放/测试注入的当前时间（ms）；缺省用系统时间。 */
  now?: number;
}

export interface PrivacyClause {
  /** 可直接拼进 `WHERE` 的 SQL 片段；所有值走 params，绝不内联。 */
  sql: string;
  params: unknown[];
}

export interface MemberAliasInput {
  uid: string;
  /** 群作用域（`<network>:group:<gid>`）。 */
  scopeKey: ScopeKey;
  alias: string;
  /** 最近一次出现时间；TTL 与收权判定都以它为准。 */
  lastSeen?: number;
}

/**
 * 隐私墙：全库检索的唯一过滤实现（`visibility` + `scope_key` 双条件）。
 * - 群聊：public 或**本群** group_shared；
 * - 私聊：public、本人 private、以及 30 天 TTL 内 `member_aliases` 授权的群 group_shared。
 * `clause()` 的 tableAlias 只接受 `[A-Za-z_][A-Za-z0-9_]*` 白名单（防 SQL 注入）；
 * `memberAliasTtlMs` 缺省 30 天，传 0 表示关闭 TTL（回放/迁移对账场景）。
 */
export interface PrivacyWall {
  clause(
    viewer: PrivacyViewer,
    tableAlias?: string,
    options?: { memberAliasTtlMs?: number },
  ): PrivacyClause;
  canRead(viewer: PrivacyViewer, atom: AtomRecord): boolean;
  recallScopes(viewer: PrivacyViewer, options?: { memberAliasTtlMs?: number }): ScopeKey[];
  grantMembership(input: MemberAliasInput): void;
  /** 退群即时收权；返回删除的别名行数。 */
  revokeMembership(uid: string, groupScopeKey: ScopeKey): number;
  /** 归一化平台 notice 的安全消费入口：`group_decrease` 触发收权。 */
  handleNotice(notice: PlatformNotice): { revoked: number };
}

// ---------- 认知 DAG：atoms / links / core_blocks ----------

/** 原子类型：Utterance（原话）、Claim（长期事实）、Directive（主动跟进计划）。 */
export type AtomKind = 'utterance' | 'claim' | 'directive';

/** 边类型：RELATES（图谱）、SUPERSEDES（硬更替）、DERIVED_FROM（证据溯源）。 */
export type LinkRelation = 'RELATES' | 'SUPERSEDES' | 'DERIVED_FROM';

/** 跟进计划：以 `Directive(followup)` 原子落库，M3 由轻调度器扫描。 */
export interface FollowupDirective {
  kind: 'followup';
  /** 到期时间（ms）。 */
  dueAt: number;
  reason: string;
  sourceAtomId?: string;
  status?: 'pending' | 'acked' | 'cancelled';
  attempts?: number;
}

export interface AtomRecord {
  /** 全局单调递增序号（SQLite AUTOINCREMENT），同时是 FTS/vec 的 rowid。 */
  seq: number;
  id: string;
  kind: AtomKind;
  scopeKey: ScopeKey;
  visibility: Visibility;
  /** 入站适配器 ID（与 messageId 组合做写级幂等）。 */
  adapterId?: string;
  content: string;
  subjectKey?: string;
  /** 规范化锚点词（小写、去重、空格连接后落库）；SUPERSEDES 的确定性依据。 */
  anchors: string[];
  authorId?: string;
  authorName?: string;
  /** 仅记录，永不用于授权。 */
  senderRole?: SenderRole;
  messageId?: string;
  /** Vision/ASR 富化文本；参与检索与构图，不覆盖原始 content。 */
  enrichedText?: string;
  mediaSha256?: string;
  directive?: FollowupDirective;
  meta: Record<string, unknown>;
  /** 是否存在有效入向 SUPERSEDES 边（由数据库触发器维护）。 */
  isActive: boolean;
  supersededAt?: number;
  createdAt: number;
}

export interface UtteranceInput {
  id?: string;
  scopeKey: ScopeKey;
  visibility: Visibility;
  adapterId?: string;
  content: string;
  enrichedText?: string;
  mediaSha256?: string;
  authorId?: string;
  authorName?: string;
  senderRole?: SenderRole;
  messageId?: string;
  createdAt?: number;
  meta?: Record<string, unknown>;
}

export interface ClaimInput {
  id?: string;
  scopeKey: ScopeKey;
  visibility: Visibility;
  content: string;
  /** 更替匹配的实体键（如 `user:u1:favorite-drink`）。 */
  subjectKey: string;
  /** 锚点词；缺省由实现按 content 分词推导。 */
  anchors?: readonly string[];
  /** 证据来源原子：写入 DERIVED_FROM 边。 */
  sourceAtomIds?: readonly string[];
  createdAt?: number;
  meta?: Record<string, unknown>;
}

export interface DirectiveInput {
  id?: string;
  scopeKey: ScopeKey;
  visibility: Visibility;
  directive: FollowupDirective;
  authorId?: string;
  createdAt?: number;
  meta?: Record<string, unknown>;
}

export interface LinkRecord {
  seq: number;
  srcId: string;
  dstId: string;
  relation: LinkRelation;
  scopeKey: ScopeKey;
  visibility: Visibility;
  weight: number;
  evidence?: string;
  meta: Record<string, unknown>;
  createdAt: number;
}

export interface LinkInput {
  srcId: string;
  dstId: string;
  relation: LinkRelation;
  scopeKey: ScopeKey;
  visibility: Visibility;
  weight?: number;
  evidence?: string;
  meta?: Record<string, unknown>;
  createdAt?: number;
}

/**
 * 确定性硬更替输入：新 Claim 与候选同 `scopeKey` / `visibility` / `subjectKey`，
 * 且剔除主体词、停用词与纯数字后**至少共享 1 个锚点词**（交集非空）时写入
 * `new -> old` 的 SUPERSEDES 边。真实更新会引入新词，因此不得使用子集判定。
 * 显式传 `targetAtomId` 表示调用方已完成判定，跳过锚点启发式直接更替。
 */
export interface SupersedeInput {
  scopeKey: ScopeKey;
  visibility: Visibility;
  content: string;
  subjectKey: string;
  anchors?: readonly string[];
  sourceAtomIds?: readonly string[];
  evidence?: string;
  newClaimId?: string;
  /** 显式指定被更替的 Claim（仍校验 scope/visibility/subject/锚点）。 */
  targetAtomId?: string;
  createdAt?: number;
}

export interface SupersedeResult {
  claim: AtomRecord;
  superseded: readonly AtomRecord[];
  edges: readonly LinkRecord[];
}

export interface SupersedeRollbackResult {
  edgeSeq: number;
  restored: boolean;
  restoredAtomId?: string;
  ftsRestored: boolean;
  vecRestored: boolean;
}

/** 手工“忘记”一条 Claim：写入 tombstone + SUPERSEDES，返回 edge 供 Studio 回滚。 */
export interface ForgetClaimInput {
  atomId: string;
  scopeKey: ScopeKey;
  /** 可审计原因；写入 SUPERSEDES evidence。 */
  reason?: string;
  now?: number;
}

/** 授权成员（member_aliases）的只读视图；lastSeen 参与 30 天跨群 TTL。 */
export interface MemberAliasRecord {
  uid: string;
  alias: string;
  scopeKey: ScopeKey;
  visibility: 'group_shared';
  firstSeen: number;
  lastSeen: number;
}

export interface LedgerKindStat {
  kind: AtomKind;
  total: number;
  active: number;
}

/** 记忆概览：聊天 `/记忆` 与 Studio Space Lens 共用。 */
export interface LedgerScopeOverview {
  scopeKey: ScopeKey;
  activeClaims: number;
  totalAtoms: number;
  activeAtoms: number;
  coreBlocks: number;
  vectorizedAtoms: number;
  vectorEligibleAtoms: number;
  vectorCoverage: number;
  persona?: { id: string; name: string };
}

/** 记忆健康度：原子类型分布 + 向量回填覆盖率 + 成员授权数。 */
export interface LedgerScopeHealth extends LedgerScopeOverview {
  generatedAt: number;
  kinds: readonly LedgerKindStat[];
  pendingVectors: number;
  members: number;
}

export interface CoreBlock {
  scopeKey: ScopeKey;
  key: string;
  visibility: Visibility;
  label: string;
  content: string;
  revision: number;
  updatedAt: number;
  meta: Record<string, unknown>;
}

export interface CoreBlockUpsert {
  scopeKey: ScopeKey;
  key: string;
  visibility: Visibility;
  label: string;
  content: string;
  meta?: Record<string, unknown>;
  expectedRevision?: number;
}

/** 可编辑的核心块（低频刷新，参与稳态前缀而不是尾部召回）。 */
export interface CoreBlockStore {
  get(scopeKey: ScopeKey, key: string): CoreBlock | undefined;
  list(scopeKey: ScopeKey): CoreBlock[];
  upsert(input: CoreBlockUpsert): CoreBlock;
  remove(scopeKey: ScopeKey, key: string): boolean;
}

// ---------- 人格（SQLite 事务化） ----------

export interface PersonaRecord {
  id: string;
  name: string;
  /** 人格正文（对应 v1 systemPrompt）。 */
  body: string;
  beginDialogs: ChatMessage[];
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface PersonaCreateInput {
  id: string;
  name: string;
  body: string;
  beginDialogs?: readonly ChatMessage[];
}

export interface PersonaPatch {
  name?: string;
  body?: string;
  beginDialogs?: readonly ChatMessage[];
}

export interface PersonaEvolutionRecord {
  id: string;
  personaId: string;
  /** 受控演化区块：只允许 IRIS_EVOLUTION。 */
  block: 'IRIS_EVOLUTION';
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  proposedBody: string;
  rationale?: string;
  baseRevision: number;
  /** 裁决来源（只可能是 `allowed-once` 才应用）。 */
  approvalAction?: ApprovalOutcome;
  /** 审批备注（驳回原因/批准说明），持久化在 rationale 中回显。 */
  decisionNote?: string;
  createdAt: number;
  decidedAt?: number;
}

export interface PersonaEvolutionInput {
  personaId: string;
  proposedBody: string;
  rationale?: string;
  baseRevision?: number;
}

/**
 * 人格仓库：正文、会话绑定与 IRIS_EVOLUTION 演化区块统一走 SQLite 事务。
 * 更新使用 revision 乐观锁；任何一步失败必须整笔回滚。
 */
export interface PersonaStore {
  create(input: PersonaCreateInput): PersonaRecord;
  get(id: string): PersonaRecord | undefined;
  list(): PersonaRecord[];
  update(id: string, patch: PersonaPatch, options?: { expectedRevision?: number }): PersonaRecord;
  bindSession(sessionId: string, personaId: string): void;
  personaForSession(sessionId: string): PersonaRecord | undefined;
  proposeEvolution(input: PersonaEvolutionInput): PersonaEvolutionRecord;
  listEvolutions(
    personaId?: string,
    status?: PersonaEvolutionRecord['status'],
  ): PersonaEvolutionRecord[];
  /** 只有 `allowed-once` 才会原子应用；`rejected` 落为 rejected，
   *  `cancelled` / `unavailable` 落为 cancelled（一律 fail-closed，不改正文）。
   *  同一条演化记录只能裁决一次（`allowed-once` 不是可复用令牌）。 */
  decideEvolution(evolutionId: string, outcome: ApprovalOutcome, note?: string): PersonaEvolutionRecord;
}

// ---------- 认知账本服务 ----------

export interface RecentAtomsOptions {
  limit?: number;
  kinds?: readonly AtomKind[];
  /** 默认 false：只返回活跃原子。 */
  includeInactive?: boolean;
}

/** 认知 DAG 账本：Append-Only 写入、确定性更替、可回滚，全部同库事务。 */
export interface CognitiveLedger {
  appendUtterance(input: UtteranceInput): AtomRecord;
  appendClaim(input: ClaimInput): AtomRecord;
  appendDirective(input: DirectiveInput): AtomRecord;
  link(input: LinkInput): LinkRecord;
  supersede(input: SupersedeInput): SupersedeResult;
  /** 归档式忘记：tombstone + SUPERSEDES，绝不物理删除原子；返回的 edges 可回滚。 */
  forgetClaim(input: ForgetClaimInput): SupersedeResult;
  rollbackSupersede(edgeSeq: number): SupersedeRollbackResult;
  getAtom(id: string): AtomRecord | undefined;
  recentAtoms(scopeKey: ScopeKey, options?: RecentAtomsOptions): AtomRecord[];
  scopeOverview(scopeKey: ScopeKey): LedgerScopeOverview;
  scopeHealth(scopeKey: ScopeKey): LedgerScopeHealth;
  listGroupMembers(scopeKey: ScopeKey): MemberAliasRecord[];
  grantGroupMembership(input: MemberAliasInput): void;
  withdrawGroupMembership(uid: string, groupScopeKey: ScopeKey): number;
  readonly coreBlocks: CoreBlockStore;
  readonly personas: PersonaStore;
  readonly privacy: PrivacyWall;
}

// ---------- 4 段式工作记忆（M2） ----------

export type WorkingMemorySegmentName =
  | 'stable_anchor'
  | 'recent_window'
  | 'auto_memory'
  | 'current_impulse';

export interface WorkingMemorySegment {
  /** 1 稳态锚点 → 2 近期现场窗 → 3 自动工作记忆 → 4 当前刺激。 */
  index: 1 | 2 | 3 | 4;
  name: WorkingMemorySegmentName;
  text: string;
  chars: number;
}

/** 当前刺激：当前消息（含富化文本/引用元信息）+ 精确时间。 */
export interface CurrentStimulus {
  text: string;
  receivedAt?: number;
  messageId?: string;
  atomId?: string;
  seq?: number;
  enrichedText?: string;
  quoted?: QuotedMessage;
}

export interface WorkingMemoryInput {
  personaId: string;
  /** 常驻工具表：只序列化 `resident === true` 的 Schema，并按 name 排序。 */
  tools: readonly ToolSpec[];
  scopeKey: ScopeKey;
  viewer: PrivacyViewer;
  current: CurrentStimulus;
  /** Segment 3 的尾部自动工作记忆（由 RecallService 产出）。 */
  autoMemory?: string;
  /** 最近活跃交互条数，默认 12。 */
  activeLimit?: number;
  /** 唤醒前旁听原文条数，默认 8；实现钳制在 5–10。 */
  observeLimit?: number;
  /** Segment 2 字符预算（含标题/格式）。 */
  recentCharBudget?: number;
  /** 低频 core_blocks 条数上限，默认 4。 */
  coreBlockLimit?: number;
  /** 目标模型原生支持 tools 时，S1 不重复序列化工具 parameters（默认 true）。 */
  nativeTools?: boolean;
  /**
   * 当前作用域 + `global` 可见的已审核表情包摘要；存在且 `total > 0` 时
   * 在 Segment 3 附一行极简提示，帮助模型判断"现在能不能发表情包"。
   */
  memeDigest?: MediaMemeDigest;
}

/**
 * 4 段式上下文帧。
 * `stablePrefix = segment1`：同 scope 逐字节确定，才能自然保持前缀缓存；
 * Segment 2 作为独立历史消息，Segment 3/4 紧随其后。
 */
export interface WorkingMemoryFrame {
  segments: readonly WorkingMemorySegment[];
  /** Segment 1 的独立边界（M3 直接在此打缓存断点，不需要再解析整帧）。 */
  segment1: WorkingMemorySegment;
  text: string;
  stablePrefix: string;
  chars: number;
  activeCount: number;
  observeCount: number;
}

/**
 * 近期现场窗直接查 `atoms`：活跃交互 + `meta.observed = true` 的唤醒前旁听原文，
 * 保留完整 `content` 与 `enriched_text`，不做头删双轨、不做原地短句折叠。
 */
export interface WorkingMemoryAssembler {
  assemble(input: WorkingMemoryInput): WorkingMemoryFrame;
  readonly maxObserve: number;
}

export interface WorkingMemoryOptions {
  activeLimit?: number;
  observeLimit?: number;
  recentCharBudget?: number;
  coreBlockLimit?: number;
}

// ---------- 本地四路同源召回（M2） ----------

export type RecallPath = 'fts' | 'hot' | 'cold' | 'graph' | 'alias';

export interface RecallQuery {
  scopeKey: ScopeKey;
  viewer: PrivacyViewer;
  text: string;
  /** 查询向量；缺省时跳过热/冷向量两路（仍保留 FTS/图谱/别名）。 */
  embedding?: Float32Array;
  limit?: number;
  charBudget?: number;
  /** 每路初始候选数（默认 30）。 */
  candidateLimit?: number;
}

export interface RecallHit {
  seq: number;
  atomId: string;
  scopeKey: ScopeKey;
  visibility: Visibility;
  content: string;
  enrichedText?: string;
  score: number;
  paths: readonly RecallPath[];
}

/** 单路漏斗：候选 → 隐私墙放行 → 排除失效 → 新命中。 */
export interface RecallFunnel {
  path: RecallPath;
  candidates: number;
  allowed: number;
  added: number;
  supersededDropped: number;
  ms: number;
}

/** 供 Studio「四路 Recall 隐私墙调试漏斗」直接展示的明细。 */
export interface RecallDebug {
  paths: readonly RecallFunnel[];
  aliases: readonly string[];
  scopes: readonly ScopeKey[];
  candidates: number;
  allowed: number;
  supersededDropped: number;
  deduped: number;
  final: number;
  truncated: boolean;
  charBudget: number;
  chars: number;
  ms: number;
}

export interface RecallResult {
  hits: readonly RecallHit[];
  text: string;
  debug: RecallDebug;
}

export interface RecallService {
  recall(query: RecallQuery): RecallResult;
}

export interface RecallOptions {
  rrfK?: number;
  weights?: Partial<Record<RecallPath, number>>;
  memberAliasTtlMs?: number;
  candidateLimit?: number;
  /** 结构化告警出口（默认 console.warn）；向量层降级必须留痕，禁止静默吞错。 */
  log?: { warn(message: string, detail?: unknown): void };
}

// ---------- 单一云端 Distiller（M2） ----------

export interface DistillClaimDraft {
  content: string;
  subjectKey: string;
  anchors?: readonly string[];
  /** 证据来源 Utterance 的 seq；写入 DERIVED_FROM。 */
  sourceSeqs?: readonly number[];
  confidence?: number;
}

export interface DistillRelationDraft {
  srcAtomId: string;
  dstAtomId: string;
  evidence?: string;
  weight?: number;
}

export interface DistillSupersedeDraft {
  content: string;
  subjectKey: string;
  anchors?: readonly string[];
  targetAtomId?: string;
  sourceSeqs?: readonly number[];
}

export interface DistillCoreBlockDraft {
  key: string;
  label: string;
  content: string;
  visibility?: Visibility;
}

export interface DistillOutput {
  claims?: readonly DistillClaimDraft[];
  relations?: readonly DistillRelationDraft[];
  supersedes?: readonly DistillSupersedeDraft[];
  coreBlocks?: readonly DistillCoreBlockDraft[];
}

export type DistillSkipReason = 'budget' | 'backoff' | 'empty';

export interface DistillBudgetSnapshot {
  /** UTC 自然日 `YYYY-MM-DD`。 */
  day: string;
  limit: number;
  spent: number;
  remaining: number;
}

export interface DistillResult {
  ok: boolean;
  skipped?: DistillSkipReason;
  error?: string;
  /** 指数退避后的下一次允许时间（ms）。 */
  retryAt?: number;
  processed: number;
  /** 只在输出合法且写库成功后才推进。 */
  cursor?: number;
  claims: number;
  relations: number;
  supersedes: number;
  coreBlocks: number;
  tokensUsed: number;
  budget: DistillBudgetSnapshot;
}

export interface Distiller {
  distill(scopeKey: ScopeKey): Promise<DistillResult>;
  budget(): DistillBudgetSnapshot;
}

export interface DistillerOptions {
  db: Database;
  llm: LlmService;
  now?: () => number;
  dailyTokenBudget?: number;
  batchSize?: number;
  model?: ModelSlotValue;
  /** 指数退避基数（默认 60s；1m/2m/4m…）。 */
  backoffBaseMs?: number;
  /** core_blocks 低频刷新间隔（默认 6h）。 */
  coreBlockRefreshMs?: number;
}

// ---------- 多模态资产库（M2 实现） ----------

export type MediaRole = 'ephemeral' | 'meme' | 'pinned' | 'file';
export type MediaReviewStatus = 'pending' | 'approved' | 'rejected';
export type MediaKind = 'image' | 'audio' | 'video' | 'file';

export interface MediaAsset {
  sha256: string;
  ext: string;
  mime: string;
  kind: MediaKind;
  bytes: number;
  role: MediaRole;
  /** 首次入库时的作用域；`ephemeral` 媒体严格绑定它。 */
  scopeKey: ScopeKey;
  visibility: Visibility;
  reviewStatus: MediaReviewStatus;
  caption?: string;
  ocrText?: string;
  moodTags: string[];
  transcript?: string;
  enrichedText?: string;
  sourceAtomId?: string;
  /** 入站时协议端已声明是（动画）表情包；用于 Vision 未判定时的保守入包依据。 */
  isAnimatedMeme?: boolean;
  /** Vision 判定的表情包结果；`undefined` 表示尚未判定（区别于明确判为 false）。 */
  isMeme?: boolean;
  /** Vision 判定的表情包置信度 0–1。 */
  memeConfidence?: number;
  createdAt: number;
  lastAccessAt?: number;
}

export interface MediaPutInput {
  data: Uint8Array;
  mime?: string;
  ext?: string;
  scopeKey: ScopeKey;
  visibility: Visibility;
  role?: MediaRole;
  caption?: string;
  ocrText?: string;
  moodTags?: readonly string[];
  transcript?: string;
  enrichedText?: string;
  sourceAtomId?: string;
  /** 协议端透传的表情包线索（QQ `sub_type=1` / `[动画表情]` / `mface`）。 */
  isAnimatedMeme?: boolean;
  /** 上传/导入方显式声明已审核通过（仅 `role='meme'` 的管理员直传使用）。 */
  reviewApproved?: boolean;
  now?: number;
}

export interface MediaSearchQuery {
  text?: string;
  moodTags?: readonly string[];
  /** 查询向量；缺省走纯 fts_media 检索。 */
  embedding?: Float32Array;
  scopeKey: ScopeKey;
  visibility: Visibility;
  viewer: PrivacyViewer;
  limit?: number;
}

export interface MediaMemeQuery {
  /** 语义/画面描述（可选）：与 `moodTags` 一起参与混合检索。 */
  text?: string;
  /** 情绪/场景关键词：作为软加分，不再要求全部命中。 */
  moodTags?: readonly string[];
  scopeKey: ScopeKey;
  viewer: PrivacyViewer;
  limit?: number;
  /** 最低相关度门槛（0–1）；低于它的候选一律丢弃，绝不"兜底发一张最新图"。 */
  minScore?: number;
}

/** `send_meme` 提示用的轻量可用表情包摘要（不含资产明细）。 */
export interface MediaMemeDigest {
  total: number;
  /** 出现次数最多的标签（已按频次降序）。 */
  topTags: readonly string[];
}

export interface MediaEnrichOptions {
  sha256: string;
  kind: 'vision' | 'asr';
  /** true 时忽略缓存强制重新富化（默认 false，同 sha256 0-token 复用）。 */
  force?: boolean;
  /** 缓存命中时仍需回填的目标原子（可与 sha 无关，例如转发的同一张图）。 */
  atomId?: string;
  atomSeq?: number;
}

export interface MediaEnricherInput {
  asset: MediaAsset;
  data: Uint8Array;
}

export interface MediaVisionResult {
  caption: string;
  moodTags?: readonly string[];
  ocrText?: string;
  enrichedText?: string;
  /** Vision 是否判定为表情包/梗图/配字反应图（缺省视为"未判定"，不等于 false）。 */
  isMeme?: boolean;
  /** 表情包判定置信度 0–1；缺省视为未判定。 */
  memeConfidence?: number;
}

export interface MediaAsrResult {
  transcript: string;
  enrichedText?: string;
}

export interface MediaEnrichers {
  vision?: (input: MediaEnricherInput) => Promise<MediaVisionResult>;
  asr?: (input: MediaEnricherInput) => Promise<MediaAsrResult>;
}

export interface MediaEnrichOutcome {
  asset: MediaAsset;
  cached: boolean;
  /** 0 表示命中缓存，没有调用模型。 */
  tokens: number;
}

export interface MediaImportResult {
  imported: number;
  skipped: number;
  /** 路径穿越/非法扩展名/sha 不匹配/host-sync 等被拒绝的条目名。 */
  rejected: readonly string[];
  /** 与 `rejected` 一一对应的中文原因（Studio 直接透传给前端展示）。 */
  rejectedDetails?: readonly MediaRejectDetail[];
}

/** 单条导入/批量操作失败明细：条目标识 + 可读中文原因。 */
export interface MediaRejectDetail {
  /** 导入包的条目路径或资产 sha256。 */
  name: string;
  reason: string;
}

/** 手动编辑资产元数据（PATCH /api/media/assets/:sha256）。 */
export interface MediaAssetPatch {
  caption?: string;
  ocrText?: string;
  moodTags?: readonly string[];
  /** 仅在管理员显式晋升公共库时使用；其余场景只允许 `'global'`。 */
  scopeKey?: ScopeKey;
}

/**
 * 清理预演结果：`dryRun` 为 true 时不删任何文件，
 * `count`/`bytes` 是本轮将清理的条数与可释放字节数。
 */
export interface MediaPruneOutcome {
  deleted: number;
  bytes: number;
  dryRun: boolean;
}

/** 资产库聚合摘要（探索/清理前的体积与构成概览）。 */
export interface MediaStats {
  total: number;
  bytes: number;
  memes: number;
  ephemeral: number;
  pinned: number;
  untagged: number;
  pendingReview: number;
}

export type MediaSort = 'created_desc' | 'last_access_desc' | 'bytes_desc';

export interface MediaListQuery {
  /** 空串表示不过滤（`global` / `all` 由 API 层展开）。 */
  scopeKey?: string;
  role?: MediaRole;
  reviewStatus?: MediaReviewStatus;
  q?: string;
  untagged?: boolean;
  sort?: MediaSort;
  limit?: number;
  offset?: number;
}

export interface MediaListResult {
  assets: MediaAsset[];
  total: number;
  /** 全量（同一筛选条件）聚合摘要；分页不影响它。 */
  stats: MediaStats;
}

export type MediaBatchAction = 'approve' | 'reject' | 'set_role' | 'enrich';

export interface MediaBatchOutcome {
  ok: number;
  failed: number;
  errors: readonly MediaRejectDetail[];
}

/** 导出包内的单条资产元数据；文件固定放在 `blobs/<2hex>/<sha>.<ext>`。 */
export interface MediaBundleAsset {
  sha256: string;
  ext: string;
  mime: string;
  kind: MediaKind;
  bytes: number;
  role: MediaRole;
  scopeKey: ScopeKey;
  visibility: Visibility;
  reviewStatus: MediaReviewStatus;
  caption?: string;
  ocrText?: string;
  moodTags: readonly string[];
  transcript?: string;
  enrichedText?: string;
  sourceAtomId?: string;
  createdAt: number;
  lastAccessAt?: number;
}

export interface MediaBundleManifest {
  version: 1;
  assets: readonly MediaBundleAsset[];
}

/** 导出包固定清单文件名；不接受 host-sync / host-cloud 等外来自定义清单。 */
export const MEDIA_BUNDLE_MANIFEST = 'manifest.json';

/** `vec_media` 与热/冷原子向量表同规则：DDL 必须在事务外，扩展不可用时降级纯 FTS。 */
export interface MediaVectorIndexOptions {
  db: Database;
  dimension: number;
  vecAvailable?: boolean;
  loadExtension?: (db: Database) => void;
}

export interface MediaVectorStatus {
  available: boolean;
  table: string;
  dimension: number;
  created: boolean;
  rebuilt: boolean;
  reason?: string;
}

export interface MediaEmbedDocumentInput {
  text: string;
  kind: MediaKind;
  mime: string;
  sha256: string;
  /** 本地资产路径（图片配合视觉向量模型可走图文混合嵌入）。 */
  blobPath: string;
}

export interface MediaVaultOptions {
  db: Database;
  dataDir: string;
  privacy?: PrivacyWall;
  now?: () => number;
  enrichers?: MediaEnrichers;
  /** `vec_media` 维度；缺省 1024。 */
  dimension?: number;
  vecAvailable?: boolean;
  loadExtension?: (db: Database) => void;
  /**
   * 文本嵌入器：用于 `vec_media` 写入与 KNN 召回。
   * 缺省或返回 null 时无缝降级为纯 FTS5（绝不抛错阻断主链）。
   */
  embedder?: (text: string) => Promise<Float32Array | null>;
  /**
   * 文档侧多模态嵌入器（优先于 `embedder` 用于写入 `vec_media`）：
   * 配置 EmbeddingGemma 2 等图文同空间模型时，可将图片路径与配文联合编码入库；
   * 未提供或返回 null 时自动回退 `embedder(text)` 或纯 FTS5。
   */
  documentEmbedder?: (input: MediaEmbedDocumentInput) => Promise<Float32Array | null>;
  /** 嵌入维度；缺省与 `dimension` 一致。 */
  embedDim?: number;
  /** 入站图片经 Vision 确认后自动转 `role='meme'`（默认 true）。 */
  autoIntakeMemes?: boolean;
  /** 高置信表情包自动审核通过（默认 true）；关闭后一律落 `pending`。 */
  autoApproveMemes?: boolean;
  /**
   * 群聊来源的表情包自动晋升 `scope_key='global'` 公共库（默认 true）。
   * 私聊（`:private:`）来源**永不**自动晋升——严守私聊不外泄。
   */
  autoPromoteGroupMemesToGlobal?: boolean;
  maxBlobBytes?: number;
  /** 导入包最多条目数（默认 500；2GB 容器下的防压缩炸弹上限）。 */
  maxBundleEntries?: number;
  /** 导入包解压后总字节上限（默认 64MB；与 2GB 容器内存预算对齐）。 */
  maxBundleUncompressedBytes?: number;
}

/**
 * 内容寻址资产库：`data/media/blobs/<2hex>/<sha256>.<ext>` + 单表 media_assets。
 * 普通聊天媒体（ephemeral）严禁跨群当表情包发出；meme/pinned 永久免 GC。
 */
export interface MediaVault {
  put(input: MediaPutInput): Promise<MediaAsset>;
  get(sha256: string): MediaAsset | undefined;
  blobPath(sha256: string, ext: string): string;
  readBlob(asset: MediaAsset): Promise<Uint8Array>;
  /**
   * 运行期注册/覆盖富化器（内核在 llm 就绪后注册 vision/asr）。
   * 返回注销函数；注销时仅当仍是本次注册的实现才移除。
   */
  registerEnricher(
    kind: 'vision',
    enricher: (input: MediaEnricherInput) => Promise<MediaVisionResult>,
  ): () => void;
  registerEnricher(
    kind: 'asr',
    enricher: (input: MediaEnricherInput) => Promise<MediaAsrResult>,
  ): () => void;
  /** 一次富化全局复用：同 sha256 后续命中直接返回缓存结果（0 token）。 */
  enrich(input: MediaEnrichOptions): Promise<MediaEnrichOutcome>;
  /** 为存量未向量化图片按当前 vision/text 嵌入器补建 vec_media 行（分批调用）。 */
  backfillEmbeddings(input?: { limit?: number }): Promise<{
    scanned: number;
    embedded: number;
    skipped: number;
  }>;
  search(query: MediaSearchQuery): MediaAsset[];
  /**
   * 混合语义检索：注入 `embedder` 时把查询词编码后与 FTS5 做 RRF 融合。
   * 无嵌入能力时与 `search` 完全等价（纯 FTS5），不会抛错。
   */
  searchHybrid(query: MediaSearchQuery): Promise<MediaAsset[]>;
  /**
   * `send_meme` 的检索入口：只返回 `role='meme' AND review_status='approved'`，
   * 且仅限全局库（`scope_key='global'` / `visibility='public'`）或调用方自己的作用域。
   */
  searchMemes(query: MediaMemeQuery): MediaAsset[];
  /** `searchMemes` 的混合语义版本；`send_meme` 走这条以提升"语义贴题"命中率。 */
  searchMemesHybrid(query: MediaMemeQuery): Promise<MediaAsset[]>;
  /**
   * 当前作用域 + `global` 可见的已审核表情包摘要（`send_meme` 提示用）。
   * 只返回计数与 Top 标签，绝不下发资产明细或其它群的内容。
   */
  memeDigest(query: { scopeKey: ScopeKey; viewer: PrivacyViewer }): MediaMemeDigest;
  /** 提升为 `meme` 时会把审核态复位为 `pending`，必须重新审核才能下发。 */
  setRole(sha256: string, role: MediaRole): MediaAsset;
  review(
    sha256: string,
    decision: Exclude<MediaReviewStatus, 'pending'>,
    reviewerId?: string,
  ): MediaAsset;
  /** 与 `searchMemes` 同口径：meme + approved，且仅全局库或调用方自己的作用域。 */
  canSendAsMeme(sha256: string, viewer: PrivacyViewer): boolean;
  /** 手动编辑描述/OCR/情绪标签（同事务重建 fts_media 行）。 */
  update(sha256: string, patch: MediaAssetPatch): MediaAsset;
  /** 记录一次使用（预览/发送/批量处理）：仅在有 `last_access_at` 语义时刷新。 */
  touch(sha256: string, at?: number): void;
  /**
   * 只清理超期冷 ephemeral；meme/pinned 永不清理。
   * `dryRun: true` 只统计条数与字节数，不删除任何文件。
   */
  prune(options?: { now?: number; ephemeralMaxAgeMs?: number; dryRun?: boolean }): Promise<MediaPruneOutcome>;
  /** 导出 zip；传 `scopeKey` 时只导出该作用域，未传则导出全库（调用方必须自行确认权限）。 */
  exportBundle(
    sha256s?: readonly string[],
    options?: { scopeKey?: ScopeKey },
  ): Promise<Uint8Array>;
  importBundle(bundle: Uint8Array): Promise<MediaImportResult>;
}

/** 媒体向量表名（rowid = media_assets.rowid）。 */
export const MEDIA_VEC_TABLE = 'vec_media';
/** 媒体全文索引表名（rowid = media_assets.rowid）。 */
export const MEDIA_FTS_TABLE = 'fts_media';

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
  | { label: string; kind: 'navigate'; route: string };

export interface ActionCard {
  title: string;
  description?: string;
  actions: ActionCardAction[];
}

/** 出站消息（v2 原语）；能力协商按字段映射到 AdapterCapabilities。 */
export interface OutboundMessage {
  text?: string;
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
}

export interface AdapterSendResult {
  messageId?: string;
}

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
  /** 逻辑记忆域：`qq` 或 `web`（不是适配器 ID，也不是 `webchat`）。 */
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

// ---------- 8 节点显式状态图（M3 实现，M1 定契约） ----------

export const GRAPH_TOPOLOGY_VERSION = 2;

export type GraphNodeId =
  | 'ingest_enrich'
  | 'wake_or_pulse_gate'
  | 'governance_gate'
  | 'safety_gate'
  | 'compile_working_memory'
  | 'slash_bypass_or_reason_loop'
  | 'decorate_effects'
  | 'atomic_commit';

export interface GraphNodeSpec {
  id: GraphNodeId;
  label: string;
  /** 从 1 开始的执行序号（Flow Lens 布局用）。 */
  index: number;
  description: string;
  /** 该节点负责的守卫/副作用清单（机器可读，直连 Flow Lens）。 */
  guards: readonly string[];
}

export type GraphTerminalId = 'observe_branch' | 'halt' | 'done';

export interface GraphTerminalSpec {
  id: GraphTerminalId;
  label: string;
  description: string;
}

export interface GraphEdgeSpec {
  from: GraphNodeId;
  to: GraphNodeId | GraphTerminalId;
  /** 迁移条件（用于图上标注；执行器另有类型化分支）。 */
  when: string;
}

export interface GraphTopology {
  version: number;
  entry: GraphNodeId;
  nodes: readonly GraphNodeSpec[];
  edges: readonly GraphEdgeSpec[];
  terminals: readonly GraphTerminalSpec[];
}

/** 一次 Impulse 的入口路由：聊天/静默旁听/主动脉冲/斜杠旁路/回放分叉。 */
export type GraphRoute = 'chat' | 'observe' | 'pulse' | 'slash' | 'replay';

export type GraphStepOutcome = 'continue' | 'halt' | 'branch' | 'error';

export interface GraphStepRecord {
  impulseId?: string;
  node: GraphNodeId;
  at: number;
  outcome: GraphStepOutcome;
  detail?: string;
}

export interface ExplicitStateGraph {
  readonly topology: GraphTopology;
  nodeIds(): readonly GraphNodeId[];
  /** 按节点结果给出下一节点；null 表示本轮终止。 */
  next(node: GraphNodeId, outcome?: GraphStepOutcome): GraphNodeId | null;
  routePath(route: GraphRoute): readonly (GraphNodeId | GraphTerminalId)[];
}

// ---------- M3 引擎统一原语 ----------

export type ImpulseKind = 'message' | 'group_event' | 'proactive' | 'scheduled' | 'replay';

export interface ImpulseImage {
  url?: string;
  path?: string;
  sha256?: string;
}

/** 进入 8 节点状态图的统一刺激：真人消息/群事件/主动脉冲/定时提醒共用。 */
/**
 * 入站统一入口：适配器不再直接 `pipeline.dispatch`，而是交给 ingress。
 * v2 开启时走 `platform.ingest → onInbound → TurnRunner`；关闭时回落 v1。
 */
export interface TurnIngress {
  submit(event: UnifiedMessageEvent): Promise<void>;
  /** 由 `platform.onInbound` 注册，仅供 PlatformManager 在通过校验后调用。 */
  deliver(inbound: InboundMessage): Promise<void>;
}

export interface UnifiedImpulse {
  id: string;
  kind: ImpulseKind;
  scopeKey: ScopeKey;
  chatType: ChatType;
  /** 逻辑记忆域：qq / web。 */
  network: string;
  adapterId?: string;
  messageId?: string;
  senderId?: string;
  senderName?: string;
  senderRole?: SenderRole;
  text: string;
  enrichedText?: string;
  isAtBot?: boolean;
  isReplyToBot?: boolean;
  mentionsAll?: boolean;
  /** 显式旁听标记：写入 atoms 后命中 observe_branch，不进入生成。 */
  observeOnly?: boolean;
  images?: readonly ImpulseImage[];
  quoted?: QuotedMessage;
  receivedAt: number;
  /** 主动/定时脉冲关联的 Directive(followup) 原子。 */
  directiveAtomIds?: readonly string[];
  proactiveKind?: ProactiveMotivation;
  /** Node 0 直接跳过 atoms 写入（斜杠旁路/纯系统刺激）。 */
  skipMemory?: boolean;
  meta?: Record<string, unknown>;
}

export type KernelEffect =
  | {
      type: 'reply.send';
      scopeKey: ScopeKey;
      content: OutboundMessage;
      impulseId?: string;
      /**
       * 幂等键：同一 (scopeKey, idempotencyKey) 只会向平台投递一次。
       * 缺省由 `impulseId + 正文指纹` 推导（见 effects.ts）。
       */
      idempotencyKey?: string;
      /** 投递成功后 ack 的跟进原子。 */
      followupAtomIds?: readonly string[];
    }
  | {
      type: 'memory.upsert';
      scopeKey: ScopeKey;
      visibility: Visibility;
      content: string;
      atomKind?: 'utterance' | 'claim';
      subjectKey?: string;
      anchors?: readonly string[];
      sourceAtomIds?: readonly string[];
      authorId?: string;
      authorName?: string;
    }
  | {
      type: 'memory.supersede';
      scopeKey: ScopeKey;
      visibility: Visibility;
      content: string;
      subjectKey: string;
      anchors?: readonly string[];
      targetAtomId?: string;
      sourceAtomIds?: readonly string[];
    }
  | {
      type: 'graph.upsert';
      scopeKey: ScopeKey;
      visibility: Visibility;
      srcId: string;
      dstId: string;
      relation: LinkRelation;
      evidence?: string;
      weight?: number;
    }
  | { type: 'persona.bind'; sessionId: string; personaId: string }
  | {
      type: 'followup.schedule';
      scopeKey: ScopeKey;
      visibility: Visibility;
      dueAt: number;
      reason: string;
      sourceAtomId?: string;
    };

export interface EffectOutcome {
  effect: KernelEffect;
  ok: boolean;
  atomIds: readonly string[];
  receipt?: DeliveryReceipt;
  error?: string;
}

export interface EffectDispatcher {
  dispatch(
    effects: readonly KernelEffect[],
    context?: { impulse?: UnifiedImpulse },
  ): Promise<readonly EffectOutcome[]>;
}

/** Actor 任务：`scopeKey:actorUid` 为防抖合桶键。 */
export interface ActorJob {
  id: string;
  scopeKey: ScopeKey;
  actorUid: string;
  impulse: UnifiedImpulse;
  /** 带图消息立即 flush，不等待防抖窗口。 */
  urgent?: boolean;
}

export type ActorJobStatus = 'completed' | 'failed' | 'aborted';

export interface ActorJobResult {
  ids: readonly string[];
  status: ActorJobStatus;
  error?: string;
  startedAt: number;
  finishedAt: number;
}

export interface ActorRunnerContext {
  signal: AbortSignal;
  jobs: readonly ActorJob[];
}

export type ActorRunner = (context: ActorRunnerContext) => Promise<void> | void;

export interface ActorSchedulerOptions {
  debounceMs?: number;
  /**
   * 单桶 runner 的看门狗超时（默认 300s）：超时 abort 并强制结算为 aborted，
   * 释放 scope 槽位继续消费后续队列，避免一个挂死任务永久卡住整条 scope。
   */
  timeoutMs?: number;
  now?: () => number;
}

export interface ActorScheduler {
  submit(job: ActorJob, run: ActorRunner): Promise<ActorJobResult>;
  flush(scopeKey?: ScopeKey): Promise<void>;
  stop(scopeKey?: ScopeKey): number;
  pending(scopeKey?: ScopeKey): number;
  running(scopeKey?: ScopeKey): string | undefined;
}

export interface BuiltinToolResult {
  ok: boolean;
  content?: string | ReplyContent;
  reason?: string;
  truncated?: boolean;
}

export interface BuiltinToolOptions {
  db: Database;
  privacy: PrivacyWall;
  recall?: RecallService;
  media?: MediaVault;
  platform?: PlatformManager;
  approval?: ApprovalService;
  auth?: AuthService;
  /** tools/pre-execute 的测试/内核 seam；返回 undefined 视为 allow。 */
  preExecute?: (exec: ToolExecution) => ToolDecision | undefined | Promise<ToolDecision | undefined>;
  maxResultChars?: number;
  /** `send_meme` 两次发送的最小间隔（毫秒，默认 60000）。 */
  memeCooldownMs?: number;
}

export interface BuiltinToolRegistry {
  readonly tools: readonly ToolSpec[];
  get(name: string): ToolSpec | undefined;
  execute(
    name: string,
    args: Record<string, unknown>,
    call: ToolCallContext,
  ): Promise<BuiltinToolResult>;
}

export interface GateTraceEntry {
  node: GraphNodeId;
  allowed: boolean;
  reason?: string;
  /** 门控扣分（可解释漏斗）。 */
  deduction?: number;
  detail?: Record<string, unknown>;
}

export interface TraceSegmentToken {
  index: 1 | 2 | 3 | 4;
  name: string;
  chars: number;
  tokens: number;
}

export interface TurnTraceRecord {
  id: string;
  impulseId: string;
  scopeKey: ScopeKey;
  route: GraphRoute;
  nodePath: readonly GraphNodeId[];
  segmentTokens: readonly TraceSegmentToken[];
  promptTokens: number;
  completionTokens: number;
  /** 真实 cached_tokens（不是估算）。 */
  cachedTokens: number;
  recallDebug?: RecallDebug;
  gateDecisions: readonly GateTraceEntry[];
  effects: readonly { type: KernelEffect['type']; ok: boolean }[];
  impulse: UnifiedImpulse;
  personaId?: string;
  parameters?: Record<string, unknown>;
  outcome:
    | 'running'
    | 'interrupted'
    | 'committed'
    | 'observed'
    | 'blocked'
    | 'failed'
    | 'aborted'
    | 'replayed';
  error?: string;
  startedAt: number;
  finishedAt: number;
}

export interface ReplayOptions {
  /**
   * 精确源轨迹 ID（`turn_traces.id`）。提供时必须命中该行，
   * 修复旧实现按 `impulse_id + started_at DESC` 取"最新"导致分叉链自我漂移的问题。
   */
  traceId?: string;
  /** 兼容旧调用：按 impulse_id 取最新轨迹；有 traceId 时忽略。 */
  impulseId?: string;
  fork?: boolean;
  overrides?: {
    text?: string;
    isAtBot?: boolean;
    isReplyToBot?: boolean;
    personaId?: string;
    scopeKey?: ScopeKey;
    parameters?: Record<string, unknown>;
  };
  now?: number;
}

/** 诚实预演的路由判定：`blocked` 表示门控拦截，不写库也不产生 effect。 */
export type ReplayPredictedRoute = 'chat' | 'observe' | 'blocked';

/** 预演编译出的段（`tokens` 为 chars/4 估算，不是真实 LLM 用量）。 */
export interface ReplaySegment {
  index: 1 | 2 | 3 | 4;
  name: string;
  chars: number;
  tokens: number;
}

export interface ReplayRecallHit {
  atomId: string;
  seq: number;
  scopeKey: ScopeKey;
  content: string;
  score: number;
  paths: readonly RecallPath[];
}

export interface ReplaySegmentDiff {
  index: 1 | 2 | 3 | 4;
  name: string;
  originalChars: number;
  previewChars: number;
  originalTokens: number;
  previewTokens: number;
  deltaChars: number;
  deltaTokens: number;
}

export interface ReplayGateDiff {
  node: GraphNodeId;
  original?: { allowed: boolean; reason?: string };
  preview?: { allowed: boolean; reason?: string };
}

export interface ReplayDiffSummary {
  originalRoute: GraphRoute;
  predictedRoute: ReplayPredictedRoute;
  routeChanged: boolean;
  originalRecallHits: number;
  previewRecallHits: number;
  recallDelta: number;
  segments: readonly ReplaySegmentDiff[];
  gateDecisionsChanged: boolean;
  gateDiffs: readonly ReplayGateDiff[];
}

/**
 * Fork & Replay 的诚实预演结果：
 * 不写 `turn_traces`、不派发 effect、不调用 LLM；只真实跑门控 + recall + WorkingMemory 编译。
 */
export interface ReplayResult {
  dryRun: true;
  persisted: false;
  sourceTraceId: string;
  predictedRoute: ReplayPredictedRoute;
  gateDecisions: readonly GateTraceEntry[];
  segments: readonly ReplaySegment[];
  recallHits: readonly ReplayRecallHit[];
  diffSummary: ReplayDiffSummary;
  /** 预演采用的门控配置/状态假设（透明展示，不冒充真实轨迹）。 */
  assumptions: readonly string[];
  /** 工作记忆编译失败原因（例如库里没有可用人格）。 */
  compileError?: string;
}

export interface ProactiveQuietHours {
  start: string;
  end: string;
  timezone?: string;
}

export type ProactiveMotivation = 'watch' | 'follow_up' | 'chime_in' | 'initiate';

export interface ProactiveConfig {
  enabled: boolean;
  /** 白名单为空即全关；非空时只允许列出的 scope。 */
  allowedScopes: readonly ScopeKey[];
  quietHours?: ProactiveQuietHours;
  timezone?: string;
  suppressedUntil?: number;
  maxUnanswered?: number;
  cooldownMinutes?: number;
  hourlyQuota?: number;
  dailyQuota?: number;
  minSilenceMinutes?: number;
  askCooldownMinutes?: number;
  /** watch 直接短路永不发言；local/llm/decision 为生成档位。 */
  mode?: 'watch' | 'local' | 'llm' | 'decision';
  minValueScore?: number;
  /** 四种主动动机独立开关；缺省视为允许。 */
  motivations?: Partial<Record<ProactiveMotivation, boolean>>;
  followUp?: {
    minSilenceMinutes?: number;
    askCooldownMinutes?: number;
  };
}

export interface ProactivePolicyContext {
  scopeKey: ScopeKey;
  now: number;
  kind: ProactiveMotivation;
  lastHumanAt?: number;
  lastBotAt?: number;
  unansweredCount?: number;
  sentLastHour?: number;
  sentLast24h?: number;
  /** 0–100；valueScore 的第一项。 */
  willingness?: number;
  /** 最近 30 分钟真人消息数（热聊惩罚）。 */
  hotChatMessagesLast30m?: number;
  /** 连续主动发言次数（连发惩罚）。 */
  streak?: number;
  /** 最近反馈接话率 0–1；缺省 0.5。 */
  replyRate?: number;
  /** 是否存在未回复的提问。 */
  hasUnansweredQuestion?: boolean;
  llm?: {
    whyNow?: string;
    topicSource?: string;
    valueScore?: number;
    reasons?: readonly string[];
  };
  decision?: {
    approved?: boolean;
    risk?: number;
    reasons?: readonly string[];
  };
}

export interface ProactivePolicyDecision {
  allow: boolean;
  kind: ProactiveMotivation;
  reasons: readonly string[];
  valueScore: number;
  mode: 'watch' | 'local' | 'llm' | 'decision';
  rejectedBy?: string;
}

export interface ProactivePolicy {
  evaluate(config: ProactiveConfig, context: ProactivePolicyContext): ProactivePolicyDecision;
}

export interface ProactiveFeedbackRecord {
  id: number;
  impulseId: string;
  scopeKey: ScopeKey;
  status: 'sent' | 'replied' | 'ignored';
  valueMultiplier: number;
  deliveredAt: number;
  repliedAt?: number;
}

export interface ProactiveFeedbackOptions {
  db: Database;
  now?: () => number;
  windowMs?: number;
}

export interface ProactiveTickResult {
  due: number;
  scopes: number;
  enqueued: number;
  /** 被策略/开关顺延（未消耗重试次数）的指令数。 */
  deferred?: number;
  /** 本轮回收的僵尸 sending 数。 */
  reclaimed?: number;
}

export interface ProactiveScheduler {
  tick(now?: number): Promise<ProactiveTickResult>;
  scheduleFollowup(input: {
    scopeKey: ScopeKey;
    visibility: Visibility;
    dueAt: number;
    reason: string;
    sourceAtomId?: string;
  }): string;
}

export interface ProactiveFeedback {
  recordDelivery(input: {
    impulseId: string;
    scopeKey: ScopeKey;
    deliveredAt?: number;
  }): ProactiveFeedbackRecord;
  /** 反馈窗内收到真人 Utterance：返回被标记 replied 的条数。 */
  recordHumanReply(scopeKey: ScopeKey, at?: number): number;
  /** 超时未回复的 sent 记录扫为 ignored，返回条数。 */
  sweep(now?: number): number;
  valueMultiplier(scopeKey: ScopeKey): number;
  list(scopeKey?: ScopeKey): readonly ProactiveFeedbackRecord[];
}

export interface DecorateOptions {
  segmentThreshold?: number;
  splitMode?: 'regex' | 'word';
  splitRegex?: string;
  delayMode?: 'random' | 'log';
  delayRangeMs?: readonly [number, number];
  cleanupRule?: string;
  replyPrefix?: string;
  forwardThreshold?: number;
  emotionImage?: boolean;
}

export interface DecoratedReply {
  segments: readonly string[];
  delaysMs: readonly number[];
  forward: boolean;
  forwardNodes?: readonly ForwardNode[];
  quote?: boolean | string;
  ats?: readonly string[];
  image?: MediaAsset;
}

// ---------- v1 → v2 一次性无损迁移 ----------

export interface V1MigrationOptions {
  /** 旧数据根目录（其下有 memory.db 与 plugin-data/）。 */
  dataDir: string;
  /** 迁移产物根目录；缺省等于 dataDir。 */
  outDir?: string;
  dryRun?: boolean;
  now?: number;
}

export interface V1MigrationReport {
  alreadyMigrated: boolean;
  dryRun: boolean;
  /** 上次在换库与落标记之间中断，本次仅补写标记（数据已是 v2，未重复迁移）。 */
  recovered?: boolean;
  /** 旧库与数据目录的备份位置（dryRun 时为 undefined）。 */
  backupDir?: string;
  utterances: number;
  claims: number;
  /** 由旧 tier/归档态或 superseded_by 生成、并落在 SUPERSEDES 边上的旧 Claim 数。 */
  supersedes: number;
  relations: number;
  /** 由 entity_relations 补建的实体锚点数量。 */
  entityAnchors: number;
  aliases: number;
  personas: number;
  personaSessions: number;
  media: number;
  memes: number;
  warnings: string[];
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** v2 认知 DAG 账本（M1 提供）。 */
    cognitive: CognitiveLedger;
    /** v2 入站统一入口（适配器唯一入口；`KENSHIO_V2_TURN=0` 时内部回落 v1 dispatch）。 */
    ingress: TurnIngress;
    /** v2 统一接入枢纽（M1 提供）。 */
    platform: PlatformManager;
    /** v2 多模态资产库（M2 提供）。 */
    media: MediaVault;
    /** v2 4 段式工作记忆装配器（M2 提供）。 */
    workingMemory: WorkingMemoryAssembler;
    /** v2 本地四路自动召回（M2 提供）。 */
    recall: RecallService;
    /** v2 单一云端 Distiller（M2 提供）。 */
    distiller: Distiller;
    /** v2 8 节点显式状态图（M3 提供）。 */
    graph: ExplicitStateGraph;
    /** v2 按 scope 串行化的 Actor 队列（M4 提供；可缺省用于纯单元测试）。 */
    actor?: ActorScheduler;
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
export type SchemaField =
  | {
      type: 'string' | 'textarea' | 'string[]';
      label: string;
      default?: unknown;
      help?: string;
      secret?: boolean;
    }
  | {
      type: 'number';
      label: string;
      default?: number;
      help?: string;
      slider?: { min: number; max: number; step?: number };
    }
  | { type: 'boolean'; label: string; default?: boolean; help?: string }
  | {
      type: 'select';
      label: string;
      options: string[];
      labels?: string[];
      default?: string;
      help?: string;
    }
  | {
      type: 'model';
      label: string;
      default?: ModelSlotValue;
      modelFilter?: { task?: ModelTaskRole; capability?: string };
      help?: string;
    };
export interface PluginConfigSchema {
  title: string;
  fields: Record<string, SchemaField>;
}
