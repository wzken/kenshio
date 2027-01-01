import type { Database } from 'better-sqlite3';
import type { ScopeKey } from '../contracts.ts';
import { createPrivacyWall, parseScopeKey } from './privacy.ts';
import { memoryConsentSnapshot, memoryConsentText } from './memory-consent.ts';
import { appointmentClause } from './connection.ts';
import { connectionTopic } from './semantic-memory.ts';

/** A damaged or unavailable consent store must not resume automatic contact. */
export function companionPaused(db: Database, scopeKey: ScopeKey): boolean {
  const scope = parseScopeKey(scopeKey);
  if (scope?.chatType !== 'private') return false;
  try { return !!db.prepare('SELECT 1 FROM companion_pauses WHERE scope_key=?').get(scopeKey); }
  catch { return true; }
}

/** Pause applies to contact at this address, irrespective of the active persona. Repeat
 * before clearing the pause in the resume transaction to catch work added while paused,
 * including when no scheduler was running. Never change a source atom or an outbox receipt. */
export function cancelCompanionFollowups(db: Database, scopeKey: ScopeKey, now: number): void {
  const scope = parseScopeKey(scopeKey);
  if (scope?.chatType !== 'private' || scope.network === 'persona' || !Number.isSafeInteger(now) || now < 0) {
    throw new Error('Invalid companion pause');
  }
  db.prepare(`UPDATE atoms SET directive_json = json_set(json_remove(directive_json,'$.sendingAt'),
      '$.status','cancelled','$.cancelledAt',?,'$.cancelReason','companion_paused')
    WHERE scope_key=? AND kind='directive' AND EXISTS (SELECT 1 FROM companion_pauses WHERE scope_key=?)
      AND CASE WHEN json_valid(directive_json) THEN json_extract(directive_json,'$.kind')='followup'
        AND COALESCE(json_extract(directive_json,'$.status'),'pending') IN ('pending','sending') END`)
    .run(now, scopeKey, scopeKey);
}

/** A grant alone never authorizes delivery. The caller must also recheck the live book,
 * eligibility, subsequent withdrawals, delivery state and every existing proactive gate. */
export function hasCompanionConsent(db: Database, scopeKey: ScopeKey, sourceId: string, id: string, dueAt: number, now: number): boolean {
  const scope = parseScopeKey(scopeKey);
  if (!scope || scope.chatType !== 'private' || scope.network === 'persona' || !Number.isSafeInteger(now)
    || !Number.isSafeInteger(dueAt) || dueAt + 86_400_000 <= now || companionPaused(db, scopeKey)) return false;
  try {
    const sources = appointmentClause(createPrivacyWall(db), scopeKey, now);
    const row = db.prepare<unknown[], { attendee: string; content: string; consentText: string }>(`
      SELECT c.attendee, a.content, ${memoryConsentText('a')} AS consentText FROM companion_consents c
      JOIN atoms a ON a.id=c.source_id AND a.scope_key=c.scope_key AND a.author_id=c.attendee
      JOIN care_appointments appointment ON appointment.scope_key=c.scope_key AND appointment.source_id=c.source_id
        AND appointment.id=c.appointment_id AND appointment.status='scheduled' AND appointment.due_at=c.due_at
      WHERE c.scope_key=? AND c.source_id=? AND c.appointment_id=? AND c.due_at=? AND c.confirmed_at<=?
        AND c.confirmed_at>=a.created_at AND c.confirmed_at<c.due_at AND c.due_at-c.confirmed_at<=2592000000
        AND (${sources.sql})`)
      .get(scopeKey, sourceId, id, dueAt, now, ...sources.params);
    const topic = row && connectionTopic(row.content);
    if (!row || !topic || row.attendee !== (scope.network === 'web' ? 'web-guest' : scope.targetId)) return false;
    const { restricted } = memoryConsentSnapshot(db, scopeKey);
    return !restricted(row.consentText) && !restricted(`${row.content} ${topic}`);
  } catch { return false; }
}
