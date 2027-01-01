import type { Database } from 'better-sqlite3';
import type { ScopeKey } from '../contracts.ts';
import { LONG_MEMORY_PRESETS } from '../shared/long-memory.ts';
import { parseScopeKey } from './scope-key.ts';

export type RecallPreset = typeof LONG_MEMORY_PRESETS[number];
export type RecallPolicy = RecallPreset & {
  scopeKey: ScopeKey;
  revision: number;
  updatedAt: number | null;
  reportId: string | null;
  previous: RecallPreset['id'] | null;
};

export function readRecallPolicy(db: Database, scopeKey: ScopeKey): RecallPolicy {
  const scope = parseScopeKey(scopeKey);
  if (!scope || scope.network === 'persona' || scopeKey.length > 512) throw new Error('无效的召回策略范围');
  const item = db.prepare<[ScopeKey], Pick<RecallPolicy, 'id' | 'previous' | 'revision' | 'updatedAt' | 'reportId'>>(
    `SELECT preset AS id, previous, revision, updated_at AS updatedAt, report_id AS reportId FROM memory_policies WHERE scope_key=?`).get(scopeKey);
  if (!item) return { ...LONG_MEMORY_PRESETS[0], scopeKey, revision: 0, updatedAt: null, reportId: null, previous: null };
  const preset = LONG_MEMORY_PRESETS.find(p => p.id === item.id);
  if (!preset
    || !Number.isSafeInteger(item.revision) || item.revision < 1 || item.updatedAt === null || !Number.isSafeInteger(item.updatedAt) || item.updatedAt < 1
    || !(item.reportId === null || (typeof item.reportId === 'string' && /^[\da-f-]{36}$/.test(item.reportId)))
    || !(item.previous === null ? item.id === 'baseline' : LONG_MEMORY_PRESETS.some(p => p.id === item.previous))) {
    throw new Error('召回策略格式无效，未改动已保存的数据');
  }
  return { ...preset, scopeKey, previous: item.previous, revision: item.revision, reportId: item.reportId, updatedAt: item.updatedAt };
}

/** Only the reviewed benchmark controller selects a preset. Never use request-supplied limits. */
export function updateRecallPolicy(db: Database, scopeKey: ScopeKey, expectedRevision: number,
  id: RecallPreset['id'] | 'undo', reportId: string | null): RecallPolicy | undefined {
  return db.transaction(() => {
    const current = readRecallPolicy(db, scopeKey);
    if (current.revision !== expectedRevision || current.revision === Number.MAX_SAFE_INTEGER) return;
    const next = LONG_MEMORY_PRESETS.find(p => p.id === (id === 'undo' ? current.previous : id));
    if (!next || next.id === current.id) return;
    const saved = db.prepare(`INSERT INTO memory_policies(scope_key, preset, previous, revision, updated_at, report_id)
      VALUES (?,?,?,?,?,?) ON CONFLICT(scope_key) DO UPDATE SET preset=excluded.preset, previous=excluded.previous,
      revision=excluded.revision, updated_at=excluded.updated_at, report_id=excluded.report_id WHERE revision=excluded.revision-1`)
      .run(scopeKey, next.id, current.id, current.revision + 1, Date.now(), reportId);
    if (!saved.changes) return;
    return readRecallPolicy(db, scopeKey);
  }).immediate();
}
