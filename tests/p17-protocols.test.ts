import { afterEach, describe, expect, it } from 'vitest';
import { Context, type ChatMessage, type PipelineService, type ToolCall } from '../src/contracts.ts';
import { runReasonLoop } from '../src/engine/reason-loop.ts';
import { LlmRouterService } from '../src/plugins/llm-router.ts';
import { formatMcpResult } from '../plugins/ext-mcp-skills.ts';

const contexts: Context[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.root.fiber.dispose();
});

const tools = ['ping', 'pong', 'pingpong', 'bookkeeper'].map(name => ({ name, description: name, parameters: { type: 'object' } }));
const request = { task: 'chat' as const, sessionId: 'test', messages: [] as ChatMessage[], tools, onDelta() {} };

function fixture(protocol: 'openai' | 'gemini' | 'anthropic' | 'ollama', ...replies: Response[]) {
  const ctx = new Context();
  contexts.push(ctx);
  const sent: string[] = [];
  const router = new LlmRouterService(ctx, {
    endpointsConfig: {
      endpoints: [{ id: 'ep', protocol, baseUrl: 'https://fixture.invalid' }],
      roles: { chat: { primary: 'ep/main', fallback: 'ep/backup' } },
      overrides: { 'ep/main': { capabilities: { tools: true } } },
    },
    retryBaseDelayMs: 0,
    fetchImpl: async (_, init) => {
      sent.push(String(init?.body));
      return replies.shift() ?? Response.json({}, { status: 400 });
    },
  });
  return { router, sent };
}

const delta = (index?: number, id?: string, name?: string, args?: unknown) => ({ index, id, function: { name, arguments: args } });
const frame = (...items: unknown[]) => ({ choices: [{ delta: { tool_calls: items } }] });
const sse = (...frames: unknown[]) => new Response(frames.map(value =>
  `data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`).join(''),
{ headers: { 'content-type': 'text/event-stream' } });
const gemini = (...parts: unknown[]) => ({ candidates: [{ content: { parts } }] });
const geminiPart = (id?: string, n = 1) => ({ functionCall: { id, name: 'ping', args: { n } }, thoughtSignature: 'private-marker' });

async function runTurn(llm: LlmRouterService) {
  const runs: unknown[] = [];
  const runTool: PipelineService['runTool'] = async (name, args) => { runs.push({ name, args }); return 'ok'; };
  const result = await runReasonLoop({
    llm, pipeline: { runTool } as PipelineService, tools: tools.map(t => ({ ...t, async execute() { return 'ok'; } })),
    event: { platform: 'mock', chatType: 'private', sessionId: 'test', senderId: 'sender', senderName: 'Alice',
      isAtBot: false, isReplyToBot: false, text: 'ping', async reply() {} },
    onProgress() {}, systemPrompt: 'test', userText: 'ping',
  });
  return { runs, result };
}

