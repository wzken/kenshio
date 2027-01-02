import { describe, expect, it, onTestFinished, vi } from 'vitest';
import * as cron from '../../plugins/ext-cron/index.ts';
import * as kb from '../../plugins/ext-knowledge-base.ts';
import { normalizeProactiveConfig, type ChatRequest, type UnifiedMessageEvent, type WebuiService } from '../../src/contracts.ts';
import { turnContextHint } from '../../src/engine/contracts.ts';
import { createProactiveConfigStore } from '../../src/ledger/proactive-config.ts';
import { readRecallPolicy, updateRecallPolicy } from '../../src/ledger/recall-policy.ts';
import { insertCoreBlock } from '../ledger/ledger-test-utils.ts';
import { atomRows, createLiveHarness, groupEvent, privateEvent, webchatEvent } from './live-harness.ts';

const personal = { scopeKey: 'qq:private:u1', visibility: 'private' } as const;
const group = 'qq:group:100';

function automatic(request: ChatRequest) {
  const message = request.messages.find(m => typeof m.content === 'string' && m.content.startsWith('### 自动工作记忆'));
  expect(message).toBeDefined();
  return String(message!.content).split('\n\n### 当前刺激')[0]!;
}

// Invoke registered handlers in-process; no server, timers triggering jobs, or real providers.
async function scheduledFixture() {
  const h = await createLiveHarness({ vector: true });
  onTestFinished(() => h.close());
  const routes = new Map<string, Parameters<WebuiService['registerRoute']>[3]>();
  const noop = () => () => {};
  h.ctx.provide('webui', {
    registerPage: noop, registerAction: noop, registerAuthHook: noop, isAuthDisabled: () => false, invalidateSessions() {},
    registerRoute(_plugin, method, path, handler) {
      routes.set(`${method} ${path}`, handler);
      return () => { routes.delete(`${method} ${path}`); };
    },
  } satisfies WebuiService);
  await h.ctx.plugin({ name: kb.name, inject: kb.inject.required, apply: kb.apply }, { injectMode: 'auto_slot' });
  await h.ctx.plugin({ name: cron.name, inject: cron.inject.required, apply: cron.apply }, { tickIntervalMs: 60_000 });
  const post = (path: string, body: Record<string, unknown>, id?: string) =>
    routes.get(`POST ${path}`)!({ body, params: id ? { id } : {} }, {});
  const base = await post('/bases', { name: '本地资料', visibility: 'public' }) as { id: number };
  const upload = await post('/upload', { baseId: base.id, content: '南岭徒步手册：知识库标记橙色登山杖' });
  expect(upload).toMatchObject({ ok: true });
  const add = (id: string, spec: Record<string, unknown>) => post('/jobs', {
    id, delayMinutes: 10, target: { platform: 'onebot', sessionId: 'private:u1' }, ...spec,
  });
  const run = (id: string) => post('/jobs/:id/run', { confirm: true }, id);
  return { ...h, add, run, post };
}

