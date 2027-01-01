import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished } from 'vitest';
import { openLedgerDb } from './ledger-test-utils.ts';
import { createCognitiveLedger, coreBlockStore } from '../../src/ledger/service.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import {
  isPortraitLocked, portraitSuggestionsEnabled, readPortraitJournal, recordPortraitEvent,
  updatePortraitPolicy, withPortraitOrigin,
} from '../../src/ledger/portrait-journal.ts';
import { withMemberWrite } from '../../src/ledger/member-portrait.ts';
import type { ScopeKey } from '../../src/contracts.ts';

const scopeKey = 'qq:group:123';
const other = 'qq-other:group:123';
const key = 'profile:summary';
const visibility = 'group_shared';
const block = { scopeKey, visibility, key, label: '画像摘要' } as const;
const event = { field: 'summary', before: '', after: '消息摘要', source: 'manual' } as const;

function setup() {
  const db = openLedgerDb();
  onTestFinished(() => { db.close(); });
  return { db, store: coreBlockStore(db) };
}

describe('Scoped portrait journal', () => {
  it('reads defaults without creating data; preserves isolated histories and policy across reopening the database', () => {
    const { db, store } = setup();
    const count = () => db.prepare('SELECT count(*) FROM portrait_policies').pluck().get();
    const rows = count();
    expect(readPortraitJournal(db, scopeKey)).toEqual({ revision: 0, protectedFields: [], suggestionsEnabled: true, history: [], dismissed: [] });
    expect(count()).toBe(rows);
    store.upsert({ ...block, content: '群资料' });
    recordPortraitEvent(db, scopeKey, '5', event);
    updatePortraitPolicy(db, scopeKey, '5', { suggestionsEnabled: false, protectedFields: ['name', 'summary'] });
    const copy = new Database(db.serialize());
    try {
      expect(readPortraitJournal(copy, scopeKey, '5')).toMatchObject({ revision: 2, suggestionsEnabled: false,
        protectedFields: ['name', 'summary'], history: [event] });
      expect(readPortraitJournal(copy, scopeKey).history).toMatchObject([{ after: '群资料' }]);
      expect(readPortraitJournal(copy, other, '5').history).toHaveLength(0);
      expect(readPortraitJournal(copy, scopeKey, '55').history).toHaveLength(0);
      expect(portraitSuggestionsEnabled(copy, scopeKey)).toBe(true);
      expect(isPortraitLocked(copy, scopeKey, key, '5')).toBe(true);
      expect(isPortraitLocked(copy, scopeKey, 'other', '5')).toBe(false);
    } finally { copy.close(); }
  });

  it('records edits, approval, clear and restore in order, without copying old text or trusting arbitrary metadata', () => {
    const { db, store } = setup();
    store.upsert({ ...block, content: '最初', meta: { reviewId: 'fake', claimIds: ['fake'] } });
    withPortraitOrigin(db, scopeKey, 'summary', { source: 'review', claimIds: ['a'] }, () =>
      store.upsert({ ...block, content: '审核后', expectedRevision: 1 }));
    expect(store.remove(scopeKey, key)).toBe(true);
    const next = withPortraitOrigin(db, scopeKey, 'summary', { source: 'restore' }, () =>
      store.upsert({ ...block, content: '最初', expectedRevision: 0 }));
    expect(next.revision).toBe(3);
    expect(next.meta).toEqual({});
    expect(readPortraitJournal(db, scopeKey).history).toMatchObject([
      { before: '', after: '最初', source: 'restore' },
      { before: '审核后', after: '', source: 'block' },
      { before: '最初', after: '审核后', source: 'review', claimIds: ['a'] },
      { before: '', after: '最初', source: 'block' },
    ]);
  });

  it('enforces protected fields across direct upserts and removals, including visibility changes, not unrelated or independent persona blocks', () => {
    const { db, store } = setup();
    store.upsert({ ...block, content: '已确认' });
    const locked = updatePortraitPolicy(db, scopeKey, undefined, { protectedFields: ['summary'] });
    expect(() => store.upsert({ ...block, visibility: 'public', content: '试图绕过保护' })).toThrow('portrait field locked');
    expect(() => store.upsert({ ...block, content: '已确认' })).toThrow('portrait field locked');
    expect(() => store.remove(scopeKey, key)).toThrow('portrait field locked');
    store.upsert({ ...block, key: 'other', content: '无关块' });
    store.upsert({ ...block, personaId: 'p1', content: '独立人格' });
    expect(store.remove(scopeKey, key, 'p1')).toBe(true);
    expect(store.get(scopeKey, key)?.content).toBe('已确认');
    expect(readPortraitJournal(db, scopeKey)).toEqual(locked);
    expect(updatePortraitPolicy(db, scopeKey, undefined, { protectedFields: [] }).revision).toBeGreaterThan(locked.revision);
    expect(store.remove(scopeKey, key)).toBe(true);
  });

  it('invalidates only matching shared pending drafts and prevents automatic changes until resumed', () => {
    const { db, store } = setup();
    const review = (dedupeKey: string, personaId?: string) => enqueueMemoryReview(db, {
      kind: 'core_block_proposal', scopeKey, visibility, dedupeKey, personaId, payload: {},
    }).id;
    const ids = [review(key), review('procedural:rules'), review(key, 'independent')];
    const statuses = () => ids.map(id => db.prepare('SELECT status FROM memory_review_queue WHERE id=?').pluck().get(id));
    updatePortraitPolicy(db, scopeKey, '1', { suggestionsEnabled: false });
    expect(statuses()).toEqual(['pending', 'pending', 'pending']);
    updatePortraitPolicy(db, scopeKey, undefined, { protectedFields: ['summary'] });
    expect(statuses()).toEqual(['stale', 'pending', 'pending']);
    updatePortraitPolicy(db, scopeKey, undefined, { suggestionsEnabled: false, protectedFields: [] });
    expect(statuses()).toEqual(['stale', 'stale', 'pending']);
    for (const source of ['suggestion', 'review'] as const) {
      expect(() => withPortraitOrigin(db, scopeKey, 'summary', { source }, () =>
        store.upsert({ ...block, content: '不应写入' }))).toThrow('portrait suggestions disabled');
    }
    store.upsert({ ...block, content: '管理员仍可修改' });
    expect(readPortraitJournal(db, scopeKey).history).toMatchObject([{ source: 'block' }]);
    updatePortraitPolicy(db, scopeKey, undefined, { suggestionsEnabled: true });
    expect(statuses()).toEqual(['stale', 'stale', 'pending']);
  });

  it('does not expose unrelated visibility or custom oversized values as restorable history', () => {
    const { db, store } = setup();
    store.upsert({ ...block, content: '别的范围', visibility: 'private' });
    store.upsert({ ...block, content: '公用内容', visibility: 'public' });
    store.upsert({ ...block, content: '长'.repeat(401) });
    withPortraitOrigin(db, scopeKey, 'interests', { source: 'manual' }, () =>
      store.upsert({ ...block, content: '群内' }));
    expect(readPortraitJournal(db, scopeKey).history).toMatchObject([{ before: '', after: '群内', source: 'block' }]);
  });

  it('limits history to 30 and dismissals to the newest 100 IDs while revision survives ABA changes', () => {
    const { db, store } = setup();
    const ids = Array.from({ length: 104 }, (_, i) => `${i}`.padStart(64, '0'));
    for (let i = 1; i <= 35; i++) store.upsert({ ...block, content: `版本 ${i}` });
    const saved = updatePortraitPolicy(db, scopeKey, undefined, { dismissed: ids });
    expect(saved.history).toHaveLength(30);
    expect(saved.history.at(-1)?.after).toBe('版本 6');
    expect(saved.history[0]?.after).toBe('版本 35');
    expect(saved.dismissed).toEqual(ids.slice(0, 100));
    expect(saved.revision).toBe(36);
    expect(new Set(saved.history.map(h => h.id)).size).toBe(30);
    store.upsert({ ...block, content: '临时' });
    store.upsert({ ...block, content: '版本 35' });
    expect(readPortraitJournal(db, scopeKey).revision).toBe(38);
  });

  it('rolls everything back on a failed block write and rejects a transplanted, corrupt or oversized journal', () => {
    const { db, store } = setup();
    store.upsert({ ...block, content: '甲' });
    store.upsert({ ...block, scopeKey: other, content: '乙' });
    const previous = readPortraitJournal(db, scopeKey);
    db.exec("CREATE TRIGGER abort_field BEFORE INSERT ON core_blocks BEGIN SELECT RAISE(ABORT, 'test abort'); END");
    expect(() => store.upsert({ ...block, content: '不保留' })).toThrow('test abort');
    expect(readPortraitJournal(db, scopeKey)).toEqual(previous);
    db.exec('DROP TRIGGER abort_field');
    expect(() => db.prepare("UPDATE portrait_policies SET protected_json='{' WHERE scope_key=?").run(scopeKey)).toThrow();
    expect(() => db.prepare('UPDATE portrait_history SET scope_key=? WHERE scope_key=?').run(scopeKey, other)).toThrow();
    const set = db.prepare('UPDATE portrait_policies SET protected_json=? WHERE scope_key=?');
    for (const broken of ['["summary","summary"]', '["wrong"]', ' '.repeat(512 * 1024 + 1) + '[]']) {
      expect(set.run(broken, scopeKey).changes).toBe(1);
      expect(() => readPortraitJournal(db, scopeKey)).toThrow('invalid portrait journal');
      expect(() => updatePortraitPolicy(db, scopeKey, undefined, { protectedFields: [] })).toThrow('invalid portrait journal');
      expect(() => store.remove(scopeKey, key)).toThrow('invalid portrait journal');
      expect(store.get(scopeKey, key)?.content).toBe('甲');
      expect(set.run('[]', scopeKey).changes).toBe(1);
    }
    db.prepare('UPDATE portrait_history SET revision=99 WHERE scope_key=?').run(other);
    db.prepare('UPDATE portrait_history SET scope_key=? WHERE scope_key=?').run(scopeKey, other);
    expect(() => readPortraitJournal(db, scopeKey)).toThrow('invalid portrait journal');
    expect(() => readPortraitJournal(db, other)).toThrow('invalid portrait journal');
  });

  it('rejects unsupported policy and evidence values without overwriting prior records', () => {
    const { db } = setup();
    expect(() => readPortraitJournal(db, 'all' as ScopeKey)).toThrow('invalid');
    expect(() => readPortraitJournal(db, 'web:private:a', 'u')).toThrow('invalid');
    expect(() => readPortraitJournal(db, scopeKey, 'u:2')).toThrow('invalid');
    expect(() => updatePortraitPolicy(db, scopeKey, undefined, { protectedFields: ['rules', 'rules'] })).toThrow('invalid');
    expect(() => updatePortraitPolicy(db, scopeKey, undefined, { dismissed: ['invalid'] })).toThrow('invalid');
    expect(() => recordPortraitEvent(db, scopeKey, undefined, { ...event, claimIds: [''] })).toThrow('invalid');
    expect(readPortraitJournal(db, scopeKey).revision).toBe(0);
  });

  it('blocks attempts to append, replace or supersede a managed member field outside the designated writer', () => {
    const { db } = setup();
    const ledger = createCognitiveLedger(db);
    const claim = { scopeKey, visibility, subjectKey: 'user:12:portrait.name', content: 'member name' } as const;
    expect(() => ledger.appendClaim(claim)).toThrow('画像管理');
    db.transaction(() => withMemberWrite(db, scopeKey, '12', 'name', () => {
      ledger.appendClaim({ ...claim, id: 'member' });
    }))();
    ledger.appendClaim({ ...claim, subjectKey: 'other', id: 'other' });
    for (const [srcId, dstId] of [['member', 'other'], ['other', 'member']]) {
      expect(() => ledger.link({ scopeKey, visibility, relation: 'SUPERSEDES', srcId, dstId })).toThrow('画像管理');
    }
    expect(ledger.getAtom('member')?.isActive).toBe(true);
  });
});
