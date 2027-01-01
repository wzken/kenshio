import type { Database } from 'better-sqlite3';
import type { PrivacyWall, ProactiveConfig, ProactivePolicyContext, ScopeKey } from '../../contracts.ts';
import { readCare, type CarePolicy } from '../../ledger/care.ts';
import { companionPaused, hasCompanionConsent } from '../../ledger/companion-consent.ts';
import { appointmentClause, connectionCareKey, connectionFollowups, connectionSources, connectionTopic, type ConnectionFollowup } from '../../ledger/connection.ts';
import { memoryDate, memoryDayBounds } from '../../ledger/memory-time.ts';
import { evaluateProactivePolicy, resolveProactiveTimeZone } from './policy.ts';
import { proactiveClockFormatter, validProactiveTimezone } from './validation.ts';
import type { ProactiveSignalReport } from './signals.ts';

const HOUR = 3_600_000;

export interface CareToken {
  revision: number;
  event: ConnectionFollowup;
}

export const careKey = connectionCareKey;
export function careText(event: ConnectionFollowup) {
  if (connectionTopic(event.content) !== event.content) throw new Error('invalid care topic');
  return `之前提到的${event.content}，还顺利吗？想聊的时候我在。`;
}

function allowedTime(at: number, timezone: string, policy: CarePolicy) {
  const clock = proactiveClockFormatter(timezone)?.format(at);
  if (!clock) return false;
  return policy.start < policy.end ? policy.start <= clock && clock < policy.end : clock >= policy.start || clock < policy.end;
}

// Explicit appointments and proactive directives must not both contact someone about the same source.
function otherReminder(db: Database, privacy: PrivacyWall, scopeKey: ScopeKey, id: string) {
  const viewer = { scopeKey, network: scopeKey.split(':')[0]!, chatType: 'private' as const };
  const wall = privacy.clause(viewer, 'a');
  // A malformed reminder could refer to this appointment. Never assume that it does not.
  return !!db.prepare(`SELECT 1 FROM atoms a WHERE a.scope_key=? AND a.visibility='private' AND a.kind='directive'
    AND a.is_active=1 AND ${wall.sql} AND CASE WHEN NOT json_valid(a.directive_json) THEN 1
    WHEN json_type(a.directive_json) <> 'object' THEN 1 ELSE json_extract(a.directive_json,'$.sourceAtomId')=? OR EXISTS (
      SELECT 1 FROM links l WHERE l.scope_key=a.scope_key AND l.visibility=a.visibility AND l.relation='DERIVED_FROM'
        AND l.src_id=json_extract(a.directive_json,'$.openLoopId') AND l.dst_id=?) END LIMIT 1`)
    .get(scopeKey, ...wall.params, id, id);
}

export function careSignal(at: number, lastHumanAt?: number): ProactiveSignalReport {
  return { signals: [{ motive: 'follow_up', score: 0.65 }], motive: 'follow_up', totalScore: 0.65,
    // No event text or topic goes to the judge, trace or chat model.
    signalHint: '已授权的私聊跟进已到期', hasSignal: true, lastHumanAt, latestHumanText: '', unansweredQuestion: false,
    pauseSec: lastHumanAt === undefined ? null : Math.max(0, Math.floor((at - lastHumanAt) / 1000)) };
}

/** Keep the independent care revision available for pause/release without inventing a local day. */
export function invalidCareTimezone(db: Database, scopeKey: ScopeKey, now: number, draft?: CarePolicy) {
  const settings = readCare(db, scopeKey);
  return { token: undefined, view: { ...settings, policy: draft ?? settings.policy, now, timezone: null,
    reason: 'invalid_timezone', today: null, streak: null, recent: [], waitUntil: null,
    proactive: false, allowed: false, followUp: false, judge: false, quiet: null,
    skipped: 0, pending: null, companionPaused: companionPaused(db, scopeKey), awaitingConsent: null, appointments: [] } };
}

