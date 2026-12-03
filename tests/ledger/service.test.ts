import { afterEach, describe, expect, it } from 'vitest';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { openLedgerDb } from './ledger-test-utils.ts';

describe('CognitiveLedger service', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it('appends utterances/claims/directives and reads them back', () => {
    const db = openLedgerDb();
    cleanups.push(() => { db.close(); });
    const ledger = createCognitiveLedger(db);
    const utterance = ledger.appendUtterance({ id: 'u1', scopeKey: 'qq:group:1' as never, visibility: 'group_shared', content: '你好' });
    const claim = ledger.appendClaim({ id: 'c1', scopeKey: 'qq:group:1' as never, visibility: 'group_shared', content: '喜欢咖啡', subjectKey: 'drink' });
    const directive = ledger.appendDirective({
      id: 'd1', scopeKey: 'qq:group:1' as never, visibility: 'group_shared',
      directive: { kind: 'followup', dueAt: Date.now() + 1000, reason: '跟进', status: 'pending' },
    });
    expect(ledger.getAtom(utterance.id)?.content).toBe('你好');
    expect(ledger.getAtom(claim.id)?.kind).toBe('claim');
    expect(ledger.getAtom(directive.id)?.directive?.reason).toBe('跟进');
    expect(ledger.recentAtoms('qq:group:1' as never, { limit: 10 }).length).toBe(3);
  });

  it('keeps writes, provenance, supersedes and core block revisions in their persona partition', () => {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const ledger = createCognitiveLedger(db);
    const scopeKey = 'qq:group:1';
    const source = ledger.appendUtterance({ scopeKey, visibility: 'group_shared', content: '共享原话' });
    const isolated = ledger.appendUtterance({ scopeKey, visibility: 'group_shared', content: '独立原话', personaId: 'a' });
    const claim = ledger.appendClaim({
      scopeKey, visibility: 'group_shared', content: '独立咖啡偏好', subjectKey: 'drink', personaId: 'a',
      sourceAtomIds: [source.id, isolated.id], anchors: ['咖啡'],
    });
    expect(claim.personaId).toBe('a');
    expect(ledger.getAtom(isolated.id)?.personaId).toBe('a');
    expect(ledger.recentAtoms(scopeKey).map((atom) => atom.id)).toEqual([source.id]);
    expect(ledger.recentAtoms(scopeKey, { personaContext: { personaId: 'a', memoryMode: 'persona' } }).map((atom) => atom.id))
      .toEqual([claim.id, isolated.id]);
    expect(db.prepare("SELECT dst_id FROM links WHERE relation = 'DERIVED_FROM' AND src_id = ?").all(claim.id))
      .toEqual([{ dst_id: isolated.id }]);
    expect(() => ledger.link({ srcId: source.id, dstId: isolated.id, relation: 'RELATES', scopeKey, visibility: 'group_shared' }))
      .toThrow(/persona/);
    expect(() => ledger.supersede({ scopeKey, visibility: 'group_shared', content: '共享更新', subjectKey: 'drink', targetAtomId: claim.id }))
      .toThrow(/persona/);
    expect(() => ledger.forgetClaim({ atomId: claim.id, scopeKey })).toThrow(/persona/);
    const shared = ledger.supersede({ scopeKey, visibility: 'group_shared', content: '共享咖啡', subjectKey: 'drink', anchors: ['咖啡'] });
    expect(shared.superseded).toEqual([]);
    expect(ledger.getAtom(claim.id)?.isActive).toBe(true);

    for (const personaId of [undefined, 'a', 'b']) {
      const block = ledger.coreBlocks.upsert({ scopeKey, key: 'summary', visibility: 'group_shared', label: '概况', content: personaId ?? 'shared', personaId });
      expect(block.revision).toBe(1);
    }
    const updated = ledger.coreBlocks.upsert({ scopeKey, key: 'summary', visibility: 'group_shared', label: '概况', content: 'a2', personaId: 'a', expectedRevision: 1 });
    expect(updated.revision).toBe(2);
    expect(ledger.coreBlocks.get(scopeKey, 'summary')?.content).toBe('shared');
    expect(ledger.coreBlocks.list(scopeKey, 'b')).toHaveLength(1);
    expect(ledger.coreBlocks.remove(scopeKey, 'summary', 'a')).toBe(true);
    expect(ledger.coreBlocks.get(scopeKey, 'summary', 'b')?.revision).toBe(1);
    expect(ledger.forgetClaim({ atomId: claim.id, scopeKey, personaId: 'a' }).claim.personaId).toBe('a');
  });
});
