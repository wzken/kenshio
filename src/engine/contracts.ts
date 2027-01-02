import { ProactiveTimezoneError, validateProactiveConfig } from './proactive/validation.ts';
import type { Database } from 'better-sqlite3';
import type { ApprovalService, AuthService, ChatType, ForwardNode, QuotedMessage, ReplyContent, ToolCallContext, ToolDecision, ToolExecution, ToolSpec, UnifiedMessageEvent } from '../contracts.ts';
import type { DeliveryReceipt, InboundMessage, OutboundMessage, PlatformManager } from '../runtime/platform-contracts.ts';
import type { LinkRelation, PrivacyWall, RecallDebug, RecallPath, RecallService, ScopeKey, SenderRole, Visibility } from '../ledger/contracts.ts';
import type { MediaAsset, MediaVault } from '../runtime/media-contracts.ts';
import type { Participation } from '../shared/social.ts';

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

/** Trusted adapter notification. Never bind this to user-controlled command arguments. */
export interface SourceInvalidation {
  platform: string;
  scopeKey: ScopeKey;
  messageId: string;
  senderId: string;
  threadId?: string;
  kind: 'edit' | 'recall';
}

export interface TurnIngress {
  invalidateSource?(source: SourceInvalidation): boolean;
  /** `controlOnly` rejects the event if the control handler did not consume it. */
  submit(event: UnifiedMessageEvent, signal?: AbortSignal, options?: {
    controlOnly?: boolean;
    /** Runs synchronously when the submitted turn starts on its Actor. */
    onTurnStart?: () => void;
  }): Promise<IngressResult>;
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
  proactiveKind?: ProactiveMotive;
  /** Node 0 直接跳过 atoms 写入（斜杠旁路/纯系统刺激）。 */
  skipMemory?: boolean;
  meta?: Record<string, unknown>;
}

/** Ordinary inputs before wake, or once an ambiguous reply falls back to chat. Never confirmed controls. */
export const turnInputObserved = Symbol('turn/input-observed');
/** Synchronous, local, post-selection contributions to the dynamic prompt only. */
export const turnContextHint = Symbol('turn/context-hint');
export type ObservedTurnInput = Readonly<Pick<UnifiedImpulse, 'kind' | 'scopeKey' | 'receivedAt' | 'skipMemory' | 'text'>
  & { directed?: boolean }>;

declare module '../host/context.ts' {
  interface Events {
    [turnInputObserved](input: ObservedTurnInput, synthetic: boolean): void;
    [turnContextHint](input: {
      scopeKey: ScopeKey;
      viewer: import('../ledger/contracts.ts').PrivacyViewer;
      selectedTools: ReadonlySet<string>;
    }): string | undefined;
  }
}

