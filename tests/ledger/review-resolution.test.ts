import { describe, expect, it } from 'vitest';
import type { ScopeKey } from '../../src/contracts.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import { writeUntrustedClaim } from '../../src/ledger/review-resolution.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { persistedClaimTrustRank, sourceTrustRank } from '../../src/ledger/source-trust.ts';
import { applySupersede } from '../../src/ledger/supersede.ts';
import { createCognitiveApi } from '../../src/studio/cognitive-api.ts';
import { indexAtomFts, VECTOR_INDEX_MARKER } from '../../src/ledger/indexes.ts';
import { setLedgerMetaValue } from '../../src/ledger/schema.ts';
import { openVectorLedgerDb, insertVector } from '../ledger/ledger-test-utils.ts';

const scopeKey: ScopeKey = 'qq:group:100';
const visibility = 'group_shared' as const;
const viewer = { scopeKey, chatType: 'group', network: 'qq' } as const;

function setup() {
  const db = openVectorLedgerDb();
  setLedgerMetaValue(db, VECTOR_INDEX_MARKER, JSON.stringify({ dimension: 4, type: 'float', modelId: 'test/embed' }));
  const ledger = createCognitiveLedger(db);
  const api = createCognitiveApi({ db, cognitive: ledger });
  const resolve = (id: string, action: 'approve' | 'reject', scope: ScopeKey = scopeKey) => api.handle({
    method: 'POST', path: `/api/cognitive/reviews/${id}/resolve`, body: { scopeKey: scope, action },
  });
  return { db, ledger, api, resolve };
}

