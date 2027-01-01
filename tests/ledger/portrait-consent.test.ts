import { expect, it, onTestFinished } from 'vitest';
import { changeMemoryTopic } from '../../src/ledger/memory-consent.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { createProfileSynthesizer } from '../../src/ledger/profile-synthesizer.ts';
import { listMemoryReviews } from '../../src/ledger/review-queue.ts';
import { resolveMemoryReview } from '../../src/ledger/review-resolution.ts';
import { portraitSuggestions } from '../../src/studio/portrait-suggestions.ts';
import { createFakeLlm } from '../engine/live-harness.ts';
import { openLedgerDb, seedAtom } from './ledger-test-utils.ts';

const scopeKey = 'qq:private:1024';
const caller = { scopeKey, network: 'qq', chatType: 'private', uid: '1024' } as const;
const now = Date.UTC(2026, 10, 12);
const partition = { scopeKey, visibility: 'private', createdAt: now } as const;

function setup() {
  const db = openLedgerDb();
  onTestFinished(() => { db.close(); });
  const add = (id: string, content: string, original = content, enrichedText?: string) => {
    seedAtom(db, { ...partition, id: `q:${id}`, content: original, authorId: caller.uid, enrichedText, meta: { origin: 'inbound' } });
    seedAtom(db, { ...partition, id, kind: 'claim', subjectKey: `preference:${id}`, content,
      meta: { sourceTrust: 'inbound_private', confidence: 1, category: 'preference' } });
    db.prepare(`INSERT INTO links(src_id,dst_id,relation,scope_key,visibility,created_at)
      VALUES(?,?,'DERIVED_FROM',?,'private',?)`).run(id, `q:${id}`, scopeKey, now);
  };
  const restrict = (topic: string) => db.transaction(() => changeMemoryTopic(db, scopeKey, topic, true, now)).immediate();
  const synthesize = (cited: string) => {
    const llm = createFakeLlm({ reply: JSON.stringify({ 'profile:summary': { content: '喜欢清淡口味', claimIds: [cited] } }) });
    const run = createProfileSynthesizer({ db, llm: llm.service, now: () => now,
      budget: () => ({ day: 'test', limit: 1, spent: 0, remaining: 1 }), recordUsage: () => 0 });
    return { llm, run };
  };
  return { db, add, restrict, synthesize };
}

it('rechecks normalized portrait values, facts and source enrichment without hiding unrelated suggestions', () => {
  const { db, add, restrict } = setup();
  add('name', '叫我小林');
  add('drink', '我喜欢喝ＣＯＦＦＥＥ');
  add('habit', '我不喜欢甜食', '我不喜欢甜食', '在 CAFE\u0301 点单');
  const suggestions = () => portraitSuggestions(db, createPrivacyWall(db), scopeKey, undefined, now).map(s => s.value);
  expect(suggestions()).toEqual(['不喜欢甜食', '喜欢喝COFFEE', '小林']);
  restrict('coffee');
  restrict('café');
  expect(suggestions()).toEqual(['小林']);
});

it.each([
  ['cited claim', '我喜欢ＣＯＦＦＥＥ', '我喜欢清淡饮料', 'target', 'coffee'],
  ['uncited claim', '我喜欢CAFÉ', '我喜欢清淡饮料', 'safe0', 'café'],
  ['cited original', '我喜欢清淡饮料', '我喜欢ＣＯＦＦＥＥ', 'target', 'coffee'],
  ['uncited original', '我喜欢清淡饮料', '我喜欢CAFE\u0301', 'safe0', 'café'],
] as const)('makes a paraphrased proposal stale when its %s becomes restricted', async (_, content, original, cited, topic) => {
  const { db, add, restrict, synthesize } = setup();
  add('target', content, original);
  for (let i = 0; i < 4; i++) add(`safe${i}`, `我喜欢绿茶 ${i}`);
  const { run } = synthesize(cited);
  expect(await run()).toBe(1);
  const [pending] = listMemoryReviews(db, caller, null, 'pending');
  restrict(topic);
  expect(resolveMemoryReview(db, { id: pending!.id, caller, personaId: null, action: 'approve', now })).toBe('stale');
  expect(db.prepare('SELECT 1 FROM core_blocks').get()).toBeUndefined();
  expect(db.prepare('SELECT 1 FROM portrait_history').get()).toBeUndefined();
});