describe('OpenAI-compatible streamed calls', () => {
  it('executes exactly once when a repeated header loses the sparse index', async () => {
    const { router, sent } = fixture('openai', sse(frame(delta(1, 'x', 'ping', '{"n":')),
      frame(delta(undefined, 'x', 'ping', '1}')), '[DONE]'), Response.json({ choices: [{ message: { content: 'done' } }] }));
    const { runs, result } = await runTurn(router);
    expect(runs).toEqual([{ name: 'ping', args: { n: 1 } }]);
    expect(result.text).toBe('done');
    expect(sent).toHaveLength(2);
  });

  it('assembles cumulative and split headers, keeping overlap and repeated argument bytes', async () => {
    const { router } = fixture('openai', sse(
      frame(delta(81, 'call_', 'pi', '{"n":'), delta(3, 'ab', 'book', '{"x":"')),
      frame(delta(3, 'bc', 'keeper', 'oo'), delta(81, 'call_end', 'ping', '1')),
      frame(delta(undefined, 'call_end', 'ping', '1}'), delta(undefined, 'abbc', undefined, 'oo"}')),
      { choices: [{ finish_reason: 'tool_calls' }] }));
    expect((await router.chat(request)).toolCalls).toEqual([
      { id: 'abbc', name: 'bookkeeper', args: { x: 'oooo' } }, { id: 'call_end', name: 'ping', args: { n: 11 } },
    ]);
  });

  it('binds a later index by exact ID, never by array position or generated ID', async () => {
    const { router } = fixture('openai', sse(
      frame(delta(undefined, 'a', 'pi', '{'), delta(undefined, 'b', 'pong', '{')),
      frame(delta(10, 'b', undefined, '}'), delta(7, 'a', 'ng', '}')), '[DONE]'));
    expect((await router.chat(request)).toolCalls).toEqual([
      { id: 'a', name: 'ping', args: {} }, { id: 'b', name: 'pong', args: {} },
    ]);
    const local = fixture('openai', sse(frame(delta(3, undefined, 'ping', '{}'), delta(5, 'call_3', 'pong', '{}')), '[DONE]'));
    const ids = (await local.router.chat(request)).toolCalls!.map(call => call.id);
    expect(new Set(ids).size).toBe(2);
    expect(ids[1]).toBe('call_3');
  });

  it('tolerates repeated header pieces and a cumulative ID on an unindexed continuation', async () => {
    const { router } = fixture('openai', sse(
      frame(delta(6, 'call_', 'pi', '{"n":')), frame(delta(6, 'part', 'ng', '1')),
      frame(delta(6, 'part', 'ng', '1')), frame(delta(undefined, 'call_part_2', 'ping', '}')), '[DONE]'));
    expect((await router.chat(request)).toolCalls).toEqual([{ id: 'call_part_2', name: 'ping', args: { n: 11 } }]);
  });

  it('does not mistake a nested argument object for the start of a new call', async () => {
    const { router } = fixture('openai', sse(
      frame(delta(6, 'call_', 'pi', '{"n":')), frame(delta(undefined, 'call_end', 'ping', '{"x":0}}')), '[DONE]'));
    expect((await router.chat(request)).toolCalls).toEqual([{ id: 'call_end', name: 'ping', args: { n: { x: 0 } } }]);
  });

  it('continues a single call without coordinates and leaves bad JSON non-executable', async () => {
    const { router } = fixture('openai', sse(frame(delta(17, undefined, 'ping', '{')),
      frame(delta(undefined, undefined, undefined, '}')), '[DONE]'),
    sse(frame(delta(17, 'x', 'ping', '{bad')), '[DONE]'));
    expect((await router.chat(request)).toolCalls).toEqual([{ id: 'call_17', name: 'ping', args: {} }]);
    expect((await router.chat(request)).toolCalls?.[0].parseError).toBeTruthy();
  });

  const pair = frame(delta(1, 'a', 'ping', '{}'), delta(8, 'b', 'pong', '{}'));
  const single = frame(delta(1, 'a', 'ping', '{}'));
  it.each<[string, unknown[]]>([
    ['conflicting index and ID', [pair, frame(delta(8, 'a', 'pong')), '[DONE]']],
    ['ID rebound to a new index', [single, frame(delta(9, 'a', 'ping')), '[DONE]']],
    ['changed ID', [frame(delta(2, 'first', 'ping')), frame(delta(2, 'second', 'ping', '{}')), '[DONE]']],
    ['changed name', [single, frame(delta(1, 'a', 'pong')), '[DONE]']],
    ['ambiguous ID extension', [frame(delta(1, 'a', 'ping'), delta(2, 'ab', 'pong')),
      frame(delta(undefined, 'abc', 'ping', '{}')), '[DONE]']],
    ['missing coordinates', [pair, frame(delta(undefined, undefined, undefined, ' ')), '[DONE]']],
    ['invalid index', [frame(delta(-1, 'id', 'ping', '{}')), '[DONE]']],
    ['malformed argument type', [frame(delta(1, 'a', 'ping', [])), '[DONE]']],
    ['truncated stream', [single]],
    ['contradictory terminal frames', [single, { choices: [{ finish_reason: 'length' }] },
      { choices: [{ finish_reason: 'tool_calls' }] }, '[DONE]']],
    ['lost SSE frame', [single, '{', '[DONE]']],
  ])('stops on %s before execution, retry or fallback', async (_, chunks) => {
    const { router, sent } = fixture('openai', sse(...chunks));
    const { runs, result } = await runTurn(router);
    expect(runs).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(result.error).toContain('ambiguous tool calls');
  });

  it('strips calls on length truncation and preserves the effective-frame flag on stream errors', async () => {
    const { router, sent } = fixture('openai', sse(single, { choices: [{ delta: { content: 'partial' }, finish_reason: 'length' }] }),
      sse(single, { error: { message: 'temporarily unavailable' } }));
    expect(await router.chat(request)).toMatchObject({ text: 'partial', toolCalls: undefined, finishReason: 'length' });
    await expect(router.chat(request)).rejects.toMatchObject({ sawEffectiveFrame: true, retryable: false });
    expect(sent).toHaveLength(2);
  });
});

function history(calls: ToolCall[]): ChatMessage[] {
  return [{ role: 'assistant', toolCalls: calls, content: '' }, ...calls.map((call, i) =>
    ({ role: 'tool' as const, name: call.name, toolCallId: call.id, content: `result ${i}` })).reverse()];
}

