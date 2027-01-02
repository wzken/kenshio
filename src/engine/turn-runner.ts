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
  ReplyContent,
  ScopeKey,
  TurnMeta,
  TurnTraceRecord,
  UnifiedImpulse,
  UnifiedMessageEvent,
} from '../contracts.ts';
import { mergeActorJobs, type ControlledSteerScheduler, type MergedActorBatch, type SteerRequest } from './actor.ts';
import { ingestAndEnrich } from './graph.ts';
import { actionIdentity, beginActionTurn, turnActionPolicies } from './action-receipts.ts';
import { createTurnAwareness, isActionInquiry, reminderAllowed, reminderReceipts } from './turn-awareness.ts';
import { invalidateRecordedSource, needsCleanWindow, settleInputs, withheldMessage, type SourceHold } from '../ledger/turn-continuity.ts';
import { composeTurnReply } from './turn-reply.ts';
import { turnMemePermitted } from './builtin-tools.ts';
import { compileTurnMemory } from './turn-memory.ts';
import { isBoundaryRequest, recordCheckpoint, runBoundaryRequest } from './conversation-boundary.ts';
import { completeReminder } from './reminder-control.ts';
import { batchTemporaryIntent, resolveTemporaryIntent, temporaryIntentSource } from './temporary-intent.ts';
import { evaluateGovernanceGate, type GovernanceGateConfig } from './nodes/governance-gate.ts';
import { evaluateSafetyGate, type SafetyScanImpulse } from './nodes/safety-gate.ts';
import { evaluateWakeGate, groupFeedbackText, wakeTextOf, type WakeGateConfig, type WakeGateState } from './nodes/wake-gate.ts';
import { directedHush } from './proactive/feedback.ts';
import {
  outboundTextOf,
  replaceOutboundContent,
  replacementForBlockedOutbound,
} from './outbound-safety.ts';
import { matchChatWakePrefix, matchCommandPrefix } from './wake-prefix.ts';
import { runReasonLoop } from './reason-loop.ts';
import { boundOrDefaultPersona, createPersonaResolver, DEFAULT_PERSONA_NAME, personaContextOf, turnPersonaContexts, turnInputIds, turnToolCeilings } from './persona-resolve.ts';
import { restrictPersonaTools } from './persona-tool-policy.ts';
import { expandMessageReferences, type ReferenceLimits } from './reference-context.ts';
import { recordFinish, traceImpulse } from './turn-trace.ts';
import { impulseFromEvent, networkOfPlatform, scopeKeyOf, sessionIdOfScope, viewerOf, visibilityOfChat } from './scope.ts';
import { parseScopeKey } from '../ledger/scope-key.ts';
import { estimateTextTokens } from './token-estimate.ts';
import { beginQualitySample, finishQualitySample, type QualityTicket } from '../ledger/quality.ts';
import { isDialogControl, isIndirectDialogCandidate, runMemoryDialog } from './memory-dialog.ts';
import { isLinkedDialog } from './linked-dialog.ts';
import { directPrivateAuthor, personalMemoryOwner } from './personal-memory-owner.ts';
import { isSocialControl, runSocialControl } from './social-control.ts';
import { createSocialRoom, groupAddress, socialTarget } from './social-room.ts';
import { participate } from './social-participation.ts';
import { sameTaskFollowup, socialRoute } from './social-routing.ts';
import type { InboundEnricher } from '../runtime/media-ingest.ts';
import { createDeadline, raceWithSignal } from './timeout.ts';
import { turnInputObserved, type TurnJobResult, type SourceInvalidation } from './contracts.ts';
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
  timezone?: () => string | undefined;
  now?: () => number;
  log?: { info(message: string): void; warn(message: string, error?: unknown): void };
}

export interface TurnRunner {
  invalidateSource?(source: SourceInvalidation): boolean;
  submit(event: UnifiedMessageEvent, inbound?: InboundMessage, signal?: AbortSignal, onTurnStart?: () => void): Promise<TurnJobResult>;
  shutdown(): Promise<void>;
  /** 最近一次编译出的稳定前缀（测试/自检用）。 */
  lastStablePrefix(scopeKey: ScopeKey): string | undefined;
}

