import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ScopeKey } from '../../src/contracts.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { createCognitiveApi } from '../../src/studio/cognitive-api.ts';
import { openVectorLedgerDb, seedAtom, insertVector } from '../ledger/ledger-test-utils.ts';

const SCOPE = 'qq:group:100' as ScopeKey;
const OTHER = 'qq:group:200' as ScopeKey;

describe('v2.1 Studio memory management API', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup() {
    const db = openVectorLedgerDb(4);
    const cognitive = createCognitiveLedger(db);
    const kick = vi.fn();
    const api = createCognitiveApi({
      db,
      cognitive,
      backfill: { kick, running: true },
    });
    cleanups.push(() => db.close());
    return { db, cognitive, api, kick };
  }

  it('requires an injected ledger and removes optional service routes', async () => {
    const db = openVectorLedgerDb(4);
    cleanups.push(() => db.close());
    const missing = createCognitiveApi({ db });
    expect((await missing.handle({ method: 'GET', path: '/api/cognitive/scopes' })).status).toBe(503);
    const ledgerOnly = createCognitiveApi({ db, cognitive: createCognitiveLedger(db) });
    expect((await ledgerOnly.handle({ method: 'POST', path: '/api/cognitive/recall-sandbox', body: { scopeKey: SCOPE, text: 'coffee' } })).status).toBe(404);
    expect(ledgerOnly.routes.some((route) => route.path === '/api/cognitive/recall-sandbox')).toBe(false);
  });

  it('POST /claims writes a claim with FTS + vector kick, and supersede keeps the old atom append-only', async () => {
    const { db, api, kick } = setup();
    const first = await api.handle({
      method: 'POST',
      path: '/api/cognitive/claims',
      body: { scopeKey: SCOPE, content: '群主每周五组织观影', subjectKey: 'group:100:habit' },
    });
    expect(first.status).toBe(200);
    const firstAtom = (first.body as { atom: { id: string; seq: number; kind: string; visibility: string } }).atom;
    expect(firstAtom.kind).toBe('claim');
    expect(firstAtom.visibility).toBe('group_shared');
    expect(kick).toHaveBeenCalledWith(firstAtom.seq);
    const fts = db.prepare('SELECT COUNT(*) AS c FROM fts_atoms WHERE rowid = ?').get(firstAtom.seq) as { c: number };
    expect(Number(fts.c)).toBe(1);

    const second = await api.handle({
      method: 'POST',
      path: '/api/cognitive/claims',
      body: {
        scopeKey: SCOPE,
        content: '群主每周六组织观影',
        supersedeAtomId: firstAtom.id,
      },
    });
    expect(second.status).toBe(200);
    const secondBody = second.body as {
      atom: { id: string; seq: number };
      superseded: Array<{ id: string; isActive: boolean }>;
      links: Array<{ seq: number; relation: string }>;
    };
    expect(secondBody.links.some((link) => link.relation === 'SUPERSEDES')).toBe(true);
    expect(secondBody.superseded.some((atom) => atom.id === firstAtom.id && atom.isActive === false)).toBe(true);
    const old = db.prepare('SELECT is_active FROM atoms WHERE id = ?').get(firstAtom.id) as { is_active: number };
    expect(Number(old.is_active)).toBe(0);
    const fresh = db.prepare('SELECT is_active FROM atoms WHERE id = ?').get(secondBody.atom.id) as { is_active: number };
    expect(Number(fresh.is_active)).toBe(1);
  });

  it('POST /claims rejects invalid scope and cross-scope supersede/source atoms', async () => {
    const { db, api } = setup();
    const noScope = await api.handle({ method: 'POST', path: '/api/cognitive/claims', body: { content: 'x' } });
    expect(noScope.status).toBe(400);

    const outside = await api.handle({
      method: 'POST',
      path: '/api/cognitive/claims',
      body: { scopeKey: OTHER, content: '别的群的事实', subjectKey: 'other:fact' },
    });
    expect(outside.status).toBe(200);
    const outsideId = (outside.body as { atom: { id: string } }).atom.id;
    const cross = await api.handle({
      method: 'POST',
      path: '/api/cognitive/claims',
      body: { scopeKey: SCOPE, content: '试图跨群更替', supersedeAtomId: outsideId },
    });
    expect(cross.status).toBe(403);

    seedAtom(db, { id: 'private-source', scopeKey: 'qq:private:u1', visibility: 'private', content: '私聊原文' });
    const badSource = await api.handle({
      method: 'POST',
      path: '/api/cognitive/claims',
      body: { scopeKey: SCOPE, content: '带跨群来源的事实', sourceAtomIds: ['private-source'] },
    });
    expect(badSource.status).toBe(403);
  });

  it('POST /distill is absent without a provider and reports a real distill summary', async () => {
    const db = openVectorLedgerDb(4);
    cleanups.push(() => db.close());
    const noModel = createCognitiveApi({ db, cognitive: createCognitiveLedger(db) });
    const unavailable = await noModel.handle({
      method: 'POST',
      path: '/api/cognitive/distill',
      body: { scopeKey: SCOPE },
    });
    expect(unavailable.status).toBe(404);
    expect(noModel.routes.some((route) => route.path === '/api/cognitive/distill')).toBe(false);

    const kick = vi.fn();
    const distiller = {
      distill: vi.fn(async () => ({
        ok: true,
        processed: 5,
        claims: 2,
        supersedes: 1,
        relations: 3,
        coreBlocks: 1,
        tokensUsed: 42,
        budget: { day: '2026-11-29', limit: 100, spent: 42, remaining: 58 },
      })),
    };
    const api = createCognitiveApi({ db, cognitive: createCognitiveLedger(db), distiller, backfill: { kick, running: false } });
    const result = await api.handle({ method: 'POST', path: '/api/cognitive/distill', body: { scopeKey: SCOPE } });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true, claims: 2, supersedes: 1 });
    expect(String((result.body as { message: string }).message)).toContain('蒸馏完成');
    expect(distiller.distill).toHaveBeenCalledWith(SCOPE);
    expect(kick).toHaveBeenCalled();
  });

  it('GET/DELETE /members lists member_aliases scoped to the group and revokes authorization', async () => {
    const { cognitive, api } = setup();
    cognitive.grantGroupMembership({ uid: 'u1', scopeKey: SCOPE, alias: 'Alice', lastSeen: 1_000 });
    cognitive.grantGroupMembership({ uid: 'u2', scopeKey: SCOPE, alias: 'Bob', lastSeen: 2_000 });
    cognitive.grantGroupMembership({ uid: 'u1', scopeKey: OTHER, alias: 'Alice', lastSeen: 3_000 });

    const listed = await api.handle({ method: 'GET', path: '/api/cognitive/members', query: { scopeKey: SCOPE } });
    expect(listed.status).toBe(200);
    const members = (listed.body as { members: Array<{ uid: string; alias: string }> }).members;
    expect(members.map((member) => member.uid)).toEqual(['u2', 'u1']);
    expect(members[0]?.alias).toBe('Bob');

    const revoked = await api.handle({
      method: 'DELETE',
      path: '/api/cognitive/members',
      body: { scopeKey: SCOPE, uid: 'u1' },
    });
    expect(revoked.status).toBe(200);
    expect(revoked.body).toMatchObject({ ok: true, removed: 1 });
    const after = await api.handle({ method: 'GET', path: '/api/cognitive/members', query: { scopeKey: SCOPE } });
    expect((after.body as { members: Array<{ uid: string }> }).members.map((member) => member.uid)).toEqual(['u2']);

    const privateScope = await api.handle({
      method: 'GET',
      path: '/api/cognitive/members',
      query: { scopeKey: 'qq:private:u1' },
    });
    expect(privateScope.status).toBe(400);
  });

  it('GET /health reports kind distribution, vector coverage and backfill status', async () => {
    const { db, api } = setup();
    const claimSeq = seedAtom(db, {
      id: 'health-claim',
      kind: 'claim',
      subjectKey: 'health:fact',
      scopeKey: SCOPE,
      content: '一条可向量化的事实',
    });
    seedAtom(db, { id: 'health-utterance', kind: 'utterance', scopeKey: SCOPE, content: '一条原文' });
    seedAtom(db, { id: 'health-empty', kind: 'utterance', scopeKey: SCOPE, content: '   ' });
    seedAtom(db, { id: 'other-claim', kind: 'claim', subjectKey: 'other:fact', scopeKey: OTHER, content: '别的群' });
    insertVector(db, 'vec_atoms_hot', claimSeq, [1, 0, 0, 0]);

    const res = await api.handle({ method: 'GET', path: '/api/cognitive/health', query: { scopeKey: SCOPE } });
    expect(res.status).toBe(200);
    const health = res.body as {
      activeClaims: number;
      activeAtoms: number;
      totalAtoms: number;
      vectorEligibleAtoms: number;
      vectorizedAtoms: number;
      pendingVectors: number;
      vectorCoverage: number;
      kinds: Array<{ kind: string; total: number; active: number }>;
      backfill: { available: boolean; running: boolean };
    };
    expect(health.activeClaims).toBe(1);
    expect(health.activeAtoms).toBe(3);
    expect(health.totalAtoms).toBe(3);
    // 空白内容不计入向量回填分母。
    expect(health.vectorEligibleAtoms).toBe(2);
    expect(health.vectorizedAtoms).toBe(1);
    expect(health.pendingVectors).toBe(1);
    expect(health.vectorCoverage).toBe(0.5);
    expect(health.kinds).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'claim', active: 1 }),
      expect.objectContaining({ kind: 'utterance', active: 2 }),
    ]));
    expect(health.backfill).toEqual({ available: true, running: true });

    const missing = await api.handle({ method: 'GET', path: '/api/cognitive/health' });
    expect(missing.status).toBe(400);
  });

  it('ledger.forgetClaim archives via SUPERSEDES and rollback restores the original claim', async () => {
    const { db, cognitive } = setup();
    const atom = cognitive.appendClaim({
      scopeKey: SCOPE,
      visibility: 'group_shared',
      content: '旧事实',
      subjectKey: 'forget:fact',
      anchors: ['旧事实'],
    });
    const result = cognitive.forgetClaim({ atomId: atom.id, scopeKey: SCOPE, reason: 'test' });
    const edge = result.edges.find((item) => item.relation === 'SUPERSEDES');
    expect(edge).toBeTruthy();
    expect(cognitive.getAtom(atom.id)?.isActive).toBe(false);
    const fts = db.prepare('SELECT COUNT(*) AS c FROM fts_atoms WHERE rowid = ?').get(atom.seq) as { c: number };
    expect(Number(fts.c)).toBe(0);

    const restored = cognitive.rollbackSupersede(edge!.seq);
    expect(restored.restored).toBe(true);
    expect(cognitive.getAtom(atom.id)?.isActive).toBe(true);
    const ftsAfter = db.prepare('SELECT COUNT(*) AS c FROM fts_atoms WHERE rowid = ?').get(atom.seq) as { c: number };
    expect(Number(ftsAfter.c)).toBe(1);
  });
});