export type KernelEffect =
  | {
      type: 'reply.send';
      scopeKey: ScopeKey;
      /** 实际投递目标；缺省与 `scopeKey` 相同。用于隔离记忆域仍投递回原会话。 */
      deliveryScopeKey?: ScopeKey;
      adapterId?: string;
      threadId?: string;
      replyToMessageId?: string;
      content: OutboundMessage;
      impulseId?: string;
      /** Exact persisted inputs to this reply, including merged and injected turns. */
      sourceImpulseIds?: readonly string[];
      personaId?: string;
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
      threadId?: string;
      content: OutboundMessage;
      idempotencyKey: string;
    }
  | {
      type: 'memory.upsert';
      scopeKey: ScopeKey;
      visibility: Visibility;
      content: string;
      atomKind?: 'utterance' | 'claim';
      personaId?: string;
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
      personaId?: string;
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
      personaId?: string;
      srcId: string;
      dstId: string;
      relation: LinkRelation;
      evidence?: string;
      weight?: number;
    }
  | { type: 'persona.bind'; scopeKey: string; personaId: string }
  | {
      type: 'followup.schedule';
      scopeKey: ScopeKey;
      visibility: Visibility;
      personaId?: string;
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

export interface StoppableActorScheduler extends ActorScheduler {
  shutdown(): Promise<void>;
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
  personas?: import('../ledger/contracts.ts').PersonaStore;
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
    resultCharBudget?: number,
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
  /** 精确源轨迹 ID（`turn_traces.id`）。 */
  traceId: string;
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

export type ProactiveActionTier = 'silent' | 'react' | 'meme' | 'short_text' | 'full_text';
export type ProactiveMotive =
  | 'follow_up'
  | 'unanswered_question'
  | 'memory_surprise'
  | 'interest'
  | 'icebreak';
export type ProactiveRhythmState = 'open' | 'busy' | 'breathing_gap' | 'quiet';
export type ProactiveDeliveryTier = Exclude<ProactiveActionTier, 'silent'> | 'text';

export interface ProactiveQuietHours {
  /** `HH:00` */
  start: string;
  /** `HH:00` */
  end: string;
  timezone?: string;
}

export interface ProactiveRhythmConfig {
  enabled: boolean;
  windowSec?: number;
  busyMsgsPerMin?: number;
  busyAction?: 'silent' | 'react_only';
  minPauseSec?: number;
  maxPauseSec?: number;
}

export interface ProactiveFollowUpConfig {
  enabled: boolean;
  minSilenceMinutes?: number;
}

export interface ProactiveUnansweredQuestionConfig {
  enabled: boolean;
  minSilenceSec?: number;
  boost?: number;
}

export interface ProactiveMemorySurpriseConfig {
  enabled: boolean;
  minRecallScore?: number;
  dedupRecentMessages?: number;
  boost?: number;
}

export interface ProactiveInterestConfig {
  enabled: boolean;
  topics: readonly string[];
  matcher?: 'auto' | 'keyword';
  threshold?: number;
  boost?: number;
}

export interface ProactiveIcebreakConfig {
  enabled: boolean;
  minSilenceMinutes?: number;
  boost?: number;
}

export interface ProactiveJudgeConfig {
  enabled: boolean;
  mode?: 'worth' | 'risk';
  gateBySignals?: boolean;
  maxRisk?: number;
}

export interface ProactiveActionsConfig {
  allowReact?: boolean;
  reactEmojiIds?: readonly string[];
  reactDailyQuota?: number;
  reactCooldownMinutes?: number;
  allowMeme?: boolean;
  memeMinConfidence?: number;
  chimeMaxChars?: number;
  followUpMaxChars?: number;
  antiAssistantTone?: boolean;
}

export interface ProactiveHushConfig {
  enabled: boolean;
  windowSec?: number;
  cooldownMinutes?: number;
  keywords?: readonly string[];
  maxMessageChars?: number;
}

export interface ProactiveConfig {
  enabled: boolean;
  /** Group interaction style. Does not grant a scope, media or network permission. */
  participation?: Participation;
  /** 白名单为空即全关；非空时只允许列出的 scope。 */
  allowedScopes: readonly ScopeKey[];
  quietHours?: ProactiveQuietHours;
  timezone?: string;
  suppressedUntil?: number;
  maxUnanswered?: number;
  cooldownMinutes?: number;
  hourlyQuota?: number;
  dailyQuota?: number;
  minScore?: number;
  rhythm?: ProactiveRhythmConfig;
  followUp?: ProactiveFollowUpConfig;
  unansweredQuestion?: ProactiveUnansweredQuestionConfig;
  memorySurprise?: ProactiveMemorySurpriseConfig;
  interest?: ProactiveInterestConfig;
  icebreak?: ProactiveIcebreakConfig;
  judge?: ProactiveJudgeConfig;
  actions?: ProactiveActionsConfig;
  hush?: ProactiveHushConfig;
}

const PROACTIVE_SCOPE_RE = /^[A-Za-z0-9_-]+:(?:group|private):[A-Za-z0-9_.:@-]+$/;
export const DEFAULT_PROACTIVE_HUSH_KEYWORDS = [
  '闭嘴',
  '别吵',
  '别插嘴',
  '别说话',
  '好吵',
  '安静点',
  '退下',
  '滚',
] as const;

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function numberIn(value: unknown, fallback: number, min: number, max: number, integer = false): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  const clamped = Math.min(max, Math.max(min, parsed));
  return integer ? Math.round(clamped) : clamped;
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function stringList(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value.slice(0, maxItems)) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxChars || out.includes(trimmed)) continue;
    out.push(trimmed);
  }
  return out;
}