export function assessCare(db: Database, privacy: PrivacyWall, scopeKey: ScopeKey, config: ProactiveConfig,
  context: ProactivePolicyContext, available: boolean, personaEnabled: boolean, draft?: CarePolicy) {
  const { now } = context;
  if ((config.timezone !== undefined && !validProactiveTimezone(config.timezone))
    || (config.quietHours?.timezone !== undefined && !validProactiveTimezone(config.quietHours.timezone))) {
    return invalidCareTimezone(db, scopeKey, now, draft);
  }
  const settings = readCare(db, scopeKey);
  const policy = draft ?? settings.policy;
  const timezone = resolveProactiveTimeZone(config.quietHours, config);
  const inWindow = allowedTime(now, timezone, policy);
  const [start, end] = memoryDayBounds(memoryDate(now, timezone), timezone);
  const today = db.prepare<unknown[], { n: number }>(`SELECT count(*) AS n FROM effect_outbox
    WHERE scope_key=? AND idempotency_key GLOB 'care:*' AND created_at>=? AND created_at<?`).get(scopeKey, start, end)!.n;
  const recent = db.prepare<unknown[], { at: number; status: string; repliedAt: number | null }>(`
    SELECT delivered_at AS at, status, replied_at AS repliedAt FROM proactive_feedback WHERE scope_key=? AND action_tier!='react'
    ORDER BY delivered_at DESC,id DESC LIMIT 8`).all(scopeKey);
  const streak = context.streak ?? 0;
  const backoff = streak > 0 && recent.length ? recent[0]!.at + Math.min(168, policy.backoffHours * 2 ** (streak - 1)) * HOUR : 0;
  const waitUntil = Math.max(backoff, config.suppressedUntil ?? 0,
    (context.lastBotAt ?? 0) + (config.cooldownMinutes ?? 0) * 60_000,
    (context.lastHumanAt ?? 0) + (config.followUp?.minSilenceMinutes ?? 0) * 60_000);
  const pausedByOwner = companionPaused(db, scopeKey);
  const events = available && personaEnabled && !pausedByOwner ? connectionFollowups(db, scopeKey, now) : [];
  const source = connectionSources(db, appointmentClause(privacy, scopeKey, now), events.map(e => e.sourceId));
  const visible = events.filter(e => source.has(e.sourceId) && e.content === connectionTopic(e.content));
  const attempted = db.prepare('SELECT status FROM effect_outbox WHERE scope_key=? AND idempotency_key=?');
  const candidates = visible.filter(e => !attempted.get(scopeKey, careKey(e.id)) && !otherReminder(db, privacy, scopeKey, e.sourceId));
  // Staff may propose a date, but only the attendee can authorize this exact appointment.
  const pending = candidates.filter(e => hasCompanionConsent(db, scopeKey, e.sourceId, e.id, e.dueAt, now));
  const awaitingConsent = candidates.length - pending.length;
  const next = pending[0];
  const decision = evaluateProactivePolicy(config, context);
  const reason = !available ? 'unavailable' : !personaEnabled ? 'persona_disabled' : pausedByOwner ? 'companion_paused'
    : !draft && !settings.managed ? 'unmanaged'
    : !policy.enabled ? 'paused' : !config.enabled ? 'disabled' : !config.allowedScopes.includes(scopeKey) ? 'scope_not_allowed'
    : !config.followUp?.enabled ? 'follow_up_disabled' : !next && awaitingConsent ? 'awaiting_consent'
    : !next ? (visible.length ? 'duplicate' : 'no_event')
    : next.dueAt > now ? 'not_due' : !inWindow ? 'outside_window' : today >= policy.dailyLimit ? 'care_daily'
    : backoff > now ? 'backoff' : waitUntil > now ? 'cooldown' : !decision.allow ? decision.rejectedBy ?? 'policy_rejected' : null;
  return { token: next && !reason ? { revision: settings.revision, event: next } : undefined,
    view: { ...settings, policy, now, timezone, reason, today, streak, recent, waitUntil: waitUntil > now ? waitUntil : null,
      proactive: config.enabled, allowed: config.allowedScopes.includes(scopeKey), followUp: config.followUp?.enabled === true,
      judge: config.judge?.enabled === true, quiet: config.quietHours ?? null,
      skipped: visible.length - candidates.length, pending: pending.length, companionPaused: pausedByOwner,
      awaitingConsent: available && personaEnabled && !pausedByOwner ? awaitingConsent : null,
      appointments: pending.slice(0, 8).map(item => ({ topic: item.content, dueAt: item.dueAt, expiresAt: item.expiresAt, message: careText(item) })),
    } };
}

export type CareInspector = (scopeKey: ScopeKey, at: number, draft?: CarePolicy) => ReturnType<typeof assessCare>['view'];
export const careInspectors = new WeakMap<Database, CareInspector>();