export interface TurnBatchEntry {
  withdrawn?: 'recalled' | 'edited';
  interrupt?: AbortController;
  impulse: UnifiedImpulse;
  event: UnifiedMessageEvent;
  platformScopeKey: ScopeKey;
  /** A configuration reload while queued must never turn a code into chat. */
  controlText?: string;
  reminderControl?: boolean;
  socialControl?: 'candidate' | 'misplaced';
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

/** Isolation is broader than authorization: a pasted code or a missing mandatory
 * prefix must stay local, even if the rule changes before the action commits. */
function matchesGroupControl(impulse: UnifiedImpulse, wake: WakeGateConfig, botUid: string | undefined, expected: string): boolean {
  const text = wakeTextOf(impulse, botUid ?? wake.botUid).trim();
  const match = matchChatWakePrefix(text, wake.wakePrefixes, wake.chatWakePrefix);
  return match.matched ? match.strippedText === expected : !requiresChatWakePrefix('group', wake) && text === expected;
}

/** Match only transport addressing understood by the wake gate, never hook-added text. */
function dialogControlText(impulse: UnifiedImpulse, wake: WakeGateConfig, botUid?: string): string | undefined {
  const text = wakeTextOf(impulse, botUid ?? wake.botUid).trim();
  const match = matchChatWakePrefix(text, wake.wakePrefixes, wake.chatWakePrefix);
  const control = (line: string) => isDialogControl({ ...impulse, text: line })
    || (impulse.kind === 'message' && (impulse.chatType === 'private' || impulse.isAtBot)
      && (isBoundaryRequest(line) || isActionInquiry(line)))
    || (impulse.kind === 'message' && isSocialControl(line, wake.personaName) && ((impulse.chatType === 'group' && impulse.isAtBot)
      || /确认相处/u.test(line)));
  if (match.matched && control(match.strippedText)) return match.strippedText;
  if (control(text)) return text;
  // A textual name before a pasted confirmation is not a platform mention.
  // Isolate it when queuing, without turning the name into authority to approve.
  if (impulse.chatType === 'group') {
    const pasted = /^(?:[^\r\n]{1,64}?[\s，,：:、!！?？~～。]+)((?:确认(?:恢复)?(?:相处|记忆|关心)|confirm memory)\s*[0-9a-f]{6,8})[。.!！]?$/iu.exec(text);
    if (pasted) return pasted[1];
  }
}

function canSteer(event: UnifiedMessageEvent, inbound: InboundMessage | undefined, wake: WakeGateConfig): boolean {
  const text = event.text.trim();
  if (requiresChatWakePrefix(event.chatType, wake) || (event.chatType === 'group' && !event.isAtBot && !event.isReplyToBot)
    || !event.senderId || !text || matchCommandPrefix(text, wake.wakePrefixes)
    || event.synthetic || event.skipMemory || event.observeOnly || (wake.ignoreAtAll === true && event.mentionsAll)) return false;
  if (
    event.images?.length ||
    event.audios?.length ||
    event.files?.length ||
    inbound?.media.length ||
    event.replyToId ||
    event.forwarded || event.forwardIds?.length ||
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
  const activeInputs = new Map<ScopeKey, { ids: string[]; interrupt: AbortController; threadId?: string }>();
  const social = createSocialRoom(db);
  const awareness = createTurnAwareness(ctx, db, now);
  const activeGroup = new Map<ScopeKey, { event: UnifiedMessageEvent; managed: boolean }>();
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

  function emptyMentionWaitKey(scopeKey: ScopeKey, senderId: string, threadId?: string): string {
    return JSON.stringify([scopeKey, senderId, threadId]);
  }

  function clearEmptyMentionWait(key: string): void {
    const wait = emptyMentionWaits.get(key);
    if (!wait) return;
    clearTimeout(wait.timer);
    emptyMentionWaits.delete(key);
  }

  function armEmptyMentionWait(scopeKey: ScopeKey, senderId: string, at: number, threadId?: string): void {
    const key = emptyMentionWaitKey(scopeKey, senderId, threadId);
    clearEmptyMentionWait(key);
    const timer = setTimeout(() => {
      const current = emptyMentionWaits.get(key);
      if (current?.timer === timer) emptyMentionWaits.delete(key);
    }, EMPTY_MENTION_WAIT_MS);
    timer.unref?.();
    emptyMentionWaits.set(key, { timer, expiresAt: at + EMPTY_MENTION_WAIT_MS });
  }

  function consumeEmptyMentionWait(scopeKey: ScopeKey, senderId: string, at: number, threadId?: string): boolean {
    const key = emptyMentionWaitKey(scopeKey, senderId, threadId);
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

  function wakeConfigFor(turnConfig: TurnRunnerConfig, scopeKey?: ScopeKey): WakeGateConfig {
    const base = config.wake ?? {};
    const liveWords = (turnConfig.wakeWords ?? []).map((word) => String(word ?? '').trim()).filter(Boolean);
    const staticWords = (base.wakeWords ?? []).map((word) => String(word ?? '').trim()).filter(Boolean);
    const wakeWords = liveWords.length ? liveWords : staticWords;
    let personaName: string | undefined;
    if (scopeKey?.split(':')[1] === 'group') {
      // Read-only before wake. Do not create a default persona or run rules
      // before the normal governance gate. Explicit keywords take precedence
      // for wake, but an already addressed control may still include the name.
      const people = ctx.get('cognitive')?.personas;
      const active = people && boundOrDefaultPersona(people, scopeKey);
      personaName = active?.name ?? config.defaultPersonaName ?? DEFAULT_PERSONA_NAME;
    }
    return {
      ...base,
      wakePrefixes: turnConfig.wakePrefixes ?? base.wakePrefixes,
      chatWakePrefix: turnConfig.chatWakePrefix ?? base.chatWakePrefix,
      privateWakePrefixRequired: turnConfig.privateWakePrefixRequired ?? base.privateWakePrefixRequired,
      wakeWords,
      personaName,
      ignoreAtAll: turnConfig.ignoreAtAll ?? base.ignoreAtAll ?? true,
      ...(turnConfig.cooldownMs !== undefined ? { cooldownMs: Math.max(0, turnConfig.cooldownMs) } : {}),
    };
  }

  function classifyControl(event: UnifiedMessageEvent, impulse: UnifiedImpulse, wake: WakeGateConfig) {
    const local = dialogControlText(impulse, wake, event.botUid);
    if (local !== undefined && !isIndirectDialogCandidate(local)) return { text: local, reminder: false };
    const owner = ctx.get('reminderDialog');
    if (owner && impulse.kind === 'message' && !event.forwarded && !event.synthetic
      && (event.chatType === 'private' || event.isAtBot || event.isReplyToBot)) {
      const raw = wakeTextOf(impulse, event.botUid ?? wake.botUid).trim();
      const text = matchChatWakePrefix(raw, wake.wakePrefixes, wake.chatWakePrefix).strippedText;
      if (owner.candidate(event, text, now())) return { text, reminder: true };
    }
    return { text: local, reminder: false };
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

  function invalidateSource(notice: SourceInvalidation): boolean {
    const { platform: adapter, scopeKey, messageId, senderId, threadId, kind } = notice;
    const scope = parseScopeKey(scopeKey);
    if (closed || !scope || !/^(?:telegram|onebot)(?:-[a-z][a-z0-9_]{0,23})?$/.test(adapter)
      || networkOfPlatform(adapter) !== scope.network || !messageId?.trim() || !senderId?.trim()
      || (kind !== 'edit' && kind !== 'recall') || (kind === 'edit') !== adapter.startsWith('telegram')
      || (scope.chatType === 'private' && scope.targetId !== senderId)) return false;
    const keys = [scopeKey];
    if (scope.chatType === 'group') keys.push(`${scopeKey}:${safeScopePart(senderId)}` as ScopeKey);
    let changed = ctx.get('reminderDialog')?.invalidate?.(notice) === true;
    awareness.invalidate(notice);
    for (const entry of pending.values()) {
      if (entry.platformScopeKey !== scopeKey || entry.event.platform !== adapter || entry.event.threadId !== threadId
        || entry.event.senderId !== senderId || entry.event.messageId !== messageId || entry.event.synthetic) continue;
      entry.withdrawn = kind === 'edit' ? 'edited' : 'recalled';
      entry.interrupt?.abort();
      changed = true;
    }
    const privacy = ctx.get('cognitive')?.privacy;
    if (!privacy) return changed;
    for (const key of keys) {
      if (!invalidateRecordedSource(db, privacy, key, notice)) continue;
      changed = true;
      // A compiled prompt may already contain a quote, an earlier turn or a
      // derived fact. Do not deliver a generation based on invalid evidence.
      const active = activeInputs.get(key);
      if (active && active.threadId === threadId) active.interrupt.abort();
    }
    return changed;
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
    if (turnConfig.alsoUseInResponse === false) return { text, blocked: false };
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
    if (turnConfig.alsoUseInResponse === false) return { content, blocked: false };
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
    const interrupt = new AbortController();
    if (entries.some(entry => entry.withdrawn)) return;
    for (const entry of entries) entry.interrupt = interrupt;
    signal = AbortSignal.any([signal, interrupt.signal]);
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
    // Decide from the original transport text. A context hook must not turn a
    // normal request into a confirmation or merge a code into a different turn.
    const originalText = impulse.text;
    // The wake gate and governance may promote a continuation to addressed
    // chat. They cannot grant permission to set or cancel a preference.
    const intentEvent = entries.length === 1 ? { ...leadEntry.event, text: originalText } : undefined;
    let withheldQuote = false;
    for (const entry of entries) {
      const withheld = [entry.event.replyToId, entry.event.quoted?.messageId].some(id => id && (
        withheldMessage(db, scopeKey, event.platform, id)
        || (scopeKey !== platformScopeKey && withheldMessage(db, platformScopeKey, event.platform, id))));
      if (!withheld) continue;
      // Preserve the fact that this is a quote, never turn it into direct consent.
      entry.impulse.quoted = {};
      entry.event.quoted = {};
      if (entry === leadEntry) { withheldQuote = true; event.quoted = {}; impulse.quoted = {}; }
    }
    const classification = classifyControl(event, impulse, wakeConfig);
    const controlText = classification.text;
    const reminder = classification.reminder || !!leadEntry.reminderControl;
    const boundary = [controlText, leadEntry.controlText].some(line => line !== undefined && isBoundaryRequest(line));
    const inquiry = [controlText, leadEntry.controlText].some(line => line !== undefined && isActionInquiry(line));
    const local = reminder || boundary || inquiry;
    const control = controlText !== undefined || leadEntry.controlText !== undefined;
    const socialControl = controlText !== undefined && isSocialControl(controlText, wakeConfig.personaName);
    const managed = event.chatType === 'group' && !event.synthetic && social.mode(platformScopeKey) !== undefined;
    const target = managed ? socialTarget(event) : undefined;
    const indirect = !local && controlText !== undefined && isIndirectDialogCandidate(controlText);
    // Keep the same event identity for /stop and adapter acknowledgements, but
    // don't hand raw control text or transport payloads to passive subscribers.
    const lifecycleEvent: UnifiedMessageEvent = control && !indirect ? {
      platform: event.platform, chatType: event.chatType, sessionId: event.sessionId, scopeKey,
      groupId: event.groupId, threadId: event.threadId, messageId: event.messageId,
      senderId: event.senderId, senderName: event.senderName, botUid: event.botUid,
      isAtBot: event.isAtBot, isReplyToBot: event.isReplyToBot, synthetic: event.synthetic,
      humanInput: event.humanInput, skipMemory: true, text: '', reply: event.reply,
    } : event;
    let privateControl = control;
    try {
      db.prepare(
        `INSERT INTO turn_traces (
           id, impulse_id, scope_key, route, node_path, segment_tokens,
           prompt_tokens, completion_tokens, cached_tokens, recall_debug,
           gate_decisions, effects, impulse_json, persona_id, parameters_json,
           outcome, error, started_at, finished_at
         ) VALUES (?, ?, ?, 'chat', '[]', '[]', 0, 0, 0, NULL, '[]', '[]', ?, NULL, '{}', 'running', NULL, ?, 0)`,
      ).run(traceId, impulse.id, scopeKey, JSON.stringify(traceImpulse(impulse, control)), startedAt);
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
    let socialAttempt = false;
    const trace = (): Omit<TurnTraceRecord, 'outcome' | 'finishedAt' | 'error'> => ({
      id: traceId,
      impulseId: impulse.id,
      scopeKey,
      route: socialAttempt ? 'pulse' : nodePath.includes('observe_branch') ? 'observe' : 'chat',
      nodePath: [...nodePath] as TurnTraceRecord['nodePath'],
      segmentTokens: segmentTokens,
      promptTokens: usage?.promptTokens ?? 0,
      completionTokens: usage?.completionTokens ?? 0,
      cachedTokens: usage?.cachedTokens ?? 0,
      ...(recallDebug ? { recallDebug } : {}),
      gateDecisions: [...gates],
      effects: outcomes.map((item) => ({ type: item.effect.type, ok: item.ok })),
      impulse: traceImpulse(impulse, privateControl),
      personaId,
      parameters: {
        chatType: impulse.chatType,
        network: impulse.network,
        callerId: usage?.callerId ?? (socialAttempt ? 'social' : callerId),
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
    const heldIds: string[] = [];
    let sourceHold: SourceHold | undefined;
    let linkedStillAllowed: (() => boolean) | undefined;
    let reportMode: 'react' | 'meme' | 'silent' | 'generation' | undefined;
    let endActionTurn: (() => void) | undefined;
    let inboundPersisted = false;
    // An ignored mass notification is not a new task, a response to the bot,
    // or working-memory context for the next unrelated turn.
    const ignoredBroadcast = wakeConfig.ignoreAtAll !== false && impulse.mentionsAll === true;
    let inboundSuppressed = control || ignoredBroadcast;
    let sample: { ticket: QualityTicket; recallMs?: number; estimatedTokens: number; hitSeqs: number[] } | undefined;
    const persistInbound = (pendingModel = false) => {
      if (inboundPersisted || inboundSuppressed || seenEntries.length === 0) return;
      // Before a turn rule selects a persona, the current binding owns the observed input.
      const owner = personaContext ?? personaContextOf(personas.get(personaResolver.resolve({ scopeKey }))!);
      const write = db.transaction(() => {
        for (const entry of seenEntries) {
          const item = entry.impulse;
          const hold = entry.withdrawn ?? sourceHold ?? (pendingModel && item.meta?.origin === 'inbound' ? 'pending' : undefined);
          const stored = ingestAndEnrich(db, hold ? { ...item, meta: { ...item.meta, modelUse: hold } } : item,
            owner.memoryMode === 'persona' ? owner.personaId : undefined,
            mediaByAtom.get(entry.impulse), cognitive.longTermMode === 'full');
          if (hold === 'pending' && stored.persisted) heldIds.push(item.id);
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
      settleInputs(db, scopeKey, heldIds, sourceHold);
      if (personaContext && !privateControl && !scheduled && !sourceHold && !signal.aborted && entries.length === 1
        && platformScopeKey === scopeKey && heldIds.length === 1 && heldIds[0] === impulse.id
        && (reportMode || outcomes.length || endActionTurn) && !gates.some(g => g.reason === 'sensitive_word_outbound')) {
        awareness.remember({ event, impulse, personaContext, outcome: outcomes[0], sourceId: impulse.id, mode: reportMode,
          content: typeof committedContent === 'object' ? committedContent : undefined });
      }
      if (result === 'committed' && committedContent && personaContext && !privateControl && !sourceHold && !scheduled
        && !impulse.skipMemory && !signal.aborted && heldIds.length && outcomes.some(o => o.ok && o.atomIds.length)
        && !gates.some(gate => gate.reason === 'sensitive_word_outbound')) {
        try {
          if (cognitive.longTermMode === 'full' && entries.length === 1 && heldIds.length === 1 && heldIds[0] === impulse.id
            && scopeKey === platformScopeKey && !event.synthetic && !event.forwarded && !event.forwardIds?.length
            && event.messageId && event.messageId === impulse.messageId && originalText === leadEntry.event.text.trim()
            && event.text === impulse.text && event.text === leadEntry.impulse.text && event.senderId === impulse.senderId) {
            const intent = intentEvent && temporaryIntentSource(intentEvent, personaContext);
            const direct = directPrivateAuthor({ db, cognitive, event, impulse, personaContext, signal, now: startedAt });
            if (direct || intent) db.prepare(`UPDATE atoms SET meta=json_patch(meta,?) WHERE id=? AND scope_key=?
              AND kind='utterance' AND author_id=? AND adapter_id=? AND message_id=? AND json_valid(meta)
              AND json_type(meta,'$.modelUse') IS NULL AND json_type(meta,'$.sessionOnly') IS NULL`)
              .run(JSON.stringify({ ...intent, ...(direct ? { turnPersona: personaContext.personaId } : {}) }),
                impulse.id, scopeKey, impulse.senderId, event.platform, event.messageId);
          }
          recordCheckpoint(db, impulse, personaContext, heldIds, outcomes.flatMap(o => o.atomIds));
        } catch { log.warn('未能保存本轮会话检查点，已送达的回复不会重发'); }
      }
      for (const entry of entries) entry.outcome = result;
      recordFinish(db, log, now, base, result, error);
      if (sample && result === 'committed' && committedContent && cognitive.longTermMode === 'full') {
        const finishedAt = now();
        finishQualitySample(db, sample.ticket, { kind: 'chat', traceId, finishedAt, latencyMs: finishedAt - startedAt,
          estimatedTokens: sample.estimatedTokens, hitSeqs: sample.hitSeqs, recallMs: sample.recallMs });
      }
      detachTraces.delete(recordDetached);
      if (!turnStarted) return;
      turnStarted = false;
      try {
        ctx.emit('turn/completed', {
          event: lifecycleEvent,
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
    const recordDetached = () => recordFinish(db, log, now, trace(), 'aborted', 'shutdown_grace_exceeded');
    detachTraces.add(recordDetached);

    const directed = managed && !control && entries.length === 1 && scopeKey === platformScopeKey
      && groupAddress(leadEntry.event, platformScopeKey)
      ? groupFeedbackText(leadEntry.event, leadEntry.impulse, wakeConfig) : undefined;
    const notifyInput = (entry: TurnBatchEntry, body?: string) => {
      const item = entry.impulse;
      try {
        ctx.emit(turnInputObserved, {
          kind: item.kind, scopeKey: platformScopeKey, receivedAt: item.receivedAt,
          skipMemory: item.skipMemory, text: body ?? entry.event.text,
          ...(item.meta?.socialTarget !== undefined ? { directed: body !== undefined } : {}),
        }, entry.event.synthetic === true);
      } catch (err) {
        log.warn('回合输入监听器失败（忽略）', err);
      }
    };
    const observeInput = async (entry: TurnBatchEntry) => {
      // A directed request may change the entire group's cooldown. Wait for
      // identity, governance, registered guards and safety before applying it.
      if (directed === undefined) notifyInput(entry);
      await dispatchParallel('bot/message-observe', entry.event, signal);
    };
    const consumedByWaiter = () => {
      if (!pipeline.consumePendingWaiter?.(event)) return false;
      finish(trace(), 'blocked', 'wait_next_reply');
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
        // Consent controls are not positive replies or passive observation events.
        if (!control && !ignoredBroadcast) await observeInput(entry);
      }

      // ---- Node 2: wake_or_pulse_gate ----
      if (abortTurn()) return;
      enterNode('wake_or_pulse_gate');
      const platformEvent: UnifiedMessageEvent = { ...event, scopeKey: platformScopeKey };
      const platformImpulse: UnifiedImpulse = { ...impulse, scopeKey: platformScopeKey };
      let wake = evaluateWakeGate({
        impulse: scheduled ? { ...platformImpulse, kind: 'scheduled' } : platformImpulse,
        // Explicit personal controls work without a chat prefix. An ambiguous
        // time reply may fall through to chat, so it must still wake normally.
        config: controlText !== undefined && !indirect && !local && impulse.chatType === 'private'
          ? { ...wakeConfig, privateWakePrefixRequired: false } : wakeConfig,
        state: wakeStateOf(platformScopeKey),
      });
      const rawText = impulse.text;
      // A forward or a reply to another member isn't a direct call. Explicit
      // keywords still take precedence in rooms using the legacy trigger mode.
      if (wake.route === 'chat' && (wake.reason === 'same_sender_window'
        || (wake.reason === 'wake_word' && !wakeConfig.wakeWords?.length))
        && (event.forwarded || event.forwardIds?.length || socialTarget(event) === 'other')) {
        wake = { route: 'observe', reason: 'addressed_elsewhere' };
      }
      if (managed && wake.route === 'chat' && (target === 'other' || wake.reason === 'same_sender_window')) {
        wake = { route: 'observe', reason: target === 'other' ? 'addressed_elsewhere' : 'unwoken_group_observe' };
      }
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
            const needReply = turnConfig.emptyMentionWaitingNeedReply === true;
            const reviewedPrompt = needReply ? reviewOutboundText(EMPTY_MENTION_WAIT_PROMPT) : undefined;
            if (reviewedPrompt?.blocked) {
              gates.push({ node: 'safety_gate', allowed: false, reason: 'sensitive_word_outbound' });
              enterNode('halt');
              finish(trace(), 'blocked', 'sensitive_word_outbound');
              return;
            }
            armEmptyMentionWait(platformScopeKey, impulse.senderId, impulse.receivedAt, event.threadId);
            gates.push({
              node: 'wake_or_pulse_gate',
              allowed: false,
              reason: wake.reason,
              detail: { waitMs: EMPTY_MENTION_WAIT_MS, needReply },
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
        if (intentEvent) intentEvent.text = wake.strippedText;
      }
      if (
        (wake.route === 'chat' || wake.route === 'observe')
        && turnConfig.emptyMentionWaiting !== false
        && impulse.kind === 'message'
        && event.chatType === 'group'
        && impulse.senderId
        && !control && !event.forwarded && !event.forwardIds?.length && !event.mentionsAll
        && (event.isAtBot || event.isReplyToBot || (!event.replyToId && !event.quoted && socialTarget(event) !== 'other'))
        && impulse.observeOnly !== true
        && (event.synthetic !== true || event.humanInput === true)
        && !isEmptyMentionPayload(entries, impulse, wakeConfig)
        && consumeEmptyMentionWait(platformScopeKey, impulse.senderId, impulse.receivedAt, event.threadId)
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
        inboundSuppressed ||= wake.reason === 'empty_chat_wake_prefix' || wake.reason === 'chat_wake_prefix_required';
        enterNode('halt');
        finish(trace(), 'blocked', wake.reason);
        return;
      }
      if (wake.route === 'observe') {
        if (control) {
          enterNode('observe_branch');
          finish(trace(), 'observed', wake.reason);
          return;
        }
        persistInbound(managed && target === 'open');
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
        if (managed && target === 'open' && entries.length === 1 && scopeKey === platformScopeKey
          && wake.reason === 'unwoken_group_observe' && impulse.text === leadEntry.event.text.trim()) {
          // The registered guard charges at most once. Subsequent checks use
          // the same pre-charge counters but re-read rules and identity policy.
          const state = governanceStateFor(platformEvent, platformScopeKey, now());
          const canParticipate = () => {
            const live = currentConfig();
            const cfg = wakeConfigFor(live, scopeKey);
            const check = evaluateWakeGate({ impulse: platformImpulse, config: cfg, state: wakeStateOf(platformScopeKey) });
            return !closed && !signal.aborted && !live.uniqueSession && !!state
              && options.governance.permitsGroupInteraction?.(platformEvent) === true
              && (check.reason === 'unwoken_group_observe' || check.reason === 'same_sender_window')
              && !requiresChatWakePrefix('group', cfg)
              && evaluateGovernanceGate({ impulse: platformImpulse, config: governanceConfigFor(platformEvent, platformScopeKey, cfg), state }).route === 'allow';
          };
          const resolvePersona = (preferredId?: string) => personaResolver.resolve({ scopeKey, preferredId });
          personaId = resolvePersona();
          const persona = personas.get(personaId);
          if (persona) {
            // A single real turn still has the adapter's bounded image summary;
            // merged impulses intentionally carry only image paths and URLs.
            const decision = await participate({ room: social, options, cognitive, event: { ...event, images: leadEntry.event.images }, impulse, persona, signal, now,
              canParticipate, resolvePersona, enterNode, segment4: turnConfig.segment4, safe: text => scanSafety({ ...impulse, text }).allowed });
            if (decision.reason === 'input_filtered') sourceHold = 'uncertain';
            if (closed) return;
            usage = decision.usage;
            socialAttempt = decision.delivered !== undefined;
            outcomes = decision.outcomes ?? [];
            if (decision.delivered !== undefined || decision.action === 'silent' || decision.action === 'wait') {
              personaContext = personaContextOf(persona);
              if (decision.delivered && (decision.action === 'react' || decision.action === 'meme')) reportMode = decision.action;
              if (decision.delivered === undefined) reportMode = 'silent';
            }
            gates[gates.length - 1] = { node: 'wake_or_pulse_gate', reason: `social:${decision.action ?? 'silent'}`, allowed: socialAttempt,
              detail: { reason: decision.reason, mood: decision.mood, pace: decision.pace } };
            if (decision.delivered) {
              wakeStateOf(platformScopeKey).lastBotMessageAt = now();
              finish(trace(), 'committed');
              return;
            }
            if (abortTurn()) return;
            if (decision.delivered === false) { finish(trace(), 'failed', 'social_delivery_failed'); return; }
          }
        }
        enterNode('observe_branch');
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
        sourceHold = 'blocked';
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
        ctx.emit('turn/started', { event: lifecycleEvent, scopeKey, platformScopeKey });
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
          if (enriched.results.some(result => result.filtered)) {
            const rejectedMediaShas = enriched.results.filter(result => result.filtered && result.filterStage !== 'output')
              .map(result => result.sha256);
            if (rejectedMediaShas.length) {
              item.meta = { ...item.meta, modelUse: 'blocked', rejectedMediaShas: [...new Set(rejectedMediaShas)] };
            }
            privateControl = true;
            gates.push({ node: 'safety_gate', allowed: false, reason: 'attachment_filtered' });
            await deliverText(platformScopeKey, event, '这次附件没能处理，可以换个话题继续聊。', signal);
            finish(trace(), 'blocked', 'attachment_filtered');
            return;
          }
          if (enriched.enrichedText) enrichedByAtom.set(item, enriched.enrichedText);
          const shas = enriched.results.map(({ sha256 }) => sha256);
          if (shas.length) stagedMedia.set(item, [...new Set(shas)]);
        } catch (err) {
          if (privateControl && gates.at(-1)?.reason === 'attachment_filtered') throw err;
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
      const reference = !withheldQuote && (event.replyToId || event.forwardIds?.length)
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
      if ([referenceText, ...enrichedByAtom.values()].some(line => line && isLinkedDialog(line))) {
        inboundSuppressed = true;
        privateControl = true;
        enterNode('halt');
        finish(trace(), 'blocked', 'linked_control_reference');
        return;
      }
      if (referenceText) {
        const referenceSafety = scan(...enrichedByAtom.values(), referenceText);
        if (!referenceSafety.allowed) {
          await blockUnsafeInput(referenceSafety);
          return;
        }
      }
      gates.push({ node: 'safety_gate', allowed: true });
      if (directed !== undefined && directed.trim()) {
        notifyInput(leadEntry, directed);
        if (abortTurn()) return;
        let quiet = false;
        try { quiet = directedHush(directed, social.policy(platformScopeKey).effective.hush); }
        catch { /* Invalid proactive settings must not disable ordinary addressed chat. */ }
        if (quiet) {
          enterNode('halt');
          finish(trace(), 'observed', 'group_requested_quiet');
          return;
        }
      }
      // Only after SafetyGate. Delay ambiguous time replies until the dialog
      // declines them; a waiter must never consume confirmations or withdrawals.
      if (!control && !event.forwarded && consumedByWaiter()) return;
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
      const changedSpeaker = state.lastThreadId === event.threadId && state.lastSenderId !== undefined
        && state.lastSenderId !== impulse.senderId && state.lastSenderAt !== undefined
        && impulse.receivedAt - state.lastSenderAt <= 45_000;
      state.lastWakeAt = impulse.receivedAt;
      state.lastSenderId = impulse.senderId;
      state.lastSenderAt = impulse.receivedAt;
      state.lastThreadId = event.threadId;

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
      const admittedIdentity = actionIdentity(event);
      const policy = options.governance;
      const selectedRule = policy.getRule(event.sessionId, event.chatType);
      const originalBinding = boundOrDefaultPersona(personas, scopeKey)?.id;
      turnActionPolicies.set(event, (plugin, name) => {
        if (closed || signal.aborted || linkedStillAllowed?.() === false || admittedIdentity !== actionIdentity(event) || ctx.get('cognitive') !== cognitive
          || ctx.get('governance') !== policy || policy.permitsPendingAction?.(event, plugin) !== true) return false;
        const liveRule = policy.getRule(event.sessionId, event.chatType);
        if (liveRule?.personaId !== selectedRule?.personaId || liveRule?.wakeMode !== selectedRule?.wakeMode
          || boundOrDefaultPersona(personas, scopeKey)?.id !== originalBinding) return false;
        const current = personas.get(persona.id);
        const ceiling = turnToolCeilings.get(event);
        return !!current && current.memoryMode === persona.memoryMode && (!ceiling || ceiling.includes(name))
          && !!restrictPersonaTools(current, [name])?.includes(name);
      });
      if (!control || reminder) awareness.clear({ event, impulse, personaContext });
      if (control || isDialogControl(impulse)) {
        privateControl = true;
        inboundSuppressed = true;
        const direct = entries.length === 1 && !scheduled && event.chatType === 'private' && platformScopeKey === scopeKey
          && controlText !== undefined && controlText === leadEntry.controlText && controlText === impulse.text
          && controlText === event.text && originalText === leadEntry.event.text.trim() && platformEvent.text === governanceText;
        const groupDirect = socialControl && leadEntry.socialControl === 'candidate' && event.chatType === 'group'
          && entries.length === 1 && !scheduled && !leadEntry.inbound?.media.length
          && leadEntry.event.isAtBot && scopeKey === platformScopeKey && controlText === leadEntry.controlText
          && originalText === leadEntry.event.text.trim() && platformEvent.text === governanceText
          && event.text === impulse.text && wakeTextOf(impulse, event.botUid ?? wakeConfig.botUid).trim() === controlText
          && matchesGroupControl(platformImpulse, wakeConfigFor(currentConfig()), event.botUid, controlText);
        // Reproduce the transport addressing, including slash commands whose
        // slash was consumed by the ordinary chat wake gate. No hook can add it.
        const currentWake = wakeConfigFor(currentConfig(), platformScopeKey);
        const livePrefix = matchChatWakePrefix(wakeTextOf(platformImpulse, event.botUid ?? currentWake.botUid),
          currentWake.wakePrefixes, currentWake.chatWakePrefix);
        const localDirect = local && controlText !== undefined && entries.length === 1 && !scheduled
          && (livePrefix.matched ? livePrefix.strippedText === wake.strippedText
            : !requiresChatWakePrefix(event.chatType, currentWake) && wake.strippedText === undefined)
          && !leadEntry.inbound?.media.length && scopeKey === platformScopeKey && !event.forwarded && !event.forwardIds?.length
          && (event.chatType === 'private' || leadEntry.event.isAtBot || (reminder && leadEntry.event.isReplyToBot))
          && controlText === leadEntry.controlText && originalText === leadEntry.event.text.trim()
          && platformEvent.text === governanceText && event.text === impulse.text && event.text === (wake.strippedText ?? originalText)
          && event.senderId === leadEntry.event.senderId && event.threadId === leadEntry.event.threadId
          && event.messageId === leadEntry.event.messageId && event.platform === leadEntry.event.platform
          && event.sessionId === leadEntry.event.sessionId && event.chatType === leadEntry.event.chatType
          && event.isAtBot === leadEntry.event.isAtBot && event.isReplyToBot === leadEntry.event.isReplyToBot;
        const step = reminder && localDirect && classification.reminder && leadEntry.reminderControl
          ? await completeReminder(ctx, event, controlText, impulse.id, decision, persona, now(), signal) : undefined;
        let answer: string | undefined;
        if (inquiry) {
          answer = localDirect ? awareness.answer({ event, impulse: { ...impulse, text: controlText }, personaContext },
            { ...decision, allowedTools: restrictPersonaTools(persona, decision.allowedTools) }) : '请在原会话直接询问。';
        } else if (reminder) {
          answer = step?.text ?? '提醒请求已失效，请在原会话重新提出。';
        } else if (boundary) {
          answer = localDirect ? runBoundaryRequest({ db, event: { ...event, text: controlText },
            impulse: { ...impulse, text: controlText }, personaContext, signal,
            onReset: () => ctx.get('reminderDialog')?.clearDraft?.(event),
          }) : '请本人在原会话单独发送上下文请求。';
        } else if (groupDirect) {
          answer = runSocialControl({ ctx, db, event: { ...event, text: controlText },
            impulse: { ...impulse, text: controlText }, now: now(), signal });
        } else if (socialControl || leadEntry.socialControl) {
          answer = '请在原群直接 @我 发送一条文字，不要引用或转发。';
        } else if (direct && !leadEntry.inbound?.media.length) {
          answer = await runMemoryDialog({ db, cognitive, event, impulse, personaContext, signal, now: now(),
            timezone: options.timezone, llm: options.llm, model: req.decision.model, botId: event.platform });
        } else if (!direct || !indirect) answer = '请本人在私聊中单独发送记忆请求，不要引用或转发。';
        if (abortTurn()) return;
        if (answer !== undefined) {
          enterNode('slash_bypass_or_reason_loop');
          enterNode('decorate_effects');
          // WebChat attaches the reply to its live turn here. Transport-only
          // delivery retains deduplication but never indexes queries or codes.
          const isPairing = [event.text, event.quoted?.text, controlText, leadEntry.controlText].some(line => line && isLinkedDialog(line));
          const reply = isPairing || inquiry || reminder ? { text: answer } : await dispatchAfterLlm(req, { text: answer }, { timings: {
            compileMs: now() - compileStartedAt, reasonMs: 0, totalMs: now() - startedAt,
          } }, signal);
          if (abortTurn()) return;
          if (!reply) { finish(trace(), 'blocked', 'after_llm_cancelled'); return; }
          const reviewed = reviewOutboundSafety(reply);
          if (reviewed.blocked) gates.push({ node: 'safety_gate', allowed: false, reason: 'sensitive_word_outbound' });
          enterNode('atomic_commit');
          outcomes = await effects.dispatch([{ type: 'message.deliver', scopeKey: platformScopeKey, content: reviewed.content,
            ...(isPairing || local ? { adapterId: event.platform } : {}),
            ...(event.threadId ? { threadId: event.threadId } : {}),
            idempotencyKey: `memory-dialog:${impulse.id}` }], { impulse, signal });
          if (closed) return;
          if (step?.status && !signal.aborted && !reviewed.blocked) awareness.remember({ event, impulse, personaContext,
            outcome: outcomes[0], control: { kind: 'reminder.create', status: step.status } });
          if (!outcomes[0]?.ok) { finish(trace(), 'failed', 'memory_dialog_delivery_failed'); return; }
          if (!signal.aborted && !reviewed.blocked && reviewed.content.text === answer) step?.delivered?.(outcomes[0].receipt?.messageId);
          wakeStateOf(platformScopeKey).lastBotMessageAt = now();
          finish(trace(), 'committed');
          return;
        }
        // A time expression without a preceding activity is ordinary chat.
        privateControl = false;
        inboundSuppressed = false;
        if (direct && indirect && !event.forwarded) {
          await observeInput(leadEntry);
          if (abortTurn() || consumedByWaiter()) return;
        }
      }
      persistInbound(true);
      activeInputs.set(scopeKey, { ids: heldIds, interrupt, threadId: event.threadId });
      turnInputIds.set(event, heldIds);
      const cleanWindow = needsCleanWindow(db, privacy, viewer, personaContext, impulse);
      const groupTurn = managed ? social.addressed(cognitive, event, impulse, persona, now()) : undefined;
      if (event.chatType === 'group' && (!managed || groupTurn)) activeGroup.set(scopeKey, { event, managed });
      if (groupTurn) {
        gates[gates.length - 1] = { node: 'compile_working_memory', allowed: true, reason: `social_route:${groupTurn.route}` };
      }
      req.decision.allowedTools = restrictPersonaTools(persona, req.decision.allowedTools);
      const intentContext = { db, privacy, viewer, personaContext, now: now(), timezone: options.timezone };
      const temporary = scheduled || platformScopeKey !== scopeKey ? undefined
        : intentEvent ? resolveTemporaryIntent({ ...intentContext, event: intentEvent })
        : batchTemporaryIntent(intentContext, entries.map(entry => entry.event));
      const disabledNames = new Set<string>();
      if (temporary?.skipMeme) disabledNames.add('send_meme');
      if (temporary?.skipVoice) disabledNames.add('tts_speak');
      const selectedRecall = getRecall();
      const selected = pipeline.selectTools(event, req.decision, isAdmin(event));
      if (disabledNames.size) req.decision.allowedTools = (req.decision.allowedTools ?? pipeline.listTools().map(t => t.name))
        .filter(name => !disabledNames.has(name));
      if (req.decision.allowedTools) turnToolCeilings.set(event, Object.freeze([...req.decision.allowedTools]));
      req.tools = selected.tools.filter(t => t.resident || !disabledNames.has(t.name));
      // 上下文钩子需要看到本轮真实工具清单，才能只在搜索工具实际入选时注入分工提示。
      await dispatchParallel('bot/prepare-context', req, signal);
      if (abortTurn()) return;
      if (scheduled && callerId === 'ext-cron' && event.onScheduledContext) {
        const scheduledRequest = { ...req, decision: structuredClone(req.decision), tools: [...req.tools] };
        await raceWithSignal(event.onScheduledContext(scheduledRequest, signal), signal);
        if (abortTurn()) return;
        req.tools = req.tools.filter(tool => scheduledRequest.tools.includes(tool));
      }
      const compiled = await compileTurnMemory({ ctx, db, pipeline, llm: options.llm, workingMemory,
        req, impulse, entries, viewer, scopeKey, personaContext, getRecall, selectedRecall, signal,
        log, now, scheduled, botUid: event.botUid ?? wakeConfig.botUid, turnConfig, social: groupTurn, cleanWindow, temporary,
        recheckSocial: () => social.addressed(cognitive, event, impulse, persona, now()) });
      if (abortTurn() || !compiled) return;
      const { frame, recalled, recall, modelContextWindow } = compiled;
      linkedStillAllowed = compiled.linkedStillAllowed;
      const checkLink = () => {
        if (linkedStillAllowed?.() === false) interrupt.abort();
        return !signal.aborted;
      };
      compileMs = now() - compileStartedAt;
      stablePrefixes.set(scopeKey, frame.stablePrefix);
      recallDebug = recalled?.debug;
      cachePrefixHash = compiled.cachePrefixHash;
      segmentTokens = compiled.segmentTokens;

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
      const forwardProgress: UnifiedMessageEvent['onProgress'] = turnConfig.alsoUseInResponse !== false && event.onProgress
        ? (progress) => {
            // Do not disable WebChat streaming just because review is on with
            // an empty word list. A newly installed list stops subsequent deltas.
            if (progress.kind === 'delta') {
              try {
                const policy = pipeline.getSafetyPolicy?.();
                if (policy && Array.isArray(policy.blockedWords) && policy.blockedWords.length === 0
                  && typeof policy.replyText === 'string') event.onProgress?.(progress);
              } catch { /* No verified policy, no live preview. */ }
              return;
            }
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
      let proposedReminder = false;
      // A streamed follow-up is not a receipt. Do not preview contradictory
      // success prose while the user is waiting for the local outcome.
      const onProgress: UnifiedMessageEvent['onProgress'] = forwardProgress && (progress => {
        if (proposedReminder && (progress.kind === 'delta' || progress.kind === 'reasoning')) return;
        forwardProgress(progress);
      });
      endActionTurn = beginActionTurn(event, impulse.id);
      const reason = await runReasonLoop({
        llm: llmWithCaller(options.llm, callerId, event.platform),
        onFirstChatRequest: () => {
          if (entries.length === 1 && !compiled.restricted && !scheduled && personaContext && scopeKey === platformScopeKey
            && impulse.meta?.sessionOnly !== true && cognitive.longTermMode === 'full' && recall && getRecall() === recall
            && personalMemoryOwner({ db, cognitive, event, impulse, personaContext, signal, now: startedAt })) {
            const ticket = beginQualitySample(db, scopeKey, startedAt);
            if (ticket) sample = { ticket, recallMs: recalled?.debug.ms, estimatedTokens: estimateTextTokens(recalled?.text ?? ''),
              hitSeqs: recalled?.hits.map(hit => hit.seq) ?? [] };
          }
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
        currentText: frame.segments[3]?.text,
        tools: req.tools,
        disabledNames,
        ...(linkedStillAllowed ? { mayContinue: checkLink } : {}),
        onToolProposal(name) {
          if (name === 'schedule_task' || name === 'edit_task' || name === 'cancel_task') proposedReminder = true;
        },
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
      if (signal.aborted || reason.aborted || !checkLink()) {
        finish(trace(), 'aborted', 'aborted');
        return;
      }
      const receipts = reminderReceipts(event);
      const confirmation = !proposedReminder ? undefined
        : receipts.length && receipts.every(r => reminderAllowed(ctx, event, decision, r.kind))
          ? [...receipts.slice(0, 3).map(r => r.summary), ...(receipts.length > 3
            ? [`另有 ${receipts.length - 3} 项操作，请查看我的提醒核对。`] : [])].join('\n')
          : '无法核实提醒操作的结果，请先查看我的提醒，避免重复提交。';
      if (reason.error) {
        const custom = req.decision.customErrorMessage?.trim() || persona?.errorReply?.trim();
        reportMode = 'generation';
        if (reason.filterStage && reason.filterStage !== 'output') {
          sourceHold = 'uncertain';
          privateControl = true;
        }
        const fallback = confirmation ?? (reason.filterStage ? '这次内容没能处理，可以换个话题继续聊。'
          : reason.toolTurns ? '刚才的操作结果未能完整确认，请先核对状态，不要重复提交。'
          : reason.failureCode === 'CONTEXT_OVERFLOW' ? '这次内容太长了，请分段发送或缩小范围。'
          : custom || '刚才模型那边没接上，要不再说一遍，或者过会儿再叫我？');
        await deliverText(platformScopeKey, event, fallback, signal);
        if (abortTurn()) return;
        finish(trace(), 'failed', reason.error);
        return;
      }
      if (deferredReasoning && !proposedReminder) {
        const allowed = scanSafety({
          text: deferredReasoning,
          chatType: 'private',
          isAtBot: true,
          isReplyToBot: false,
        }).allowed;
        if (allowed) event.onProgress?.({ kind: 'reasoning', text: deferredReasoning });
      }
      const content = composeTurnReply(confirmation ? { ...reason, text: confirmation, voiceReply: undefined } : reason, impulse, turnConfig, {
        task: groupTurn?.route === 'task' || (!groupTurn && event.chatType === 'group' && socialRoute(event) === 'task'),
        quote: !scheduled && (!event.synthetic || !!event.humanInput) && (changedSpeaker || now() - startedAt >= 8_000),
      });
      if (!content) { finish(trace(), 'committed'); return; }
      if (abortTurn()) return;
      enterNode('decorate_effects');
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
        sample = undefined;
        gates.push({ node: 'safety_gate', allowed: false, reason: 'sensitive_word_outbound' });
      }
      const outboundContent = reviewed.content;

      // ---- Node 8: atomic_commit ----
      checkLink();
      if (abortTurn()) return;
      if (confirmation && receipts.some(r => !reminderAllowed(ctx, event, decision, r.kind))) {
        finish(trace(), 'blocked', 'receipt_permission_changed');
        return;
      }
      if (!turnMemePermitted(event, options.media)) { finish(trace(), 'blocked', 'meme_permission_changed'); return; }
      enterNode('atomic_commit');
      const effectsBatch: KernelEffect[] = [
        {
          type: 'reply.send',
          scopeKey,
          deliveryScopeKey: platformScopeKey,
          ...replyRoute(event),
          content: outboundContent,
          impulseId: impulse.id,
          ...(heldIds.length ? { sourceImpulseIds: [...heldIds] } : {}),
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
      const fault = err as { code?: string; filterStage?: string } | undefined;
      if (fault?.code === 'CONTENT_FILTER') {
        privateControl = true;
        const stage = fault.filterStage === 'input' || fault.filterStage === 'output' ? fault.filterStage : 'unknown';
        if (stage !== 'output') sourceHold = 'uncertain';
        await deliverText(platformScopeKey, event, '这次内容没能处理，可以换个话题继续聊。', signal)
          .catch(() => log.warn('内容拒绝提示未能投递'));
        finish(trace(), signal.aborted ? 'aborted' : 'failed', `content_filter:${stage}`);
        return;
      }
      log.warn(`turn 执行失败: ${errorMessage(err)}`);
      finish(trace(), 'failed', errorMessage(err));
    } finally {
      detachTraces.delete(recordDetached);
      endActionTurn?.();
      turnInputIds.delete(event);
      if (activeInputs.get(scopeKey)?.interrupt === interrupt) activeInputs.delete(scopeKey);
      turnPersonaContexts.delete(event);
      turnToolCeilings.delete(event);
      turnActionPolicies.delete(event);
      if (activeGroup.get(scopeKey)?.event === event) activeGroup.delete(scopeKey);
      if (personaContext && activePersonas.get(scopeKey) === personaContext) activePersonas.delete(scopeKey);
    }
  }

  function makeJob(event: UnifiedMessageEvent, signal?: AbortSignal): ActorJob {
    const impulse = impulseFromEvent(event);
    // Preserve the stricter policy across debounce, steering and provider changes.
    if (event.forwarded || ctx.get('cognitive')?.longTermMode !== 'full') impulse.meta = { ...impulse.meta, sessionOnly: true };
    const internalScope = internalScopeFor(scopeKeyOf(event), event, currentConfig());
    impulse.scopeKey = internalScope;
    if (event.mentionsAll === true) impulse.mentionsAll = true;
    social.arrive(event, impulse);
    if (impulse.meta?.socialTarget === 'open') {
      try {
        if (!scanSafety(impulse).allowed || !options.governance.permitsGroupInteraction?.(event)) impulse.meta.socialTarget = 'unknown';
      } catch { impulse.meta.socialTarget = 'unknown'; }
    }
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
    const queuedWake = wakeConfigFor(currentConfig(), job.impulse.isAtBot ? job.scopeKey : undefined);
    const { text: controlText, reminder: reminderControl } = classifyControl(event, job.impulse, queuedWake);
    const entry: TurnBatchEntry = {
      impulse: job.impulse,
      event,
      platformScopeKey: scopeKeyOf(event),
      controlText,
      reminderControl,
      socialControl: controlText !== undefined && isSocialControl(controlText, queuedWake.personaName)
        ? matchesGroupControl(job.impulse, queuedWake, event.botUid, controlText) ? 'candidate' : 'misplaced'
        : undefined,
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
          if (entry.withdrawn) { entry.outcome = 'aborted'; continue; }
          mergedJobs.push(item);
          entries.push(entry);
        }
        const turnConfig = currentConfig();
        const wake = wakeConfigFor(turnConfig, job.scopeKey);
        // Prefixes and references must be interpreted against their own message.
        if (entries.some(({ event: itemEvent, impulse: item, controlText, platformScopeKey }) => controlText !== undefined
          || itemEvent.threadId !== event.threadId || (wake.ignoreAtAll && itemEvent.mentionsAll)
          || item.meta?.socialTarget !== undefined || (item.chatType === 'group' && social.mode(platformScopeKey) !== undefined)
          || classifyControl(itemEvent, item, wake).text !== undefined || itemEvent.replyToId
          || itemEvent.forwarded || itemEvent.forwardIds?.length || requiresChatWakePrefix(item.chatType, wake)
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
    invalidateSource,
    async submit(event, inbound, signal, onTurnStart): Promise<TurnJobResult> {
      const job = makeJob(event, signal ?? (onTurnStart ? new AbortController().signal : undefined));
      if (closed) throw new Error('turn runner closed');
      if (signal || onTurnStart) return enqueueJob(job, event, inbound, onTurnStart);
      const activeKey = actor.running(job.scopeKey);
      const prefix = `${job.scopeKey}:`;
      const targetActorUid = activeKey?.startsWith(prefix)
        ? activeKey.slice(prefix.length)
        : undefined;
      const wake = wakeConfigFor(currentConfig(), targetActorUid && event.isAtBot ? job.scopeKey : undefined);
      const sameConversation = () => {
        if (event.chatType !== 'group') return activeInputs.get(job.scopeKey)?.threadId === event.threadId;
        const turn = activeGroup.get(job.scopeKey);
        if (!turn) return false;
        const active = turn.event;
        if (active.threadId !== event.threadId || active.platform !== event.platform) return false;
        if (!turn.managed && !social.mode(scopeKeyOf(event))) return true;
        if (active.senderId !== event.senderId
          || event.segments?.some(part => ['at', 'mention'].includes(part.type) && (!event.botUid || String(part.data.qq) !== event.botUid))) return false;
        return socialRoute(active) === 'task' && sameTaskFollowup(active.text, event.text);
      };
      if (targetActorUid && sameConversation() && classifyControl(event, job.impulse, wake).text === undefined && canSteer(event, inbound, wake)) {
        // Register before steer(): the actor can synchronously hand a refused
        // offer to enqueueJob. Withdrawal of an unconsumed offer is local to it.
        const interrupt = new AbortController();
        const offer: TurnBatchEntry = { event, impulse: job.impulse, platformScopeKey: scopeKeyOf(event), interrupt };
        const startedAt = now();
        const withdrawn = (): TurnJobResult => ({ ids: [job.id], status: 'aborted', outcome: 'aborted', startedAt, finishedAt: now() });
        let nextRun: Promise<TurnJobResult> | undefined;
        const followup = (): Promise<TurnJobResult> => (nextRun ??= offer.withdrawn
          ? Promise.resolve(withdrawn()) : enqueueJob(job, event, inbound));
        const request: SteerRequest = {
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
              if (offer.withdrawn || activeSignal?.aborted || !sameConversation() || (!sameSender && !isAdmin(event))) return false;
              const liveWake = wakeConfigFor(currentConfig(), event.isAtBot ? scopeKey : undefined);
              if (classifyControl(event, impulse, liveWake).text !== undefined || !canSteer(event, inbound, liveWake)) return false;
              if (!scanSafety(impulse).allowed) return false;
              return evaluateGovernanceGate({
                impulse: { ...impulse, scopeKey: platformScopeKey },
                config: governanceConfigFor(event, platformScopeKey, liveWake),
                state: counters,
                isKnownUser: impulse.senderId ? knownUser(impulse.senderId, impulse.network) : undefined,
              }).route === 'allow';
            };
            if (!canInject() || await raceWithSignal(pipeline.runGuards(event), interrupt.signal) || !canInject()) return;
            const owner = activePersonas.get(scopeKey);
            const ledger = ctx.get('cognitive');
            if (!owner || !ledger) return;
            const active = activeInputs.get(scopeKey);
            if (!active || active.interrupt.signal.aborted) return;
            const stored = ingestAndEnrich(db, { ...impulse, meta: { ...impulse.meta, modelUse: 'pending' } },
              owner.memoryMode === 'persona' ? owner.personaId : undefined, [], ledger.longTermMode === 'full');
            if (!stored.persisted) return;
            active.ids.push(impulse.id);
            inject(!sameSender);
          },
          followup: () => followup().then(() => undefined),
        };
        pending.set(job.id, offer);
        try {
          const receipt = actor.steer(request);
          if (!await raceWithSignal(receipt.consumed, interrupt.signal)) return followup();
          return { ids: [job.id], status: 'completed', startedAt, finishedAt: now() };
        } catch (error) {
          if (offer.withdrawn) return withdrawn();
          throw error;
        } finally {
          // A follow-up already owns its own pending entry; do not detach it.
          if (pending.get(job.id) === offer) pending.delete(job.id);
        }
      }
      return enqueueJob(job, event, inbound);
    },

    shutdown(): Promise<void> {
      shutdown ??= actor.shutdown().finally(() => {
        closed = true;
        for (const recordDetached of detachTraces) recordDetached();
        detachTraces.clear();
        pending.clear();
        awareness.close();
        social.close();
        activeGroup.clear();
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
