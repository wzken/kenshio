import { describe, expect, it, onTestFinished } from 'vitest';
import { createDistiller } from '../../src/ledger/distiller.ts';
import { evidencePeriod } from '../../src/ledger/memory-time.ts';
import { readPortraitJournal, updatePortraitPolicy } from '../../src/ledger/portrait-journal.ts';
import { createProfileSynthesizer } from '../../src/ledger/profile-synthesizer.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { createReconciliation } from '../../src/ledger/reconciliation.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import { resolveMemoryReview, writeUntrustedClaim } from '../../src/ledger/review-resolution.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { classifyTemporalClaim, isStableProfileClaim } from '../../src/ledger/temporal-claim.ts';
import { createFakeLlm } from '../engine/live-harness.ts';
import { openLedgerDb } from './ledger-test-utils.ts';

const scopeKey = 'qq:private:lin';
const visibility = 'private';
const partition = { scopeKey, visibility } as const;
const caller = { scopeKey, network: 'qq', chatType: 'private', uid: 'lin' } as const;
const at = Date.parse('2026-12-31T15:00:00Z');
const trust = { sourceTrust: 'inbound_private', confidence: 0.95 };
const admin = { sourceTrust: 'admin_explicit', confidence: 1 };
const budget = () => ({ day: 'test', spent: 0, limit: 10000, remaining: 10000 });

function setup() {
  const db = openLedgerDb();
  onTestFinished(() => { db.close(); });
  const ledger = createCognitiveLedger(db);
  const llm = createFakeLlm();
  const options = { db, llm: llm.service, now: () => at, timezone: 'Asia/Shanghai', budget, recordUsage: () => 0 };
  const say = (content: string) => ledger.appendUtterance({ ...partition, authorId: 'lin', content, createdAt: at, meta: { origin: 'inbound' } });
  return { db, ledger, llm, options, say };
}

