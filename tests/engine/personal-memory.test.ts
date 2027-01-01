import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { PersonaContext, UnifiedMessageEvent } from '../../src/contracts.ts';
import { clearPersonalRequests, handlePersonalMemory, isPersonalMemoryRequest, personalAddressHint, type PersonalMemoryInput } from '../../src/engine/personal-memory.ts';
import { personalMemoryOwner } from '../../src/engine/personal-memory-owner.ts';
import { personalMemoryIntent } from '../../src/engine/personal-memory-intent.ts';
import { impulseFromEvent } from '../../src/engine/scope.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { changeMemoryTopic, isMemoryRestricted, memoryConsentRevision, memoryConsentSnapshot, memoryConsentSql } from '../../src/ledger/memory-consent.ts';
import { CONSENT_TABLES } from '../../src/ledger/consent-schema.ts';
import { changeQualityPolicy, qualityConsent } from '../../src/ledger/quality.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import { searchAtomsFts } from '../../src/ledger/indexes.ts';
import { privateEvent, webchatEvent } from './live-harness.ts';
import { openLedgerDb, seedAtom, tableExists } from '../ledger/ledger-test-utils.ts';

const scopeKey = 'qq:private:u1';
const partition = { scopeKey, visibility: 'private' } as const;
const personaContext: PersonaContext = { personaId: 'main', memoryMode: 'shared' };
const confirm = (reply: string | undefined) => {
  const token = reply?.match(/确认记忆 [0-9A-F]{8}/u)?.[0];
  expect(token, reply).toBeTruthy();
  return token!;
};

function setup() {
  const db = openLedgerDb();
  onTestFinished(() => { clearPersonalRequests(db); db.close(); });
  const state = { mode: 'full' as 'full' | 'readonly' | 'off', now: Date.now() };
  const cognitive = createCognitiveLedger(db, () => state.mode);
  const input = (text: string, override?: Partial<UnifiedMessageEvent>): PersonalMemoryInput => {
    const event = privateEvent({ text, ...override });
    return { db, cognitive, event, impulse: impulseFromEvent(event, state.now), personaContext, signal: new AbortController().signal, now: state.now };
  };
  const ask = (text: string, override?: Partial<UnifiedMessageEvent>) => handlePersonalMemory(input(text, override));
  const accept = async (text: string) => ask(confirm(await ask(text)));
  const count = () => db.prepare('SELECT COUNT(*) FROM atoms').pluck().get();
  return { db, cognitive, state, input, ask, accept, count };
}

