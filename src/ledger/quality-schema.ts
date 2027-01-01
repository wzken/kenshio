/** Quality telemetry is separate from the append-only ledger and can be erased on withdrawal. */
export const QUALITY_TABLES = ['quality_namespace', 'quality_consent', 'quality_samples'] as const;

export const QUALITY_DDL = [
  `CREATE TABLE IF NOT EXISTS quality_namespace (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    salt TEXT NOT NULL CHECK (length(salt) = 64)
  )`,
  `CREATE TABLE IF NOT EXISTS quality_consent (
    owner_hash TEXT PRIMARY KEY NOT NULL CHECK (length(owner_hash) = 64),
    revision INTEGER NOT NULL CHECK (revision > 0),
    armed INTEGER NOT NULL CHECK (armed IN (0,1)),
    enabled INTEGER NOT NULL CHECK (enabled IN (0,1) AND enabled <= armed),
    paused INTEGER NOT NULL CHECK (paused IN (0,1) AND paused <= enabled),
    since INTEGER,
    CHECK ((enabled = 0 AND since IS NULL) OR (enabled = 1 AND since IS NOT NULL AND since >= 0))
  )`,
  `CREATE TABLE IF NOT EXISTS quality_samples (
    id TEXT PRIMARY KEY NOT NULL,
    owner_hash TEXT NOT NULL REFERENCES quality_consent(owner_hash),
    trace_id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('chat','care')),
    sampled_at INTEGER NOT NULL CHECK (sampled_at >= 0),
    latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
    recall_ms REAL CHECK (recall_ms >= 0),
    estimated_tokens INTEGER CHECK (estimated_tokens >= 0),
    hits INTEGER NOT NULL CHECK (hits BETWEEN 0 AND 8),
    evidence TEXT NOT NULL CHECK (json_valid(evidence) AND json_type(evidence) = 'array' AND json_array_length(evidence) <= hits),
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    reviewed INTEGER NOT NULL DEFAULT 0 CHECK (reviewed BETWEEN 0 AND 511),
    positive INTEGER NOT NULL DEFAULT 0 CHECK (positive >= 0 AND (positive & reviewed) = positive),
    CHECK ((kind = 'care' AND hits = 0 AND estimated_tokens IS NULL AND recall_ms IS NULL AND (reviewed & 255) = 0)
      OR (kind = 'chat' AND reviewed <= 255))
  )`,
  'CREATE INDEX IF NOT EXISTS idx_quality_owner_time ON quality_samples(owner_hash, sampled_at DESC, id DESC)',
  'CREATE INDEX IF NOT EXISTS idx_quality_time ON quality_samples(sampled_at)',
] as const;
