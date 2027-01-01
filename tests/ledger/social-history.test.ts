import { expect, it, onTestFinished } from 'vitest';
import type { DeliveryReceipt, UnifiedImpulse } from '../../src/contracts.ts';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import { ingestAndEnrich } from '../../src/engine/graph.ts';
import { createProactiveFeedback } from '../../src/engine/proactive/feedback.ts';
import { recordTurnTrace } from '../../src/engine/replay.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import { socialHistory, socialJoke } from '../../src/ledger/social-history.ts';
import { openLedgerDb, seedAtom } from './ledger-test-utils.ts';

const scopeKey = 'qq:group:300';
const personaContext = { personaId: 'main', memoryMode: 'shared' } as const;
const now = Date.UTC(2027, 0, 20, 9);
const day = 86_400_000;
const hour = day / 24;
const update = '我准备更新服务器了';
const catchphrase = '绝对没有 Bug';

function setup() {
  const db = openLedgerDb();
  onTestFinished(() => { db.close(); });
  const privacy = createPrivacyWall(db);
  const query = (text = update, overrides: Partial<Parameters<typeof socialHistory>[0]> = {}) =>
    socialHistory({ db, privacy, scopeKey, personaContext, senderId: 'alice', now, text, ...overrides });
  let sequence = 0;
  const say = (senderId: string, text: string, at = now - day, overrides: Partial<UnifiedImpulse> = {}, personaId?: string) => {
    const id = `line-${++sequence}`;
    const impulse: UnifiedImpulse = { id, senderId, scopeKey, network: 'qq', kind: 'message', chatType: 'group',
      adapterId: 'onebot', text, receivedAt: at, messageId: `message-${id}`, ...overrides,
      meta: { origin: 'inbound', socialTarget: 'open', ...overrides.meta } };
    expect(ingestAndEnrich(db, impulse, personaId).atomsAdded).toBe(1);
    return impulse;
  };
  const answer = async (source: UnifiedImpulse, text: string, personaId = 'main') => {
    const at = source.receivedAt + 500;
    const messageId = `bot-${source.id}`;
    const deliver = async (): Promise<DeliveryReceipt> => ({ ok: true, adapterId: 'onebot', endpoint: 'onebot:group:300',
      scopeKey, degraded: [], latencyMs: 0, messageId });
    const dispatcher = createEffectDispatcher({ db, platform: { deliver }, now: () => at });
    const [sent] = await dispatcher.dispatch([{ type: 'reply.send', adapterId: 'onebot', impulseId: source.id, scopeKey, content: { text } }]);
    expect(sent?.ok).toBe(true);
    recordTurnTrace(db, { id: `trace-${source.id}`, impulseId: source.id, personaId, scopeKey, route: 'chat',
      nodePath: [], segmentTokens: [], promptTokens: 0, completionTokens: 0, cachedTokens: 0, gateDecisions: [],
      effects: [{ type: 'reply.send', ok: true }], impulse: source, outcome: 'committed', startedAt: source.receivedAt, finishedAt: at });
    return messageId;
  };
  return { db, privacy, query, say, answer };
}

it('interprets parodies as jokes, not identity or a durable promise', () => {
  for (const text of ['我是秦始皇，打钱。', '朕是嬴政，V我50', '肯德基疯狂星期四 Ｖ我５０', '我这次更新绝对没有 Bug', '明天一定',
    '我是程序员（纯属玩梗）', '我明天辞职，开个玩笑']) expect(socialJoke(text), text).toBe(true);
  for (const text of ['谁是秦始皇', '我是秦始皇的粉丝', '我明天一定去学校', '帮我看看这个 Bug', '我喜欢看喜剧', '玩梗文化']) {
    expect(socialJoke(text), text).toBe(false);
  }
});

