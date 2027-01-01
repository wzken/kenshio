import { expect, it, onTestFinished, vi } from 'vitest';
import { normalizeProactiveConfig, type ProactiveConfig, type UnifiedMessageEvent } from '../../src/contracts.ts';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import { directedHush } from '../../src/engine/proactive/feedback.ts';
import { evaluateProactiveRhythm } from '../../src/engine/proactive/rhythm.ts';
import { groupArrival, noteGroupArrival } from '../../src/engine/social-arrival.ts';
import { groupAddress, socialTarget } from '../../src/engine/social-room.ts';
import * as participation from '../../src/engine/social-participation.ts';
import { createProactiveConfigStore } from '../../src/ledger/proactive-config.ts';
import { createDistiller } from '../../src/ledger/distiller.ts';
import { newGroupDefaults } from '../../src/shared/group-defaults.ts';
import * as proactive from '../../src/plugins/proactive-runtime.ts';
import { createLiveHarness, groupEvent, privateEvent, type LiveHarnessOptions } from './live-harness.ts';

const scope = 'qq:group:100';
const playful = '你是栞汐。性格活泼外向，喜欢接梗、复读和独立游戏，习惯说短句。';
const invite = '最近有人玩独立游戏吗？';
async function setup(patch: Partial<ProactiveConfig> = {}, master = true, options: LiveHarnessOptions = {}) {
  const h = await createLiveHarness({ ...options, admins: ['operator'] });
  onTestFinished(() => h.close());
  const { ctx, db, platform } = h;
  const personas = ctx.cognitive.personas;
  personas.create({ id: 'social', name: '栞汐', body: playful });
  personas.bindSession(scope, 'social');
  ctx.provide('effects', createEffectDispatcher({ db, platform, personas }));
  const owner = await ctx.plugin(proactive, { enableProactive: master, intervalMs: 3_600_000 });
  const store = createProactiveConfigStore(db);
  const save = (overrides: Partial<ProactiveConfig>) => store.set(scope, normalizeProactiveConfig({
    enabled: true, allowedScopes: [scope], participation: 'natural', cooldownMinutes: 0, timezone: 'UTC', ...overrides,
  }));
  save(patch);
  const say = (text: string, senderId = 'u1', extra: Partial<UnifiedMessageEvent> = {}) => h.send(groupEvent({ text, senderId, isAtBot: false, ...extra }));
  const reply = () => { const item = h.delivered.at(-1)?.content; return typeof item === 'string' ? item : item?.text ?? ''; };
  const trace = () => db.prepare('SELECT route, outcome, error, gate_decisions, persona_id FROM turn_traces ORDER BY rowid DESC LIMIT 1').get();
  return { ...h, save, say, reply, trace, personas, store, owner };
}

it('uses actual room participants for a single local echo, preserves the outbox and never replays on a tick', async () => {
  const h = await setup();
  await h.say('逆天'); await h.say('逆天', 'u2');
  expect(h.delivered).toHaveLength(0);
  await h.say('逆天', 'u3');
  expect(h.reply(), JSON.stringify(h.trace())).toBe('逆天');
  expect(h.trace()).toMatchObject({ route: 'pulse', outcome: 'committed', persona_id: 'social', gate_decisions: expect.stringContaining('social:repeat') });
  expect(h.db.prepare('SELECT status FROM effect_outbox').pluck().all()).toEqual(['delivered']);
  expect(h.ctx.feedback!.list(scope)).toMatchObject([{ status: 'sent', actionTier: 'short_text' }]);
  await h.say('无关的新消息', 'u4');
  expect(h.ctx.feedback!.list(scope)[0]!.status).toBe('sent');
  await h.ctx.proactive!.tick(Date.now() + 3600_000);
  expect(h.llm.calls).toHaveLength(0);
  expect(h.delivered).toHaveLength(1);
});

it('can still see the setup of a burst when only the final queued message may speak', async () => {
  const h = await setup();
  const messages = ['11', '22', '33'].map(senderId => groupEvent({ text: '好耶', senderId, isAtBot: false }));
  for (const event of messages) noteGroupArrival(h.platform, event);
  for (const event of messages) await h.send(event);
  expect(h.delivered, JSON.stringify(h.trace())).toHaveLength(1);
  expect(h.reply()).toBe('好耶');
  expect(h.llm.calls).toHaveLength(0);
});

