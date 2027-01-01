import type { Database } from 'better-sqlite3';
import type { ScopeKey } from '../contracts.ts';
import { portraitSpecs, type PortraitField } from '../shared/portrait-fields.ts';
import { isPortraitLocked } from './portrait-journal.ts';

// Only the synchronous per-field transaction may mutate a managed member fact.
// Being able to supply a matching `meta` object is not authorization.
const authorized = new WeakMap<Database, { scopeKey: ScopeKey; subjectKey: string }>();

export const memberKey = (uid: string, field: PortraitField) => `user:${uid}:portrait.${field}`;

export function reservedMemberKey(subjectKey: string): boolean {
  const match = /^user:[A-Za-z0-9_.@-]{1,128}:portrait\.([a-z]+)$/.exec(subjectKey);
  return !!match && portraitSpecs.some(spec => spec.id === match[1]);
}

export function assertMemberWrite(db: Database, scopeKey: ScopeKey, subjectKey: string, personaId?: string) {
  if (personaId || !reservedMemberKey(subjectKey)) return;
  const current = authorized.get(db);
  if (!current || current.scopeKey !== scopeKey || current.subjectKey !== subjectKey) {
    throw new Error('请在画像管理中核对并修改成员字段');
  }
}

export function withMemberWrite(db: Database, scopeKey: ScopeKey, uid: string, field: PortraitField, write: () => void) {
  const spec = portraitSpecs.find(s => s.id === field);
  if (!spec || !db.inTransaction || authorized.has(db) || isPortraitLocked(db, scopeKey, spec.key, uid)) {
    throw new Error('无法更新已保护的画像字段');
  }
  authorized.set(db, { scopeKey, subjectKey: memberKey(uid, field) });
  try { write(); } finally { authorized.delete(db); }
}