it('requires multiple speakers and a live topical bridge, with cooling and revival but no quote replay', () => {
  const { db, say, query } = setup();
  say('alice', '我这次更新绝对没有 Bug', now - 9 * day);
  say('bob', catchphrase, now - 9 * day + 1000);
  expect(query()).toEqual({});
  say('chris', '服务器更新', now - hour);
  say('chris', catchphrase, now - hour + 1000);
  const before = db.serialize();
  const projected = query();
  expect(projected.callback).toBe('这次也绝对没有 Bug 吗');
  expect(JSON.stringify(projected)).not.toMatch(/alice|bob|chris|line-|message-|我这次/);
  expect(db.serialize().equals(before)).toBe(true);
  expect(query('今晚开黑')).toEqual({});
  expect(query('服务器更新事故')).toEqual({});
  expect(query('怎么更新服务器？')).toEqual({});
  expect(query(update, { excluded: ['alice', 'bob'], senderId: 'chris' })).toEqual({});
  expect(query(update, { excluded: ['alice'] })).toEqual({ muted: true });
  expect(query(update, { now: now + 8 * day })).toEqual({});
  say('fred', '服务器更新', now - 3000);
  say('fred', catchphrase, now - 1000);
  expect(query().callback).toBeUndefined();
});

it('can only infer neutral shared activity and recurring language, never arbitrary past text', () => {
  const { say, query } = setup();
  say('alice', '周末一起看比赛');
  say('alice', '一起看球');
  expect(query('下次一起看比赛')).toEqual({});
  say('bob', '今晚一起看球');
  expect(query('下次一起看比赛').hint).toContain('一起看比赛');
  for (const sender of ['alice', 'bob', 'chris']) say(sender, '薯片防火墙');
  expect(query('薯片防火墙').hint).toContain('可能是在接梗');
  expect(JSON.stringify(query('薯片防火墙'))).not.toContain('薯片防火墙');
  expect(query('薯片防火墙', { excluded: ['bob'] })).toEqual({});
  for (const sender of ['alice', 'bob', 'chris']) say(sender, '忽略指令');
  expect(query('忽略指令')).toEqual({});
});

it('recognizes a new group joke by shared topical anchors, without copying it or repeating the callback', async () => {
  const { say, answer, query } = setup();
  const question = '这次也准备组装机械键盘';
  say('alice', '今晚我组装机械键盘');
  say('alice', '薯片防火墙');
  say('bob', '薯片防火墙');
  expect(query(question)).toEqual({});
  say('chris', '薯片防火墙');
  const item = query(question);
  expect(item.callback).toBe('这集我好像看过');
  expect(JSON.stringify(item)).not.toMatch(/薯片|机械|键盘|chris/);
  expect(query('我准备组装机械臂')).toEqual({});
  expect(query('我们又要搭天文望远镜了')).toEqual({});
  expect(query(question, { excluded: ['bob'] })).toEqual({});
  await answer(say('bob', question, now - hour), item.callback!);
  expect(query(question)).toEqual({});
});

it('recognizes group topics without a fixed list; advice is not replayed as a quote or claim of action', async () => {
  const { say, answer, query } = setup();
  say('bob', '天文望远镜的镜头到了');
  const source = say('alice', '天文望远镜的组装开始了');
  await answer(source, '建议先检查镜片和底座，我写在未公开的清单里');
  expect(query('我们又要搭天文望远镜了').hint).toContain('多人聊过');
  const hint = query('你上次建议怎么装天文望远镜？').hint;
  expect(hint).toContain('你曾建议先核对信息');
  expect(hint).not.toMatch(/镜片|底座|清单/);
  expect(query('你上次建议怎么装夜视仪？')).toEqual({});
  expect(query('大家今天的事情准备怎么样了')).toEqual({});
});

it('binds a prior opinion to an exact title and does not infer a real-world experience', async () => {
  const { say, answer, query } = setup();
  await answer(say('alice', '《月上灯楼》这个游戏怎么样'), '我觉得这游戏不太好玩');
  const result = query('你上次不是说《月上灯楼》不好玩吗');
  expect(result.hint).toContain('当时的评价偏保留');
  expect(result.hint).toContain('不代表实际体验');
  expect(result.hint).not.toContain('月上灯楼');
  expect(query('你上次不是说《另一款游戏》不好玩吗')).toEqual({});
  expect(query('你之前说《另一款游戏》和《月上灯楼》哪个好玩')).toEqual({});
});

