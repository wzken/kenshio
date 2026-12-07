import { expect, it } from 'vitest';
import { timeCandidateSeqs } from '../../src/ledger/memory-time.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { openLedgerDb, seedAtom } from './ledger-test-utils.ts';

it('retrieves overlapping events and creation dates within a local month portion and applies privacy', () => {
  const db = openLedgerDb();
  try {
    const timezone = 'Asia/Shanghai';
    const scopeKey = 'qq:private:alice';
    const now = Date.UTC(2026, 11, 20);
    const viewer = { scopeKey, chatType: 'private', network: 'qq', now } as const;
    const privacy = createPrivacyWall(db).clause(viewer, 'a');
    const seed = (id: string, extras: Partial<Parameters<typeof seedAtom>[1]>) => seedAtom(db,
      { id, scopeKey, visibility: 'private', kind: 'claim', subjectKey: id, createdAt: now, ...extras });
    const episode = seed('episode', { meta: { category: 'episode', validFrom: Date.UTC(2026, 10, 29), validUntil: Date.UTC(2026, 11, 2) } });
    const fact = seed('fact', { createdAt: Date.UTC(2026, 10, 30, 16) });
    const prior = seed('before-local-midnight', { createdAt: Date.UTC(2026, 10, 30, 15, 59, 59) });
    seed('other-scope', { scopeKey: 'qq:private:bob', createdAt: Date.UTC(2026, 11, 1) });
    seed('inactive', { createdAt: Date.UTC(2026, 11, 3) });
    db.prepare("UPDATE atoms SET is_active = 0 WHERE id = 'inactive'").run();
    expect(timeCandidateSeqs(db, privacy, '12月初发生了什么', now, timezone, 10)).toEqual([episode, fact]);
    expect(timeCandidateSeqs(db, privacy, '11月份的记录', now, timezone, 10)).toEqual([episode, prior]);
    expect(timeCandidateSeqs(db, privacy, '随便聊聊', now, timezone, 10)).toBeUndefined();
  } finally {
    db.close();
  }
});