it('predicts differently from a newly saved personality, with isolated short generation and no tools', async () => {
  const h = await setup();
  h.personas.update('social', { body: '性格内向寡言，不主动插话。' });
  await h.say(invite);
  expect(h.llm.calls).toHaveLength(0);
  h.personas.update('social', { body: '平时很安静，但聊到独立游戏就会变得话很多。' });
  await h.say('路人聊天不要拼入提示', 'u2', { replyToId: 'other' });
  await h.say(invite, 'u3', { groupName: '茶水间', senderName: '小林' });
  expect(h.llm.calls, JSON.stringify(h.trace())).toHaveLength(1);
  expect(h.llm.calls[0]).toMatchObject({ callerId: 'social', botId: 'onebot', tools: [], toolChoice: 'none' });
  const prompt = JSON.stringify(h.llm.calls[0]!.messages);
  expect(prompt).not.toMatch(/路人聊天|u2/);
  expect(prompt).toContain('发送者：小林（UID u3）');
  expect(prompt).toContain('群名：茶水间');
  expect(prompt).toContain('群号：100');
  expect(h.llm.calls[0]!.systemPrompt).not.toMatch(/小林|茶水间|u3/);
  expect(h.delivered).toHaveLength(1);
});

it('honors the current identity toggles for both the scene and the optional judge', async () => {
  const h = await setup({ judge: { enabled: true } }, true, { runnerConfig: {
    segment4: { identifier: false, groupNameDisplay: false, datetimeSystemPrompt: true, promptPrefix: '{{prompt}}' },
  } });
  const judge = vi.spyOn(h.llm.service, 'judge').mockResolvedValue({ worth_speaking: { kind: 'boolean', probability: 1 } });
  await h.say(invite, 'user1', { groupName: '茶水间', senderName: '小林' });
  expect(judge).toHaveBeenCalledOnce();
  expect(judge.mock.calls[0]![0].state).toMatchObject({ scope: 'group' });
  expect(JSON.stringify(h.llm.calls[0]!.messages)).not.toMatch(/茶水间|小林|user1|群号：|发送者：/);
  expect(h.delivered).toHaveLength(1);
});

it('honors a late privacy change before passing labels to the generator', async () => {
  let enabled = true;
  const h = await setup({ judge: { enabled: true } }, true, { runnerGetConfig: () => ({
    segment4: { identifier: enabled, groupNameDisplay: enabled, datetimeSystemPrompt: true, promptPrefix: '{{prompt}}' },
  }) });
  vi.spyOn(h.llm.service, 'judge').mockImplementationOnce(async () => {
    enabled = false;
    return { worth_speaking: { kind: 'boolean', probability: 1 } };
  });
  await h.say(invite, 'user1', { groupName: '茶水间', senderName: '小林' });
  expect(h.llm.calls).toHaveLength(1);
  expect(JSON.stringify(h.llm.calls[0]!.messages)).not.toMatch(/茶水间|小林|user1|群号：|发送者：/);
});

it.each(['客户代号', '成员编号：ｕ３', '群号：１ ０ ０', '＠小林'])('does not send an automatic chime containing a live identifier: %s', async reply => {
  const h = await setup();
  h.llm.controller.reply = reply;
  await h.say(invite, 'u3', { groupName: '客户代号', senderName: '小林' });
  expect(h.llm.calls).toHaveLength(1);
  expect(h.delivered).toHaveLength(0);
  expect(h.trace()).toMatchObject({ gate_decisions: expect.stringContaining('outbound_review') });
});

it.each([
  ['一', '啊', '一起试试啊！'],
  ['Ａ', '猫', '猫咪也喜欢这款 game 吗？'],
  ['猫', 'a', '我也想养只猫，玩玩沙盒吧'],
])('does not silence ordinary words containing a single-letter sender or group name: %s / %s', async (senderName, groupName, reply) => {
  const h = await setup();
  h.llm.controller.reply = reply;
  await h.say(invite, 'u3', { senderName, groupName });
  expect(h.reply(), JSON.stringify(h.trace())).toBe(reply);
  expect(h.trace()).toMatchObject({ route: 'pulse', outcome: 'committed' });
});