describe('memory review and batch rollback', () => {
  it('keeps source trust in five tiers and recognizes the historical Studio provenance', () => {
    expect(['admin_explicit', 'inbound_private', 'inbound_group', 'model_or_third_party', 'external_tool'].map(sourceTrustRank))
      .toEqual([4, 4, 3, 2, 1]);
    expect(persistedClaimTrustRank({ manual: true, source: 'studio' })).toBe(4);
    expect(persistedClaimTrustRank({ callerIsAdmin: true })).toBe(2);
  });
  it('requires the exact pending cross-subject proposal and permits archived utterance evidence', async () => {
    const { db, ledger, api, resolve } = setup();
    try {
      for (const [id, subjectKey] of [['first', 'drink'], ['second', 'user:1:beverage']] as const) {
        const source = ledger.appendUtterance({ id: `source-${id}`, scopeKey, visibility, content: '我平时喝拿铁' });
        ledger.appendClaim({ id, scopeKey, visibility, subjectKey, sourceAtomIds: [source.id], content: '偏好拿铁咖啡' });
      }
      db.prepare("UPDATE atoms SET is_active = 0 WHERE kind = 'utterance'").run();
      const input = { scopeKey, visibility, subjectKey: 'user:1:beverage', content: '偏好拿铁咖啡', targetAtomIds: ['first', 'second'] };
      const proposal = () => enqueueMemoryReview(db, {
        kind: 'cross_subject_merge', scopeKey, visibility, dedupeKey: 'same-pair', payload: input, evidence: ['source-first', 'source-second'],
      });
      const rejected = proposal();
      expect(proposal().id).toBe(rejected.id);
      expect(() => applySupersede(db, input)).toThrow('target subject mismatch');
      expect(() => ledger.link({ srcId: 'second', dstId: 'first', scopeKey, visibility, relation: 'SUPERSEDES', meta: { crossSubject: 1 } })).toThrow('memory review');
      expect((await resolve(rejected.id, 'approve', 'qq:group:200')).status).toBe(404);
      expect((await resolve(rejected.id, 'reject')).status).toBe(200);
      expect(() => applySupersede(db, input, { allowCrossSubject: true, reviewId: rejected.id })).toThrow('matching pending review');
      const review = proposal();
      const list = await api.handle({ method: 'GET', path: '/api/cognitive/reviews', query: { scopeKey, status: 'pending' } });
      expect(list.body).toMatchObject({ reviews: [{ id: review.id, evidence: [{ id: 'source-first' }, { id: 'source-second' }] }] });
      expect((await resolve(review.id, 'approve')).status).toBe(200);
      expect((await resolve(review.id, 'approve')).status).toBe(409);
      expect(db.prepare("SELECT json_extract(meta,'$.reviewId') AS review FROM links WHERE relation = 'SUPERSEDES'").all())
        .toEqual([{ review: review.id }, { review: review.id }]);
    } finally { db.close(); }
  });

  it('stales a review when a target changes or evidence is outside its partition', async () => {
    const { db, ledger, resolve } = setup();
    try {
      const old = ledger.appendClaim({ scopeKey, visibility, subjectKey: 'drink', content: '喜欢美式咖啡', meta: { sourceTrust: 'inbound_group' } });
      const source = ledger.appendUtterance({ scopeKey: 'qq:group:200', visibility, content: '喜欢拿铁咖啡' });
      const create = (dedupeKey: string, evidence: string[]) => enqueueMemoryReview(db, {
        kind: 'trust_conflict', scopeKey, visibility, dedupeKey, evidence,
        payload: { content: '喜欢拿铁咖啡', subjectKey: 'drink', targetAtomIds: [old.id] },
      });
      const other = create('wrong-source', [source.id]);
      expect((await resolve(other.id, 'approve')).status).toBe(409);
      const targetChanged = create('inactive-target', []);
      db.prepare('UPDATE atoms SET is_active = 0 WHERE id = ?').run(old.id);
      expect((await resolve(targetChanged.id, 'approve')).status).toBe(409);
      expect(db.prepare("SELECT status FROM memory_review_queue WHERE status = 'stale'").all()).toHaveLength(2);
    } finally { db.close(); }
  });

  it('keeps trusted facts editable through Studio and queues tool text against a v8 manual fact', async () => {
    const { db, ledger, api } = setup();
    try {
      const old = ledger.appendClaim({ scopeKey, visibility, subjectKey: 'drink', content: '喜欢美式咖啡', meta: { manual: true, source: 'studio' } });
      const proposed = writeUntrustedClaim(db, { scopeKey, visibility, subjectKey: 'drink', content: '喜欢拿铁咖啡' }, 'append');
      expect(proposed).toMatchObject({ reviewId: expect.any(String) });
      expect(db.prepare("SELECT COUNT(*) AS n FROM atoms WHERE content = '喜欢拿铁咖啡'").get()).toEqual({ n: 0 });
      const edit = await api.handle({ method: 'POST', path: '/api/cognitive/claims', body: { scopeKey, content: '改喝浓缩咖啡', supersedeAtomId: old.id } });
      expect(edit.body).toMatchObject({ atom: { meta: { sourceTrust: 'admin_explicit' } } });
      const edited = (edit.body as { atom: { id: string } }).atom;
      const forget = await api.handle({ method: 'POST', path: `/api/cognitive/claims/${edited.id}/forget`, body: { scopeKey } });
      expect(forget.status).toBe(200);
      expect(ledger.getAtom(edited.id)?.isActive).toBe(false);
    } finally { db.close(); }
  });

  it('rejects split and successor rollbacks and restores all four recall hits with one batch rollback', async () => {
    const { db, ledger, api } = setup();
    try {
      const old = ['fact-a', 'fact-b', 'fact-c', 'fact-d'];
      for (const [i, id] of old.entries()) {
        const atom = ledger.appendClaim({ id, scopeKey, visibility, subjectKey: 'coffee', content: `咖啡偏好 ${i}` });
        indexAtomFts(db, atom);
        insertVector(db, 'vec_atoms_hot', atom.seq, [1, 0, 0, 0]);
      }
      const merged = ledger.supersede({ scopeKey, visibility, subjectKey: 'coffee', content: '咖啡偏好合并', targetAtomIds: old });
      const edge = merged.edges[0]!;
      const rollback = (id: string) => api.handle({ method: 'POST', path: `/api/cognitive/supersede/batch/${id}/rollback`, body: { scopeKey } });
      expect(() => ledger.rollbackSupersede(edge.seq)).toThrow('together');
      expect((await api.handle({ method: 'POST', path: `/api/cognitive/supersede/${edge.seq}/rollback`, body: { scopeKey } })).status).toBe(409);
      const next = ledger.supersede({ scopeKey, visibility, subjectKey: 'coffee', content: '更新咖啡偏好', targetAtomId: merged.claim.id });
      expect((await rollback(merged.claim.id)).status).toBe(409);
      expect((await rollback(next.claim.id)).status).toBe(409);
      ledger.rollbackSupersede(next.edges[0]!.seq);
      expect((await rollback(merged.claim.id)).body).toMatchObject({ result: { restoredAtomIds: old } });
      const recalled = createRecallService(db).recall({ scopeKey, viewer, text: '咖啡偏好', embedding: Float32Array.of(1, 0, 0, 0) });
      expect(recalled.hits.map(({ atomId }) => atomId)).toEqual(expect.arrayContaining(old));
      expect(recalled.hits.map(({ atomId }) => atomId)).not.toContain(merged.claim.id);
      expect(db.prepare('SELECT COUNT(*) AS n FROM vec_atoms_hot').get()).toEqual({ n: 4 });
    } finally { db.close(); }
  });
});
