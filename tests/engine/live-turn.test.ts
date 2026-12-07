import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as webchatPlugin from '../../plugins/ext-webchat/index.ts';
import * as researchPlugin from '../../plugins/ext-research/index.ts';
import type { TurnMeta } from '../../src/contracts.ts';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import type { TurnRunnerConfig } from '../../src/engine/turn-runner.ts';
import { normalizeOneBotMessage } from '../../src/plugins/adapter-onebot/normalize.ts';
import { normalizeTelegramMessage } from '../../src/plugins/adapter-telegram/normalize.ts';
import {
  atomRows,
  countRows,
  createLiveHarness,
  createFakeLlm,
  groupEvent,
  privateEvent,
  webchatEvent,
  type LiveHarness,
} from './live-harness.ts';

/**
 * 波次 2 活体闭环（1/3/7）：真实装配下的入站主链、插件兼容与应急开关。
 * 不是字符串断言：每条都读真实 SQLite 表与真实 PlatformAdapter 输出。
 */
describe('LIVE v2 主线闭环', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function harness(options?: Parameters<typeof createLiveHarness>[0]): Promise<LiveHarness> {
    const created = await createLiveHarness(options);
    cleanups.push(() => created.close());
    return created;
  }

  it('LIVE-01: 群消息走 ingress→ingest→actor→8 节点→effects→deliver，atoms 恰 +2、turn_traces 落盘、不写 conversation_messages', async () => {
    const h = await harness();
    await h.send(groupEvent({ text: '在吗', messageId: 'm-live-1' }));

    const atoms = atomRows(h.db, 'qq:group:100');
    expect(atoms.map((atom) => atom.kind)).toEqual(['utterance', 'utterance']);
    expect(atoms[0]!.content).toBe('在吗');
    expect(atoms[1]!.content).toBe('收到啦');

    expect(countRows(h.db, 'turn_traces')).toBe(1);
    const trace = h.db.prepare('SELECT route, outcome, node_path, parameters_json FROM turn_traces').get() as {
      route: string; outcome: string; node_path: string; parameters_json: string;
    };
    expect(trace.route).toBe('chat');
    expect(trace.outcome).toBe('committed');
    const parameters = JSON.parse(trace.parameters_json) as { cachePrefixHash?: string };
    expect(parameters.cachePrefixHash).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.parse(trace.node_path)).toEqual([
      'ingest_enrich',
      'wake_or_pulse_gate',
      'governance_gate',
      'safety_gate',
      'compile_working_memory',
      'slash_bypass_or_reason_loop',
      'decorate_effects',
      'atomic_commit',
    ]);
    // v2 路径绝不写 v1 会话表（表由兼容层建立，但行数必须为 0）
    expect(countRows(h.db, 'conversation_messages')).toBe(0);
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]!.scopeKey).toBe('qq:group:100');
  });

  it('LIVE-01b: WebChat 消息经同一主链回答，回复由 PlatformManager.deliver 回到 WebChat 会话流', async () => {
    const h = await harness();
    await h.send(webchatEvent({ text: '网页测试', sessionId: 'private:web-guest' }));

    expect(atomRows(h.db, 'web:private:web-guest').map((atom) => atom.content)).toEqual(['网页测试', '收到啦']);
    const reply = h.webEvents.find((item) => item.event === 'reply');
    expect(reply).toBeTruthy();
    expect(reply!.sessionId).toBe('private:web-guest');
    expect((reply!.data as { text: string }).text).toBe('收到啦');
    expect(h.llm.calls[0]!.sessionId).toBe('private:web-guest');
  });

  it.each([
    ['private', 'qq:private:u1', privateEvent],
    ['group', 'qq:group:100', groupEvent],
  ] as const)('builds a speaker-labelled transcript from utterances only in %s chats', async (_chat, scopeKey, event) => {
    const h = await harness();
    await h.send(event({ senderName: 'Alice', text: '第一轮问题', messageId: 'history-first' }));
    const effects = createEffectDispatcher({ db: h.db, platform: h.platform });
    const visibility = scopeKey === 'qq:private:u1' ? 'private' : 'group_shared';
    const receipts = await effects.dispatch([
      { type: 'memory.upsert', scopeKey, visibility, content: '账本事实标记', subjectKey: 'fixture' },
      { type: 'followup.schedule', scopeKey, visibility, dueAt: Date.now() + 60_000, reason: '调度指令标记' },
    ]);
    expect(receipts.map(({ ok }) => ok)).toEqual([true, true]);
    expect(atomRows(h.db, scopeKey).map(({ kind }) => kind)).toEqual(['utterance', 'utterance', 'claim', 'directive']);

    await h.send(event({ text: '第二轮问题', messageId: 'history-second' }));
    const [first, second] = h.llm.calls;
    const recent = second!.messages.find(({ content }) => typeof content === 'string' && content.startsWith('### 近期现场窗'));
    expect(recent?.content).toEqual(expect.stringContaining('Alice: 第一轮问题'));
    expect(recent?.content).not.toMatch(/账本事实标记|调度指令标记|第二轮问题/);
    expect(recent?.content).toEqual(expect.stringContaining('助手: 收到啦'));
    expect(second!.systemPrompt).toBe(first!.systemPrompt);
  });

  it('用 turn rule 选定人格隔离入站、工具保存与出站，自我记忆跨会话进入动态段', async () => {
    const h = await harness();
    const personas = h.ctx.cognitive.personas;
    for (const id of ['alpha', 'beta']) {
      personas.create({ id, name: id, body: `人格 ${id}`, memoryMode: 'persona' });
    }
    personas.create({ id: 'shared', name: '共享', body: '共用人格' });
    personas.bindSession('qq:group:100', 'shared');
    let current = 'alpha';
    h.ctx.pipeline.registerTurnRule({ id: 'memory-persona', resolve: () => ({ personaId: current }) });
    h.llm.controller.toolCallsQueue.push([
      { id: 'fact', name: 'memory_save', args: { content: '青柠暗号', subjectKey: '代号' } },
      { id: 'self', name: 'memory_save', args: { content: '我开始练习写短诗', target: 'persona_self' } },
    ]);
    await h.send(groupEvent({ text: '讨论青柠暗号', messageId: 'alpha-first' }));
    const alphaCall = h.llm.calls[0]!;
    expect(personas.listSelfMemories('alpha').map((atom) => atom.content)).toEqual(['我开始练习写短诗']);
    expect(h.db.prepare('SELECT DISTINCT persona_id FROM atoms WHERE scope_key = ?').all('qq:group:100'))
      .toEqual([{ persona_id: 'alpha' }]);

    current = 'beta';
    const betaIndex = h.llm.calls.length;
    await h.send(groupEvent({ text: '换个话题', messageId: 'beta-first' }));
    expect(JSON.stringify(h.llm.calls[betaIndex]!.messages)).not.toMatch(/青柠暗号|练习写短诗/);
    current = 'shared';
    const sharedIndex = h.llm.calls.length;
    await h.send(groupEvent({ text: '再换个话题', messageId: 'shared-first' }));
    expect(JSON.stringify(h.llm.calls[sharedIndex]!.messages)).not.toMatch(/青柠暗号|练习写短诗/);

    current = 'alpha';
    const privateIndex = h.llm.calls.length;
    h.llm.controller.toolCallsQueue.push([{ id: 'private-self', name: 'memory_save', args: { content: '我收藏了紫色书签', target: 'persona_self' } }]);
    await h.send(privateEvent({ text: '聊聊写作', messageId: 'alpha-private' }));
    const privateCall = h.llm.calls[privateIndex]!;
    expect(privateCall.systemPrompt).toBe(alphaCall.systemPrompt);
    expect(JSON.stringify(privateCall.messages)).toContain('我开始练习写短诗');
    expect(JSON.stringify(privateCall.messages)).not.toContain('青柠暗号');
    expect(personas.listSelfMemories('alpha').map((atom) => atom.content)).toEqual(['我开始练习写短诗']);
  });

  it('skips automatic embedding for plain greetings while an explicit recall still runs', async () => {
    const h = await harness();
    const recall = h.ctx.get('recall')!;
    const personas = h.ctx.cognitive.personas;
    const persona = personas.create({ id: 'greeting', name: 'greeting', body: '普通人格' });
    personas.bindSession('qq:private:u1', persona.id);
    personas.addSelfMemory(persona.id, { content: '我收藏有一枚猫眼石' });
    const embed = vi.spyOn(recall, 'queryEmbedding');
    const lookup = vi.spyOn(recall, 'recall');
    await h.send(privateEvent({ text: '你好！', isAtBot: false, messageId: 'plain-greeting' }));
    expect(embed).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(String(h.llm.calls.at(-1)?.messages.at(-1)?.content)).not.toContain('猫眼石');
    h.llm.controller.toolCallsQueue.push([{ id: 'recall-explicit', name: 'memory_recall', args: { query: '拿铁' } }]);
    await h.send(privateEvent({ text: '早安', isAtBot: false, messageId: 'explicit-greeting' }));
    expect(embed).toHaveBeenCalledTimes(1);
    expect(embed).toHaveBeenCalledWith('拿铁', expect.any(AbortSignal));
    expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ text: '拿铁' }));
    await h.send(privateEvent({ text: '在吗？', isAtBot: false, messageId: 'question-greeting' }));
    expect(embed).toHaveBeenCalledWith('在吗？', expect.any(AbortSignal), undefined);
    expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ text: '在吗？', automatic: expect.any(Object) }));
  });

  it('skips automatic recall for Telegram private greetings and keeps it for replies', async () => {
    const h = await harness();
    h.platform.registerAdapter({
      id: 'telegram', network: 'telegram',
      capabilities: { streaming: false, quote: true, forward: false, segmentedReply: false, richSegments: false, actions: [] },
      async send() {},
    });
    const embed = vi.spyOn(h.ctx.get('recall')!, 'queryEmbedding');
    const greeting = { text: '你好', chat: { type: 'private', id: 123 }, from: { id: 123 }, message_id: 1 };
    const normalize = (raw: unknown) => normalizeTelegramMessage({ raw, botId: '456', botUsername: 'ExampleBot', async reply() {} })!.event;
    const event = normalize(greeting);
    expect(event.isAtBot).toBe(true);
    await h.send(event);
    expect(h.llm.calls.filter(({ task }) => task === 'chat')).toHaveLength(1);
    expect(embed).not.toHaveBeenCalled();

    await h.send(normalize({ ...greeting, message_id: 2, reply_to_message: { message_id: 9, text: '上次的约定', from: { id: 456 } } }));
    expect(embed).toHaveBeenCalledWith('你好', expect.any(AbortSignal), undefined);
  });

  it('skips automatic recall for normalized OneBot greetings addressed only to the bot', async () => {
    const h = await harness();
    const embed = vi.spyOn(h.ctx.get('recall')!, 'queryEmbedding');
    const send = async (messageId: number, others: number[], text: string) => {
      const event = await normalizeOneBotMessage({
        raw: { message_type: 'group', group_id: 100, user_id: 123, self_id: 456, message_id: messageId,
          message: [...[456, ...others].map((qq) => ({ type: 'at', data: { qq } })), { type: 'text', data: { text } }] },
        async replyFn() {},
      });
      expect(event.isAtBot).toBe(true);
      await h.send(event);
    };
    await send(1, [], '你好');
    expect(h.llm.calls.filter(({ task }) => task === 'chat')).toHaveLength(1);
    expect(embed).not.toHaveBeenCalled();

    await send(2, [789], '你好');
    await send(3, [], '上次的望远镜放在哪里？');
    expect(embed).toHaveBeenCalledTimes(2);
    expect(embed).toHaveBeenCalledWith('你好 @789', expect.any(AbortSignal), undefined);
    expect(embed).toHaveBeenCalledWith('上次的望远镜放在哪里？', expect.any(AbortSignal), undefined);
  });

  it('keeps the latest persona self memory and surfaces older relevant experiences in S3', async () => {
    const h = await harness({ vector: true });
    const personas = h.ctx.cognitive.personas;
    const persona = personas.create({ id: 'photo', name: 'photo', body: '摄影师' });
    personas.bindSession('qq:private:u1', persona.id);
    personas.addSelfMemory(persona.id, { content: '我常去五台山练习天文摄影' });
    for (const topic of ['编织', '纸牌', '架子鼓', '斑点陶器']) personas.addSelfMemory(persona.id, { content: `我的新爱好是${topic}` });
    await h.send(privateEvent({ text: '聊聊天文摄影', messageId: 'persona-relevant' }));
    const relevant = String(h.llm.calls.at(-1)?.messages.at(-1)?.content);
    expect(relevant).toContain('我常去五台山练习天文摄影');
    expect(relevant).toContain('我的新爱好是斑点陶器');
    expect(relevant).not.toContain('我的新爱好是编织');
    h.access.runOnce();
    const accessCounts = () => h.db.prepare<[string], { id: string; access_count: number }>(
      "SELECT id, access_count FROM atoms WHERE scope_key = ? AND kind = 'claim'",
    ).all(`persona:${persona.id}`);
    expect(accessCounts()).toHaveLength(5);
    for (const row of accessCounts()) expect(row.access_count).toBe(relevant.includes(row.id) ? 1 : 0);
    h.llm.controller.failEmbed = true;
    await h.send(privateEvent({ text: '聊聊天文摄影', messageId: 'persona-fallback' }));
    const fallback = String(h.llm.calls.at(-1)?.messages.at(-1)?.content);
    expect(fallback).toContain('我的新爱好是编织');
    expect(fallback).not.toContain('我常去五台山练习天文摄影');
    h.access.runOnce();
    for (const row of accessCounts()) {
      expect(row.access_count).toBe(Number(relevant.includes(row.id)) + Number(fallback.includes(row.id)));
    }
  });

  it('LIVE-01d: 分段回复透传 segmentDelaysMs，标点保留且代码块不被拆散', async () => {
    const reply = '第一句。第二句！第三句？';
    const h = await harness({ llm: createFakeLlm({ reply }) });
    await h.send(groupEvent({ text: '分成几条发', messageId: 'm-segments' }));

    const content = h.delivered[0]!.content as {
      text?: string;
      segments?: readonly string[];
      segmentDelaysMs?: readonly number[];
    };
    expect(content.text).toBe(reply);
    expect(content.segments).toEqual(['第一句。', '第二句！', '第三句？']);
    expect(content.segmentDelaysMs).toHaveLength(3);
  });

  it('LIVE-01e: @全体成员默认正常唤醒，ignoreAtAll 开启后才静默过滤', async () => {
    const defaultHarness = await harness();
    await defaultHarness.send(groupEvent({
      text: '@全体成员 开会',
      mentionsAll: true,
      isAtBot: true,
      messageId: 'm-mention-all',
    }));
    expect(defaultHarness.llm.calls).toHaveLength(1);
    expect(defaultHarness.delivered).toHaveLength(1);

    const ignoringHarness = await harness({ runnerConfig: { ignoreAtAll: true } });
    await ignoringHarness.send(groupEvent({
      text: '@全体成员 开会',
      mentionsAll: true,
      isAtBot: true,
      messageId: 'm-mention-all-ignored',
    }));
    expect(ignoringHarness.llm.calls).toHaveLength(0);
    expect(ignoringHarness.delivered).toHaveLength(0);
  });

  it('LIVE-01f: Segment 4 裁剪实时生效，但 lastStablePrefix 逐字节不变', async () => {
    let liveConfig: TurnRunnerConfig = {
      segment4: {
        datetimeSystemPrompt: true,
        identifier: false,
        groupNameDisplay: false,
        promptPrefix: '{{prompt}}',
      },
    };
    const h = await harness({ runnerGetConfig: () => liveConfig });

    const currentSegment = (index: number): string => {
      const user = h.llm.calls[index]?.messages
        .filter((message) => message.role === 'user')
        .map((message) => typeof message.content === 'string' ? message.content : '')
        .find((text) => text.includes('### 当前刺激'));
      return user ?? '';
    };

    await h.send(groupEvent({
      text: '第一轮',
      messageId: 'm-segment4-before',
      groupName: '测试群',
    }));
    const beforePrefix = h.runner.lastStablePrefix('qq:group:100');
    expect(beforePrefix).toBeTruthy();
    expect(currentSegment(0)).toContain('时间：');
    expect(currentSegment(0)).not.toContain('群名：');
    expect(currentSegment(0)).toContain('消息ID：m-segment4-before');
    expect(currentSegment(0)).not.toContain('发送者：');

    liveConfig = {
      segment4: {
        datetimeSystemPrompt: false,
        identifier: true,
        groupNameDisplay: true,
        promptPrefix: '前缀：{{prompt}}',
      },
    };
    await h.send(groupEvent({
      text: '第二轮',
      messageId: 'm-segment4-after',
      groupName: '测试群',
    }));

    expect(h.runner.lastStablePrefix('qq:group:100')).toBe(beforePrefix);
    expect(currentSegment(1)).toContain('群名：测试群');
    expect(currentSegment(1)).toContain('前缀：第二轮');
    expect(currentSegment(1)).toContain('消息ID：m-segment4-after');
    expect(currentSegment(1)).toContain('发送者：Alice（UID u1）');
    expect(currentSegment(1)).not.toContain('时间：');
  });

  it('LIVE-01g: uniqueSession 群内按发送者隔离 LLM 会话键，投递 scopeKey 保持不变', async () => {
    const regular = await harness();
    await regular.send(groupEvent({ senderId: 'u1', groupId: '100', messageId: 'm-session-default' }));
    expect(regular.llm.calls[0]?.sessionId).toBe('group:100');

    const isolated = await harness({ runnerConfig: { uniqueSession: true } });
    await isolated.send(groupEvent({ senderId: 'u1', groupId: '100', messageId: 'm-session-unique' }));
    expect(isolated.llm.calls[0]?.sessionId).toBe('onebot:group:100:u1');
    expect(isolated.delivered[0]?.scopeKey).toBe('qq:group:100');
  });

  it('routes /stop to the registered sender session after uniqueSession is toggled', async () => {
    let uniqueSession = true;
    const llm = createFakeLlm();
    const signals = new Map<string, AbortSignal>();
    llm.service.chat = async (request) => {
      const signal = request.signal!;
      signals.set(request.sessionId!, signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
    const h = await harness({ llm, runnerGetConfig: () => ({ uniqueSession }) });
    const turns = ['u1', 'u2'].map((senderId) => h.send(groupEvent({ senderId, text: '继续分析这个问题', messageId: `work-${senderId}` })));
    try {
      await h.waitFor(() => signals.size === 2);
      uniqueSession = false;
      await h.send(groupEvent({ senderId: 'u3', text: '/stop', messageId: 'stop-u3' }));
      expect([...signals.values()].every((signal) => !signal.aborted)).toBe(true);
      await h.send(groupEvent({ senderId: 'u1', text: '/stop', messageId: 'stop-u1' }));
      expect(signals.get('onebot:group:100:u1')?.aborted).toBe(true);
      expect(signals.get('onebot:group:100:u2')?.aborted).toBe(false);
      await h.send(groupEvent({ senderId: 'u2', text: '/stop', messageId: 'stop-u2' }));
      expect(signals.get('onebot:group:100:u2')?.aborted).toBe(true);
    } finally {
      await h.runner.shutdown();
      await Promise.allSettled(turns);
    }
  });

  it('retains shared turn ownership when uniqueSession is enabled during generation', async () => {
    let uniqueSession = false;
    const llm = createFakeLlm();
    const started = Promise.withResolvers<AbortSignal>();
    llm.service.chat = async ({ signal }) => {
      started.resolve(signal!);
      return new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
      });
    };
    const h = await harness({ llm, admins: ['admin'], runnerGetConfig: () => ({ uniqueSession }) });
    const turn = h.send(groupEvent({ senderId: 'u1', text: '继续分析这个问题', messageId: 'work-shared' }));
    try {
      const signal = await started.promise;
      uniqueSession = true;
      await h.send(groupEvent({ senderId: 'u2', text: '/stop', messageId: 'shared-stop-u2' }));
      expect(signal.aborted).toBe(false);
      await h.send(groupEvent({ senderId: 'admin', text: '/stop', messageId: 'shared-stop-admin' }));
      expect(signal.aborted).toBe(true);
    } finally {
      await h.runner.shutdown();
      await turn;
    }
  });

  it('LIVE-01h: uniqueSession 隔离发送者的账本与近期上下文，后续仍能召回自己的内容', async () => {
    const h = await harness({ runnerConfig: { uniqueSession: true } });

    h.llm.controller.reply = 'u1 的第一条回复';
    await h.send(groupEvent({ senderId: 'u1', messageId: 'm-unique-u1-1', text: 'u1-marker-one' }));
    h.llm.controller.reply = 'u2 的回复';
    await h.send(groupEvent({ senderId: 'u2', messageId: 'm-unique-u2-1', text: 'u2-marker-two' }));

    expect(h.llm.calls.map((call) => call.sessionId)).toEqual([
      'onebot:group:100:u1',
      'onebot:group:100:u2',
    ]);
    expect(JSON.stringify(h.llm.calls[1]!.messages)).not.toContain('u1-marker-one');
    expect(JSON.stringify(h.llm.calls[1]!.messages)).not.toContain('u1 的第一条回复');
    expect(h.delivered.map((item) => item.scopeKey)).toEqual(['qq:group:100', 'qq:group:100']);

    expect(atomRows(h.db, 'qq:group:100:u1').map((atom) => atom.content)).toEqual([
      'u1-marker-one',
      'u1 的第一条回复',
    ]);
    expect(atomRows(h.db, 'qq:group:100:u2').map((atom) => atom.content)).toEqual([
      'u2-marker-two',
      'u2 的回复',
    ]);

    h.llm.controller.reply = 'u1 的后续回复';
    await h.send(groupEvent({ senderId: 'u1', messageId: 'm-unique-u1-2', text: '还记得我的标记吗' }));

    expect(h.llm.calls[2]?.sessionId).toBe('onebot:group:100:u1');
    expect(JSON.stringify(h.llm.calls[2]!.messages)).toContain('u1-marker-one');
    expect(JSON.stringify(h.llm.calls[2]!.messages)).toContain('u1 的第一条回复');
    expect(JSON.stringify(h.llm.calls[2]!.messages)).not.toContain('u2-marker-two');
    expect(h.delivered.at(-1)?.scopeKey).toBe('qq:group:100');
  });

  it('LIVE-01c: 真实 ext-webchat 插件 POST /send → ingress 主链 → 回复写入会话流', async () => {
    const h = await harness({ registerWebchatAdapter: false });
    const routes = new Map<string, (req: unknown, res: unknown) => Promise<unknown> | unknown>();
    const fakeWebui = {
      registerPage: () => () => {},
      registerRoute: (_plugin: string, method: string, sub: string, handler: never) => {
        routes.set(`${method} ${sub}`, handler);
        return () => {};
      },
      registerAction: () => () => {},
      registerAuthHook: () => () => {},
    };
    h.ctx.provide('webui', fakeWebui as never);
    await h.ctx.plugin(
      { name: webchatPlugin.name, inject: webchatPlugin.inject.required, apply: webchatPlugin.apply },
      { __dataDir: path.join(h.root, 'data'), allowObserveMemory: true },
    );

    const send = routes.get('POST /send');
    expect(send).toBeTruthy();
    const result = await send!({
      body: { sessionId: 'private:web-live', chatType: 'private', text: '网页上问一句' },
    }, {}) as { ok: boolean; replies: Array<{ atomId: string; role: string; text: string }> };
    expect(result.ok).toBe(true);
    expect(result.replies).toEqual([expect.objectContaining({
      atomId: expect.any(String), role: 'assistant', text: '收到啦', telemetry: expect.any(Object),
    })]);

    // 回复经 PlatformManager.deliver → webchat adapter → 插件会话存储
    const sessions = await routes.get('GET /sessions')!({ query: {} }, {}) as {
      sessions: Array<{ id: string; messages: Array<{ role: string; text: string }> }>;
    };
    const session = sessions.sessions.find((item) => item.id === 'private:web-live');
    expect(session).toBeTruthy();
    expect(session!.messages.find((msg) => msg.role === 'assistant')).toEqual(result.replies[0]);
    // allowObserveMemory=true：入站与回复都落账本
    expect(atomRows(h.db, 'web:private:web-live').map((atom) => atom.content)).toEqual(['网页上问一句', '收到啦']);

    const embed = vi.spyOn(h.ctx.get('recall')!, 'queryEmbedding');
    const greeting = await send!({
      body: { sessionId: 'private:web-live', chatType: 'private', text: '你好！' },
    }, {}) as typeof result;
    expect(greeting.ok).toBe(true);
    expect(greeting.replies).toEqual([expect.objectContaining({ role: 'assistant', text: '收到啦' })]);
    expect(embed).not.toHaveBeenCalled();
  });

  it('ENGINE-05: prepare-context 槽位进入 user 消息而非 systemPrompt；斜杠 0-token 直通不写 atoms', async () => {
    const h = await harness();
    const seen: string[] = [];
    h.ctx.on('bot/prepare-context', (req) => {
      req.contextSlots.knowledge_base = '<knowledge_base>用户喜欢拿铁</knowledge_base>';
      seen.push('kb');
    });
    h.ctx.on('bot/message-observe', () => { seen.push('observe'); });

    await h.send(groupEvent({ text: '我喜欢什么', messageId: 'm-ctx' }));
    expect(seen).toEqual(['observe', 'kb']);
    const systemPrompt = String(h.llm.calls[0]!.systemPrompt ?? '');
    expect(systemPrompt).not.toContain('knowledge_base');
    const userMessage = h.llm.calls[0]!.messages.find(
      (message) => message.role === 'user' && String(message.content).includes('### 自动工作记忆'),
    );
    expect(String(userMessage?.content)).toContain('用户喜欢拿铁');

    const before = atomRows(h.db).length;
    const replies: unknown[] = [];
    await h.send(groupEvent({
      text: '/人格 栞汐',
      messageId: 'm-slash',
      reply: async (content) => { replies.push(content); },
    }));
    expect(atomRows(h.db).length).toBe(before);
    expect(replies.join(' ')).toMatch(/人格|栞汐/);
    expect(h.llm.calls).toHaveLength(1); // 斜杠没有触发模型调用
  });

  it.each(['throws', 'times out'] as const)('blocks chat and slash when a session rule %s and resumes after recovery', async (failure) => {
    const h = await harness();
    h.ctx.pipeline.updateConfig?.({ hookTimeoutMs: 20 });
    const resolve = vi.fn(() => {
      if (failure === 'throws') throw new Error('session policy unavailable');
      return new Promise<void>(() => {});
    });
    const unregister = h.ctx.pipeline.registerTurnRule({ id: 'session-policy', resolve });
    const execute = vi.fn(async () => '指令已执行');
    h.ctx.pipeline.registerTool({ name: 'policy_probe', slashCommand: 'probe', description: 'test', parameters: {}, execute });
    const reply = vi.fn(async () => {});

    await h.send(groupEvent({ text: '请介绍这本书', messageId: 'policy-chat' }));
    expect(h.llm.calls).toHaveLength(0);
    expect(h.db.prepare('SELECT outcome, error FROM turn_traces').all()).toEqual([
      { outcome: 'blocked', error: 'rule_halt:turn_rule_unavailable' },
    ]);
    await h.send(groupEvent({ text: '/probe', reply, messageId: 'policy-command' }));
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(execute).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledWith(expect.stringContaining('拒绝执行'));
    expect(h.llm.calls).toHaveLength(0);

    unregister();
    await h.send(groupEvent({ text: '请介绍这本书', messageId: 'policy-chat-recovered' }));
    await h.send(groupEvent({ text: '/probe', reply, messageId: 'policy-command-recovered' }));
    expect(h.llm.calls).toHaveLength(1);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('LIVE-03a: prepare-context 能看到本轮真实工具，ext-research 分工提示进入工作记忆', async () => {
    const h = await harness();
    h.ctx.provide('webui', {
      registerPage: () => () => {},
      registerRoute: () => () => {},
      registerAction: () => () => {},
      registerAuthHook: () => () => {},
    } as never);
    await h.ctx.plugin(
      { name: researchPlugin.name, inject: researchPlugin.inject.required, apply: researchPlugin.apply },
      { apiKeys: ['k1'], generalOrder: 'deepseek', techOrder: 'deepseek' } as never,
    );
    let preparedTools: string[] = [];
    h.ctx.on('bot/prepare-context', (req) => {
      preparedTools = req.tools.map((tool) => tool.name);
    });

    await h.send(groupEvent({ text: '帮我搜一下 AI 新闻', messageId: 'm-ctx-tools' }));

    expect(preparedTools).toContain('web_search');
    const userMessage = h.llm.calls[0]!.messages.find(
      (message) => message.role === 'user' && String(message.content).includes('### 自动工作记忆'),
    );
    expect(String(userMessage?.content)).toContain('【搜索分工】');
  });


  it('LIVE-07: v1 执行链已删除，入站恒走 v2 且绝不写 v1 会话历史', async () => {
    const h = await harness();
    const replies: unknown[] = [];
    await h.send(groupEvent({
      text: '旧链路',
      messageId: 'm-v1',
      reply: async (content) => { replies.push(content); },
    }));

    // v2 主链：写 atom 与 turn_traces，回复经 effects/platform.deliver 出站。
    expect(atomRows(h.db).length).toBeGreaterThan(0);
    expect(countRows(h.db, 'turn_traces')).toBe(1);
    expect(countRows(h.db, 'conversation_messages')).toBe(0);
    expect(countRows(h.db, 'message_archive')).toBe(0);
    expect(h.delivered.length).toBeGreaterThan(0);
    expect(replies).toHaveLength(0);
  });

  it('LIVE-06a: 群内旁听（未 @Bot）也会授予成员别名，私聊随后可跨群召回', async () => {
    const h = await harness();
    await h.send(groupEvent({ text: '我家猫叫团子', messageId: 'm-observe', isAtBot: false }));
    // 旁听：不生成回复，但入站事件必须落库
    const atoms = atomRows(h.db, 'qq:group:100');
    expect(atoms).toHaveLength(1);
    expect(h.delivered).toHaveLength(0);
    expect(countRows(h.db, 'turn_traces')).toBe(1);
    const alias = h.db.prepare('SELECT uid, scope_key FROM member_aliases').all() as Array<{ uid: string; scope_key: string }>;
    expect(alias).toContainEqual({ uid: 'u1', scope_key: 'qq:group:100' });

    const privateEventMsg = privateEvent({ text: '团子', messageId: 'm-private' });
    await h.send(privateEventMsg);
    // 私聊回合的 recall 也走同一条 privacy.clause；直接断言服务层召回结果
    const recall = h.ctx.get('recall');
    if (!recall) throw new Error('recall service missing');
    const result = recall.recall({
      scopeKey: 'qq:private:u1',
      viewer: { scopeKey: 'qq:private:u1', network: 'qq', chatType: 'private', uid: 'u1' },
      text: '团子',
    });
    expect(result.hits.map((hit) => hit.atomId)).toContain(atoms[0]!.id);
  });

  it('LIVE-08: 群聊未 @Bot 的纯图片/无正文消息稳定走 observe_branch（不调模型、不回复）', async () => {
    const h = await harness();
    const observed: unknown[] = [];
    h.ctx.on('bot/message-observe', (ev) => { observed.push(ev); });

    await h.send(groupEvent({
      text: '',
      // 环回地址会被 PlatformManager SSRF 拦截 → ingress 自动降级为纯文本重投，仍然只旁听
      images: [{ url: 'http://127.0.0.1/secret.png' }],
      isAtBot: false,
      isReplyToBot: false,
      messageId: 'm-observe-media',
    }));

    expect(atomRows(h.db, 'qq:group:100')).toHaveLength(1);
    expect(observed).toHaveLength(1);
    expect(h.llm.calls).toHaveLength(0);
    expect(h.delivered).toHaveLength(0);
    const trace = h.db.prepare('SELECT route, outcome FROM turn_traces').get() as { route: string; outcome: string };
    expect(trace.route).toBe('observe');
    expect(trace.outcome).toBe('observed');
  });

  it('LIVE-09: ext-session-rules 式回合规则覆盖 personaId / model 真实生效', async () => {
    const h = await harness();
    h.ctx.cognitive.personas.create({ id: 'ops', name: '运维助手', body: '你是运维助手，只说结论。' });
    h.ctx.pipeline.registerTurnRule({
      id: 'session-rules-like',
      resolve: () => ({
        personaId: 'ops',
        model: { uid: 'custom/model-x' },
        allowedTools: [],
      }),
    });

    await h.send(groupEvent({ text: '在吗', messageId: 'm-decider' }));

    expect(String(h.llm.calls[0]!.systemPrompt)).toContain('运维助手');
    expect(h.llm.calls[0]!.model).toEqual({ uid: 'custom/model-x' });
    // allowedTools=[] 时连常驻工具都不再暴露
    expect(h.llm.calls[0]!.tools).toBeUndefined();
  });

  it('LIVE-10: bot/after-llm 携带真实 usage 与阶段耗时（observability 可统计）', async () => {
    const h = await harness();
    const metas: TurnMeta[] = [];
    h.ctx.on('bot/after-llm', (_req, _reply, meta) => { if (meta) metas.push(meta); });

    await h.send(groupEvent({ text: '统计一下', messageId: 'm-meta' }));

    expect(metas).toHaveLength(1);
    expect(metas[0]!.usage).toMatchObject({
      promptTokens: 100,
      cachedTokens: 40,
      completionTokens: 10,
    });
    expect(metas[0]!.timings.compileMs).toBeGreaterThanOrEqual(0);
    expect(metas[0]!.timings.reasonMs).toBeGreaterThanOrEqual(0);
    expect(metas[0]!.timings.totalMs).toBeGreaterThanOrEqual(metas[0]!.timings.reasonMs);
  });
});
