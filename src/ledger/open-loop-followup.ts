import type { Database } from 'better-sqlite3';

/** Called in the distiller transaction so a committed loop has exactly one follow-up. */
export function enqueueOpenLoopFollowup(db: Database, claimId: string, dueAt: number, at: number): void {
  db.prepare(`INSERT INTO atoms (id, kind, scope_key, persona_id, visibility, content, directive_json, created_at)
    SELECT ?, 'directive', scope_key, persona_id, visibility, content,
      json_object('kind','followup','dueAt',?,'reason',content,'status','pending','attempts',0,'openLoopId',id), ?
    FROM atoms WHERE id = ? AND kind = 'claim'`).run(`followup:${claimId}`, dueAt, at, claimId);
}
