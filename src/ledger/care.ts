import type { Database } from 'better-sqlite3';
import type { ScopeKey } from '../contracts.ts';
import { parseScopeKey } from './scope-key.ts';

export interface CarePolicy {
  enabled: boolean;
  start: string;
  end: string;
  dailyLimit: number;
  backoffHours: number;
}

export interface CareSettings {
  scopeKey: ScopeKey;
  revision: number;
  managed: boolean;
  policy: CarePolicy;
}

const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object'
  && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

export function validCarePolicy(input: unknown): input is CarePolicy {
  return exact(input, ['enabled', 'start', 'end', 'dailyLimit', 'backoffHours'])
    && typeof input.enabled === 'boolean'
    && typeof input.start === 'string' && clock.test(input.start)
    && typeof input.end === 'string' && clock.test(input.end) && input.start !== input.end
    && typeof input.dailyLimit === 'number' && Number.isInteger(input.dailyLimit) && input.dailyLimit >= 1 && input.dailyLimit <= 3
    && typeof input.backoffHours === 'number' && Number.isInteger(input.backoffHours) && input.backoffHours >= 1 && input.backoffHours <= 72;
}

export function readCare(db: Database, scopeKey: ScopeKey): CareSettings {
  const scope = parseScopeKey(scopeKey);
  if (!scope || scope.chatType !== 'private' || scope.network === 'persona' || scopeKey.length > 512) throw new Error('invalid care scope');
  const row = db.prepare<[ScopeKey], { revision: number; managed: number; enabled: number; updatedAt: number } & Omit<CarePolicy, 'enabled'>>(
    `SELECT revision, managed, enabled, start_time AS start, end_time AS end, daily_limit AS dailyLimit,
       backoff_hours AS backoffHours, updated_at AS updatedAt FROM care_policies WHERE scope_key=?`).get(scopeKey);
  if (!row) return { scopeKey, revision: 0, managed: false,
    policy: { enabled: false, start: '09:00', end: '20:00', dailyLimit: 1, backoffHours: 12 } };
  const { revision, managed, enabled, updatedAt, ...values } = row;
  const policy = { enabled: enabled === 1, ...values };
  if (!Number.isSafeInteger(revision) || revision <= 0 || !Number.isSafeInteger(updatedAt) || updatedAt < 0
    || ![0, 1].includes(managed) || ![0, 1].includes(enabled) || !validCarePolicy(policy) || (!managed && policy.enabled)) {
    throw new Error('invalid care state');
  }
  return { scopeKey, revision, managed: managed === 1, policy };
}

/** Explicitly releasing a policy resumes the old automatic signals. Pause never falls back to those signals. */
export function saveCare(db: Database, scopeKey: ScopeKey, revision: number, policy: CarePolicy | null): boolean {
  return db.transaction(() => {
    const current = readCare(db, scopeKey);
    if (current.revision !== revision || !Number.isSafeInteger(revision + 1)) return false;
    if (policy !== null && !validCarePolicy(policy)) throw new Error('invalid care policy');
    const next = policy ?? { ...current.policy, enabled: false };
    return db.prepare(`INSERT INTO care_policies (scope_key, revision, managed, enabled, start_time, end_time, daily_limit, backoff_hours, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(scope_key) DO UPDATE SET revision=excluded.revision, managed=excluded.managed,
      enabled=excluded.enabled, start_time=excluded.start_time, end_time=excluded.end_time, daily_limit=excluded.daily_limit,
      backoff_hours=excluded.backoff_hours, updated_at=excluded.updated_at WHERE revision=excluded.revision-1`)
      .run(scopeKey, revision + 1, Number(policy !== null), Number(next.enabled), next.start, next.end, next.dailyLimit,
        next.backoffHours, Date.now()).changes === 1;
  }).immediate();
}
