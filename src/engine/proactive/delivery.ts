import type {
  EffectOutcome, GraphNodeId, OutboundMessage, PersonaContext, PersonaStore, PrivacyWall,
  ProactiveActionTier, ProactiveConfig, ProactiveMotive, ScopeKey, UnifiedImpulse,
} from '../../contracts.ts';
import { openLoopIsDue } from '../../ledger/open-loops.ts';
import { readCare } from '../../ledger/care.ts';
import { companionPaused } from '../../ledger/companion-consent.ts';
import { connectionFollowupDone } from '../../ledger/connection.ts';
import { beginQualitySample, finishQualitySample, type QualityTicket } from '../../ledger/quality.ts';
import { createExplicitStateGraph } from '../graph.ts';
import { reviewOutboundContent } from '../outbound-safety.ts';
import { recordTurnTrace } from '../replay.ts';
import { raceWithSignal } from '../timeout.ts';
import { sendProactiveReaction, type ProactiveActionPlan } from './actions.ts';
import { careText, type CareToken } from './care.ts';
import { chatTypeOf, viewerOf, type createProactivePlanner } from './planning.ts';
import { evaluateProactiveHardGates } from './policy.ts';
import { evaluateProactiveRhythm } from './rhythm.ts';
import type { ProactiveSignalReport } from './signals.ts';
import type { FollowupDirectiveRecord, ProactiveSchedulerOptions } from './scheduler.ts';

interface ProactiveActionResult {
  ok: boolean;
  quality?: QualityTicket;
  blocked?: boolean;
  error?: string;
  deferReason?: string;
}

interface ProactiveExecution {
  care?: CareToken;
  consentRevision: number;
  lifetime: AbortSignal;
  openLoopId?: string;
  personaContext: PersonaContext;
  scopeKey: ScopeKey;
  at: number;
  motive: ProactiveMotive;
  plan: ProactiveActionPlan;
  impulse: UnifiedImpulse;
  directives: readonly FollowupDirectiveRecord[];
  report: ProactiveSignalReport;
  config: ProactiveConfig;
  idempotencyKey: string;
  signal: AbortSignal;
}

function textOfContent(content: OutboundMessage): string {
  if (content.text?.trim()) return content.text;
  if (content.segments?.length) return content.segments.join('');
  if (content.forwardNodes?.length) return content.forwardNodes.map((node) => node.text ?? '').join('\n');
  return '';
}

function hasSendableContent(content: OutboundMessage | undefined): content is OutboundMessage {
  if (!content) return false;
  return textOfContent(content).trim().length > 0
    || Boolean(content.images?.length || content.videos?.length || content.records?.length);
}

interface DeliveryContext {
  options: ProactiveSchedulerOptions;
  privacy: PrivacyWall;
  personas: PersonaStore;
  planner: ReturnType<typeof createProactivePlanner>;
  now: () => number;
  samePersona: (scopeKey: ScopeKey, persona: PersonaContext) => boolean;
  scopeConfig: (scopeKey: ScopeKey) => ProactiveConfig | undefined;
}

