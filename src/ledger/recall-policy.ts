import type { Database } from 'better-sqlite3';
import type { ScopeKey } from '../contracts.ts';
import { LONG_MEMORY_PRESETS } from '../shared/long-memory.ts';
import { getLedgerMeta, setLedgerMetaValue } from './schema.ts';
import { parseScopeKey } from './scope-key.ts';

export type RecallPreset = typeof LONG_MEMORY_PRESETS[number];
export type RecallPolicy = RecallPreset & {
  scopeKey: ScopeKey;
  revision: number;
  updatedAt: number | null;
  reportId: string | null;
  previous: RecallPreset['id'] | null;
};

function key(scopeKey: ScopeKey) {
  const scope = parseScopeKey(scopeKey);
  if (!scope || scope.network === 'persona' || scopeKey.length > 512) throw new Error('无效的召回策略范围');
  return `memory-recall-policy:${scopeKey}`;
}

export function readRecallPolicy(db: Database, scopeKey: ScopeKey): RecallPolicy {
  const raw = getLedgerMeta(db, key(scopeKey));
  if (raw === undefined) return { ...LONG_MEMORY_PRESETS[0], scopeKey, revision: 0, updatedAt: null, reportId: null, previous: null };
  const item = JSON.parse(raw) as RecallPolicy;
  const preset = LONG_MEMORY_PRESETS.find(p => p.id === item?.id);
  if (!preset || Object.keys(item).length !== 8 || item.scopeKey !== scopeKey || item.limit !== preset.limit || item.charBudget !== preset.charBudget
    || !Number.isSafeInteger(item.revision) || item.revision < 1 || item.updatedAt === null || !Number.isSafeInteger(item.updatedAt) || item.updatedAt < 1
    || !(item.reportId === null || (typeof item.reportId === 'string' && /^[\da-f-]{36}$/.test(item.reportId)))
    || !LONG_MEMORY_PRESETS.some(p => p.id === item.previous)) throw new Error('召回策略格式无效，未改动已保存的数据');
  return item;
}

/** Only the reviewed benchmark controller selects a preset. Never use request-supplied limits. */
export function updateRecallPolicy(db: Database, scopeKey: ScopeKey, expectedRevision: number,
  id: RecallPreset['id'] | 'undo', reportId: string | null): RecallPolicy | undefined {
  return db.transaction(() => {
    const current = readRecallPolicy(db, scopeKey);
    if (current.revision !== expectedRevision || current.revision === Number.MAX_SAFE_INTEGER) return;
    const next = LONG_MEMORY_PRESETS.find(p => p.id === (id === 'undo' ? current.previous : id));
    if (!next || next.id === current.id) return;
    const value: RecallPolicy = { ...next, scopeKey, revision: current.revision + 1, previous: current.id, reportId, updatedAt: Date.now() };
    setLedgerMetaValue(db, key(scopeKey), JSON.stringify(value));
    return readRecallPolicy(db, scopeKey);
  }).immediate();
}