describe('Temporal grounding and origin', () => {
  it('distinguishes an unkeyed tool note from the human utterance it describes', () => {
    const { db, ledger } = setup();
    ledger.appendUtterance({ ...partition, content: '蓝鲸七号', authorId: 'lin', createdAt: at,
      meta: { sourceTrust: 'model_or_third_party', origin: 'tool_memory_save' } });
    expect(createRecallService(db).recall({ scopeKey, viewer: caller, text: '蓝鲸七号' }).text).toContain('〔转述或推断〕蓝鲸七号');
  });

  it('keeps time and assertion source independent and never infers certainty without provenance', () => {
    expect(isStableProfileClaim('我今天有点累。', trust)).toBe(false);
    expect(classifyTemporalClaim('下个月准备去上海工作', trust)).toEqual({ temporal: 'plan', basis: 'confirmed' });
    expect(classifyTemporalClaim('听说以前住在广州', trust)).toEqual({ temporal: 'past', basis: 'reported' });
    expect(classifyTemporalClaim('曾在南京工作，现在住在深圳', trust)).toEqual({ temporal: 'current', basis: 'confirmed' });
    expect(classifyTemporalClaim('上周已经完成交接', trust).temporal).toBe('past');
    expect(classifyTemporalClaim('工作地点深圳', {})).toEqual({ temporal: 'current', basis: 'unknown' });
    expect(classifyTemporalClaim('用户计划明年去上海工作', { ...trust, temporal: 'current' }).temporal).toBe('plan');
    expect(isStableProfileClaim('喜欢黑咖啡', trust)).toBe(true);
    for (const meta of [{ category: 'temporary' }, { category: 'episode' }, { openLoop: { status: 'open' } },
      { portrait: true }, { temporal: 'past' }, { temporal: 'invalid' }, { temporal: 'plan' }, { sourceTrust: 'model_or_third_party' }]) {
      expect(isStableProfileClaim('喜欢黑咖啡', { ...trust, ...meta })).toBe(false);
    }
    expect(isStableProfileClaim('听说喜欢黑咖啡', trust)).toBe(false);
    expect(isStableProfileClaim('喜欢黑咖啡', trust, at + 100)).toBe(false);
  });

  it('anchors only an unambiguous period and handles a calendar month across a year boundary', () => {
    expect(evidencePeriod('下个月出差', at, 'Asia/Shanghai')).toEqual({
      validFrom: Date.parse('2026-12-31T16:00:00Z'), validUntil: Date.parse('2027-01-31T15:59:59.999Z'),
    });
    expect(evidencePeriod('计划在3月出差', at, 'Asia/Shanghai')).toBeUndefined();
    expect(evidencePeriod('1月和2月都要出差', at, 'Asia/Shanghai')).toBeUndefined();
    expect(evidencePeriod('无日期的计划', at, 'Asia/Shanghai')).toBeUndefined();
  });

  it('preserves a whole week as one evidence interval while leaving multiple dates ambiguous', async () => {
    const { ledger, say, llm, options } = setup();
    const lines = ['上周在广州参加展会', '下周到苏州参加展会', '3天前在杭州参展，下周去上海'];
    llm.controller.reply = JSON.stringify({ claims: lines.map((content, i) => ({
      ref: `new:${i + 1}`, category: 'project_fact', subjectKey: `trip-${i}`, content,
      sourceSeqs: [say(content).seq], confidence: 1,
    })) });
    expect(await createDistiller(options).distill(scopeKey)).toMatchObject({ ok: true, claims: 3 });
    const claims = ledger.recentAtoms(scopeKey, { kinds: ['claim'] });
    const trip = (i: number) => claims.find(item => item.subjectKey === `trip-${i}`)!;
    expect(trip(0).meta).toMatchObject({ temporal: 'past', validFrom: Date.parse('2026-12-20T16:00:00Z'),
      validUntil: Date.parse('2026-12-27T15:59:59.999Z') });
    expect(trip(1).meta).toMatchObject({ temporal: 'plan', validFrom: Date.parse('2027-01-03T16:00:00Z'),
      validUntil: Date.parse('2027-01-10T15:59:59.999Z') });
    expect(trip(1).content).toContain('2027-01-04至2027-01-10');
    expect(trip(2).meta.validFrom).toBeUndefined();
    expect(trip(2).meta.validUntil).toBeUndefined();
  });

  it('does not turn a current address into a past fact just because the move happened yesterday', async () => {
    const { ledger, say, llm, options, db } = setup();
    const old = ledger.appendClaim({ ...partition, content: '我住在广州', subjectKey: 'home', meta: trust });
    const moved = say('我昨天从广州搬到深圳了，现在住在深圳');
    llm.controller.reply = JSON.stringify({ claims: [{ ref: 'new:1', category: 'identity', subjectKey: 'home',
      content: '我住在深圳', sourceSeqs: [moved.seq], confidence: 1, temporal: 'current' }],
      supersedes: [{ srcRef: 'new:1', targetAtomId: old.id }] });
    expect(await createDistiller(options).distill(scopeKey)).toMatchObject({ ok: true, claims: 1, supersedes: 1 });
    expect(ledger.getAtom(old.id)?.isActive).toBe(false);
    const updated = ledger.recentAtoms(scopeKey, { kinds: ['claim'] })[0]!;
    expect(updated.meta.temporal).toBe('current');
    expect(updated.meta.validUntil).toBeUndefined();
    const answer = createRecallService(db).recall({ scopeKey, viewer: { ...caller, now: at }, text: '我现在住在哪里？',
      automatic: { inboundAtomIds: [moved.id] } });
    expect(answer.hits.map(hit => hit.atomId)).toContain(updated.id);
  });

  it('does not interpret a dated completion as a continuing state even if the model adds a present marker', async () => {
    const { ledger, say, llm, options } = setup();
    const finished = say('我昨天已经完成了项目交接');
    llm.controller.reply = JSON.stringify({ claims: [{ ref: 'new:1', category: 'project_fact', subjectKey: 'handover',
      content: '现在负责项目交接', sourceSeqs: [finished.seq], confidence: 1, temporal: 'current' }] });
    expect(await createDistiller(options).distill(scopeKey)).toMatchObject({ ok: true, claims: 1 });
    expect(ledger.recentAtoms(scopeKey, { kinds: ['claim'] })[0]?.meta).toMatchObject({
      temporal: 'past', validUntil: Date.parse('2026-12-30T15:59:59.999Z'),
    });
  });

  it('does not let a model turn a plan into a current replacement, including after the planned month passes', async () => {
    const { ledger, say, llm, options, db } = setup();
    const old = ledger.appendClaim({ ...partition, content: '工作地点是深圳', subjectKey: 'job', meta: admin });
    const future = say('我的工作地点下个月准备改到上海');
    llm.controller.reply = JSON.stringify({ claims: [{ ref: 'new:1', category: 'identity', subjectKey: 'job',
      content: '工作地点是上海', sourceSeqs: [future.seq], confidence: 1, temporal: 'current' }],
      supersedes: [{ srcRef: 'new:1', targetAtomId: old.id }] });
    const result = await createDistiller(options).distill(scopeKey);
    expect(result).toMatchObject({ ok: true, claims: 1, supersedes: 0 });
    expect(llm.calls[0]?.messages.at(-1)?.content).toContain('2027年1月');
    expect(ledger.getAtom(old.id)?.isActive).toBe(true);
    const saved = ledger.recentAtoms(scopeKey, { kinds: ['claim'] })[0]!;
    expect(saved.meta).toMatchObject({ temporal: 'plan', temporalSourceAt: at, validFrom: Date.parse('2026-12-31T16:00:00Z') });
    const recall = createRecallService(db);
    const ask = (text: string) => recall.recall({ scopeKey, text, viewer: { ...caller, now: Date.parse('2027-03-01T00:00:00Z') }, automatic: { inboundAtomIds: [] } });
    expect(ask('我现在的工作地点在哪里？').text).toContain('深圳');
    expect(ask('我现在的工作地点在哪里？').text).not.toContain('上海');
    expect(ask('2027年1月计划的工作地点').text).toContain('〔计划·未证实完成〕工作地点是上海');
    expect(ask('我已经去上海工作了吗？').hits.map(hit => hit.atomId)).not.toContain(saved.id);
    expect(ledger.getAtom(saved.id)?.content).toBe('工作地点是上海');
  });

  it('keeps a past assertion active without replacing the present and downranks reported inferences', async () => {
    const { ledger, say, llm, options, db } = setup();
    const current = ledger.appendClaim({ ...partition, content: '工作地点是深圳', subjectKey: 'job', meta: admin });
    const old = say('我以前的工作地点是广州');
    const news = say('听说青山喜欢跑步');
    llm.controller.reply = JSON.stringify({ claims: [
      { ref: 'new:1', subjectKey: 'job', content: '工作地点是广州', category: 'identity', confidence: 0.98, sourceSeqs: [old.seq] },
      { ref: 'new:2', subjectKey: 'hobby', content: '青山喜欢跑步', category: 'preference', confidence: 0.98, sourceSeqs: [news.seq] },
    ], supersedes: [{ srcRef: 'new:1', targetAtomId: current.id }] });
    expect(await createDistiller(options).distill(scopeKey)).toMatchObject({ claims: 2, supersedes: 0 });
    const service = createRecallService(db);
    const ask = (text: string) => service.recall({ viewer: caller, scopeKey, text });
    expect(ask('以前工作地点').text).toContain('〔历史·非当前〕工作地点是广州');
    expect(ask('青山跑步').text).toContain('〔转述或推断〕青山喜欢跑步');
    expect(ledger.recentAtoms(scopeKey, { kinds: ['claim'] })[0]?.meta.sourceTrust).toBe('model_or_third_party');
    expect(ledger.getAtom(current.id)?.isActive).toBe(true);
  });

  it('filters marked non-current memories before the automatic candidate cap', () => {
    const { ledger, db } = setup();
    const active = ledger.appendClaim({ ...partition, subjectKey: 'location', content: '工作地点是深圳，早高峰步行上班', meta: trust });
    for (let i = 0; i < 8; i++) {
      ledger.appendClaim({ ...partition, subjectKey: `location-${i}`, content: '工作地点', meta: { ...trust, temporal: i % 2 ? 'plan' : 'past' } });
    }
    const result = createRecallService(db).recall({ scopeKey, viewer: caller, text: '现在工作地点', automatic: { inboundAtomIds: [] }, candidateLimit: 1 });
    expect(result.hits.map(item => item.atomId)).toEqual([active.id]);
  });

  it('selects the newest matching temporal lane and appends if no matching lane exists', () => {
    const { ledger } = setup();
    const base = { ...partition, subjectKey: 'home', anchors: ['住址'] };
    const current = ledger.appendClaim({ ...base, content: '我住在广州' });
    const plan = ledger.supersede({ ...base, content: '下周准备搬去上海' });
    const past = ledger.supersede({ ...base, content: '我住在厦门', meta: { temporal: 'past' } });
    expect(plan.edges).toHaveLength(0);
    expect(past.edges).toHaveLength(0);
    const next = ledger.supersede({ ...base, content: '现在住在深圳' });
    expect(next.superseded.map(row => row.id)).toEqual([current.id]);
    expect(ledger.getAtom(plan.claim.id)?.isActive).toBe(true);
    expect(ledger.getAtom(past.claim.id)?.isActive).toBe(true);
    expect(ledger.rollbackSupersede(next.edges[0]!.seq).restored).toBe(true);
    expect(ledger.getAtom(current.id)?.isActive).toBe(true);
  });

  it('rejects mixed explicit targets atomically, but supports same-lane edits, forgetting and rollback', () => {
    const { ledger } = setup();
    const base = { ...partition, subjectKey: 'trip', meta: admin };
    const plan = ledger.appendClaim({ ...base, content: '下周要去北京' });
    const current = ledger.appendClaim({ ...base, content: '正在深圳' });
    expect(() => ledger.supersede({ ...base, content: '明天去苏州', targetAtomIds: [plan.id, current.id] })).toThrow(/时间性质/);
    expect(() => ledger.supersede({ ...base, content: '明天去上海', targetAtomId: current.id,
      meta: { ...admin, forgotten: true, portrait: true, temporal: 'current' } })).toThrow(/时间性质/);
    expect(ledger.recentAtoms(scopeKey, { kinds: ['claim'] })).toHaveLength(2);
    expect(ledger.getAtom(current.id)?.isActive).toBe(true);
    const replacement = ledger.supersede({ ...base, content: '明天去苏州', targetAtomId: plan.id });
    expect(replacement.superseded[0]?.id).toBe(plan.id);
    for (const claim of [replacement.claim, ledger.appendClaim({ ...base, content: '上周去了厦门' })]) {
      const tombstone = ledger.forgetClaim({ scopeKey, atomId: claim.id });
      expect(tombstone.claim).toMatchObject({ isActive: false, meta: { forgotten: true } });
      expect(ledger.getAtom(claim.id)?.isActive).toBe(false);
      expect(ledger.rollbackSupersede(tombstone.edges[0]!.seq).restored).toBe(true);
      expect(ledger.getAtom(claim.id)?.isActive).toBe(true);
    }
  });

  it('prevents offline adjudication, implicit weak updates and reserved-key writes from mixing temporal lanes', async () => {
    const { db, ledger, say, options, llm } = setup();
    const add = (content: string, temporal: string) => ledger.appendClaim({ ...partition, subjectKey: 'coffee',
      content, anchors: ['拿铁'], sourceAtomIds: [say(content).id], meta: { ...trust, temporal } });
    const confirmed = add('我的拿铁不加糖', 'current');
    add('打算拿铁加糖', 'plan');
    add('以前拿铁加糖', 'past');
    expect(await createReconciliation(options)()).toBe(0);
    expect(llm.calls).toHaveLength(0);
    const weak = { ...partition, subjectKey: 'coffee', content: '打算改喝美式', meta: { sourceTrust: 'model_or_third_party' } };
    expect(writeUntrustedClaim(db, { ...weak, targetAtomId: confirmed.id }, 'supersede')).toBeUndefined();
    expect(writeUntrustedClaim(db, weak, 'append')).toHaveProperty('reviewId');
    const proposal = db.prepare<[], string>('SELECT payload_json FROM memory_review_queue').pluck().get()!;
    expect(JSON.parse(proposal).targetAtomIds).toEqual([]);
    expect(() => writeUntrustedClaim(db, { ...weak, subjectKey: 'user:lin:portrait.name' }, 'append')).toThrow(/portrait/);
  });
});

