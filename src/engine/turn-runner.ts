import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type {
  ActorJob,
  StoppableActorScheduler,
  Context,
  Decision,
  EffectDispatcher,
  ExplicitStateGraph,
  GateTraceEntry,
  GovernanceCounters,
  GovernanceService,
  InboundMessage,
  KernelEffect,
  LlmService,
  LlmUsage,
  MediaVault,
  OutboundMessage,
  PersonaContext,
  PipelineRequest,
  PipelineService,
  PlatformManager,
  RecallResult,
  ReplyContent,
  ScopeKey,
  TurnMeta,
  TurnTraceRecord,
  UnifiedImpulse,
  UnifiedMessageEvent,
} from '../contracts.ts';
import { mergeActorJobs, type ControlledSteerScheduler, type MergedActorBatch } from './actor.ts';
import { ingestAndEnrich } from './graph.ts';
import { decorateReply } from './nodes/decorate-effects.ts';
import { evaluateGovernanceGate, type GovernanceGateConfig } from './nodes/governance-gate.ts';
import { evaluateSafetyGate, type SafetyScanImpulse } from './nodes/safety-gate.ts';
import { evaluateWakeGate, wakeTextOf, type WakeGateConfig, type WakeGateState } from './nodes/wake-gate.ts';
import {
  outboundTextOf,
  replaceOutboundContent,
  replacementForBlockedOutbound,
} from './outbound-safety.ts';
import { matchCommandPrefix } from './wake-prefix.ts';
import { runReasonLoop } from './reason-loop.ts';
import { createPersonaResolver, personaContextOf, turnPersonaContexts, turnToolCeilings } from './persona-resolve.ts';
import { restrictPersonaTools } from './persona-tool-policy.ts';
import { expandMessageReferences, type ReferenceLimits } from './reference-context.ts';
import { recordTurnTrace } from './replay.ts';
import { impulseFromEvent, scopeKeyOf, sessionIdOfScope, viewerOf, visibilityOfChat } from './scope.ts';
import { estimateTextTokens } from './token-estimate.ts';
import { readRecallPolicy } from '../ledger/recall-policy.ts';
import { connectionContext } from '../ledger/connection.ts';
import type { InboundEnricher } from '../runtime/media-ingest.ts';
import { createDeadline, raceWithSignal } from './timeout.ts';
import { turnContextHint, turnInputObserved, type TurnJobResult } from './contracts.ts';
import type { PipelineRuntimeConfig } from './reply-format.ts';

/**
 * v2 主线执行器：按 `graph.routePath('chat')` 依次跑 8 个节点。
 *
 * 单一写者：`atoms/links` 只由 Node 0（`ingestAndEnrich`）与 `EffectDispatcher` 写；
 * 控制面（斜杠 / waitSession）由 `PipelineService.handleControl` 在更外层消费，不进本图。
 */
export type TurnRunnerConfig = Partial<PipelineRuntimeConfig> & {
  wake?: WakeGateConfig;
  /** 轮询/等待类工具，重复同参调用不触发防复读提醒。 */
  pollingTools?: readonly string[];
  contextTimeoutMs?: number;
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
};

export interface TurnRunnerOptions {
  ctx: Context;
  db: Database;
  graph: ExplicitStateGraph;
  actor: StoppableActorScheduler & ControlledSteerScheduler;
  effects: EffectDispatcher;
  platform: PlatformManager;
  pipeline: PipelineService;
  governance: GovernanceService;
  llm?: LlmService;
  enricher?: InboundEnricher;
  media?: MediaVault;
  config?: TurnRunnerConfig;
  /** 每轮读取的最新配置快照；生产装配用 pipeline.getConfig() 支持保存后热生效。 */
  getConfig?: () => TurnRunnerConfig;
  now?: () => number;
  log?: { info(message: string): void; warn(message: string, error?: unknown): void };
}

export interface TurnRunner {
  submit(event: UnifiedMessageEvent, inbound?: InboundMessage, signal?: AbortSignal, onTurnStart?: () => void): Promise<TurnJobResult>;
  shutdown(): Promise<void>;
  /** 最近一次编译出的稳定前缀（测试/自检用）。 */
  lastStablePrefix(scopeKey: ScopeKey): string | undefined;
}

const AUTOMATIC_RECALL_SMALL_TALK_RE = /^(?:你好(?:呀|啊)?|您好|早(?:安|上好)|晚上好|晚安|嗨|哈喽|在吗|谢谢(?:你)?|再见|拜拜|收到|好(?:的|呀|啊)?|嗯+|哦+|啊+|哈+|ok|hi|hey|hello|thanks|good (?:morning|evening|night)|lol|bye)[\s!。,.，~…]*$/iu;

function suppressAutomaticRecall(impulse: UnifiedImpulse, entries: readonly TurnBatchEntry[], botUid?: string): boolean {
  if (impulse.isReplyToBot || impulse.mentionsAll || impulse.images?.length || impulse.enrichedText) return false;
  const hasContext = entries.some(({ event, inbound }) => {
    if (event.mentionsAll || event.quoted || event.replyToId || event.forwardIds?.length || event.audios?.length
      || event.files?.length || inbound?.media.length) return true;
    const ownUid = event.botUid ?? botUid;
    return event.segments?.some((part) => {
      if (part.type === 'reply' || part.type === 'mention') return true;
      return part.type === 'at' && (!ownUid || String(part.data.qq ?? '') !== ownUid);
    });
  });
  if (hasContext) return false;
  const text = wakeTextOf(impulse, botUid).normalize('NFKC').trim();
  if (/[?@]/.test(text)) return false;
  return !text || /^[\p{P}\p{S}\p{M}\s\u200D]+$/u.test(text) || AUTOMATIC_RECALL_SMALL_TALK_RE.test(text);
}

