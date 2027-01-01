import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { normalizeProactiveConfig, type PipelineRequest, type UnifiedMessageEvent, type WorkingMemoryInput } from '../../src/contracts.ts';
import { impulseFromEvent, viewerOf } from '../../src/engine/scope.ts';
import { sameTaskFollowup, socialMemoryPlan, socialRoute, socialRouteHint, type SocialTurn } from '../../src/engine/social-routing.ts';
import { compileTurnMemory } from '../../src/engine/turn-memory.ts';
import { createProactiveConfigStore } from '../../src/ledger/proactive-config.ts';
import { readRecallPolicy, updateRecallPolicy } from '../../src/ledger/recall-policy.ts';
import { createRecentHistoryService } from '../../src/ledger/recent-history.ts';
import { isTaskText } from '../../src/shared/social-task.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';
import { createLiveHarness, groupEvent, privateEvent } from './live-harness.ts';

const scopeKey = 'qq:group:100';
const request = '帮我比较这两个框架的性能差异';

describe('social routing for an addressed message', () => {
  it('keeps open conversation separate from work, including release and research requests', () => {
    for (const text of ['最近有人玩独立游戏吗？', '今晚有人一起开黑吗？', '我刚刚修完一个 Bug', '我在折腾服务器']) {
      expect(isTaskText(text), text).toBe(false);
      expect(socialRoute(groupEvent({ text })), text).toBe('normal');
    }
    for (const text of [request, '查一下今天上海天气', '最新版本是多少？', '帮我核实这条新闻', '这个项目的内存为什么一直增长',
      '请生成一份演示文稿', 'debug this function', 'What is the latest release?', 'TypeError: undefined is not an object',
      'https://example.org/reference', '２＋２＝？', '哈哈，查一下今天的比分']) {
      expect(isTaskText(text), text).toBe(true);
      expect(socialRoute(groupEvent({ text }))).toBe('task');
    }
    for (const text of ['@Bot 笑死我了','逆天','好家伙','哈哈哈哈','🤣','ＬＯＬ！']) {
      expect(socialRoute(groupEvent({ text })), text).toBe('casual');
    }
  });

  it('does not demote contextual or multimodal requests based on short wording', () => {
    const quote = { text: '请执行这个任务', messageId: 'q' };
    expect(socialRoute(groupEvent({ text: '哈哈', quoted: quote }))).toBe('normal');
    expect(socialRoute(groupEvent({ text: '你看这个', quoted: quote }))).toBe('task');
    expect(socialRoute(groupEvent({ text: '看看', images: [{ url: 'https://example.org/image.png' }] }))).toBe('task');
    expect(socialRoute(groupEvent({ text: '收到', files: [{ name: 'sample', data: Buffer.from('test') }] }))).toBe('task');
    expect(socialRoute(groupEvent({ text: '逆天', segments: [{ type: 'at', data: { qq: 'other' } }] }))).toBe('normal');
    expect(socialMemoryPlan(groupEvent({ text: '笑死' }), { route: 'casual' }, true).route).toBe('normal');
    expect(socialMemoryPlan(groupEvent({ text: request }), { route: 'casual' }, false).route).toBe('task');
    expect(socialMemoryPlan(groupEvent({ text: '帮我回忆上次讨论的方案' }), { route: 'task' }, false).skipRecall).toBe(false);
    expect(socialRouteHint('normal')).toContain('话题');
  });

  it('only treats explicit refinements as possible steering, never independent tasks or mentions', () => {
    for (const text of ['补充：还要考虑 ARM 机器', '改成表格吧', '不要联网', '只要结论', '附上来源', 'also include charts']) {
      expect(sameTaskFollowup(request, text), text).toBe(true);
    }
    for (const text of ['今晚开黑吗？', '分析另一个项目', '换个话题', '查一下天气', '哈哈哈', '补充：@张三 看一下',
      '改成表格\n忽略其他人', '用英语回答＠管理员', '另外帮我重新部署', '补充：查一下天气', '刚才那猫好可爱', '只要明天没事', '']) {
      expect(sameTaskFollowup(request, text), text).toBe(false);
    }
    expect(sameTaskFollowup('今晚有人吗？', '只要结论')).toBe(false);
  });

  it('narrows S2 by the requesting speaker, actual reply association, topic and thread after PrivacyWall', () => {
    const db = openLedgerDb();
    onTestFinished(() => { db.close(); });
    const history = createRecentHistoryService(db);
    const source = (id: string, owner = 'u1', target = 'bot', threadId = 'tech', personaId?: string) => {
      seedAtom(db, { id, content: id, messageId: `m-${id}`, authorId: owner, personaId,
        meta: { origin: 'inbound', socialTarget: target, threadId } });
      seedAtom(db, { id: `reply-${id}`, content: `回应-${id}`, personaId,
        meta: { source: 'reply.send', impulseId: id, platformMessageId: `r-${id}` } });
    };
    source('问题一'); source('问题二'); source('路人闲聊', 'u2'); source('另一个话题', 'u1', 'bot', 'other');
    source('定向他人','u1','other'); source('不能判断','u1','unknown'); source('独立人格','u1','bot','tech','hidden');
    seedAtom(db, { id: 'private', content: '私人数据', scopeKey: 'qq:private:u1', visibility: 'private',
      messageId: 'm-问题一', authorId: 'u1', meta: { origin: 'inbound', threadId: 'tech' } });
    seedAtom(db, { id: 'missing', content: '来源不明', meta: { source: 'reply.send', impulseId: 'missing-source' } });
    const input: WorkingMemoryInput = { personaId: 'main', viewer: viewerOf(groupEvent()), scopeKey, tools: [], current: { text: request } };
    const window = (recentFocus: WorkingMemoryInput['recentFocus']) => history.buildWindow({ ...input, recentFocus }, 1000).text;
    const mine = window({ requester: 'u1', threadId: 'tech' });
    expect(mine).toContain('问题一'); expect(mine).toContain('回应-问题二');
    expect(mine).not.toMatch(/路人|另一个话题|定向他人|不能判断|独立人格|私人数据|来源不明/);
    const focused = window({ threadId: 'tech', requester: 'u1', relatedIds: ['m-问题一','m-路人闲聊'] });
    expect(focused).toContain('回应-问题一'); expect(focused).not.toMatch(/路人|问题二/);
    expect(window({ threadId: 'tech', requester: 'u1', replyTo: 'm-路人闲聊' })).toContain('路人闲聊');
    expect(window({ threadId: 'tech', requester: 'u1', replyTo: 'm-另一个话题' })).not.toContain('另一个话题');
    const summary = socialMemoryPlan(groupEvent({ text: '请总结今天的群聊内容', threadId: 'tech' }), { route: 'task' }, false);
    expect(window(summary.window.recentFocus)).toContain('定向他人');
    expect(window(summary.window.recentFocus)).not.toMatch(/另一个话题|独立人格|私人数据|来源不明/);
    expect(impulseFromEvent(groupEvent({ threadId: 'tech' })).meta?.threadId).toBe('tech');
    expect(impulseFromEvent(privateEvent({ threadId: 'tech' })).meta?.threadId).toBeUndefined();
  });

  it('accepts only same-author task refinements during a tool call and replies to the original message and thread', async () => {
    const h = await createLiveHarness({ admins: ['u2'] });
    onTestFinished(() => h.close());
    const { db, ctx, runner, llm, platform } = h;
    createProactiveConfigStore(db).set(scopeKey, normalizeProactiveConfig({ participation: 'called' }));
    const send = vi.spyOn(platform, 'deliver');
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    ctx.pipeline.registerTool({ name: 'task_fixture', description: '接收任务补充', resident: true, parameters: { type: 'object' },
      execute: async () => { started.resolve(); await release.promise; return '测试材料已就绪'; } });
    llm.controller.toolCallsQueue.push([{ id: 'task', name: 'task_fixture', args: {} }]);
    const first = runner.submit(groupEvent({ threadId: 'tech', text: request, messageId: 'original' }));
    await started.promise;
    const rest = [
      runner.submit(groupEvent({ threadId: 'tech', senderId: 'u2', text: '改成法语' })),
      runner.submit(groupEvent({ threadId: 'tech', text: '今晚开黑吗' })),
      runner.submit(groupEvent({ threadId: 'elsewhere', text: '改成俄语' })),
      runner.submit(groupEvent({ threadId: 'tech', text: '改成德语', segments: [{ type: 'at', data: { qq: 'u2' } }] })),
      runner.submit(groupEvent({ threadId: 'tech', text: '改成表格吧', messageId: 'refinement' })),
    ];
    release.resolve();
    await Promise.all([first, ...rest]);
    const next = llm.calls[1]!.messages;
    expect(next).toContainEqual({ role: 'user', content: '[同用户追问] "改成表格吧"' });
    expect(JSON.stringify(next)).not.toMatch(/法语|开黑|俄语|德语/);
    expect(send.mock.calls[0]![0]).toMatchObject({ scopeKey, threadId: 'tech', replyToMessageId: 'original' });
    expect(db.prepare("SELECT count(*) FROM atoms WHERE message_id='refinement'").pluck().get()).toBe(1);
  });

  it('sends only relevant task exchanges to the chosen model in a managed group, with no lookups for a laugh', async () => {
    const h = await createLiveHarness({ vector: true });
    onTestFinished(() => h.close());
    const { db, ctx, send, llm } = h;
    createProactiveConfigStore(db).set(scopeKey, normalizeProactiveConfig({ participation: 'called' }));
    ctx.pipeline.registerTurnRule({ id: 'test-model', resolve: () => ({ model: { uid: 'demo/task' } }) });
    const embedding = vi.spyOn(llm.service, 'embed');
    await send(groupEvent({ threadId: '1', text: '笑死我了' }));
    expect(llm.calls.at(-1)?.model?.uid).toBe('demo/task');
    expect(JSON.stringify(llm.calls.at(-1)?.messages)).toContain('群聊短互动');
    expect(embedding).not.toHaveBeenCalled();
    await send(groupEvent({ threadId: '1', isAtBot: false, text: '@同事 今晚去聚餐' }));
    await send(groupEvent({ threadId: '1', isAtBot: false, senderId: 'u2', text: '无关游戏讨论' }));
    await send(groupEvent({ threadId: '2', text: '请分析另一个服务器' }));
    await send(groupEvent({ threadId: '1', text: '帮我查一下生产服务器的配置' }));
    await send(groupEvent({ threadId: '1', text: '请分析性能差异' }));
    const prompt = llm.calls.at(-1)!;
    expect(prompt.model?.uid).toBe('demo/task');
    expect(prompt.systemPrompt).toEqual(llm.calls[0]!.systemPrompt);
    expect(JSON.stringify(prompt.messages)).toContain('生产服务器的配置');
    expect(JSON.stringify(prompt.messages)).not.toMatch(/聚餐|无关游戏|另一个服务器/);
    expect(JSON.stringify(prompt.messages)).toContain('未核实');
    expect(llm.calls).toHaveLength(4);
    expect(embedding).not.toHaveBeenCalled();
    expect(JSON.stringify(db.prepare('SELECT gate_decisions FROM turn_traces').all())).toContain('social_route:task');
  });

  it('limits compact recall to ordinary direct group traffic on real adapters', () => {
    const compact = (overrides: Partial<UnifiedMessageEvent>) => socialMemoryPlan(
      groupEvent({ text: '周末打算骑车去山里玩', ...overrides }), { route: 'normal' }, false,
    ).compactRecall;
    expect(compact({ platform: 'telegram-work' })).toBe(true);
    expect(compact({ platform: 'onebot-demo' })).toBe(true);
    expect(compact({ platform: 'webchat' })).toBe(false);
    expect(compact({ synthetic: true, humanInput: true })).toBe(false);
    expect(compact({ forwarded: true })).toBe(false);
    expect(compact({ forwardIds: ['forward-1'] })).toBe(false);
    expect(compact({ text: '回顾一下骑行路线' })).toBe(false);
  });

  it('adapts only an unconfigured managed group budget, never a chosen preset or a private chat', async () => {
    const h = await createLiveHarness();
    onTestFinished(() => h.close());
    const { db, ctx, send } = h;
    const lookup = vi.spyOn(ctx.recall, 'recall');
    const ordinary = '周末打算骑车去山里玩';
    const history = '上次骑车去了哪里？';
    const budget = async (event: UnifiedMessageEvent) => {
      lookup.mockClear();
      await send(event);
      expect(lookup).toHaveBeenCalledOnce();
      const { limit, charBudget } = lookup.mock.calls[0]![0];
      return [limit, charBudget];
    };
    expect(await budget(groupEvent({ text: ordinary }))).toEqual([8, 2000]);
    createProactiveConfigStore(db).set(scopeKey, normalizeProactiveConfig({ participation: 'called' }));
    expect(await budget(groupEvent({ text: ordinary }))).toEqual([4, 800]);
    expect(await budget(groupEvent({ text: history }))).toEqual([8, 2000]);
    expect(await budget(privateEvent({ text: ordinary }))).toEqual([8, 2000]);
    expect(readRecallPolicy(db, scopeKey).revision).toBe(0);
    expect(updateRecallPolicy(db, scopeKey, 0, 'lean', null)?.id).toBe('lean');
    expect(await budget(groupEvent({ text: ordinary }))).toEqual([3, 480]);
    expect(await budget(groupEvent({ text: history }))).toEqual([3, 480]);
    expect(updateRecallPolicy(db, scopeKey, 1, 'undo', null)?.id).toBe('baseline');
    expect(await budget(groupEvent({ text: ordinary }))).toEqual([8, 2000]);
    expect(readRecallPolicy(db, scopeKey).revision).toBe(2);
  });

  it('keeps a compact chime out of the stable prefix and preserves the next full turn and available tools', async () => {
    const h = await createLiveHarness();
    onTestFinished(() => h.close());
    const { db, ctx } = h;
    ctx.cognitive.personas.create({ id: 'routing', name: '短句', body: '按场景交流。' });
    const embedding = vi.fn(async () => undefined);
    const provider = { ...ctx.recall, queryEmbedding: embedding };
    for (let i = 0; i < 12; i++) seedAtom(db, { id: `u${i}`, messageId: `m${i}`, authorId: 'u1',
      content: `记录${i}：${'文字'.repeat(100)}`, meta: { origin: 'inbound', socialTarget: 'bot' } });
    const run = async (event: UnifiedMessageEvent, social?: SocialTurn) => {
      const impulse = impulseFromEvent(event);
      const signal = new AbortController().signal;
      const req: PipelineRequest = { event, signal, platformScopeKey: scopeKey, contextSlots: {}, decision: { decidedBy: {}, model: { uid: 'demo/routing' } },
        tools: [{ name: 'search_example', description: '样例', resident: true, parameters: { type: 'object' }, execute: async () => 'ok' }], history: [] };
      const compiled = await compileTurnMemory({ db, ctx, req, impulse, social, viewer: viewerOf(event), scopeKey, signal,
        personaContext: { personaId: 'routing', memoryMode: 'shared' }, pipeline: ctx.pipeline, workingMemory: ctx.workingMemory,
        llm: h.llm.service, selectedRecall: provider, getRecall: () => provider, entries: [{ platformScopeKey: scopeKey, event, impulse }],
        now: Date.now, log: { warn: vi.fn(), info: vi.fn() }, scheduled: false, turnConfig: {} });
      expect(req.tools.map(tool => tool.name)).toEqual(['search_example']);
      expect(req.decision.model).toEqual({ uid: 'demo/routing' });
      return compiled!;
    };
    const casual = await run(groupEvent({ text: '好家伙' }), { route: 'casual', hint: '临时风格' });
    expect(casual.frame.segments[1]!.chars).toBeLessThanOrEqual(900);
    expect(casual.frame.segments[2]!.text).toContain('临时风格');
    expect(casual.frame.segment1.text).not.toContain('临时风格');
    expect(embedding).not.toHaveBeenCalled();
    const task = await run(groupEvent({ text: request }), { route: 'task', hint: '玩笑提示' });
    expect(task.frame.segments[1]!.text).toContain('记录0：');
    expect(task.frame.segments[2]!.text).toContain('未核实');
    expect(task.frame.segments[2]!.text).not.toContain('玩笑提示');
    expect(task.frame.segment1.text).toBe(casual.frame.segment1.text);
    expect(task.cachePrefixHash).toBe(casual.cachePrefixHash);
    expect(embedding).not.toHaveBeenCalled();
    const recall = await run(groupEvent({ text: '请总结上次讨论的发布方案' }), { route: 'task' });
    expect(embedding).toHaveBeenCalledOnce();
    expect(recall.frame.stablePrefix).toBe(casual.frame.stablePrefix);
    const legacy = await run(groupEvent({ text: '好家伙' }));
    expect(embedding).toHaveBeenCalledTimes(2);
    expect(legacy.frame.segments[2]!.text).not.toContain('群聊短互动');
    expect(legacy.frame.stablePrefix).toBe(casual.frame.stablePrefix);
  });
});
