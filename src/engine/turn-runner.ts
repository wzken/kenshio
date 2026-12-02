import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type {
  ActorJob,
  ActorJobResult,
  ActorScheduler,
  Context,
  Decision,
  EffectDispatcher,
  ExplicitStateGraph,
  GateTraceEntry,
  GovernanceService,
  InboundMessage,
  KernelEffect,
  LlmService,
  LlmUsage,
  MediaVault,
  OutboundMessage,
  PersonaStore,
  PipelineRequest,
  PipelineService,
  PlatformManager,
  PrivacyWall,
  ProactiveFeedback,
  RecallService,
  ReplyContent,
  ScopeKey,
  TurnMeta,
  TurnTraceRecord,
  UnifiedImpulse,
  UnifiedMessageEvent,
  WorkingMemoryAssembler,
} from '../contracts.ts';
import { indexAtomFts } from '../ledger/indexes.ts';
import { mergeActorJobs, type ControlledSteerScheduler, type MergedActorBatch } from './actor.ts';
import { ingestAndEnrich } from './graph.ts';
import { decorateReply } from './nodes/decorate-effects.ts';
import { evaluateGovernanceGate, type GovernanceGateConfig } from './nodes/governance-gate.ts';
import { evaluateSafetyGate } from './nodes/safety-gate.ts';
import { evaluateWakeGate, type WakeGateConfig, type WakeGateState } from './nodes/wake-gate.ts';
import { runReasonLoop } from './reason-loop.ts';
import { createPersonaResolver, type PersonaResolver } from './persona-resolve.ts';
import { expandMessageReferences, type ReferenceLimits } from './reference-context.ts';
import { recordTurnTrace } from './replay.ts';
import { impulseFromEvent, sessionIdOfScope, viewerOf, visibilityOfChat } from './scope.ts';
import { estimateTextTokens } from './token-estimate.ts';
import type { InboundEnricher } from '../runtime/media-ingest.ts';
import { createDeadline, raceWithSignal, timeoutOf } from './timeout.ts';

/**
 * v2 主线执行器：按 `graph.routePath('chat')` 依次跑 8 个节点。
 *
 * 单一写者：`atoms/links` 只由 Node 0（`ingestAndEnrich`）与 `EffectDispatcher` 写；
 * 控制面（斜杠 / waitSession）由 `PipelineService.handleControl` 在更外层消费，不进本图。
 */
export interface TurnRunnerConfig {
  blockedWords?: readonly string[];
  safetyReplyText?: string;
  wake?: WakeGateConfig;
  strangerPrivateDailyLimit?: number;
  maxToolTurns?: number;
  llmTimeoutMs?: number;
  toolResultMaxChars?: number;
  /** 轮询/等待类工具，重复同参调用不触发防复读提醒。 */
  pollingTools?: readonly string[];
  replyPrefix?: string;
  forwardThreshold?: number;
  hookTimeoutMs?: number;
  contextTimeoutMs?: number;
  emptyReplyFallback?: string;
  /**
   * 查询向量短超时（毫秒，默认 1200）：超时/失败一律降级纯 FTS，
   * 绝不因为嵌入服务慢而拖垮本轮回复。
   */
  recallEmbedTimeoutMs?: number;
  /** 引用/合并转发展开护栏（默认深度 2 / 节点 20 / 4000 字 / 3s+5s）。 */
  reference?: Partial<ReferenceLimits>;
  defaultPersonaId?: string;
  defaultPersonaName?: string;
  defaultPersonaBody?: string;
}

export interface TurnRunnerOptions {
  ctx: Context;
  db: Database;
  graph: ExplicitStateGraph;
  actor: ActorScheduler & ControlledSteerScheduler;
  effects: EffectDispatcher;
  platform: PlatformManager;
  pipeline: PipelineService;
  workingMemory: WorkingMemoryAssembler;
  recall: RecallService;
  personas: PersonaStore;
  privacy: PrivacyWall;
  governance?: GovernanceService;
  feedback?: ProactiveFeedback;
  llm?: LlmService;
  enricher?: InboundEnricher;
  media?: MediaVault;
  config?: TurnRunnerConfig;
  now?: () => number;
  log?: { info(message: string): void; warn(message: string, error?: unknown): void };
}

export interface TurnRunner {
  submit(event: UnifiedMessageEvent, inbound?: InboundMessage): Promise<ActorJobResult>;
  shutdown(): Promise<void>;
  /** 最近一次编译出的稳定前缀（测试/自检用）。 */
  lastStablePrefix(scopeKey: ScopeKey): string | undefined;
}

interface PendingTurn {
  event: UnifiedMessageEvent;
  inbound?: InboundMessage;
}

