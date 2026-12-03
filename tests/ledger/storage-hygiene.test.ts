import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LEDGER_SCHEMA_VERSION,
  initLedgerSchema,
} from '../../src/ledger/schema.ts';
import { openLedgerDb } from './ledger-test-utils.ts';

describe('P5.2 storage hygiene (schema migrations, partial indexes, crash repair)', () => {
  let db: Database.Database | undefined;

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  it('records schema_migrations and refuses to overwrite a newer ledger schema', () => {
    db = openLedgerDb();
    const migration = db
      .prepare('SELECT version, name FROM schema_migrations ORDER BY version DESC LIMIT 1')
      .get() as { version: number; name: string } | undefined;
    expect(migration).toMatchObject({ version: LEDGER_SCHEMA_VERSION, name: 'scoped_message_identity' });

    db.prepare("UPDATE ledger_meta SET value = '999' WHERE key = 'schema_version'").run();
    expect(() => initLedgerSchema(db!)).toThrow(/newer than supported/);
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

  it('repairs crashed running rows to interrupted', () => {
    db = openLedgerDb();
    db.prepare(
      `INSERT INTO turn_traces (
         id, impulse_id, scope_key, route, impulse_json, outcome, started_at, finished_at
       ) VALUES ('crashed', 'impulse-crashed', 'qq:group:1', 'chat', '{}', 'running', 3, 0)`,
    ).run();
    initLedgerSchema(db);

    const rows = db
      .prepare('SELECT id, outcome, finished_at, error FROM turn_traces ORDER BY started_at')
      .all() as Array<{ id: string; outcome: string; finished_at: number; error: string | null }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'crashed',
      outcome: 'interrupted',
      finished_at: 3,
      error: 'process_interrupted',
    });
  });
});