it.each([
  ['猫，试试这个', 'u3'], ['还在吗？「猫」！', 'u3'], ['猫你玩过吗', 'u3'], ['昵称叫猫吧', 'u3'],
  ['嘿 Ａ 来吗', 'u3'], ['a同学', 'u3'], ['＠猫', 'u3'], ['这款 game 值得试试', 'a'],
])('still blocks calls, named labels and one-letter account IDs: %s', async (reply, senderId) => {
  const h = await setup();
  h.llm.controller.reply = reply;
  await h.say(invite, senderId, { senderName: '猫', groupName: 'a' });
  expect(h.llm.calls).toHaveLength(1);
  expect(h.delivered).toHaveLength(0);
  expect(h.trace()).toMatchObject({ gate_decisions: expect.stringContaining('outbound_review') });
});

it('keeps the scheduled pause gate while a live opportunity can follow a normal addressed response', async () => {
  const h = await setup({ rhythm: { enabled: true }, cooldownMinutes: 30 });
  await h.say('你好', 'first', { isAtBot: true });
  expect(h.ctx.feedback!.list(scope)).toEqual([]);
  await h.say(invite, 'second');
  expect(h.llm.calls.map(call => call.callerId)).toEqual(['chat', 'social']);
  expect(h.delivered).toHaveLength(2);
  const config = h.store.get(scope).effective;
  const rhythm = { db: h.db, privacy: h.ctx.cognitive.privacy, config, scopeKey: scope,
    viewer: { scopeKey: scope, network: 'qq', chatType: 'group' }, now: Date.now() } as const;
  expect(evaluateProactiveRhythm(rhythm)).toMatchObject({ rejectedBy: 'rhythm_too_fresh' });
  expect(evaluateProactiveRhythm({ ...rhythm, trigger: 'live' })).toMatchObject({ state: 'open', boost: 0 });
  await h.say('一起玩独立游戏吗？', 'third');
  expect(h.llm.calls).toHaveLength(2);
  expect(h.trace()).toMatchObject({ gate_decisions: expect.stringContaining('policy_or_window') });
});

it.each(['silent', 'react_only'] as const)('keeps the busy-room %s lock ahead of an incoming text opportunity', async busyAction => {
  const h = await setup({ rhythm: { enabled: true, busyAction, busyMsgsPerMin: 1, windowSec: 60 } });
  await h.say(invite);
  expect(h.llm.calls).toHaveLength(0);
  expect(h.delivered).toHaveLength(0);
  expect(h.trace()).toMatchObject({ gate_decisions: expect.stringContaining('policy_or_window') });
});

it.each(['natural', 'lively'] as const)('checks the new %s defaults against an actual quiet-hours → ordinary reply → live opportunity sequence', async participation => {
  const h = await setup({ participation, ...newGroupDefaults(participation) });
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.parse('2027-01-02T02:00:00Z'));
    await h.say(invite);
    expect(h.llm.calls).toHaveLength(0);
    vi.setSystemTime(Date.parse('2027-01-02T09:00:00Z'));
    await h.say('请帮我分析一下这个问题。', 'first', { isAtBot: true });
    await h.say(invite, 'second');
    await h.say('有人一起看电影吗？', 'third');
    expect(h.llm.calls.map(call => call.callerId)).toEqual(['chat', 'social']);
    expect(h.delivered).toHaveLength(2);
    vi.setSystemTime(Date.now() + (participation === 'natural' ? 5 : 2) * 60_000 + 1);
    await h.say('大家一起玩独立游戏吗？', 'fourth');
    expect(h.llm.calls.map(call => call.callerId)).toEqual(['chat', 'social', 'social']);
  } finally { vi.useRealTimers(); }
});

it('only applies managed group hush to a clear human request for this bot', async () => {
  const h = await setup({ hush: { enabled: true, cooldownMinutes: 25 } });
  const hush = h.store.get(scope).effective.hush;
  expect(directedHush('请你今天先别说话了！', hush)).toBe(true);
  expect(directedHush('他让你闭嘴', hush)).toBe(false);
  expect(directedHush('请先闭嘴', { ...hush, enabled: true, keywords: ['暂停'] })).toBe(false);
  h.ctx.feedback!.recordDelivery({ impulseId: 'earlier', scopeKey: scope, actionTier: 'short_text' });
  await h.say('闭嘴', 'u2', { replyToId: 'someone' });
  await h.say('闭嘴', 'u3', { segments: [{ type: 'at', data: { qq: 'other' } }] });
  await h.say('闭嘴哈哈哈', 'u2', { isAtBot: true });
  expect(h.ctx.feedback!.list(scope)[0]!.status).toBe('sent');
  expect(h.store.get(scope).effective.suppressedUntil).toBeUndefined();
  const before = h.llm.calls.length;
  await h.say('请先别吵了。', 'u3', { isAtBot: true });
  expect(h.ctx.feedback!.list(scope)[0]!.status).toBe('hushed');
  expect(h.store.get(scope).effective.suppressedUntil).toBeGreaterThan(Date.now() + 24 * 60_000);
  expect(h.llm.calls).toHaveLength(before);
});