interface TurnBatchEntry {
  impulse: UnifiedImpulse;
  event: UnifiedMessageEvent;
  inbound?: InboundMessage;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const STEERABLE_SEGMENT_TYPES = new Set(['text', 'at', 'face']);

function canSteer(event: UnifiedMessageEvent, inbound?: InboundMessage): boolean {
  const text = event.text.trim();
  if (!text || text.startsWith('/')) return false;
  if (
    event.images?.length ||
    event.audios?.length ||
    event.files?.length ||
    inbound?.media.length ||
    event.replyToId ||
    event.forwardIds?.length ||
    event.quoted ||
    event.segments?.some((segment) => !STEERABLE_SEGMENT_TYPES.has(segment.type))
  ) {
    return false;
  }
  return true;
}

function callerIdOf(impulse: UnifiedImpulse): string {
  if (impulse.senderId === 'ext-cron') return 'ext-cron';
  if (impulse.kind === 'proactive') return 'proactive';
  return 'chat';
}

/** 只覆盖 chat 调用归因；其余能力原样委托，避免把路由器实例拆散。 */
function llmWithCaller(llm: LlmService, callerId: string): LlmService {
  return {
    chat: (req) => llm.chat({ ...req, callerId: req.callerId ?? callerId }),
    resolveModelInfo: (task, model) => llm.resolveModelInfo(task, model),
    judge: (req) => llm.judge(req),
    embed: (req) => llm.embed(req),
    embedProfile: (modality) => llm.embedProfile(modality),
    transcribe: (req) => llm.transcribe(req),
  };
}

/** 动态槽位总字符上限：默认 3000，随目标上下文窗口缩放并限制在 1000–6000。 */
function slotCharLimit(contextWindow?: number): number {
  if (!contextWindow || contextWindow <= 0) return 3000;
  return Math.max(1000, Math.min(6000, Math.round((3000 * contextWindow) / 128_000)));
}

export function createTurnRunner(options: TurnRunnerOptions): TurnRunner {
  const { ctx, db, actor, effects, platform, pipeline, workingMemory, recall, personas, privacy } = options;
  const now = options.now ?? (() => Date.now());
  const config = options.config ?? {};
  const log = options.log ?? {
    info: (message: string) => console.log(`[turn] ${message}`),
    warn: (message: string, error?: unknown) => console.warn(`[turn] ${message}`, error ?? ''),
  };
  const personaResolver: PersonaResolver = createPersonaResolver({
    personas,
    ...(config.defaultPersonaId ? { defaultPersonaId: config.defaultPersonaId } : {}),
    ...(config.defaultPersonaName ? { defaultPersonaName: config.defaultPersonaName } : {}),
    ...(config.defaultPersonaBody ? { defaultPersonaBody: config.defaultPersonaBody } : {}),
    log: { info: (message: string) => console.log(`[turn] ${message}`) },
  });
  const pending = new Map<string, PendingTurn>();
  const wakeStates = new Map<ScopeKey, WakeGateState>();
  // 未显式配置唤醒词时，默认用 Bot 人格名（如「栞汐」）承接"叫名字就回"的产品语义。
  const wakeConfig: WakeGateConfig = {
    ...(config.wake ?? {}),
    ...(config.wake?.wakeWords?.length
      ? {}
      : { wakeWords: [config.defaultPersonaName ?? '栞汐'] }),
  };
  const stablePrefixes = new Map<ScopeKey, string>();
  /**
   * 无治理服务时的本地门控计数（测试台/精简装配）：
   * 有 `governance.counters()` 时一律以治理服务为唯一信源，避免双倍计数。
   */
  const localRateWindows = new Map<string, number[]>();
  const localPrivateDaily = new Map<string, { day: string; count: number }>();
  let closed = false;

  function isAdmin(event: UnifiedMessageEvent): boolean {
    const auth = ctx.get('auth');
    return auth?.isAdmin(event) === true;
  }

  function wakeStateOf(scopeKey: ScopeKey): WakeGateState {
    let state = wakeStates.get(scopeKey);
    if (!state) {
      state = {};
      wakeStates.set(scopeKey, state);
    }
    return state;
  }

  function sessionIdFor(scopeKey: ScopeKey, event: UnifiedMessageEvent): string {
    return event.sessionId || sessionIdOfScope(scopeKey);
  }

  async function dispatchParallel(name: 'bot/message-observe' | 'bot/prepare-context', arg: unknown, signal: AbortSignal): Promise<void> {
    const callbacks = ctx.events.dispatch('parallel', [name, arg]);
    if (callbacks.length === 0) return;
    const timeoutMs = Math.max(0, config.contextTimeoutMs ?? 8000);
    await Promise.all(
      callbacks.map(async (callback) => {
        const deadline = createDeadline(signal, timeoutMs, 'CONTEXT_HOOK');
        try {
          signal.throwIfAborted();
          await raceWithSignal(Promise.resolve().then(() => callback(arg)), deadline.signal);
        } catch (err) {
          if (signal.aborted) throw err;
          log.warn(`${name} 监听器失败（已跳过）`, err);
        } finally {
          deadline.dispose();
        }
      }),
    );
  }

  async function dispatchAfterLlm(
    req: PipelineRequest,
    reply: OutboundMessage,
    meta: TurnMeta,
    signal: AbortSignal,
  ): Promise<OutboundMessage | null> {
    let current: OutboundMessage | null = reply;
    const callbacks = ctx.events.dispatch('serial', ['bot/after-llm', req, current, meta]);
    for (const callback of callbacks) {
      signal.throwIfAborted();
      if (current === null) return null;
      try {
        const next = await raceWithSignal(Promise.resolve().then(() => callback(req, current, meta)), signal);
        if (next === null) return null;
        if (next !== undefined) current = next as OutboundMessage;
      } catch (err) {
        if (signal.aborted) throw err;
        log.warn('bot/after-llm 监听器失败（已跳过）', err);
      }
    }
    return current;
  }

  function markObserved(atomId: string): void {
    try {
      const row = db.prepare('SELECT meta FROM atoms WHERE id = ?').get(atomId) as { meta: string | null } | undefined;
      if (!row) return;
      let meta: Record<string, unknown> = {};
      try { meta = row.meta ? JSON.parse(row.meta) as Record<string, unknown> : {}; } catch { meta = {}; }
      meta.observed = true;
      db.prepare('UPDATE atoms SET meta = ? WHERE id = ?').run(JSON.stringify(meta), atomId);
    } catch (err) {
      log.warn('标记旁听失败（忽略）', err);
    }
  }

  function atomSeqOf(atomId: string): number | undefined {
    const row = db.prepare('SELECT seq FROM atoms WHERE id = ?').get(atomId) as { seq: number } | undefined;
    return row?.seq;
  }

  function governanceConfigFor(event: UnifiedMessageEvent, scopeKey: ScopeKey): GovernanceGateConfig {
    const rule = options.governance?.getRule(sessionIdFor(scopeKey, event), event.chatType);
    const denied = rule && (!rule.enabled || rule.mode === 'deny') ? [scopeKey] : [];
    const strangerLimit = options.governance?.strangerPrivateDailyLimit ?? config.strangerPrivateDailyLimit;
    return {
      ...(denied.length > 0 ? { deniedSessions: denied } : {}),
      ...(rule?.wakeMode ? { wakeMode: rule.wakeMode } : {}),
      ...(rule?.rateLimitPerMin !== undefined ? { rateLimitPerMin: rule.rateLimitPerMin } : {}),
      ...(strangerLimit !== undefined && strangerLimit > 0 ? { strangerPrivateDailyLimit: strangerLimit } : {}),
    };
  }

  function utcDayOf(at: number): string {
    return new Date(at).toISOString().slice(0, 10);
  }

  /** 治理门控的真实运行时计数：优先读治理服务的只读快照，否则用本地计数。 */
  function governanceStateFor(
    event: UnifiedMessageEvent,
    scopeKey: ScopeKey,
    at: number,
  ): { sentThisMinute: number; privateMessagesToday: number } {
    const sessionId = sessionIdFor(scopeKey, event);
    const senderId = event.senderId;
    const counters = (() => {
      try {
        return options.governance?.counters?.({ sessionId, ...(senderId ? { senderId } : {}), now: at });
      } catch (err) {
        log.warn('读取治理计数失败（按 0 处理并继续）', err);
        return undefined;
      }
    })();
    if (counters) {
      return {
        sentThisMinute: Math.max(0, Math.floor(counters.sentThisMinute)),
        privateMessagesToday: Math.max(0, Math.floor(counters.privateMessagesToday)),
      };
    }
    const stamps = (localRateWindows.get(sessionId) ?? []).filter((stamp) => at - stamp < 60_000);
    localRateWindows.set(sessionId, stamps);
    const daily = senderId ? localPrivateDaily.get(senderId) : undefined;
    const privateMessagesToday =
      daily && daily.day === utcDayOf(at) ? daily.count : 0;
    return { sentThisMinute: stamps.length, privateMessagesToday };
  }

  /** 只在本轮真正越过治理节点后计数（不重复计被拦截的消息）。 */
  function noteGovernanceTrigger(
    event: UnifiedMessageEvent,
    scopeKey: ScopeKey,
    at: number,
  ): void {
    if (options.governance?.counters) return;
    const sessionId = sessionIdFor(scopeKey, event);
    const stamps = (localRateWindows.get(sessionId) ?? []).filter((stamp) => at - stamp < 60_000);
    stamps.push(at);
    localRateWindows.set(sessionId, stamps);
    const senderId = event.senderId;
    if (!senderId || event.chatType !== 'private') return;
    const day = utcDayOf(at);
    const current = localPrivateDaily.get(senderId);
    localPrivateDaily.set(senderId, {
      day,
      count: current && current.day === day ? current.count + 1 : 1,
    });
  }

  /**
   * SafetyGate 词表：与斜杠控制面共用 pipeline 插件当前配置（单一信源），
   * 每轮动态读取；读取失败时回退到构造期配置并告警。
   */
  function safetyPolicy(): { blockedWords: readonly string[]; replyText?: string } {
    try {
      const live = pipeline.getSafetyPolicy?.();
      if (live && Array.isArray(live.blockedWords)) {
        return { blockedWords: live.blockedWords, ...(live.replyText ? { replyText: live.replyText } : {}) };
      }
    } catch (err) {
      log.warn('读取 SafetyGate 实时词表失败（回退构造期配置）', err);
    }
    return {
      blockedWords: config.blockedWords ?? [],
      ...(config.safetyReplyText ? { replyText: config.safetyReplyText } : {}),
    };
  }

  /**
   * 主链查询向量：有嵌入服务时真实生成（带短超时），失败/超时降级纯 FTS。
   * 返回 undefined 表示本轮不走向量两路，绝不影响回复。
   */
  async function queryEmbeddingForRecall(
    text: string,
    signal: AbortSignal,
  ): Promise<Float32Array | undefined> {
    const llm = options.llm;
    const trimmed = text.trim();
    if (!llm || !trimmed || typeof llm.embed !== 'function') return undefined;
    let profile;
    try {
      profile = llm.embedProfile?.('text');
    } catch (err) {
      log.warn('读取嵌入档位失败（本轮降级纯 FTS）', err);
      return undefined;
    }
    // 未配置嵌入模型是正常部署形态：不告警、也不产生 embedding 开销。
    if (!profile) return undefined;
    const timeoutMs = Math.max(0, Math.floor(config.recallEmbedTimeoutMs ?? 1200));
    // 超时必须是**真 deadline**：仅把 signal 传给上游只对配合的实现有效，
    // 非协作的 embed 仍会永久挂起并拖死整轮回复。这里对 Promise 直接限时，
    // 同时把 signal 透传下去以便上游取消底层请求。
    const deadline = createDeadline(signal, timeoutMs, 'RECALL_EMBED');
    try {
      signal.throwIfAborted();
      const pending = llm.embed({ texts: [trimmed], kind: 'query', signal: deadline.signal });
      const out = await raceWithSignal(pending, deadline.signal);
      const vector = out?.vectors?.[0];
      if (!vector || vector.length === 0) {
        log.warn('查询向量为空（本轮降级纯 FTS）', { scopeKey: undefined, size: 0 });
        return undefined;
      }
      const expected = Math.max(1, Math.floor(profile.hotDim ?? profile.dim));
      if (vector.length < expected) {
        log.warn('查询向量维度低于索引维度（本轮降级纯 FTS）', {
          actualDim: vector.length,
          expectedDim: expected,
          modelId: profile.modelUid ?? profile.id,
        });
        return undefined;
      }
      return vector.length === expected ? vector : vector.slice(0, expected);
    } catch (err) {
      if (signal.aborted) throw err;
      log.warn('查询向量生成失败（本轮降级纯 FTS）', {
        timeoutMs,
        timedOut: Boolean(timeoutOf(deadline.signal, 'RECALL_EMBED')),
        message: errorMessage(err),
      });
      return undefined;
    } finally {
      deadline.dispose();
    }
  }

  function knownUser(uid: string): boolean {
    try {
      return Boolean(db.prepare('SELECT 1 AS hit FROM member_aliases WHERE uid = ? LIMIT 1').get(uid));
    } catch {
      return false;
    }
  }

  async function deliverText(scopeKey: ScopeKey, text: string): Promise<void> {
    if (!text.trim()) return;
    const receipt = await platform.deliver({ scopeKey, content: { text } });
    if (!receipt.ok) log.warn(`系统提示投递失败: ${receipt.error ?? 'unknown'}`);
    else wakeStateOf(scopeKey).lastBotMessageAt = now();
  }

  function recordFinish(
    base: Omit<TurnTraceRecord, 'outcome' | 'finishedAt' | 'error'>,
    outcome: TurnTraceRecord['outcome'],
    error?: string,
  ): void {
    const finishedAt = now();
    try {
      const result = db.prepare(
        `UPDATE turn_traces SET
           impulse_id = ?, scope_key = ?, route = ?, node_path = ?, segment_tokens = ?,
           prompt_tokens = ?, completion_tokens = ?, cached_tokens = ?, recall_debug = ?,
           gate_decisions = ?, effects = ?, impulse_json = ?, persona_id = ?, parameters_json = ?,
           outcome = ?, error = ?, started_at = ?, finished_at = ?
         WHERE id = ?`,
      ).run(
        base.impulseId,
        base.scopeKey,
        base.route,
        JSON.stringify(base.nodePath),
        JSON.stringify(base.segmentTokens),
        base.promptTokens,
        base.completionTokens,
        base.cachedTokens,
        base.recallDebug ? JSON.stringify(base.recallDebug) : null,
        JSON.stringify(base.gateDecisions),
        JSON.stringify(base.effects),
        JSON.stringify(base.impulse),
        base.personaId ?? null,
        JSON.stringify(base.parameters ?? {}),
        outcome,
        error ?? null,
        base.startedAt,
        finishedAt,
        base.id,
      );
      if (result.changes === 0) {
        recordTurnTrace(db, { ...base, outcome, finishedAt, ...(error ? { error } : {}) });
      }
    } catch (err) {
      log.warn('写 turn_traces 失败（忽略）', err);
    }
  }

  async function runTurn(
    batch: MergedActorBatch,
    entries: readonly TurnBatchEntry[],
    signal: AbortSignal,
  ): Promise<void> {
    const leadEntry = entries.find((entry) => entry.impulse.id === batch.lead.id) ?? entries[0]!;
    const event = leadEntry.event;
    event.text = batch.text;
    if (batch.images.length > 0) event.images = [...batch.images];
    event.isAtBot = batch.isAtBot;
    event.isReplyToBot = batch.isReplyToBot;
    const impulse: UnifiedImpulse = {
      ...batch.lead.impulse,
      text: batch.text,
      ...(batch.images.length > 0 ? { images: [...batch.images] } : {}),
      isAtBot: batch.isAtBot,
      isReplyToBot: batch.isReplyToBot,
    };
    if (batch.observeOnly) impulse.observeOnly = true;
    else delete impulse.observeOnly;
    if (batch.mentionsAll) impulse.mentionsAll = true;
    else delete impulse.mentionsAll;
    if (entries.every((entry) => entry.impulse.skipMemory === true)) impulse.skipMemory = true;
    else delete impulse.skipMemory;
    const startedAt = now();
    const traceId = `trace-${randomUUID()}`;
    const scopeKey = impulse.scopeKey;
    try {
      db.prepare(
        `INSERT INTO turn_traces (
           id, impulse_id, scope_key, route, node_path, segment_tokens,
           prompt_tokens, completion_tokens, cached_tokens, recall_debug,
           gate_decisions, effects, impulse_json, persona_id, parameters_json,
           outcome, error, started_at, finished_at
         ) VALUES (?, ?, ?, 'chat', '[]', '[]', 0, 0, 0, NULL, '[]', '[]', ?, NULL, '{}', 'running', NULL, ?, 0)`,
      ).run(traceId, impulse.id, scopeKey, JSON.stringify(impulse), startedAt);
    } catch (err) {
      log.warn('写 turn_traces running 骨架失败（将在收尾时回退为整行写入）', err);
    }
    const viewer = viewerOf(event, impulse.receivedAt);
    const nodePath: TurnTraceRecord['nodePath'] & string[] = [] as TurnTraceRecord['nodePath'] & string[];
    const gates: GateTraceEntry[] = [];
    const nodeTimings: Record<string, number> = {};
    let cachePrefixHash: string | undefined;
    let nodeStartedAt = startedAt;
    /** 进入节点：同时把上一个节点的耗时记入 parameters.timings（Flow Lens 遥测用）。 */
    const enterNode = (node: string): void => {
      const at = now();
      const previous = nodePath[nodePath.length - 1];
      if (previous) nodeTimings[previous] = Math.max(0, at - nodeStartedAt);
      nodePath.push(node);
      nodeStartedAt = at;
    };
    const trace = (): Omit<TurnTraceRecord, 'outcome' | 'finishedAt' | 'error'> => ({
      id: traceId,
      impulseId: impulse.id,
      scopeKey,
      route: nodePath.includes('observe_branch') ? 'observe' : 'chat',
      nodePath: [...nodePath] as TurnTraceRecord['nodePath'],
      segmentTokens: segmentTokens,
      promptTokens: usage?.promptTokens ?? 0,
      completionTokens: usage?.completionTokens ?? 0,
      cachedTokens: usage?.cachedTokens ?? 0,
      ...(recallDebug ? { recallDebug } : {}),
      gateDecisions: [...gates],
      effects: outcomes.map((item) => ({ type: item.effect.type, ok: item.ok })),
      impulse,
      personaId,
      parameters: {
        chatType: impulse.chatType,
        network: impulse.network,
        callerId: usage?.callerId ?? callerIdOf(impulse),
        mergedImpulseIds: batch.impulses.map((item) => item.id),
        ...(cachePrefixHash ? { cachePrefixHash } : {}),
        ...(usage?.ttftMs !== undefined ? { ttftMs: usage.ttftMs } : {}),
        timings: {
          ...nodeTimings,
          ...(nodePath.length > 0
            ? { [nodePath[nodePath.length - 1]!]: Math.max(0, now() - nodeStartedAt) }
            : {}),
        },
      },
      startedAt,
    });
    /** 是否已对外宣告本轮开始（只有进入推理主链后才宣告，旁听/拦截不算）。 */
    let turnStarted = false;
    /**
     * 回合收尾：写 trace + 广播 `turn/completed`。
     *
     * `turn/completed` 取代 v1 回复提交事件：治理只在 `committed` 时计数，
     * blocked/failed 只用于清理 `/stop` 的在途登记，绝不误计回复。
     */
    const finish = (
      base: Omit<TurnTraceRecord, 'outcome' | 'finishedAt' | 'error'>,
      result: TurnTraceRecord['outcome'],
      error?: string,
      committedContent?: ReplyContent,
    ): void => {
      recordFinish(base, result, error);
      if (!turnStarted) return;
      turnStarted = false;
      try {
        ctx.emit('turn/completed', {
          event,
          scopeKey,
          outcome: result === 'committed' ? 'committed' : result === 'failed' ? 'failed' : 'blocked',
          ...(committedContent !== undefined ? { content: committedContent } : {}),
          committedAt: now(),
        });
      } catch (err) {
        log.warn('turn/completed 监听器失败（忽略）', err);
      }
    };
    let segmentTokens: TurnTraceRecord['segmentTokens'] = [];
    let usage: LlmUsage | undefined;
    let recallDebug: TurnTraceRecord['recallDebug'] | undefined;
    let outcomes: Awaited<ReturnType<EffectDispatcher['dispatch']>> = [];
    let personaId: string | undefined;
    let compileMs = 0;
    let reasonMs = 0;
    let lastUsage: TurnMeta['usage'];
    const abortTurn = (): boolean => {
      if (!signal.aborted) return false;
      finish(trace(), 'aborted', 'aborted');
      return true;
    };

    try {
      if (abortTurn()) return;
      // ---- Node 1: ingest_enrich ----
      enterNode('ingest_enrich');
      for (const entry of entries) {
        const item = entry.impulse;
        ingestAndEnrich(db, item);
        // 群成员授权必须在"所有合法群消息"上刷新（含旁听），否则不 @Bot 的群友
        // 事后私聊永远召回不到群记忆。
        if (item.chatType === 'group' && item.senderId) {
          try {
            privacy.grantMembership({
              uid: item.senderId,
              scopeKey: item.scopeKey,
              alias: entry.event.senderName || item.senderId,
              lastSeen: item.receivedAt,
            });
          } catch (err) {
            log.warn('刷新成员别名失败（忽略）', err);
          }
        }
        // 真人消息进入反馈窗：30 分钟内被回复的主动消息记为 replied（驱动接话率乘子）。
        if (item.kind === 'message' && item.skipMemory !== true) {
          try {
            options.feedback?.recordHumanReply(item.scopeKey, item.receivedAt);
          } catch (err) {
            log.warn('记录真人回复失败（忽略）', err);
          }
        }
        await dispatchParallel('bot/message-observe', entry.event, signal);
        if (options.enricher && entry.inbound) {
          try {
            const enriched = await options.enricher.ingest({
              inbound: entry.inbound,
              impulse: item,
              visibility: visibilityOfChat(item.chatType),
            });
            if (enriched.enrichedText) {
              item.enrichedText = enriched.enrichedText;
              const seq = atomSeqOf(item.id);
              if (seq !== undefined) {
                db.prepare('UPDATE atoms SET enriched_text = ? WHERE id = ?').run(enriched.enrichedText, item.id);
                indexAtomFts(db, { seq, content: item.text, enrichedText: enriched.enrichedText });
              }
            }
          } catch (err) {
            log.warn('媒体富化失败（已降级）', err);
          }
        }
      }
      const enrichedText = entries
        .map((entry) => entry.impulse.enrichedText?.trim())
        .filter((part): part is string => Boolean(part))
        .join('\n');
      if (enrichedText) impulse.enrichedText = enrichedText;

      // ---- Node 2: wake_or_pulse_gate ----
      if (abortTurn()) return;
      enterNode('wake_or_pulse_gate');
      const wake = evaluateWakeGate({ impulse, config: wakeConfig, state: wakeStateOf(scopeKey) });
      gates.push({ node: 'wake_or_pulse_gate', allowed: wake.route === 'chat', reason: wake.reason });
      const state = wakeStateOf(scopeKey);
      if (wake.route === 'chat') {
        state.lastWakeAt = impulse.receivedAt;
        state.lastSenderId = impulse.senderId;
        state.lastSenderAt = impulse.receivedAt;
      }
      if (wake.route === 'ignore' || wake.route === 'wait') {
        enterNode('halt');
        finish(trace(), 'blocked', wake.reason);
        return;
      }
      if (wake.route === 'observe') {
        enterNode('observe_branch');
        markObserved(impulse.id);
        finish(trace(), 'observed', wake.reason);
        return;
      }

      // ---- Node 3: governance_gate ----
      enterNode('governance_gate');
      // 门控读取真实运行时计数（治理服务快照 / 本地计数），只读不写：
      // 计数由治理守卫在放行时递增，门控与守卫不会对同一条消息重复计数。
      const governance = evaluateGovernanceGate({
        impulse,
        config: governanceConfigFor(event, scopeKey),
        state: governanceStateFor(event, scopeKey, impulse.receivedAt),
        isKnownUser: impulse.senderId ? knownUser(impulse.senderId) : undefined,
      });
      gates.push({ node: 'governance_gate', allowed: governance.route === 'allow', reason: governance.reason, ...(governance.detail ? { detail: governance.detail } : {}) });
      if (governance.route !== 'allow') {
        enterNode('halt');
        finish(trace(), 'blocked', governance.reason);
        return;
      }
      // Step 2.5: 已注册的插件守卫（治理插件等）。v1 dispatch 删除后，这里是
      // 守卫的唯一执行点：限流、陌生私聊日限、会话白黑名单与会话活跃清单都在此生效。
      const blockedByGuard = await pipeline.runGuards(event);
      if (abortTurn()) return;
      if (blockedByGuard) {
        gates.push({ node: 'governance_gate', allowed: false, reason: `guard:${blockedByGuard}` });
        enterNode('halt');
        finish(trace(), 'blocked', `guard:${blockedByGuard}`);
        return;
      }
      noteGovernanceTrigger(event, scopeKey, impulse.receivedAt);

      // ---- Node 4: safety_gate ----
      enterNode('safety_gate');
      const safetyConfig = safetyPolicy();
      const safety = evaluateSafetyGate({
        impulse,
        config: safetyConfig,
      });
      gates.push({ node: 'safety_gate', allowed: safety.allowed, reason: safety.reason });
      if (!safety.allowed) {
        if (safety.reply && !safety.silent) await deliverText(scopeKey, safety.reply);
        enterNode('halt');
        finish(trace(), 'blocked', safety.reason);
        return;
      }
      // 进入推理主链：宣告本轮开始，`/stop` 据此做「本人或管理员」归属校验。
      turnStarted = true;
      try {
        ctx.emit('turn/started', { event, scopeKey });
      } catch (err) {
        log.warn('turn/started 监听器失败（忽略）', err);
      }

      // ---- Node 5: compile_working_memory ----
      if (abortTurn()) return;
      enterNode('compile_working_memory');
      const compileStartedAt = now();
      // 只有通过 Wake/Governance/Safety 的 chat 分支才会到这里；旁听/拦截已在上面 return。
      // 引用/转发展开只注入动态 Segment 3/4，绝不进入 stablePrefix。
      const reference = event.replyToId || event.forwardIds?.length
        ? await expandMessageReferences({
            platform,
            adapterId: event.platform,
            ...(event.replyToId ? { replyToId: event.replyToId } : {}),
            ...(event.forwardIds?.length ? { forwardIds: event.forwardIds } : {}),
            raw: event.raw,
            signal,
            ...(config.reference ? { limits: config.reference } : {}),
            log: { warn: (message, error) => log.warn(message, error) },
          })
        : undefined;
      const referenceText = reference?.trim() ?? '';
      const referenceImages = [...(reference?.images ?? [])];
      if (referenceText) {
        impulse.enrichedText = [impulse.enrichedText, referenceText]
          .filter((part): part is string => Boolean(part?.trim()))
          .join('\n\n');
      }
      if (abortTurn()) return;
      const decision: Decision = { decidedBy: {} };
      const req: PipelineRequest = { event, decision, contextSlots: {}, tools: [], history: [] };
      // 显式回合规则（模型/人格/工具白名单）：首个写入字段锁定，无优先级竞争。
      const halted = await pipeline.runTurnRules(req);
      if (abortTurn()) return;
      gates.push({ node: 'compile_working_memory', allowed: !halted, ...(halted ? { reason: `rule_halt:${halted}` } : {}) });
      if (halted) {
        enterNode('halt');
        finish(trace(), 'blocked', `rule_halt:${halted}`);
        return;
      }
      const selected = pipeline.selectTools(event, req.decision, isAdmin(event));
      req.tools = selected.tools;
      // 上下文钩子需要看到本轮真实工具清单，才能只在搜索工具实际入选时注入分工提示。
      await dispatchParallel('bot/prepare-context', req, signal);
      if (abortTurn()) return;
      // decider（ext-session-rules 等）显式指定的人格优先；否则走会话绑定/默认人格。
      personaId = personaResolver.resolve({
        scopeKey,
        sessionId: sessionIdFor(scopeKey, event),
        ...(req.decision.personaId ? { preferredId: req.decision.personaId } : {}),
      });
      const queryEmbedding = await queryEmbeddingForRecall(impulse.text, signal);
      if (abortTurn()) return;
      const recalled = recall.recall({
        scopeKey,
        viewer,
        text: impulse.text,
        limit: 8,
        ...(queryEmbedding ? { embedding: queryEmbedding } : {}),
      });
      recallDebug = recalled.debug;
      let modelContextWindow: number | undefined;
      let nativeTools = true;
      if (options.llm) {
        try {
          const info = options.llm.resolveModelInfo('chat', req.decision.model?.uid);
          modelContextWindow = info.contextWindow;
          nativeTools = info.capabilities.tools;
        } catch {
          // 模型尚未配置时仍允许完成编译；容量回落到默认值。
        }
      }
      const slotLimit = slotCharLimit(modelContextWindow);
      let slotText = Object.entries(req.contextSlots)
        .map(([key, value]) => {
          const text = String(value);
          const bounded = text.length > slotLimit ? `${text.slice(0, slotLimit)}…` : text;
          return `### ${key}\n${bounded}`;
        })
        .join('\n\n');
      if (slotText.length > slotLimit) slotText = `${slotText.slice(0, slotLimit)}…`;
      const autoMemory = [recalled.text, slotText].filter((part) => part.trim()).join('\n\n');
      // 表情包摘要：只给计数与 Top 标签，让模型知道"现在有没有图可发"，不下发明细。
      let memeDigest: ReturnType<NonNullable<TurnRunnerOptions['media']>['memeDigest']> | undefined;
      if (options.media) {
        try {
          const digest = options.media.memeDigest({ scopeKey, viewer });
          if (digest.total > 0) memeDigest = digest;
        } catch {
          // 摘要失败不影响主链：少一行提示而已。
        }
      }
      const frame = workingMemory.assemble({
        personaId,
        tools: req.tools.filter((tool) => tool.resident === true),
        scopeKey,
        viewer,
        current: {
          text: impulse.text,
          receivedAt: impulse.receivedAt,
          ...(impulse.messageId ? { messageId: impulse.messageId } : {}),
          atomId: impulse.id,
          ...(impulse.enrichedText ? { enrichedText: impulse.enrichedText } : {}),
          ...(impulse.quoted ? { quoted: impulse.quoted } : {}),
        },
        autoMemory,
        nativeTools,
        ...(memeDigest ? { memeDigest } : {}),
      });
      compileMs = now() - compileStartedAt;
      stablePrefixes.set(scopeKey, frame.stablePrefix);
      const cacheToolSchemas = req.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }));
      cachePrefixHash = createHash('sha256')
        .update(frame.segment1.text)
        .update(JSON.stringify(cacheToolSchemas))
        .digest('hex')
        .slice(0, 16);
      segmentTokens = frame.segments.map((segment) => ({
        index: segment.index,
        name: segment.name,
        chars: segment.chars,
        tokens: estimateTextTokens(segment.text),
      }));