function clockOf(value: unknown): string | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 && value <= 23
      ? `${String(value).padStart(2, '0')}:00`
      : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const match = /^(\d{1,2})(?::00)?$/.exec(value.trim());
  if (!match) return undefined;
  const hour = Number(match[1]);
  return hour >= 0 && hour <= 23 ? `${String(hour).padStart(2, '0')}:00` : undefined;
}

function quietHoursOf(raw: unknown, fallback?: ProactiveQuietHours): ProactiveQuietHours | undefined {
  const input = recordOf(raw);
  if (!input) return fallback ? { ...fallback } : undefined;
  const start = clockOf(input.start) ?? fallback?.start;
  const end = clockOf(input.end) ?? fallback?.end;
  if (!start || !end) return fallback ? { ...fallback } : undefined;
  const timezone = typeof input.timezone === 'string' ? input.timezone.trim() : fallback?.timezone;
  return { start, end, ...(timezone && timezone.length <= 64 ? { timezone } : {}) };
}

function mergeSection<T extends object>(
  fallback: T,
  raw: unknown,
  build: (input: Record<string, unknown>, base: T) => T,
): T {
  const input = recordOf(raw);
  return input ? build(input, fallback) : { ...fallback };
}

function defaultProactiveConfig(): ProactiveConfig {
  return {
    enabled: false,
    allowedScopes: [],
    maxUnanswered: 3,
    cooldownMinutes: 30,
    hourlyQuota: 3,
    dailyQuota: 12,
    minScore: 0.35,
    rhythm: {
      enabled: false,
      windowSec: 180,
      busyMsgsPerMin: 6,
      busyAction: 'react_only',
      minPauseSec: 60,
      maxPauseSec: 600,
    },
    followUp: { enabled: true, minSilenceMinutes: 20 },
    unansweredQuestion: { enabled: true, minSilenceSec: 90, boost: 0.4 },
    memorySurprise: { enabled: false, minRecallScore: 0.55, dedupRecentMessages: 12, boost: 0.35 },
    interest: { enabled: false, topics: [], matcher: 'auto', threshold: 0.58, boost: 0.35 },
    icebreak: { enabled: false, minSilenceMinutes: 180, boost: 0.35 },
    judge: { enabled: false, mode: 'worth', gateBySignals: true, maxRisk: 2.5 },
    actions: {
      allowReact: false,
      reactEmojiIds: ['76', '128077', '63'],
      reactDailyQuota: 15,
      reactCooldownMinutes: 5,
      allowMeme: false,
      memeMinConfidence: 0.5,
      chimeMaxChars: 60,
      followUpMaxChars: 300,
      antiAssistantTone: true,
    },
    hush: {
      enabled: false,
      windowSec: 180,
      cooldownMinutes: 180,
      keywords: [...DEFAULT_PROACTIVE_HUSH_KEYWORDS],
      maxMessageChars: 24,
    },
  };
}

