import type { Database } from 'better-sqlite3';
import type { ScopeKey } from '../contracts.ts';
import { parseScopeKey } from './scope-key.ts';

// These are explicit keyword families, not inferred attributes. Show the actual
// terms to the person before suggesting that a restriction covers a whole topic.
const families = [
  ['工作', '工作情况', '职业', '单位', '上班', '公司', '雇主', '职位', '加班', 'work', 'job', 'employer'],
  ['住址', '地址', '家庭地址', '住在', '家住', '住处', '居住', '住所', 'address'],
  ['手机', '手机号', '电话', '联系方式', 'phone'],
  ['生日', '出生日期', '出生年月', 'birthday'],
  ['收入', '工资', '薪水', '薪资', 'salary'],
  ['健康', '身体情况', '病史', '病情', '就医', '用药', 'health'],
  ['感情', '恋爱', '婚姻', '伴侣', '对象'],
] as const;
const MAX_TOPICS = 32;

export function consentTerms(input: string): readonly string[] {
  const topic = input.normalize('NFKC').trim().toLowerCase();
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _.\-]{0,47}$/u.test(topic) || topic.length > 48) return [];
  return families.find(words => words.some(word => topic === word)) ?? [topic];
}

function privateScope(scopeKey: ScopeKey) {
  const scope = parseScopeKey(scopeKey);
  return !!scope && scope.network !== 'persona' && scope.chatType === 'private' && scopeKey.length <= 512;
}

const consentFields = ['content', 'subject_key', 'anchors', 'enriched_text'] as const;

/** Full input for the Unicode check after the SQL prefilter. A newline cannot occur
 * in a consent term, so a match cannot bridge two fields. Never return this projection. */
export function memoryConsentText(alias: 'a' | 'u'): string {
  return consentFields.map(field => `coalesce(${alias}.${field},'')`).join(' || char(10) || ');
}

/** Missing is the historical default. Never coerce corrupt metadata or an
 * explicit null into permission. The current turn must also bind its own ID. */
export function modelUseSql(alias: string, current?: 'current'): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias)) throw new Error('Invalid model-use alias');
  const meta = `${alias}.meta`;
  return `(CASE WHEN json_valid(${meta}) THEN json_type(${meta})='object' AND
    (json_type(${meta},'$.modelUse') IS NULL${current ? ` OR json_extract(${meta},'$.modelUse')='pending'` : ''}) ELSE 0 END)`;
}

/** This is an additional veto, not a substitute for PrivacyWall. 'viewer' binds
 * one private scope even for an otherwise-authorized public or group result. */
export function memoryConsentSql(alias = 'a', owner?: 'viewer', current?: 'current'): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias) || /^mc_/i.test(alias)) throw new Error('Invalid memory alias');
  const fields = consentFields.map(field =>
    `instr(lower(${alias}.${field}),mc_term.term)>0`).join(' OR ');
  const scope = owner === 'viewer' ? '?' : `${alias}.scope_key`;
  const topics = `NOT EXISTS (SELECT 1 FROM memory_consents mc_term WHERE mc_term.scope_key=${scope} AND (${fields}))`;
  if (owner === 'viewer') return `(${topics})`;
  return `(${modelUseSql(alias, current)} AND ${topics} AND NOT EXISTS (SELECT 1 FROM memory_hidden_sources mc_source
    WHERE mc_source.scope_key=${alias}.scope_key AND mc_source.atom_id=${alias}.id))`;
}

export function memoryConsentRevision(db: Database, scopeKey: ScopeKey): number {
  if (!privateScope(scopeKey)) return 0;
  const row = db.prepare<[ScopeKey], { revision: number }>(
    'SELECT revision FROM memory_consent_revisions WHERE scope_key=?').get(scopeKey);
  if (!row) return 0;
  if (!Number.isSafeInteger(row.revision) || row.revision < 1) throw new Error('Invalid memory consent revision');
  return row.revision;
}

export function memoryConsentSnapshot(db: Database, scopeKey: ScopeKey) {
  const topics = new Map<string, Set<string>>();
  const revision = memoryConsentRevision(db, scopeKey);
  if (privateScope(scopeKey)) {
    const rows = db.prepare<[ScopeKey], { topic: string; term: string }>(
      'SELECT topic,term FROM memory_consents WHERE scope_key=? ORDER BY topic, term LIMIT 513').all(scopeKey);
    if (rows.length > 512 || (rows.length && !revision)) throw new Error('Invalid memory consent state');
    for (const { topic, term } of rows) {
      const terms = topics.get(topic) ?? new Set<string>();
      terms.add(term);
      topics.set(topic, terms);
    }
    if (topics.size > MAX_TOPICS) throw new Error('Too many memory topic restrictions');
    for (const [topic, terms] of topics) {
      const expected = consentTerms(topic);
      if (topic !== expected[0] || terms.size !== expected.length || !expected.every(term => terms.has(term))) {
        throw new Error('Invalid memory topic restriction');
      }
    }
  }
  const words = Array.from(topics.values()).flatMap(terms => [...terms]);
  return { revision, topics: [...topics.keys()], restricted(text: string) {
    if (!words.length) return false;
    const normalized = text.normalize('NFKC').toLowerCase();
    return words.some(term => normalized.includes(term));
  } };
}

export function isMemoryRestricted(db: Database, scopeKey: ScopeKey, text: string) {
  return memoryConsentSnapshot(db, scopeKey).restricted(text);
}

function advance(db: Database, scopeKey: ScopeKey, now: number) {
  if (!privateScope(scopeKey) || !db.inTransaction || !Number.isSafeInteger(now) || now < 0) throw new Error('Invalid consent change');
  db.prepare(`INSERT INTO memory_consent_revisions (scope_key, revision, updated_at) VALUES (?,1,?)
    ON CONFLICT(scope_key) DO UPDATE SET revision=revision+1, updated_at=excluded.updated_at`).run(scopeKey, now);
}

/** The caller has revalidated the private sender and owns an immediate transaction. */
export function changeMemoryTopic(db: Database, scopeKey: ScopeKey, topic: string, restricted: boolean, now: number) {
  if (!privateScope(scopeKey) || !db.inTransaction) throw new Error('Invalid consent transaction');
  const terms = consentTerms(topic);
  const key = terms[0];
  if (!key) throw new Error('Invalid memory topic');
  const current = memoryConsentSnapshot(db, scopeKey);
  if (current.topics.includes(key) === restricted) return 'unchanged';
  if (restricted && current.topics.length >= MAX_TOPICS) return 'full';
  advance(db, scopeKey, now);
  if (restricted) {
    const add = db.prepare('INSERT INTO memory_consents (scope_key, topic, term) VALUES (?,?,?)');
    for (const term of terms) add.run(scopeKey, key, term);
  } else db.prepare('DELETE FROM memory_consents WHERE scope_key=? AND topic=?').run(scopeKey, key);
  return 'changed';
}

/** Suppress quoted originals after a correction or tombstone. No mutation to atoms or evidence edges. */
export function hidePersonalSources(db: Database, scopeKey: ScopeKey, ids: readonly string[], now: number) {
  if (!ids.length) throw new Error('Personal fact has no evidence');
  advance(db, scopeKey, now);
  const hide = db.prepare('INSERT OR IGNORE INTO memory_hidden_sources (scope_key,atom_id) VALUES (?,?)');
  for (const id of ids) hide.run(scopeKey, id);
}