      // ---- Node 6: reason_loop ----
      if (abortTurn()) return;
      enterNode('slash_bypass_or_reason_loop');
      if (!options.llm) {
        await deliverText(scopeKey, '我还没接上聊天模型，请先在控制台配置「主力对话」模型。');
        finish(trace(), 'failed', 'llm_unavailable');
        return;
      }
      const userText = [frame.segments[2]?.text ?? '', frame.segments[3]?.text ?? '']
        .filter((part) => part.trim().length > 0)
        .join('\n\n');
      const reasonStartedAt = now();
      const reason = await runReasonLoop({
        llm: llmWithCaller(options.llm, callerIdOf(impulse)),
        pipeline,
        event,
        systemPrompt: frame.segment1.text,
        systemBlocks: [{ text: frame.segment1.text, cache: true }],
        historyText: frame.segments[1]?.text ?? '',
        userText,
        tools: req.tools,
        signal,
        ...(req.decision.model ? { model: req.decision.model } : {}),
        maxToolTurns: config.maxToolTurns ?? 6,
        llmTimeoutMs: config.llmTimeoutMs ?? 150_000,
        toolResultMaxChars: config.toolResultMaxChars ?? 8000,
        contextWindow: modelContextWindow ?? 128_000,
        ...(ctx.storage?.dataDir ? { dataDir: ctx.storage.dataDir } : {}),
        ...(config.pollingTools ? { pollingTools: config.pollingTools } : {}),
        ...(referenceImages.length ? { referenceImages } : {}),
        drainSteer: () => actor.drainSteer(scopeKey, batch.lead.actorUid),
      });
      reasonMs = now() - reasonStartedAt;
      lastUsage = reason.usage;
      usage = reason.usage ? { ...reason.usage } : undefined;
      if (signal.aborted || reason.aborted) {
        finish(trace(), 'aborted', 'aborted');
        return;
      }
      if (reason.error) {
        const custom = req.decision.customErrorMessage?.trim();
        await deliverText(scopeKey, custom || '刚才模型那边没接上，要不再说一遍，或者过会儿再叫我？');
        finish(trace(), 'failed', reason.error);
        return;
      }
      const text = reason.text || config.emptyReplyFallback || '';
      const outboundImages = reason.outboundImages ?? [];
      const outboundFiles = reason.outboundFiles ?? [];
      const outboundDeliverables = reason.deliverables ?? [];
      // 空文本 + 图片/文件/产物是合法回复；只有"既没字也没附件"才真的没话说。
      if (
        !text.trim() &&
        outboundImages.length === 0 &&
        outboundFiles.length === 0 &&
        outboundDeliverables.length === 0
      ) {
        finish(trace(), 'committed');
        return;
      }