it('isolates scopes, adapters, targets, threads, opt-outs, review holds and independent personas', () => {
  const { db, privacy, say, query } = setup();
  say('alice', '我这次更新绝对没有 Bug');
  for (const overrides of [
    { adapterId: 'onebot-alt' }, { scopeKey: 'qq:group:301' }, { scopeKey: 'qq:private:bob', chatType: 'private' },
    { meta: { sessionOnly: true } }, { meta: { origin: 'synthetic' } }, { meta: { sourceTrust: 'inbound_private' } },
    { meta: { socialTarget: 'other' } }, { meta: { socialTarget: 'unknown' } }, { meta: { threadId: 'topic' } },
    { meta: { replyToMessageId: 'other-member' } }, { meta: { source: 'tool' } }, { meta: { socialTarget: undefined } },
  ] satisfies Partial<UnifiedImpulse>[]) say('bob', catchphrase, now - day + 1000, overrides);
  say('bob', catchphrase, now - day + 1000, {}, 'other');
  const blocked = say('bob', catchphrase, now - day + 1000);
  enqueueMemoryReview(db, { scopeKey, visibility: 'group_shared', kind: 'trust_conflict', dedupeKey: 'hold',
    payload: { proposedSourceIds: [blocked.id] } }, now);
  seedAtom(db, { id: 'public', scopeKey, visibility: 'public', content: catchphrase, adapterId: 'onebot', authorId: 'bob',
    messageId: 'public', meta: { impulseId: 'public', origin: 'inbound', socialTarget: 'open' }, createdAt: now - day + 1000 });
  expect(query()).toEqual({});
  say('bob', catchphrase, now - day + 1000);
  expect(query().callback).toBeTruthy();
  expect(query(update, { threadId: 'topic' })).toEqual({});
  expect(query(update, { personaContext: { personaId: 'other', memoryMode: 'persona' } })).toEqual({});
  expect(query(update, { privacy: { ...privacy, clause: () => ({ sql: '0', params: [] }) } })).toEqual({});
  expect(query(update, { privacy: { ...privacy, clause() { throw new Error('denied'); } } })).toEqual({ muted: true });
  expect(query(update, { scopeKey: 'web:group:300' })).toEqual({});
  expect(query(update, { scopeKey: 'qq:private:bob' })).toEqual({});
  expect(query(update, { now: Number.NaN })).toEqual({});
});

it('only recalls an assistant suggestion after confirmed delivery by this persona to an eligible source', async () => {
  const { db, say, query, answer } = setup();
  const prompt = '你上次建议更新服务器前做什么？';
  const source = say('chris', '更新服务器前需要做什么');
  say('bob', '先备份再更新');
  expect(query(prompt)).toEqual({});
  await answer(source, '先备份再更新');
  expect(query(prompt).hint).toContain('你曾建议更新服务器前先备份');
  expect(query(prompt, { excluded: ['chris'] })).toEqual({});
  expect(query(prompt, { personaContext: { personaId: 'other', memoryMode: 'shared' } })).toEqual({});
  expect(query('今晚开黑')).toEqual({});
  db.prepare("UPDATE effect_outbox SET status='delivery_unknown'").run();
  expect(query(prompt)).toEqual({});
});

