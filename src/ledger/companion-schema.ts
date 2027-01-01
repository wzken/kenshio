/** A Studio appointment is a proposal. A separate, user-only grant binds its exact time and source. */
export const COMPANION_TABLES = ['companion_consents', 'companion_pauses'] as const;
export const COMPANION_DDL = [
  `CREATE TABLE IF NOT EXISTS companion_consents (
    scope_key TEXT NOT NULL CHECK (length(scope_key) BETWEEN 1 AND 512),
    source_id TEXT NOT NULL CHECK (length(source_id) BETWEEN 1 AND 512),
    attendee TEXT NOT NULL CHECK (length(attendee) BETWEEN 1 AND 128),
    appointment_id TEXT NOT NULL CHECK (length(appointment_id)=36),
    due_at INTEGER NOT NULL CHECK (typeof(due_at)='integer' AND due_at BETWEEN 1 AND 8640000000000000),
    confirmed_at INTEGER NOT NULL CHECK (typeof(confirmed_at)='integer' AND confirmed_at>=0 AND confirmed_at<due_at),
    PRIMARY KEY (scope_key, source_id)
  );`,
  `CREATE TABLE IF NOT EXISTS companion_pauses (
    scope_key TEXT NOT NULL PRIMARY KEY CHECK (length(scope_key) BETWEEN 1 AND 512),
    attendee TEXT NOT NULL CHECK (length(attendee) BETWEEN 1 AND 128),
    paused_at INTEGER NOT NULL CHECK (typeof(paused_at)='integer' AND paused_at>=0)
  );`,
] as const;