      // ---- Node 7: decorate_effects ----
      if (abortTurn()) return;
      enterNode('decorate_effects');
      const decorated = decorateReply(
        text,
        {
          ...(config.replyPrefix ? { replyPrefix: config.replyPrefix } : {}),
          ...(config.forwardThreshold !== undefined ? { forwardThreshold: config.forwardThreshold } : {}),
        },
        { chatType: impulse.chatType },
      );
      const content: OutboundMessage = decorated.forward
        ? { text, forward: true, ...(decorated.forwardNodes ? { forwardNodes: decorated.forwardNodes } : {}) }
        : decorated.segments.length > 1
          ? {
              text,
              segments: decorated.segments,
              segmentDelaysMs: decorated.delaysMs,
            }
          : { text };
      if (outboundImages.length > 0) {
        content.images = outboundImages;
      }
      if (outboundFiles.length > 0) {
        content.files = outboundFiles;
      }
      if (outboundDeliverables.length > 0) {
        content.deliverables = outboundDeliverables;
      }
      const finalContent = await dispatchAfterLlm(req, content, {
        ...(lastUsage ? { usage: lastUsage } : {}),
        timings: { compileMs, reasonMs, totalMs: now() - startedAt },
      }, signal);
      if (finalContent === null) {
        if (abortTurn()) return;
        finish(trace(), 'blocked', 'after_llm_cancelled');
        return;
      }

