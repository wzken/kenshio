import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LEDGER_SCHEMA_VERSION,
  initLedgerSchema,
  recoverInterruptedTurns,
} from '../../src/ledger/schema.ts';
import { openLedgerDb } from './ledger-test-utils.ts';

describe('P5.2 storage hygiene (current layout, partial indexes, crash recovery)', () => {
  let db: Database.Database | undefined;

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  it('records only the current version and refuses to overwrite a newer ledger schema', () => {
    db = openLedgerDb();
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'schema_migrations'").get()).toBeUndefined();
    expect(db.prepare("SELECT value FROM ledger_meta WHERE key = 'schema_version'").pluck().get()).toBe(String(LEDGER_SCHEMA_VERSION));

    db.prepare("UPDATE ledger_meta SET value = '999' WHERE key = 'schema_version'").run();
    expect(() => initLedgerSchema(db!)).toThrow(/Unsupported ledger schema version 999/);
    expect(db.prepare("SELECT value FROM ledger_meta WHERE key = 'schema_version'").pluck().get()).toBe('999');
  });

  it('uses both atoms partial indexes in EXPLAIN QUERY PLAN', () => {
    db = openLedgerDb();
    const observedPlan = (
      db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT seq FROM atoms
           WHERE scope_key = ? AND visibility = ?
             AND COALESCE(CASE WHEN json_valid(meta) THEN json_extract(meta, '$.observed') END, 0) = 1
           ORDER BY seq DESC LIMIT 10`,
        )
        .all('qq:group:100', 'group_shared') as Array<{ detail: string }>
    ).map((row) => row.detail).join('\n');
    expect(observedPlan).toContain('idx_atoms_scope_observed');

    const directivePlan = (
      db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT id FROM atoms
           WHERE kind = 'directive'
             AND COALESCE(json_extract(directive_json, '$.status'), 'pending') IN ('pending', 'sending')
           ORDER BY json_extract(directive_json, '$.dueAt') ASC LIMIT 20`,
        )
        .all() as Array<{ detail: string }>
    ).map((row) => row.detail).join('\n');
    expect(directivePlan).toContain('idx_atoms_directive_pending');
  });

  it('only settles running turns during explicit runtime recovery, not schema validation', () => {
    db = openLedgerDb();
    db.prepare(
      `INSERT INTO turn_traces (
         id, impulse_id, scope_key, route, impulse_json, outcome, started_at, finished_at
       ) VALUES ('crashed', 'impulse-crashed', 'qq:group:1', 'chat', '{}', 'running', 3, 0)`,
    ).run();
    initLedgerSchema(db);
    expect(db.prepare('SELECT outcome FROM turn_traces').pluck().get()).toBe('running');
    recoverInterruptedTurns(db, 8);
    recoverInterruptedTurns(db, 9);

    const rows = db
      .prepare('SELECT id, outcome, finished_at, error FROM turn_traces ORDER BY started_at')
      .all() as Array<{ id: string; outcome: string; finished_at: number; error: string | null }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'crashed',
      outcome: 'interrupted',
      finished_at: 8,
      error: 'process_interrupted',
    });
  });
});