/** Actor-side policy checks, content generation and receipt settlement. Never enqueue a second attempt here. */
export function createProactiveDelivery({ options, privacy, personas, planner, now, samePersona, scopeConfig }: DeliveryContext) {
  const { db } = options;
  const { careProbe, contextFor, feedbackStats } = planner;
  const graph = createExplicitStateGraph();
  const pulsePath = graph.routePath('pulse') as readonly GraphNodeId[];
  function recordDelivery(
    impulseId: string,
    scopeKey: ScopeKey,
    actionTier: ProactiveActionTier,
    at: number,
  ): void {
    if (!options.feedback || actionTier === 'silent') return;
    try {
      options.feedback.recordDelivery({ impulseId, scopeKey, actionTier, deliveredAt: at });
    } catch {
      // 反馈写失败不重发消息；下一轮统计会自然偏低，但不会刷屏。
    }
  }

  function recordPulseTrace(input: {
    personaContext: PersonaContext;
    scopeKey: ScopeKey;
    motive: ProactiveMotive;
    plan: ProactiveActionPlan;
    impulse: UnifiedImpulse;
    report: ProactiveSignalReport;
    startedAt: number;
    finishedAt: number;
    result: ProactiveActionResult;
  }): string | undefined {
    const outcome = input.result.ok
      ? input.result.blocked
        ? 'blocked'
        : 'committed'
      : 'failed';
    const traceId = `pulse-trace-${input.impulse.id}`;
    try {
      recordTurnTrace(db, {
        id: traceId,
        impulseId: input.impulse.id,
        scopeKey: input.scopeKey,
        route: 'pulse',
        nodePath: pulsePath,
        segmentTokens: [],
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        gateDecisions: input.result.blocked
          ? [{ node: 'safety_gate', allowed: false, reason: 'blocked_words' }]
          : [],
        effects: input.plan.tier === 'react'
          ? []
          : [{ type: 'reply.send', ok: input.result.ok }],
        impulse: input.impulse,
        ...(input.personaContext.memoryMode === 'persona'
          ? { personaId: input.personaContext.personaId }
          : {}),
        parameters: {
          motive: input.motive,
          targetScope: input.scopeKey,
          actionTier: input.plan.tier,
          triggerSignal: input.report.motive ?? input.motive,
          ...(input.report.signalHint ? { signalHint: input.report.signalHint } : {}),
          result: outcome,
          ...(input.result.error ? { error: input.result.error } : {}),
        },
        outcome,
        ...(input.result.error ? { error: input.result.error } : {}),
        startedAt: input.startedAt,
        finishedAt: input.finishedAt,
      });
      return traceId;
    } catch {
      // trace 写失败不能触发重发；投递结果已经确定，重复主动消息的代价更高。
    }
  }

  function checkCurrentGates(input: ProactiveExecution, config: ProactiveConfig): string | undefined {
    if (input.signal.aborted) return 'actor_cancelled';
    if (companionPaused(db, input.scopeKey)) return 'companion_paused';
    if (planner.permission(input.scopeKey) !== input.consentRevision) return 'consent_changed';
    const preferences = personas.get(input.personaContext.personaId)?.preferences;
    if (preferences?.proactive === 'off') return 'persona_disabled';
    if (input.plan.meme && preferences?.memeTags && !preferences.memeTags.some(tag => input.plan.meme?.moodTags.includes(tag))) return 'persona_meme_disabled';
    const at = Math.max(input.at, now());
    if (!planner.followupsPermitted(input.scopeKey, at, input.personaContext, input.directives, 'sending')) return 'source_unavailable';
    if (!input.directives.length && chatTypeOf(input.scopeKey) === 'private') {
      const settings = readCare(db, input.scopeKey);
      if (settings.managed !== Boolean(input.care)) return 'care_mode_changed';
      if (input.care) {
        const { token } = careProbe(input.scopeKey, at, config);
        if (!token || token.revision !== input.care.revision || token.event.id !== input.care.event.id
          || token.event.sourceId !== input.care.event.sourceId || token.event.content !== input.care.event.content
          || token.event.dueAt !== input.care.event.dueAt || token.event.expiresAt !== input.care.event.expiresAt) return 'care_withdrawn';
      }
    }
    if (input.openLoopId && (options.allowOpenLoops === false || !openLoopIsDue(db, input.openLoopId, at) || config.followUp?.enabled === false)) return 'open_loop_unavailable';
    const viewer = viewerOf(input.scopeKey, at);
    const clause = privacy.clause(viewer, 'a', { personaContext: input.personaContext });
    const intent = planner.temporary(input.scopeKey, at, config, input.personaContext, input.report.lastHumanAt);
    if (intent?.quiet || (intent?.skipMeme && (input.plan.tier === 'meme' || input.plan.tier === 'react'))) return 'temporary_quiet';
    const rhythm = evaluateProactiveRhythm({
      db, privacy, config, scopeKey: input.scopeKey, viewer, personaContext: input.personaContext, now: at,
    });
    const context = contextFor(input.scopeKey, at, input.report, feedbackStats(input.scopeKey, at), rhythm, input.personaContext);
    const gate = evaluateProactiveHardGates(config, { ...context, motive: input.motive });
    if (!gate.allow) return gate.rejectedBy ?? 'policy_rejected';
    if (rhythm.maxActionTier === 'silent' || (rhythm.maxActionTier === 'react' && input.plan.tier !== 'react')) {
      return 'rhythm_busy';
    }
    if (JSON.stringify(config) !== JSON.stringify(input.config)) return 'config_changed';
    const latest = db.prepare(
      `SELECT MAX(a.created_at) AS at FROM atoms a
       WHERE a.kind = 'utterance' AND a.author_id IS NOT NULL AND a.is_active = 1
         AND a.scope_key = ? AND ${clause.sql}`,
    ).get(input.scopeKey, ...clause.params) as { at: number | null };
    return (latest.at ?? undefined) !== input.report.lastHumanAt ? 'conversation_changed' : undefined;
  }

  async function executeAction(input: ProactiveExecution, startedAt: number): Promise<ProactiveActionResult> {
    input.lifetime.throwIfAborted();
    if (!samePersona(input.scopeKey, input.personaContext)) return { ok: false, error: 'persona_changed' };
    const config = scopeConfig(input.scopeKey);
    if (!config) return { ok: false, deferReason: 'invalid_timezone', error: 'invalid_timezone' };
    const deferReason = checkCurrentGates(input, config);
    if (deferReason) return { ok: false, deferReason, error: deferReason };
    if (input.plan.tier === 'silent') return { ok: false, error: 'silent' };
    if (input.plan.tier === 'react') {
      if (!options.platform || !input.plan.reaction) return { ok: false, error: 'react_unavailable' };
      const ok = await sendProactiveReaction({
        platform: options.platform,
        reaction: input.plan.reaction,
        signal: input.signal,
      });
      input.lifetime.throwIfAborted();
      if (ok) recordDelivery(input.impulse.id, input.scopeKey, 'react', now());
      if (!ok && input.signal.aborted) return { ok: false, deferReason: 'actor_cancelled', error: 'actor_cancelled' };
      return ok ? { ok } : { ok: false, error: 'react_failed' };
    }
    if (!options.effects) return { ok: false, error: 'effects_unavailable' };
    let content: OutboundMessage;
    if (input.care) {
      // No model, retrieval or raw event text: this is the exact sentence shown in the preview.
      content = { text: careText(input.care.event) };
    } else if (input.plan.tier === 'meme') {
      const { media } = options;
      const { meme } = input.plan;
      if (!media || !meme || config.actions?.allowMeme !== true) return { ok: false, error: 'meme_unavailable' };
      // 等待 Actor 时素材可能已经撤审；发送前再按当前会话复核。
      try {
        if (media.canSendAsMeme(meme.sha256, viewerOf(input.scopeKey, now()), String(meme.scopeKey)) !== true) {
          return { ok: false, error: 'meme_unavailable' };
        }
        content = { text: '', images: [media.blobPath(meme.sha256, meme.ext)] };
      } catch {
        return { ok: false, error: 'meme_unavailable' };
      }
    } else {
      if (!options.generateReply) return { ok: false, error: 'generator_unavailable' };
      const maxChars = input.plan.tier === 'short_text'
        ? config.actions?.chimeMaxChars ?? 60
        : config.actions?.followUpMaxChars ?? 300;
      try {
        content = await raceWithSignal(Promise.resolve(options.generateReply({
          scopeKey: input.scopeKey,
          personaContext: input.personaContext,
          motive: input.motive,
          actionTier: input.plan.tier,
          maxChars,
          antiAssistantTone: config.actions?.antiAssistantTone ?? true,
          ...(input.report.signalHint ? { signalHint: input.report.signalHint } : {}),
          directives: input.directives,
          signal: input.signal,
        })), input.signal);
      } catch (error) {
        if (input.signal.aborted) return { ok: false, deferReason: 'actor_cancelled', error: 'actor_cancelled' };
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      if (!hasSendableContent(content)) return { ok: false, error: 'empty_reply' };
    }
    input.lifetime.throwIfAborted();
    if (!samePersona(input.scopeKey, input.personaContext)) return { ok: false, error: 'persona_changed' };
    const latest = scopeConfig(input.scopeKey);
    const deliveryDeferReason = latest ? checkCurrentGates(input, latest) : 'invalid_timezone';
    if (deliveryDeferReason) return { ok: false, deferReason: deliveryDeferReason, error: deliveryDeferReason };
    if (planner.permission(input.scopeKey, [textOfContent(content)]) !== input.consentRevision) {
      return { ok: false, deferReason: 'topic_restricted', error: 'topic_restricted' };
    }
    let blocked = false;
    try {
      const safety = options.getOutboundSafety?.();
      if (safety?.alsoUseInResponse === true) {
        const reviewed = reviewOutboundContent(content, safety);
        if (input.care && reviewed.blocked) return { ok: false, error: 'care_safety_blocked' };
        content = reviewed.content;
        blocked = reviewed.blocked;
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    // Collect no text. The ticket and the committed trace are both rechecked at settlement.
    const quality = input.care && options.allowCare ? beginQualitySample(db, input.scopeKey, startedAt) : undefined;
    const outcomes: readonly EffectOutcome[] = await options.effects.dispatch(
      [{
        type: 'reply.send',
        ...(input.personaContext.memoryMode === 'persona' ? { personaId: input.personaContext.personaId } : {}),
        scopeKey: input.scopeKey,
        content,
        impulseId: input.impulse.id,
        idempotencyKey: input.idempotencyKey,
        followupAtomIds: input.directives.map((item) => item.atomId),
      }],
      { impulse: input.impulse, signal: input.signal },
    );
    const outcome = outcomes[0];
    if (input.care && (outcome?.ok || outcome?.error === 'effect_delivery_unknown')) {
      // A settled platform receipt survives actor teardown. The durable outbox remains
      // authoritative even if a damaged connection book cannot be updated.
      const settledAt = Math.max(input.at, now());
      try { connectionFollowupDone(db, input.scopeKey, input.care.event.id, settledAt, outcome.ok ? 'sent' : 'unknown'); }
      catch { /* Do not lose delivery feedback or retry a settled send. */ }
      if (!outcome.ok) return { ok: false, error: 'effect_delivery_unknown' };
      recordDelivery(input.impulse.id, input.scopeKey, input.plan.tier, settledAt);
      return { ok: true, quality };
    }
    input.lifetime.throwIfAborted();
    if (outcome?.error === 'effect_delivery_unknown') {
      return { ok: false, error: 'effect_delivery_unknown' };
    }
    if (!outcome?.ok && input.signal.aborted) return { ok: false, deferReason: 'actor_cancelled', error: 'actor_cancelled' };
    if (!outcome?.ok) return { ok: false, error: outcome?.error ?? 'dispatch_failed' };
    recordDelivery(input.impulse.id, input.scopeKey, input.plan.tier, now());
    return { ok: true, ...(blocked ? { blocked } : {}) };
  }

  async function executeAndTrace(input: ProactiveExecution): Promise<ProactiveActionResult> {
    const startedAt = now();
    const result = await executeAction(input, startedAt);
    if (!input.care || (!result.ok && result.error !== 'effect_delivery_unknown')) input.lifetime.throwIfAborted();
    const finishedAt = Math.max(startedAt, now());
    const traceId = recordPulseTrace({
      personaContext: input.personaContext,
      scopeKey: input.scopeKey,
      motive: input.motive,
      plan: input.plan,
      impulse: input.impulse,
      report: planner.permission(input.scopeKey) === input.consentRevision && (!input.directives.length || result.ok)
        ? input.report : { ...input.report, signalHint: '' },
      startedAt,
      finishedAt,
      result,
    });
    if (traceId && result.quality && result.ok && !result.blocked && options.allowCare && !input.lifetime.aborted) {
      finishQualitySample(db, result.quality, { traceId, kind: 'care', finishedAt, latencyMs: finishedAt - startedAt });
    }
    return result;
  }

  return executeAndTrace;
}
