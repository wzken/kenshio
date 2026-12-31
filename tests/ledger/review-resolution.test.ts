import { describe, expect, it } from 'vitest';
import type { ScopeKey } from '../../src/contracts.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import { eligibleReviewEvidenceSql } from '../../src/ledger/review-evidence.ts';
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

it('releases episode evidence only after all same-partition disputes permit it', () => {
  const { db } = setup();
  try {
    const ledger = createCognitiveLedger(db);
    const source = ledger.appendUtterance({ scopeKey, visibility, content: '观测到了彗星' });
    const episode = ledger.appendClaim({ scopeKey, visibility, subjectKey: 'episode:2026-12-07', content: '观星记录', sourceAtomIds: [source.id] });
    const queue = (key: string, partition: ScopeKey = scopeKey) => enqueueMemoryReview(db, { scopeKey: partition, visibility,
      dedupeKey: key, kind: 'trust_conflict', payload: { proposedSourceIds: [source.id] } });
    const eligible = db.prepare(`SELECT a.id FROM atoms a WHERE a.id IN (?, ?) AND ${eligibleReviewEvidenceSql('a')} ORDER BY a.seq`).pluck();
    const ids = () => eligible.all(source.id, episode.id);
    queue('foreign', 'qq:group:200');
    expect(ids()).toEqual([source.id, episode.id]);
    const first = queue('first');
    const second = queue('second');
    const setStatus = db.prepare('UPDATE memory_review_queue SET status = ? WHERE id = ?');
    setStatus.run('approved', first.id);
    expect(ids()).toEqual([]);
    setStatus.run('stale', second.id);
    expect(ids()).toEqual([]);
    setStatus.run('approved', second.id);
    expect(ids()).toEqual([source.id, episode.id]);
  } finally { db.close(); }
});

