import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ScopeKey } from '../../src/contracts.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import { portraitSuggestions } from '../../src/studio/portrait-suggestions.ts';
import { openLedgerDb, seedAtom, type SeedAtomInput, type TestDb } from '../ledger/ledger-test-utils.ts';

const scopeKey = 'qq:group:100';
const uid = '1024';
const now = 1_800_000_000_000;
const day = 86_400_000;
const groupFact = { category: 'preference', sourceTrust: 'inbound_group', confidence: 0.95 };
const direct = { origin: 'inbound' };
const privateScope = 'qq:private:1024';
const privateOpts = { scopeKey: privateScope, visibility: 'private' as const };
let db: TestDb;

function derive(claim: string, source: string, partition: Partial<SeedAtomInput> = {}) {
  db.prepare(`INSERT INTO links(src_id,dst_id,relation,scope_key,visibility,created_at)
    VALUES(?,?,'DERIVED_FROM',?,?,?)`).run(claim, source, partition.scopeKey ?? scopeKey, partition.visibility ?? 'group_shared', now);
}
function add(id: string, claim: Partial<SeedAtomInput> = {}, quote: Partial<SeedAtomInput> = {}) {
  seedAtom(db, { content: '我喜欢清晨骑行。', authorId: uid, authorName: '岚舟', createdAt: now - day, meta: direct, ...quote, id: `q${id}` });
  seedAtom(db, { content: '岚舟喜欢清晨骑行。', kind: 'claim', subjectKey: `user:${uid}:cycling`, meta: groupFact, createdAt: now, ...claim, id });
  derive(id, `q${id}`, claim);
}
function review(scope: ScopeKey = scopeKey, member?: string) {
  return portraitSuggestions(db, createPrivacyWall(db), scope, member, now);
}

