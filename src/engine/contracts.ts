import type { Database } from 'better-sqlite3';
import type { ApprovalService, AuthService, ChatType, ForwardNode, QuotedMessage, ReplyContent, ToolCallContext, ToolDecision, ToolExecution, ToolSpec, UnifiedMessageEvent } from '../contracts.ts';
import type { DeliveryReceipt, InboundMessage, OutboundMessage, PlatformManager } from '../runtime/platform-contracts.ts';
import type { LinkRelation, PrivacyWall, RecallDebug, RecallPath, RecallService, ScopeKey, SenderRole, Visibility } from '../ledger/contracts.ts';
import type { MediaAsset, MediaVault } from '../runtime/media-contracts.ts';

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
export type IngressResult =
  | { kind: 'handled' }
  | { kind: 'rejected'; reason: string }
  | { kind: 'turn'; result: TurnJobResult };

export interface TurnIngress {
  submit(event: UnifiedMessageEvent, signal?: AbortSignal): Promise<IngressResult>;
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
      /** Transport-only message. No conversation atom is recorded. */
      type: 'message.deliver';
      scopeKey: ScopeKey;
      adapterId?: string;
      content: OutboundMessage;
      idempotencyKey: string;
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
    context?: { impulse?: UnifiedImpulse; signal?: AbortSignal },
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
  /** 单独排队，可在等待或运行时取消此任务。 */
  signal?: AbortSignal;
}

export type ActorJobStatus = 'completed' | 'failed' | 'aborted';

export interface ActorJobResult {
  ids: readonly string[];
  status: ActorJobStatus;
  error?: string;
  startedAt: number;
  finishedAt: number;
}

export interface TurnJobResult extends ActorJobResult {
  outcome?: Exclude<TurnTraceRecord['outcome'], 'running'>;
}

export interface ActorRunnerContext {
  signal: AbortSignal;
  jobs: readonly ActorJob[];
}

export type ActorRunner = (context: ActorRunnerContext) => Promise<void> | void;

export interface ActorSchedulerOptions {
  /** 固定防抖窗，或每轮调度时读取的动态防抖窗（毫秒）。 */
  debounceMs?: number | (() => number);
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
  /** false 时不切分气泡；长文本转合并转发仍由 forwardThreshold 决定。 */
  segmentedReply?: boolean;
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
