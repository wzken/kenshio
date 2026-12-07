import { afterEach, describe, expect, it } from 'vitest';
import { createDistiller } from '../../src/ledger/distiller.ts';
import { openLoopExpiry } from '../../src/ledger/open-loops.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import { resolveMemoryReview } from '../../src/ledger/review-resolution.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { createFakeLlm } from '../engine/live-harness.ts';
import { openLedgerDb } from './ledger-test-utils.ts';

const scopeKey = 'qq:private:u1';
const visibility = 'private';
const start = Date.UTC(2026, 11, 1, 1);
const viewer = { scopeKey, network: 'qq', chatType: 'private', uid: 'u1' } as const;

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function setup() {
  const db = openLedgerDb();
  cleanups.push(() => db.close());
  return { db, cognitive: createCognitiveLedger(db) };
}

describe('P3 durable memory', () => {
  it.each([false, true])('writes a permanent resolution without superseding the loop (late: %s)', async (late) => {
    const { db, cognitive } = setup();
    let now = start;
    const dueAt = start + 10_000;
    const llm = createFakeLlm();
    const distiller = createDistiller({ db, llm: llm.service, now: () => now });
    const source = cognitive.appendUtterance({ scopeKey, visibility, content: '我会在截止前提交合同', authorId: 'u1',
      createdAt: now, meta: { origin: 'inbound' } });
    llm.controller.reply = JSON.stringify({ claims: [{
      ref: 'new:1', content: '承诺提交合同', subjectKey: 'user:u1:contract',
      category: 'temporary', dueAt, confidence: 0.9, sourceSeqs: [source.seq],
    }] });
    expect((await distiller.distill(scopeKey)).claims).toBe(1);
    const row = db.prepare<[], { id: string; expires_at: number }>("SELECT id, expires_at FROM atoms WHERE kind = 'claim'").get()!;
    expect(row.expires_at).toBe(openLoopExpiry(dueAt));
    expect(cognitive.getAtom(row.id)?.meta.openLoop).toEqual({ dueAt, status: 'open' });
    expect(db.prepare("SELECT COUNT(*) AS n FROM atoms WHERE kind = 'directive'").get()).toEqual({ n: 1 });

    now = late ? row.expires_at + 1 : dueAt - 1;
    const feedback = cognitive.appendUtterance({ scopeKey, visibility, content: '我已经提交合同了', authorId: 'u1',
      createdAt: now, meta: { origin: 'inbound' } });
    llm.controller.reply = JSON.stringify({ claims: [{
      ref: 'new:1', content: '已提交合同', subjectKey: 'user:u1:contract', category: 'project_fact',
      confidence: 0.9, sourceSeqs: [feedback.seq], resolvesOpenLoopId: row.id,
    }] });
    expect((await distiller.distill(scopeKey)).claims).toBe(1);
    expect(llm.calls.at(-1)?.messages.at(-1)?.content).toContain('待结案承诺');
    expect(cognitive.getAtom(row.id)?.meta.openLoop).toEqual({ dueAt, status: 'resolved', resolvedAt: now });
    expect(db.prepare(`SELECT l.relation, l.evidence, a.expires_at FROM links l JOIN atoms a ON a.id = l.src_id
      WHERE l.dst_id = ?`).all(row.id)).toEqual([{ relation: 'RELATES', evidence: 'open_loop_resolved', expires_at: null }]);
  });

  it.each(['revision', 'expired', 'wrong persona', 'missing evidence'])('marks a core review stale for %s', (reason) => {
    const { db, cognitive } = setup();
    const key = 'profile:summary';
    const persona = cognitive.personas.create({ id: 'draft-partition', name: 'draft partition', body: 'separate' });
    const draft = cognitive.appendClaim({ scopeKey, visibility, subjectKey: 'user:u1:summary', content: '偏好详细说明', createdAt: start,
      ...(reason === 'expired' ? { expiresAt: start + 10 } : {}),
      meta: { sourceTrust: reason === 'missing evidence' ? 'inbound_private' : 'admin_explicit', confidence: 0.9 },
    });
    const reviewPersonaId = reason === 'wrong persona' ? persona.id : null;
    const review = enqueueMemoryReview(db, {
      kind: 'core_block_proposal', scopeKey, visibility, personaId: reviewPersonaId, dedupeKey: key,
      expectedRevision: 0, payload: { key, content: '提供详细说明', claimIds: [draft.id] },
    }, start);
    if (reason === 'revision') cognitive.coreBlocks.upsert({ scopeKey, visibility, key, content: '手工编辑', label: '摘要' });
    expect(resolveMemoryReview(db, { id: review.id, caller: viewer, personaId: reviewPersonaId,
      action: 'approve', now: start + 20 })).toBe('stale');
    expect(cognitive.coreBlocks.get(scopeKey, key, reviewPersonaId ?? undefined)?.content)
      .toBe(reason === 'revision' ? '手工编辑' : undefined);
  });

  it('invalidates a draft and advances the revision when the identical core block is recreated', () => {
    const { db, cognitive } = setup();
    const key = 'profile:summary';
    const block = { scopeKey, key, visibility, label: '摘要', content: '原始摘要' } as const;
    const previous = cognitive.coreBlocks.upsert(block);
    const claim = cognitive.appendClaim({ scopeKey, visibility, subjectKey: 'user:u1:summary', content: '偏好详细说明',
      meta: { sourceTrust: 'admin_explicit', confidence: 1 } });
    const review = enqueueMemoryReview(db, {
      kind: 'core_block_proposal', scopeKey, visibility, dedupeKey: key,
      expectedRevision: previous.revision, payload: { key, content: '提供详细说明', claimIds: [claim.id] },
    }, start);
    expect(cognitive.coreBlocks.remove(scopeKey, key)).toBe(true);
    expect(cognitive.coreBlocks.upsert(block).revision).toBe(previous.revision + 1);
    expect(db.prepare('SELECT status FROM memory_review_queue WHERE id = ?').get(review.id)).toEqual({ status: 'stale' });
    expect(resolveMemoryReview(db, { id: review.id, caller: viewer, personaId: null, action: 'approve' })).toBe('resolved');
    expect(cognitive.coreBlocks.get(scopeKey, key)?.content).toBe(block.content);
  });
});