describe('Participant-controlled memory', () => {
  it('separates direct control from ordinary speech and appointments', () => {
    for (const text of ['我今天喜欢喝茶', '她说：“记住，我住在上海”', '明天去面试', '别再提醒我了', '确认关心 01234567', '你为什么知道地球是圆的？',
      '忘记带钥匙了', '请记住这个样品编号。', '记住这个项目的依赖列表', 'Remember the access schedule.']) {
      expect(isPersonalMemoryRequest(text), text).toBe(false);
    }
    for (const text of ['记住，我喜欢乡间骑行。', '记住，她喜欢咖啡。', '请记住这个密码。', 'Remember my address.']) {
      expect(isPersonalMemoryRequest(text), text).toBe(true);
    }
    expect(personalMemoryIntent('我之前说喜欢咖啡，现在不喝了。')).toEqual({ kind: 'correct', target: '喜欢咖啡', content: '我现在不喝咖啡了' });
    expect(personalMemoryIntent('please stop making jokes')).toBeUndefined();
    expect(personalMemoryIntent('Remember that I like tea.')).toEqual({ kind: 'save', content: 'I like tea' });
    expect(personalMemoryIntent('以后不要记我的工作情况。')).toEqual({ kind: 'restrict', target: '工作情况' });
  });

  it.each([
    ['claim', { anchors: ['ＷＯＲＫ'] }], ['claim', { enrichedText: 'ＷＯＲＫ' }],
    ['source', { anchors: ['ＷＯＲＫ'] }], ['source', { enrichedText: '明天的ＷＯＲＫ安排' }],
    ['source', { subjectKey: 'ＷＯＲＫ' }],
  ] as const)('checks normalized %s metadata %j without echoing restricted facts on forget', async (kind, extra) => {
    const { db, state, ask } = setup();
    const base = { ...partition, createdAt: state.now, content: '我喜欢红茶' };
    seedAtom(db, { ...base, id: 'q', authorId: 'u1', meta: { origin: 'inbound' }, ...(kind === 'source' ? extra : {}) });
    const seq = seedAtom(db, { ...base, id: 'f', kind: 'claim', subjectKey: 'user:u1:drink',
      meta: { sourceTrust: 'inbound_private', category: 'preference' }, ...(kind === 'claim' ? extra : {}) });
    db.prepare(`INSERT INTO links(src_id,dst_id,relation,scope_key,visibility,created_at)
      VALUES('f','q','DERIVED_FROM',?,'private',?)`).run(scopeKey, state.now);
    expect(await ask(`为什么知道 #${seq}`)).toContain('红茶');
    expect(await ask('以后不要记我的工作情况')).toContain('已限制');
    expect(await ask('你还记得我什么？')).not.toContain('红茶');
    expect(await ask(`为什么知道 #${seq}`)).not.toContain('红茶');
    const preview = await ask(`忘记 #${seq}`);
    expect(preview).not.toContain('红茶');
    expect(await ask(confirm(preview))).toContain('已归档');
  });

  it('requires the exact sender, transport, scope, persona and trusted WebChat human flag', async () => {
    const { input, count, ask } = setup();
    const text = '记住，我喜欢咖啡';
    expect(personalMemoryOwner(input(text))).toBe('u1');
    expect(personalMemoryOwner(input(text, { platform: 'onebot-work', sessionId: 'qq-work:private:u1' }))).toBe('u1');
    expect(personalMemoryOwner(input(text, { platform: 'telegram', sessionId: 'telegram:private:u1' }))).toBe('u1');
    const web = webchatEvent({ sessionId: 'private:demo', text, humanInput: true });
    expect(personalMemoryOwner(input(text, web))).toBe('web-guest');
    const rejected: Partial<UnifiedMessageEvent>[] = [{ ...web, humanInput: undefined }, { ...web, skipMemory: true }, { ...web, senderId: 'mock-admin' },
      { senderId: 'u2', senderRole: 'owner' as const }, { scopeKey: 'qq-work:private:u1' as const }, { sessionId: 'private:other', scopeKey },
      { callerId: 'ext-cron' }, { forwardIds: ['1'] }, { quoted: { messageId: 'q', text } }, { replyToId: 'r' },
      { observeOnly: true }, { synthetic: true }, { groupId: '5' }, { chatType: 'group' as const }, { skipMemory: true }];
    for (const bad of rejected) {
      const attempt = input(text, bad);
      expect(personalMemoryOwner(attempt)).toBeUndefined();
      expect((await handlePersonalMemory(attempt)) ?? '').not.toContain('确认记忆');
    }
    const other = input(text);
    other.personaContext = { personaId: 'other', memoryMode: 'persona' };
    expect(personalMemoryOwner(other)).toBeUndefined();
    expect(await ask('只是闲聊')).toBeUndefined();
    expect(count()).toBe(0);
  });

  it('previews, records a single attributable claim, explains it, replaces it and tombstones it', async () => {
    const { db, cognitive, ask, count, accept } = setup();
    const code = confirm(await ask('记住，我喜欢咖啡。'));
    expect(count()).toBe(0);
    expect(await ask(code)).toContain('已记住');
    expect(await ask(code)).toContain('失效');
    expect(count()).toBe(2);
    const [first] = cognitive.recentAtoms(scopeKey, { kinds: ['claim'] });
    expect(first).toMatchObject({ content: '我喜欢咖啡', visibility: 'private', meta: { sourceTrust: 'inbound_private' } });
    expect(searchAtomsFts(db, '咖啡')).toHaveLength(1);
    expect(await ask('你还记得我什么？')).toContain(`#${first!.seq} 我喜欢咖啡`);
    expect(await ask('你为什么知道这件事？')).toContain('「记住，我喜欢咖啡。」');
    expect(await ask('记住，我喜欢咖啡')).toContain('没有重复保存');
    expect(await accept('我之前说喜欢咖啡，现在不喝了。')).toContain('已更正');
    expect(cognitive.getAtom(first!.id)?.isActive).toBe(false);
    const [next] = cognitive.recentAtoms(scopeKey, { kinds: ['claim'] });
    expect(next!.content).toBe('我现在不喝咖啡了');
    expect(await ask(`为什么知道 #${next!.seq}`)).toContain('之前说喜欢咖啡');
    expect(await ask(`把 #${next!.seq} 改为 我下周打算买咖啡`)).toContain('不能相互覆盖');
    expect(await accept('忘掉我之前说的咖啡')).toContain('已归档');
    expect(await ask('你还记得我什么？')).toContain('没有找到');
    expect(cognitive.recentAtoms(scopeKey, { kinds: ['claim'] })).toHaveLength(0);
    expect(count()).toBe(5);
    expect(db.prepare("SELECT COUNT(*) FROM links WHERE relation='SUPERSEDES'").pluck().get()).toBe(2);
    expect(db.prepare('SELECT COUNT(*) FROM memory_hidden_sources').pluck().get()).toBe(2);
    expect(searchAtomsFts(db, '咖啡')).toHaveLength(0);
  });

  it('releases the nickname slot after a correction to a preference without losing its evidence or allowing two names', async () => {
    const { db, cognitive, ask, accept, input } = setup();
    const hint = () => personalAddressHint(input('你好'));
    const claims = () => cognitive.recentAtoms(scopeKey, { kinds: ['claim'] });
    await accept('记住，以后叫我小林');
    const original = claims()[0]!;
    expect(hint()).toContain('小林');
    expect(await accept(`把 #${original.seq} 改为 我喜欢红茶`)).toContain('已更正');
    const tea = claims()[0]!;
    expect(tea.subjectKey).not.toBe(original.subjectKey);
    expect(cognitive.getAtom(original.id)?.isActive).toBe(false);
    expect(db.prepare("SELECT 1 FROM links WHERE relation='SUPERSEDES' AND dst_id=?").get(original.id)).toBeDefined();
    expect(db.prepare('SELECT COUNT(*) FROM memory_hidden_sources').pluck().get()).toBe(1);
    expect(searchAtomsFts(db, '小林')).toHaveLength(0);
    expect(hint()).toBeUndefined();
    expect(await accept('记住，以后叫我小明')).toContain('已记住');
    const current = claims()[0]!;
    expect(hint()).toContain('小明');
    expect(await ask('记住，以后叫我小舟')).toContain(`已有称呼记录。请用“把 #${current.seq}`);
    expect(await ask(`把 #${tea.seq} 改为 叫我小舟`)).toContain('已有称呼记录');
    expect(await accept(`忘记 #${current.seq}`)).toContain('已归档');
    expect(hint()).toBeUndefined();
    expect(await ask(`为什么知道 #${tea.seq}`)).toContain('我喜欢红茶');
    expect(await accept(`把 #${tea.seq} 改为 叫我小舟`)).toContain('已更正');
    expect(hint()).toContain('小舟');
    expect(claims()).toHaveLength(1);
  });

  it('rolls back the old nickname and evidence if a cross-kind correction cannot be saved', async () => {
    const { cognitive, ask, accept, count, input } = setup();
    await accept('记住，以后叫我小林');
    const name = cognitive.recentAtoms(scopeKey, { kinds: ['claim'] })[0]!;
    const before = count();
    const code = confirm(await ask(`把 #${name.seq} 改为 我喜欢红茶`));
    const failure = vi.spyOn(cognitive, 'appendClaim').mockImplementationOnce(() => { throw new Error('write failed'); });
    try {
      expect(await ask(code)).toContain('无法核实');
      expect(count()).toBe(before);
      expect(personalAddressHint(input('你好'))).toContain('小林');
      expect(await ask(`为什么知道 #${name.seq}`)).toContain('叫我小林');
    } finally { failure.mockRestore(); }
  });

  it('never exposes mixed evidence, group records, independent personas, admin claims or quarantined statements', async () => {
    const { db, cognitive, ask, count, state } = setup();
    const say = (authorId: string) => cognitive.appendUtterance({ ...partition, authorId, content: '原话', createdAt: state.now, meta: { origin: 'inbound' } }).id;
    const me = say('u1');
    const peer = say('u2');
    const disputed = say('u1');
    enqueueMemoryReview(db, { ...partition, kind: 'trust_conflict', dedupeKey: 'disputed', payload: { proposedSourceIds: [disputed] } });
    const claim = { ...partition, subjectKey: 'user:u1:hobby', content: '不应显示', createdAt: state.now, sourceAtomIds: [me], meta: { sourceTrust: 'inbound_private' } };
    for (const row of [{ ...claim, sourceAtomIds: [me, peer] }, { ...claim, sourceAtomIds: [disputed] }, { ...claim, sourceAtomIds: [] },
      { ...claim, subjectKey: 'user:u2:hobby' }, { ...claim, personaId: 'other' }, { ...claim, meta: { sourceTrust: 'admin_explicit' } },
      { ...claim, visibility: 'public' as const, scopeKey: 'qq:group:1' as const }]) cognitive.appendClaim(row);
    const before = count();
    expect(await ask('你还记得我什么？')).toContain('没有找到');
    expect(await ask('为什么知道这件事')).not.toContain('原话');
    expect(await ask('忘记 不应显示')).not.toContain('确认记忆');
    expect(count()).toBe(before);
  });

  it('requires first-person evidence for a distilled private preference with a plain subject', async () => {
    const { db, cognitive, ask, accept, state } = setup();
    const create = (content: string, source: string) => {
      const original = cognitive.appendUtterance({ ...partition, authorId: 'u1', content: source, createdAt: state.now, meta: { origin: 'inbound' } });
      cognitive.appendClaim({ ...partition, subjectKey: 'drink', content, sourceAtomIds: [original.id], createdAt: state.now,
        meta: { sourceTrust: 'inbound_private', category: 'preference' } });
      return original;
    };
    const spoken = create('我喜欢龙井茶', '我喜欢喝龙井茶。');
    create('我喜欢石榴汁', '同学喜欢喝石榴汁');
    expect(await ask('你还记得我什么？')).toContain('我喜欢龙井茶');
    expect(await ask('你还记得我什么？')).not.toContain('石榴汁');
    expect(await accept('忘记龙井茶')).toContain('已归档');
    expect(db.prepare(`SELECT 1 FROM atoms a WHERE id=? AND ${memoryConsentSql()}`).get(spoken.id)).toBeUndefined();
    expect(cognitive.getAtom(spoken.id)?.content).toBe(spoken.content);
  });

  it('limits opt-in to a single live request and rechecks consent, source and mode at confirmation', async () => {
    const { db, cognitive, ask, state, input, count } = setup();
    const request = '记住，我喜欢红茶';
    const abandoned = confirm(await ask(request));
    clearPersonalRequests(db);
    expect(await ask(abandoned)).toContain('失效');
    const once = confirm(await ask(request));
    expect(await ask(once, { senderId: 'u2', sessionId: 'private:u2' })).toContain('失效');
    expect(await ask('取消记忆')).toContain('已取消');
    expect(await ask(once)).toContain('失效');
    const expired = confirm(await ask(request));
    state.now += 300_000;
    expect(await ask(expired)).toContain('失效');
    const stale = confirm(await ask(request));
    db.transaction(() => changeMemoryTopic(db, scopeKey, '工作', true, state.now)).immediate();
    expect(await ask(stale)).toContain('失效');
    const moved = confirm(await ask(request));
    state.mode = 'readonly';
    expect(await ask(moved)).toContain('未开启');
    expect(count()).toBe(0);
    state.mode = 'full';
    expect(await ask(confirm(await ask(request)))).toContain('已记住');
    const target = cognitive.recentAtoms(scopeKey, { kinds: ['claim'] })[0]!;
    const old = confirm(await ask(`忘记 #${target.seq}`));
    enqueueMemoryReview(db, { ...partition, kind: 'trust_conflict', dedupeKey: 'revoked', payload: { proposedAtomId: target.id } });
    expect(await ask(old)).toContain('失效');
    expect(cognitive.getAtom(target.id)?.isActive).toBe(true);
    const aborted = input(request); aborted.signal = AbortSignal.abort();
    await expect(handlePersonalMemory(aborted)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rejects temporary self reports and unsafe values; ambiguous matches need a sequence number', async () => {
    const { ask, accept, count } = setup();
    for (const phrase of ['我今天有点累', '今天真是累瘫了', "I'm exhausted today", '我朋友喜欢咖啡', '我的密码是不可保存', '我说[转发]']) {
      expect(await ask(`记住，${phrase}`)).not.toContain('确认记忆');
    }
    expect(count()).toBe(0);
    await accept('记住，我喜欢喝红茶');
    await accept('记住，我不喜欢太浓的红茶');
    expect(await ask('忘掉红茶')).toContain('请指定');
    expect(count()).toBe(4);
  });

  it('rolls the whole operation back on a failed claim insert and never returns raw errors', async () => {
    const { cognitive, ask, count } = setup();
    const code = confirm(await ask('记住，我喜欢远足'));
    const failure = vi.spyOn(cognitive, 'appendClaim').mockImplementationOnce(() => { throw new Error('private secret'); });
    try {
      const result = await ask(code);
      expect(result).toContain('无法核实'); expect(result).not.toContain('secret'); expect(count()).toBe(0);
      expect(await ask(code)).toContain('失效');
    } finally { failure.mockRestore(); }
  });

  it('restricts by private scope and viewer, stops learning in readonly/off and requires confirmation to resume', async () => {
    const { db, state, ask, accept, cognitive } = setup();
    for (const table of CONSENT_TABLES) expect(tableExists(db, table)).toBe(true);
    const record = cognitive.appendUtterance({ ...partition, content: '我明天去公司。', authorId: 'u1', meta: { origin: 'inbound' } });
    const peer = cognitive.appendUtterance({ scopeKey: 'qq:group:99', visibility: 'public', content: '今天不加班', authorId: 'u1' });
    state.mode = 'off';
    expect(await ask('以后不要记我的工作情况')).toContain('公司');
    expect(await ask('查看我的记忆限制')).toContain('工作');
    const firstVersion = memoryConsentRevision(db, scopeKey);
    expect(firstVersion).toBe(1);
    expect(isMemoryRestricted(db, scopeKey, 'My JOB')).toBe(true);
    expect(isMemoryRestricted(db, 'qq-other:private:u1', '我的工作')).toBe(false);
    const read = (id: string, viewer?: string) => db.prepare(`SELECT id FROM atoms u WHERE u.id=? AND ${memoryConsentSql('u')}
      ${viewer ? `AND ${memoryConsentSql('u', 'viewer')}` : ''}`).get(id, ...(viewer ? [viewer] : []));
    expect(read(record.id)).toBeUndefined();
    expect(read(peer.id)).toBeDefined();
    expect(read(peer.id, scopeKey)).toBeUndefined();
    expect(() => memoryConsentSql('a JOIN other')).toThrow();
    state.mode = 'readonly';
    expect(await ask('恢复学习 工作')).toContain('未开启');
    expect(await ask('别再提我的工作')).toContain('已限制');
    expect(memoryConsentRevision(db, scopeKey)).toBe(firstVersion);
    state.mode = 'full';
    expect(await ask('记住，我在航空公司上班')).toContain('已限制');
    expect(await accept('恢复学习 工作')).toContain('已解除');
    expect(memoryConsentSnapshot(db, scopeKey)).toMatchObject({ topics: [], revision: firstVersion + 1 });
    expect(read(record.id)).toBeDefined();
  });

  it('requires two independent permissions for quality observation and allows withdrawal when off', async () => {
    const { ask, db, state } = setup();
    expect(await ask('开启质量评测')).toContain('管理员');
    expect(changeQualityPolicy(db, scopeKey, 0, 'arm', state.now)).toBe(true);
    const draft = await ask('开启质量评测');
    expect(draft).toMatch(/30 天.*不会上传/u);
    expect(qualityConsent(db, scopeKey).enabled).toBe(false);
    expect(await ask(confirm(draft))).toContain('已同意');
    expect(qualityConsent(db, scopeKey).enabled).toBe(true);
    state.mode = 'off';
    expect(await ask('查看质量评测授权')).toContain('已暂停');
    expect(await ask('关闭质量评测')).toContain('已撤回');
    expect(qualityConsent(db, scopeKey).enabled).toBe(false);
    expect(await ask('开启质量评测')).toContain('未开启');
  });
});
