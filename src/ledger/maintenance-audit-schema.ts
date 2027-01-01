/** One append-only receipt for each explicit, scoped maintenance reset. No before-images or secrets. */
export const AUDIT_TABLES = ['memory_maintenance_audit'] as const;
export const AUDIT_DDL = [
  `CREATE TABLE IF NOT EXISTS memory_maintenance_audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    scope_key TEXT NOT NULL,
    module TEXT NOT NULL CHECK (module IN ('recall','retention','episodes','reconciliation','timezone')),
    atom_seq INTEGER,
    created_at INTEGER NOT NULL CHECK (typeof(created_at)='integer' AND created_at>0),
    CHECK ((module='retention' AND atom_seq IS NOT NULL AND atom_seq>0) OR (module<>'retention' AND atom_seq IS NULL))
  );`,
  `CREATE INDEX IF NOT EXISTS idx_memory_maintenance_scope ON memory_maintenance_audit(scope_key,seq DESC);`,
  `CREATE TRIGGER IF NOT EXISTS trg_memory_maintenance_no_update BEFORE UPDATE ON memory_maintenance_audit
    BEGIN SELECT RAISE(ABORT, 'Maintenance receipts are append-only'); END;`,
  `CREATE TRIGGER IF NOT EXISTS trg_memory_maintenance_no_delete BEFORE DELETE ON memory_maintenance_audit
    BEGIN SELECT RAISE(ABORT, 'Maintenance receipts are append-only'); END;`,
] as const;
