import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { ChatRequest, ScopeKey } from '../../src/contracts.ts';
import { createDistiller } from '../../src/ledger/distiller.ts';
import { openLoopExpiry } from '../../src/ledger/open-loops.ts';
import { createProfileSynthesizer } from '../../src/ledger/profile-synthesizer.ts';
import { readPortraitJournal } from '../../src/ledger/portrait-journal.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import { resolveMemoryReview } from '../../src/ledger/review-resolution.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { createFakeLlm } from '../engine/live-harness.ts';
import { openLedgerDb } from './ledger-test-utils.ts';

const scopeKey = 'qq:private:u1';
const visibility = 'private';
const start = Date.UTC(2026, 11, 1, 1);
const day = 86_400_000;
const viewer = { scopeKey, network: 'qq', chatType: 'private', uid: 'u1' } as const;

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function setup() {
  const db = openLedgerDb();
  cleanups.push(() => db.close());
  return { db, cognitive: createCognitiveLedger(db) };
}

describe('P3 durable memory', () => {
  it('isolates bad journals and malformed review batches without changing their cursors or metadata', async () => {
    const { db, cognitive } = setup();
    const issue = vi.fn();
    const add = (target: ScopeKey) => Array.from({ length: 5 }, (_, i) => cognitive.appendClaim({
      scopeKey: target, visibility, content: `已确认偏好 ${i}`, subjectKey: `trusted-${i}`,
      meta: { sourceTrust: 'admin_explicit', confidence: 1 },
    }).id);
    const claimIds = add(scopeKey);
    const llm = createFakeLlm({ reply: JSON.stringify({ 'profile:summary': { content: '有效偏好', claimIds } }) });
    const run = createProfileSynthesizer({ db, llm: llm.service, now: () => start, progress: issue,
      budget: () => ({ day: 'test', limit: 1, spent: 0, remaining: 1 }), recordUsage: () => 0 });
    const insert = db.prepare(`INSERT INTO portrait_review_batches(scope_key, review_id, through_seq, review_count, updated_at)
      VALUES (?,?,?,?,?)`);
    const badJournal = 'qq:private:damaged-journal';
    add(badJournal);
    db.prepare(`INSERT INTO portrait_policies(scope_key,uid,revision,suggestions_enabled,protected_json,dismissed_json)
      VALUES (?,'',1,1,?,'[]')`).run(badJournal,'["bad"]');
    const damaged = ['qq:private:damaged-1', 'qq:private:damaged-2', 'qq:private:damaged-3', 'qq:private:damaged-4'] as const;
    for (const [index, target] of damaged.entries()) {
      add(target);
      if (index) db.prepare(`INSERT INTO maintenance_cursors(stage,scope_key,last_seq,updated_at) VALUES('profiles',?,0,?)`).run(target, start - day);
      insert.run(target, `30000000-0000-4000-b000-00000000000${index}`, 7, index === 1 ? 2 : 1, index === 2 ? start : start - day);
    }
    const rows = () => db.prepare("SELECT * FROM portrait_review_batches WHERE scope_key<>? ORDER BY scope_key").all(scopeKey);
    const unchanged = rows();
    expect(await run()).toBe(1);
    expect(issue.mock.calls.filter(([field]) => field === 'errors')).toHaveLength(damaged.length + 1);
    expect(llm.calls.map(row => row.sessionId)).toEqual([`profile-synthesis:${JSON.stringify([scopeKey, null])}`]);
    expect(rows()).toEqual(unchanged);
    expect(db.prepare('SELECT protected_json FROM portrait_policies WHERE scope_key=?').pluck().get(badJournal)).toBe('["bad"]');
    expect(db.prepare("SELECT scope_key FROM maintenance_cursors WHERE stage='profiles' AND updated_at=?").pluck().all(start)).toEqual([scopeKey]);
  });

  it('refuses a batch pointing beyond its actual last input and retains the settled position', async () => {
    const { db, cognitive } = setup();
    const claimIds = Array.from({ length: 5 }, (_, i) => cognitive.appendClaim({ scopeKey, visibility, subjectKey: `s${i}`,
      content: `偏好 ${i}`, meta: { sourceTrust: 'admin_explicit', confidence: 1 } }).id);
    let now = start;
    const llm = createFakeLlm({ reply: JSON.stringify({ 'profile:summary': { content: '稳定偏好', claimIds } }) });
    const run = createProfileSynthesizer({ db, llm: llm.service, now: () => now,
      budget: () => ({ day: 'test', limit: 1, spent: 0, remaining: 1 }), recordUsage: () => 0 });
    expect(await run()).toBe(1);
    const read = () => db.prepare<[string], { review_id: string; through_seq: number }>(
      'SELECT review_id, through_seq FROM portrait_review_batches WHERE scope_key=?').get(scopeKey)!;
    const batch = read();
    expect(resolveMemoryReview(db, { id: batch.review_id, caller: viewer, personaId: null, action: 'reject', now })).toBe('rejected');
    db.prepare('UPDATE portrait_review_batches SET through_seq=through_seq+1 WHERE review_id=?').run(batch.review_id);
    now += day;
    expect(await run()).toBe(0);
    expect(read()).toEqual({ ...batch, through_seq: batch.through_seq + 1 });
    expect(db.prepare("SELECT last_seq FROM maintenance_cursors WHERE stage='profiles'").pluck().get()).toBe(0);
    expect(llm.calls).toHaveLength(1);
  });

  it('checks UTF-16 limits in both generation and approval and journals the exact boundary value', async () => {
    const { db, cognitive } = setup();
    const claimIds = Array.from({ length: 5 }, (_, i) => cognitive.appendClaim({ scopeKey, visibility, subjectKey: `s${i}`,
      content: `偏好 ${i}`, meta: { sourceTrust: 'admin_explicit', confidence: 1 } }).id);
    const key = 'profile:summary';
    const exact = '🍀'.repeat(200);
    const over = exact + '甲';
    const llm = createFakeLlm({ reply: JSON.stringify({ [key]: { content: over, claimIds } }) });
    let now = start;
    const run = createProfileSynthesizer({ db, llm: llm.service, now: () => now,
      budget: () => ({ day: 'test', limit: 1, spent: 0, remaining: 1 }), recordUsage: () => 0 });
    expect(await run()).toBe(0);
    expect(db.prepare('SELECT id FROM memory_review_queue').get()).toBeUndefined();
    const forged = enqueueMemoryReview(db, { kind: 'core_block_proposal', scopeKey, visibility, dedupeKey: key,
      expectedRevision: 0, payload: { key, content: over, claimIds, inputClaimIds: claimIds } }, now);
    expect(resolveMemoryReview(db, { id: forged.id, caller: viewer, personaId: null, action: 'approve', now })).toBe('stale');
    expect(cognitive.coreBlocks.get(scopeKey, key)).toBeUndefined();
    expect(readPortraitJournal(db, scopeKey).history).toEqual([]);
    now += day;
    llm.controller.reply = JSON.stringify({ [key]: { content: exact, claimIds } });
    expect(await run()).toBe(1);
    const id = db.prepare<[], string>("SELECT id FROM memory_review_queue WHERE status='pending'").pluck().get()!;
    expect(resolveMemoryReview(db, { id, caller: viewer, personaId: null, action: 'approve', now })).toBe('approved');
    expect(cognitive.coreBlocks.get(scopeKey, key)?.content).toBe(exact);
    expect(readPortraitJournal(db, scopeKey).history[0]?.after).toBe(exact);
  });

  it('uses scoped nonempty profile evidence and retains inactive historical originals', async () => {
    const { db, cognitive } = setup();
    const original = (content: string) => cognitive.appendUtterance({ scopeKey, visibility, content, authorId: 'u1' });
    const empty = original(' ');
    const readable = original('我明确同意这项交互规则');
    db.prepare('UPDATE atoms SET is_active = 0 WHERE id = ?').run(readable.id);
    const addClaim = (key: string, sourceAtomIds: string[]) => cognitive.appendClaim({
      scopeKey, visibility, subjectKey: key, content: key, sourceAtomIds,
      meta: { sourceTrust: 'inbound_private', confidence: 1 },
    }).id;
    addClaim('orphan', []);
    addClaim('image-only', [empty.id]);
    const valid = Array.from({ length: 5 }, (_, i) => addClaim(`supported-${i}`, [empty.id, readable.id]));
    const key = 'procedural:rules';
    const llm = createFakeLlm({ reply: JSON.stringify({ [key]: { content: '同意的规则', claimIds: valid } }) });
    const synthesize = createProfileSynthesizer({ db, llm: llm.service, now: () => start,
      budget: () => ({ day: 'test', limit: 1, spent: 0, remaining: 1 }), recordUsage: () => 0 });
    expect(await synthesize()).toBe(1);
    const modelInput = JSON.parse(String(llm.calls[0]?.messages.at(-1)?.content)) as { claims: Array<{ id: string }> };
    expect(modelInput.claims.map(({ id }) => id)).toEqual(valid);
    const review = db.prepare<[], { id: string; evidence_json: string }>('SELECT id, evidence_json FROM memory_review_queue').get()!;
    expect(JSON.parse(review.evidence_json)).toEqual([readable.id]);
    expect(resolveMemoryReview(db, { id: review.id, caller: viewer, personaId: null, action: 'approve', now: start })).toBe('approved');
  });

  it('continues to a second profile partition after a provider rejection', async () => {
    const { db, cognitive } = setup();
    const addClaims = (target: ScopeKey) => Array.from({ length: 5 }, (_, i) => cognitive.appendClaim({
      scopeKey: target, visibility, content: `确认偏好 ${i}`, subjectKey: `trusted-${i}`,
      meta: { sourceTrust: 'admin_explicit', confidence: 1 },
    }));
    const goodScope = 'qq:private:u2';
    const supported = addClaims(goodScope);
    addClaims(scopeKey);
    const chat = vi.fn(async (request: ChatRequest) => {
      if (request.sessionId.includes(scopeKey)) throw new Error('provider temporarily unavailable');
      return { text: JSON.stringify({ 'profile:summary': { content: '有效核心块', claimIds: supported.map(({ id }) => id) } }) };
    });
    const warn = vi.fn();
    const synthesize = createProfileSynthesizer({ db, llm: { ...createFakeLlm().service, chat }, now: () => start,
      budget: () => ({ day: 'test', limit: 1, spent: 0, remaining: 1 }), recordUsage: () => 0, log: { warn } });
    expect(await synthesize()).toBe(1);
    expect(chat).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(db.prepare('SELECT scope_key FROM memory_review_queue').pluck().all()).toEqual([goodScope]);
    expect(db.prepare("SELECT last_seq FROM maintenance_cursors WHERE stage='profiles' AND scope_key=? AND persona_id=''").pluck().get(scopeKey)).toBe(0);
  });
  it.each(['approve', 'reject'] as const)('keeps newer facts queued while a multi-block draft awaits %s', async (action) => {
    const { db, cognitive } = setup();
    const llm = createFakeLlm();
    let now = start;
    let remaining = 0;
    let usageCalls = 0;
    const synthesize = createProfileSynthesizer({ db, llm: llm.service, now: () => now,
      budget: () => ({ day: 'test', limit: 1, spent: 1 - remaining, remaining }),
      recordUsage: () => { usageCalls += 1; return 1; } });
    const addClaims = (offset: number, count: number) => Array.from({ length: count }, (_, index) => {
      const i = offset + index;
      return cognitive.appendClaim({ scopeKey, visibility, subjectKey: `profile:fact-${i}`, content: `确认偏好 ${i}`,
        createdAt: now, meta: { sourceTrust: 'admin_explicit', confidence: 1 } });
    });
    const cursor = () => db.prepare("SELECT last_seq, updated_at FROM maintenance_cursors WHERE stage='profiles' AND scope_key=? AND persona_id=''")
      .get(scopeKey);
    const pending = () => db.prepare<[], { id: string; dedupe_key: string; payload_json: string; expected_revision: number }>(
      "SELECT id, dedupe_key, payload_json, expected_revision FROM memory_review_queue WHERE status = 'pending' ORDER BY dedupe_key",
    ).all();
    const key = 'procedural:rules';
    const initial = addClaims(0, 5);
    llm.controller.reply = JSON.stringify({
      [key]: { content: '规则甲', claimIds: initial.map(({ id }) => id) },
      'profile:boundaries': { content: '边界甲', claimIds: [initial[0]!.id] },
    });
    expect(await synthesize()).toBe(0);
    expect(cursor()).toBeUndefined();
    remaining = 1;
    expect(await synthesize()).toBe(2);
    const initialCursor = { last_seq: 0, updated_at: now };
    const firstReviews = pending();
    expect(cursor()).toEqual(initialCursor);
    const later = addClaims(5, 36);
    const revised = { content: '规则乙', claimIds: later.slice(0, 5).map(({ id }) => id) };
    llm.controller.reply = JSON.stringify({ [key]: revised });
    now += day;
    expect(await synthesize()).toBe(0);
    expect(usageCalls).toBe(1);
    expect(cursor()).toEqual(initialCursor);
    expect(pending()).toEqual(firstReviews);

    const terminal = action === 'approve' ? 'approved' : 'rejected';
    expect(resolveMemoryReview(db, { id: firstReviews[0]!.id, caller: viewer, personaId: null, action, now })).toBe(terminal);
    expect(await synthesize()).toBe(0);
    expect(usageCalls).toBe(1);
    expect(pending()).toEqual(firstReviews.slice(1));
    expect(resolveMemoryReview(db, { id: firstReviews[1]!.id, caller: viewer, personaId: null, action, now })).toBe(terminal);

    expect(await synthesize()).toBe(1);
    expect(usageCalls).toBe(2);
    expect(pending()[0]).toMatchObject({ expected_revision: action === 'approve' ? 1 : 0 });
    expect(JSON.parse(pending()[0]!.payload_json)).toEqual({ key, ...revised, inputClaimIds: later.slice(0, 31).map(({ id }) => id) });
    expect(cursor()).toEqual({ last_seq: initial.at(-1)!.seq, updated_at: now });
    expect(await synthesize()).toBe(0);
    expect(llm.calls).toHaveLength(2);
  });

  it('throttles an unusable synthesis response without consuming facts', async () => {
    const { db, cognitive } = setup();
    const llm = createFakeLlm({ reply: '{"profile:summary":{"content":"引用不存在的事实","claimIds":["missing"]}}' });
    let now = start;
    const synthesize = createProfileSynthesizer({ db, llm: llm.service, now: () => now,
      budget: () => ({ day: 'test', limit: 1, spent: 0, remaining: 1 }), recordUsage: () => 0 });
    const claims = Array.from({ length: 5 }, (_, i) => cognitive.appendClaim({ scopeKey, visibility,
      subjectKey: `profile:fact-${i}`, content: `确认偏好 ${i}`, meta: { sourceTrust: 'admin_explicit', confidence: 1 } }).id);
    expect(await synthesize()).toBe(0);
    expect(db.prepare("SELECT last_seq FROM maintenance_cursors WHERE stage='profiles'").pluck().get()).toBe(0);
    llm.controller.reply = JSON.stringify({ 'profile:summary': { content: '总结新偏好', claimIds: claims } });
    now += day - 1;
    expect(await synthesize()).toBe(0);
    expect(llm.calls).toHaveLength(1);
    now += 1;
    expect(await synthesize()).toBe(1);
    expect(llm.calls).toHaveLength(2);
  });

  it.each([false, true])('retries a stale batch but never rewinds a settled cursor after restart (preexisting cursor: %s)', async (preexisting) => {
    const initialDb = openLedgerDb();
    cleanups.push(() => initialDb.close());
    const cognitive = createCognitiveLedger(initialDb);
    const key = 'profile:summary';
    const blocked = cognitive.personas.create({ id: 'other-profile', name: 'Other profile', body: 'Other profile' });
    const add = (index: number, personaId?: string) => cognitive.appendClaim({ scopeKey, visibility, personaId,
      subjectKey: `profile-${index}`, content: `确认偏好 ${index}`, createdAt: start,
      meta: { sourceTrust: 'admin_explicit', confidence: 1 } });
    const initial = Array.from({ length: 5 }, (_, index) => add(index));
    const llm = createFakeLlm();
    let now = start;
    const make = (db: typeof initialDb) => createProfileSynthesizer({ db, llm: llm.service, now: () => now,
      budget: () => ({ day: 'test', limit: 1, spent: 0, remaining: 1 }), recordUsage: () => 0 });
    const ids = initial.map(({ id }) => id);
    const getReview = (db: typeof initialDb) => db.prepare<[], string>(`SELECT id FROM memory_review_queue
      WHERE kind = 'core_block_proposal' AND status = 'pending' AND persona_id IS NULL`).pluck().get()!;
    if (preexisting) {
      initialDb.prepare("INSERT INTO maintenance_cursors (stage, scope_key, last_seq, updated_at) VALUES ('profiles', ?, ?, ?)")
        .run(scopeKey, initial.at(-1)!.seq, now);
      enqueueMemoryReview(initialDb, { kind: 'core_block_proposal', scopeKey, visibility, dedupeKey: key, expectedRevision: 0,
        payload: { key, content: '先前草稿', claimIds: ids, inputClaimIds: ids } }, now);
    } else {
      llm.controller.reply = JSON.stringify({ [key]: { content: '先前草稿', claimIds: ids } });
      expect(await make(initialDb)()).toBe(1);
    }
    const pending = getReview(initialDb);
    initialDb.prepare('UPDATE atoms SET is_active = 0 WHERE id = ?').run(ids[0]);
    const extra = add(5);
    add(6, blocked.id);
    const reopened = new Database(initialDb.serialize());
    cleanups.push(() => reopened.close());
    expect(resolveMemoryReview(reopened, { id: pending, caller: viewer, personaId: null, action: 'approve', now })).toBe('stale');
    now += day;
    const expected = [...ids.slice(1), extra.id];
    llm.controller.reply = JSON.stringify({ [key]: { content: '有效草稿', claimIds: expected } });
    const run = make(reopened);
    if (preexisting) {
      expect(await run()).toBe(0);
      expect(llm.calls).toHaveLength(0);
      expect(reopened.prepare("SELECT last_seq FROM maintenance_cursors WHERE stage='profiles'").pluck().get()).toBe(initial.at(-1)!.seq);
      expect(reopened.prepare("SELECT 1 FROM portrait_review_batches").get()).toBeUndefined();
      return;
    }
    expect(await run()).toBe(1);
    const prompt = JSON.parse(String(llm.calls.at(-1)?.messages.at(-1)?.content)) as { claims: { id: string }[] };
    expect(prompt.claims.map(({ id }) => id)).toEqual(expected);
    expect(resolveMemoryReview(reopened, { id: getReview(reopened), caller: viewer, personaId: null, action: 'approve', now })).toBe('approved');
    now += day;
    expect(await make(reopened)()).toBe(0);
  });

  it('does not re-enqueue an explicitly rejected proposal while retrying a stale sibling', async () => {
    const { db, cognitive } = setup();
    const ids = Array.from({ length: 5 }, (_, index) => cognitive.appendClaim({ scopeKey, visibility,
      subjectKey: `profile-${index}`, content: `确认偏好 ${index}`, createdAt: start,
      meta: { sourceTrust: 'admin_explicit', confidence: 1 } }).id);
    const key = 'profile:summary';
    const sibling = 'profile:boundaries';
    const output = { [key]: { content: '摘要 A', claimIds: ids }, [sibling]: { content: '边界 B', claimIds: ids } };
    let now = start;
    const llm = createFakeLlm({ reply: JSON.stringify(output) });
    const run = createProfileSynthesizer({ db, llm: llm.service, now: () => now,
      budget: () => ({ day: 'test', limit: 1, spent: 0, remaining: 1 }), recordUsage: () => 0 });
    expect(await run()).toBe(2);
    const getId = db.prepare<[string], string>(`SELECT id FROM memory_review_queue WHERE dedupe_key = ? AND status = 'pending'`).pluck();
    expect(resolveMemoryReview(db, { id: getId.get(key)!, caller: viewer, personaId: null, action: 'reject', now })).toBe('rejected');
    cognitive.coreBlocks.upsert({ scopeKey, visibility, key: sibling, label: '边界', content: '手工修改' });
    expect(resolveMemoryReview(db, { id: getId.get(sibling)!, caller: viewer, personaId: null, action: 'approve', now })).toBe('stale');
    now += day;
    llm.controller.reply = JSON.stringify({ ...output, [key]: { content: '摘要  Ａ', claimIds: [...ids].reverse() } });
    expect(await run()).toBe(1);
    expect(getId.get(key)).toBeUndefined();
    expect(getId.get(sibling)).toBeDefined();
  });

  it.each([33, 37])('advances past valid abstention and retains a qualifying tail from %s facts', async (count) => {
    const { db, cognitive } = setup();
    const llm = createFakeLlm({ reply: '{}' });
    let now = start;
    const synthesize = createProfileSynthesizer({ db, llm: llm.service, now: () => now,
      budget: () => ({ day: 'test', limit: 1, spent: 0, remaining: 1 }), recordUsage: () => 0 });
    const claims = Array.from({ length: count }, (_, i) => cognitive.appendClaim({ scopeKey, visibility,
      subjectKey: `profile:fact-${i}`, content: `确认偏好 ${i}`, meta: { sourceTrust: 'admin_explicit', confidence: 1 } }));
    const tail = claims.slice(-5).map(({ id }) => id);
    const callClaims = () => {
      const request = llm.calls.at(-1)!;
      const payload = JSON.parse(String(request.messages.at(-1)?.content)) as { claims: Array<{ id: string }> };
      return payload.claims.map(({ id }) => id);
    };
    expect(await synthesize()).toBe(0);
    expect(callClaims()).toEqual(claims.slice(0, -5).map(({ id }) => id));
    expect(db.prepare("SELECT last_seq FROM maintenance_cursors WHERE stage='profiles'").pluck().get()).toBe(claims.at(-6)!.seq);
    llm.controller.reply = JSON.stringify({ 'profile:summary': { content: '摘要包含尾部事实', claimIds: tail } });
    now += day;
    expect(await synthesize()).toBe(1);
    expect(callClaims()).toEqual(tail);
    expect(db.prepare("SELECT last_seq FROM maintenance_cursors WHERE stage='profiles'").pluck().get()).toBe(claims.at(-6)!.seq);
  });

  it('spends the remaining model budget on eligible partitions even when a newer partition is blocked', async () => {
    const { db, cognitive } = setup();
    const llm = createFakeLlm();
    const eligibleScope = 'qq:private:u2';
    let remaining = 1;
    const synthesize = createProfileSynthesizer({ db, llm: llm.service, now: () => start,
      budget: () => ({ day: 'test', limit: 1, spent: 1 - remaining, remaining }),
      recordUsage: () => { remaining = 0; return 1; } });
    const claimIds = (partition: typeof scopeKey | typeof eligibleScope) => Array.from({ length: 5 }, (_, i) => cognitive.appendClaim({
      scopeKey: partition, visibility, subjectKey: `profile:fact-${i}`, content: `确认偏好 ${i}`,
      meta: { sourceTrust: 'admin_explicit', confidence: 1 },
    }).id);
    const eligible = claimIds(eligibleScope);
    const blocked = claimIds(scopeKey);
    const key = 'profile:summary';
    enqueueMemoryReview(db, { kind: 'core_block_proposal', scopeKey, visibility, dedupeKey: key,
      expectedRevision: 0, payload: { key, content: '等待审核的摘要', claimIds: blocked, inputClaimIds: blocked } }, start);
    llm.controller.reply = JSON.stringify({ [key]: { content: '另一个会话摘要', claimIds: eligible } });
    expect(await synthesize()).toBe(1);
    expect(llm.calls.map(({ sessionId }) => sessionId)).toEqual([`profile-synthesis:${JSON.stringify([eligibleScope, null])}`]);
    expect(remaining).toBe(0);
    expect(db.prepare("SELECT scope_key FROM maintenance_cursors WHERE stage='profiles'").pluck().all())
      .toEqual([eligibleScope]);
  });

  it('preserves a pending review inserted while the model is generating a draft', async () => {
    const { db, cognitive } = setup();
    const key = 'profile:summary';
    const claimIds = Array.from({ length: 5 }, (_, i) => cognitive.appendClaim({ scopeKey, visibility,
      subjectKey: `profile:fact-${i}`, content: `确认偏好 ${i}`, meta: { sourceTrust: 'admin_explicit', confidence: 1 } }).id);
    const llm = createFakeLlm({ reply: JSON.stringify({ [key]: { content: '生成中的摘要', claimIds } }) });
    const synthesize = createProfileSynthesizer({ db, now: () => start,
      budget: () => ({ day: 'test', limit: 1, spent: 0, remaining: 1 }), recordUsage: () => 0,
      llm: { ...llm.service, async chat(request) {
        enqueueMemoryReview(db, { kind: 'core_block_proposal', scopeKey, visibility, dedupeKey: key, expectedRevision: 0,
          payload: { key, content: '先入队的摘要', claimIds, inputClaimIds: claimIds } }, start);
        return llm.service.chat(request);
      } },
    });
    expect(await synthesize()).toBe(0);
    expect(db.prepare("SELECT last_seq FROM maintenance_cursors WHERE stage='profiles'").pluck().get()).toBe(0);
    expect(db.prepare("SELECT json_extract(payload_json, '$.content') FROM memory_review_queue").pluck().all()).toEqual(['先入队的摘要']);
  });

  it('retains profile inputs when a core block is edited during the model call', async () => {
    const { db, cognitive } = setup();
    const key = 'profile:summary';
    const ids = Array.from({ length: 5 }, (_, index) => cognitive.appendClaim({ scopeKey, visibility,
      subjectKey: `profile-${index}`, content: `确认偏好 ${index}`, createdAt: start,
      meta: { sourceTrust: 'admin_explicit', confidence: 1 } }).id);
    const llm = createFakeLlm({ reply: JSON.stringify({ [key]: { content: '新摘要', claimIds: ids } }) });
    let now = start;
    const run = createProfileSynthesizer({ db, now: () => now,
      budget: () => ({ day: 'test', limit: 1, spent: 0, remaining: 1 }), recordUsage: () => 0,
      llm: { ...llm.service, async chat(request) {
        if (now === start) cognitive.coreBlocks.upsert({ scopeKey, visibility, key, label: '摘要', content: '手工修改' });
        return llm.service.chat(request);
      } },
    });
    expect(await run()).toBe(0);
    expect(db.prepare("SELECT last_seq FROM maintenance_cursors WHERE stage='profiles'").pluck().get()).toBe(0);
    expect(db.prepare('SELECT id FROM memory_review_queue').pluck().all()).toEqual([]);
    now += day;
    expect(await run()).toBe(1);
    expect(db.prepare('SELECT expected_revision FROM memory_review_queue').pluck().get()).toBe(1);
  });

  it.each(['before synthesis', 'during synthesis', 'after synthesis', 'after manual draft'] as const)(
    'excludes an episode with a source quarantined %s', async (when) => {
      const { db, cognitive } = setup();
      const key = 'profile:summary';
      const originals = Array.from({ length: 4 }, (_, i) => cognitive.appendUtterance({ scopeKey, visibility, authorId: 'u1',
        content: `既有事件记录 ${i}`, meta: { origin: 'inbound' }, createdAt: start }).id);
      const episode = cognitive.appendClaim({ scopeKey, visibility, subjectKey: 'episode:2026-12-01', content: '既有情景记录',
        sourceAtomIds: originals, meta: { sourceTrust: 'inbound_private', confidence: 0.85 } });
      const clean = Array.from({ length: 4 }, (_, i) => cognitive.appendClaim({ scopeKey, visibility,
        subjectKey: `profile:fact-${i}`, content: `确认偏好 ${i}`, meta: { sourceTrust: 'admin_explicit', confidence: 1 } }).id);
      const quarantine = () => enqueueMemoryReview(db, { kind: 'trust_conflict', scopeKey, visibility, dedupeKey: 'source-conflict',
        payload: { proposedSourceIds: [originals[0]!] } }, start);
      const llm = createFakeLlm({ reply: JSON.stringify({ [key]: { content: '新核心块', claimIds: clean } }) });
      const synthesize = createProfileSynthesizer({ db, now: () => start,
        budget: () => ({ day: 'test', limit: 1, spent: 0, remaining: 1 }), recordUsage: () => 0,
        llm: { ...llm.service, async chat(request) {
          if (when === 'during synthesis') quarantine();
          return llm.service.chat(request);
        } },
      });
      if (when === 'before synthesis') quarantine();
      if (when === 'after manual draft') {
        enqueueMemoryReview(db, { kind: 'core_block_proposal', scopeKey, visibility, dedupeKey: key,
          expectedRevision: 0, evidence: originals, payload: { key, content: '引述旧情景', claimIds: [episode.id], inputClaimIds: [episode.id] } }, start);
      } else {
        expect(await synthesize()).toBe(when === 'after synthesis' ? 1 : 0);
      }
      if (when === 'before synthesis' || when === 'during synthesis') {
        expect(llm.calls).toHaveLength(when === 'before synthesis' ? 0 : 1);
        expect(db.prepare("SELECT 1 FROM memory_review_queue WHERE kind = 'core_block_proposal'").get()).toBeUndefined();
        expect(db.prepare("SELECT last_seq FROM maintenance_cursors WHERE stage='profiles'").pluck().get()).toBe(when === 'before synthesis' ? undefined : 0);
        return;
      }
      quarantine();
      const reviewId = db.prepare<[], string>("SELECT id FROM memory_review_queue WHERE kind = 'core_block_proposal'").pluck().get()!;
      expect(resolveMemoryReview(db, { id: reviewId, caller: viewer, personaId: null, action: 'approve', now: start })).toBe('stale');
      expect(cognitive.coreBlocks.get(scopeKey, key)).toBeUndefined();
    });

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
      expectedRevision: 0, payload: { key, content: '提供详细说明', claimIds: [draft.id], inputClaimIds: [draft.id] },
    }, start);
    if (reason === 'revision') cognitive.coreBlocks.upsert({ scopeKey, visibility, key, content: '手工编辑', label: '摘要' });
    expect(resolveMemoryReview(db, { id: review.id, caller: viewer, personaId: reviewPersonaId,
      action: 'approve', now: start + 20 })).toBe('stale');
    expect(cognitive.coreBlocks.get(scopeKey, key, reviewPersonaId ?? undefined)?.content)
      .toBe(reason === 'revision' ? '手工编辑' : undefined);
  });

  it('marks a core proposal without input provenance stale', () => {
    const { db, cognitive } = setup();
    const key = 'profile:summary';
    const claim = cognitive.appendClaim({ scopeKey, visibility, subjectKey: 'profile:fact', content: '可信事实',
      meta: { sourceTrust: 'admin_explicit', confidence: 1 } });
    const review = enqueueMemoryReview(db, { kind: 'core_block_proposal', scopeKey, visibility, dedupeKey: key,
      expectedRevision: 0, payload: { key, content: '摘要', claimIds: [claim.id] } }, start);
    expect(resolveMemoryReview(db, { id: review.id, caller: viewer, personaId: null, action: 'approve', now: start })).toBe('stale');
    expect(cognitive.coreBlocks.get(scopeKey, key)).toBeUndefined();
  });

  it.each(['superseded', 'expired', 'trust changed'] as const)(
    'rejects a synthesized draft when an uncited input is %s', async (reason) => {
      const { db, cognitive } = setup();
      const key = 'profile:summary';
      const claims = Array.from({ length: 5 }, (_, i) => cognitive.appendClaim({ scopeKey, visibility,
        subjectKey: `profile:input-${i}`, content: `可信事实 ${i}`, createdAt: start,
        ...(i === 4 && reason === 'expired' ? { expiresAt: start + 10 } : {}),
        meta: { sourceTrust: 'admin_explicit', confidence: 1 },
      }));
      const uncited = claims[4]!;
      const llm = createFakeLlm({ reply: JSON.stringify({ [key]: { content: '生成的摘要', claimIds: [claims[0]!.id] } }) });
      const synthesize = createProfileSynthesizer({ db, llm: llm.service, now: () => start,
        budget: () => ({ day: 'test', limit: 1, spent: 0, remaining: 1 }), recordUsage: () => 0 });
      expect(await synthesize()).toBe(1);
      if (reason === 'superseded') {
        cognitive.supersede({ scopeKey, visibility, subjectKey: 'profile:input-4', content: '更新的事实',
          targetAtomId: uncited.id, createdAt: start + 1, meta: { sourceTrust: 'admin_explicit', confidence: 1 } });
      } else if (reason === 'trust changed') {
        db.prepare('UPDATE atoms SET meta = ? WHERE id = ?').run(JSON.stringify({ sourceTrust: 'model_or_third_party', confidence: 1 }), uncited.id);
      }
      const reviewId = db.prepare<[], string>("SELECT id FROM memory_review_queue WHERE kind = 'core_block_proposal'").pluck().get()!;
      expect(resolveMemoryReview(db, { id: reviewId, caller: viewer, personaId: null, action: 'approve', now: start + 20 })).toBe('stale');
      expect(cognitive.coreBlocks.get(scopeKey, key)).toBeUndefined();
    },
  );

  it('invalidates a draft and advances the revision when the identical core block is recreated', () => {
    const { db, cognitive } = setup();
    const key = 'profile:summary';
    const block = { scopeKey, key, visibility, label: '摘要', content: '原始摘要' } as const;
    const previous = cognitive.coreBlocks.upsert(block);
    const claim = cognitive.appendClaim({ scopeKey, visibility, subjectKey: 'user:u1:summary', content: '偏好详细说明',
      meta: { sourceTrust: 'admin_explicit', confidence: 1 } });
    const review = enqueueMemoryReview(db, {
      kind: 'core_block_proposal', scopeKey, visibility, dedupeKey: key,
      expectedRevision: previous.revision, payload: { key, content: '提供详细说明', claimIds: [claim.id], inputClaimIds: [claim.id] },
    }, start);
    expect(cognitive.coreBlocks.remove(scopeKey, key)).toBe(true);
    expect(cognitive.coreBlocks.upsert(block).revision).toBe(previous.revision + 1);
    expect(db.prepare('SELECT status FROM memory_review_queue WHERE id = ?').get(review.id)).toEqual({ status: 'stale' });
    expect(resolveMemoryReview(db, { id: review.id, caller: viewer, personaId: null, action: 'approve' })).toBe('resolved');
    expect(cognitive.coreBlocks.get(scopeKey, key)?.content).toBe(block.content);
  });
});
