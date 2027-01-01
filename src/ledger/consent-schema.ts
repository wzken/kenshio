/** Owner restrictions are independent of model output, pricing and the maintenance reset surface. */
export const CONSENT_TABLES = ['memory_consent_revisions', 'memory_consents', 'memory_hidden_sources'] as const;

export const CONSENT_DDL = [
  `CREATE TABLE IF NOT EXISTS memory_consent_revisions (
    scope_key TEXT NOT NULL PRIMARY KEY,
    revision INTEGER NOT NULL CHECK (typeof(revision)='integer' AND revision BETWEEN 1 AND 9007199254740991),
    updated_at INTEGER NOT NULL CHECK (typeof(updated_at)='integer' AND updated_at >= 0)
  )`,
  `CREATE TABLE IF NOT EXISTS memory_consents (
    scope_key TEXT NOT NULL,
    topic TEXT NOT NULL CHECK (length(topic) BETWEEN 1 AND 48),
    term TEXT NOT NULL CHECK (length(term) BETWEEN 1 AND 48),
    PRIMARY KEY (scope_key,topic,term)
  )`,
  `CREATE TABLE IF NOT EXISTS memory_hidden_sources (
    scope_key TEXT NOT NULL,
    atom_id TEXT NOT NULL,
    PRIMARY KEY (scope_key,atom_id)
  )`,
] as const;
