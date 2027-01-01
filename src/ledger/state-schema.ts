/** Shared-scope product state. Only bounded lists of field names / evidence IDs use JSON.
 * An empty portrait uid denotes the conversation itself, never an individual user. */
export const STATE_TABLES = [
  'memory_policies', 'memory_retention', 'portrait_policies', 'portrait_history', 'relationship_books',
  'relationship_events', 'temporary_states', 'care_appointments', 'care_policies', 'care_used',
  'memory_usage_daily', 'memory_usage_stages',
] as const;

const presets = "('baseline','balanced','compact','lean')";
const version = "INTEGER NOT NULL CHECK (typeof(revision)='integer' AND revision BETWEEN 1 AND 9007199254740991)";
const updated = "INTEGER NOT NULL CHECK (typeof(updated_at)='integer' AND updated_at BETWEEN 0 AND 8640000000000000)";
const scope = 'TEXT NOT NULL CHECK (length(scope_key) BETWEEN 1 AND 512)';
const source = 'TEXT NOT NULL CHECK (length(source_id) BETWEEN 1 AND 512)';
const eventReference = 'FOREIGN KEY (scope_key, source_id) REFERENCES relationship_events(scope_key, source_id)';

export const STATE_DDL = [
  `CREATE TABLE IF NOT EXISTS memory_policies (
    scope_key ${scope} PRIMARY KEY, preset TEXT NOT NULL CHECK (preset IN ${presets}),
    previous TEXT CHECK (previous IN ${presets}), revision ${version},
    updated_at ${updated}, report_id TEXT, CHECK (previous IS NOT NULL OR (preset='baseline' AND report_id IS NULL))
  )`,
  `CREATE TABLE IF NOT EXISTS memory_retention (
    atom_seq INTEGER PRIMARY KEY REFERENCES atoms(seq), atom_id TEXT NOT NULL,
    scope_key ${scope}, mode TEXT NOT NULL CHECK (mode IN ('auto','boost','lower')),
    revision ${version}, updated_at ${updated}
  )`,
  `CREATE INDEX IF NOT EXISTS idx_memory_retention_scope ON memory_retention(scope_key, mode, updated_at)`,
  `CREATE INDEX IF NOT EXISTS idx_memory_retention_seq ON memory_retention(scope_key, atom_seq)`,
  `CREATE TABLE IF NOT EXISTS portrait_policies (
    scope_key ${scope}, uid TEXT NOT NULL CHECK (length(uid) <= 128), revision ${version},
    suggestions_enabled INTEGER NOT NULL CHECK (suggestions_enabled IN (0,1)),
    protected_json TEXT NOT NULL CHECK (json_valid(protected_json) AND json_type(protected_json)='array' AND json_array_length(protected_json) <= 5),
    dismissed_json TEXT NOT NULL CHECK (json_valid(dismissed_json) AND json_type(dismissed_json)='array' AND json_array_length(dismissed_json) <= 100),
    history_count INTEGER NOT NULL DEFAULT 0 CHECK (history_count BETWEEN 0 AND 30),
    PRIMARY KEY(scope_key, uid)
  )`,
  `CREATE TABLE IF NOT EXISTS portrait_history (
    scope_key ${scope}, uid TEXT NOT NULL, revision ${version}, id TEXT NOT NULL UNIQUE,
    field TEXT NOT NULL CHECK (field IN ('name','summary','interests','boundaries','rules')),
    source TEXT NOT NULL CHECK (source IN ('manual','review','block','suggestion','restore')),
    changed_at INTEGER NOT NULL CHECK (typeof(changed_at)='integer' AND changed_at BETWEEN 0 AND 8640000000000000),
    before_value TEXT NOT NULL CHECK (length(before_value)<=400), after_value TEXT NOT NULL CHECK (length(after_value)<=400),
    claim_ids_json TEXT CHECK (claim_ids_json IS NULL OR (json_valid(claim_ids_json) AND json_type(claim_ids_json)='array' AND json_array_length(claim_ids_json) <= 32)),
    PRIMARY KEY(scope_key, uid, revision), FOREIGN KEY(scope_key, uid) REFERENCES portrait_policies(scope_key, uid)
  )`,
  `CREATE TABLE IF NOT EXISTS relationship_books (
    scope_key ${scope} PRIMARY KEY, revision ${version}, updated_at ${updated},
    item_count INTEGER NOT NULL CHECK (item_count BETWEEN 0 AND 100)
  )`,
  `CREATE TABLE IF NOT EXISTS relationship_events (
    scope_key ${scope} REFERENCES relationship_books(scope_key), source_id ${source},
    saved_at INTEGER NOT NULL CHECK (typeof(saved_at)='integer' AND saved_at>=0),
    closed_at INTEGER CHECK (closed_at IS NULL OR (typeof(closed_at)='integer' AND closed_at>=saved_at AND allowed=0)),
    allowed INTEGER NOT NULL CHECK (allowed IN (0,1)),
    is_state INTEGER NOT NULL CHECK (is_state IN (0,1)), has_care INTEGER NOT NULL CHECK (has_care IN (0,1)),
    position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 99), CHECK (is_state + has_care <= 1),
    PRIMARY KEY(scope_key, source_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_relationship_events_order ON relationship_events(scope_key, position)`,
  `CREATE TABLE IF NOT EXISTS temporary_states (
    scope_key ${scope}, source_id ${source}, expires_at INTEGER NOT NULL CHECK (typeof(expires_at)='integer' AND expires_at>0),
    PRIMARY KEY(scope_key, source_id), ${eventReference}
  )`,
  `CREATE INDEX IF NOT EXISTS idx_temporary_states_expiry ON temporary_states(expires_at)`,
  `CREATE TABLE IF NOT EXISTS care_appointments (
    scope_key ${scope}, source_id ${source}, id TEXT NOT NULL UNIQUE, due_at INTEGER NOT NULL CHECK (typeof(due_at)='integer' AND due_at>0),
    expires_at INTEGER NOT NULL CHECK (expires_at = due_at + 86400000),
    status TEXT NOT NULL CHECK (status IN ('scheduled','cancelled','sent','unknown')),
    PRIMARY KEY(scope_key, source_id), ${eventReference}
  )`,
  `CREATE INDEX IF NOT EXISTS idx_care_appointments_due ON care_appointments(status, due_at, scope_key)`,
  `CREATE TABLE IF NOT EXISTS care_policies (
    scope_key ${scope} PRIMARY KEY, revision ${version}, managed INTEGER NOT NULL CHECK (managed IN (0,1)),
    enabled INTEGER NOT NULL CHECK (enabled IN (0,1) AND enabled <= managed),
    start_time TEXT NOT NULL CHECK (length(start_time)=5), end_time TEXT NOT NULL CHECK (length(end_time)=5),
    daily_limit INTEGER NOT NULL CHECK (daily_limit BETWEEN 1 AND 3),
    backoff_hours INTEGER NOT NULL CHECK (backoff_hours BETWEEN 1 AND 72), updated_at ${updated}
  )`,
  `CREATE TABLE IF NOT EXISTS care_used (
    source_digest TEXT PRIMARY KEY NOT NULL CHECK (length(source_digest)=64), used_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS memory_usage_daily (
    day TEXT PRIMARY KEY NOT NULL CHECK (length(day)=10 AND date(day) IS day),
    attempts INTEGER NOT NULL CHECK (typeof(attempts)='integer' AND attempts BETWEEN 0 AND 1000000000000),
    failures INTEGER NOT NULL CHECK (typeof(failures)='integer' AND failures BETWEEN 0 AND attempts),
    invalid INTEGER NOT NULL CHECK (typeof(invalid)='integer' AND invalid BETWEEN 0 AND 1000000000000)
  )`,
  `CREATE TABLE IF NOT EXISTS memory_usage_stages (
    day TEXT NOT NULL REFERENCES memory_usage_daily(day),
    stage TEXT NOT NULL CHECK (stage IN ('distill','episode','reconciliation','profile-synthesis')),
    model_uid TEXT NOT NULL CHECK (length(model_uid)<=180),
    reports INTEGER NOT NULL CHECK (typeof(reports)='integer' AND reports BETWEEN 1 AND 1000000000000),
    input_tokens INTEGER NOT NULL CHECK (typeof(input_tokens)='integer' AND input_tokens BETWEEN 0 AND 1000000000000),
    cached_tokens INTEGER NOT NULL CHECK (typeof(cached_tokens)='integer' AND cached_tokens BETWEEN 0 AND input_tokens),
    output_tokens INTEGER NOT NULL CHECK (typeof(output_tokens)='integer' AND output_tokens BETWEEN 0 AND 1000000000000),
    PRIMARY KEY(day, stage, model_uid)
  )`,
] as const;
