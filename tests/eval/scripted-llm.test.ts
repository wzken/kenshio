import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { ChatRequest, UnifiedMessageEvent } from '../../src/contracts.ts';
import { createEvalEngine, createScriptedLlm } from '../../src/eval/engine-harness.ts';
import { createRunner } from '../../src/eval/runner.ts';
import type { EvalScenario } from '../../src/eval/types.ts';

const request: ChatRequest = { task: 'chat', sessionId: 'web:private:test', messages: [{ role: 'user', content: 'atom=abc-123' }] };

function scenario(): EvalScenario {
  return {
    id: 'tools/real-builtin-01', tier: 'tools', source: 'synthetic',
    session: { platform: 'webchat', chatType: 'private', sessionId: 'web:private:test', senderId: 'test', senderName: 'Tester' },
    setup: { llmScript: [
      { toolCalls: [{ name: 'memory_save', args: { content: '真实内置工具写入的事实' } }] },
      { text: '已记录' },
    ] },
    turns: [{ text: '请记住这个事实' }], expect: { shouldReply: true },
  };
}

describe('strict scripted LLM', () => {
  it('throws on exhausted scripts and asserts unused replies', async () => {
    const empty = createScriptedLlm([]);
    await expect(empty.service.chat(request)).rejects.toThrow('script exhausted');
    expect(() => empty.assertConsumed()).toThrow('script exhausted');
    const pending = createScriptedLlm([{ text: 'one' }, { text: 'two' }]);
    await pending.service.chat(request);
    expect(() => pending.assertConsumed()).toThrow('1 unconsumed');
    await pending.service.chat(request);
    expect(() => pending.assertConsumed()).not.toThrow();
  });

  it('injects classified errors and makes hangs abortable', async () => {
    const failing = createScriptedLlm([{ type: 'throw', code: 'SERVER', message: 'scripted 503' }]);
    await expect(failing.service.chat(request)).rejects.toMatchObject({ code: 'SERVER', retryable: true });
    failing.assertConsumed();
    const controller = new AbortController();
    const hanging = createScriptedLlm([{ type: 'hang' }]);
    const response = hanging.service.chat({ ...request, signal: controller.signal });
    controller.abort(new Error('stop'));
    await expect(response).rejects.toThrow('stop');
    hanging.assertConsumed();
  });

  it('resolves nested argument placeholders exclusively from the real request', async () => {
    const llm = createScriptedLlm([{ toolCalls: [{ name: 'lookup', args: { nested: ['{{fromRequest:atom=([a-z0-9-]+)}}'] } }] }]);
    const response = await llm.service.chat(request);
    expect(response.toolCalls?.[0]?.args).toEqual({ nested: ['abc-123'] });
    llm.assertConsumed();
    const missing = createScriptedLlm([{ toolCalls: [{ name: 'lookup', args: { id: '{{fromRequest:missing=(.+)}}' } }] }]);
    await expect(missing.service.chat(request)).rejects.toThrow('pattern did not match');
  });

  it('executes builtin memory_save against the real cognitive ledger', async () => {
    const engine = await createEvalEngine(scenario(), { timeoutMs: 1000 });
    try {
      const event: UnifiedMessageEvent = {
        platform: 'webchat', chatType: 'private', sessionId: 'web:private:test', senderId: 'test', senderName: 'Tester',
        messageId: 'builtin-eval', text: '请记住这个事实', isAtBot: false, isReplyToBot: false, reply: async () => {},
      };
      await engine.runTurn(event);
      engine.assertConsumed();
      expect(engine.db.prepare("SELECT content FROM atoms WHERE content = '真实内置工具写入的事实'").get()).toBeDefined();
      expect(engine.toolRuns).toContainEqual({ name: 'memory_save', ok: true, turn: 1 });
    } finally {
      await engine.close();
    }
  });

  it('mounts real approval and governance plugins and rejects invalid plugin ids', async () => {
    const input = scenario();
    input.setup!.plugins = ['approval', 'governance'];
    input.setup!.pluginConfigs = { approval: { defaultPolicy: 'never' }, governance: { strangerGuardEnabled: false } };
    const makeDirectory = vi.spyOn(fs, 'mkdtempSync');
    try {
      const run = await createRunner().runScenario(input);
      expect(run.error).toBeUndefined();
      expect(run.turns[0]?.reply).toBe('已记录');
      const ownedDirectories = makeDirectory.mock.results.map((result) => result.value as string);
      expect(ownedDirectories).toHaveLength(1);
      for (const directory of ownedDirectories) expect(fs.existsSync(directory)).toBe(false);
    } finally {
      makeDirectory.mockRestore();
    }
    input.setup!.plugins = ['nonexistent'];
    expect((await createRunner().runScenario(input)).error).toContain('未知场景插件');
    await expect(createEvalEngine(input, { timeoutMs: 1000 })).rejects.toThrow('未知场景插件');
  });

  it('keeps another private scope out of real builtin recall results', async () => {
    const input = scenario();
    input.setup!.memories = [
      { content: '月饼口味是豆沙', scopeKey: 'web:private:test' },
      { content: '月饼秘密配方是松露', scopeKey: 'web:private:another' },
    ];
    input.setup!.llmScript = [
      { toolCalls: [{ name: 'memory_recall', args: { query: '月饼' } }] },
      { text: '已检索' },
    ];
    const engine = await createEvalEngine(input, { timeoutMs: 1000 });
    try {
      await engine.runTurn({
        platform: 'webchat', chatType: 'private', sessionId: 'web:private:test', senderId: 'test', senderName: 'Tester',
        messageId: 'privacy-eval', text: '查找月饼记忆', isAtBot: false, isReplyToBot: false, reply: async () => {},
      });
      engine.assertConsumed();
      expect(engine.toolRuns).toContainEqual({ name: 'memory_recall', ok: true, turn: 1 });
      const toolMessages = engine.llmCalls[1]!.messages.filter((message) => message.role === 'tool');
      expect(JSON.stringify(toolMessages)).toContain('豆沙');
      expect(JSON.stringify(toolMessages)).not.toContain('松露');
    } finally {
      await engine.close();
    }
  });

  it('times out a scripted hanging model through the real turn runner', async () => {
    const input = scenario();
    input.setup!.llmScript = [{ type: 'hang' }];
    const run = await createRunner({ timeoutMs: 40 }).runScenario(input);
    expect(run.error ?? run.turns[0]?.error).toMatch(/超时|TIMEOUT|deadline/i);
  });
});