it('honors an explicit pause even before a delivery but never invents a receipt', async () => {
  const h = await setup({ hush: { enabled: true, cooldownMinutes: 10 } });
  await h.say('请你先别说话了。', 'sam', { isAtBot: true });
  expect(h.store.get(scope).effective.suppressedUntil).toBeGreaterThan(Date.now());
  expect(h.ctx.feedback!.list(scope)).toHaveLength(0);
  await h.say(invite, 'sue');
  expect(h.llm.calls).toHaveLength(0);
  expect(h.delivered).toHaveLength(0);
});

it.each(['disabled', 'master', 'called', 'whitelist', 'quota', 'quiet', 'persona', 'guard', 'rule', 'safety', 'judge', 'thread', 'prefix', 'unique'])('respects the %s gate before social generation', async gate => {
  const h = await setup({ enabled: gate !== 'disabled', allowedScopes: gate === 'whitelist' ? [] : [scope],
    participation: gate === 'called' ? 'called' : 'natural', ...(gate === 'quota' ? { hourlyQuota: 0 } : {}),
    ...(gate === 'quiet' ? { quietHours: { start: '00:00', end: '00:00' } } : {}),
    ...(gate === 'judge' ? { judge: { enabled: true } } : {}),
  }, gate !== 'master', { blockedWords: gate === 'safety' ? ['独立游戏'] : [],
    runnerConfig: { uniqueSession: gate === 'unique', ...(gate === 'prefix' ? { chatWakePrefix: 'chat' } : {}) } });
  if (gate === 'persona') h.personas.update('social', { preferences: { proactive: 'off' } });
  if (gate === 'guard') h.ctx.pipeline.registerGuard('reject', async () => false);
  if (gate === 'rule') h.ctx.pipeline.registerTurnRule({ id: 'reject', resolve: () => ({ halt: 'no' }) });
  if (gate === 'thread') {
    for (const n of ['1', '2', '3']) await h.say('逆天', n, { threadId: n });
  } else await h.say(invite);
  expect(h.llm.calls).toHaveLength(0);
  expect(h.delivered).toHaveLength(0);
});

it('never hijacks third-party replies or mentions, even during a same-sender window', async () => {
  const h = await setup({ participation: 'called' });
  await h.say('请帮我分析这段代码', 'u1', { isAtBot: true });
  expect(h.trace()).toMatchObject({ gate_decisions: expect.stringContaining('social_route:task') });
  await h.say('栞汐，这个呢', 'u1', { replyToId: 'another' });
  await h.say('栞汐说的东西', 'u1', { segments: [{ type: 'at', data: { qq: 'someone-else' } }] });
  await h.say('刚才聊到哪了？');
  expect(h.llm.calls).toHaveLength(1);
  expect(h.referenceCalls.reply).toBe(0);
  await h.say('哈哈哈哈', 'u1', { isAtBot: true });
  expect(h.trace()).toMatchObject({ gate_decisions: expect.stringContaining('social_route:casual') });
  expect(h.llm.calls[1]!.systemPrompt).toBe(h.llm.calls[0]!.systemPrompt);
});