describe('scheduled Agent context', () => {
  it('skips implicit reads before embedding, still delivers once, and preserves real human input', async () => {
    const { ctx, llm, db, send, add, run, delivered } = await scheduledFixture();
    const text = '南岭徒步手册';
    ctx.cognitive.personas.create({ id: 'hike', name: '登山客', body: '认真回答。' });
    ctx.cognitive.personas.bindSession(personal.scopeKey, 'hike');
    ctx.cognitive.personas.addSelfMemory('hike', { content: '角色经历：银色帐篷' });
    insertCoreBlock(db, { ...personal, key: 'gear', label: '装备', content: '私人核心块：蓝色水壶' });
    ctx.cognitive.appendClaim({ ...personal, subjectKey: 'hike:bag', content: `${text}长期事实：红色背包` });
    ctx.cognitive.appendUtterance({ ...personal, authorId: 'u1', content: '近期私聊：绿色围巾', meta: { origin: 'inbound' } });
    const digest = vi.fn(() => '私人库存提示');
    ctx.on(turnContextHint, digest);
    const lookup = vi.spyOn(ctx.recall, 'recall');
    const encode = vi.spyOn(ctx.recall, 'queryEmbedding');
    const embed = vi.spyOn(llm.service, 'embed');
    expect(await add('hike', { action: 'agent', payload: text })).toMatchObject({ ok: true });
    const before = atomRows(db, personal.scopeKey);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await run('hike')).toMatchObject({ log: { ok: true } });
      const request = llm.calls[attempt]!;
      expect(request.callerId).toBe('ext-cron');
      expect(request.systemPrompt).toContain('认真回答');
      expect(request.systemPrompt).toBe(llm.calls[0]!.systemPrompt);
      expect(request.tools).toEqual(llm.calls[0]!.tools);
      expect(JSON.stringify(request.tools)).toContain('search_knowledge_base');
      expect(JSON.stringify(request.messages)).toContain(text);
      expect(JSON.stringify(request.messages)).toContain('时间：');
      expect(JSON.stringify(request)).not.toMatch(/距上条|私人核心块|近期私聊|长期事实|角色经历|私人库存提示|knowledge_base>|知识库标记/);
    }
    expect(delivered).toHaveLength(2);
    expect(atomRows(db, personal.scopeKey)).toEqual(before);
    expect(lookup).not.toHaveBeenCalled();
    expect(encode).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
    expect(digest).not.toHaveBeenCalled();

    await send(privateEvent({ text }));
    const human = llm.calls.at(-1)!;
    expect(human.systemPrompt).toContain('私人核心块');
    expect(JSON.stringify(human.messages)).toContain('近期私聊');
    for (const marker of ['长期事实', '角色经历', '知识库标记', '私人库存提示']) expect(automatic(human)).toContain(marker);
    expect(encode).toHaveBeenCalledOnce();
    await send(webchatEvent({ text, humanInput: true, skipMemory: true, callerId: 'ext-cron' }));
    expect(automatic(llm.calls.at(-1)!)).toContain('知识库标记');
    expect(encode).toHaveBeenCalledTimes(2);
    expect(embed).toHaveBeenCalled();
  });

  it('retains an explicitly selected KB tool, but not another private scope or a revoked tool', async () => {
    const { ctx, llm, add, run, delivered, post } = await scheduledFixture();
    const other = await post('/bases', { name: '其他会话', visibility: 'private', scopeKey: 'qq:private:u2' }) as { id: number };
    expect(await post('/upload', { baseId: other.id, content: '南岭徒步手册：其他会话专属登山杖' })).toMatchObject({ ok: true });
    const name = 'search_knowledge_base';
    const query = '南岭徒步手册';
    expect(await add('lookup', { action: 'agent', payload: `查知识库：${query}` })).toMatchObject({ ok: true });
    const embed = vi.spyOn(llm.service, 'embed');
    llm.controller.toolCallsQueue.push([{ id: 'explicit', name, args: { query, scopeKey: 'qq:private:u2' } }]);
    expect(await run('lookup')).toMatchObject({ log: { ok: true } });
    expect(automatic(llm.calls[0]!)).not.toContain('知识库标记');
    const evidence = llm.calls[1]!.messages.find(m => m.role === 'tool' && m.name === name);
    expect(evidence?.content).toContain('知识库标记');
    expect(evidence?.content).not.toContain('其他会话专属');
    for (const [request] of embed.mock.calls) expect(request.texts).toEqual([query]);
    expect(delivered).toHaveLength(1);

    ctx.pipeline.registerTurnRule({ id: 'revoke-kb', resolve: () => ({ allowedTools: [] }) });
    embed.mockClear();
    expect(await run('lookup')).toMatchObject({ log: { ok: true } });
    expect(llm.calls.at(-1)!.tools ?? []).toHaveLength(0);
    expect(JSON.stringify(llm.calls.at(-1)!.messages)).not.toContain('知识库标记');
    expect(embed).not.toHaveBeenCalled();
  });

  it('includes an explicitly authorized workflow source, never an incidental KB match or a second send', async () => {
    const { ctx, llm, add, run, delivered } = await scheduledFixture();
    const search = vi.fn(async () => '搜索「南岭」的结果：工作流专属资料');
    await ctx.plugin({ name: 'ext-research', apply(child) {
      child.pipeline.registerTool({ name: 'web_search', description: '查询资料', triggers: ['搜索一下'],
        scope: 'all', parameters: {}, execute: search });
    } });
    const embed = vi.spyOn(llm.service, 'embed');
    const workflow = { trigger: 'time', prompt: '南岭徒步手册', prefix: '简报：', search: { query: '南岭', retry: false } };
    expect(await add('brief', { workflow })).toMatchObject({ ok: true });
    expect(await run('brief')).toMatchObject({ log: { ok: true } });
    expect(search).toHaveBeenCalledOnce();
    expect(automatic(llm.calls[0]!)).toContain('工作流专属资料');
    expect(automatic(llm.calls[0]!)).not.toContain('知识库标记');
    expect(llm.calls[0]!.tools ?? []).toHaveLength(0);
    expect(delivered).toMatchObject([{ scopeKey: personal.scopeKey, content: { text: '简报：收到啦' } }]);
    ctx.pipeline.registerTurnRule({ id: 'deny', resolve: () => ({ allowedTools: [] }) });
    expect(await run('brief')).toMatchObject({ log: { ok: false } });
    expect(llm.calls).toHaveLength(1);
    expect(delivered).toHaveLength(1);
    expect(search).toHaveBeenCalledOnce();
    expect(embed).not.toHaveBeenCalled();
  });
});