function setup() {
  const db = openVectorLedgerDb();
  setLedgerMetaValue(db, VECTOR_INDEX_MARKER, JSON.stringify({ dimension: 4, driver: 'better-sqlite3', type: 'float', generation: 'test', modelId: 'test/embed' }));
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

  it('collects repeated conflict evidence and preserves rejection when equivalent text arrives again', async () => {
    const { db, ledger, api, resolve } = setup();
    try {
      const subjectKey = 'user:u1:coffee';
      ledger.appendClaim({ scopeKey, visibility, subjectKey, content: 'Alice drinks plain coffee', meta: { sourceTrust: 'inbound_group' } });
      const propose = (id: string, content: string) => {
        const source = ledger.appendUtterance({ id, scopeKey, visibility, content, authorId: 'u2', meta: { origin: 'inbound' } });
        indexAtomFts(db, source);
        return writeUntrustedClaim(db, { scopeKey, visibility, subjectKey, content, sourceAtomIds: [id] }, 'append');
      };
      const first = propose('first-report', 'Alice drinks tangerine coffee');
      if (!first || !('reviewId' in first)) throw new Error('expected a trust review');
      const { reviewId } = first;
      expect(propose('second-report', 'alice drinks  tangerine coffee')).toEqual(first);
      const list = (status: string) => api.handle({ method: 'GET', path: '/api/cognitive/reviews', query: { scopeKey, status } });
      expect((await list('pending')).body).toMatchObject({ reviews: [{ id: reviewId, proposedEvidence: [{ id: 'first-report' }, { id: 'second-report' }] }] });
      const recall = createRecallService(db);
      const query = { scopeKey, viewer, text: 'tangerine coffee', automatic: { inboundAtomIds: [] } };
      expect(recall.recall(query).hits.map(({ atomId }) => atomId)).not.toContain('second-report');

      expect((await resolve(reviewId, 'reject')).status).toBe(200);
      expect(propose('third-report', 'ALICE drinks tangerine coffee')).toBeUndefined();
      expect((await list('pending')).body).toMatchObject({ reviews: [] });
      expect((await list('rejected')).body).toMatchObject({ reviews: [{ id: reviewId,
        proposedEvidence: [{ id: 'first-report' }, { id: 'second-report' }, { id: 'third-report' }],
      }] });
      expect(recall.recall(query).hits.map(({ atomId }) => atomId)).not.toContain('third-report');
      expect(recall.recall({ scopeKey, viewer, text: query.text }).hits.map(({ atomId }) => atomId)).toContain('third-report');
    } finally { db.close(); }
  });

  it('replaces only the explicit target and lets an approved ambiguous append preserve existing facts', async () => {
    const { db, ledger, api, resolve } = setup();
    try {
      const subjectKey = 'user:u1:coffee';
      const oldMedia = 'a'.repeat(64);
      const newMedia = 'b'.repeat(64);
      const oldSource = ledger.appendUtterance({ scopeKey, visibility, content: 'I take hazelnut in my coffee', mediaSha256: oldMedia });
      const newSource = ledger.appendUtterance({ scopeKey, visibility, content: 'I take chocolate in my coffee', mediaSha256: newMedia });
      const insertMedia = db.prepare(`INSERT INTO media_assets (sha256, ext, mime, bytes, role, scope_key, visibility, review_status, created_at)
        VALUES (?, 'png', 'image/png', 64, 'pinned', ?, ?, 'approved', ?)`);
      for (const sha of [oldMedia, newMedia]) insertMedia.run(sha, scopeKey, visibility, Date.now());
      const fact = (id: string, content: string, sourceAtomIds?: string[]) => ledger.appendClaim({ id, scopeKey, visibility, subjectKey, content, sourceAtomIds, meta: { sourceTrust: 'inbound_group' } });
      const flavour = fact('flavour', 'Morning coffee with hazelnut', [oldSource.id]);
      const time = fact('time', 'Coffee at six each morning');
      const explicit = { scopeKey, visibility, subjectKey: ` ${subjectKey} `, content: 'Morning coffee with chocolate', targetAtomId: flavour.id, sourceAtomIds: [newSource.id] };
      expect(() => writeUntrustedClaim(db, { ...explicit, targetAtomId: 'missing' }, 'supersede')).toThrow('target not found');
      const proposed = writeUntrustedClaim(db, explicit, 'supersede');
      if (!proposed || !('reviewId' in proposed)) throw new Error('expected an explicit trust review');
      const pending = await api.handle({ method: 'GET', path: '/api/cognitive/reviews', query: { scopeKey } });
      expect(pending.body).toMatchObject({ reviews: [{
        independentAddition: false, previous: [{ id: flavour.id, willReplace: true }],
      }] });
      expect((await resolve(proposed.reviewId, 'approve')).status).toBe(200);
      expect(ledger.getAtom(flavour.id)?.isActive).toBe(false);
      expect(ledger.getAtom(time.id)?.isActive).toBe(true);
      expect(db.prepare("SELECT l.dst_id FROM links l JOIN atoms a ON a.id = l.src_id WHERE a.content = ? AND l.relation = 'DERIVED_FROM'")
        .pluck().all(explicit.content)).toEqual([newSource.id]);
      expect(db.prepare("SELECT media_sha256, json_extract(meta, '$.relatedMediaShas') AS related_media FROM atoms WHERE content = ?")
        .get(explicit.content)).toEqual({ media_sha256: newMedia, related_media: JSON.stringify([newMedia]) });

      const ambiguous = writeUntrustedClaim(db, { scopeKey, visibility, subjectKey, content: 'Coffee mug is green' }, 'append');
      if (!ambiguous || !('reviewId' in ambiguous)) throw new Error('expected an ambiguous trust review');
      expect((await api.handle({ method: 'GET', path: '/api/cognitive/reviews', query: { scopeKey } })).body).toMatchObject({
        reviews: [{ id: ambiguous.reviewId, independentAddition: true, previous: [
          { content: explicit.content, willReplace: false }, { id: time.id, willReplace: false },
        ] }],
      });
      expect((await resolve(ambiguous.reviewId, 'approve')).status).toBe(200);
      expect(db.prepare("SELECT dst_id FROM links WHERE relation = 'SUPERSEDES'").all()).toEqual([{ dst_id: flavour.id }]);
      expect(db.prepare("SELECT content FROM atoms WHERE kind = 'claim' AND is_active = 1 ORDER BY seq").pluck().all())
        .toEqual(['Coffee at six each morning', 'Morning coffee with chocolate', 'Coffee mug is green']);
    } finally { db.close(); }
  });

  it('reviews conflicts across lifetimes and approves only exact-lifetime replacements', async () => {
    const { db, ledger, api, resolve } = setup();
    try {
      const subjectKey = 'user:u1:coffee';
      const expiresAt = Date.now() + 60_000;
      const stable = ledger.appendClaim({ scopeKey, visibility, subjectKey, content: 'Usually drinks plain coffee', meta: { sourceTrust: 'inbound_group' } });
      const temporary = { scopeKey, visibility, subjectKey, expiresAt };
      const independent = writeUntrustedClaim(db, { ...temporary, content: 'Coffee machine is out today' }, 'append');
      if (!independent || !('reviewId' in independent)) throw new Error('expected a conflict despite different lifetimes');
      expect(db.prepare("SELECT id FROM atoms WHERE content = 'Coffee machine is out today'").get()).toBeUndefined();
      expect((await resolve(independent.reviewId, 'approve')).status).toBe(200);
      expect(ledger.getAtom(stable.id)?.isActive).toBe(true);
      expect(db.prepare("SELECT expires_at FROM atoms WHERE content = 'Coffee machine is out today' AND is_active = 1").pluck().get()).toBe(expiresAt);
      const shifted = writeUntrustedClaim(db, { ...temporary, expiresAt: expiresAt + 1, content: 'Coffee machine is working today' }, 'append');
      if (!shifted || !('reviewId' in shifted)) throw new Error('changing lifetime by 1 ms must not bypass review');
      expect(db.prepare("SELECT id FROM atoms WHERE content = 'Coffee machine is working today'").get()).toBeUndefined();
      const sameLifetime = writeUntrustedClaim(db, { ...temporary, content: 'Coffee machine repair rescheduled' }, 'append');
      if (!sameLifetime || !('reviewId' in sameLifetime)) throw new Error('expected a mixed trust review');
      expect((await api.handle({ method: 'GET', path: '/api/cognitive/reviews', query: { scopeKey } })).body).toMatchObject({
        reviews: expect.arrayContaining([expect.objectContaining({
          id: sameLifetime.reviewId, independentAddition: false, previous: [
            expect.objectContaining({ content: 'Coffee machine is out today', willReplace: true }),
            { id: stable.id, content: stable.content, willReplace: false },
          ],
        })]),
      });
      const trusted = ledger.appendClaim({ ...temporary, content: 'Coffee machine will be fixed by noon', meta: { sourceTrust: 'inbound_group' } });
      expect(() => writeUntrustedClaim(db, { ...temporary, content: 'Wrong lifetime', targetAtomId: stable.id }, 'supersede')).toThrow('expiry mismatch');
      const proposed = writeUntrustedClaim(db, { ...temporary, content: 'Coffee machine will be fixed by five', targetAtomId: trusted.id }, 'supersede');
      if (!proposed || !('reviewId' in proposed)) throw new Error('expected a temporary trust review');
      expect((await resolve(proposed.reviewId, 'approve')).status).toBe(200);
      expect(ledger.getAtom(stable.id)?.isActive).toBe(true);
      expect(ledger.getAtom(trusted.id)?.isActive).toBe(false);
      expect(db.prepare("SELECT is_active, expires_at FROM atoms WHERE content = 'Coffee machine will be fixed by five'").get())
        .toEqual({ is_active: 1, expires_at: expiresAt });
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