function normalizeProactiveConfigSection(
  raw: unknown,
  base: ProactiveConfig,
): ProactiveConfig {
  const result = validateProactiveConfig(raw === undefined ? {} : raw);
  if ('error' in result) {
    if (result.invalidTimezone) throw new ProactiveTimezoneError(result.error);
    throw new TypeError(result.error);
  }
  const input = result.input;
  const quietHours = input.quietHours === undefined
    ? base.quietHours ? { ...base.quietHours } : undefined
    : quietHoursOf(input.quietHours, base.quietHours);
  const timezoneRaw = typeof input.timezone === 'string' ? input.timezone.trim() : base.timezone;
  const participation = input.participation === 'called' || input.participation === 'natural' || input.participation === 'lively'
    ? input.participation : base.participation;
  const allowedScopesRaw = Array.isArray(input.allowedScopes) ? input.allowedScopes : base.allowedScopes;
  const allowedScopes: ScopeKey[] = [];
  for (const scope of allowedScopesRaw.slice(0, 100)) {
    if (typeof scope !== 'string') continue;
    const trimmed = scope.trim();
    if (!PROACTIVE_SCOPE_RE.test(trimmed) || allowedScopes.includes(trimmed as ScopeKey)) continue;
    allowedScopes.push(trimmed as ScopeKey);
  }
  const rhythmBase = base.rhythm ?? defaultProactiveConfig().rhythm!;
  const followBase = base.followUp ?? defaultProactiveConfig().followUp!;
  const unansweredBase = base.unansweredQuestion ?? defaultProactiveConfig().unansweredQuestion!;
  const memoryBase = base.memorySurprise ?? defaultProactiveConfig().memorySurprise!;
  const interestBase = base.interest ?? defaultProactiveConfig().interest!;
  const icebreakBase = base.icebreak ?? defaultProactiveConfig().icebreak!;
  const judgeBase = base.judge ?? defaultProactiveConfig().judge!;
  const actionsBase = base.actions ?? defaultProactiveConfig().actions!;
  const hushBase = base.hush ?? defaultProactiveConfig().hush!;

  const rhythm = mergeSection(rhythmBase, input.rhythm, (section, fallback) => {
    const minPauseSec = numberIn(section.minPauseSec, fallback.minPauseSec ?? 60, 0, 3600, true);
    const maxPauseSec = numberIn(section.maxPauseSec, fallback.maxPauseSec ?? 600, 60, 86400, true);
    return {
      enabled: booleanValue(section.enabled, fallback.enabled),
      windowSec: numberIn(section.windowSec, fallback.windowSec ?? 180, 30, 1800, true),
      busyMsgsPerMin: numberIn(section.busyMsgsPerMin, fallback.busyMsgsPerMin ?? 6, 1, 60, true),
      busyAction: section.busyAction === 'silent' || section.busyAction === 'react_only'
        ? section.busyAction
        : fallback.busyAction ?? 'react_only',
      minPauseSec,
      maxPauseSec: Math.max(minPauseSec, maxPauseSec),
    };
  });
  const followUp = mergeSection(followBase, input.followUp, (section, fallback) => ({
    enabled: booleanValue(section.enabled, fallback.enabled),
    minSilenceMinutes: numberIn(
      section.minSilenceMinutes,
      fallback.minSilenceMinutes ?? 20,
      0,
      10080,
      true,
    ),
  }));
  const unansweredQuestion = mergeSection(unansweredBase, input.unansweredQuestion, (section, fallback) => ({
    enabled: booleanValue(section.enabled, fallback.enabled),
    minSilenceSec: numberIn(section.minSilenceSec, fallback.minSilenceSec ?? 90, 0, 86400, true),
    boost: numberIn(section.boost, fallback.boost ?? 0.4, 0, 1),
  }));
  const memorySurprise = mergeSection(memoryBase, input.memorySurprise, (section, fallback) => ({
    enabled: booleanValue(section.enabled, fallback.enabled),
    minRecallScore: numberIn(section.minRecallScore, fallback.minRecallScore ?? 0.55, 0.1, 1),
    dedupRecentMessages: numberIn(
      section.dedupRecentMessages,
      fallback.dedupRecentMessages ?? 12,
      1,
      50,
      true,
    ),
    boost: numberIn(section.boost, fallback.boost ?? 0.35, 0, 1),
  }));
  const interest = mergeSection(interestBase, input.interest, (section, fallback) => ({
    enabled: booleanValue(section.enabled, fallback.enabled),
    topics: stringList(
      Array.isArray(section.topics) ? section.topics : fallback.topics,
      30,
      40,
    ),
    matcher: section.matcher === 'auto' || section.matcher === 'keyword'
      ? section.matcher
      : fallback.matcher ?? 'auto',
    threshold: numberIn(section.threshold, fallback.threshold ?? 0.58, 0.2, 0.95),
    boost: numberIn(section.boost, fallback.boost ?? 0.35, 0, 1),
  }));
  const icebreak = mergeSection(icebreakBase, input.icebreak, (section, fallback) => ({
    enabled: booleanValue(section.enabled, fallback.enabled),
    minSilenceMinutes: numberIn(
      section.minSilenceMinutes,
      fallback.minSilenceMinutes ?? 180,
      10,
      10080,
      true,
    ),
    boost: numberIn(section.boost, fallback.boost ?? 0.35, 0, 1),
  }));
  const judge = mergeSection(judgeBase, input.judge, (section, fallback) => ({
    enabled: booleanValue(section.enabled, fallback.enabled),
    mode: section.mode === 'worth' || section.mode === 'risk' ? section.mode : fallback.mode ?? 'worth',
    gateBySignals: booleanValue(section.gateBySignals, fallback.gateBySignals ?? true),
    maxRisk: numberIn(section.maxRisk, fallback.maxRisk ?? 2.5, 0, 5),
  }));
  const actions = mergeSection(actionsBase, input.actions, (section, fallback) => ({
    allowReact: booleanValue(section.allowReact, fallback.allowReact ?? false),
    reactEmojiIds: stringList(
      Array.isArray(section.reactEmojiIds) ? section.reactEmojiIds : fallback.reactEmojiIds ?? [],
      20,
      64,
    ),
    reactDailyQuota: numberIn(
      section.reactDailyQuota,
      fallback.reactDailyQuota ?? 15,
      0,
      200,
      true,
    ),
    reactCooldownMinutes: numberIn(
      section.reactCooldownMinutes,
      fallback.reactCooldownMinutes ?? 5,
      0,
      1440,
      true,
    ),
    allowMeme: booleanValue(section.allowMeme, fallback.allowMeme ?? false),
    memeMinConfidence: numberIn(
      section.memeMinConfidence,
      fallback.memeMinConfidence ?? 0.5,
      0,
      1,
    ),
    chimeMaxChars: numberIn(section.chimeMaxChars, fallback.chimeMaxChars ?? 60, 20, 300, true),
    followUpMaxChars: numberIn(
      section.followUpMaxChars,
      fallback.followUpMaxChars ?? 300,
      40,
      600,
      true,
    ),
    antiAssistantTone: booleanValue(section.antiAssistantTone, fallback.antiAssistantTone ?? true),
  }));
  const hush = mergeSection(hushBase, input.hush, (section, fallback) => ({
    enabled: booleanValue(section.enabled, fallback.enabled),
    windowSec: numberIn(section.windowSec, fallback.windowSec ?? 180, 30, 1800, true),
    cooldownMinutes: numberIn(
      section.cooldownMinutes,
      fallback.cooldownMinutes ?? 180,
      10,
      10080,
      true,
    ),
    keywords: Array.isArray(section.keywords)
      ? stringList(section.keywords, 40, 20)
      : [...(fallback.keywords ?? DEFAULT_PROACTIVE_HUSH_KEYWORDS)],
    maxMessageChars: numberIn(
      section.maxMessageChars,
      fallback.maxMessageChars ?? 24,
      6,
      80,
      true,
    ),
  }));
  const suppressedRaw = Object.prototype.hasOwnProperty.call(input, 'suppressedUntil')
    ? input.suppressedUntil
    : base.suppressedUntil;
  const suppressed = suppressedRaw === null || suppressedRaw === undefined
    ? undefined
    : numberIn(suppressedRaw, 0, 0, Number.MAX_SAFE_INTEGER, true);

  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : base.enabled,
    ...(participation ? { participation } : {}),
    allowedScopes,
    ...(quietHours ? { quietHours } : {}),
    ...(timezoneRaw && timezoneRaw.length <= 64 ? { timezone: timezoneRaw } : {}),
    ...(suppressed !== undefined ? { suppressedUntil: suppressed } : {}),
    maxUnanswered: numberIn(input.maxUnanswered, base.maxUnanswered ?? 3, 0, 1000, true),
    cooldownMinutes: numberIn(input.cooldownMinutes, base.cooldownMinutes ?? 30, 0, 10080, true),
    hourlyQuota: numberIn(input.hourlyQuota, base.hourlyQuota ?? 3, 0, 1000, true),
    dailyQuota: numberIn(input.dailyQuota, base.dailyQuota ?? 12, 0, 10000, true),
    minScore: numberIn(input.minScore, base.minScore ?? 0.35, 0, 1),
    rhythm,
    followUp,
    unansweredQuestion,
    memorySurprise,
    interest,
    icebreak,
    judge,
    actions,
    hush,
  };
}

