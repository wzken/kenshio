import type { Database } from 'better-sqlite3';

const KEY_PREFIX = 'proactive:openloop:';
const OPEN_LOOP_GRACE_MS = 7 * 86_400_000;

export function openLoopKey(id: string): string {
  return `${KEY_PREFIX}${id}`;
}

export function isOpenLoopKey(key: string): boolean {
  return key.startsWith(KEY_PREFIX);
}

export function openLoopExpiry(dueAt: number): number {
  return dueAt + OPEN_LOOP_GRACE_MS;
}

const META = "CASE WHEN json_valid(a.meta) THEN a.meta ELSE '{}' END";
export const OPEN_LOOP_STATUS = `json_extract(${META}, '$.openLoop.status')`;
export const OPEN_LOOP_DUE = `json_extract(${META}, '$.openLoop.dueAt')`;

export function openLoopIsDue(db: Database, id: string, at: number): boolean {
  return Boolean(db.prepare(
    `SELECT 1 FROM atoms a WHERE a.id = ? AND a.kind = 'claim' AND a.is_active = 1
     AND a.expires_at > ? AND ${OPEN_LOOP_STATUS} = 'open'
     AND typeof(${OPEN_LOOP_DUE}) = 'integer' AND ${OPEN_LOOP_DUE} <= ?`,
  ).get(id, at, at));
}

export function resolveOpenLoop(db: Database, loopId: string, resultId: string, now: number): void {
  const changed = db.prepare(
    `UPDATE atoms AS a SET meta = json_set(meta, '$.openLoop.status', 'resolved', '$.openLoop.resolvedAt', ?)
     WHERE id = ? AND ${OPEN_LOOP_STATUS} = 'open'`,
  ).run(now, loopId);
  if (changed.changes !== 1) throw new Error('open loop is no longer open');
  db.prepare(
    `INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, evidence, created_at)
     SELECT ?, id, 'RELATES', scope_key, visibility, 'open_loop_resolved', ? FROM atoms WHERE id = ?`,
  ).run(resultId, now, loopId);
}