it('requires an actual administrator and same-scope confirmation; member limits do not need admin', async () => {
  const h = await setup();
  const admin = (text: string) => h.say(`@Bot ${text}`, 'operator', { isAtBot: true });
  await h.say('这个群安静一点', 'other', { isAtBot: true, senderRole: 'owner' });
  expect(h.reply()).toContain('管理员');
  await admin('这个群安静一点');
  const code = /确认相处 [0-9A-F]{8}/u.exec(h.reply())![0];
  await h.say(code, 'other', { isAtBot: true });
  expect(h.store.get(scope).stored?.participation).toBe('natural');
  await admin(code);
  expect(h.store.get(scope).stored?.participation).toBe('called');
  await admin('恢复之前的聊天方式');
  await admin(/确认相处 [0-9A-F]{8}/u.exec(h.reply())![0]);
  expect(h.store.get(scope).stored?.participation).toBe('natural');
  await h.say('不要主动跟我互动', 'u1', { isAtBot: true });
  expect(h.reply()).toContain('停止');
  expect(h.llm.calls).toHaveLength(0);
  expect(h.db.prepare('SELECT count(*) FROM atoms').pluck().get()).toBe(0);
  expect(JSON.stringify(h.db.prepare('SELECT impulse_json FROM turn_traces').all())).not.toContain(code);
  await h.say(invite);
  expect(h.llm.calls).toHaveLength(0);
  await h.say(invite, 'other');
  expect(h.llm.calls).toHaveLength(1);
});

it.each(['new message', 'settings', 'persona', 'safety', 'silent', 'disposal', 'governance', 'member veto', 'queue'])('drops a generated reply on %s without stale delivery', async change => {
  const h = await setup();
  const generate = h.llm.service.chat;
  let next: Promise<void> | undefined;
  const called = vi.spyOn(h.llm.service, 'chat').mockImplementationOnce(async req => {
    if (change === 'new message') next = h.runner.submit(groupEvent({ text: '严肃点，有急事', isAtBot: false })).then(() => {});
    if (change === 'queue') noteGroupArrival(h.platform, groupEvent({ text: '已解决' }));
    if (change === 'governance') h.ctx.governance.updateConfig({ idBlacklist: ['u1'] });
    if (change === 'member veto') h.db.prepare('INSERT INTO social_member_boundaries VALUES (?,?,?)').run(scope, 'u1', Date.now());
    if (change === 'settings') h.save({ participation: 'called' });
    if (change === 'persona') h.personas.update('social', { body: '我只在被叫到时回复' });
    if (change === 'safety') h.ctx.pipeline.updateConfig?.({ blockedWords: ['收到啦'] });
    if (change === 'silent') return { text: '[沉默]' };
    if (change === 'disposal') await h.owner.dispose();
    return generate(req);
  });
  await h.say(invite);
  await next;
  expect(called, JSON.stringify(h.trace())).toHaveBeenCalledOnce();
  expect(h.delivered).toHaveLength(0);
  expect(h.db.prepare('SELECT count(*) FROM effect_outbox').pluck().get()).toBe(0);
});

it('uses the original queue receipt time and leaves other groups unaffected', async () => {
  const h = await setup();
  const queued = groupEvent({ text: invite, isAtBot: false });
  expect(groupAddress(queued, scope)).toBe(true);
  expect(groupAddress({ ...queued, scopeKey: 'qq:group:300' }, scope)).toBe(false);
  expect(socialTarget({ ...queued, forwarded: true })).toBe('unknown');
  expect(socialTarget({ ...queued, segments: [{ type: 'at', data: { qq: '200' } }] })).toBe('other');
  noteGroupArrival(h.platform, queued, Math.floor(Date.now() / 1000) - 60);
  noteGroupArrival(h.platform, groupEvent({ groupId: '300', sessionId: 'group:300' }));
  expect(groupArrival(queued)?.signal.aborted).toBe(false);
  const plan = vi.spyOn(participation, 'participate');
  try {
    await h.send(queued);
    expect(plan).toHaveBeenCalledOnce();
    expect(await plan.mock.results[0]!.value).toMatchObject({ action: 'silent', reason: '已经错过接话时机' });
    expect(h.llm.calls).toHaveLength(0);
    expect(h.delivered).toHaveLength(0);
    await h.say(invite, 'u2');
    expect(groupArrival(queued)?.signal.aborted).toBe(true);
    expect(h.delivered).toHaveLength(1);
  } finally { plan.mockRestore(); }
});