/**
 * 只接受当前字段和类型；合法的部分配置才允许补全缺省值。
 * `enabled` 仅在显式布尔 `true` 时开启，避免字符串 "true" 之类的意外唤醒。
 */
export function normalizeProactiveConfig(
  raw: unknown,
  fallback?: Partial<ProactiveConfig>,
): ProactiveConfig {
  const defaults = defaultProactiveConfig();
  const base = fallback
    ? normalizeProactiveConfigSection(fallback, defaults)
    : defaults;
  return normalizeProactiveConfigSection(raw, base);
}

export interface ProactivePolicyContext {
  scopeKey: ScopeKey;
  now: number;
  motive: ProactiveMotive;
  lastHumanAt?: number;
  lastBotAt?: number;
  unansweredCount?: number;
  /** 仅统计非 react 的文本/表情包投递。 */
  sentLastHour?: number;
  /** 仅统计非 react 的文本/表情包投递。 */
  sentLast24h?: number;
  reactSentLast24h?: number;
  /** 0–1；有效样本为 replied + ignored + hushed。 */
  replyRate?: number;
  feedbackSamples?: number;
  streak?: number;
  signalScore?: number;
  signalHint?: string;
  rhythmState?: ProactiveRhythmState;
  rhythmBoost?: number;
  rhythmRejectedBy?: string;
  maxActionTier?: ProactiveActionTier;
  judge?: {
    approved?: boolean;
    risk?: number;
    reasons?: readonly string[];
  };
}

export interface ProactivePolicyDecision {
  allow: boolean;
  motive: ProactiveMotive;
  reasons: readonly string[];
  valueScore: number;
  suggestedTier: ProactiveActionTier;
  rejectedBy?: string;
}

export interface ProactivePolicy {
  evaluate(config: ProactiveConfig, context: ProactivePolicyContext): ProactivePolicyDecision;
}

export interface ProactiveFeedbackRecord {
  id: number;
  impulseId: string;
  scopeKey: ScopeKey;
  status: 'sent' | 'replied' | 'ignored' | 'hushed';
  actionTier: ProactiveDeliveryTier;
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
    actionTier: ProactiveDeliveryTier;
    deliveredAt?: number;
  }): ProactiveFeedbackRecord;
  /** 反馈窗内收到真人 Utterance：只结算非 react 的 sent 记录。 */
  recordHumanReply(scopeKey: ScopeKey, at?: number): number;
  /** 将窗内非 react 的 sent 记录置为 hushed，返回条数。 */
  recordHush(scopeKey: ScopeKey, at?: number, windowMs?: number): number;
  /** 超时未回复的非 react sent 记录扫为 ignored，返回条数。 */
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
