import { afterEach, describe, expect, it } from 'vitest';
import type { PrivacyViewer } from '../../src/contracts.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { readMemoryEvidence } from '../../src/ledger/evidence.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { applySupersede } from '../../src/ledger/supersede.ts';
import { openLedgerDb, seedAtom } from './ledger-test-utils.ts';

describe('memory evidence', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
  const viewer: PrivacyViewer = { scopeKey: 'qq:group:100', network: 'qq', chatType: 'group' };

  function setup() {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const privacy = createPrivacyWall(db);
    const link = (source: string, destination: string, scopeKey = viewer.scopeKey, visibility = 'group_shared', relation = 'DERIVED_FROM') => {
      db.prepare('INSERT INTO links (src_id,dst_id,relation,scope_key,visibility,created_at) VALUES (?,?,?,?,?,?)')
        .run(source, destination, relation, scopeKey, visibility, 1);
    };
    return { db, privacy, link };
  }

  it('reads direct unindexed utterances and excludes malformed links, other scopes, and other kinds', () => {
    const { db, privacy, link } = setup();
    seedAtom(db, { id: 'claim', kind: 'claim', subjectKey: 'drink' });
    seedAtom(db, { id: 'pruned', content: '原话' });
    seedAtom(db, { id: 'hidden', scopeKey: 'qq:group:200' });
    seedAtom(db, { id: 'private', visibility: 'private' });
    seedAtom(db, { id: 'persona', personaId: 'other' });
    seedAtom(db, { id: 'nested', kind: 'claim', subjectKey: 'nested' });
    seedAtom(db, { id: 'related' });
    seedAtom(db, { id: 'mismatch' });
    for (const id of ['pruned', 'hidden', 'private', 'persona', 'nested']) link('claim', id);
    link('claim', 'related', viewer.scopeKey, 'group_shared', 'RELATES');
    link('claim', 'mismatch', 'qq:group:200');
    expect(JSON.parse(readMemoryEvidence(db, privacy, { atomId: 'claim', viewer }))).toEqual({
      claim: { atomId: 'claim', content: 'claim', createdAt: expect.any(Number) },
      sources: [{ atomId: 'pruned', content: '原话', createdAt: expect.any(Number) }],
      truncated: false,
    });
  });

  it('returns the same not_found for hidden, superseded, missing, or non-claim targets', () => {
    const { db, privacy } = setup();
    seedAtom(db, { id: 'claim', kind: 'claim', subjectKey: 'drink' });
    seedAtom(db, { id: 'private', kind: 'claim', subjectKey: 'drink', visibility: 'private' });
    seedAtom(db, { id: 'persona', kind: 'claim', subjectKey: 'drink', personaId: 'other' });
    seedAtom(db, { id: 'utterance' });
    applySupersede(db, { scopeKey: viewer.scopeKey, visibility: 'group_shared', content: 'new', subjectKey: 'drink', targetAtomId: 'claim' });
    for (const atomId of ['claim', 'private', 'persona', 'utterance', 'missing']) {
      expect(readMemoryEvidence(db, privacy, { atomId, viewer })).toBe('not_found');
    }
    expect(readMemoryEvidence(db, privacy, { atomId: 'persona', viewer, personaContext: { personaId: 'other', memoryMode: 'persona' } })).toContain('persona');
  });

  it('expires evidence at its deadline and continues enforcing scope and persona privacy', () => {
    const { db, privacy } = setup();
    const ledger = createCognitiveLedger(db);
    const expiresAt = 200;
    const claim = ledger.appendClaim({ scopeKey: viewer.scopeKey, visibility: 'group_shared', content: 'temporary', subjectKey: 'fact', createdAt: 100, expiresAt });
    const hidden = ledger.appendClaim({ scopeKey: 'qq:group:200', visibility: 'group_shared', content: 'hidden', subjectKey: 'fact', createdAt: 100, expiresAt });
    expect(readMemoryEvidence(db, privacy, { atomId: claim.id, viewer, now: expiresAt - 1 })).toContain('temporary');
    expect(readMemoryEvidence(db, privacy, { atomId: hidden.id, viewer, now: expiresAt - 1 })).toBe('not_found');
    expect(readMemoryEvidence(db, privacy, { atomId: claim.id, viewer, now: expiresAt })).toBe('not_found');
  });

  it('rechecks membership for private viewers and bounds source count and text', () => {
    const { db, privacy, link } = setup();
    seedAtom(db, { id: 'claim', kind: 'claim', subjectKey: 'drink', content: 'x'.repeat(1000) });
    for (let i = 0; i < 8; i++) {
      seedAtom(db, { id: `u${i}`, content: 'y'.repeat(1000) });
      link('claim', `u${i}`);
    }
    const privateViewer: PrivacyViewer = { scopeKey: 'qq:private:u1', network: 'qq', chatType: 'private', uid: 'u1' };
    privacy.grantMembership({ uid: 'u1', scopeKey: viewer.scopeKey, alias: 'u1' });
    const result = readMemoryEvidence(db, privacy, { atomId: 'claim', viewer: privateViewer });
    expect(JSON.parse(result)).toMatchObject({
      claim: { content: 'x'.repeat(500) + '…' },
      sources: Array.from({ length: 5 }, (_, i) => ({ atomId: `u${i}`, content: 'y'.repeat(500) + '…' })),
      truncated: true,
    });
    privacy.revokeMembership('u1', viewer.scopeKey);
    expect(readMemoryEvidence(db, privacy, { atomId: 'claim', viewer: privateViewer })).toBe('not_found');
  });
});