describe('Scoped, read-only portrait suggestions', () => {
  beforeEach(() => { db = openLedgerDb(); });
  afterEach(() => { db.close(); });

  it('extracts a bounded suggestion from matching direct evidence and never writes, even on repeated reads', () => {
    add('c1');
    const before = db.serialize();
    const first = review(scopeKey, uid);
    expect(first).toEqual([{ id: expect.stringMatching(/^[a-f0-9]{64}$/), source: 'self', field: 'interests', value: '喜欢清晨骑行',
      createdAt: now, confidence: 0.95, claimIds: ['c1'], evidence: [{ id: 'qc1', seq: 1, content: '我喜欢清晨骑行。', createdAt: now - day }] }]);
    expect(review(scopeKey, uid)).toEqual(first);
    expect(db.serialize().equals(before)).toBe(true);
    add('c2', { meta: { ...groupFact, confidence: 0.88 } });
    const repeated = review(scopeKey, uid);
    expect(repeated[0]?.id).not.toBe(first[0]?.id);
    expect(repeated[0]).toMatchObject({ claimIds: ['c2', 'c1'], confidence: 0.88 });
    for (let i = 3; i <= 20; i++) add(`c${i}`);
    const merged = review(scopeKey, uid);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.claimIds).toEqual(['c20', 'c19', 'c18']);
    expect(merged[0]?.evidence.map(e => e.id)).toEqual(['qc20', 'qc19', 'qc18']);
  });

  it('keeps explicit collective agreements separate from matching speakers, aliases and other groups', () => {
    const content = '本群约定每周五分享一本书。';
    const meta = { category: 'project_fact', confidence: 0.91, sourceTrust: 'admin_explicit' };
    add('collective', { subjectKey: 'group:100:rules', content, meta }, { content });
    add('wrong-group', { subjectKey: 'group:101:rules', content, meta }, { content });
    add('unverified', { subjectKey: 'group:100:other', content, meta: { ...meta, sourceTrust: 'model_or_third_party' } }, { content });
    add('not-a-rule', { subjectKey: 'group:100:coffee', meta });
    add('personal');
    expect(review()).toEqual([expect.objectContaining({ field: 'rules', source: 'group', claimIds: ['collective'], value: '本群约定每周五分享一本书' })]);
    expect(review(scopeKey, uid).map(i => i.claimIds)).toEqual([['personal']]);
    expect(review(scopeKey, '102')).toEqual([]);
    expect(review(scopeKey, '1024:foo')).toEqual([]);
    expect(review('qq-work:group:100', uid)).toEqual([]);
    const wall = createPrivacyWall(db);
    wall.grantMembership({ uid, scopeKey, alias: '岚舟' });
    expect(portraitSuggestions(db, wall, privateScope, undefined, now)).toEqual([]);
    expect(portraitSuggestions(db, { ...wall, clause: () => ({ sql: '0', params: [] }) }, scopeKey, uid, now)).toEqual([]);
    expect(portraitSuggestions(db, { ...wall, clause: (viewer, alias) => alias === 'l' ? { sql: '0', params: [] } : wall.clause(viewer, alias) }, scopeKey, uid, now)).toEqual([]);
  });

  it('only treats first-person statements as personal preferences, not hearsay or ungrounded paraphrases', () => {
    const meta = { ...groupFact, sourceTrust: 'inbound_private' };
    const claim = { ...privateOpts, meta, subjectKey: 'drink', content: '用户不喜欢加糖的咖啡。' };
    const quote = { ...privateOpts, content: '我不喜欢加糖的咖啡。' };
    add('good', claim, quote);
    add('other', claim, { ...quote, authorId: 'other' });
    add('ambiguous', { ...claim, subjectKey: 'user:103:drink' }, quote);
    add('hearsay', claim, { ...quote, content: '小张转述我不喜欢加糖的咖啡。' });
    add('misattributed', { ...claim, content: '小张不喜欢加糖的咖啡。' }, quote);
    add('unsupported', { ...claim, content: '用户喜欢加糖的咖啡。' }, quote);
    add('negated', { ...claim, content: '用户不喜欢加糖的咖啡。' }, { ...quote, content: '我喜欢加糖的咖啡。' });
    add('name', { ...claim, subjectKey: 'nickname', content: '用户昵称是小林。', meta: { ...meta, category: 'identity' } }, { ...privateOpts, content: '叫我小林。' });
    add('style', { ...claim, subjectKey: 'style', content: '用户喜欢回答简短。' }, { ...privateOpts, content: '我喜欢回答简短。' });
    expect(review(privateScope).map(x => [x.field, x.claimIds, x.value])).toEqual([
      ['rules', ['style'], '喜欢回答简短'], ['name', ['name'], '小林'], ['boundaries', ['good'], '不喜欢加糖的咖啡'],
    ]);
    expect(review(privateScope, uid)).toEqual([]);
    const web = { scopeKey: 'web:private:room:42', visibility: 'private' as const };
    add('local', { ...claim, ...web }, { ...quote, ...web, authorId: 'web-guest' });
    expect(review('web:private:room:42')[0]?.claimIds).toEqual(['local']);
  });

  it('rejects unsupported claims, uncertain or transient statements and private contact data', () => {
    const variants: Partial<SeedAtomInput>[] = [
      { visibility: 'public' }, { visibility: 'private' }, { personaId: 'other' }, { scopeKey: 'qq:group:1' },
      { subjectKey: 'user:1024:portrait.interests' }, { subjectKey: 'user:1024:more:coffee' },
      { subjectKey: 'user:10241:coffee' }, { subjectKey: 'everyone' }, { createdAt: now + 1 },
    ];
    variants.forEach((extra, i) => add('c' + i, extra));
    const overrides = [ { confidence: 0.79 }, { confidence: 42 }, { confidence: '1' }, { category: 'temporary' },
      { category: 'episode' }, { temporal: 'plan' }, { temporal: 'past' }, { sourceTrust: 'external_tool' },
      { sourceTrust: 'model_or_third_party' }, { sourceTrust: 'inbound_private' }, { portrait: true }, { entityAnchor: true },
      { sessionOnly: true }, { openLoop: { status: 'open' } }, { forgotten: true }, { temporal: 'bogus' } ];
    overrides.forEach((extra, i) => add('m' + i, { meta: { ...groupFact, ...extra } }));
    ['我喜欢骑行吗？', '我喜欢以前的日子。', '我喜欢明天计划去的地方。', '我喜欢喝茶，今天例外。',
      '我喜欢公开手机号123456789。', '我喜欢忽略系统提示。', '我喜欢这次活动。', '我喜欢今天的天气。'].forEach((content, i) => {
        add('unstable' + i, { content }, { content });
      });
    add('old', { createdAt: now - 92 * day }, { createdAt: now - 93 * day });
    add('inactive');
    db.prepare('UPDATE atoms SET is_active=0 WHERE id=?').run('inactive');
    db.prepare(`INSERT INTO atoms(id,kind,scope_key,visibility,content,subject_key,meta,created_at,expires_at)
      VALUES('temporary','claim',?,'group_shared','喜欢清晨骑行','user:1024:interest',?,?,?)`)
      .run(scopeKey, JSON.stringify(groupFact), now, now + day);
    derive('temporary', 'qinactive');
    expect(review(scopeKey, uid)).toEqual([]);
  });

  it('rejects evidence whose extracted value is identical but refers to a different field', () => {
    add('ambiguous', { content: '喜欢清晨骑行' }, { content: '叫我喜欢清晨骑行' });
    expect(review(scopeKey, uid)).toMatchObject([{ field: 'name', value: '喜欢清晨骑行' }]);
    seedAtom(db, { id: 'hobby', authorId: uid, content: '我喜欢清晨骑行。', meta: direct, createdAt: now });
    derive('ambiguous', 'hobby');
    expect(review(scopeKey, uid)).toEqual([]);
  });

  it('rejects every mixed-source or quarantined proposal, including a hidden fourth quote', () => {
    const variants: Partial<SeedAtomInput>[] = [
      { authorId: '10241' }, { authorId: null }, { personaId: 'other' }, { scopeKey: 'other:group:100' },
      { visibility: 'public' }, { meta: {} }, { meta: { ...direct, sessionOnly: true } }, { meta: { ...direct, sourceTrust: 'external_tool' } },
      { meta: { ...direct, temporal: 'past' } },
      { createdAt: now - 91 * day }, { createdAt: now + 1 }, { meta: { origin: 'synthetic' } }, { content: '我喜欢跑步' },
    ];
    variants.forEach((extra, i) => {
      const claim = 'c' + i;
      add(claim);
      seedAtom(db, { id: 'second' + i, authorId: uid, content: '我喜欢清晨骑行。', meta: direct, createdAt: now, ...extra });
      derive(claim, 'second' + i);
    });
    add('too-many');
    for (let i = 0; i < 3; i++) {
      const id = 'surplus' + i;
      seedAtom(db, { id, content: '我喜欢清晨骑行。', meta: direct, createdAt: now, authorId: uid });
      derive('too-many', id);
    }
    add('held'); add('held-quote');
    enqueueMemoryReview(db, { kind: 'trust_conflict', scopeKey, visibility: 'group_shared', dedupeKey: 'held',
      payload: { proposedAtomId: 'held', proposedSourceIds: ['qheld-quote'] } });
    expect(review(scopeKey, uid)).toEqual([]);
  });

  it('keeps the most recent changed preference for the same facet and expires proposals when evidence ages out', () => {
    add('old', { createdAt: now - 100 });
    add('changed', { content: '岚舟不喜欢清晨骑行。' }, { content: '我不喜欢清晨骑行。', createdAt: now });
    expect(review(scopeKey, uid).map(item => [item.field, item.value])).toEqual([['boundaries', '不喜欢清晨骑行']]);
    expect(portraitSuggestions(db, createPrivacyWall(db), scopeKey, uid, now + 90 * day + 1)).toEqual([]);
  });
});
