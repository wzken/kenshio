import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ChatRequest, ChatResult } from '../../src/contracts.ts';
import { createDistiller } from '../../src/ledger/distiller.ts';
import { MAINTENANCE_TABLES } from '../../src/ledger/maintenance-schema.ts';
import { advanceLedgerCursor, changeMaintenancePause, maintenancePaused, readLedgerCursor, retiredRevision } from '../../src/ledger/maintenance-store.ts';
import { changeMemoryTopic, hidePersonalSources } from '../../src/ledger/memory-consent.ts';
import { createProfileSynthesizer } from '../../src/ledger/profile-synthesizer.ts';
import { createReconciliation } from '../../src/ledger/reconciliation.ts';
import { resolveMemoryReview, writeUntrustedClaim } from '../../src/ledger/review-resolution.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { applySupersede } from '../../src/ledger/supersede.ts';
import { createFakeLlm } from '../engine/live-harness.ts';
import { ftsContentOf, openLedgerDb, tableNames } from './ledger-test-utils.ts';

const scopeKey = 'qq:private:u1';
const room = { scopeKey, visibility: 'private' } as const;
const now = Date.parse('2027-01-09T04:00:00Z');
const old = now - 9 * 86_400_000;
function setup() {
  const db = openLedgerDb();
  onTestFinished(() => { db.close(); });
  const cognitive = createCognitiveLedger(db);
  const restrict = (enabled = true) => db.transaction(() => changeMemoryTopic(db, scopeKey, '工作', enabled, now)).immediate();
  const say = (content: string) => cognitive.appendUtterance({ ...room, authorId: 'u1', meta: { origin: 'inbound' }, content, createdAt: old });
  const fact = (content: string, subjectKey: string, sourceAtomIds: string[] = []) => cognitive.appendClaim({
    ...room, content, subjectKey, sourceAtomIds, createdAt: old, meta: { sourceTrust: 'admin_explicit', confidence: 1 },
  });
  return { db, cognitive, restrict, say, fact };
}