it('excludes restricted inputs from both the synthesis request and the review window', async () => {
  const { db, add, restrict, synthesize } = setup();
  const ids = Array.from({ length: 5 }, (_, i) => `safe${i}`);
  ids.forEach(id => add(id, `喜欢清淡饮品 ${id}`));
  add('hidden-fact', '喜欢ＣＡＦÉ');
  add('hidden-source', '喜欢甜品', '我在 CAFE\u0301 点甜品');
  restrict('café');
  const { run, llm } = synthesize('safe0');
  expect(await run()).toBe(1);
  expect(JSON.stringify(llm.calls)).not.toContain('hidden-');
  const [pending] = listMemoryReviews(db, caller, null, 'pending');
  expect(pending!.payload.inputClaimIds).toEqual(ids);
  expect(resolveMemoryReview(db, { id: pending!.id, caller, personaId: null, action: 'approve', now })).toBe('approved');
});

it('does not count a mixed-source group fact toward the minimum synthesis batch', async () => {
  const { db, synthesize } = setup();
  const group = { scopeKey: 'qq:group:100', visibility: 'group_shared', createdAt: now } as const;
  const link = db.prepare(`INSERT INTO links(src_id,dst_id,relation,scope_key,visibility,created_at)
    VALUES(?,?,'DERIVED_FROM',?,'group_shared',?)`);
  for (let i = 0; i < 5; i++) {
    seedAtom(db, { ...group, id: `q${i}`, content: `我喜欢绿茶 ${i}`, authorId: '1024', meta: { origin: 'inbound' } });
    seedAtom(db, { ...group, id: `f${i}`, kind: 'claim', subjectKey: `drink:${i}`, content: `喜欢绿茶 ${i}`,
      meta: { sourceTrust: 'inbound_group', confidence: 1, category: 'preference' } });
    link.run(`f${i}`, `q${i}`, group.scopeKey, now);
  }
  seedAtom(db, { ...group, id: 'private-note', content: '仅供会话', authorId: '1024', meta: { origin: 'inbound', sessionOnly: true } });
  link.run('f1', 'private-note', group.scopeKey, now);
  const { run, llm } = synthesize('f0');
  expect(await run()).toBe(0);
  expect(llm.calls).toHaveLength(0);
});

it.each(['before synthesis', 'before approval'])('rejects mixed session-only sources at revision zero %s', async step => {
  const { db, add, synthesize } = setup();
  for (let i = 0; i < 6; i++) add(`safe${i}`, `我喜欢绿茶 ${i}`);
  const mix = () => {
    seedAtom(db, { ...partition, id: 'session', content: '仅供会话', authorId: caller.uid, meta: { origin: 'inbound', sessionOnly: true } });
    db.prepare(`INSERT INTO links(src_id,dst_id,relation,scope_key,visibility,created_at)
      VALUES('safe1','session','DERIVED_FROM',?,'private',?)`).run(scopeKey, now);
  };
  if (step === 'before synthesis') mix();
  const { run, llm } = synthesize('safe0');
  expect(await run()).toBe(1);
  const [review] = listMemoryReviews(db, caller, null, 'pending');
  if (step === 'before approval') {
    expect(review!.payload.inputClaimIds).toContain('safe1');
    mix();
  } else {
    expect(JSON.stringify(llm.calls)).not.toContain('safe1');
    expect(review!.payload.inputClaimIds).not.toContain('safe1');
  }
  expect(resolveMemoryReview(db, { id: review!.id, caller, personaId: null, action: 'approve', now }))
    .toBe(step === 'before approval' ? 'stale' : 'approved');
});

it('rechecks newly enriched uncited originals before queueing, even when consent revision did not change', async () => {
  const { db, add, restrict } = setup();
  for (let i = 0; i < 5; i++) add(`safe${i}`, `我喜欢绿茶 ${i}`);
  restrict('coffee');
  const llm = createFakeLlm({ reply: JSON.stringify({ 'profile:summary': { content: '喜欢清淡口味', claimIds: ['safe0'] } }) });
  const run = createProfileSynthesizer({ db, now: () => now,
    llm: { ...llm.service, chat(req) {
      db.prepare('UPDATE atoms SET enriched_text=? WHERE id=?').run('ＣＯＦＦＥＥ', 'q:safe1');
      return llm.service.chat(req);
    } }, budget: () => ({ day: 'test', limit: 1, spent: 0, remaining: 1 }), recordUsage: () => 0 });
  expect(await run()).toBe(0);
  expect(llm.calls).toHaveLength(1);
  expect(listMemoryReviews(db, caller, null, 'pending')).toEqual([]);
  expect(db.prepare("SELECT last_seq FROM maintenance_cursors WHERE stage='profiles'").pluck().get()).toBe(0);
});
