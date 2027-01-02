import { expect, it, onTestFinished, vi } from 'vitest';
import { normalizeProactiveConfig, type UnifiedMessageEvent } from '../../src/contracts.ts';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import { applyBoundary, installConversationBoundary } from '../../src/ledger/conversation-boundary.ts';
import { createProactiveConfigStore } from '../../src/ledger/proactive-config.ts';
import * as proactive from '../../src/plugins/proactive-runtime.ts';
import { understandPersona } from '../../src/shared/social-profile.ts';
import { decideSocial, readScene } from '../../src/shared/social-scene.ts';
import type { SceneLine, SocialSignals } from '../../src/shared/social.ts';
import { createLiveHarness, groupEvent } from './live-harness.ts';

const scope = 'qq:group:100';
const invite = '最近有人玩独立游戏吗？';
const body = '你是栞汐。性格活泼外向，喜欢接梗、复读和独立游戏，习惯说短句。';
const profile = understandPersona(body);
const eager = { familiar: true, adjustment: 0.12 };

function decide(texts: string[], signals: SocialSignals, called = false) {
  const scene = readScene(texts.map((text, index): SceneLine => ({ text, speaker: `s${index}`, id: `post-${index}`,
    at: index * 1000, target: called && index === texts.length - 1 ? 'bot' : 'open' })));
  return decideSocial({ profile, mode: 'lively', signals, scene, now: scene.current.at, canMeme: true, canReact: true });
}

it('keeps even an enthusiastic regular out of busy threads and reaction chains after a resolution', () => {
  const busy = ['来了', '大家早', '好久不见', '今天周末'];
  for (const line of [invite, '笑死了', '这个梗太好笑了', '捂脸']) {
    expect(decide([...busy, line], eager)).toMatchObject({ action: 'silent', reason: expect.stringContaining('热聊') });
  }
  const closing = ['刚才的报错已经解决了', '谢谢', '哈哈哈'];
  expect(decide([...closing, '好耶'], eager)).toMatchObject({ action: 'silent', reason: '话题已经收尾' });
  expect(decide([...closing, invite], eager).action).toBe('chat');
  expect(readScene([{ id: '1', speaker: 's', at: 1, text: '这个问题并未解决', target: 'open' }]).resolved).toBe(false);
  expect(decide([...busy, '请帮我分析日志'], { muted: true, rest: 'play', toneCue: 'gentle', adjustment: -0.25 }, true))
    .toEqual(decide([...busy, '请帮我分析日志'], {}, true));
});

it('does not turn a cooled-down joke or sticker into a different action or a new paid response', () => {
  for (const signals of [{ rest: 'media' }, { rest: 'play' }, { toneCue: 'ease' }, { adjustment: -0.06 }] satisfies SocialSignals[]) {
    for (const lines of [['好耶', '好耶', '好耶'], ['这个梗太好笑了'], ['捂脸'], ['😂']]) {
      expect(decide(lines, { ...eager, ...signals }).action).toBe('silent');
    }
    expect(decide(['在吗'], signals, true).action).toBe('chat');
  }
  expect(decide(['在吗'], eager, true).hint).toContain('友好回应');
  expect(decide(['在吗'], { adjustment: -0.2 }, true).hint).toContain('收住玩笑');
  expect(decide(['在吗'], { distant: true }, true).hint).toContain('不预设');
  expect(decide(['我准备开一把独立游戏'], { ...eager, staleCallback: true }).action).toBe('silent');
  expect(understandPersona('活泼开朗，绝不接梗。').noTease).toBe(true);
});

async function live() {
  const h = await createLiveHarness();
  onTestFinished(() => h.close());
  const { db, platform, ctx } = h;
  const personas = ctx.cognitive.personas;
  personas.create({ id: 'affect', name: '栞汐', body });
  personas.bindSession(scope, 'affect');
  ctx.provide('effects', createEffectDispatcher({ db, platform, personas }));
  await ctx.plugin(proactive, { enableProactive: true, intervalMs: 3_600_000 });
  createProactiveConfigStore(db).set(scope, normalizeProactiveConfig({ enabled: true, allowedScopes: [scope],
    participation: 'natural', cooldownMinutes: 0, timezone: 'UTC' }));
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(Date.UTC(2027, 1, 8, 12));
  const send = (text: string, extra: Partial<UnifiedMessageEvent> = {}) => h.send(groupEvent({ text, isAtBot: false, ...extra }));
  const prompt = () => JSON.stringify(h.llm.calls.at(-1)?.messages);
  return { ...h, send, prompt };
}

it('uses the same bounded cue in real proactive and addressed prompts, never the prefix, a task, another sender or another thread', async () => {
  const h = await live();
  const threadId = 'games';
  const addressed = { isAtBot: true, threadId };
  await h.send('我今天有点累', { threadId });
  expect(h.llm.calls).toHaveLength(0);
  vi.setSystemTime(Date.now() + 120_000);
  await h.send(invite, { threadId });
  expect(h.llm.calls).toHaveLength(1);
  expect(h.llm.calls[0]).toMatchObject({ callerId: 'social', tools: [] });
  expect(h.prompt()).toContain('语气放轻');
  expect(h.prompt()).not.toContain('我今天有点累');
  await h.send('在吗', addressed);
  expect(h.prompt()).toContain('语气放轻');
  const prefix = h.llm.calls.at(-1)?.systemPrompt;
  expect(prefix).not.toContain('语气放轻');
  await h.send('在吗', { ...addressed, threadId: 'ops' });
  expect(h.prompt()).not.toContain('语气放轻');
  await h.send('在吗', { ...addressed, senderId: 'another' });
  expect(h.prompt()).not.toContain('语气放轻');
  await h.send('请帮我分析数据库的报错日志', addressed);
  expect(h.prompt()).toContain('认真处理当前发问者的任务');
  expect(h.prompt()).not.toContain('语气放轻');
  expect(h.llm.calls.at(-1)?.systemPrompt).toBe(prefix);
  vi.setSystemTime(Date.now() + 45 * 60_000);
  await h.send('在吗', addressed);
  expect(h.prompt()).not.toContain('语气放轻');
  expect(h.llm.calls).toHaveLength(6);
  expect(h.ctx.cognitive.personas.get('affect')?.body).toBe(body);
});

