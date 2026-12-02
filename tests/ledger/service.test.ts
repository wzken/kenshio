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
});
