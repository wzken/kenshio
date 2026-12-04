import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type {
  ActorJob,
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
  PersonaContext,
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
import { normalizeProactiveConfig } from '../contracts.ts';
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
import type { InboundEnricher } from '../runtime/media-ingest.ts';
import { createDeadline, raceWithSignal, timeoutOf } from './timeout.ts';
import type { TurnJobResult } from './contracts.ts';
import type { PipelineRuntimeConfig } from './reply-format.ts';

/**
 * v2 主线执行器：按 `graph.routePath('chat')` 依次跑 8 个节点。
 *
 * 单一写者：`atoms/links` 只由 Node 0（`ingestAndEnrich`）与 `EffectDispatcher` 写；
 * 控制面（斜杠 / waitSession）由 `PipelineService.handleControl` 在更外层消费，不进本图。
 */
export type TurnRunnerConfig = Partial<PipelineRuntimeConfig> & {
  wake?: WakeGateConfig;
  strangerPrivateDailyLimit?: number;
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
  /** 每轮读取的最新配置快照；生产装配用 pipeline.getConfig() 支持保存后热生效。 */
  getConfig?: () => TurnRunnerConfig;
  now?: () => number;
  log?: { info(message: string): void; warn(message: string, error?: unknown): void };
}

export interface TurnRunner {
  submit(event: UnifiedMessageEvent, inbound?: InboundMessage, signal?: AbortSignal): Promise<TurnJobResult>;
  shutdown(): Promise<void>;
  /** 最近一次编译出的稳定前缀（测试/自检用）。 */
  lastStablePrefix(scopeKey: ScopeKey): string | undefined;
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
  const { ctx, db, actor, effects, platform, pipeline, workingMemory, recall, personas, privacy } = options;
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
  function proactiveConfigFor(scopeKey: ScopeKey): ReturnType<typeof normalizeProactiveConfig> {
    const row = db
      .prepare('SELECT config_json FROM proactive_config WHERE scope_key = ?')
      .get(scopeKey) as { config_json: string } | undefined;
    if (!row) return normalizeProactiveConfig({});
    try {
      return normalizeProactiveConfig(JSON.parse(row.config_json));
    } catch {
      return normalizeProactiveConfig({});
    }
  }
  function suppressProactive(
    scopeKey: ScopeKey,
    at: number,
    cooldownMinutes: number,
  ): void {
    const config = proactiveConfigFor(scopeKey);
    const until = Math.max(
      config.suppressedUntil ?? 0,
      at + Math.max(0, Math.floor(cooldownMinutes)) * 60_000,
    );
    db.prepare(
      `INSERT INTO proactive_config (scope_key, config_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(scope_key) DO UPDATE
       SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
    ).run(scopeKey, JSON.stringify({ ...config, suppressedUntil: until }), at);
  }
  const personaResolver = createPersonaResolver({
    personas,
    ...(config.defaultPersonaId ? { defaultPersonaId: config.defaultPersonaId } : {}),
    ...(config.defaultPersonaName ? { defaultPersonaName: config.defaultPersonaName } : {}),
    ...(config.defaultPersonaBody ? { defaultPersonaBody: config.defaultPersonaBody } : {}),
    log: { info: (message: string) => log.info(message) },
  });
  const pending = new Map<string, TurnBatchEntry>();
  const activePersonas = new Map<ScopeKey, PersonaContext>();
  const wakeStates = new Map<ScopeKey, WakeGateState>();
  const emptyMentionWaits = new Map<string, EmptyMentionWait>();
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
    const rule = options.governance?.getRule(event.sessionId || sessionIdOfScope(scopeKey), event.chatType);
    const denied = rule && (!rule.enabled || rule.mode === 'deny') ? [scopeKey] : [];
    const strangerLimit = options.governance?.strangerPrivateDailyLimit ?? config.strangerPrivateDailyLimit;
    return {
      wakePrefixes: wake?.wakePrefixes,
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
  ): { sentThisMinute: number; privateMessagesToday: number } | undefined {
    const sessionId = event.sessionId || sessionIdOfScope(scopeKey);
    const senderId = event.senderId;
    if (options.governance?.counters) {
      try {
        const counters = options.governance.counters({ sessionId, scopeKey, ...(senderId ? { senderId } : {}), now: at });
        if (!Number.isFinite(counters.sentThisMinute) || !Number.isFinite(counters.privateMessagesToday)) {
          throw new Error('invalid governance counters');
        }
        return {
          sentThisMinute: Math.max(0, Math.floor(counters.sentThisMinute)),
          privateMessagesToday: Math.max(0, Math.floor(counters.privateMessagesToday)),
        };
      } catch (err) {
        log.warn('读取治理计数失败，拦截本次请求', err);
        return undefined;
      }
    }
    const stamps = (localRateWindows.get(sessionId) ?? []).filter((stamp) => at - stamp < 60_000);
    localRateWindows.set(sessionId, stamps);
    const daily = senderId ? localPrivateDaily.get(`${scopeKey.split(':', 1)[0]}:private:${senderId}`) : undefined;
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
    const sessionId = event.sessionId || sessionIdOfScope(scopeKey);
    const stamps = (localRateWindows.get(sessionId) ?? []).filter((stamp) => at - stamp < 60_000);
    stamps.push(at);
    localRateWindows.set(sessionId, stamps);
    const senderId = event.senderId;
    if (!senderId || event.chatType !== 'private') return;
    const day = utcDayOf(at);
    const dailyKey = `${scopeKey.split(':', 1)[0]}:private:${senderId}`;
    const current = localPrivateDaily.get(dailyKey);
    localPrivateDaily.set(dailyKey, {
      day,
      count: current && current.day === day ? current.count + 1 : 1,
    });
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
    if (!text.trim()) return;
    const reviewed = reviewOutboundText(text);
    const receipt = await platform.deliver({ scopeKey, ...replyRoute(event), content: { text: reviewed.text }, signal });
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
    let personaContext: PersonaContext | undefined;
    const seenEntries: TurnBatchEntry[] = [];
    let inboundPersisted = false;
    let inboundSuppressed = false;
    const persistInbound = () => {
      if (inboundPersisted || inboundSuppressed || seenEntries.length === 0) return;
      // Before a turn rule selects a persona, the current binding owns the observed input.
      const owner = personaContext ?? personaContextOf(personas.get(personaResolver.resolve({
        scopeKey,
        sessionId: sessionIdFor(scopeKey, event, turnConfig),
      }))!);
      const write = db.transaction(() => {
        for (const entry of seenEntries) {
          ingestAndEnrich(db, entry.impulse, owner.memoryMode === 'persona' ? owner.personaId : undefined);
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
      persistInbound();
      for (const entry of entries) entry.outcome = result;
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
        // 真人消息进入反馈窗：先识别“闭嘴”类 hush；命中后写冷静期且绝不奖励为 replied。
        if (item.kind === 'message' && item.skipMemory !== true) {
          let hushed = false;
          try {
            const proactiveConfig = proactiveConfigFor(platformScopeKey);
            const hush = proactiveConfig.hush;
            const body = String(item.text ?? '').trim();
            if (
              options.feedback &&
              entry.event.synthetic !== true &&
              hush?.enabled === true &&
              body.length > 0 &&
              body.length <= (hush.maxMessageChars ?? 24)
            ) {
              const normalized = body.toLowerCase();
              const matched = (hush.keywords ?? []).some((keyword) =>
                normalized.includes(keyword.toLowerCase()),
              );
              if (matched) {
                const updated = options.feedback.recordHush(
                  platformScopeKey,
                  item.receivedAt,
                  Math.max(30, hush.windowSec ?? 180) * 1_000,
                );
                if (updated > 0) {
                  suppressProactive(platformScopeKey, item.receivedAt, hush.cooldownMinutes ?? 180);
                  hushed = true;
                }
              }
            }
            if (!hushed) options.feedback?.recordHumanReply(platformScopeKey, item.receivedAt);
          } catch (err) {
            log.warn('处理主动回复反馈失败（忽略）', err);
          }
        }
        await dispatchParallel('bot/message-observe', entry.event, signal);
      }

      // ---- Node 2: wake_or_pulse_gate ----
      if (abortTurn()) return;
      enterNode('wake_or_pulse_gate');
      const platformEvent: UnifiedMessageEvent = { ...event, scopeKey: platformScopeKey };
      const platformImpulse: UnifiedImpulse = { ...impulse, scopeKey: platformScopeKey };
      // Cron agent jobs arrive through ingress as trusted synthetic messages, unlike WebChat input.
      const scheduled = platformEvent.synthetic === true && platformEvent.senderId === 'ext-cron'
        && typeof (platformEvent.raw as { __cronJobId?: unknown } | undefined)?.__cronJobId === 'string';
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
            noteGovernanceTrigger(platformEvent, platformScopeKey, impulse.receivedAt);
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
      // 门控读取真实运行时计数（治理服务快照 / 本地计数），只读不写：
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
      noteGovernanceTrigger(platformEvent, platformScopeKey, impulse.receivedAt);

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
        ctx.emit('turn/started', { event, scopeKey });
      } catch (err) {
        log.warn('turn/started 监听器失败（忽略）', err);
      }

      if (abortTurn()) return;
      const enrichedByAtom = new Map<UnifiedImpulse, string>();
      for (const { impulse: item, inbound } of entries) {
        if (!options.enricher || !inbound?.media.length) continue;
        try {
          const enriched = await options.enricher.ingest({
            inbound, impulse: item, visibility: visibilityOfChat(item.chatType), signal,
          });
          if (enriched.enrichedText) enrichedByAtom.set(item, enriched.enrichedText);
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
      const enrichedText = [...entries.map(({ impulse: item }) => item.enrichedText), referenceText]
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
      // decider（ext-session-rules 等）显式指定的人格优先；否则走会话绑定/默认人格。
      personaId = personaResolver.resolve({
        scopeKey,
        sessionId: sessionIdFor(scopeKey, event, turnConfig),
        ...(req.decision.personaId ? { preferredId: req.decision.personaId } : {}),
      });
      const persona = personas.get(personaId);
      if (!persona) throw new Error('turn persona unavailable');
      personaContext = personaContextOf(persona);
      turnPersonaContexts.set(event, personaContext);
      activePersonas.set(scopeKey, personaContext);
      persistInbound();
      req.decision.allowedTools = restrictPersonaTools(persona, req.decision.allowedTools);
      if (req.decision.allowedTools) turnToolCeilings.set(event, Object.freeze([...req.decision.allowedTools]));
      const selected = pipeline.selectTools(event, req.decision, isAdmin(event));
      req.tools = selected.tools;
      // 上下文钩子需要看到本轮真实工具清单，才能只在搜索工具实际入选时注入分工提示。
      await dispatchParallel('bot/prepare-context', req, signal);
      if (abortTurn()) return;
      const queryEmbedding = await queryEmbeddingForRecall(impulse.text, signal);
      if (abortTurn()) return;
      const recalled = recall.recall({
        scopeKey,
        viewer,
        personaContext,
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
        nativeTools,
        ...(memeDigest ? { memeDigest } : {}),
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
      const reasonEvent: UnifiedMessageEvent = turnConfig.alsoUseInResponse === true && event.onProgress
        ? {
            ...event,
            onProgress: (progress) => {
              // Text deltas are unreviewed model output. When outbound review is enabled,
              // wait for the final after-LLM review and publish the safe result once.
              if (progress.kind === 'delta') return;
              // Reasoning arrives in fragments. Review the complete text so a blocked word
              // split across chunks cannot pass one chunk at a time.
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
            },
          }
        : event;
      const reasonStartedAt = now();
      const reason = await runReasonLoop({
        llm: llmWithCaller(options.llm, callerIdOf(impulse)),
        pipeline,
        event: reasonEvent,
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
      if (finalContent === null) {
        if (abortTurn()) return;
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
      if (abortTurn()) return;
      const ok = outcomes.every((item) => item.ok);
      if (!ok) {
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
      turnPersonaContexts.delete(event);
      turnToolCeilings.delete(event);
      if (personaContext && activePersonas.get(scopeKey) === personaContext) activePersonas.delete(scopeKey);
    }
  }

  function makeJob(event: UnifiedMessageEvent, signal?: AbortSignal): ActorJob {
    const impulse = impulseFromEvent(event);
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
        if (bucket.signal.aborted) return;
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
        // Prefixed messages keep their own body and cannot wake unrelated messages in the batch.
        if (entries.some(({ impulse: item }) => requiresChatWakePrefix(item.chatType, wake)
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
      return entry.outcome ? { ...result, outcome: entry.outcome } : result;
    } finally {
      pending.delete(job.id);
    }
  }

  return {
    async submit(event, inbound, signal): Promise<TurnJobResult> {
      const job = makeJob(event, signal);
      if (closed) throw new Error('turn runner closed');
      if (signal) return enqueueJob(job, event, inbound);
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
            if (!owner) return;
            ingestAndEnrich(db, impulse, owner.memoryMode === 'persona' ? owner.personaId : undefined);
            inject(!sameSender);
            noteGovernanceTrigger(event, platformScopeKey, now());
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

    async shutdown(): Promise<void> {
      closed = true;
      pending.clear();
      wakeStates.clear();
      try {
        await actor.flush();
      } finally {
        for (const wait of emptyMentionWaits.values()) clearTimeout(wait.timer);
        emptyMentionWaits.clear();
      }
    },

    lastStablePrefix(scopeKey: ScopeKey): string | undefined {
      return stablePrefixes.get(scopeKey);
    },
  };
}
