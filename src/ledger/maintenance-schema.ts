/** Maintenance data is not a generic KV store. The empty scope is used only by
 * global scanners; the empty persona identifies the shared partition. */
export const MAINTENANCE_TABLES = [
  'maintenance_cursors', 'maintenance_settings', 'portrait_review_batches', 'retired_core_revisions',
] as const;

export const MAINTENANCE_DDL = [
  `CREATE TABLE IF NOT EXISTS maintenance_cursors (
    stage TEXT NOT NULL CHECK (stage IN ('episodes','reconciliation','profiles')),
    scope_key TEXT NOT NULL DEFAULT '',
    persona_id TEXT NOT NULL DEFAULT '',
    last_seq INTEGER NOT NULL CHECK (typeof(last_seq)='integer' AND last_seq BETWEEN 0 AND 9007199254740991),
    updated_at INTEGER NOT NULL CHECK (typeof(updated_at)='integer' AND updated_at BETWEEN 0 AND 8640000000000000),
    CHECK ((stage='profiles' AND scope_key<>'') OR (stage<>'profiles' AND persona_id='')),
    PRIMARY KEY (stage,scope_key,persona_id)
  );`,
  `CREATE TABLE IF NOT EXISTS maintenance_settings (
    id INTEGER PRIMARY KEY CHECK (id=1),
    paused INTEGER NOT NULL CHECK (paused IN (0,1)),
    updated_at INTEGER NOT NULL CHECK (typeof(updated_at)='integer' AND updated_at BETWEEN 0 AND 8640000000000000)
  );`,
  `CREATE TABLE IF NOT EXISTS portrait_review_batches (
    review_id TEXT NOT NULL PRIMARY KEY,
    scope_key TEXT NOT NULL,
    persona_id TEXT NOT NULL DEFAULT '',
    through_seq INTEGER NOT NULL CHECK (typeof(through_seq)='integer' AND through_seq BETWEEN 1 AND 9007199254740991),
    review_count INTEGER NOT NULL CHECK (typeof(review_count)='integer' AND review_count BETWEEN 1 AND 3),
    updated_at INTEGER NOT NULL CHECK (typeof(updated_at)='integer' AND updated_at BETWEEN 0 AND 8640000000000000)
  );`,
  `CREATE INDEX IF NOT EXISTS idx_portrait_review_batches_partition ON portrait_review_batches(scope_key,persona_id);`,
  `CREATE TABLE IF NOT EXISTS retired_core_revisions (
    scope_key TEXT NOT NULL,
    persona_id TEXT NOT NULL DEFAULT '',
    block_key TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (typeof(revision)='integer' AND revision BETWEEN 1 AND 9007199254740991),
    retired_at INTEGER NOT NULL CHECK (typeof(retired_at)='integer' AND retired_at BETWEEN 0 AND 8640000000000000),
    PRIMARY KEY (scope_key,persona_id,block_key)
  );`,
] as const;
