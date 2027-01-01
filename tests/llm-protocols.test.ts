import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type LlmUsage } from '../src/contracts.ts';
import { TimeoutReason } from '../src/engine/timeout.ts';
import * as llmRouterPlugin from '../src/plugins/llm-router.ts';
import {
  buildSanitizedOpenAiMessages,
  LlmRouterService,
  type EndpointsFileConfig,
  type ModelCatalogEntry,
  type OpenAiWireMessage,
} from '../src/plugins/llm-router.ts';
import {
  callOpenAiChat,
  LLM_STREAM_IDLE_MS,
} from '../src/plugins/llm-router/openai-driver.ts';
import { classifyLlmError } from '../src/plugins/llm-router/routing.ts';
import { callAnthropicChat } from '../src/plugins/llm-router/anthropic-driver.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function streamResponse(chunks: string[], contentType: string): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': contentType } });
}

function getHeader(headers: HeadersInit | undefined, key: string): string | undefined {
  if (!headers) return undefined;
  const h = new Headers(headers);
  return h.get(key) ?? undefined;
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);

describe('llm-router multi-protocol drivers (gemini, anthropic, ollama, embed_vision, fallback)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  function makeTempDataDir(): { dataDir: string; mediaDir: string; validPng: string; secretFile: string } {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-proto-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mediaDir = path.join(dataDir, 'media-cache');
    fs.mkdirSync(mediaDir, { recursive: true });
    const validPng = path.join(mediaDir, 'cat.png');
    fs.writeFileSync(validPng, PNG_BYTES);
    const secretFile = path.join(dataDir, 'endpoints.json');
    fs.writeFileSync(secretFile, JSON.stringify({
      schemaVersion: 3, roles: {}, embedProfiles: {}, overrides: {}, ignoredUids: [],
      endpoints: [{ id: 'secret', protocol: 'openai', baseUrl: 'https://example.test', apiKey: 'SUPER_SECRET_TOKEN' }],
    }), 'utf8');
    return { dataDir, mediaDir, validPng, secretFile };
  }

  // ==================== GEMINI ====================

  it('Gemini: chat with x-goog-api-key header, vision inlineData security, tools round-trip, judge JSON, and cachedTokens', async () => {
    const { dataDir, validPng, secretFile } = makeTempDataDir();
    const seenRequests: Array<{ url: string; headers: HeadersInit | undefined; body: Record<string, unknown> }> = [];

    const mockFetch: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      seenRequests.push({ url: urlStr, headers: init?.headers, body });

      if (seenRequests.length === 1) {
        return jsonResponse({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  { text: 'thinking about weather', thought: true },
                  { text: 'Checking weather...' },
                  { functionCall: { name: 'get_weather', args: { city: 'Tokyo' } } },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 120,
            cachedContentTokenCount: 80,
            candidatesTokenCount: 25,
            thoughtsTokenCount: 5,
          },
        });
      }

      return jsonResponse({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: JSON.stringify({ shouldReply: { probability: 0.9 } }) }],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10 },
      });
    };

    const ctx = new Context();
    const usages: LlmUsage[] = [];
    ctx.on('llm/usage', (u) => usages.push(u));
    await ctx.plugin(llmRouterPlugin, {
      dataDir,
      fetchImpl: mockFetch,
      endpointsConfig: {
        endpoints: [
          {
            id: 'gem',
            protocol: 'gemini',
            baseUrl: 'https://generativelanguage.googleapis.com',
            apiKey: 'gem-secret-key',
          },
        ],
        roles: {
          vision: { primary: 'gem/gemini-2.5-flash', params: { temperature: 0.4, topP: 0.9, maxTokens: 512 } },
          judge: { primary: 'gem/gemini-2.5-flash' },
        },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    const res = await ctx.llm.chat({
      task: 'vision',
      sessionId: 'group:1',
      systemPrompt: 'You are Kenshio.',
      tools: [
        {
          name: 'get_weather',
          description: 'Get weather by city',
          parameters: {
            $schema: 'http://json-schema.org/draft-07/schema#',
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
            additionalProperties: false,
          },
        },
      ],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look at this cat' },
            { type: 'image', path: validPng },
            { type: 'image', path: secretFile },
          ],
        },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'tc1', name: 'get_weather', args: { city: 'Osaka' } }],
        },
        { role: 'tool', toolCallId: 'tc1', name: 'get_weather', content: 'Cloudy 19C' },
      ],
    });

    expect(res.text).toBe('Checking weather...');
    expect(res.reasoning).toBe('thinking about weather');
    expect(res.toolCalls).toEqual([{ id: 'gemini_call_0', name: 'get_weather', args: { city: 'Tokyo' } }]);
    expect(res.usage?.promptTokens).toBe(120);
    expect(res.usage?.cachedTokens).toBe(80);
    expect(res.usage?.completionTokens).toBe(30);
    expect(usages).toHaveLength(1);

    const req1 = seenRequests[0];
    expect(req1.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
    expect(req1.url).not.toContain('gem-secret-key');
    expect(getHeader(req1.headers, 'x-goog-api-key')).toBe('gem-secret-key');
    expect(req1.body.systemInstruction).toEqual({ parts: [{ text: 'You are Kenshio.' }] });
    expect(req1.body.generationConfig).toEqual({ temperature: 0.4, topP: 0.9, maxOutputTokens: 512 });
    expect(req1.body.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: 'get_weather',
            description: 'Get weather by city',
            parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
          },
        ],
      },
    ]);

    const contents = req1.body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(contents[0].role).toBe('user');
    expect(contents[0].parts).toEqual([
      { text: 'Look at this cat' },
      { inlineData: { mimeType: 'image/png', data: PNG_BYTES.toString('base64') } },
      { text: '[图片]' }, // secretFile blocked by sanitize.ts!
    ]);
    expect(JSON.stringify(req1.body)).not.toContain('SUPER_SECRET_TOKEN');
    expect(contents[1]).toEqual({
      role: 'model',
      parts: [{ functionCall: { name: 'get_weather', args: { city: 'Osaka' } } }],
    });
    expect(contents[2]).toEqual({
      role: 'user',
      parts: [{ functionResponse: { name: 'get_weather', response: { result: 'Cloudy 19C' } } }],
    });

    // judge() triggers responseMimeType: 'application/json'
    const judgeRes = await ctx.llm.judge({
      state: { text: 'hello' },
      questions: { shouldReply: { kind: 'boolean', instruction: 'Reply?' } },
    });
    expect(judgeRes.shouldReply).toEqual({ kind: 'boolean', probability: 0.9 });
    expect((seenRequests[1].body.generationConfig as Record<string, unknown>).responseMimeType).toBe(
      'application/json',
    );
  });

  it('Gemini: SSE streaming, batch/single embed with outputDimensionality + MRL, and L1 discovery', async () => {
    const seenUrls: string[] = [];
    const seenBodies: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      seenUrls.push(urlStr);
      expect(urlStr).not.toContain('key=');
      expect(getHeader(init?.headers, 'x-goog-api-key')).toBe('gk-123');

      if (urlStr.includes(':streamGenerateContent?alt=sse')) {
        return streamResponse(
          [
            'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"plan ","thought":true}]}}]}\n\n',
            'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hello "}]}}]}\n\n',
            'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Gemini"}]}}],"usageMetadata":{"promptTokenCount":40,"cachedContentTokenCount":20,"candidatesTokenCount":8}}\n\n',
          ],
          'text/event-stream',
        );
      }
      if (urlStr.includes(':batchEmbedContents')) {
        seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({
          embeddings: [
            { values: [3, 4, 99, 99] },
            { values: [0, 5, 12, 88] },
          ],
        });
      }
      if (urlStr.includes(':embedContent')) {
        seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({ embedding: { values: [6, 8] } });
      }
      if (urlStr.endsWith('/v1beta/models')) {
        return jsonResponse({
          models: [
            {
              name: 'models/gemini-2.5-pro',
              inputTokenLimit: 1048576,
              supportedGenerationMethods: ['generateContent', 'countTokens'],
              thinking: true,
            },
            {
              name: 'models/text-embedding-004',
              inputTokenLimit: 2048,
              supportedGenerationMethods: ['embedContent'],
            },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${urlStr}`);
    };

    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      fetchImpl: mockFetch,
      endpointsConfig: {
        endpoints: [{ id: 'gem', protocol: 'gemini', baseUrl: 'https://gem.local/v1beta', apiKey: 'gk-123' }],
        roles: { chat: { primary: 'gem/gemini-2.5-pro' } },
        embedProfiles: {
          text: {
            id: 'gem-mrl',
            modality: 'text',
            modelUid: 'gem/text-embedding-004',
            dim: 2,
            mrl: true,
            hotDim: 2,
            coldDim: 2,
            coldType: 'float',
            queryPrefix: '',
            docPrefix: '',
            maxTokens: 2048,
          },
        },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    // 1. SSE Streaming
    const deltas: Array<{ text?: string; reasoning?: string }> = [];
    const chatRes = await ctx.llm.chat({
      task: 'chat',
      sessionId: 's-gem-sse',
      messages: [{ role: 'user', content: 'hi' }],
      onDelta: (d) => deltas.push(d),
    });
    expect(chatRes.text).toBe('Hello Gemini');
    expect(chatRes.reasoning).toBe('plan ');
    expect(deltas).toEqual([{ reasoning: 'plan ' }, { text: 'Hello ' }, { text: 'Gemini' }]);
    expect(chatRes.usage?.cachedTokens).toBe(20);

    // 2. Batch embed with MRL truncation & L2 normalization
    const batchRes = await ctx.llm.embed({ texts: ['doc1', 'doc2'], kind: 'document' });
    expect(batchRes.vectors).toHaveLength(2);
    expect(batchRes.vectors[0].length).toBe(2);
    expect(batchRes.vectors[0][0]).toBeCloseTo(0.6, 5);
    expect(batchRes.vectors[0][1]).toBeCloseTo(0.8, 5);
    expect(batchRes.vectors[1][0]).toBeCloseTo(0, 5);
    expect(batchRes.vectors[1][1]).toBeCloseTo(1, 5);
    const reqList = seenBodies[0].requests as Array<Record<string, unknown>>;
    expect(reqList[0].outputDimensionality).toBe(2);
    expect(reqList[0].taskType).toBe('RETRIEVAL_DOCUMENT');

    // 3. Single embed uses :embedContent
    const singleRes = await ctx.llm.embed({ texts: ['query1'], kind: 'query' });
    expect(singleRes.vectors).toHaveLength(1);
    expect(singleRes.vectors[0][0]).toBeCloseTo(0.6, 5);
    expect(seenBodies[1].taskType).toBe('RETRIEVAL_QUERY');
    expect(seenUrls.some((u) => u.endsWith(':embedContent'))).toBe(true);

    // 4. L1 Discovery
    const router = ctx.get('llm') as LlmRouterService;
    const discovered = await router.refreshEndpointCatalog('gem');
    expect(discovered).toHaveLength(2);
    const pro = discovered.find((m) => m.modelId === 'gemini-2.5-pro')!;
    expect(pro.contextWindow).toBe(1048576);
    expect(pro.capabilities).toEqual({
      vision: true,
      tools: true,
      jsonMode: true,
      reasoning: true,
      embedding: false,
      decision: false,
    });
    const emb = discovered.find((m) => m.modelId === 'text-embedding-004')!;
    expect(emb.contextWindow).toBe(2048);
    expect(emb.capabilities.embedding).toBe(true);
    expect(emb.capabilities.tools).toBe(false);

    const info = ctx.llm.resolveModelInfo('chat', 'gem/gemini-2.5-pro');
    expect(info.uid).toBe('gem/gemini-2.5-pro');
    expect(info.contextWindow).toBe(1048576);
    expect(info.maxTokens).toBe(2048);
    expect(info.capabilities.tools).toBe(true);
  });

  // ==================== ANTHROPIC ====================

  it('Anthropic: S1/S2 KV-Cache breakpoints, no <ephemeral_context> scan, tools, vision, usage, and discovery', async () => {
    const { dataDir, validPng, secretFile } = makeTempDataDir();
    const sentBodies: Array<Record<string, unknown>> = [];
    const seenHeaders: Array<HeadersInit | undefined> = [];

    const mockFetch: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      seenHeaders.push(init?.headers);
      if (urlStr.endsWith('/v1/models')) {
        return jsonResponse({
          data: [{ id: 'claude-sonnet-4-20250514', display_name: 'Claude Sonnet 4', max_input_tokens: 200000 }],
        });
      }
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return jsonResponse({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Let me check tools' },
          { type: 'text', text: 'Calling tool now.' },
          { type: 'tool_use', id: 'toolu_01', name: 'search', input: { q: 'kenshio' } },
        ],
        usage: {
          input_tokens: 50,
          cache_creation_input_tokens: 100,
          cache_read_input_tokens: 350,
          output_tokens: 45,
        },
      });
    };

    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      dataDir,
      fetchImpl: mockFetch,
      endpointsConfig: {
        endpoints: [
          {
            id: 'ant',
            protocol: 'anthropic',
            baseUrl: 'https://api.anthropic.com',
            apiKey: 'sk-ant-test',
          },
        ],
        roles: { chat: { primary: 'ant/claude-sonnet-4-20250514' } },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    // Case 1: S1 systemBlocks -> S2 history -> S3/S4 current user (with images & tools)
    const res1 = await ctx.llm.chat({
      task: 'chat',
      sessionId: 'group:42',
      systemPrompt: 'S1 Static Persona',
      systemBlocks: [
        { text: 'S1 Static Persona', cache: true },
        { text: 'S1 Static Extra', cache: false },
      ],
      toolChoice: 'none',
      tools: [
        { name: 'calc', description: 'calc', parameters: { type: 'object', properties: {} } },
        { name: 'search', description: 'search', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
      ],
      messages: [
        { role: 'user', content: 'S2 Group Profile' },
        {
          role: 'assistant',
          content: 'let me check',
          toolCalls: [{ id: 'toolu_prev', name: 'calc', args: { x: 1 } }],
        },
        { role: 'tool', toolCallId: 'toolu_prev', name: 'calc', content: '2' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'current question' },
            { type: 'image', path: validPng },
            { type: 'image', url: 'https://cdn.example/pic.jpg' },
            { type: 'image', path: secretFile },
          ],
        },
      ],
    });

    expect(getHeader(seenHeaders[0], 'x-api-key')).toBe('sk-ant-test');
    expect(getHeader(seenHeaders[0], 'anthropic-version')).toBe('2023-06-01');

    // Verify S1 systemBlocks: 只有显式 cache:true 的块带断点，没有 <ephemeral_context> 扫描。
    const body1 = sentBodies[0];
    expect(body1.system).toEqual([
      { type: 'text', text: 'S1 Static Persona', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'S1 Static Extra' },
    ]);

    // Verify S1 tools breakpoint: only last tool has cache_control!
    const tools1 = body1.tools as Array<Record<string, unknown>>;
    expect(tools1).toHaveLength(2);
    expect(tools1[0].cache_control).toBeUndefined();
    expect(tools1[1].cache_control).toEqual({ type: 'ephemeral' });
    expect(body1.tool_choice).toEqual({ type: 'none' });

    // Verify S2 breakpoint: 第一条历史消息（S2）带断点，后续 S3/S4 不带。
    const msgs1 = body1.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(msgs1.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(msgs1[0].content).toEqual([
      { type: 'text', text: 'S2 Group Profile', cache_control: { type: 'ephemeral' } },
    ]);
    // Assistant tool_use + user tool_result
    expect(msgs1[1].content[1]).toEqual({ type: 'tool_use', id: 'toolu_prev', name: 'calc', input: { x: 1 } });
    expect(msgs1[2].content[0]).toEqual({ type: 'tool_result', tool_use_id: 'toolu_prev', content: '2' });
    // 当前用户消息与前一条 tool_result 合并，且不带 cache_control；images mapped & secret blocked!
    expect(msgs1[2].content[1]).toEqual({ type: 'text', text: 'current question' });
    expect(msgs1[2].content[2]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: PNG_BYTES.toString('base64') },
    });
    expect(msgs1[2].content[3]).toEqual({
      type: 'image',
      source: { type: 'url', url: 'https://cdn.example/pic.jpg' },
    });
    expect(msgs1[2].content[4]).toEqual({ type: 'text', text: '[图片]' });
    expect(msgs1[2].content.every((b) => b.cache_control === undefined)).toBe(true);
    expect(JSON.stringify(body1)).not.toContain('SUPER_SECRET_TOKEN');

    // Verify response parsing & exact Anthropic usage math: promptTokens = 50 + 100 + 350 = 500, cachedTokens = 350
    expect(res1.text).toBe('Calling tool now.');
    expect(res1.reasoning).toBe('Let me check tools');
    expect(res1.toolCalls).toEqual([{ id: 'toolu_01', name: 'search', args: { q: 'kenshio' } }]);
    expect(res1.usage?.promptTokens).toBe(500);
    expect(res1.usage?.cachedTokens).toBe(350);
    expect(res1.usage?.completionTokens).toBe(45);

    // Case 2: systemBlocks 存在时，第一条历史消息（S2）固定为断点。
    await ctx.llm.chat({
      task: 'chat',
      sessionId: 'private:u1',
      systemPrompt: 'S1',
      systemBlocks: [{ text: 'S1', cache: true }],
      messages: [
        { role: 'user', content: 'old u1' },
        { role: 'assistant', content: 'old a1' },
        { role: 'user', content: 'new u2' },
      ],
    });
    const msgs2 = sentBodies[1].messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(msgs2[0].content[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(msgs2[2].content[0].cache_control).toBeUndefined();

    // Case 3: <ephemeral_context> 不再被特殊扫描，按普通历史正文保留。
    await ctx.llm.chat({
      task: 'chat',
      sessionId: 'private:u2',
      systemPrompt: 'S1',
      systemBlocks: [{ text: 'S1', cache: true }],
      messages: [
        { role: 'user', content: 'hist u1' },
        { role: 'system', content: '<ephemeral_context>slot</ephemeral_context>' },
        { role: 'user', content: 'cur u2' },
      ],
    });
    const msgs3 = sentBodies[2].messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(msgs3).toHaveLength(1);
    expect(msgs3[0].role).toBe('user');
    expect(msgs3[0].content).toEqual([
      { type: 'text', text: 'hist u1', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: '<ephemeral_context>slot</ephemeral_context>' },
      { type: 'text', text: 'cur u2' },
    ]);

    // Case 4: L1 Discovery
    const router = ctx.get('llm') as LlmRouterService;
    const discovered = await router.refreshEndpointCatalog('ant');
    expect(discovered).toHaveLength(1);
    expect(discovered[0].uid).toBe('ant/claude-sonnet-4-20250514');
    expect(discovered[0].contextWindow).toBe(200000);
    expect(discovered[0].capabilities.reasoning).toBe(true);
    expect(discovered[0].capabilities.vision).toBe(true);
  });

  it('Anthropic: SSE streaming (message_start, thinking_delta, text_delta, input_json_delta, message_delta)', async () => {
    const sseFrames = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_s1","usage":{"input_tokens":30,"cache_creation_input_tokens":40,"cache_read_input_tokens":130,"output_tokens":1}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"deep "}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"thought"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hi "}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Claude"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_stream","name":"roll_dice","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"sides\\":"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"20}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":55}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];

    const sentBodies: Array<Record<string, unknown>> = [];
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      fetchImpl: async (_url, init) => {
        sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return streamResponse(sseFrames, 'text/event-stream');
      },
      endpointsConfig: {
        endpoints: [{ id: 'ant', protocol: 'anthropic', baseUrl: 'https://ant.local/v1', apiKey: 'k' }],
        roles: { chat: { primary: 'ant/claude-sonnet-4-20250514', params: { reasoningEffort: 'low', maxTokens: 512 } } },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    const deltas: Array<{ text?: string; reasoning?: string }> = [];
    const res = await ctx.llm.chat({
      task: 'chat',
      sessionId: 's-ant-sse',
      messages: [{ role: 'user', content: 'roll' }],
      onDelta: (d) => deltas.push(d),
    });

    expect(sentBodies[0].stream).toBe(true);
    expect(sentBodies[0].thinking).toEqual({ type: 'enabled', budget_tokens: 1024 });
    expect(Number(sentBodies[0].max_tokens)).toBeGreaterThan(1024);
    expect(res.reasoning).toBe('deep thought');
    expect(res.text).toBe('Hi Claude');
    expect(res.toolCalls).toEqual([{ id: 'toolu_stream', name: 'roll_dice', args: { sides: 20 } }]);
    expect(deltas).toEqual([
      { reasoning: 'deep ' },
      { reasoning: 'thought' },
      { text: 'Hi ' },
      { text: 'Claude' },
    ]);
    expect(res.usage?.promptTokens).toBe(200); // 30 + 40 + 130
    expect(res.usage?.cachedTokens).toBe(130);
    expect(res.usage?.completionTokens).toBe(55);
  });

  it('P2.2 OpenAI-compatible: toolChoice=none 只约束调用，绝不删除 tools 声明', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({
          choices: [{ message: { role: 'assistant', content: '最终回答' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        });
      },
      endpointsConfig: {
        endpoints: [{ id: 'oai', protocol: 'openai', baseUrl: 'https://oai.local/v1', apiKey: 'k' }],
        roles: { chat: { primary: 'oai/gpt-test' } },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    await ctx.llm.chat({
      task: 'chat',
      sessionId: 's-tool-choice',
      systemBlocks: [{ text: 'S1', cache: true }],
      messages: [
        { role: 'user', content: 'S2 history' },
        { role: 'user', content: 'S3+S4 current' },
      ],
      tools: [{ name: 'calc', description: 'calc', parameters: { type: 'object', properties: {} } }],
      toolChoice: 'none',
    });

    expect(bodies[0].tool_choice).toBe('none');
    expect(bodies[0].tools).toEqual([
      { type: 'function', function: { name: 'calc', description: 'calc', parameters: { type: 'object', properties: {} } } },
    ]);
  });

  it('P2.2: 非 tools 模型把历史 toolCalls/tool 消息扁平化为普通文本', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({
          choices: [{ message: { role: 'assistant', content: '已扁平化' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        });
      },
      endpointsConfig: {
        endpoints: [{ id: 'oai', protocol: 'openai', baseUrl: 'https://oai.local/v1', apiKey: 'k' }],
        roles: { chat: { primary: 'oai/no-tools-model' } },
        overrides: { 'oai/no-tools-model': { capabilities: { tools: false } } },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    await ctx.llm.chat({
      task: 'chat',
      sessionId: 's-no-tools',
      messages: [
        { role: 'user', content: '开始' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'tc1', name: 'calc', args: { x: 1 } }],
        },
        { role: 'tool', toolCallId: 'tc1', name: 'calc', content: '1' },
      ],
      tools: [{ name: 'calc', description: 'calc', parameters: { type: 'object', properties: {} } }],
    });

    const body = bodies[0];
    expect(body.tools).toBeUndefined();
    const wire = body.messages as Array<{ role: string; content: unknown; tool_calls?: unknown }>;
    expect(wire).toHaveLength(3);
    expect(wire[1]).toMatchObject({ role: 'assistant' });
    expect(wire[1]!.tool_calls).toBeUndefined();
    expect(wire[2]).toMatchObject({ role: 'user' });
    expect(String(wire[2]!.content)).toContain('[工具 calc返回]\n1');
    expect(JSON.stringify(body)).not.toContain('"role":"tool"');
  });

  // ==================== OLLAMA ====================

  it('Ollama: chat (images base64 strip, tools, format json, options, usage), NDJSON stream, embed, and L1 discovery', async () => {
    const { dataDir, validPng, secretFile } = makeTempDataDir();
    const seenBodies: Record<string, Array<Record<string, unknown>>> = {
      chat: [],
      embed: [],
      show: [],
    };

    const mockFetch: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/api/chat')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        seenBodies.chat.push(body);
        if (body.stream === true) {
          return streamResponse(
            [
              '{"message":{"role":"assistant","thinking":"hmm "},"done":false}\n',
              '{"message":{"role":"assistant","content":"Local "},"done":false}\n',
              '{"message":{"role":"assistant","content":"Ollama","tool_calls":[{"function":{"name":"ping","arguments":{"host":"127.0.0.1"}}}]},"done":true,"prompt_eval_count":64,"eval_count":16}\n',
            ],
            'application/x-ndjson',
          );
        }
        if (body.format === 'json') {
          return jsonResponse({
            message: { role: 'assistant', content: JSON.stringify({ ok: { probability: 0.8 } }) },
            done: true,
            prompt_eval_count: 30,
            eval_count: 12,
          });
        }
        return jsonResponse({
          message: {
            role: 'assistant',
            content: 'Saw the image',
            tool_calls: [{ function: { name: 'tag_img', arguments: { tag: 'cat' } } }],
          },
          done: true,
          prompt_eval_count: 100,
          eval_count: 20,
        });
      }
      if (urlStr.endsWith('/api/embed')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        seenBodies.embed.push(body);
        return jsonResponse({
          embeddings: [
            [3, 4, 10, 10],
            [0, 1, 10, 10],
          ],
        });
      }
      if (urlStr.endsWith('/api/tags')) {
        return jsonResponse({
          models: [{ name: 'qwen2.5vl:7b' }, { name: 'nomic-embed-text:latest' }],
        });
      }
      if (urlStr.endsWith('/api/show')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
        seenBodies.show.push(body);
        if (body.model === 'qwen2.5vl:7b') {
          return jsonResponse({
            capabilities: ['completion', 'vision', 'tools'],
            model_info: { 'qwen25vl.context_length': 32768, 'vision.block_count': 24 },
          });
        }
        return jsonResponse({
          capabilities: ['embedding'],
          model_info: { 'nomic-bert.context_length': 8192 },
        });
      }
      throw new Error(`Unexpected Ollama URL: ${urlStr}`);
    };

    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      dataDir,
      fetchImpl: mockFetch,
      endpointsConfig: {
        endpoints: [{ id: 'oll', protocol: 'ollama', baseUrl: 'http://127.0.0.1:11434' }],
        roles: {
          vision: { primary: 'oll/qwen2.5vl:7b', params: { temperature: 0.2, topP: 0.85, maxTokens: 256 } },
          judge: { primary: 'oll/qwen2.5vl:7b' },
        },
        embedProfiles: {
          text: {
            id: 'oll-mrl',
            modality: 'text',
            modelUid: 'oll/nomic-embed-text:latest',
            dim: 2,
            mrl: true,
            hotDim: 2,
            coldDim: 2,
            coldType: 'float',
            queryPrefix: 'search_query: ',
            docPrefix: 'search_document: ',
            maxTokens: 2048,
          },
        },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    // 1. Non-streaming with image (base64 stripped, secret blocked) & tools
    const chatRes = await ctx.llm.chat({
      task: 'vision',
      sessionId: 's-oll',
      tools: [{ name: 'tag_img', description: 'tag', parameters: { type: 'object', properties: {} } }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'describe' },
            { type: 'image', path: validPng },
            { type: 'image', path: secretFile },
          ],
        },
      ],
    });
    expect(chatRes.text).toBe('Saw the image');
    expect(chatRes.toolCalls).toEqual([{ id: 'ollama_call_0', name: 'tag_img', args: { tag: 'cat' } }]);
    expect(chatRes.usage?.promptTokens).toBe(100);
    expect(chatRes.usage?.completionTokens).toBe(20);
    expect(seenBodies.chat[0].options).toEqual({ temperature: 0.2, top_p: 0.85, num_predict: 256 });
    const sentMsgs = seenBodies.chat[0].messages as Array<{ content: string; images?: string[] }>;
    expect(sentMsgs[0].images).toEqual([PNG_BYTES.toString('base64')]); // data:... prefix stripped!
    expect(sentMsgs[0].content).toContain('[图片]'); // secretFile blocked!
    expect(JSON.stringify(seenBodies.chat[0])).not.toContain('SUPER_SECRET_TOKEN');

    // 2. NDJSON streaming
    const deltas: Array<{ text?: string; reasoning?: string }> = [];
    const streamRes = await ctx.llm.chat({
      task: 'vision',
      sessionId: 's-oll-stream',
      messages: [{ role: 'user', content: 'stream' }],
      onDelta: (d) => deltas.push(d),
    });
    expect(streamRes.text).toBe('Local Ollama');
    expect(streamRes.reasoning).toBe('hmm ');
    expect(streamRes.toolCalls).toEqual([{ id: 'ollama_call_0', name: 'ping', args: { host: '127.0.0.1' } }]);
    expect(deltas).toEqual([{ reasoning: 'hmm ' }, { text: 'Local ' }, { text: 'Ollama' }]);
    expect(streamRes.usage?.promptTokens).toBe(64);
    expect(streamRes.usage?.completionTokens).toBe(16);

    // 3. format: 'json' via judge()
    const judged = await ctx.llm.judge({
      state: { msg: 'ok?' },
      questions: { ok: { kind: 'boolean', instruction: 'is ok?' } },
    });
    expect(judged.ok).toEqual({ kind: 'boolean', probability: 0.8 });
    expect(seenBodies.chat[2].format).toBe('json');

    // 4. Batch embed with dimensions + MRL + L2 normalize
    const embedRes = await ctx.llm.embed({ texts: ['hello', 'world'], kind: 'query' });
    expect(seenBodies.embed[0]).toEqual({
      model: 'nomic-embed-text:latest',
      input: ['search_query: hello', 'search_query: world'],
      dimensions: 2,
    });
    expect(embedRes.vectors).toHaveLength(2);
    expect(embedRes.vectors[0].length).toBe(2);
    expect(embedRes.vectors[0][0]).toBeCloseTo(0.6, 5);
    expect(embedRes.vectors[0][1]).toBeCloseTo(0.8, 5);

    // 5. L1 Discovery (/api/tags + /api/show)
    const router = ctx.get('llm') as LlmRouterService;
    const discovered = await router.refreshEndpointCatalog('oll');
    expect(discovered).toHaveLength(2);
    const vl = discovered.find((m) => m.modelId === 'qwen2.5vl:7b')!;
    expect(vl.contextWindow).toBe(32768);
    expect(vl.capabilities).toEqual({ vision: true, tools: true, jsonMode: true, reasoning: false, embedding: false, decision: false });
    const nomic = discovered.find((m) => m.modelId === 'nomic-embed-text:latest')!;
    expect(nomic.contextWindow).toBe(8192);
    expect(nomic.capabilities.embedding).toBe(true);
    expect(nomic.capabilities.tools).toBe(false);
  });

  // ==================== EMBED VISION ====================

  it('embed_vision: errors explicitly when unconfigured, routes multimodal inputs across protocols, and enforces image security', async () => {
    const { dataDir, mediaDir, validPng, secretFile } = makeTempDataDir();
    const symlinkPath = path.join(mediaDir, 'escape.png');
    fs.symlinkSync(secretFile, symlinkPath);

    // 1. Unconfigured embed_vision -> embedProfile('vision') is undefined and embed throws explicit message
    const ctxUnconfigured = new Context();
    await ctxUnconfigured.plugin(llmRouterPlugin, {
      dataDir,
      endpointsConfig: { endpoints: [] },
    });
    cleanups.push(() => ctxUnconfigured.root.fiber.dispose());
    const unconfRouter = ctxUnconfigured.get('llm') as LlmRouterService;
    unconfRouter.registerBuiltinEmbedder({
      profile: {
        id: 'builtin-bge-m3',
        modality: 'text',
        dim: 4,
        mrl: false,
        hotDim: 4,
        coldDim: 4,
        coldType: 'int8',
        queryPrefix: '',
        docPrefix: '',
        maxTokens: 8192,
      },
      embed: async () => [new Float32Array([1, 0, 0, 0])],
    });
    expect(ctxUnconfigured.llm.embedProfile('text')?.id).toBe('builtin-bge-m3');
    expect(ctxUnconfigured.llm.embedProfile('vision')).toBeUndefined();
    await expect(
      ctxUnconfigured.llm.embed({ texts: [validPng], kind: 'document', modality: 'vision' }),
    ).rejects.toThrow(/embed_vision/i);

    // 2. Gemini vision embedding (local PNG + caption + remote URL + text query + security rejection)
    const gemEmbedBodies: Array<Record<string, unknown>> = [];
    const ctxGem = new Context();
    await ctxGem.plugin(llmRouterPlugin, {
      dataDir,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        gemEmbedBodies.push(body);
        if (Array.isArray(body.requests)) {
          return jsonResponse({
            embeddings: (body.requests as unknown[]).map(() => ({ values: [3, 4, 0, 0] })),
          });
        }
        return jsonResponse({ embedding: { values: [0, 5, 0, 0] } });
      },
      endpointsConfig: {
        endpoints: [{ id: 'gem', protocol: 'gemini', baseUrl: 'https://gem.local', apiKey: 'k' }],
        embedProfiles: {
          vision: {
            id: 'gem-vision-embed',
            modality: 'vision',
            modelUid: 'gem/multimodal-embedding-001',
            dim: 4,
            mrl: false,
            hotDim: 4,
            coldDim: 4,
            coldType: 'float',
            queryPrefix: 'q: ',
            docPrefix: 'd: ',
            maxTokens: 1024,
          },
        },
      },
    });
    cleanups.push(() => ctxGem.root.fiber.dispose());

    expect(ctxGem.llm.embedProfile('vision')?.id).toBe('gem-vision-embed');
    // modelUid 属于 EmbedProfile 契约字段（2026-11-23 起透传，供记忆指纹判断换模型）
    expect(ctxGem.llm.embedProfile('vision')?.modelUid).toBe('gem/multimodal-embedding-001');

    // Batch multimodal: local PNG with caption + remote HTTPS URL
    const visRes = await ctxGem.llm.embed({
      texts: [`${validPng}\nA cute orange cat`, 'https://img.example/dog.webp'],
      kind: 'document',
      modality: 'vision',
    });
    expect(visRes.profile.modality).toBe('vision');
    expect(visRes.vectors).toHaveLength(2);
    expect(visRes.vectors[0][0]).toBeCloseTo(0.6, 5);
    expect(visRes.vectors[0][1]).toBeCloseTo(0.8, 5);
    const reqs = gemEmbedBodies[0].requests as Array<{ content: { parts: unknown[] } }>;
    expect(reqs[0].content.parts).toEqual([
      { inlineData: { mimeType: 'image/png', data: PNG_BYTES.toString('base64') } },
      { text: 'd: A cute orange cat' },
    ]);
    expect(reqs[1].content.parts).toEqual([
      { fileData: { mimeType: 'image/webp', fileUri: 'https://img.example/dog.webp' } },
    ]);

    // Cross-modal plain text query
    const textQueryRes = await ctxGem.llm.embed({
      texts: ['orange cat'],
      kind: 'query',
      modality: 'vision',
    });
    expect(textQueryRes.vectors[0][1]).toBeCloseTo(1, 5);
    expect((gemEmbedBodies[1].content as { parts: unknown[] }).parts).toEqual([{ text: 'q: orange cat' }]);

    // Security enforcement: outside allowedImageDirs, symlink escape, and ftp:// MUST be rejected!
    await expect(
      ctxGem.llm.embed({ texts: [secretFile], kind: 'document', modality: 'vision' }),
    ).rejects.toThrow(/Rejected/i);
    await expect(
      ctxGem.llm.embed({ texts: [symlinkPath], kind: 'document', modality: 'vision' }),
    ).rejects.toThrow(/Rejected/i);
    await expect(
      ctxGem.llm.embed({ texts: ['ftp://evil.local/cat.png'], kind: 'document', modality: 'vision' }),
    ).rejects.toThrow(/Rejected/i);

    // 3. OpenAI vision embedding via roles.embed_vision (synthesized profile + image_url payload)
    const oaiBodies: Array<Record<string, unknown>> = [];
    const ctxOai = new Context();
    await ctxOai.plugin(llmRouterPlugin, {
      dataDir,
      fetchImpl: async (_url, init) => {
        oaiBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({ data: [{ index: 0, embedding: [3, 4] }] });
      },
      endpointsConfig: {
        endpoints: [{ id: 'oai', protocol: 'openai', baseUrl: 'https://oai.local/v1', apiKey: 'k' }],
        roles: { embed_vision: { primary: 'oai/clip-vl-embed' } },
        // 严格维度校验上线后，档位必须显式声明上游真实维度（不再静默改写 dim）。
        embedProfiles: {
          vision: {
            id: 'oai-clip-vl-2',
            modality: 'vision',
            modelUid: 'oai/clip-vl-embed',
            dim: 2,
            mrl: false,
            hotDim: 2,
            coldDim: 2,
            coldType: 'float',
            queryPrefix: '',
            docPrefix: '',
            maxTokens: 512,
          },
        },
      },
    });
    cleanups.push(() => ctxOai.root.fiber.dispose());

    expect(ctxOai.llm.embedProfile('vision')?.id).toBe('oai-clip-vl-2');
    const oaiVisRes = await ctxOai.llm.embed({ texts: [validPng], kind: 'document', modality: 'vision' });
    expect(oaiVisRes.vectors[0][0]).toBeCloseTo(0.6, 5);
    expect(oaiVisRes.profile.dim).toBe(2);
    expect(oaiBodies[0].input).toEqual([
      { content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_BYTES.toString('base64')}` } }] },
    ]);
  });

  // ==================== CROSS-PROTOCOL FALLBACK & L3 HEALING ====================

  it('Cross-protocol fallback (Anthropic 503 -> Gemini 429 -> Ollama ok) and L3 400 self-healing on Anthropic/Ollama', async () => {
    const { dataDir } = makeTempDataDir();
    const callTrace: string[] = [];

    const fallbackFetch: typeof fetch = async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('ant.local')) {
        callTrace.push('anthropic');
        return jsonResponse({ error: { message: 'overloaded' } }, 503);
      }
      if (urlStr.includes('gem.local')) {
        callTrace.push('gemini');
        return jsonResponse({ error: { message: 'quota exceeded' } }, 429);
      }
      if (urlStr.includes('oll.local')) {
        callTrace.push('ollama');
        return jsonResponse({
          message: { role: 'assistant', content: 'saved-by-ollama' },
          done: true,
          prompt_eval_count: 10,
          eval_count: 5,
        });
      }
      throw new Error(`Unexpected url: ${urlStr}`);
    };

    const endpointsConfig: EndpointsFileConfig = {
      endpoints: [
        { id: 'ant', protocol: 'anthropic', baseUrl: 'https://ant.local/v1', apiKey: 'a' },
        { id: 'gem', protocol: 'gemini', baseUrl: 'https://gem.local', apiKey: 'g' },
        { id: 'oll', protocol: 'ollama', baseUrl: 'http://oll.local:11434' },
      ],
      roles: {
        chat: { primary: 'gem/gemini-2.5-flash', fallback: 'oll/qwen2.5:7b' },
      },
    };

    const ctx1 = new Context();
    await ctx1.plugin(llmRouterPlugin, {
      retryCount: 1,
      retryBaseDelayMs: 0,
      fetchImpl: fallbackFetch,
      endpointsConfig,
    });
    cleanups.push(() => ctx1.root.fiber.dispose());

    // Explicit primary Anthropic fails -> falls back to role primary Gemini -> falls back to role fallback Ollama!
    const fallbackRes = await ctx1.llm.chat({
      task: 'chat',
      sessionId: 's-fb',
      model: { uid: 'ant/claude-sonnet-4-20250514' },
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(fallbackRes.text).toBe('saved-by-ollama');
    // QUOTA 跳过同模重试：Gemini 429(quota) 只打一次，立即 fallback 到 Ollama。
    expect(callTrace).toEqual(['anthropic', 'anthropic', 'gemini', 'ollama']);

    // L3 400 self-healing on Anthropic ("temperature and top_p cannot both be specified")
    const antBodies: Array<Record<string, unknown>> = [];
    const ctx2 = new Context();
    await ctx2.plugin(llmRouterPlugin, {
      dataDir,
      retryBaseDelayMs: 0,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        antBodies.push(body);
        if ('temperature' in body && 'top_p' in body) {
          return jsonResponse(
            { error: { message: 'temperature and top_p cannot both be specified for this model' } },
            400,
          );
        }
        return jsonResponse({
          content: [{ type: 'text', text: 'ant-healed' }],
          usage: { input_tokens: 10, output_tokens: 5 },
        });
      },
      endpointsConfig: {
        endpoints: [{ id: 'ant', protocol: 'anthropic', baseUrl: 'https://ant.local/v1', apiKey: 'a' }],
        roles: { chat: { primary: 'ant/claude-opus-4-1', params: { temperature: 0.5, topP: 0.9 } } },
      },
    });
    cleanups.push(() => ctx2.root.fiber.dispose());

    const healed = await ctx2.llm.chat({
      task: 'chat',
      sessionId: 's-heal-ant',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(healed.text).toBe('ant-healed');
    expect(antBodies).toHaveLength(2);
    expect('top_p' in antBodies[0]).toBe(true);
    expect('top_p' in antBodies[1]).toBe(false);
    const persisted = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'model-catalog.json'), 'utf8'),
    ) as Record<string, ModelCatalogEntry>;
    expect(persisted['ant/claude-opus-4-1'].quirks.dropTopP).toBe(true);
  });

  // ==================== HARDENING: TOOL-CAP FLATTENING, ORPHAN TOOL_USE, SSRF, VISION EXTS ====================

  it('Hardening: flattens tool history when tools=undefined (Anthropic & Gemini) and downgrades orphan assistant toolCalls', async () => {
    const antBodies: Array<Record<string, unknown>> = [];
    const gemBodies: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (urlStr.includes('ant.local')) {
        antBodies.push(body);
        return jsonResponse({ content: [{ type: 'text', text: 'ant-final' }], usage: { input_tokens: 10, output_tokens: 5 } });
      }
      gemBodies.push(body);
      return jsonResponse({
        candidates: [{ content: { role: 'model', parts: [{ text: 'gem-final' }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      });
    };

    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      fetchImpl: mockFetch,
      endpointsConfig: {
        endpoints: [
          { id: 'ant', protocol: 'anthropic', baseUrl: 'https://ant.local/v1', apiKey: 'a' },
          { id: 'gem', protocol: 'gemini', baseUrl: 'https://gem.local/v1beta', apiKey: 'g' },
        ],
        roles: { chat: { primary: 'ant/claude-sonnet-4-20250514' } },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    const maxToolTurnsHistory = [
      { role: 'user' as const, content: 'check weather' },
      {
        role: 'assistant' as const,
        content: 'calling tool',
        toolCalls: [{ id: 'tc_1', name: 'get_weather', args: { city: 'Tokyo' } }],
      },
      { role: 'tool' as const, toolCallId: 'tc_1', name: 'get_weather', content: 'Sunny 22C' },
      {
        role: 'system' as const,
        content: '工具调用轮次已达上限，请直接基于现有信息给出最终回答，不要再调用工具。',
      },
    ];

    // 1. Anthropic with tools: undefined -> NO tool_use / tool_result blocks!
    const antRes = await ctx.llm.chat({
      task: 'chat',
      sessionId: 's-cap-ant',
      model: { uid: 'ant/claude-sonnet-4-20250514' },
      systemPrompt: 'S1 Persona',
      messages: maxToolTurnsHistory,
    });
    expect(antRes.text).toBe('ant-final');
    expect(antBodies[0].tools).toBeUndefined();
    const antMsgs0 = antBodies[0].messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const allAntBlocks0 = antMsgs0.flatMap((m) => m.content);
    expect(allAntBlocks0.some((b) => b.type === 'tool_use' || b.type === 'tool_result')).toBe(false);
    expect(allAntBlocks0).toContainEqual({ type: 'text', text: '[调用工具 get_weather({"city":"Tokyo"})]' });
    expect(allAntBlocks0).toContainEqual({ type: 'text', text: '[工具 get_weather 返回]\nSunny 22C' });

    // 2. Gemini with tools: undefined -> NO functionCall / functionResponse parts, and tail system not in systemInstruction!
    const gemRes = await ctx.llm.chat({
      task: 'chat',
      sessionId: 's-cap-gem',
      model: { uid: 'gem/gemini-2.5-flash' },
      systemPrompt: 'S1 Persona',
      messages: maxToolTurnsHistory,
    });
    expect(gemRes.text).toBe('gem-final');
    expect(gemBodies[0].tools).toBeUndefined();
    expect(gemBodies[0].systemInstruction).toEqual({ parts: [{ text: 'S1 Persona' }] });
    const gemContents0 = gemBodies[0].contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    const allGemParts0 = gemContents0.flatMap((c) => c.parts);
    expect(allGemParts0.some((p) => 'functionCall' in p || 'functionResponse' in p)).toBe(false);
    expect(allGemParts0).toContainEqual({ text: '[调用工具 get_weather({"city":"Tokyo"})]' });
    expect(allGemParts0).toContainEqual({ text: '[工具 get_weather 返回]\nSunny 22C' });

    // 3. Orphan assistant.toolCalls (followed by user instead of tool) + partial match in Anthropic & Gemini even WITH tools
    const toolDefs = [{ name: 'calc', description: 'calc', parameters: { type: 'object', properties: {} } }];
    await ctx.llm.chat({
      task: 'chat',
      sessionId: 's-orphan-ant',
      model: { uid: 'ant/claude-sonnet-4-20250514' },
      tools: toolDefs,
      messages: [
        { role: 'user', content: 'start' },
        {
          role: 'assistant',
          content: 'dangling',
          toolCalls: [{ id: 'tc_orphan', name: 'calc', args: { x: 1 } }],
        },
        { role: 'user', content: 'next turn without tool result' },
        {
          role: 'assistant',
          content: 'partial',
          toolCalls: [
            { id: 'tc_ok', name: 'calc', args: { x: 2 } },
            { id: 'tc_missing', name: 'calc', args: { x: 3 } },
          ],
        },
        { role: 'tool', toolCallId: 'tc_ok', name: 'calc', content: '4' },
      ],
    });
    const antMsgs1 = antBodies[1].messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    // Turn 1 assistant (orphan) must NOT have tool_use (also receives S3 cache_control as last msg before final user)
    expect(antMsgs1[1].content.some((b) => b.type === 'tool_use')).toBe(false);
    expect(antMsgs1[1].content).toContainEqual(
      expect.objectContaining({ type: 'text', text: '[调用工具 calc({"x":1})]' }),
    );
    // Turn 3 assistant (partial) emits tool_use ONLY for tc_ok, flattens tc_missing
    expect(antMsgs1[3].content).toContainEqual({ type: 'tool_use', id: 'tc_ok', name: 'calc', input: { x: 2 } });
    expect(antMsgs1[3].content).toContainEqual({ type: 'text', text: '[调用工具 calc({"x":3})]' });
    expect(antMsgs1[4].content).toEqual([{ type: 'tool_result', tool_use_id: 'tc_ok', content: '4' }]);

    await ctx.llm.chat({
      task: 'chat',
      sessionId: 's-orphan-gem',
      model: { uid: 'gem/gemini-2.5-flash' },
      tools: toolDefs,
      messages: [
        { role: 'user', content: 'start' },
        {
          role: 'assistant',
          content: 'dangling',
          toolCalls: [{ id: 'tc_orphan', name: 'calc', args: { x: 1 } }],
        },
        { role: 'user', content: 'next turn' },
      ],
    });
    const gemParts1 = (gemBodies[1].contents as Array<{ parts: Array<Record<string, unknown>> }>).flatMap(
      (c) => c.parts,
    );
    expect(gemParts1.some((p) => 'functionCall' in p)).toBe(false);
    expect(gemParts1).toContainEqual({ text: '[调用工具 calc({"x":1})]' });
  });

  it('Hardening: blocks internal/loopback/metadata SSRF image URLs in sanitize.ts and rejects extended relative image paths in embed_vision', async () => {
    const { dataDir } = makeTempDataDir();
    const ssrfUrls = [
      'http://localhost/img.png',
      'http://sub.localhost:8080/img.png',
      'http://127.0.0.1:8080/img.png',
      'http://2130706433/img.png',
      'http://0.0.0.0/img.png',
      'http://10.0.0.5/img.png',
      'http://172.16.0.1/img.png',
      'http://172.31.255.254/img.png',
      'http://192.168.1.1/img.png',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/img.png',
      'http://[fc00::1]/img.png',
      'http://[fd12:3456::1]/img.png',
      'http://[fe80::1]/img.png',
      'http://[::ffff:127.0.0.1]/img.png',
      'http://metadata.google.internal/computeMetadata/v1/',
    ];

    const visionCaps = { vision: true, tools: true, jsonMode: true, reasoning: false, embedding: false };
    const wire = await buildSanitizedOpenAiMessages({
      capabilities: visionCaps,
      maxImageEdge: 1280,
      messages: [
        {
          role: 'user',
          content: [
            ...ssrfUrls.map((url) => ({ type: 'image' as const, url })),
            { type: 'image' as const, url: 'https://example.com/public.png' },
            { type: 'image' as const, url: 'https://172.32.0.1/public.jpg' },
            { type: 'image' as const, url: `data:image/png;base64,${PNG_BYTES.toString('base64')}` },
          ],
        },
      ],
    });

    const parts = wire[0].content as Array<
      { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
    >;
    expect(parts).toHaveLength(ssrfUrls.length + 3);
    for (let i = 0; i < ssrfUrls.length; i++) {
      expect(parts[i]).toEqual({ type: 'text', text: '[图片]' });
    }
    expect(parts[ssrfUrls.length]).toEqual({
      type: 'image_url',
      image_url: { url: 'https://example.com/public.png' },
    });
    expect(parts[ssrfUrls.length + 1]).toEqual({
      type: 'image_url',
      image_url: { url: 'https://172.32.0.1/public.jpg' },
    });
    expect(parts[ssrfUrls.length + 2]).toEqual({
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${PNG_BYTES.toString('base64')}` },
    });

    // embed_vision rejects SSRF remote URLs AND extended relative image extensions (e.g. subdir/photo.bmp)
    let fetchCalled = 0;
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      dataDir,
      fetchImpl: async () => {
        fetchCalled++;
        return jsonResponse({ data: [{ index: 0, embedding: [1, 0] }] });
      },
      endpointsConfig: {
        endpoints: [{ id: 'oai', protocol: 'openai', baseUrl: 'https://oai.local/v1', apiKey: 'k' }],
        roles: { embed_vision: { primary: 'oai/clip-embed' } },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    for (const badInput of [
      'http://127.0.0.1:8080/secret.png',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::ffff:127.0.0.1]/a.png',
      'subdir/photo.bmp',
      'assets/avatar.svg',
      'scans/doc.tiff',
      'scans/doc.tif',
      'photos/pic.avif',
      'photos/live.heic',
      'photos/live.heif',
      'icons/favicon.ico',
    ]) {
      await expect(
        ctx.llm.embed({ texts: [badInput], kind: 'document', modality: 'vision' }),
      ).rejects.toThrow(/Rejected/i);
    }
    expect(fetchCalled).toBe(0);
  });

  // ==================== P1-10: 200 内拦截/错误帧 & Ollama 多模态 embedding 下标 ====================

  it('P1-10: Gemini stops on promptFeedback.blockReason before frames and blocked finishReason after deltas', async () => {
    // (a) 模型明确拒绝输入：未出首帧也不切换候选。
    let calls = 0;
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      retryCount: 2,
      retryBaseDelayMs: 0,
      fetchImpl: async (url) => {
        calls++;
        if (String(url).includes('gemini-2.5-flash')) {
          return streamResponse(
            ['data: {"promptFeedback":{"blockReason":"SAFETY"}}\n\n'],
            'text/event-stream',
          );
        }
        return streamResponse(
          [
            'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"safe answer"}]},"finishReason":"STOP"}]}\n\n',
          ],
          'text/event-stream',
        );
      },
      endpointsConfig: {
        endpoints: [{ id: 'gem', protocol: 'gemini', baseUrl: 'https://gem.local/v1beta', apiKey: 'k' }],
        roles: { chat: { primary: 'gem/gemini-2.5-flash', fallback: 'gem/gemini-2.5-pro' } },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    await expect(ctx.llm.chat({
      task: 'chat',
      sessionId: 's-gem-block-before',
      messages: [{ role: 'user', content: 'hi' }],
      onDelta: () => {},
    })).rejects.toMatchObject({ code: 'CONTENT_FILTER', filterStage: 'input', sawEffectiveFrame: false, retryable: false });
    expect(calls).toBe(1);

    // (b) blocked finishReason after partial deltas -> fatal, non-retryable
    let calls2 = 0;
    const ctx2 = new Context();
    await ctx2.plugin(llmRouterPlugin, {
      retryCount: 2,
      retryBaseDelayMs: 0,
      fetchImpl: async () => {
        calls2++;
        return streamResponse(
          [
            'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"partial "}]}}]}\n\n',
            'data: {"candidates":[{"finishReason":"SAFETY"}]}\n\n',
          ],
          'text/event-stream',
        );
      },
      endpointsConfig: {
        endpoints: [{ id: 'gem', protocol: 'gemini', baseUrl: 'https://gem.local/v1beta', apiKey: 'k' }],
        roles: { chat: { primary: 'gem/primary', fallback: 'gem/backup' } },
      },
    });
    cleanups.push(() => ctx2.root.fiber.dispose());

    const err = await ctx2.llm
      .chat({
        task: 'chat',
        sessionId: 's-gem-block-after',
        messages: [{ role: 'user', content: 'hi' }],
        onDelta: () => {},
      })
      .catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/SAFETY/);
    expect(err).toMatchObject({ code: 'CONTENT_FILTER', filterStage: 'output', sawEffectiveFrame: true });
    expect((err as Error & { retryable?: boolean }).retryable).toBe(false);
    expect(calls2).toBe(1);

    // (c) 非流式 200 + promptFeedback.blockReason 同样不能被当成空回答成功
    let calls3 = 0;
    const ctx3 = new Context();
    await ctx3.plugin(llmRouterPlugin, {
      retryCount: 0,
      fetchImpl: async () => {
        calls3++;
        return jsonResponse({ promptFeedback: { blockReason: 'BLOCKLIST' } });
      },
      endpointsConfig: {
        endpoints: [{ id: 'gem', protocol: 'gemini', baseUrl: 'https://gem.local/v1beta', apiKey: 'k' }],
        roles: { chat: { primary: 'gem/gemini-2.5-flash' } },
      },
    });
    cleanups.push(() => ctx3.root.fiber.dispose());
    await expect(
      ctx3.llm.chat({
        task: 'chat',
        sessionId: 's-gem-block-json',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toThrow(/BLOCKLIST/);
    expect(calls3).toBe(1);
  });

  it('P1-10: Ollama multimodal embedding sends per-item map inputs instead of misaligned top-level images', async () => {
    const { dataDir, validPng } = makeTempDataDir();
    const bodies: Array<Record<string, unknown>> = [];
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      dataDir,
      retryCount: 0,
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({ embeddings: [[3, 4], [0, 5]] });
      },
      endpointsConfig: {
        endpoints: [{ id: 'oll', protocol: 'ollama', baseUrl: 'http://127.0.0.1:11434' }],
        embedProfiles: {
          vision: {
            id: 'oll-vision',
            modality: 'vision',
            modelUid: 'oll/nemotron-embed:1b',
            dim: 2,
            mrl: false,
            hotDim: 2,
            coldDim: 2,
            coldType: 'float',
            queryPrefix: 'q: ',
            docPrefix: 'd: ',
            maxTokens: 1024,
          },
        },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    const res = await ctx.llm.embed({
      texts: ['plain text doc', `${validPng}\nA cute orange cat`],
      kind: 'document',
      modality: 'vision',
    });
    expect(res.vectors).toHaveLength(2);
    expect(res.vectors[0][0]).toBeCloseTo(0.6, 5);
    expect(res.vectors[1][1]).toBeCloseTo(1, 5);
    // 每条输入自带图片，顺序与 vectors 一一对应；不再有错位的顶层 images 数组。
    expect(bodies[0].input).toEqual([
      'd: plain text doc',
      { text: 'd: A cute orange cat', image: PNG_BYTES.toString('base64') },
    ]);
    expect(bodies[0].images).toBeUndefined();

    // 远端 https 图片无法转成 Ollama 要求的裸 base64：显式拒绝，而不是静默错位
    await expect(
      ctx.llm.embed({ texts: ['https://img.example/dog.webp'], kind: 'document', modality: 'vision' }),
    ).rejects.toThrow(/base64/i);
    expect(bodies).toHaveLength(1);
  });

  it('P2.3: length finishReason 在四驱动均剥离残缺 toolCalls', async () => {
    const cases: Array<{
      protocol: 'openai' | 'anthropic' | 'gemini' | 'ollama';
      body: Record<string, unknown>;
    }> = [
      {
        protocol: 'openai',
        body: {
          choices: [{
            message: {
              content: 'part',
              tool_calls: [{ id: 'c1', type: 'function', function: { name: 'calc', arguments: '{}' } }],
            },
            finish_reason: 'length',
          }],
        },
      },
      {
        protocol: 'anthropic',
        body: {
          content: [
            { type: 'text', text: 'part' },
            { type: 'tool_use', id: 'c1', name: 'calc', input: {} },
          ],
          stop_reason: 'max_tokens',
        },
      },
      {
        protocol: 'gemini',
        body: {
          candidates: [{
            content: { parts: [{ text: 'part' }, { functionCall: { name: 'calc', args: {} } }] },
            finishReason: 'MAX_TOKENS',
          }],
        },
      },
      {
        protocol: 'ollama',
        body: {
          message: {
            content: 'part',
            tool_calls: [{ id: 'c1', function: { name: 'calc', arguments: {} } }],
          },
          done: true,
          done_reason: 'length',
        },
      },
    ];

    for (const item of cases) {
      const ctx = new Context();
      await ctx.plugin(llmRouterPlugin, {
        retryCount: 0,
        fetchImpl: async () => jsonResponse(item.body),
        endpointsConfig: {
          endpoints: [{
            id: 'p',
            protocol: item.protocol,
            baseUrl: item.protocol === 'ollama' ? 'http://127.0.0.1:11434' : 'https://llm.local',
          }],
          roles: { chat: { primary: `p/model-${item.protocol}` } },
        },
      });
      cleanups.push(() => ctx.root.fiber.dispose());
      const res = await ctx.llm.chat({
        task: 'chat',
        sessionId: `s-length-${item.protocol}`,
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{
          name: 'calc',
          description: 'calc',
          parameters: { type: 'object', properties: { x: { type: 'number' } } },
        }],
      });
      expect(res.finishReason, item.protocol).toBe('length');
      expect(res.toolCalls, item.protocol).toBeUndefined();
      expect(res.text, item.protocol).toBe('part');
    }
  });

  it('P2.3: 非法工具参数在四驱动均返回空 args + parseError', async () => {
    const cases: Array<{
      protocol: 'openai' | 'anthropic' | 'gemini' | 'ollama';
      body: Record<string, unknown>;
    }> = [
      {
        protocol: 'openai',
        body: {
          choices: [{
            message: {
              content: '',
              tool_calls: [{ id: 'c1', type: 'function', function: { name: 'calc', arguments: '{bad' } }],
            },
            finish_reason: 'tool_calls',
          }],
        },
      },
      {
        protocol: 'anthropic',
        body: {
          content: [{ type: 'tool_use', id: 'c1', name: 'calc', input: 'oops' }],
          stop_reason: 'tool_use',
        },
      },
      {
        protocol: 'gemini',
        body: {
          candidates: [{
            content: { parts: [{ functionCall: { name: 'calc', args: '{bad' } }] },
            finishReason: 'STOP',
          }],
        },
      },
      {
        protocol: 'ollama',
        body: {
          message: {
            content: '',
            tool_calls: [{ id: 'c1', function: { name: 'calc', arguments: '{bad' } }],
          },
          done: true,
          done_reason: 'stop',
        },
      },
    ];

    for (const item of cases) {
      const ctx = new Context();
      await ctx.plugin(llmRouterPlugin, {
        retryCount: 0,
        fetchImpl: async () => jsonResponse(item.body),
        endpointsConfig: {
          endpoints: [{
            id: 'p',
            protocol: item.protocol,
            baseUrl: item.protocol === 'ollama' ? 'http://127.0.0.1:11434' : 'https://llm.local',
          }],
          roles: { chat: { primary: `p/model-${item.protocol}` } },
        },
      });
      cleanups.push(() => ctx.root.fiber.dispose());
      const res = await ctx.llm.chat({
        task: 'chat',
        sessionId: `s-bad-${item.protocol}`,
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{
          name: 'calc',
          description: 'calc',
          parameters: { type: 'object' },
        }],
      });
      expect(res.toolCalls?.[0]?.args, item.protocol).toEqual({});
      expect(res.toolCalls?.[0]?.parseError, item.protocol).toBeTruthy();
    }
  });

  it('P2.3: openai-driver 按需回传 reasoning_content', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const messages = [{
      role: 'assistant',
      content: '',
      reasoning_content: 'historically thought',
    }] as unknown as OpenAiWireMessage[];

    await callOpenAiChat({
      endpoint: { id: 'o', protocol: 'openai', baseUrl: 'https://llm.local' },
      modelId: 'reasoner',
      modelUid: 'o/reasoner',
      task: 'chat',
      sessionId: 's-reasoning',
      messages,
      params: {},
      quirks: {},
      capabilities: {
        vision: false,
        tools: true,
        jsonMode: false,
        reasoning: true,
        embedding: false,
      },
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
      },
    });

    const sent = bodies[0]!.messages as Array<Record<string, unknown>>;
    expect(sent[0]!.reasoning_content).toBe('historically thought');
  });

  it('P2.4: openai-driver 只对 reasoning 模型回传 reasoning_content，绝不污染普通文本', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const messages = [
      {
        role: 'assistant',
        content: 'answer',
        reasoning: 'hidden thought',
      },
    ] as unknown as OpenAiWireMessage[];

    await callOpenAiChat({
      endpoint: { id: 'o', protocol: 'openai', baseUrl: 'https://llm.local' },
      modelId: 'plain-model',
      modelUid: 'o/plain-model',
      task: 'chat',
      sessionId: 's-reasoning-off',
      messages,
      params: {},
      quirks: {},
      capabilities: {
        vision: false,
        tools: true,
        jsonMode: false,
        reasoning: false,
        embedding: false,
      },
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
      },
    });

    const sent = (bodies[0]!.messages as Array<Record<string, unknown>>)[0]!;
    expect(sent.content).toBe('answer');
    expect(sent).not.toHaveProperty('reasoning_content');
    expect(sent).not.toHaveProperty('reasoning');
  });

  it('P2.4: failed SSE reader is cancelled and released in finally', async () => {
    const encoder = new TextEncoder();
    let reads = 0;
    const reader = {
      read: async () => {
        reads += 1;
        if (reads === 1) {
          return {
            done: false,
            value: encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'),
          };
        }
        throw new Error('read failed hard');
      },
      cancel: vi.fn(async () => {}),
      releaseLock: vi.fn(),
    } as unknown as ReadableStreamDefaultReader<Uint8Array>;
    const response = {
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'text/event-stream' }),
      body: { getReader: () => reader },
    } as unknown as Response;

    await expect(
      callOpenAiChat({
        endpoint: { id: 'o', protocol: 'openai', baseUrl: 'https://llm.local' },
        modelId: 'm',
        modelUid: 'o/m',
        task: 'chat',
        sessionId: 's-reader-cleanup',
        messages: [{ role: 'user', content: 'hi' }],
        params: {},
        quirks: {},
        capabilities: {
          vision: false,
          tools: true,
          jsonMode: false,
          reasoning: false,
          embedding: false,
        },
        onDelta: () => {},
        fetchImpl: async () => response,
      }),
    ).rejects.toThrow(/read failed hard/);

    expect(reader.cancel).toHaveBeenCalledTimes(1);
    expect(reader.releaseLock).toHaveBeenCalledTimes(1);
  });

  it('P2.4: Ollama chunk.error is a protocol failure, not a silent empty success', async () => {
    const calledModels: string[] = [];
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      retryCount: 0,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
        calledModels.push(body.model);
        if (body.model === 'broken') {
          return streamResponse(['{"error":"model crashed"}\n'], 'application/x-ndjson');
        }
        return streamResponse(
          ['{"message":{"role":"assistant","content":"recovered"},"done":true}\n'],
          'application/x-ndjson',
        );
      },
      endpointsConfig: {
        endpoints: [{ id: 'oll', protocol: 'ollama', baseUrl: 'http://127.0.0.1:11434' }],
        roles: { chat: { primary: 'oll/broken', fallback: 'oll/healthy' } },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    const res = await ctx.llm.chat({
      task: 'chat',
      sessionId: 's-ollama-error',
      messages: [{ role: 'user', content: 'hi' }],
      onDelta: () => {},
    });
    expect(res.text).toBe('recovered');
    expect(calledModels).toEqual(['broken', 'healthy']);
  });

  it('P2.4: Anthropic tracks effective frames before stream errors', async () => {
    const frames = [
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n',
      'data: {"type":"error","error":{"message":"policy blocked after partial output"}}\n\n',
    ];

    const err = await callAnthropicChat({
      endpoint: { id: 'ant', protocol: 'anthropic', baseUrl: 'https://ant.local' },
      modelId: 'claude',
      modelUid: 'ant/claude',
      task: 'chat',
      sessionId: 's-ant-error',
      messages: [{ role: 'user', content: 'hi' }],
      params: {},
      quirks: {},
      capabilities: {
        vision: false,
        tools: true,
        jsonMode: false,
        reasoning: false,
        embedding: false,
      },
      onDelta: () => {},
      fetchImpl: async () => streamResponse(frames, 'text/event-stream'),
    }).catch((error: unknown) => error);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/policy blocked/);
    expect((err as Error & { retryable?: boolean }).retryable).toBe(false);
    expect((err as Error & { sawEffectiveFrame?: boolean }).sawEffectiveFrame).toBe(true);
  });

  it('P2.4: LLM_STREAM_IDLE is 60s and retries a hanging SSE reader as TIMEOUT', async () => {
    expect(LLM_STREAM_IDLE_MS).toBe(60_000);
    vi.useFakeTimers();
    const ctx = new Context();
    let calls = 0;
    try {
      await ctx.plugin(llmRouterPlugin, {
        retryCount: 1,
        retryBaseDelayMs: 0,
        fetchImpl: async () => {
          calls += 1;
          if (calls === 1) {
            return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' },
            });
          }
          return streamResponse(
            [
              'data: {"choices":[{"delta":{"content":"idle-retry-ok"}}]}\n\n',
              'data: [DONE]\n\n',
            ],
            'text/event-stream',
          );
        },
        endpointsConfig: {
          endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
          roles: { chat: { primary: 'ep/slow' } },
        },
      });

      const pending = ctx.llm.chat({
        task: 'chat',
        sessionId: 's-idle',
        messages: [{ role: 'user', content: 'hi' }],
        onDelta: () => {},
      });
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(LLM_STREAM_IDLE_MS + 1);
      const result = await pending;

      expect(result.text).toBe('idle-retry-ok');
      expect(calls).toBe(2);
      expect(classifyLlmError(new TimeoutReason('LLM_STREAM_IDLE', LLM_STREAM_IDLE_MS)).code).toBe(
        'TIMEOUT',
      );
    } finally {
      await ctx.root.fiber.dispose();
      vi.useRealTimers();
    }
  });
});
