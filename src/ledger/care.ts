import type { Database } from 'better-sqlite3';
import type { ScopeKey } from '../contracts.ts';
import { getLedgerMeta, setLedgerMetaValue } from './schema.ts';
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

function key(scopeKey: ScopeKey): string {
  const scope = parseScopeKey(scopeKey);
  if (!scope || scope.chatType !== 'private' || scope.network === 'persona' || scopeKey.length > 512) throw new Error('invalid care scope');
  return `private-care:1:${scopeKey}`;
}

export function readCare(db: Database, scopeKey: ScopeKey): CareSettings {
  const raw = getLedgerMeta(db, key(scopeKey));
  if (raw === undefined) return { scopeKey, revision: 0, managed: false,
    policy: { enabled: false, start: '09:00', end: '20:00', dailyLimit: 1, backoffHours: 12 } };
  if (typeof raw !== 'string' || raw.length > 2048) throw new Error('invalid care state');
  const stored: unknown = JSON.parse(raw);
  if (!exact(stored, ['scopeKey', 'revision', 'managed', 'policy']) || stored.scopeKey !== scopeKey
    || typeof stored.revision !== 'number' || !Number.isSafeInteger(stored.revision) || stored.revision <= 0
    || typeof stored.managed !== 'boolean' || !validCarePolicy(stored.policy) || (!stored.managed && stored.policy.enabled)) {
    throw new Error('invalid care state');
  }
  return { scopeKey, revision: stored.revision, managed: stored.managed, policy: stored.policy };
}

/** Explicitly releasing a policy resumes the old automatic signals. Pause never falls back to those signals. */
export function saveCare(db: Database, scopeKey: ScopeKey, revision: number, policy: CarePolicy | null): boolean {
  return db.transaction(() => {
    const current = readCare(db, scopeKey);
    if (current.revision !== revision || !Number.isSafeInteger(revision + 1)) return false;
    if (policy !== null && !validCarePolicy(policy)) throw new Error('invalid care policy');
    const next = { scopeKey, revision: revision + 1, managed: policy !== null,
      policy: policy ?? { ...current.policy, enabled: false } };
    setLedgerMetaValue(db, key(scopeKey), JSON.stringify(next));
    return true;
  }).immediate();
}