describe('Profile synthesis eligibility', () => {
  function batch() {
    const state = setup();
    const ids = Array.from({ length: 5 }, (_, i) => state.ledger.appendClaim({ ...partition, subjectKey: 'home'+i,
      content: `长期偏好 ${i}`, meta: admin }).id);
    const key = 'profile:summary';
    state.llm.controller.reply = JSON.stringify({ [key]: { content: '稳定画像', claimIds: [ids[0]] } });
    return { ...state, key, ids, synthesize: createProfileSynthesizer(state.options) };
  }
  it('sends only durable facts and records the approved review and its sources', async () => {
    const { db, ledger, llm, ids, synthesize } = batch();
    for (const [i, meta] of [{ temporal: 'plan' }, { temporal: 'past' }, { category: 'temporary' }, { category: 'episode' }].entries()) {
      ledger.appendClaim({ ...partition, subjectKey: 'avoid'+i, content: `不应进画像 ${i}`, meta: { ...admin, ...meta } });
    }
    expect(await synthesize()).toBe(1);
    expect(llm.calls[0]?.messages.at(-1)?.content).not.toContain('不应进画像');
    const id = db.prepare<[], string>('SELECT id FROM memory_review_queue').pluck().get()!;
    expect(resolveMemoryReview(db, { id, caller, personaId: null, action: 'approve' })).toBe('approved');
    expect(readPortraitJournal(db, scopeKey).history[0]).toMatchObject({ source: 'review', field: 'summary', claimIds: [ids[0]] });
  });
  it('respects suggestion pauses and protected fields at synthesis and approval time', async () => {
    const { db, key, ids, llm, synthesize } = batch();
    updatePortraitPolicy(db, scopeKey, undefined, { suggestionsEnabled: false });
    expect(await synthesize()).toBe(0);
    expect(llm.calls).toHaveLength(0);
    updatePortraitPolicy(db, scopeKey, undefined, { suggestionsEnabled: true, protectedFields: ['summary'] });
    expect(await synthesize()).toBe(0);
    const stale = enqueueMemoryReview(db, { ...partition, kind: 'core_block_proposal', expectedRevision: 0, dedupeKey: key,
      payload: { key, content: '不应写入', claimIds: ids, inputClaimIds: ids } });
    expect(resolveMemoryReview(db, { id: stale.id, caller, personaId: null, action: 'approve' })).toBe('stale');
    expect(readPortraitJournal(db, scopeKey).history).toHaveLength(0);
  });

  it('discards the completion when policy changes while a request is in flight', async () => {
    const { db, llm, options } = batch();
    const run = createProfileSynthesizer({ ...options, llm: { ...llm.service, async chat(request) {
      updatePortraitPolicy(db, scopeKey, undefined, { suggestionsEnabled: false });
      return llm.service.chat(request);
    } } });
    expect(await run()).toBe(0);
    expect(db.prepare('SELECT COUNT(*) FROM memory_review_queue').pluck().get()).toBe(0);
    expect(db.prepare("SELECT last_seq FROM maintenance_cursors WHERE stage='profiles'").pluck().get()).toBe(0);
  });
});
