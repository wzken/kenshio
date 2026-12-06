import { afterEach, describe, expect, it } from 'vitest';
import type { ChatRequest, LlmService, ScopeKey, ToolSpec } from '../../src/contracts.ts';
import { createProactiveReplyGenerator } from '../../src/engine/proactive/reply.ts';
import type { FollowupDirectiveRecord } from '../../src/engine/proactive/scheduler.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { createWorkingMemoryAssembler } from '../../src/ledger/working-memory.ts';
import { createRecentHistoryService } from '../../src/ledger/recent-history.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const SCOPE = 'qq:group:100' as ScopeKey;

describe('proactive reply working memory', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup(residentTools?: () => readonly ToolSpec[]) {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const personas = createCognitiveLedger(db).personas;
    const workingMemory = createWorkingMemoryAssembler(db, { recentHistory: createRecentHistoryService(db) });
    const recall = createRecallService(db);
    const calls: ChatRequest[] = [];
    let reply = '主动跟进消息';
    const llm: LlmService = {
      async chat(request) {
        calls.push(request);
        return { text: reply };
      },
      resolveModelInfo(_task, model) {
        return {
          uid: model ?? 'fake/chat',
          contextWindow: 128_000,
          maxTokens: 2048,
          capabilities: {
            vision: true,
            tools: true,
            jsonMode: true,
            reasoning: false,
            embedding: false,
          },
        };
      },
      async judge() {
        return {};
      },
      async embed() {
        throw new Error('unused');
      },
      embedProfile() {
        return undefined;
      },
      async transcribe() {
        throw new Error('unused');
      },
    };
    const generator = createProactiveReplyGenerator({
      personas,
      getWorkingMemory: () => workingMemory,
      getRecall: () => recall,
      llm,
      now: () => NOW,
      ...(residentTools ? { residentTools } : {}),
    });
    return {
      db,
      calls,
      generator,
      personas,
      setReply: (value: string) => {
        reply = value;
      },
    };
  }

  it.each(['bound', 'global default'] as const)('uses the %s isolated brain for recalled memories, recent messages and directives', async (mode) => {
    const { db, calls, generator, personas } = setup();
    personas.create({ id: 'kenshio', name: '栞汐', body: '共享角色' });
    personas.create({ id: 'a', name: '甲', body: '角色甲', memoryMode: 'persona' });
    if (mode === 'bound') personas.bindSession(SCOPE, 'a');
    else personas.setDefault('a');
    for (const [id, personaId, content] of [
      ['shared', undefined, '共享秘密咖啡'], ['a', 'a', '角色甲咖啡'], ['b', 'b', '角色乙秘密咖啡'],
    ] as const) {
      seedAtom(db, { id, personaId, scopeKey: SCOPE, content, authorId: 'u1', createdAt: NOW - 1000 });
    }
    await generator({
      scopeKey: SCOPE, motive: 'follow_up', actionTier: 'full_text', maxChars: 300,
      directives: [
        { atomId: 'own', personaId: 'a', scopeKey: SCOPE, visibility: 'group_shared', dueAt: NOW, reason: '甲的跟进', attempts: 0 },
        { atomId: 'foreign', personaId: 'b', scopeKey: SCOPE, visibility: 'group_shared', dueAt: NOW, reason: '乙的秘密', attempts: 0 },
      ],
    });
    const request = JSON.stringify(calls[0]);
    expect(request).toContain('角色甲咖啡');
    expect(request).toContain('甲的跟进');
    expect(request).not.toContain('共享秘密');
    expect(request).not.toContain('角色乙秘密');
    expect(request).not.toContain('乙的秘密');
  });

  it('sends segment 3 auto memory and segment 4 current stimulus to llm.chat', async () => {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    seedAtom(db, {
      id: 'recall-interview',
      scopeKey: SCOPE,
      content: '用户昨天说今天下午有面试',
      authorId: 'user-1',
      authorName: 'Alice',
      createdAt: NOW - 60_000,
    });
    const personas = createCognitiveLedger(db).personas;
    const workingMemory = createWorkingMemoryAssembler(db, { recentHistory: createRecentHistoryService(db) });
    const recall = createRecallService(db);
    const calls: ChatRequest[] = [];
    const llm: LlmService = {
      async chat(request) {
        calls.push(request);
        return { text: '面试顺利吗？' };
      },
      resolveModelInfo(_task, model) {
        return {
          uid: model ?? 'fake/chat',
          contextWindow: 128_000,
          maxTokens: 2048,
          capabilities: {
            vision: true,
            tools: true,
            jsonMode: true,
            reasoning: false,
            embedding: false,
          },
        };
      },
      async judge() {
        return {};
      },
      async embed() {
        throw new Error('unused');
      },
      embedProfile() {
        return undefined;
      },
      async transcribe() {
        throw new Error('unused');
      },
    };
    const generator = createProactiveReplyGenerator({
      personas,
      getWorkingMemory: () => workingMemory,
      getRecall: () => recall,
      llm,
      now: () => NOW,
    });
    const directives: FollowupDirectiveRecord[] = [{
      atomId: 'followup-interview',
      scopeKey: SCOPE,
      visibility: 'group_shared',
      dueAt: NOW,
      reason: '问问他今天面试的结果',
      attempts: 0,
    }];

    const result = await generator({
      scopeKey: SCOPE,
      motive: 'follow_up',
      actionTier: 'full_text',
      maxChars: 300,
      directives,
    });
    expect(result.text).toBe('面试顺利吗？');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.messages[0]!.content).toContain('### 近期现场窗');
    const message = calls[0]!.messages[1]!;
    const content = typeof message.content === 'string'
      ? message.content
      : message.content.map((part) => part.type === 'text' ? part.text : '').join('\n');
    expect(message.role).toBe('user');
    expect(content).toContain('### 自动工作记忆');
    expect(content).toContain('### 跟进事项');
    expect(content).toContain('问问他今天面试的结果');
    expect(content).toContain('### 当前刺激');
    expect(content).toContain('（主动接话）');
    expect(content).toContain('现在由你主动开口');
    expect(content.indexOf('### 自动工作记忆')).toBeLessThan(content.indexOf('### 当前刺激'));
    expect(content.indexOf('### 当前刺激')).toBeLessThan(content.indexOf('现在由你主动开口'));
    expect(calls[0]!.systemPrompt).not.toContain('### 自动工作记忆');
    expect(calls[0]!.systemPrompt).not.toContain('### 当前刺激');
  });

  it('uses resident tool schemas in the stable prefix', async () => {
    const resident: ToolSpec = {
      name: 'load_skill',
      description: '按需加载技能',
      parameters: { type: 'object', properties: { name: { type: 'string' } } },
      resident: true,
      async execute() {
        return 'skill';
      },
    };
    const { calls, generator } = setup(() => [resident]);
    await generator({
      scopeKey: SCOPE,
      motive: 'interest',
      actionTier: 'short_text',
      maxChars: 60,
      directives: [],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.systemPrompt).toContain('load_skill');
    expect(calls[0]!.systemPrompt).toContain('按需加载技能');
  });

  it.each(['all', 'selected', 'none'] as const)('filters proactive schemas using scope persona mode %s', async (toolMode) => {
    const resident = ['policy_first', 'policy_second'].map((name): ToolSpec => ({
      name, description: name, resident: true,
      parameters: { type: 'object', properties: {} },
      execute: async () => 'done',
    }));
    const { calls, generator, personas } = setup(() => resident);
    personas.create({ id: 'proactive-policy', name: 'Proactive policy', body: 'Test persona', toolMode, selectedTools: ['policy_first'] });
    personas.bindSession(SCOPE, 'proactive-policy');

    await generator({
      scopeKey: SCOPE,
      motive: 'interest',
      actionTier: 'short_text',
      maxChars: 60,
      directives: [],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.systemPrompt?.includes('policy_first')).toBe(toolMode !== 'none');
    expect(calls[0]!.systemPrompt?.includes('policy_second')).toBe(toolMode === 'all');
  });

  it('strictly caps output at maxChars and keeps the anti-assistant instruction', async () => {
    const { calls, generator, setReply } = setup();
    setReply('这是非常长的一段主动回复，用来验证硬截断不会超过配置字数。');
    const result = await generator({
      scopeKey: SCOPE,
      motive: 'interest',
      actionTier: 'short_text',
      maxChars: 12,
      signalHint: '兴趣话题：咖啡',
      directives: [],
    });
    expect([...(result.text ?? '')]).toHaveLength(20);
    expect(result.text?.endsWith('…')).toBe(true);
    const content = calls[0]!.messages[1]!.content;
    const body = typeof content === 'string'
      ? content
      : content.map((part) => part.type === 'text' ? part.text : '').join('\n');
    expect(body).toContain('不要“作为AI”口吻');
    expect(body).toContain('兴趣话题：咖啡');
  });

  it('respects antiAssistantTone=false while keeping the tier instruction', async () => {
    const { calls, generator } = setup();
    await generator({
      scopeKey: SCOPE,
      motive: 'interest',
      actionTier: 'short_text',
      maxChars: 60,
      antiAssistantTone: false,
      signalHint: '兴趣话题：咖啡',
      directives: [],
    });
    const content = calls[0]!.messages[1]!.content;
    const body = typeof content === 'string'
      ? content
      : content.map((part) => part.type === 'text' ? part.text : '').join('\n');
    expect(body).toContain('只回 1~2 句自然口语');
    expect(body).not.toContain('不要“作为AI”口吻');
  });
});
