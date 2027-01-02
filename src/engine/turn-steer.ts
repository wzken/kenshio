import type {
  ActorJob, GovernanceCounters, InboundMessage, PersonaContext, ScopeKey, UnifiedMessageEvent,
} from '../contracts.ts';
import type { TurnJobResult } from './contracts.ts';
import type { TurnBatchEntry, TurnRunnerOptions } from './turn-runner.ts';
import type { SteerRequest } from './actor.ts';
import { actionIdentity } from './action-receipts.ts';
import type { GenerationSteer } from './generation-steer.ts';
import { ingestAndEnrich } from './graph.ts';
import { scopeKeyOf } from './scope.ts';
import { sameTaskFollowup, socialRoute } from './social-routing.ts';
import { raceWithSignal } from './timeout.ts';
import { bindTransportOffer, setTransportWindow } from './transport-steer.ts';

interface ActiveTurn {
  lead: ActorJob;
  event: UnifiedMessageEvent;
  threadId?: string;
  stillCurrent(): boolean;
  platformScopeKey: ScopeKey;
  ids: string[];
  interrupt: AbortController;
  owner: PersonaContext;
  managed: boolean;
  enabled: boolean;
  generation: GenerationSteer;
}

interface SteeringOptions extends Pick<TurnRunnerOptions, 'actor' | 'ctx' | 'db' | 'pipeline' | 'governance'> {
  now(): number;
  pending: Map<string, TurnBatchEntry>;
  isAdmin(event: UnifiedMessageEvent): boolean;
  managed(scope: ScopeKey): boolean;
  candidate(job: ActorJob, event: UnifiedMessageEvent, inbound?: InboundMessage): boolean;
  counters(event: UnifiedMessageEvent, scopeKey: ScopeKey, now: number): GovernanceCounters | undefined;
  allowed(job: ActorJob, event: UnifiedMessageEvent, scopeKey: ScopeKey, counters: GovernanceCounters): boolean;
  enqueue(job: ActorJob, event: UnifiedMessageEvent, inbound?: InboundMessage): Promise<TurnJobResult>;
}

/** A debounce bucket can run several turns. Bind every offer to the actual
 * turn, not just to the Actor's shared scope and author. */