describe('structured maintenance and consent gates', () => {
  it('stores independent scan positions, pause state and retired revisions without creating metadata keys', () => {
    const { db, cognitive } = setup();
    expect(tableNames(db)).toEqual(expect.arrayContaining([...MAINTENANCE_TABLES]));
    const meta = () => db.prepare('SELECT * FROM ledger_meta ORDER BY key').all();
    const before = meta();
    advanceLedgerCursor(db, 'episodes', undefined, 0, 10, now);
    advanceLedgerCursor(db, 'episodes', scopeKey, 0, 4, now);
    expect(() => advanceLedgerCursor(db, 'episodes', scopeKey, 0, 1, now)).toThrow(/changed/);
    expect(readLedgerCursor(db, 'episodes')).toBe(10);
    expect(readLedgerCursor(db, 'episodes', scopeKey)).toBe(4);
    expect(readLedgerCursor(db, 'reconciliation', scopeKey)).toBe(0);
    expect(changeMaintenancePause(db, true, now)).toBe(true);
    expect(changeMaintenancePause(db, true, now)).toBe(false);
    expect(maintenancePaused(db)).toBe(true);
    const block = { ...room, key: 'custom', label: '测试', content: '留存版本' };
    expect(cognitive.coreBlocks.upsert(block).revision).toBe(1);
    expect(cognitive.coreBlocks.remove(scopeKey, block.key)).toBe(true);
    expect(retiredRevision(db, scopeKey, block.key)).toBe(1);
    expect(retiredRevision(db, scopeKey, block.key, 'other')).toBe(0);
    expect(cognitive.coreBlocks.upsert(block).revision).toBe(2);
    expect(meta()).toEqual(before);
  });

  it('keeps restricted originals session-only, blocks direct claim and supersede calls, and still permits forgetting', async () => {
    const { db, cognitive, restrict, say, fact } = setup();
    const prior = fact('喜欢原来的公司', 'work');
    const secret = say('我以前在星桥公司工作。');
    const withdrawn = say('换过一辆绿色单车。');
    db.transaction(() => hidePersonalSources(db, scopeKey, [withdrawn.id], now)).immediate();
    restrict();
    const hidden = say('下周到新单位上班。');
    expect(hidden.meta.sessionOnly).toBe(true);
    expect(ftsContentOf(db, hidden.seq)).toBeUndefined();
    expect(() => fact('最近喜欢蓝色', 'job')).toThrow(/限制/);
    expect(() => fact('普通信息', 'missing', [secret.id])).toThrow(/来源/);
    expect(() => fact('普通信息', 'missing', [withdrawn.id])).toThrow(/来源/);
    expect(() => cognitive.supersede({ ...room, subjectKey: 'work', content: '新公司', targetAtomId: prior.id })).toThrow(/限制/);
    expect(cognitive.forgetClaim({ scopeKey, atomId: prior.id }).claim.meta.forgotten).toBe(true);
    const llm = createFakeLlm({ reply: '{}' });
    const worker = createDistiller({ db, llm: llm.service, now: () => now });
    expect(worker.pendingPartitions(10)).toEqual([]);
    expect((await worker.distill(scopeKey)).skipped).toBe('empty');
    expect(llm.calls).toHaveLength(0);
    restrict(false);
    await worker.distill(scopeKey);
    expect(llm.calls).toHaveLength(1);
    expect(JSON.stringify(llm.calls)).not.toMatch(/绿色单车|新单位/);
  });

  it('blocks stale approvals, model proposals and direct replacements even with an input tombstone flag', () => {
    const { db, restrict, fact } = setup();
    const original = fact('我在星桥公司工作', 'employer');
    const draft = { ...room, subjectKey: 'employer', content: '我在绿山公司工作', targetAtomId: original.id, createdAt: now };
    const outcome = writeUntrustedClaim(db, draft, 'supersede');
    if (!outcome || !('reviewId' in outcome)) throw new Error('Expected a review');
    restrict();
    expect(writeUntrustedClaim(db, draft, 'supersede')).toBeUndefined();
    expect(() => applySupersede(db, { ...draft, meta: { sourceTrust: 'admin_explicit', tombstone: true } })).toThrow(/限制/);
    expect(resolveMemoryReview(db, { id: outcome.reviewId, caller: { scopeKey, network: 'qq', chatType: 'private' },
      action: 'approve', personaId: null, now })).toBe('stale');
    expect(db.prepare('SELECT id,is_active FROM atoms').all()).toEqual([{ id: original.id, is_active: 1 }]);
  });

  it('vetoes restricted output and excludes prohibited evidence from distilled facts, profiles and episodes', async () => {
    const { db, cognitive, restrict, say, fact } = setup();
    const hidden = say('我的新公司在星桥。');
    fact('我在星桥工作', 'job', [hidden.id]);
    cognitive.coreBlocks.upsert({ ...room, key: 'profile:summary', label: '摘要', content: '星桥公司' });
    restrict();
    const winners = Array.from({ length: 5 }, (_, i) => fact(`我喜欢电影第${i}部`, `film-${i}`));
    const sources = Array.from({ length: 4 }, (_, i) => say(`今天看电影第${i}部`));
    const chat = vi.fn(async (req: ChatRequest): Promise<ChatResult> => {
      if (req.sessionId.startsWith('episode:')) return { text: '看了四部电影。' };
      if (req.sessionId.startsWith('distill:')) return { text: JSON.stringify({ claims: [{ ref: 'new:1', subjectKey: 'x', content: '星桥公司',
        category: 'identity', confidence: 1, sourceSeqs: [sources[0]!.seq] }] }) };
      return { text: JSON.stringify({ 'profile:summary': { content: '星桥公司', claimIds: [winners[0]!.id] } }) };
    });
    const options = { db, now: () => now, llm: { ...createFakeLlm().service, chat } };
    const worker = createDistiller(options);
    expect(await worker.distill(scopeKey)).toMatchObject({ claims: 0, processed: 4 });
    expect(await worker.pruneWithEpisodes()).toBe(4);
    const synthesize = createProfileSynthesizer({ ...options, budget: worker.budget, recordUsage: worker.recordUsage });
    expect(await synthesize()).toBe(0);
    expect(chat).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(chat.mock.calls)).not.toContain('星桥');
    expect(cognitive.getAtom(hidden.id)?.isActive).toBe(true);
  });

  it.each(['distill', 'episode', 'reconciliation', 'profile-synthesis'])('drops %s output if consent changed and was restored in flight', async stage => {
    const { db, restrict, say, fact } = setup();
    const sources = Array.from({ length: 4 }, (_, i) => say(`我喜欢的电影第${i}部`));
    const claims = Array.from({ length: 5 }, (_, i) => fact(i < 2 ? '电影很有趣' : `偏好第${i}部电影`, i < 2 ? 'film' : `film-${i}`, [sources[i % 4]!.id]));
    const chat = vi.fn(async (req: ChatRequest): Promise<ChatResult> => {
      restrict(); restrict(false);
      expect(req.sessionId.startsWith(`${stage}:`)).toBe(true);
      if (stage === 'episode') return { text: '喜欢电影' };
      if (stage === 'reconciliation') return { text: JSON.stringify({ decision: 'duplicate', winnerId: claims[1]!.id,
        sourceIds: [sources[0]!.id, sources[1]!.id], reason: '重复' }) };
      if (stage === 'profile-synthesis') return { text: JSON.stringify({ 'profile:summary': { content: '爱看电影', claimIds: [claims[0]!.id] } }) };
      return { text: JSON.stringify({ claims: [{ ref: 'new:1', subjectKey: 'hobby', content: '电影爱好者', category: 'preference', confidence: 1,
        sourceSeqs: [sources[0]!.seq] }] }) };
    });
    const options = { db, now: () => now, llm: { ...createFakeLlm().service, chat } };
    const worker = createDistiller(options);
    if (stage === 'episode') {
      db.prepare('INSERT INTO distill_cursor(scope_key,last_seq,updated_at) VALUES (?,?,?)').run(scopeKey, sources.at(-1)!.seq, now);
      expect(await worker.pruneWithEpisodes()).toBe(0);
    } else if (stage === 'distill') {
      expect(await worker.distill(scopeKey)).toMatchObject({ ok: false, claims: 0 });
    } else if (stage === 'profile-synthesis') {
      expect(await createProfileSynthesizer({ ...options, budget: worker.budget, recordUsage: worker.recordUsage })()).toBe(0);
    } else expect(await createReconciliation({ ...options, budget: worker.budget })()).toBe(0);
    expect(chat).toHaveBeenCalledOnce();
    expect(db.prepare('SELECT COUNT(*) FROM atoms').pluck().get()).toBe(9);
    expect(db.prepare('SELECT COUNT(*) FROM memory_review_queue').pluck().get()).toBe(0);
    expect(db.prepare('SELECT COUNT(*) FROM atoms WHERE is_active=0').pluck().get()).toBe(0);
  });
});
