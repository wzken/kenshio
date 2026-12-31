import { afterEach, describe, expect, it } from 'vitest';
import { createLiveHarness, groupEvent, type LiveHarness } from './live-harness.ts';

/**
 * 活体闭环 2：人格与 4 段式前缀。
 * 断言的是真实发给 llm-router 的 `systemPrompt` / `messages`，不是内部变量。
 */
describe('LIVE 人格与前缀缓存', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function harness(): Promise<LiveHarness> {
    const created = await createLiveHarness();
    cleanups.push(() => created.close());
    return created;
  }

  it('carries the selected persona model and exact bot to the LLM without changing the persona prompt', async () => {
    const h = await harness();
    h.ctx.cognitive.personas.create({ id: 'primary', name: '默认', body: '默认人格' });
    const persona = h.ctx.cognitive.personas.create({ id: 'per-bot', name: '账号角色', body: '仅用于当前机器人' });
    h.ctx.cognitive.personas.bindSession('bot:qq', persona.id);
    h.ctx.cognitive.personas.update(persona.id, { preferences: { modelUid: 'test/one', fallbackUid: 'test/two' } });
    const input = groupEvent({ text: '请帮我规划今天的行程', messageId: 'pref-1' });
    await h.send(input);
    expect(h.llm.calls[0]).toMatchObject({ botId: input.platform, model: { uid: 'test/one', fallbackUid: 'test/two' } });
    expect(h.llm.calls[0]?.systemPrompt).not.toContain('test/two');
    expect(h.llm.calls[0]?.systemPrompt).toContain('仅用于当前机器人');
  });

  it('LIVE-02: systemPrompt 只含稳定前缀（人格），动态 s3/s4 只走 user 消息', async () => {
    const h = await harness();
    await h.send(groupEvent({ text: '第一句', messageId: 'm-p1' }));

    const call = h.llm.calls[0]!;
    const systemPrompt = String(call.systemPrompt ?? '');
    expect(systemPrompt).toContain('栞汐');
    expect(systemPrompt).toContain('### 稳态锚点');
    // 动态段绝不能进 system：否则会打碎前缀缓存/被严格网关拒收
    expect(systemPrompt).not.toContain('### 自动工作记忆');
    expect(systemPrompt).not.toContain('### 当前刺激');
    expect(systemPrompt).not.toContain('第一句');
    expect(systemPrompt).not.toContain('### 近期现场窗');
    expect(call.messages.every((message) => message.role !== 'system')).toBe(true);
    const user = call.messages.filter((message) => message.role === 'user');
    expect(user).toHaveLength(2);
    expect(String(user[0]!.content)).toContain('### 近期现场窗');
    expect(String(user[1]!.content)).toContain('第一句');
  });

  it('LIVE-02b: 序列化 prefix 稳定：无新原子时两轮 systemPrompt 逐字节相等；有历史时只追加', async () => {
    const h = await harness();
    // skipMemory 不落 atoms：同一人格/同一历史 → 前缀必须逐字节一致
    await h.send(groupEvent({ text: '临时一句', messageId: 'm-s1', skipMemory: true }));
    await h.send(groupEvent({ text: '临时两句', messageId: 'm-s2', skipMemory: true }));
    const first = String(h.llm.calls[0]!.systemPrompt ?? '');
    const second = String(h.llm.calls[1]!.systemPrompt ?? '');
    expect(second).toBe(first);

    // 正常落库后：S1 仍逐字节稳定，历史只追加到 S2 消息。
    await h.send(groupEvent({ text: '第三句', messageId: 'm-s3' }));
    await h.send(groupEvent({ text: '第四句', messageId: 'm-s4' }));
    const third = String(h.llm.calls[2]!.systemPrompt ?? '');
    const fourth = String(h.llm.calls[3]!.systemPrompt ?? '');
    expect(fourth).toBe(third);
    expect(String(h.llm.calls[3]!.messages[0]!.content)).toContain('第三句');
  });

  it('LIVE-02c: /人格 切换后，下一条消息的 systemPrompt 立即换成新人格', async () => {
    const h = await harness();
    // 首轮在人格表为空时幂等写入默认栞汐（可验证的初始状态）
    await h.send(groupEvent({ text: '切换前', messageId: 'm-p2' }));
    expect(String(h.llm.calls[0]!.systemPrompt)).toContain('栞汐');

    h.ctx.cognitive.personas.create({
      id: 'strict-bot', name: '严格助手', body: '你是一位只用一句话回答的严格助手。',
    });

    const replies: unknown[] = [];
    await h.send(groupEvent({
      text: '/人格 严格助手',
      messageId: 'm-p3',
      reply: async (content) => { replies.push(content); },
    }));
    expect(replies.join(' ')).toContain('已绑定人格');

    await h.send(groupEvent({ text: '切换后', messageId: 'm-p4' }));
    const switched = String(h.llm.calls[1]!.systemPrompt ?? '');
    expect(switched).toContain('严格助手');
    expect(switched).not.toContain('栞汐');
  });

  it('全局默认用于未绑定会话，并且让位于会话绑定和显式规则', async () => {
    const h = await harness();
    const { personas } = h.ctx.cognitive;
    personas.create({ id: 'kenshio', name: '栞汐', body: '旧角色提示词' });
    personas.create({ id: 'global', name: '全局角色', body: '全局角色提示词' });
    personas.create({ id: 'bound', name: '绑定角色', body: '绑定角色提示词' });
    personas.create({ id: 'explicit', name: '规则角色', body: '规则角色提示词' });
    personas.setDefault('global');

    await h.send(groupEvent({ messageId: 'default' }));
    expect(h.llm.calls.at(-1)?.systemPrompt).toContain('全局角色提示词');

    personas.bindSession('qq:group:100', 'bound');
    await h.send(groupEvent({ messageId: 'bound' }));
    expect(h.llm.calls.at(-1)?.systemPrompt).toContain('绑定角色提示词');

    const unregister = h.ctx.pipeline.registerTurnRule({ id: 'test-persona', resolve: () => ({ personaId: 'explicit' }) });
    await h.send(groupEvent({ messageId: 'explicit' }));
    expect(h.llm.calls.at(-1)?.systemPrompt).toContain('规则角色提示词');

    unregister();
    personas.unbindSession('qq:group:100', 'bound');
    await h.send(groupEvent({ messageId: 'unbound' }));
    expect(h.llm.calls.at(-1)?.systemPrompt).toContain('全局角色提示词');
  });
});