describe('automatic recall budget and packed evidence', () => {
  async function lexicalFixture() {
    const h = await createLiveHarness();
    onTestFinished(() => h.close());
    // Keep the evidence set deterministic: no synthetic vector similarities.
    vi.spyOn(h.llm.service, 'embedProfile').mockReturnValue(undefined);
    return h;
  }

  it('only economizes standalone small talk, never a chosen or undone preset, independent persona or ambiguous question', async () => {
    const h = await lexicalFixture();
    const lookup = vi.spyOn(h.ctx.recall, 'recall');
    const text = '这杯咖啡真好喝';
    async function check(event: UnifiedMessageEvent, limit = 8, charBudget = 2000) {
      lookup.mockClear();
      await h.send(event);
      expect(lookup, event.text).toHaveBeenCalledOnce();
      expect(lookup.mock.calls[0]![0], event.text).toMatchObject({ limit, charBudget });
      return h.llm.calls.at(-1)!;
    }
    for (const bean of ['曼特宁', '蓝山', '瑰夏', '耶加雪菲', '肯尼亚', '巴西']) {
      h.ctx.cognitive.appendClaim({ ...personal, subjectKey: `beans:${bean}`, content: `咖啡档案：${bean}` });
    }
    const simple = await check(privateEvent({ text }), 4, 800);
    expect(automatic(simple).match(/咖啡档案/g)).toHaveLength(4);
    const question = await check(privateEvent({ text: '我现在喜欢哪种咖啡？' }));
    expect(automatic(question).match(/咖啡档案/g)).toHaveLength(6);
    expect(question.systemPrompt).toBe(simple.systemPrompt);
    expect(question.tools).toEqual(simple.tools);
    await check(privateEvent({ text, quoted: { text: '这是谁买的？' } }));
    await check(privateEvent({ text, forwarded: true }));
    await check(privateEvent({ text: '咖啡' }));
    await check(groupEvent({ text }), 4, 800);
    createProactiveConfigStore(h.db).set(group, normalizeProactiveConfig({ participation: 'called' }));
    for (const input of ['我是谁？', '帮我整理我的昵称和别名', '现在住在哪儿？', '上周提到的五件事分别是什么？']) {
      await check(groupEvent({ text: input }));
    }
    lookup.mockClear();
    for (const input of ['整理明天的安排', '请整理我们的计划', '帮我给小猫起个昵称']) {
      await h.send(groupEvent({ text: input }));
      expect(automatic(h.llm.calls.at(-1)!)).toContain('认真处理');
    }
    expect(lookup).not.toHaveBeenCalled();
    const { scopeKey } = personal;
    expect(readRecallPolicy(h.db, scopeKey).revision).toBe(0);
    expect(updateRecallPolicy(h.db, scopeKey, 0, 'balanced', null)?.revision).toBe(1);
    await check(privateEvent({ text }), 6, 1200);
    expect(updateRecallPolicy(h.db, scopeKey, 1, 'undo', null)?.revision).toBe(2);
    await check(privateEvent({ text }));
    h.ctx.cognitive.personas.create({ id: 'own', name: '独立', body: '独立回答', memoryMode: 'persona' });
    h.ctx.cognitive.personas.bindSession(group, 'own');
    await check(groupEvent({ text }));
  });

  it('packs five distinct turns from the requested native thread, without borrowing the same keyword from another thread', async () => {
    const h = await lexicalFixture();
    h.platform.registerAdapter({ id: 'telegram', network: 'telegram', async send() {},
      capabilities: { streaming: false, quote: true, forward: false, segmentedReply: false, richSegments: false, actions: [] } });
    createProactiveConfigStore(h.db).set('telegram:group:100', normalizeProactiveConfig({ participation: 'called' }));
    const send = (text: string, threadId = 'topic') => h.send(groupEvent({ platform: 'telegram', text, threadId }));
    const facts = ['集合地点西门', '领队是阿林', '午餐带饭团', '雨具用斗篷', '返程坐大巴'];
    for (const fact of facts) await send(`暮云远足安排：${fact}`);
    await send('暮云远足安排：集合地点北门', 'other');
    // No explicit “之前/回忆”: neither the ordinary question nor the summary
    // task should drop the fifth fact as a side effect of its route.
    for (const question of ['暮云远足安排有哪些？', '请整理我们定下的暮云远足安排']) {
      await send(question);
      const request = h.llm.calls.at(-1)!;
      for (const fact of facts) expect(automatic(request)).toContain(fact);
      expect(JSON.stringify(request.messages)).not.toContain('北门');
    }
  });

  it('uses the replacement, not a future plan or past statement, and abstains on a missing attribute', async () => {
    const h = await lexicalFixture();
    const { cognitive } = h.ctx;
    const item = { ...personal, subjectKey: 'hike:lead', anchors: ['暮云远足', '领队'] };
    const old = cognitive.appendClaim({ ...item, content: '暮云远足领队是阿林' });
    const ask = async (text: string) => {
      await h.send(privateEvent({ text }));
      return automatic(h.llm.calls.at(-1)!);
    };
    expect(await ask('暮云远足现在的领队是谁？')).toContain('阿林');
    cognitive.supersede({ ...item, targetAtomId: old.id, content: '暮云远足领队是小方' });
    cognitive.appendClaim({ ...item, subjectKey: 'hike:past', content: '暮云远足去年领队是小竹', meta: { temporal: 'past' } });
    cognitive.appendClaim({ ...item, subjectKey: 'hike:future', content: '暮云远足下月领队是小秋', meta: { temporal: 'plan' } });
    const current = await ask('暮云远足现在的领队是谁？');
    expect(current).toContain('小方');
    expect(current).not.toMatch(/阿林|小竹|小秋/);
    cognitive.appendClaim({ scopeKey: 'qq:private:u2', visibility: 'private', subjectKey: 'hike:locker',
      content: '暮云远足的储物柜编号是青松' });
    expect(await ask('暮云远足的储物柜编号是什么？')).toBe('### 自动工作记忆');
  });
});