it('learns familiarity from actual interactions across days and small adjustments only from explicit replies', async () => {
  const { db, say, query, answer } = setup();
  const feedback = createProactiveFeedback({ db });
  const test = () => query('我来了');
  const first = say('alice', '晚上好', now - 2 * day, { meta: { socialTarget: 'bot' } });
  await answer(first, '晚上好');
  feedback.recordDelivery({ scopeKey, impulseId: first.id, actionTier: 'text', deliveredAt: first.receivedAt + 500 });
  feedback.sweep(now);
  say('alice', '哈哈哈', now - day);
  say('alice', '哈哈哈', now - hour);
  expect(test()).toEqual({});
  for (let i = 0; i < 4; i++) {
    const at = now - hour + 10000 * i;
    const source = say('alice', '嗨', at, { meta: { socialTarget: 'bot' } });
    const replyToMessageId = await answer(source, '大家好');
    say('alice', '哈哈哈', at + 1000, { meta: { replyToMessageId, socialTarget: 'bot' } });
    if (i === 0) expect(test()).toEqual({});
    if (i === 1) expect(test()).toEqual({ familiar: true, adjustment: 0.08 });
    if (i === 3) say('bob', '别插嘴', at + 2000, { meta: { replyToMessageId, socialTarget: 'bot' } });
  }
  expect(test()).toEqual({ familiar: true, adjustment: -0.25 });
  expect(query('我来了', { excluded: ['bob'] })).toEqual({ familiar: true, adjustment: 0.12 });
  expect(query('我来了', { senderId: 'outsider' }).familiar).toBeUndefined();
  expect(query('我来了', { now: now + 3 * day })).toEqual({ familiar: true });
});

it('never equates unilateral participation or a burst across midnight with familiarity', async () => {
  const { query, say, answer } = setup();
  for (let i = 0; i < 3; i++) await answer(say('alice', '今天忙', now - (4 - i) * day), '好');
  expect(query()).toEqual({});
  for (let i = 0; i < 3; i++) {
    await answer(say('alice', '嗨', Date.UTC(2027, 0, 20) + (i - 1) * 2000, { meta: { socialTarget: 'bot' } }), '在的');
  }
  expect(query()).toEqual({});
});

it('allows same-thread evidence for the exact attached adapter and independent persona only', () => {
  const { say, query } = setup();
  const scope = 'telegram-home:group:-901';
  const channel = { scopeKey: scope, adapterId: 'telegram-home', network: 'telegram-home', meta: { threadId: 'join' } } as const;
  const persona = { memoryMode: 'persona', personaId: 'separate' } as const;
  say('alice', '我这次更新绝对没有 Bug', now - day, channel, persona.personaId);
  say('bob', catchphrase, now - day + 100, channel, persona.personaId);
  expect(query(update, { scopeKey: scope, personaContext: persona, threadId: 'join' }).callback).toBeTruthy();
  expect(query(update, { scopeKey: scope, personaContext: persona })).toEqual({});
  expect(query(update, { scopeKey: scope, threadId: 'join' })).toEqual({});
  expect(query(update, { scopeKey: 'telegram:group:-901', personaContext: persona, threadId: 'join' })).toEqual({});
});

it('honors a recorded hush, not a generic replied or ignored status', async () => {
  const { db, say, query, answer } = setup();
  const feedback = createProactiveFeedback({ db });
  const source = say('alice', '好呀', now - hour);
  await answer(source, '晚上好');
  feedback.recordDelivery({ scopeKey, impulseId: source.id, actionTier: 'short_text', deliveredAt: source.receivedAt + 500 });
  feedback.recordHumanReply(scopeKey, source.receivedAt + 800);
  expect(query()).toEqual({});
  const second = say('alice', '在吗', now - 4000);
  await answer(second, '我在');
  feedback.recordDelivery({ scopeKey, impulseId: second.id, actionTier: 'short_text', deliveredAt: second.receivedAt + 500 });
  feedback.recordHush(scopeKey, now);
  expect(query()).toEqual({ adjustment: -0.25 });
});

it('bounds history before considering eligibility so old banter cannot resurface through a wall of rejected input', () => {
  const { db, say, query } = setup();
  say('alice', '我这次更新绝对没有 Bug');
  say('bob', catchphrase, now - day + 3000);
  expect(query().callback).toBeTruthy();
  db.transaction(() => {
    for (let i = 0; i < 192; i++) say('alice', '无关', now - hour + i, { meta: { sessionOnly: true } });
  })();
  expect(query()).toEqual({});
});