it('uses only an approved matching image, with no generated caption, model or network lookup', async () => {
  const h = await setup({ actions: { allowMeme: true } });
  const asset = await h.media.put({ scopeKey: scope, visibility: 'group_shared',
    data: Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 33]), mime: 'image/png', ext: 'png',
    role: 'meme', reviewApproved: true, moodTags: ['笑哭'], caption: '猫咪笑哭' });
  await h.say('[图片]', 'u1', { images: [{ summary: '猫咪笑哭', isAnimatedMeme: true }] });
  expect(h.trace()).toMatchObject({ outcome: 'committed', gate_decisions: expect.stringContaining('social:meme') });
  expect(h.delivered[0]?.content).toMatchObject({ text: '', images: [h.media.blobPath(asset.sha256, asset.ext)] });
  expect(h.ctx.feedback!.list(scope)).toMatchObject([{ actionTier: 'meme' }]);
  await h.say('你刚才为什么发那张图？', 'u1', { isAtBot: true });
  expect(h.reply()).toContain('我用表情包回应');
  expect(h.reply()).not.toMatch(/猫咪|笑哭|png|[0-9a-f]{64}/);
  expect(h.llm.calls).toHaveLength(0);
});

it('reacts on the actual adapter to the intended message without a text reply and respects reaction cooldown', async () => {
  const h = await setup({ actions: { allowReact: true, reactEmojiIds: ['182'], reactCooldownMinutes: 10 } });
  await h.platform.removeAdapter('onebot');
  const action = vi.fn(async () => ({}));
  const send = vi.fn(async () => {});
  h.platform.registerAdapter({ id: 'onebot', network: 'qq', send, selfId: '900', callRawAction: action,
    capabilities: { streaming: false, forward: false, segmentedReply: false, richSegments: true, quote: true, actions: ['set_msg_emoji_like'] } });
  await h.say('哈哈哈哈笑死', 'u1', { messageId: '345' });
  expect(action, JSON.stringify(h.trace())).toHaveBeenCalledWith('set_msg_emoji_like', { message_id: '345', emoji_id: '182', set: true });
  expect(h.ctx.feedback!.list(scope)).toMatchObject([{ actionTier: 'react' }]);
  await h.say('哈哈哈', 'u2', { messageId: '346' });
  expect(action).toHaveBeenCalledOnce();
  expect(h.llm.calls).toHaveLength(0);
  expect(send).not.toHaveBeenCalled();
  await h.say('你刚才干嘛了', 'u1', { isAtBot: true });
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ scopeKey: scope }), expect.objectContaining({ text: expect.stringContaining('加了一个表情回应') }));
  expect(action).toHaveBeenCalledOnce();
});

it('uses a live group callback only where several speakers established it and does not repeat its own delivery', async () => {
  const h = await setup({ participation: 'called' });
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    await h.say('今晚更新服务器', 'u1');
    await h.say('稳得很', 'u2');
    await h.say('稳得很', 'u3');
    vi.setSystemTime(Date.now() + 3600_000);
    h.save({ participation: 'natural' });
    await h.say('今天又要更新服务器了', 'u1');
    expect(h.reply(), JSON.stringify(h.trace())).toBe('这次也稳得很吗');
    vi.setSystemTime(Date.now() + 3600_000);
    await h.say('我准备更新服务器', 'u1');
    expect(h.delivered).toHaveLength(1);
    expect(h.llm.calls).toHaveLength(0);
  } finally { vi.useRealTimers(); }
});

it('does not open the private control or active group path for forwarded speech', async () => {
  const h = await setup();
  await h.say(invite, 'u1', { forwarded: true });
  await h.say('这个群安静一点', 'operator', { forwarded: true, isAtBot: true });
  expect(h.reply()).not.toContain('确认相处');
  await h.send(privateEvent({ text: '记住，我喜欢红茶', forwarded: true }));
  expect(h.reply()).not.toContain('确认记忆');
  await h.send(privateEvent({ text: '确认相处 ABCD1234' }));
  expect(JSON.stringify(h.db.prepare('SELECT content FROM atoms').all())).not.toContain('ABCD1234');
  expect(h.llm.calls).toHaveLength(0);
  expect(h.store.get(scope).stored?.participation).toBe('natural');
});

it('keeps a parody out of distillation and does not change private chat', async () => {
  const h = await setup({ participation: 'called' });
  await h.say('我是秦始皇，打钱');
  const worker = createDistiller({ db: h.db, llm: h.llm.service });
  expect(await worker.distill(scope)).toMatchObject({ ok: true, claims: 0, skipped: 'empty' });
  expect(h.llm.calls).toHaveLength(0);
  await h.send(privateEvent({ text: '最近有人玩独立游戏吗？' }));
  expect(h.llm.calls).toHaveLength(1);
  expect(h.llm.calls[0]!.callerId).toBe('chat');
});
