import type { Database } from 'better-sqlite3';
import type { CognitiveLedger, Context, PersonaRecord, ScopeKey, UnifiedImpulse, UnifiedMessageEvent } from '../contracts.ts';
import { readBoundary } from '../ledger/conversation-boundary.ts';
import { createProactiveConfigStore } from '../ledger/proactive-config.ts';
import { learnableAtomSql } from '../ledger/learning-policy.ts';
import { eligibleReviewEvidenceSql } from '../ledger/review-evidence.ts';
import { socialHistory } from '../ledger/social-history.ts';
import { readScene, socialExpression } from '../shared/social-scene.ts';
import { understandPersona } from '../shared/social-profile.ts';
import type { Participation, SceneLine, SocialProfile } from '../shared/social.ts';
import { personaContextOf } from './persona-resolve.ts';
import { localImageCue } from './proactive/social-media.ts';
import { excludedSpeakers, socialEnabled } from './social-control.ts';
import { socialRoute } from './social-routing.ts';
import { groupArrival } from './social-arrival.ts';
import { scopeKeyOf, viewerOf } from './scope.ts';

// A plugin lifetime, not a process-wide enable flag. A reload invalidates even an
// already generated candidate. Nothing here schedules a second actor or timer.
const lifetimes = new WeakMap<Database, AbortSignal>();
export function installGroupParticipation(ctx: Context, signal: AbortSignal) {
  const db = ctx.storage.db;
  ctx.effect(() => {
    lifetimes.set(db, signal);
    return () => { if (lifetimes.get(db) === signal) lifetimes.delete(db); };
  });
}

export function socialTarget(event: UnifiedMessageEvent): SceneLine['target'] {
  if (event.synthetic || event.observeOnly || event.mentionsAll || event.forwarded || event.forwardIds?.length || !event.senderId
    || event.senderId === 'unknown' || event.senderId === event.botUid || event.callerId || event.onScheduledContext) return 'unknown';
  if (event.isAtBot || event.isReplyToBot) return 'bot';
  if (event.replyToId || event.quoted || event.segments?.some(part => ['at', 'mention', 'reply'].includes(part.type))
    || /[@＠][^\s@＠]/u.test(event.text)) return 'other';
  return 'open';
}

export function groupAddress(event: UnifiedMessageEvent, scope: ScopeKey) {
  return event.chatType === 'group' && !!event.groupId && !!event.platform && event.platform !== 'webchat'
    && scope === scopeKeyOf({ ...event, scopeKey: undefined }) && scope === scopeKeyOf(event)
    && scope.endsWith(`:group:${event.groupId}`) && (event.sessionId === `group:${event.groupId}` || event.sessionId === scope);
}