interface TurnBatchEntry {
  impulse: UnifiedImpulse;
  event: UnifiedMessageEvent;
  platformScopeKey: ScopeKey;
  inbound?: InboundMessage;
  outcome?: TurnJobResult['outcome'];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const STEERABLE_SEGMENT_TYPES = new Set(['text', 'at', 'face']);
const EMPTY_MENTION_WAIT_MS = 60_000;
const EMPTY_MENTION_WAIT_PROMPT = '我在，请接着说。';

interface EmptyMentionWait {
  timer: ReturnType<typeof setTimeout>;
  expiresAt: number;
}

function requiresChatWakePrefix(chatType: 'private' | 'group', wake: WakeGateConfig): boolean {
  return chatType === 'private' ? wake.privateWakePrefixRequired === true : Boolean(wake.chatWakePrefix?.trim());
}

function canSteer(event: UnifiedMessageEvent, inbound: InboundMessage | undefined, wake: WakeGateConfig): boolean {
  const text = event.text.trim();
  if (requiresChatWakePrefix(event.chatType, wake) || (event.chatType === 'group' && !event.isAtBot && !event.isReplyToBot)
    || !event.senderId || !text || matchCommandPrefix(text, wake.wakePrefixes)
    || event.synthetic || event.observeOnly || (wake.ignoreAtAll === true && event.mentionsAll)) return false;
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

/** 只覆盖 chat 调用归因；其余能力原样委托，避免把路由器实例拆散。 */
function llmWithCaller(llm: LlmService, callerId: string, botId: string): LlmService {
  return {
    chat: (req) => llm.chat({ ...req, botId, callerId: req.callerId ?? callerId }),
    resolveModelInfo: (task, model) => llm.resolveModelInfo(task, model),
    judge: (req) => llm.judge(req),
    embed: (req) => llm.embed(req),
    embedProfile: (modality) => llm.embedProfile(modality),
    transcribe: (req) => llm.transcribe(req),
  };
}

function safeScopePart(value: string): string {
  const text = String(value ?? '').trim();
  if (/^[A-Za-z0-9_.@-]+$/.test(text)) return text;
  return `h-${createHash('sha256').update(text).digest('hex').slice(0, 16)}`;
}

/** 动态槽位总字符上限：默认 3000，随目标上下文窗口缩放并限制在 1000–6000。 */
function slotCharLimit(contextWindow?: number): number {
  if (!contextWindow || contextWindow <= 0) return 3000;
  return Math.max(1000, Math.min(6000, Math.round((3000 * contextWindow) / 128_000)));
}

export function createTurnRunner(options: TurnRunnerOptions): TurnRunner {
  const { ctx, db, actor, effects, platform, pipeline, governance } = options;
  if (typeof governance?.counters !== 'function') throw new Error('TurnRunner requires governance counters');
  const now = options.now ?? (() => Date.now());
  const config = options.config ?? {};
  const log = options.log ?? {
    info: (message: string) => console.log(`[turn] ${message}`),
    warn: (message: string, error?: unknown) => console.warn(`[turn] ${message}`, error ?? ''),
  };
  function currentConfig(): TurnRunnerConfig {
    if (!options.getConfig) return config;
    try {
      return { ...config, ...options.getConfig() };
    } catch (err) {
      log.warn('读取流水线实时配置失败，沿用启动配置', err);
      return config;
    }
  }
  const pending = new Map<string, TurnBatchEntry>();
  const detachTraces = new Set<() => void>();
  const activePersonas = new Map<ScopeKey, PersonaContext>();
  const wakeStates = new Map<ScopeKey, WakeGateState>();
  const emptyMentionWaits = new Map<string, EmptyMentionWait>();
  const stablePrefixes = new Map<ScopeKey, string>();
  let closed = false;
  let shutdown: Promise<void> | undefined;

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

  function emptyMentionWaitKey(scopeKey: ScopeKey, senderId: string): string {
    return `${scopeKey}\u0000${senderId}`;
  }

  function clearEmptyMentionWait(key: string): void {
    const wait = emptyMentionWaits.get(key);
    if (!wait) return;
    clearTimeout(wait.timer);
    emptyMentionWaits.delete(key);
  }

  function armEmptyMentionWait(scopeKey: ScopeKey, senderId: string, at: number): void {
    const key = emptyMentionWaitKey(scopeKey, senderId);
    clearEmptyMentionWait(key);
    const timer = setTimeout(() => {
      const current = emptyMentionWaits.get(key);
      if (current?.timer === timer) emptyMentionWaits.delete(key);
    }, EMPTY_MENTION_WAIT_MS);
    timer.unref?.();
    emptyMentionWaits.set(key, { timer, expiresAt: at + EMPTY_MENTION_WAIT_MS });
  }

  function consumeEmptyMentionWait(scopeKey: ScopeKey, senderId: string, at: number): boolean {
    const key = emptyMentionWaitKey(scopeKey, senderId);
    const wait = emptyMentionWaits.get(key);
    if (!wait) return false;
    clearEmptyMentionWait(key);
    return at < wait.expiresAt;
  }

  function isEmptyMentionPayload(
    entries: readonly TurnBatchEntry[],
    impulse: UnifiedImpulse,
    wake: WakeGateConfig,
  ): boolean {
    if (wakeTextOf(impulse, wake.botUid).trim()) return false;
    return !entries.some(({ event, inbound }) =>
      (event.images?.length ?? 0) > 0
      || (event.audios?.length ?? 0) > 0
      || (event.files?.length ?? 0) > 0
      || (event.quoted !== undefined)
      || (event.replyToId !== undefined)
      || (event.forwardIds?.length ?? 0) > 0
      || (inbound?.media.length ?? 0) > 0);
  }

  function wakeConfigFor(turnConfig: TurnRunnerConfig): WakeGateConfig {
    const base = config.wake ?? {};
    const liveWords = (turnConfig.wakeWords ?? []).map((word) => String(word ?? '').trim()).filter(Boolean);
    const staticWords = (base.wakeWords ?? []).map((word) => String(word ?? '').trim()).filter(Boolean);
    return {
      ...base,
      wakePrefixes: turnConfig.wakePrefixes ?? base.wakePrefixes,
      chatWakePrefix: turnConfig.chatWakePrefix ?? base.chatWakePrefix,
      privateWakePrefixRequired: turnConfig.privateWakePrefixRequired ?? base.privateWakePrefixRequired,
      wakeWords: liveWords.length > 0
        ? liveWords
        : staticWords.length > 0
          ? staticWords
          : [config.defaultPersonaName ?? '栞汐'],
      ignoreAtAll: turnConfig.ignoreAtAll ?? base.ignoreAtAll ?? false,
      ...(turnConfig.cooldownMs !== undefined ? { cooldownMs: Math.max(0, turnConfig.cooldownMs) } : {}),
    };
  }

  function internalScopeFor(
    scopeKey: ScopeKey,
    event: UnifiedMessageEvent,
    turnConfig: TurnRunnerConfig,
  ): ScopeKey {
    if (
      turnConfig.uniqueSession === true
      && event.chatType === 'group'
      && event.groupId
      && event.senderId
    ) {
      return `${scopeKey}:${safeScopePart(event.senderId)}` as ScopeKey;
    }
    return scopeKey;
  }

  function sessionIdFor(
    scopeKey: ScopeKey,
    event: UnifiedMessageEvent,
    turnConfig?: TurnRunnerConfig,
  ): string {
    if (
      turnConfig?.uniqueSession === true
      && event.chatType === 'group'
      && event.groupId
      && event.senderId
    ) {
      return `${event.platform}:group:${event.groupId}:${safeScopePart(event.senderId)}`;
    }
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

  function governanceConfigFor(
    event: UnifiedMessageEvent,
    scopeKey: ScopeKey,
    wake?: WakeGateConfig,
  ): GovernanceGateConfig {
    const rule = governance.getRule(event.sessionId || sessionIdOfScope(scopeKey), event.chatType);
    const denied = rule && (!rule.enabled || rule.mode === 'deny') ? [scopeKey] : [];
    const strangerLimit = governance.strangerPrivateDailyLimit;
    return {
      wakePrefixes: wake?.wakePrefixes,
      ...(denied.length > 0 ? { deniedSessions: denied } : {}),
      ...(rule?.wakeMode ? { wakeMode: rule.wakeMode } : {}),
      ...(rule?.rateLimitPerMin !== undefined ? { rateLimitPerMin: rule.rateLimitPerMin } : {}),
      ...(strangerLimit > 0 ? { strangerPrivateDailyLimit: strangerLimit } : {}),
    };
  }

  /** 治理门控只读守卫使用的计数快照。 */
  function governanceStateFor(event: UnifiedMessageEvent, scopeKey: ScopeKey, at: number): GovernanceCounters | undefined {
    const sessionId = event.sessionId || sessionIdOfScope(scopeKey);
    try {
      const counters = governance.counters({ sessionId, scopeKey, senderId: event.senderId, now: at });
      if (!Number.isSafeInteger(counters.sentThisMinute) || counters.sentThisMinute < 0 ||
          !Number.isSafeInteger(counters.privateMessagesToday) || counters.privateMessagesToday < 0) {
        throw new Error('invalid governance counters');
      }
      return counters;
    } catch (err) {
      log.warn('读取治理计数失败，拦截本次请求', err);
      return undefined;
    }
  }

  function scanSafety(impulse: SafetyScanImpulse): ReturnType<typeof evaluateSafetyGate> {
    try {
      if (pipeline.getSafetyPolicy === undefined) {
        const fallback = currentConfig();
        return evaluateSafetyGate({
          impulse,
          config: {
            blockedWords: fallback.blockedWords ?? [],
            ...(fallback.safetyReplyText ? { replyText: fallback.safetyReplyText } : {}),
          },
        });
      }
      const live = pipeline.getSafetyPolicy();
      if (!live || !Array.isArray(live.blockedWords) ||
        !Array.from(live.blockedWords).every((word) => typeof word === 'string') ||
        typeof live.replyText !== 'string') {
        throw new Error('invalid safety policy');
      }
      return evaluateSafetyGate({ impulse, config: live });
    } catch (err) {
      log.warn('读取 SafetyGate 实时词表失败，拦截本次请求', err);
      return { allowed: false, reason: 'safety_policy_unavailable', silent: true };
    }
  }

  function currentBlockedWords(): readonly string[] {
    try {
      const policy = pipeline.getSafetyPolicy?.();
      if (policy && Array.isArray(policy.blockedWords)) return policy.blockedWords;
    } catch {
      // Fall through to the runner's last known config.
    }
    return currentConfig().blockedWords ?? [];
  }

  function reviewOutboundText(text: string): { text: string; blocked: boolean } {
    const turnConfig = currentConfig();
    if (turnConfig.alsoUseInResponse !== true) return { text, blocked: false };
    // A policy read failure is fail-closed and falls back to the configured safe text.
    const safety = scanSafety({
      text,
      chatType: 'private',
      isAtBot: true,
      isReplyToBot: false,
    });
    if (safety.allowed) return { text, blocked: false };
    return {
      text: replacementForBlockedOutbound(
        safety.reply,
        turnConfig.safetyReplyText,
        currentBlockedWords(),
      ),
      blocked: true,
    };
  }

  function reviewOutboundSafety(content: OutboundMessage): { content: OutboundMessage; blocked: boolean } {
    const turnConfig = currentConfig();
    if (turnConfig.alsoUseInResponse !== true) return { content, blocked: false };
    const text = outboundTextOf(content);
    if (!text.trim()) return { content, blocked: false };
    // Outbound text is reviewed with the same live policy as inbound SafetyGate.
    // A policy read failure is fail-closed and falls back to the configured safe text.
    const safety = scanSafety({
      text,
      chatType: 'private',
      isAtBot: true,
      isReplyToBot: false,
    });
    if (safety.allowed) return { content, blocked: false };
    return {
      content: replaceOutboundContent(
        content,
        replacementForBlockedOutbound(
          safety.reply,
          turnConfig.safetyReplyText,
          currentBlockedWords(),
        ),
      ),
      blocked: true,
    };
  }

  function knownUser(uid: string, network: string): boolean {
    if (!/^[A-Za-z0-9_-]+$/.test(network)) return false;
    try {
      return Boolean(db.prepare('SELECT 1 FROM member_aliases WHERE uid = ? AND scope_key GLOB ? LIMIT 1').get(uid, `${network}:group:*`));
    } catch {
      return false;
    }
  }

  function replyRoute(event: UnifiedMessageEvent) {
    return {
      ...(event.threadId ? { threadId: event.threadId } : {}),
      ...(event.messageId ? { replyToMessageId: event.messageId } : {}),
    };
  }

  async function deliverText(scopeKey: ScopeKey, event: UnifiedMessageEvent, text: string, signal: AbortSignal): Promise<void> {
    if (closed || signal.aborted || !text.trim()) return;
    const reviewed = reviewOutboundText(text);
    const receipt = await platform.deliver({ scopeKey, ...replyRoute(event), content: { text: reviewed.text }, signal });
    if (closed) return;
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
    turnConfig: TurnRunnerConfig,
    wakeConfig: WakeGateConfig,
  ): Promise<void> {
    const cognitive = ctx.get('cognitive');
    const workingMemory = ctx.get('workingMemory');
    if (!cognitive || !workingMemory) throw new Error('Required memory services unavailable');
    const { personas, privacy } = cognitive;
    const getRecall = () => ['full', 'readonly'].includes(cognitive.longTermMode) ? ctx.get('recall') : undefined;
    const personaResolver = createPersonaResolver({
      personas,
      ...(config.defaultPersonaId ? { defaultPersonaId: config.defaultPersonaId } : {}),
      ...(config.defaultPersonaName ? { defaultPersonaName: config.defaultPersonaName } : {}),
      ...(config.defaultPersonaBody ? { defaultPersonaBody: config.defaultPersonaBody } : {}),
      log: { info: (message: string) => log.info(message) },
    });
    const leadEntry = entries.find((entry) => entry.impulse.id === batch.lead.id) ?? entries[0]!;
    const platformScopeKey = leadEntry.platformScopeKey;
    const scopeKey = batch.lead.impulse.scopeKey;
    const event: UnifiedMessageEvent = {
      ...leadEntry.event,
      scopeKey,
      text: batch.text,
      ...(batch.images.length > 0 ? { images: [...batch.images] } : {}),
      isAtBot: batch.isAtBot,
      isReplyToBot: batch.isReplyToBot,
    };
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
    const scheduled = event.synthetic === true && event.skipMemory === true
      && Boolean(event.callerId?.trim()) && !event.humanInput;
    const callerId = (scheduled ? event.callerId?.trim() : undefined)
      || (impulse.kind === 'proactive' ? 'proactive' : 'chat');
    const startedAt = now();
    const traceId = `trace-${randomUUID()}`;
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
        callerId: usage?.callerId ?? callerId,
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
    let personaContext: PersonaContext | undefined;
    const seenEntries: TurnBatchEntry[] = [];
    const mediaByAtom = new Map<UnifiedImpulse, readonly string[]>();
    let inboundPersisted = false;
    let inboundSuppressed = false;
    const persistInbound = () => {
      if (inboundPersisted || inboundSuppressed || seenEntries.length === 0) return;
      // Before a turn rule selects a persona, the current binding owns the observed input.
      const owner = personaContext ?? personaContextOf(personas.get(personaResolver.resolve({ scopeKey }))!);
      const write = db.transaction(() => {
        for (const entry of seenEntries) {
          ingestAndEnrich(db, entry.impulse, owner.memoryMode === 'persona' ? owner.personaId : undefined,
            mediaByAtom.get(entry.impulse), cognitive.longTermMode === 'full');
        }
      });
      write();
      inboundPersisted = true;
    };
    /**
     * 回合收尾：写 trace + 广播 `turn/completed`。
     *
     * `turn/completed` 取代 v1 回复提交事件：治理只在 `committed` 时计数，
     * blocked/failed 只用于清理 `/stop` 的在途登记，绝不误计回复。
     */
    const finish = (
      base: Omit<TurnTraceRecord, 'outcome' | 'finishedAt' | 'error'>,
      result: NonNullable<TurnJobResult['outcome']>,
      error?: string,
      committedContent?: ReplyContent,
    ): void => {
      if (closed) return;
      persistInbound();
      for (const entry of entries) entry.outcome = result;
      recordFinish(base, result, error);
      detachTraces.delete(recordDetached);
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
      if (closed) return true;
      if (!signal.aborted) return false;
      finish(trace(), 'aborted', 'aborted');
      return true;
    };
    const recordDetached = () => recordFinish(trace(), 'aborted', 'shutdown_grace_exceeded');
    detachTraces.add(recordDetached);

    try {
      if (abortTurn()) return;
      // ---- Node 1: ingest_enrich ----
      enterNode('ingest_enrich');
      for (const entry of entries) {
        if (abortTurn()) return;
        const item = entry.impulse;
        seenEntries.push(entry);
        // 群成员授权必须在"所有合法群消息"上刷新（含旁听），否则不 @Bot 的群友
        // 事后私聊永远召回不到群记忆。
        if (item.chatType === 'group' && item.senderId) {
          try {
            privacy.grantMembership({
              uid: item.senderId,
              scopeKey: platformScopeKey,
              alias: entry.event.senderName || item.senderId,
              lastSeen: item.receivedAt,
            });
          } catch (err) {
            log.warn('刷新成员别名失败（忽略）', err);
          }
        }
        try {
          ctx.emit(turnInputObserved, {
            kind: item.kind, scopeKey: platformScopeKey, receivedAt: item.receivedAt,
            skipMemory: item.skipMemory, text: item.text,
          }, entry.event.synthetic === true);
        } catch (err) {
          log.warn('回合输入监听器失败（忽略）', err);
        }
        await dispatchParallel('bot/message-observe', entry.event, signal);
      }

      // ---- Node 2: wake_or_pulse_gate ----
      if (abortTurn()) return;
      enterNode('wake_or_pulse_gate');
      const platformEvent: UnifiedMessageEvent = { ...event, scopeKey: platformScopeKey };
      const platformImpulse: UnifiedImpulse = { ...impulse, scopeKey: platformScopeKey };
      let wake = evaluateWakeGate({
        impulse: scheduled ? { ...platformImpulse, kind: 'scheduled' } : platformImpulse,
        config: wakeConfig,
        state: wakeStateOf(platformScopeKey),
      });
      const rawText = impulse.text;
      if (wake.reason === 'empty_at_bot_wait_session') {
        if (isEmptyMentionPayload(entries, impulse, wakeConfig)) {
          if (turnConfig.emptyMentionWaiting !== false && impulse.senderId) {
            const counters = governanceStateFor(platformEvent, platformScopeKey, now());
            const governance = counters ? evaluateGovernanceGate({
              impulse: { ...platformImpulse, text: rawText },
              config: governanceConfigFor(platformEvent, platformScopeKey, wakeConfig),
              state: counters,
              isKnownUser: impulse.senderId ? knownUser(impulse.senderId, impulse.network) : undefined,
            }) : { route: 'block' as const, reason: 'governance_counters_unavailable', detail: undefined };
            gates.push({
              node: 'governance_gate',
              allowed: governance.route === 'allow',
              reason: governance.reason,
              ...(governance.detail ? { detail: governance.detail } : {}),
            });
            if (governance.route !== 'allow') {
              enterNode('halt');
              finish(trace(), 'blocked', governance.reason);
              return;
            }
            const blockedByGuard = await pipeline.runGuards(platformEvent);
            if (abortTurn()) return;
            if (blockedByGuard) {
              gates.push({ node: 'governance_gate', allowed: false, reason: `guard:${blockedByGuard}` });
              enterNode('halt');
              finish(trace(), 'blocked', `guard:${blockedByGuard}`);
              return;
            }
            const needReply = turnConfig.emptyMentionWaitingNeedReply !== false;
            const reviewedPrompt = needReply ? reviewOutboundText(EMPTY_MENTION_WAIT_PROMPT) : undefined;
            if (reviewedPrompt?.blocked) {
              gates.push({ node: 'safety_gate', allowed: false, reason: 'sensitive_word_outbound' });
              enterNode('halt');
              finish(trace(), 'blocked', 'sensitive_word_outbound');
              return;
            }
            armEmptyMentionWait(platformScopeKey, impulse.senderId, impulse.receivedAt);
            gates.push({
              node: 'wake_or_pulse_gate',
              allowed: false,
              reason: wake.reason,
              detail: { waitMs: EMPTY_MENTION_WAIT_MS, needReply: turnConfig.emptyMentionWaitingNeedReply !== false },
            });
            if (needReply) {
              await deliverText(platformScopeKey, event, reviewedPrompt!.text, signal);
              if (abortTurn()) return;
            }
            enterNode('halt');
            finish(trace(), 'blocked', wake.reason);
            return;
          }
        } else {
          wake = { route: 'chat', reason: 'at_bot_with_media' };
        }
      }
      if (wake.strippedText !== undefined) {
        impulse.text = wake.strippedText;
        leadEntry.impulse.text = wake.strippedText;
      }
      if (
        (wake.route === 'chat' || wake.route === 'observe')
        && turnConfig.emptyMentionWaiting !== false
        && impulse.kind === 'message'
        && event.chatType === 'group'
        && impulse.senderId
        && impulse.observeOnly !== true
        && (event.synthetic !== true || event.humanInput === true)
        && !isEmptyMentionPayload(entries, impulse, wakeConfig)
        && consumeEmptyMentionWait(platformScopeKey, impulse.senderId, impulse.receivedAt)
      ) {
        if (wake.route === 'observe') {
          wake = { route: 'chat', reason: 'empty_mention_continuation' };
          impulse.isAtBot = true;
          leadEntry.impulse.isAtBot = true;
          event.isAtBot = true;
          platformImpulse.isAtBot = true;
          platformEvent.isAtBot = true;
        }
      }
      gates.push({ node: 'wake_or_pulse_gate', allowed: wake.route === 'chat', reason: wake.reason });
      if (wake.route === 'ignore' || wake.route === 'wait') {
        inboundSuppressed = wake.reason === 'empty_chat_wake_prefix' || wake.reason === 'chat_wake_prefix_required';
        enterNode('halt');
        finish(trace(), 'blocked', wake.reason);
        return;
      }
      if (wake.route === 'observe') {
        enterNode('observe_branch');
        persistInbound();
        for (const entry of entries) {
          if (abortTurn()) return;
          markObserved(entry.impulse.id);
          if (entry.impulse.chatType !== 'group' || entry.event.synthetic || entry.impulse.skipMemory) continue;
          if (governanceConfigFor(entry.event, platformScopeKey, wakeConfig).deniedSessions?.includes(platformScopeKey)) continue;
          if (!scanSafety(entry.impulse).allowed) continue;
          try {
            ctx.emit('turn/observed', { event: entry.event, scopeKey: platformScopeKey });
          } catch (err) {
            log.warn('turn/observed 监听器失败（忽略）', err);
          }
        }
        finish(trace(), 'observed', wake.reason);
        return;
      }

      // ---- Node 3: governance_gate ----
      enterNode('governance_gate');
      // 门控只读治理服务的计数快照：
      // 计数由治理守卫在放行时递增，门控与守卫不会对同一条消息重复计数。
      const counters = governanceStateFor(platformEvent, platformScopeKey, now());
      const governanceText = wake.strippedText === undefined
        ? rawText
        : wakeTextOf({ ...platformImpulse, text: rawText }, wakeConfig.botUid);
      const governance = counters ? evaluateGovernanceGate({
        impulse: { ...platformImpulse, text: governanceText },
        config: governanceConfigFor(platformEvent, platformScopeKey, wakeConfig),
        state: counters,
        isKnownUser: impulse.senderId ? knownUser(impulse.senderId, impulse.network) : undefined,
      }) : { route: 'block' as const, reason: 'governance_counters_unavailable', detail: undefined };
      gates.push({ node: 'governance_gate', allowed: governance.route === 'allow', reason: governance.reason, ...(governance.detail ? { detail: governance.detail } : {}) });
      if (governance.route !== 'allow') {
        enterNode('halt');
        finish(trace(), 'blocked', governance.reason);
        return;
      }
      // Step 2.5: 已注册的插件守卫（治理插件等）。v1 dispatch 删除后，这里是
      // 守卫的唯一执行点：限流、陌生私聊日限、会话白黑名单与会话活跃清单都在此生效。
      if (wake.strippedText !== undefined) platformEvent.text = governanceText;
      const blockedByGuard = await pipeline.runGuards(platformEvent);
      if (wake.strippedText !== undefined) {
        const addedText = platformEvent.text.startsWith(governanceText)
          ? platformEvent.text.slice(governanceText.length)
          : '';
        event.text = impulse.text + addedText;
      } else if (platformEvent.text !== event.text) {
        event.text = platformEvent.text;
        impulse.text = platformEvent.text;
      }
      if (platformEvent.isAtBot !== event.isAtBot) {
        event.isAtBot = platformEvent.isAtBot;
        impulse.isAtBot = platformEvent.isAtBot;
        leadEntry.impulse.isAtBot = platformEvent.isAtBot;
      }
      if (abortTurn()) return;
      if (blockedByGuard) {
        gates.push({ node: 'governance_gate', allowed: false, reason: `guard:${blockedByGuard}` });
        enterNode('halt');
        finish(trace(), 'blocked', `guard:${blockedByGuard}`);
        return;
      }

      // ---- Node 4: safety_gate ----
      enterNode('safety_gate');
      const blockUnsafeInput = async (safety: ReturnType<typeof evaluateSafetyGate>): Promise<void> => {
        gates.push({ node: 'safety_gate', allowed: false, reason: safety.reason });
        if (safety.reply && !safety.silent) await deliverText(platformScopeKey, event, safety.reply, signal);
        if (abortTurn()) return;
        enterNode('halt');
        finish(trace(), 'blocked', safety.reason);
      };
      const scan = (...extraText: Array<string | undefined>) => scanSafety({
        ...impulse,
        text: rawText,
        enrichedText: [wake.strippedText, ...entries.flatMap(({ impulse: item }) => [item.quoted?.text, item.enrichedText]), ...extraText]
          .filter(Boolean).join('\n'),
      });
      const safety = scan();
      if (!safety.allowed) {
        await blockUnsafeInput(safety);
        return;
      }
      // 先宣告回合开始，保留富化和引用展开期间的 /stop 归属检查。
      turnStarted = true;
      try {
        ctx.emit('turn/started', { event, scopeKey, platformScopeKey });
      } catch (err) {
        log.warn('turn/started 监听器失败（忽略）', err);
      }

      if (abortTurn()) return;
      const enrichedByAtom = new Map<UnifiedImpulse, string>();
      const stagedMedia = new Map<UnifiedImpulse, readonly string[]>();
      for (const { impulse: item, inbound } of entries) {
        if (!options.enricher || !inbound?.media.length) continue;
        try {
          const enriched = await options.enricher.ingest({
            inbound, impulse: item, visibility: visibilityOfChat(item.chatType), signal,
          });
          if (enriched.enrichedText) enrichedByAtom.set(item, enriched.enrichedText);
          const shas = enriched.results.map(({ sha256 }) => sha256);
          if (shas.length) stagedMedia.set(item, [...new Set(shas)]);
        } catch (err) {
          if (!signal.aborted) log.warn('媒体富化失败（已降级）', err);
        }
        if (abortTurn()) return;
      }
      const enrichedSafety = scan(...enrichedByAtom.values());
      if (!enrichedSafety.allowed) {
        await blockUnsafeInput(enrichedSafety);
        return;
      }

      // 引用/转发展开只注入动态 Segment 3/4，绝不进入 stablePrefix。
      const reference = event.replyToId || event.forwardIds?.length
        ? await expandMessageReferences({
            platform,
            adapterId: event.platform,
            ...(event.replyToId ? { replyToId: event.replyToId } : {}),
            ...(event.forwardIds?.length ? { forwardIds: event.forwardIds } : {}),
            raw: event.raw,
            signal,
            ...(turnConfig.reference ? { limits: turnConfig.reference } : {}),
            ...(turnConfig.reference?.warnOnActionFailure
              ? { log: { warn: (message: string, error?: unknown) => log.warn(message, error) } }
              : {}),
          })
        : undefined;
      const referenceText = reference?.text.trim() ?? '';
      const referenceImages = [...(reference?.images ?? [])];
      if (abortTurn()) return;
      if (referenceText) {
        const referenceSafety = scan(...enrichedByAtom.values(), referenceText);
        if (!referenceSafety.allowed) {
          await blockUnsafeInput(referenceSafety);
          return;
        }
      }
      gates.push({ node: 'safety_gate', allowed: true });
      // SafetyGate 已完整通过（含富化与引用文本）。等待器只能在这里消费消息：
      // 命中后本轮不进入工作记忆编译/ReasonLoop，由等待方自己通过 event.reply 回复。
      if (pipeline.consumePendingWaiter?.(event)) {
        finish(trace(), 'blocked', 'wait_next_reply');
        return;
      }
      for (const [item, enrichedText] of enrichedByAtom) {
        item.enrichedText = enrichedText;
      }
      for (const [item, shas] of stagedMedia) mediaByAtom.set(item, shas);
      const enrichedText = [...entries.flatMap(({ impulse: item }) => [
        item.enrichedText,
        item !== batch.lead.impulse && item.quoted?.text ? `[引用] ${item.quoted.text}` : undefined,
      ]), referenceText]
        .map((part) => part?.trim())
        .filter(Boolean)
        .join('\n\n');
      if (enrichedText) impulse.enrichedText = enrichedText;
      const state = wakeStateOf(platformScopeKey);
      state.lastWakeAt = impulse.receivedAt;
      state.lastSenderId = impulse.senderId;
      state.lastSenderAt = impulse.receivedAt;

      // ---- Node 5: compile_working_memory ----
      enterNode('compile_working_memory');
      const compileStartedAt = now();
      const decision: Decision = { decidedBy: {} };
      const req: PipelineRequest = { event, decision, signal, platformScopeKey, contextSlots: {}, tools: [], history: [] };
      // 显式回合规则（模型/人格/工具白名单）：首个写入字段锁定，无优先级竞争。
      const halted = await pipeline.runTurnRules(req, signal);
      if (abortTurn()) return;
      gates.push({ node: 'compile_working_memory', allowed: !halted, ...(halted ? { reason: `rule_halt:${halted}` } : {}) });
      if (halted) {
        enterNode('halt');
        finish(trace(), 'blocked', `rule_halt:${halted}`);
        return;
      }
      // decider（ext-session-rules 等）显式指定的人格优先；否则走会话绑定/默认人格。
      personaId = personaResolver.resolve({
        scopeKey,
        ...(req.decision.personaId ? { preferredId: req.decision.personaId } : {}),
      });
      const persona = personas.get(personaId);
      if (!persona) throw new Error('turn persona unavailable');
      personaContext = personaContextOf(persona);
      if (!decision.model?.uid && persona.preferences?.modelUid) {
        decision.model = { uid: persona.preferences.modelUid, fallbackUid: persona.preferences.fallbackUid };
        decision.decidedBy.model = 'persona';
      }
      turnPersonaContexts.set(event, personaContext);
      activePersonas.set(scopeKey, personaContext);
      persistInbound();
      req.decision.allowedTools = restrictPersonaTools(persona, req.decision.allowedTools);
      if (req.decision.allowedTools) turnToolCeilings.set(event, Object.freeze([...req.decision.allowedTools]));
      const selectedRecall = getRecall();
      const selected = pipeline.selectTools(event, req.decision, isAdmin(event));
      req.tools = selected.tools;
      // 上下文钩子需要看到本轮真实工具清单，才能只在搜索工具实际入选时注入分工提示。
      await dispatchParallel('bot/prepare-context', req, signal);
      if (abortTurn()) return;
      if (scheduled && callerId === 'ext-cron' && event.onScheduledContext) {
        const scheduledRequest = { ...req, decision: structuredClone(req.decision), tools: [...req.tools] };
        await raceWithSignal(event.onScheduledContext(scheduledRequest, signal), signal);
        if (abortTurn()) return;
        req.tools = req.tools.filter(tool => scheduledRequest.tools.includes(tool));
      }
      const skipAutomaticRecall = suppressAutomaticRecall(impulse, entries, event.botUid ?? wakeConfig.botUid);
      const recall = getRecall();
      let recalled: RecallResult | undefined;
      let matchingPersonaSelfMemories: import('../ledger/contracts.ts').WorkingMemoryInput['matchingPersonaSelfMemories'];
      if (!skipAutomaticRecall && recall) {
        try {
          const embedding = await recall.queryEmbedding?.(impulse.text, signal, config.recallEmbedTimeoutMs);
          if (abortTurn()) return;
          if (getRecall() === recall) {
            const { limit, charBudget } = personaContext.memoryMode === 'shared'
              ? readRecallPolicy(db, scopeKey) : { limit: 8, charBudget: 2000 };
            const query = {
              scopeKey, viewer, personaContext, text: impulse.text, limit, charBudget,
              automatic: { inboundAtomIds: [...seenEntries.map((entry) => entry.impulse.id), impulse.id] },
              ...(embedding ? { embedding } : {}),
            };
            const result = await (recall.recallAsync?.(query, signal) ?? recall.recall(query));
            if (getRecall() === recall) {
              matchingPersonaSelfMemories = recall.recallPersonaSelf?.(personaId, query);
              recalled = result;
            }
          }
        } catch (error) {
          if (!signal.aborted) log.warn('长期召回不可用，仅保留当前会话上下文', error);
        }
      }
      if (abortTurn()) return;
      recallDebug = recalled?.debug;
      if (selectedRecall !== getRecall()) {
        // A provider was removed while preparing this turn. Only narrow the
        // preselected set; never grant extra tools after the context hooks.
        const available = new Set(pipeline.listTools().map(tool => tool.name));
        req.tools = req.tools.filter(tool => available.has(tool.name));
      }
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
      const autoMemory = [recalled?.text ?? '', slotText].filter((part) => part.trim()).join('\n\n');
      const hints: string[] = [];
      if (recall && getRecall() === recall && !skipAutomaticRecall && !impulse.skipMemory && !scheduled
        && viewer.chatType === 'private' && viewer.scopeKey === scopeKey && personaContext.memoryMode === 'shared'
        && entries.every(({ impulse: item, event: source, platformScopeKey: origin }) => origin === scopeKey && !item.skipMemory
          && (!source.synthetic || source.humanInput === true) && source.chatType !== 'group'
          && (viewer.network === 'web' || `${viewer.network}:private:${source.senderId}` === scopeKey))) {
        try {
          const hint = connectionContext(db, scopeKey, now());
          if (hint) hints.push(hint.slice(0, 512));
        } catch {
          // No optional relationship context if the recorded consent or evidence cannot be verified.
          log.warn('本轮未能核实私聊经历授权，已跳过相关上下文');
        }
      }
      const selectedTools = new Set(req.tools.map(tool => tool.name));
      for (const contribute of ctx.events.dispatch('serial', [turnContextHint])) {
        try {
          const hint = contribute({ scopeKey, viewer, selectedTools });
          if (typeof hint === 'string' && hint.trim()) hints.push(hint.slice(0, 512));
        } catch {
          // An optional capability cannot block a normal turn.
        }
      }
      const frame = workingMemory.assemble({
        personaId,
        personaContext,
        tools: req.tools.filter((tool) => tool.resident === true),
        scopeKey,
        viewer,
        current: {
          text: impulse.text,
          receivedAt: impulse.receivedAt,
          ...(impulse.messageId ? { messageId: impulse.messageId } : {}),
          ...(impulse.senderId ? { senderId: impulse.senderId } : {}),
          ...(impulse.senderName ? { senderName: impulse.senderName } : {}),
          atomId: impulse.id,
          ...(impulse.enrichedText ? { enrichedText: impulse.enrichedText } : {}),
          ...(impulse.quoted ? { quoted: impulse.quoted } : {}),
          ...(event.groupName ? { groupName: event.groupName } : {}),
        },
        autoMemory,
        skipAutomaticRecall,
        matchingPersonaSelfMemories,
        nativeTools,
        ...(hints.length ? { capabilityHints: hints } : {}),
        ...(turnConfig.segment4 ? { segment4: turnConfig.segment4 } : {}),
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
        await deliverText(platformScopeKey, event, '我还没接上聊天模型，请先在控制台配置「主力对话」模型。', signal);
        if (abortTurn()) return;
        finish(trace(), 'failed', 'llm_unavailable');
        return;
      }
      const userText = [frame.segments[2]?.text ?? '', frame.segments[3]?.text ?? '']
        .filter((part) => part.trim().length > 0)
        .join('\n\n');
      let deferredReasoning = '';
      const onProgress: UnifiedMessageEvent['onProgress'] = turnConfig.alsoUseInResponse === true && event.onProgress
        ? (progress) => {
            // Wait for the final outbound review before showing model text.
            if (progress.kind === 'delta') return;
            // Review reasoning as a whole, including words that span multiple fragments.
            if (progress.kind === 'reasoning') {
              if (progress.text) deferredReasoning += progress.text;
              return;
            }
            if (progress.text) {
              const allowed = scanSafety({
                text: progress.text,
                chatType: 'private',
                isAtBot: true,
                isReplyToBot: false,
              }).allowed;
              if (!allowed) {
                if (progress.kind === 'tool_end' && progress.tool) {
                  event.onProgress?.({ kind: 'tool_end', tool: progress.tool });
                }
                return;
              }
            }
            event.onProgress?.(progress);
          }
        : event.onProgress;
      const reasonStartedAt = now();
      const reason = await runReasonLoop({
        llm: llmWithCaller(options.llm, callerId, event.platform),
        onFirstChatRequest: () => {
          const ids = new Set([...(recalled?.hits.map((hit) => hit.atomId) ?? []), ...frame.personaMemoryIds]);
          if (ids.size && getRecall() === recall) recall?.recordAutoAccess?.([...ids]);
        },
        pipeline,
        event,
        onProgress,
        sessionId: sessionIdFor(scopeKey, event, turnConfig),
        scopeKey,
        systemPrompt: frame.segment1.text,
        systemBlocks: [{ text: frame.segment1.text, cache: true }],
        historyText: frame.segments[1]?.text ?? '',
        userText,
        tools: req.tools,
        signal,
        ...(req.decision.model ? { model: req.decision.model } : {}),
        maxToolTurns: turnConfig.maxToolTurns ?? 8,
        llmTimeoutMs: turnConfig.llmTimeoutMs ?? 120_000,
        toolResultMaxChars: turnConfig.toolResultMaxChars ?? 8000,
        displayReasoningText: turnConfig.displayReasoningText ?? false,
        showToolUseStatus: turnConfig.showToolUseStatus ?? true,
        showToolCallResult: turnConfig.showToolCallResult ?? false,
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
        const custom = req.decision.customErrorMessage?.trim() || persona?.errorReply?.trim();
        await deliverText(platformScopeKey, event, custom || '刚才模型那边没接上，要不再说一遍，或者过会儿再叫我？', signal);
        if (abortTurn()) return;
        finish(trace(), 'failed', reason.error);
        return;
      }
      if (deferredReasoning) {
        const allowed = scanSafety({
          text: deferredReasoning,
          chatType: 'private',
          isAtBot: true,
          isReplyToBot: false,
        }).allowed;
        if (allowed) event.onProgress?.({ kind: 'reasoning', text: deferredReasoning });
      }
      const outboundImages = reason.outboundImages ?? [];
      const outboundFiles = reason.outboundFiles ?? [];
      const voiceReply = reason.voiceReply;
      const reasonText = reason.text?.trim() ?? '';
      // `dualOutput=false`（voiceReply.text 为空）严格只发语音；
      // `dualOutput=true` 时，若模型在工具调用后输出了多行或长正文，保留正文避免丢失；
      // 仅在模型只回了一句简短确认（如“已发送语音”）时用语音台词兜底。
      const text = voiceReply
        ? (voiceReply.text
            ? (reasonText && (reasonText.includes('\n') || reasonText.length > Math.max(voiceReply.text.length * 2, 60))
                ? reason.text
                : voiceReply.text)
            : '')
        : reason.text || turnConfig.emptyReplyFallback || '';
      const outboundDeliverables = reason.deliverables ?? [];
      // 附件和产物可以单独发送。只有没有文字也没有内容才是空回复。
      if (
        !text.trim() &&
        outboundImages.length === 0 &&
        outboundFiles.length === 0 &&
        !voiceReply &&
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
          segmentedReply: turnConfig.segmentedReply ?? true,
          ...(text && turnConfig.replyPrefix ? { replyPrefix: turnConfig.replyPrefix } : {}),
          ...(turnConfig.forwardThreshold !== undefined ? { forwardThreshold: turnConfig.forwardThreshold } : {}),
        },
        {
          ...(voiceReply ? {} : { chatType: impulse.chatType }),
          hasImages: outboundImages.length > 0 || outboundFiles.length > 0 || Boolean(voiceReply) || outboundDeliverables.length > 0,
          ...(turnConfig.replyWithMention === true && impulse.chatType === 'group' && impulse.senderId
            ? { ats: [impulse.senderId] }
            : {}),
        },
      );
      const replyPrefix = text ? turnConfig.replyPrefix ?? '' : '';
      const replyText = `${replyPrefix}${text}`;
      const content: OutboundMessage = decorated.forward
        ? {
            text: decorated.forwardNodes?.[0]?.text ?? replyText,
            forward: true,
            ...(decorated.forwardNodes ? { forwardNodes: decorated.forwardNodes } : {}),
            ...(decorated.ats ? { ats: decorated.ats } : {}),
          }
        : decorated.segments.length > 1
          ? {
              text: replyText,
              segments: decorated.segments,
              segmentDelaysMs: decorated.delaysMs,
              ...(decorated.ats ? { ats: decorated.ats } : {}),
            }
          : {
              text: decorated.segments[0] ?? '',
              ...(decorated.ats ? { ats: decorated.ats } : {}),
            };
      if (outboundImages.length > 0) {
        content.images = outboundImages;
      }
      if (outboundFiles.length > 0) {
        content.files = outboundFiles;
      }
      if (voiceReply) {
        content.records = [voiceReply.record];
        content.forward = false;
      }
      if (outboundDeliverables.length > 0) {
        content.deliverables = outboundDeliverables;
      }
      const finalContent = await dispatchAfterLlm(req, content, {
        ...(lastUsage ? { usage: lastUsage } : {}),
        timings: { compileMs, reasonMs, totalMs: now() - startedAt },
      }, signal);
      if (abortTurn()) return;
      if (finalContent === null) {
        finish(trace(), 'blocked', 'after_llm_cancelled');
        return;
      }
      const reviewed = reviewOutboundSafety(finalContent);
      if (reviewed.blocked) {
        gates.push({ node: 'safety_gate', allowed: false, reason: 'sensitive_word_outbound' });
      }
      const outboundContent = reviewed.content;

      // ---- Node 8: atomic_commit ----
      if (abortTurn()) return;
      enterNode('atomic_commit');
      const effectsBatch: KernelEffect[] = [
        {
          type: 'reply.send',
          scopeKey,
          deliveryScopeKey: platformScopeKey,
          ...replyRoute(event),
          content: outboundContent,
          impulseId: impulse.id,
          ...(personaContext.memoryMode === 'persona' ? { personaId: personaContext.personaId } : {}),
        },
      ];
      if (impulse.skipMemory === true) {
        // skipMemory = 不落账本：连回复原子也不写，直接投递（WebChat 测试台默认如此）。
        const receipt = await platform.deliver({
          scopeKey: platformScopeKey,
          ...replyRoute(event),
          content: outboundContent,
          signal,
        });
        outcomes = [{
          effect: effectsBatch[0]!,
          ok: receipt.ok,
          atomIds: [],
          receipt,
          ...(receipt.error ? { error: receipt.error } : {}),
        }] as unknown as typeof outcomes;
      } else {
        outcomes = await effects.dispatch(effectsBatch, { impulse, signal });
      }
      if (closed) return;
      const ok = outcomes.length > 0 && outcomes.every((item) => item.ok);
      if (!ok) {
        if (abortTurn()) return;
        const failed = outcomes.find((item) => !item.ok);
        finish(trace(), 'failed', failed?.error ?? 'effect_failed');
        return;
      }
      wakeStateOf(platformScopeKey).lastBotMessageAt = now();
      finish(trace(), 'committed', undefined, outboundContent as unknown as ReplyContent);
    } catch (err) {
      if (abortTurn()) return;
      log.warn(`turn 执行失败: ${errorMessage(err)}`);
      finish(trace(), 'failed', errorMessage(err));
    } finally {
      detachTraces.delete(recordDetached);
      turnPersonaContexts.delete(event);
      turnToolCeilings.delete(event);
      if (personaContext && activePersonas.get(scopeKey) === personaContext) activePersonas.delete(scopeKey);
    }
  }

  function makeJob(event: UnifiedMessageEvent, signal?: AbortSignal): ActorJob {
    const impulse = impulseFromEvent(event);
    // Preserve the stricter policy across debounce, steering and provider changes.
    if (ctx.get('cognitive')?.longTermMode !== 'full') impulse.meta = { ...impulse.meta, sessionOnly: true };
    const internalScope = internalScopeFor(scopeKeyOf(event), event, currentConfig());
    impulse.scopeKey = internalScope;
    if (event.mentionsAll === true) impulse.mentionsAll = true;
    return {
      id: impulse.id,
      scopeKey: internalScope,
      actorUid: event.senderId || 'unknown',
      impulse,
      ...(signal ? { signal } : {}),
    };
  }

  async function enqueueJob(
    job: ActorJob,
    event: UnifiedMessageEvent,
    inbound?: InboundMessage,
    onTurnStart?: () => void,
  ): Promise<TurnJobResult> {
    if (closed) throw new Error('turn runner closed');
    const entry: TurnBatchEntry = {
      impulse: job.impulse,
      event,
      platformScopeKey: scopeKeyOf(event),
      ...(inbound ? { inbound } : {}),
    };
    pending.set(job.id, entry);
    try {
      const result = await actor.submit(job, async (bucket) => {
        if (closed || bucket.signal.aborted) return;
        onTurnStart?.();
        const entries: TurnBatchEntry[] = [];
        const mergedJobs: ActorJob[] = [];
        for (const item of bucket.jobs) {
          const entry = pending.get(item.id);
          if (!entry) continue;
          pending.delete(item.id);
          mergedJobs.push(item);
          entries.push(entry);
        }
        const turnConfig = currentConfig();
        const wake = wakeConfigFor(turnConfig);
        // Prefixes and references must be interpreted against their own message.
        if (entries.some(({ event: itemEvent, impulse: item }) => itemEvent.replyToId
          || itemEvent.forwardIds?.length || requiresChatWakePrefix(item.chatType, wake)
          || matchCommandPrefix(wakeTextOf(item, wake.botUid), wake.wakePrefixes))) {
          for (const [index, item] of mergedJobs.entries()) {
            if (bucket.signal.aborted) break;
            const batch = mergeActorJobs([item])!;
            await runTurn(batch, [entries[index]!], bucket.signal, turnConfig, wake);
          }
        } else {
          const merged = mergeActorJobs(mergedJobs);
          if (merged) await runTurn(merged, entries, bucket.signal, turnConfig, wake);
        }
      });
      if (entry.outcome === 'committed' && result.status === 'aborted') {
        const { error: _error, ...completed } = result;
        return { ...completed, status: 'completed', outcome: 'committed' };
      }
      return entry.outcome ? { ...result, outcome: entry.outcome } : result;
    } finally {
      pending.delete(job.id);
    }
  }

  return {
    async submit(event, inbound, signal, onTurnStart): Promise<TurnJobResult> {
      const job = makeJob(event, signal ?? (onTurnStart ? new AbortController().signal : undefined));
      if (closed) throw new Error('turn runner closed');
      if (signal || onTurnStart) return enqueueJob(job, event, inbound, onTurnStart);
      const activeKey = actor.running(job.scopeKey);
      const prefix = `${job.scopeKey}:`;
      const targetActorUid = activeKey?.startsWith(prefix)
        ? activeKey.slice(prefix.length)
        : undefined;
      const wake = wakeConfigFor(currentConfig());
      if (targetActorUid && canSteer(event, inbound, wake)) {
        let nextRun: Promise<TurnJobResult> | undefined;
        const followup = (): Promise<TurnJobResult> => (nextRun ??= enqueueJob(job, event, inbound));
        const startedAt = now();
        const receipt = actor.steer({
          id: job.id,
          scopeKey: job.scopeKey,
          targetActorUid,
          senderId: job.actorUid,
          text: job.impulse.text,
          receivedAt: job.impulse.receivedAt,
          isAdmin: isAdmin(event),
          commit: async (activeSignal, inject) => {
            const { impulse, scopeKey } = job;
            const platformScopeKey = scopeKeyOf(event);
            const sameSender = job.actorUid === targetActorUid;
            const counters = governanceStateFor(event, platformScopeKey, now());
            if (!counters) return;
            const canInject = () => {
              if (activeSignal?.aborted || (!sameSender && !isAdmin(event))) return false;
              const liveWake = wakeConfigFor(currentConfig());
              if (requiresChatWakePrefix(event.chatType, liveWake) || matchCommandPrefix(event.text, liveWake.wakePrefixes)) return false;
              if (!scanSafety(impulse).allowed) return false;
              return evaluateGovernanceGate({
                impulse: { ...impulse, scopeKey: platformScopeKey },
                config: governanceConfigFor(event, platformScopeKey, liveWake),
                state: counters,
                isKnownUser: impulse.senderId ? knownUser(impulse.senderId, impulse.network) : undefined,
              }).route === 'allow';
            };
            if (!canInject() || await pipeline.runGuards(event) || !canInject()) return;
            const owner = activePersonas.get(scopeKey);
            const ledger = ctx.get('cognitive');
            if (!owner || !ledger) return;
            ingestAndEnrich(db, impulse, owner.memoryMode === 'persona' ? owner.personaId : undefined,
              [], ledger.longTermMode === 'full');
            inject(!sameSender);
          },
          followup: () => followup().then(() => undefined),
        });
        if (!await receipt.consumed) return followup();
        return {
          ids: [job.id],
          status: 'completed',
          startedAt,
          finishedAt: now(),
        };
      }
      return enqueueJob(job, event, inbound);
    },

    shutdown(): Promise<void> {
      shutdown ??= actor.shutdown().finally(() => {
        closed = true;
        for (const recordDetached of detachTraces) recordDetached();
        detachTraces.clear();
        pending.clear();
        activePersonas.clear();
        wakeStates.clear();
        for (const wait of emptyMentionWaits.values()) clearTimeout(wait.timer);
        emptyMentionWaits.clear();
      });
      return shutdown;
    },

    lastStablePrefix(scopeKey: ScopeKey): string | undefined {
      return stablePrefixes.get(scopeKey);
    },
  };
}
