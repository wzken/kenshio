import { afterEach, expect, it, vi } from 'vitest';
import type { TurnRunnerConfig } from '../../src/engine/turn-runner.ts';
import { atomRows, createLiveHarness, groupEvent, type LiveHarness, type LiveHarnessOptions } from './live-harness.ts';

const scope = 'qq:group:100';
const fixtures: LiveHarness[] = [];
async function setup(options?: LiveHarnessOptions) {
  const fixture = await createLiveHarness(options);
  fixtures.push(fixture);
  return fixture;
}
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

it('follows live group, bot and default persona bindings, but not over an explicit keyword or strict prefix', async () => {
  let live: TurnRunnerConfig = {};
  const h = await setup({ runnerGetConfig: () => live });
  const people = h.ctx.cognitive.personas;
  for (const [id, name] of [['global', '小星'], ['robot', '小月'], ['room', '小舟']] as const) people.create({ id, name, body: name });
  people.setDefault('global');
  people.bindSession('bot:qq', 'robot');
  people.bindSession(scope, 'room');
  let index = 0;
  const say = async (text: string, replies: number) => {
    await h.send(groupEvent({ senderId: `member-${index++}`, text, isAtBot: false }));
    expect(h.llm.calls, text).toHaveLength(replies);
  };
  await say('小月，在吗', 0);
  await say('小舟在吗', 1);
  people.update('room', { name: '白露' });
  await say('小舟，在吗', 1);
  await say('白露，早安', 2);
  people.unbindSession(scope, 'room');
  await say('小月，早安', 3);
  people.unbindSession('bot:qq', 'robot');
  await say('小星，早安', 4);
  live = { wakeWords: ['小灯'] };
  await say('小星，在吗', 4);
  await say('小灯，在吗', 5);
  live = { wakeWords: [], wakePrefixes: ['/'], chatWakePrefix: 'chat' };
  await say('小星，在吗', 5);
  await say('/chat 小星，在吗', 6);
});

it('does not infer a call from a forward, a reply to a member, or a pasted confirmation', async () => {
  const h = await setup();
  const call = { text: '栞汐，在吗', isAtBot: false };
  await h.send(groupEvent({ ...call, forwarded: true }));
  await h.send(groupEvent({ ...call, replyToId: 'someone-else' }));
  await h.send(groupEvent({ ...call, text: '栞汐，@小林 你看这个' }));
  await h.send(groupEvent({ ...call, text: '栞汐，确认相处 17AC3953' }));
  expect(h.llm.calls).toHaveLength(0);
  expect(JSON.stringify(atomRows(h.db))).not.toContain('17AC3953');
  expect(JSON.stringify(h.db.prepare('SELECT impulse_json FROM turn_traces').all())).not.toContain('17AC3953');
});

it('keeps silent waiting in its own topic across unrelated replies, then refuses cross-thread continuation', async () => {
  const h = await setup();
  await h.send(groupEvent({ text: '', threadId: 'a' }));
  await h.send(groupEvent({ text: '只是聊天', threadId: 'b', isAtBot: false }));
  await h.send(groupEvent({ text: '回群友', replyToId: 'other', threadId: 'a', isAtBot: false }));
  expect(h.delivered).toHaveLength(0);
  await h.send(groupEvent({ text: '接上文', threadId: 'a', isAtBot: false }));
  await h.send(groupEvent({ text: '另一话题', threadId: 'b', isAtBot: false }));
  expect(h.llm.calls).toHaveLength(1);
});

it('keeps broadcasts and thread boundaries out of a debounced request', async () => {
  const h = await setup({ actorDebounceMs: 20 });
  await Promise.all([
    h.send(groupEvent({ text: '广播不混入', mentionsAll: true, threadId: 'a' })),
    h.send(groupEvent({ text: '请回答我', threadId: 'a' })),
    h.send(groupEvent({ text: '另一个话题', threadId: 'b', isAtBot: false })),
  ]);
  expect(h.llm.calls).toHaveLength(1);
  const messages = JSON.stringify(h.llm.calls[0]?.messages);
  expect(messages).toContain('请回答我');
  expect(messages).not.toContain('广播不混入');
  expect(messages).not.toContain('另一个话题');
});

it('quotes structured tasks and speaker changes without repeated mentions, preserving opt-in @', async () => {
  let live: TurnRunnerConfig = {};
  const h = await setup({ runnerGetConfig: () => live });
  const ask = async (text: string, senderId = 'u1') => {
    await h.send(groupEvent({ text, senderId }));
    return h.delivered.at(-1)?.content;
  };
  expect(await ask('早安')).not.toHaveProperty('ats');
  expect(await ask('哈哈')).not.toHaveProperty('quote');
  expect(await ask('你好', 'u2')).toMatchObject({ quote: true });
  h.llm.controller.reply = '1. 打开设置。\n2. 修改后保存。';
  const answer = await ask('帮我写一个教程', 'u2');
  expect(answer).toMatchObject({ quote: true, text: h.llm.controller.reply });
  expect(answer).not.toHaveProperty('ats');
  expect(answer).not.toHaveProperty('segments');
  live = { replyWithMention: true };
  const mentioned = await ask('帮我改一下');
  expect(mentioned).toMatchObject({ ats: ['u1'] });
  expect(mentioned).not.toHaveProperty('quote');
});

it('keeps addressed chat usable with an invalid legacy proactive timezone', async () => {
  const h = await setup();
  const policy = JSON.stringify({ enabled: true, participation: 'called', allowedScopes: [scope], timezone: 'UTC+8' });
  h.db.prepare('INSERT INTO proactive_config (scope_key, config_json, updated_at) VALUES (?,?,?)').run(scope, policy, Date.now());
  await h.send(groupEvent({ text: '有人在吗', isAtBot: false }));
  expect(h.llm.calls).toHaveLength(0);
  await h.send(groupEvent({ text: '你好' }));
  expect(h.delivered).toHaveLength(1);
});

it('allows a preview with a verified empty list and stops on live word-list installation', async () => {
  const h = await setup();
  const onProgress = vi.fn();
  h.llm.controller.reply = '普通内容和禁止内容';
  const original = h.llm.service.chat.bind(h.llm.service);
  vi.spyOn(h.llm.service, 'chat').mockImplementation(async request => {
    request.onDelta?.({ text: '普通内容' });
    h.ctx.pipeline.updateConfig!({ blockedWords: ['禁止内容'], safetyReplyText: '安全拦截' });
    request.onDelta?.({ text: '禁止内容' });
    return original(request);
  });
  await h.send(groupEvent({ text: '请回答', onProgress }));
  expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ kind: 'delta', text: '普通内容' }));
  expect(JSON.stringify(onProgress.mock.calls)).not.toContain('禁止内容');
  expect(h.delivered.at(-1)?.content).toMatchObject({ text: '安全拦截' });
});
