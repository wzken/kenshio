import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { dayMs, retentionFactors } from '../../src/ledger/retention.ts';
import { openLedgerDb, seedAtom } from './ledger-test-utils.ts';

const scopeKey = 'qq:group:123';
const now = 1_800_000_000_000;
const visibility = 'group_shared';
function setup() {
  const db = openLedgerDb();
  onTestFinished(() => { db.close(); });
  const ledger = createCognitiveLedger(db);
  const add = (id: string, age: number, meta: Record<string, unknown> = {}) => ledger.appendClaim({
    id, subjectKey: id, content: `关于${id}的事实`, scopeKey, visibility, createdAt: now - dayMs * age, meta,
  });
  return { db, add, ledger };
}

describe('memory retention weights', () => {
  it('uses the injected clock, protects new and recently accessed records, and accounts for frequency and trust', () => {
    const { add, db } = setup();
    const rows = [add('new', 1), add('grace', 14), add('idle', 90), add('recent', 90), add('frequent', 90),
      add('reliable', 90, { confidence: .97 }), add('inbound', 365, { sourceTrust: 'inbound_private' }),
      add('admin', 365, { sourceTrust: 'admin_explicit' }), add('open', 365, { openLoop: { status: 'open', dueAt: now } }),
      add('tool', 365, { sourceTrust: 'external_tool' })];
    db.prepare('UPDATE atoms SET last_access_at=?, access_count=1 WHERE id=?').run(now - dayMs, 'recent');
    db.prepare('UPDATE atoms SET last_access_at=?, access_count=20 WHERE id=?').run(now - 90 * dayMs, 'frequent');
    const before = db.serialize();
    const weights = retentionFactors(db, scopeKey, rows, now);
    for (const key of ['new', 'grace', 'recent', 'admin', 'open']) expect(weights.get(key)).toBe(1);
    expect(weights.get('idle')).toBeLessThan(1);
    expect(weights.get('frequent')).toBeGreaterThan(weights.get('idle')!);
    expect(weights.get('reliable')).toBeGreaterThan(weights.get('idle')!);
    expect(weights.get('inbound')).toBe(.94);
    expect(weights.get('tool')).toBe(.76);
    expect(retentionFactors(db, scopeKey, rows, now - 80 * dayMs).get('idle')).toBe(1);
    expect(before.equals(db.serialize())).toBe(true);
  });

  it('never assigns a preference to an ineligible or mismatched candidate, even with a public or private peer', () => {
    const { db, ledger, add } = setup();
    const real = add('privateTopic', 365);
    const foreign = ledger.appendClaim({ scopeKey: 'qq:group:1234', visibility: 'public', content: '不可见', subjectKey: 'one', createdAt: 1 });
    const hidden = ledger.appendClaim({ scopeKey, visibility: 'private', content: '不可见', subjectKey: 'two', createdAt: 1 });
    const independent = ledger.appendClaim({ scopeKey, visibility, personaId: 'x', content: '不可见', subjectKey: 'three', createdAt: 1 });
    const stale = add('stale', 30);
    ledger.forgetClaim({ scopeKey, atomId: stale.id });
    const suspect = add('under-review', 90);
    enqueueMemoryReview(db, { kind: 'trust_conflict', scopeKey, visibility, dedupeKey: 'under-review', payload: { proposedAtomId: suspect.id } });
    const reserved = { id: 'reserved', seq: seedAtom(db, { id: 'reserved', scopeKey, visibility, kind: 'claim', subjectKey: 'user:1:portrait.name' }) };
    const utterance = ledger.appendUtterance({ scopeKey, visibility, content: '不可见', createdAt: 1 });
    const rows = [real, reserved, utterance, foreign, hidden, independent, stale, suspect, add('system', 99, { sessionOnly: true }),
      add('protected', 99, { portrait: true }), add('anchor', 99, { entityAnchor: true })];
    expect([...retentionFactors(db, scopeKey, rows, now).keys()]).toEqual([real.id]);
    expect(retentionFactors(db, scopeKey, [{ seq: real.seq, id: hidden.id }], now).size).toBe(0);
    expect(retentionFactors(db, 'persona:other', rows, now).size).toBe(0);
    expect(retentionFactors(db, 'qq:private:123', rows, now).size).toBe(0);
  });

  it('reuses statements across alternating private and group chats without sharing parameters', () => {
    const { db, add, ledger } = setup();
    const group = add('group', 60);
    const key = 'qq:private:123';
    const personal = ledger.appendClaim({ scopeKey: key, visibility: 'private', subjectKey: 'topic', content: '私聊', createdAt: now });
    const prepare = vi.spyOn(db, 'prepare');
    try {
      for (let index = 0; index < 3; index++) {
        expect([...retentionFactors(db, scopeKey, [group, personal], now).keys()]).toEqual([group.id]);
        expect([...retentionFactors(db, key, [group, personal], now).keys()]).toEqual([personal.id]);
      }
      expect(prepare.mock.calls.filter(([sql]) => sql.includes('json_each(?) candidate'))).toHaveLength(2);
    } finally { prepare.mockRestore(); }
  });

  it('keeps expiry authoritative and bounds calls to one indexed query for a batch', () => {
    const { db, ledger, add } = setup();
    const rows = Array.from({ length: 60 }, (_, i) => add(`old-${i}`, 365));
    const expiresAt = now + 1000;
    const temporary = ledger.appendClaim({ scopeKey, visibility, content: '即将到期', subjectKey: 'temp', createdAt: now, expiresAt });
    const prepare = vi.spyOn(db, 'prepare');
    try {
      const weights = retentionFactors(db, scopeKey, [...rows, temporary], now);
      expect(weights.size).toBe(61);
      expect(weights.get(temporary.id)).toBe(.96);
      expect(retentionFactors(db, scopeKey, [temporary], expiresAt).size).toBe(0);
      expect(prepare.mock.calls.filter(([sql]) => sql.includes('json_each(?) candidate'))).toHaveLength(1);
      expect(retentionFactors(db, scopeKey, [rows[0]!], now).size).toBe(1);
    } finally { prepare.mockRestore(); }
  });
});