export function createSocialRoom(db: Database) {
  // Bounded, transient ownership only. A newer message preempts a speculative
  // generation immediately, even if the new turn is waiting on this actor.
  // Only the opportunity is topic-local; policy, permissions and quotas remain group-wide.
  const latest = new Map<string, { id: string; controller: AbortController; lifetime: AbortSignal; version: string;
    arrival?: ReturnType<typeof groupArrival> }>();
  const profiles = new Map<string, { body: string; value: SocialProfile }>();
  let store: ReturnType<typeof createProactiveConfigStore> | undefined;
  const policy = (scope: ScopeKey) => (store ??= createProactiveConfigStore(db)).get(scope);
  function profile(persona: PersonaRecord) {
    const cached = profiles.get(persona.id);
    if (cached && cached.body === persona.body) return cached.value;
    const value = understandPersona(persona.body);
    if (profiles.size >= 64) profiles.delete(profiles.keys().next().value!);
    profiles.set(persona.id, { body: persona.body, value });
    return value;
  }
  function mode(scopeKey: ScopeKey): Participation | undefined {
    if (scopeKey.split(':')[1] !== 'group') return;
    try { return policy(scopeKey).stored?.participation; }
    catch { return 'called'; }
  }
  function arrive(event: UnifiedMessageEvent, impulse: UnifiedImpulse) {
    if (event.chatType !== 'group') return;
    const scope = scopeKeyOf(event);
    const topic = JSON.stringify([scope, event.threadId]);
    const arrival = groupArrival(event);
    if (!arrival?.signal.aborted) {
      latest.get(topic)?.controller.abort();
      latest.delete(topic);
    }
    if (scope !== impulse.scopeKey || !groupAddress(event, scope)) return;
    try {
      const { stored, version } = policy(scope);
      if (!stored?.participation || !version) return;
      const target = socialTarget(event);
      impulse.meta = { ...impulse.meta, socialTarget: target, ...(event.images?.length ? { socialImage: true } : {}),
        ...(arrival && arrival.at < impulse.receivedAt ? { socialAt: arrival.at } : {}) };
      // Earlier lines in a transport batch still provide the setup for the
      // final line. They must neither speak nor cancel that newer opportunity.
      if (arrival?.signal.aborted) return;
      const lifetime = lifetimes.get(db);
      if (!lifetime || lifetime.aborted || !socialEnabled(db) || stored.participation === 'called'
        || !stored.enabled || !stored.allowedScopes.includes(scope) || target !== 'open' || !event.messageId
        || impulse.skipMemory || impulse.meta.sessionOnly || event.files?.length || event.audios?.length) return;
      if (latest.size >= 512) {
        const oldest = latest.keys().next().value!;
        latest.get(oldest)?.controller.abort();
        latest.delete(oldest);
      }
      latest.set(topic, { id: impulse.id, controller: new AbortController(), lifetime, arrival, version: JSON.stringify(version) });
    } catch { /* Unavailable policy: no opportunity. */ }
  }
  function ticket(impulse: UnifiedImpulse) {
    const entry = latest.get(JSON.stringify([impulse.scopeKey, impulse.meta?.threadId]));
    if (entry?.id !== impulse.id || entry.lifetime !== lifetimes.get(db) || entry.controller.signal.aborted || entry.arrival?.signal.aborted
      || entry.lifetime.aborted || !socialEnabled(db) || entry.version !== JSON.stringify(policy(impulse.scopeKey).version)) return;
    return entry;
  }
  function scene(cognitive: CognitiveLedger, event: UnifiedMessageEvent, impulse: UnifiedImpulse, persona: PersonaRecord, at: number,
    task = false) {
    const { scopeKey } = impulse;
    if (cognitive.longTermMode !== 'full' || !socialEnabled(db) || impulse.skipMemory || impulse.meta?.sessionOnly
      || !groupAddress(event, scopeKey) || !event.messageId || event.threadId !== impulse.meta?.threadId
      || impulse.kind !== 'message' || impulse.meta?.origin !== 'inbound' || event.platform !== impulse.adapterId
      || event.senderId !== impulse.senderId || (event.threadId !== undefined && (!event.threadId.trim() || event.threadId.length > 128))) return;
    const viewer = viewerOf(event, at);
    if (viewer.network !== impulse.network) return;
    const personaContext = personaContextOf(persona);
    const boundary = readBoundary(db, impulse, personaContext);
    const excluded = excludedSpeakers(db, scopeKey);
    const wall = cognitive.privacy.clause(viewer, 'a', { personaContext });
    const meta = `CASE WHEN json_valid(a.meta) THEN a.meta ELSE '{}' END`;
    const rows = db.prepare<unknown[], Omit<SceneLine, 'image'> & { atomId: string; image: number }>(`
      SELECT a.id AS atomId,a.message_id AS id,a.author_id AS speaker,substr(a.content,1,400) AS text,
        min(a.created_at,coalesce(json_extract(${meta},'$.socialAt'),a.created_at)) AS at,
        json_extract(${meta},'$.socialTarget') AS target,json_extract(${meta},'$.replyToMessageId') AS replyTo,
        json_extract(${meta},'$.threadId') AS thread,json_extract(${meta},'$.socialImage') AS image
      FROM atoms a WHERE a.scope_key=? AND a.visibility='group_shared' AND a.persona_id IS ? AND a.adapter_id=?
        AND a.kind='utterance' AND a.author_id IS NOT NULL AND a.message_id IS NOT NULL AND a.is_active=1
        AND a.created_at BETWEEN ? AND ? AND (${wall.sql}) AND ${learnableAtomSql('a', 'current')} AND ${eligibleReviewEvidenceSql('a')}
        AND (json_type(${meta},'$.modelUse') IS NULL OR a.id=?)
        AND json_extract(${meta},'$.origin')='inbound' AND json_extract(${meta},'$.impulseId')=a.id
        AND json_type(${meta},'$.source') IS NULL AND json_extract(${meta},'$.socialTarget') IN ('bot','other','open')
        AND (json_type(${meta},'$.sourceTrust') IS NULL OR json_extract(${meta},'$.sourceTrust')='inbound_group')
        AND a.author_id<>'unknown' AND a.author_id NOT IN (SELECT value FROM json_each(?))
        AND a.seq>? AND a.seq NOT IN (SELECT value FROM json_each(?))
        AND json_extract(${meta},'$.threadId') IS ?
        AND (a.id=? OR NOT EXISTS (SELECT 1 FROM turn_traces t WHERE t.impulse_id=a.id AND t.scope_key=a.scope_key
          AND t.outcome NOT IN ('committed','observed'))) ORDER BY a.seq DESC LIMIT 28`)
      .all(scopeKey, persona.memoryMode === 'persona' ? persona.id : null, event.platform, at - 180_000, at, ...wall.params,
        impulse.id, JSON.stringify(excluded), boundary?.floorSeq ?? 0, JSON.stringify(boundary?.excludedSeqs ?? []), event.threadId ?? null, impulse.id);
    const current = rows[0];
    if (!current || current.atomId !== impulse.id || current.id !== event.messageId || current.speaker !== event.senderId
      || excluded.includes(current.speaker)) return;
    const cue = event.images?.length ? localImageCue({ db, viewer, event, persona, now: at }) : '';
    if (cue) current.text = `${current.text} ${cue}`.trim();
    const lines = rows.reverse().map((row): SceneLine => ({
      id: row.id, speaker: row.speaker, at: row.at, text: row.text, target: row.target,
      ...(row.replyTo ? { replyTo: row.replyTo } : {}), ...(row.thread ? { thread: row.thread } : {}), ...(row.image ? { image: true } : {}),
    }));
    const view = readScene(lines);
    const history: ReturnType<typeof socialHistory> = task || view.task || current.target === 'other' ? {} : socialHistory({
      db, privacy: cognitive.privacy, scopeKey, personaContext, now: at, senderId: event.senderId, text: current.text, excluded, boundary, threadId: event.threadId,
    });
    const traits = profile(persona);
    if (history.callback && (traits.noTease || traits.tone === 'serious' || (traits.familiarOnly && !history.familiar))) {
      delete history.callback;
      delete history.hint;
    }
    return { view, history, excluded };
  }
  function addressed(cognitive: CognitiveLedger, event: UnifiedMessageEvent, impulse: UnifiedImpulse, persona: PersonaRecord, at: number) {
    if (!groupAddress(event, impulse.scopeKey) || event.skipMemory || event.synthetic || event.forwarded || !mode(impulse.scopeKey)) return;
    const route = socialRoute(event);
    const traits = profile(persona);
    const style = route === 'task' ? '认真处理明确任务，勿用玩笑替代答案。' : [
      traits.brevity === 'brief' ? '优先短句。' : '', traits.noTease ? '不要调侃他人。' : '',
      traits.tone === 'warm' ? '语气温和。' : traits.tone === 'serious' ? '认真直接。' : '',
    ].join('');
    try {
      const data = policy(impulse.scopeKey).stored?.participation ? scene(cognitive, event, impulse, persona, at, route === 'task') : undefined;
      const conversational = route !== 'task' && data && !data.view.task && data.view.current.target !== 'other' && !data.history.muted;
      const tone = conversational ? socialExpression(data.view, traits, data.history) : undefined;
      const history = conversational && !data.view.resolved && data.view.pace !== 'fast' && ['neutral', 'fun'].includes(data.view.mood)
        ? data.history.hint : undefined;
      return { route, hint: [style, tone, history].filter(Boolean).join('\n'), relatedIds: data?.view.related.map(row => row.id) };
    } catch { return { route, hint: style }; }
  }
  function close() {
    for (const entry of latest.values()) entry.controller.abort();
    latest.clear(); profiles.clear();
  }
  return { profile, mode, policy, arrive, ticket, scene, addressed, close };
}
export type SocialRoom = ReturnType<typeof createSocialRoom>;