describe('Gemini call identity', () => {
  it('keeps original IDs through the reason loop, not internal signatures', async () => {
    const { router, sent } = fixture('gemini', Response.json(gemini(geminiPart('raw'))), Response.json(gemini({ text: 'done' })));
    expect((await runTurn(router)).result.text).toBe('done');
    expect(JSON.parse(sent[1]).contents).toEqual(expect.arrayContaining([
      { role: 'model', parts: [{ functionCall: { id: 'raw', name: 'ping', args: { n: 1 } } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'raw', name: 'ping', response: { result: 'ok' } } }] },
    ]));
    expect(sent[1]).not.toMatch(/private-marker|geminiCallId|thoughtSignature/);
  });

  it('pairs reversed same-name SSE results, including a real ID shaped like a generated one', async () => {
    const { router, sent } = fixture('gemini', sse(gemini(geminiPart()), gemini(geminiPart('gemini_call_0', 2), geminiPart('b', 3))),
      Response.json(gemini({ text: 'ok' })));
    const calls = (await router.chat(request)).toolCalls!;
    expect(new Set(calls.map(call => call.id)).size).toBe(3);
    expect(calls[0].geminiCallId).toBeUndefined();
    await router.chat({ ...request, messages: history(calls) });
    expect(JSON.parse(sent[1]).contents).toEqual([
      { role: 'model', parts: [
        { functionCall: { name: 'ping', args: { n: 1 } } },
        { functionCall: { name: 'ping', id: 'gemini_call_0', args: { n: 2 } } },
        { functionCall: { name: 'ping', id: 'b', args: { n: 3 } } },
      ] },
      { role: 'user', parts: [
        { functionResponse: { name: 'ping', id: 'b', response: { result: 'result 2' } } },
        { functionResponse: { name: 'ping', id: 'gemini_call_0', response: { result: 'result 1' } } },
        { functionResponse: { name: 'ping', response: { result: 'result 0' } } },
      ] },
    ]);
  });

  it('omits invalid, unmarked, mismatching and dangling IDs, including on ID reuse', async () => {
    const { router, sent } = fixture('gemini', Response.json(gemini({ text: 'ok' })));
    const call = { id: 'local', name: 'ping', args: {} };
    const messages: ChatMessage[] = [
      ...history([{ ...call, geminiCallId: 'local' }]), ...history([call]),
      ...history([{ ...call, geminiCallId: 'other' }, { ...call, id: ' ', geminiCallId: ' ' }]),
      { role: 'assistant', content: '', toolCalls: [{ ...call, id: 'dangling', geminiCallId: 'dangling' }] },
    ];
    await router.chat({ ...request, messages });
    expect(sent[0].match(/"id":/g)).toHaveLength(2);
    expect(sent[0]).not.toMatch(/other|dangling|geminiCallId/);
  });

  it('refuses duplicate provider IDs before sending either call to tools', async () => {
    const { router, sent } = fixture('gemini', Response.json(gemini(geminiPart('same'), geminiPart('same', 2))));
    expect((await runTurn(router)).runs).toEqual([]);
    expect(sent).toHaveLength(1);
  });

  it('refuses duplicate results and mismatched names before transport', async () => {
    const { router, sent } = fixture('gemini');
    const messages = history([{ id: 'x', geminiCallId: 'x', name: 'ping', args: {} }]);
    await expect(router.chat({ ...request, messages: [...messages, messages[1]] })).rejects.toThrow('ID 重复');
    await expect(router.chat({ ...request, messages: [messages[0], { ...messages[1], name: 'pong' }] })).rejects.toThrow('不匹配');
    expect(sent).toHaveLength(0);
  });

  it('does not send local markers or internal fields to another protocol', async () => {
    const extra = { id: 'x', name: 'ping', args: {}, geminiCallId: 'x', thoughtSignature: 'private-marker' };
    const messages = history([extra]);
    for (const [protocol, response] of [
      ['openai', { choices: [{ message: { content: 'ok' } }] }],
      ['anthropic', { content: [{ type: 'text', text: 'ok' }] }],
      ['ollama', { message: { content: 'ok' } }],
    ] as const) {
      const { router, sent } = fixture(protocol, Response.json(response));
      await router.chat({ ...request, messages });
      expect(sent[0]).not.toMatch(/private-marker|geminiCallId|thoughtSignature/);
    }
  });
});

describe('MCP result formatting', () => {
  it('keeps false, zero, CJK and empty objects when content is empty, absent or invalid', () => {
    for (const structuredContent of [false, 0, { 库存: 0, 可用: false }, {}]) {
      for (const content of [[], undefined, [null, {}, { type: 'unknown' }, { type: 'text', text: '  ' }, { type: 'image' }]]) {
        expect(formatMcpResult({ content, structuredContent, _meta: 'private' })).toBe(JSON.stringify(structuredContent));
      }
    }
  });
  it('keeps valid blocks, avoids duplicates and preserves the error marker and clipping threshold', () => {
    const image = { type: 'image', mimeType: 'image/png', data: 'abc' };
    expect(formatMcpResult({ content: [null, { type: 'text', text: 'ok' }, image], structuredContent: { duplicate: true } }))
      .toBe(`ok\n${JSON.stringify(image)}`);
    expect(formatMcpResult({ isError: true, content: [], structuredContent: {} })).toBe('MCP Error: {}');
    const value = '界'.repeat(40_000);
    expect(formatMcpResult({ isError: true, content: [], structuredContent: { value } }))
      .toBe(('MCP Error: ' + JSON.stringify({ value })).slice(0, 32768) + '\n...(truncated)');
  });
});