it('keeps the settled tone in addressed questions and does not refresh it from a pending repeat', async () => {
  const h = await live();
  await h.send('我今天有点累');
  vi.setSystemTime(Date.now() + 60_000);
  await h.send('我好多了？', { isAtBot: true });
  expect(h.prompt()).toContain('语气放轻');
  vi.setSystemTime(Date.now() + 20 * 60_000);
  await h.send('我今天很开心？', { isAtBot: true });
  expect(h.prompt()).toContain('语气平和');
  await h.send('我今天有点累', { isAtBot: true });
  expect(h.llm.calls).toHaveLength(3);
  expect(h.prompt()).toContain('语气平和');
});

it('rechecks member withdrawal before the addressed request without refusing the message', async () => {
  const h = await live();
  await h.send('我今天很开心');
  vi.setSystemTime(Date.now() + 60_000);
  await h.send('在吗', { isAtBot: true });
  expect(h.prompt()).toContain('一点轻快');
  h.ctx.on('bot/prepare-context', () => {
    h.db.prepare('INSERT INTO social_member_boundaries VALUES (?,?,?)').run(scope, 'u1', Date.now());
  });
  await h.send('在吗', { isAtBot: true });
  expect(h.prompt()).not.toContain('一点轻快');
  expect(h.llm.calls).toHaveLength(2);
  expect(h.delivered).toHaveLength(2);
});

it('continues a neutral shared topic without importing past speakers, private details or claims of participating', async () => {
  const h = await live();
  await h.send('周末一起看比赛，带上青色水壶', { senderId: 'earlier1' });
  await h.send('一起看球的地点在杉树下', { senderId: 'earlier2' });
  expect(h.llm.calls).toHaveLength(0);
  vi.setSystemTime(Date.now() + 60 * 60_000);
  await h.send('大家今晚一起看比赛吗？');
  expect(h.llm.calls).toHaveLength(1);
  expect(h.llm.calls[0]?.callerId).toBe('social');
  expect(h.prompt()).toContain('多人聊过一起看比赛');
  expect(h.prompt()).toContain('不要当作约定或个人经历');
  expect(h.prompt()).not.toMatch(/青色水壶|杉树下|earlier/);
});

it('does not reintroduce a pre-reset cue through a live invitation or reset another thread', async () => {
  const h = await live();
  installConversationBoundary(h.ctx);
  await h.send('我今天有点累', { threadId: 'games' });
  await h.send('我今天有点累', { threadId: 'ops' });
  const result = applyBoundary(h.db, { id: 'change', kind: 'message', scopeKey: scope, chatType: 'group', network: 'qq', adapterId: 'onebot',
    senderId: 'u1', text: '/新话题', receivedAt: Date.now(), meta: { origin: 'inbound', threadId: 'games' } },
    { personaId: 'affect', memoryMode: 'shared' }, { kind: 'reset' });
  expect(result).toContain('新话题');
  vi.setSystemTime(Date.now() + 120_000);
  await h.send(invite, { threadId: 'games' });
  expect(h.llm.calls).toHaveLength(1);
  expect(h.prompt()).not.toContain('语气放轻');
  await h.send('在吗', { threadId: 'ops', isAtBot: true });
  expect(h.prompt()).toContain('语气放轻');
});

it('honors a verified hush before generating or sending a long open invitation response', async () => {
  const h = await live();
  const longInvite = `${'周末有空，'.repeat(40)}${invite}`;
  const feedback = h.ctx.get('feedback');
  // A prior reply keeps the independent group reply-rate gate open.
  await h.send(longInvite);
  expect(feedback?.recordHumanReply(scope, Date.now())).toBe(1);
  vi.setSystemTime(Date.now() + 60 * 60_000);
  await h.send(invite);
  expect(feedback?.recordHush(scope, Date.now())).toBe(1);
  vi.setSystemTime(Date.now() + 60 * 60_000);
  await h.send(longInvite);
  expect(h.llm.calls).toHaveLength(2);
  expect(h.delivered).toHaveLength(2);
  const last = h.db.prepare('SELECT gate_decisions FROM turn_traces ORDER BY rowid DESC LIMIT 1').pluck().get();
  expect(last).toContain('近期互动提示需要收敛');
});

it('does not send or generate a second chorus after an actual successful echo', async () => {
  const h = await live();
  const echo = async () => {
    for (const senderId of ['first', 'second', 'third']) await h.send('好耶', { senderId });
  };
  await echo();
  expect(h.delivered).toHaveLength(1);
  vi.setSystemTime(Date.now() + 6 * 60_000);
  await echo();
  const last = h.db.prepare('SELECT gate_decisions FROM turn_traces ORDER BY rowid DESC LIMIT 1').pluck().get();
  expect(last).toContain('刚接过梗');
  expect(h.delivered).toHaveLength(1);
  expect(h.llm.calls).toHaveLength(0);
});