export function createTurnSteering(options: SteeringOptions) {
  const { actor, ctx, db, pipeline, governance, pending, now, isAdmin, enqueue } = options;
  const active = new Map<ScopeKey, ActiveTurn & { cleanup: Set<() => void> }>();

  async function submit(job: ActorJob, event: UnifiedMessageEvent, inbound?: InboundMessage): Promise<TurnJobResult> {
    const { impulse, scopeKey } = job;
    const turn = active.get(scopeKey);
    if (!turn?.enabled || turn.interrupt.signal.aborted) return enqueue(job, event, inbound);
    const original = turn.event;
    const targetActorUid = original.senderId;
    const sameSender = job.actorUid === targetActorUid;
    // Transport inputs retain their separate cancellable queue except during
    // an actual generation window. The Actor also verifies both native marks.
    if ((job.signal || turn.lead.signal) && (!job.signal || !turn.lead.signal || !sameSender
      || job.signal.aborted || !turn.generation.canCommit())) return enqueue(job, event, inbound);
    const platformScopeKey = scopeKeyOf(event);
    const identity = actionIdentity(event);
    const sameConversation = () => {
      if (active.get(scopeKey) !== turn || turn.interrupt.signal.aborted || platformScopeKey !== turn.platformScopeKey
        || original.platform !== event.platform || original.botUid !== event.botUid
        || original.chatType !== event.chatType || original.sessionId !== event.sessionId
        || turn.threadId !== event.threadId || original.groupId !== event.groupId || actionIdentity(event) !== identity
        || event.text !== impulse.text || event.senderId !== job.actorUid || original.senderId !== targetActorUid) return false;
      if (event.chatType !== 'group') return sameSender;
      if (event.segments?.some(part => ['at', 'mention'].includes(part.type)
        && (!event.botUid || String(part.data.qq) !== event.botUid))) return false;
      if (!turn.managed && !options.managed(platformScopeKey)) return true;
      return sameSender && socialRoute(original) === 'task' && sameTaskFollowup(original.text, event.text);
    };
    if (!sameConversation() || !options.candidate(job, event, inbound)) return enqueue(job, event, inbound);

    // Register before steer(): a refused offer can synchronously transfer to
    // enqueue(). Its new pending entry must survive cleanup of this one.
    const interrupt = new AbortController();
    const offerSignal = job.signal ? AbortSignal.any([interrupt.signal, job.signal]) : interrupt.signal;
    const offer: TurnBatchEntry = { event, impulse, platformScopeKey, interrupt };
    const startedAt = now();
    const result = (outcome?: 'aborted' | 'blocked'): TurnJobResult => ({
      ids: [job.id], status: outcome === 'aborted' ? 'aborted' : 'completed',
      ...(outcome ? { outcome } : {}), startedAt, finishedAt: now(),
    });
    let nextRun: Promise<TurnJobResult> | undefined;
    let generating = false;
    let deniedAtOffer = false;
    let guardedGeneration = false;
    const permitted = () => {
      try {
        return ctx.get('governance') === governance && governance.permitsPendingAction?.(event, 'turn-runtime') === true;
      } catch { return false; }
    };
    // The governance guard may already have charged this admission. Never run
    // it again for a veto, timeout or withdrawal during pre-tool validation.
    const followup = () => nextRun ??= offerSignal.aborted ? Promise.resolve(result('aborted'))
      : deniedAtOffer || guardedGeneration ? Promise.resolve(result('blocked')) : enqueue(job, event, inbound);
    const request: SteerRequest = {
      id: job.id, scopeKey, targetActorUid, senderId: job.actorUid,
      text: impulse.text, receivedAt: impulse.receivedAt, isAdmin: isAdmin(event),
      commit: async (activeSignal, inject) => {
        if (deniedAtOffer) return;
        const counters = options.counters(event, platformScopeKey, now());
        if (!counters) return;
        const canInject = () => !offerSignal.aborted && !activeSignal?.aborted && sameConversation() && turn.stillCurrent()
          && (!generating || turn.generation.canCommit())
          && (sameSender || (!generating && isAdmin(event))) && options.candidate(job, event, inbound)
          && options.allowed(job, event, platformScopeKey, counters);
        if (!canInject()) return;
        guardedGeneration = generating;
        const signal = activeSignal ? AbortSignal.any([offerSignal, activeSignal]) : offerSignal;
        if (await raceWithSignal(pipeline.runGuards(event), signal) || !canInject()) return;
        const ledger = ctx.get('cognitive');
        if (!ledger || !permitted()) return;
        const { owner } = turn;
        const stored = ingestAndEnrich(db, { ...impulse, meta: { ...impulse.meta, modelUse: 'pending' } },
          owner.memoryMode === 'persona' ? owner.personaId : undefined, [], ledger.longTermMode === 'full');
        if (!stored.persisted) return;
        turn.ids.push(impulse.id);
        const upstream = job.signal;
        if (upstream && upstream !== turn.lead.signal) {
          // The adapter can cancel just this input after the receipt resolves.
          // Once incorporated, its lifetime belongs to the compiled turn.
          const abort = () => turn.interrupt.abort(upstream.reason);
          upstream.addEventListener('abort', abort, { once: true });
          turn.cleanup.add(() => upstream.removeEventListener('abort', abort));
        }
        inject(!sameSender);
      },
      followup: () => followup().then(() => undefined),
    };
    pending.set(job.id, offer);
    try {
      if (job.signal) bindTransportOffer(job, request);
      const receipt = actor.steer(request);
      generating = sameSender && turn.generation.offer(receipt);
      // Capture admission synchronously: a policy change while waiting for a
      // previous offer's guard can revoke this offer, never authorize it.
      deniedAtOffer = generating && !permitted();
      if (!await raceWithSignal(receipt.consumed, offerSignal)) return followup();
      return result();
    } catch (error) {
      if (offerSignal.aborted) return result('aborted');
      throw error;
    } finally {
      if (pending.get(job.id) === offer) pending.delete(job.id);
    }
  }

  function release(scope: ScopeKey) {
    const turn = active.get(scope);
    if (!turn) return;
    active.delete(scope);
    setTransportWindow(turn.lead);
    for (const detach of turn.cleanup) detach();
  }

  return {
    submit,
    enter(scope: ScopeKey, turn: ActiveTurn) {
      release(scope);
      active.set(scope, { ...turn, cleanup: new Set() });
      if (turn.enabled) setTransportWindow(turn.lead, () => !turn.interrupt.signal.aborted && turn.generation.canCommit());
    },
    invalidate(scope: ScopeKey, threadId?: string) {
      const turn = active.get(scope);
      if (turn && turn.threadId === threadId) turn.interrupt.abort();
    },
    leave(scope: ScopeKey, interrupt: AbortController) {
      if (active.get(scope)?.interrupt === interrupt) release(scope);
    },
    clear() { for (const scope of active.keys()) release(scope); },
  };
}