      // ---- Node 8: atomic_commit ----
      if (abortTurn()) return;
      enterNode('atomic_commit');
      const effectsBatch: KernelEffect[] = [
        { type: 'reply.send', scopeKey, content: finalContent, impulseId: impulse.id },
      ];
      if (impulse.skipMemory === true) {
        // skipMemory = 不落账本：连回复原子也不写，直接投递（WebChat 测试台默认如此）。
        const receipt = await platform.deliver({ scopeKey, content: finalContent });
        outcomes = [{
          effect: effectsBatch[0]!,
          ok: receipt.ok,
          atomIds: [],
          receipt,
          ...(receipt.error ? { error: receipt.error } : {}),
        }] as unknown as typeof outcomes;
      } else {
        outcomes = await effects.dispatch(effectsBatch, { impulse });
      }
      const ok = outcomes.every((item) => item.ok);
      if (!ok) {
        const failed = outcomes.find((item) => !item.ok);
        finish(trace(), 'failed', failed?.error ?? 'effect_failed');
        return;
      }
      wakeStateOf(scopeKey).lastBotMessageAt = now();
      finish(trace(), 'committed', undefined, finalContent as unknown as ReplyContent);
    } catch (err) {
      if (abortTurn()) return;
      log.warn(`turn 执行失败: ${errorMessage(err)}`);
      finish(trace(), 'failed', errorMessage(err));
    }
  }

  function makeJob(event: UnifiedMessageEvent): ActorJob {
    const impulse = impulseFromEvent(event);
    if (event.mentionsAll === true) impulse.mentionsAll = true;
    return {
      id: impulse.id,
      scopeKey: impulse.scopeKey,
      actorUid: event.senderId || 'unknown',
      impulse,
    };
  }

  async function enqueueJob(
    job: ActorJob,
    event: UnifiedMessageEvent,
    inbound?: InboundMessage,
  ): Promise<ActorJobResult> {
    if (closed) throw new Error('turn runner closed');
    pending.set(job.id, { event, ...(inbound ? { inbound } : {}) });
    try {
      return await actor.submit(job, async (bucket) => {
        if (bucket.signal.aborted) return;
        const entries: TurnBatchEntry[] = [];
        const mergedJobs: ActorJob[] = [];
        for (const item of bucket.jobs) {
          const entry = pending.get(item.id);
          if (!entry) continue;
          pending.delete(item.id);
          mergedJobs.push(item);
          entries.push({
            impulse: item.impulse,
            event: entry.event,
            ...(entry.inbound ? { inbound: entry.inbound } : {}),
          });
        }
        const merged = mergeActorJobs(mergedJobs);
        if (!merged || entries.length === 0) return;
        await runTurn(merged, entries, bucket.signal);
      });
    } finally {
      pending.delete(job.id);
    }
  }

  return {
    async submit(event, inbound): Promise<ActorJobResult> {
      const job = makeJob(event);
      const activeKey = actor.running(job.scopeKey);
      const prefix = `${job.scopeKey}:`;
      const targetActorUid = activeKey?.startsWith(prefix)
        ? activeKey.slice(prefix.length)
        : undefined;
      if (targetActorUid && canSteer(event, inbound)) {
        const receipt = actor.steer({
          id: job.id,
          scopeKey: job.scopeKey,
          targetActorUid,
          senderId: job.actorUid,
          text: job.impulse.text,
          receivedAt: job.impulse.receivedAt,
          ...(event.observeOnly === true ? { observeOnly: true } : {}),
          isAdmin: isAdmin(event),
          commit: () => {
            ingestAndEnrich(db, job.impulse);
          },
          followup: async () => {
            await enqueueJob(job, event, inbound);
          },
        });
        if (receipt.mode === 'steer') await receipt.consumed;
        return {
          ids: [job.id],
          status: 'completed',
          startedAt: now(),
          finishedAt: now(),
        };
      }
      return enqueueJob(job, event, inbound);
    },

    async shutdown(): Promise<void> {
      closed = true;
      pending.clear();
      wakeStates.clear();
      await actor.flush();
    },

    lastStablePrefix(scopeKey: ScopeKey): string | undefined {
      return stablePrefixes.get(scopeKey);
    },
  };
}
