import type { Database } from 'better-sqlite3';
import type { PersonaContext, PrivacyViewer, PrivacyWall, ScopeKey, UnifiedImpulse } from '../contracts.ts';
import type { SourceInvalidation } from '../engine/contracts.ts';
import { parseScopeKey } from './scope-key.ts';

/** A processing hold is not a memory preference: session-only messages are
 * usable in this chat, but a pending/rejected source must not reach a second
 * model request (including background processing). Never copy source text. */
export type SourceHold = 'pending' | 'blocked' | 'uncertain' | 'recalled' | 'edited';
export type FilterStage = 'input' | 'output' | 'unknown';

export function settleInputs(db: Database, scopeKey: ScopeKey, ids: readonly string[], hold?: SourceHold) {
  if (!ids.length) return;
  // CAS: a late successful completion cannot re-enable an edited/recalled row.
  db.prepare(`UPDATE atoms SET meta = CASE WHEN ? IS NULL THEN json_remove(meta,'$.modelUse')
    ELSE json_set(meta,'$.modelUse',?) END
    WHERE scope_key=? AND kind='utterance' AND id IN (SELECT value FROM json_each(?))
      AND CASE WHEN json_valid(meta) THEN json_extract(meta,'$.modelUse')='pending' END`)
    .run(hold ?? null, hold ?? null, scopeKey, JSON.stringify(ids));
}

/** Look only at the previous addressed attempt by this sender in this thread.
 * A whole-prompt refusal cannot identify the offending user or source. Use a
 * clean dynamic window on their next independent turn, not a room-wide reset. */
export function needsCleanWindow(db: Database, privacy: PrivacyWall, viewer: PrivacyViewer,
  personaContext: PersonaContext, impulse: UnifiedImpulse): boolean {
  if (impulse.skipMemory || !impulse.senderId || impulse.meta?.origin !== 'inbound') return false;
  const wall = privacy.clause(viewer, 'a', { personaContext });
  const row = db.prepare<unknown[], { state: string | null }>(`SELECT json_extract(a.meta,'$.modelUse') AS state
    FROM atoms a WHERE a.scope_key=? AND a.adapter_id=? AND a.kind='utterance' AND a.author_id=?
    AND a.visibility=? AND ${wall.sql} AND json_valid(a.meta) AND json_extract(a.meta,'$.origin')='inbound'
    AND json_extract(a.meta,'$.threadId') IS ? AND json_extract(a.meta,'$.observed') IS NOT 1
    AND json_extract(a.meta,'$.modelUse') IS NOT 'pending' ORDER BY a.seq DESC LIMIT 1`)
    .get(impulse.scopeKey, impulse.adapterId ?? null, impulse.senderId, impulse.chatType === 'group' ? 'group_shared' : 'private',
      ...wall.params, impulse.meta.threadId ?? null);
  return row?.state === 'uncertain';
}

/** A transport notice may only *restrict* the exact original. No inference
 * from message adjacency, user-supplied quotes, current bot binding or names.
 * Look up the partition key only; full row authorization precedes all use. */
export function invalidateRecordedSource(db: Database, privacy: PrivacyWall, key: ScopeKey, notice: SourceInvalidation): boolean {
  const parsed = parseScopeKey(key);
  if (!parsed) return false;
  const visibility = parsed.chatType === 'group' ? 'group_shared' : 'private';
  const viewer: PrivacyViewer = { scopeKey: key, chatType: parsed.chatType, network: parsed.network };
  return db.transaction(() => {
    const owner = db.prepare<unknown[], { persona_id: string | null }>(`SELECT persona_id FROM atoms WHERE scope_key=?
      AND adapter_id=? AND message_id=? AND author_id=? AND kind='utterance' AND visibility=?`)
      .get(key, notice.platform, notice.messageId, notice.senderId, visibility);
    if (!owner) return false;
    const partition = owner.persona_id;
    const wall = privacy.clause(viewer, 'a', partition === null ? undefined : {
      personaContext: { personaId: partition, memoryMode: 'persona' },
    });
    const row = db.prepare<unknown[], { id: string }>(`SELECT a.id FROM atoms a WHERE a.scope_key=? AND a.adapter_id=?
      AND a.message_id=? AND a.author_id=? AND a.kind='utterance' AND a.visibility=? AND a.persona_id IS ?
      AND ${wall.sql} AND CASE WHEN json_valid(a.meta) THEN json_extract(a.meta,'$.origin')='inbound'
        AND json_extract(a.meta,'$.threadId') IS ? END`)
      .get(key, notice.platform, notice.messageId, notice.senderId, visibility, partition, ...wall.params, notice.threadId ?? null);
    if (!row) return false;
    // The original and its own assistant reply are no longer model evidence.
    // Propagate the veto through exact in-partition evidence links, not through
    // similarity or relatedness. The original transcript is never rewritten.
    db.prepare(`WITH RECURSIVE dependent(id) AS (
      SELECT ? UNION SELECT id FROM atoms WHERE scope_key=? AND persona_id IS ? AND visibility=? AND kind='utterance'
        AND author_id IS NULL AND CASE WHEN json_valid(meta) THEN json_extract(meta,'$.source')='reply.send'
          AND json_extract(meta,'$.impulseId')=? END
      UNION SELECT a.id FROM dependent d JOIN links l ON l.dst_id=d.id JOIN atoms a ON a.id=l.src_id
        WHERE l.relation='DERIVED_FROM' AND l.scope_key=? AND l.visibility=? AND a.scope_key=? AND a.visibility=?
          AND a.persona_id IS ? AND ${wall.sql}
    ) UPDATE atoms SET meta=json_set(meta,'$.modelUse',?) WHERE id IN (SELECT id FROM dependent)
      AND scope_key=? AND visibility=? AND persona_id IS ? AND json_valid(meta)`)
      .run(row.id, key, partition, visibility, row.id, key, visibility, key, visibility, partition, ...wall.params,
        notice.kind === 'recall' ? 'recalled' : 'edited', key, visibility, partition);
    return true;
  }).immediate();
}

/** Do not refetch a withdrawn quote from a provider, including when a room
 * later switches to a different persona or isolated sessions. No text read. */
export function withheldMessage(db: Database, key: ScopeKey, adapter: string, messageId: string): boolean {
  return !!db.prepare(`SELECT 1 FROM atoms WHERE scope_key=? AND adapter_id=? AND message_id=? AND kind='utterance'
    AND CASE WHEN json_valid(meta) THEN json_type(meta,'$.modelUse') IS NOT NULL ELSE 1 END`)
    .get(key, adapter, messageId);
}
