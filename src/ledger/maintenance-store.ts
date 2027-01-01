import type { Database } from 'better-sqlite3';
import type { ScopeKey } from '../contracts.ts';
import { parseScopeKey } from './scope-key.ts';

type Scan = 'episodes' | 'reconciliation';
type Cursor = { last_seq: number; updated_at: number };

function scanScope(scopeKey?: ScopeKey) {
  if (scopeKey === undefined) return '';
  const scope = parseScopeKey(scopeKey);
  if (!scope || scope.network === 'persona') throw new Error('Invalid maintenance scope');
  return scopeKey;
}

const validTime = (at: number) => Number.isSafeInteger(at) && at >= 0 && at <= 8.64e15;

/** A missing row starts a new scan; a corrupt position is never treated as an empty partition. */
export function readLedgerCursor(db: Database, stage: Scan, scopeKey?: ScopeKey): number {
  const cursor = db.prepare<unknown[], Cursor>(`SELECT last_seq,updated_at FROM maintenance_cursors
    WHERE stage=? AND scope_key=? AND persona_id=''`).get(stage, scanScope(scopeKey));
  if (!cursor) return 0;
  if (!Number.isSafeInteger(cursor.last_seq) || cursor.last_seq < 0 || !validTime(cursor.updated_at)) throw new Error('Invalid ledger cursor');
  return cursor.last_seq;
}

export function advanceLedgerCursor(db: Database, stage: Scan, scopeKey: ScopeKey | undefined, expected: number, next: number, at: number) {
  db.transaction(() => {
    if (readLedgerCursor(db, stage, scopeKey) !== expected) throw new Error('Maintenance cursor changed');
    if (!Number.isSafeInteger(next) || next < 0 || !validTime(at)) throw new Error('Invalid ledger cursor');
    db.prepare(`INSERT INTO maintenance_cursors(stage,scope_key,last_seq,updated_at) VALUES (?,?,?,?)
      ON CONFLICT(stage,scope_key,persona_id) DO UPDATE SET last_seq=excluded.last_seq,updated_at=excluded.updated_at`)
      .run(stage, scanScope(scopeKey), next, at);
  }).immediate();
}

export function maintenancePaused(db: Database): boolean {
  const row = db.prepare<[], { paused: number; updated_at: number }>('SELECT paused,updated_at FROM maintenance_settings WHERE id=1').get();
  if (!row) return false;
  if ((row.paused !== 0 && row.paused !== 1) || !validTime(row.updated_at)) throw new Error('Invalid automatic memory schedule');
  return row.paused === 1;
}

export function changeMaintenancePause(db: Database, paused: boolean, at: number): boolean {
  return db.transaction(() => {
    if (maintenancePaused(db) === paused) return false;
    db.prepare(`INSERT INTO maintenance_settings(id,paused,updated_at) VALUES(1,?,?)
      ON CONFLICT(id) DO UPDATE SET paused=excluded.paused,updated_at=excluded.updated_at`).run(Number(paused), at);
    return true;
  }).immediate();
}

/** Preserve the generation when an editor deletes and later recreates the same field. */
export function retiredRevision(db: Database, scopeKey: ScopeKey, key: string, personaId?: string): number {
  const row = db.prepare<unknown[], { revision: number; retired_at: number }>(`SELECT revision,retired_at FROM retired_core_revisions
    WHERE scope_key=? AND persona_id=? AND block_key=?`).get(scopeKey, personaId ?? '', key);
  if (!row) return 0;
  if (!Number.isSafeInteger(row.revision) || row.revision < 1 || !validTime(row.retired_at)) throw new Error('Invalid retired core revision');
  return row.revision;
}

export function retireBlock(db: Database, scopeKey: ScopeKey, key: string, personaId: string | undefined, revision: number) {
  if (!db.inTransaction || !Number.isSafeInteger(revision) || retiredRevision(db, scopeKey, key, personaId) >= revision) {
    throw new Error('Invalid retired core revision');
  }
  db.prepare(`INSERT INTO retired_core_revisions(scope_key,persona_id,block_key,revision,retired_at) VALUES(?,?,?,?,?)
    ON CONFLICT(scope_key,persona_id,block_key) DO UPDATE SET revision=excluded.revision,retired_at=excluded.retired_at`)
    .run(scopeKey, personaId ?? '', key, revision, Date.now());
}
