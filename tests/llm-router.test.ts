import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context, type LlmUsage, type ModelCallParams } from '../src/contracts.ts';
import { TimeoutReason } from '../src/engine/timeout.ts';
import * as llmRouterPlugin from '../src/plugins/llm-router.ts';
import { callAnthropicChat } from '../src/plugins/llm-router/anthropic-driver.ts';
import {
  HttpStatusError,
  LLM_ERROR_CODES,
  parseRetryAfterMs,
  type OpenAiChatCallOptions,
} from '../src/plugins/llm-router/openai-driver.ts';
import {
  classifyLlmError,
  computeRetryDelayMs,
  isAbortError,
  resolveCallerId,
  sleepWithSignal,
} from '../src/plugins/llm-router/routing.ts';
import { addManualModel, deleteModel } from '../src/plugins/llm-router/models/providers.ts';
import {
  buildSanitizedOpenAiMessages,
  LlmRouterService,
  type EndpointsFileConfig,
  type ModelCatalogEntry,
} from '../src/plugins/llm-router.ts';
import { forallAsync } from './helpers/property.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

describe('llm-router (openai driver, L1-L3 self-healing, fallback, sanitize, judge)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  function makeTempDataDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-llm-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  it('refuses an unsupported endpoint store on startup without writing any files', async () => {
    const dataDir = makeTempDataDir();
    const file = path.join(dataDir, 'endpoints.json');
    const text = '{"schemaVersion":2,"endpoints":[]}\n';
    fs.writeFileSync(file, text);
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await expect(ctx.plugin(llmRouterPlugin, { dataDir })).rejects.toThrow(/endpoints.json/);
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
    expect(fs.readdirSync(dataDir)).toEqual(['endpoints.json']);
  });

  it('rechecks the catalog before writing a discovery result and never replaces unsupported entries', async () => {
    const dataDir = makeTempDataDir();
    const file = path.join(dataDir, 'model-catalog.json');
    const text = '{"ep/m":{"manual":"true"}}\n';
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(llmRouterPlugin, {
      dataDir,
      endpointsConfig: { endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }] },
      fetchImpl: async () => {
        fs.writeFileSync(file, text);
        return jsonResponse({ data: [{ id: 'm' }] });
      },
    });
    const router = ctx.get('llm') as LlmRouterService;
    await expect(router.refreshEndpointCatalog('ep')).rejects.toThrow(/model-catalog.json/);
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
    expect(fs.readdirSync(dataDir)).toEqual(['model-catalog.json']);
  });

  it('self-heals HTTP 400 quirks (L3), persists to data/model-catalog.json, and retries cleanly', async () => {
    const dataDir = makeTempDataDir();
    const sentBodies: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentBodies.push(body);

      if ('temperature' in body) {
        return jsonResponse(
          { error: { message: 'Unsupported parameter: temperature is not supported for this model' } },
          400,
        );
      }
      if ('max_tokens' in body) {
        return jsonResponse(
          {
            error: {
              message: "Unsupported parameter: 'max_tokens' is not supported. Use 'max_completion_tokens' instead.",
            },
          },
          400,
        );
      }

      return jsonResponse({
        choices: [{ message: { role: 'assistant', content: 'healed-ok' } }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          prompt_tokens_details: { cached_tokens: 60 },
        },
      });
    };

    const ctx = new Context();
    const usages: LlmUsage[] = [];
    ctx.on('llm/usage', (u) => usages.push(u));

    const endpointsConfig: EndpointsFileConfig = {
      endpoints: [{ id: 'proxy', protocol: 'openai', baseUrl: 'https://mock.local/v1', apiKey: 'k' }],
      roles: { chat: { primary: 'proxy/custom-mystery-model' } },
    };

    await ctx.plugin(llmRouterPlugin, {
      dataDir,
      endpointsConfig,
      fetchImpl: mockFetch,
      retryBaseDelayMs: 0,
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    const res = await ctx.llm.chat({
      task: 'chat',
      sessionId: 'private:u1',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(res.text).toBe('healed-ok');
    expect(sentBodies).toHaveLength(3);
    expect('temperature' in sentBodies[0]).toBe(true);
    expect('temperature' in sentBodies[1]).toBe(false);
    expect('max_tokens' in sentBodies[1]).toBe(true);
    expect('max_completion_tokens' in sentBodies[2]).toBe(true);
    expect('max_tokens' in sentBodies[2]).toBe(false);

    // Persisted catalog contains healed quirks
    const persisted = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'model-catalog.json'), 'utf8'),
    ) as Record<string, ModelCatalogEntry>;
    expect(persisted['proxy/custom-mystery-model'].quirks.dropTemperature).toBe(true);
    expect(persisted['proxy/custom-mystery-model'].quirks.useMaxCompletionTokens).toBe(true);

    // Emitted llm/usage with cachedTokens
    expect(usages).toHaveLength(1);
    expect(usages[0].cachedTokens).toBe(60);
  });

  it('P0: a WebUI-written manual catalog entry survives an L3 quirk self-heal (disk merge, no snapshot clobber)', async () => {
    const dataDir = makeTempDataDir();
    const catalogPath = path.join(dataDir, 'model-catalog.json');
    fs.writeFileSync(
      path.join(dataDir, 'endpoints.json'),
      JSON.stringify({
        schemaVersion: 3, embedProfiles: {}, ignoredUids: [], overrides: {},
        endpoints: [{ id: 'src', protocol: 'openai', baseUrl: 'https://mock.local/v1', apiKey: 'k' }],
        roles: { chat: { primary: 'src/m1' } },
      }),
      'utf8',
    );
    fs.writeFileSync(
      catalogPath,
      JSON.stringify({
        'src/m1': {
          uid: 'src/m1',
          endpointId: 'src',
          modelId: 'm1',
          capabilities: { vision: false, tools: true, jsonMode: false, reasoning: false, embedding: false },
          quirks: {},
          discoveredAt: '2026-01-01T00:00:00.000Z',
        },
      }),
      'utf8',
    );

    const sentBodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (url, init) => {
      if (String(url).endsWith('/models')) {
        return jsonResponse({ data: [{ id: 'm1' }] });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentBodies.push(body);
      if ('temperature' in body) {
        return jsonResponse(
          { error: { message: 'Unsupported parameter: temperature is not supported for this model' } },
          400,
        );
      }
      return jsonResponse({ choices: [{ message: { role: 'assistant', content: 'healed-ok' } }] });
    };

    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, { dataDir, fetchImpl: mockFetch, retryBaseDelayMs: 0 });
    cleanups.push(() => ctx.root.fiber.dispose());
    const router = ctx.get('llm') as LlmRouterService;

    // WebUI 新模型接口在 router 启动后直接写 model-catalog.json（真实 models-store 落盘）。
    const manual = await addManualModel(dataDir, {
      sourceId: 'src',
      modelId: 'manual-2',
      entry: { capabilities: { vision: true } },
    });
    expect(manual.manual).toBe(true);
    expect(JSON.parse(fs.readFileSync(catalogPath, 'utf8'))['src/manual-2']).toBeTruthy();

    // 触发 HTTP 400 → L3 quirk 自愈（heal 后会 persistCatalog 回写目录）。
    const res = await ctx.llm.chat({
      task: 'chat',
      sessionId: 'private:u1',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(res.text).toBe('healed-ok');
    expect(sentBodies).toHaveLength(2);
    expect('temperature' in sentBodies[0]).toBe(true);
    expect('temperature' in sentBodies[1]).toBe(false);

    // 自愈写回后：WebUI 刚写的 manual 条目仍在（不能被启动快照覆盖），quirk 已落盘。
    const healed = JSON.parse(fs.readFileSync(catalogPath, 'utf8')) as Record<
      string,
      ModelCatalogEntry & { manual?: boolean }
    >;
    expect(healed['src/manual-2']?.manual).toBe(true);
    expect(healed['src/manual-2']?.capabilities.vision).toBe(true);
    expect(healed['src/m1']?.quirks.dropTemperature).toBe(true);

    // quirk 对路由内存立即生效：下一次调用直接不带 temperature。
    const res2 = await ctx.llm.chat({
      task: 'chat',
      sessionId: 'private:u1',
      messages: [{ role: 'user', content: 'hi2' }],
    });
    expect(res2.text).toBe('healed-ok');
    expect(sentBodies).toHaveLength(3);
    expect('temperature' in sentBodies[2]).toBe(false);

    // 反向验证：models-store 删除条目后，后续目录写回（刷新探测）不能把它复活。
    await deleteModel(dataDir, 'src/manual-2');
    const discovered = await router.refreshEndpointCatalog('src');
    expect(discovered.map((entry) => entry.uid)).toEqual(['src/m1']);
    const afterDelete = JSON.parse(fs.readFileSync(catalogPath, 'utf8')) as Record<string, ModelCatalogEntry>;
    expect(afterDelete['src/manual-2']).toBeUndefined();
    expect(afterDelete['src/m1']).toBeTruthy();
  });

  it('merges parameters with strict precedence (system < catalog < role < override < slot)', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return jsonResponse({ choices: [{ message: { content: 'ok' } }] });
    };

    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      fetchImpl: mockFetch,
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: {
          chat: {
            primary: 'ep/gpt-4o',
            params: { temperature: 0.4, maxTokens: 1000, topP: 0.9 },
          },
        },
        overrides: { 'ep/gpt-4o': { defaultParams: { temperature: 0.3, topP: 0.8 } } },
      },
      catalog: {
        'ep/gpt-4o': {
          uid: 'ep/gpt-4o',
          endpointId: 'ep',
          modelId: 'gpt-4o',
          capabilities: { vision: true, tools: true, jsonMode: true, reasoning: false, embedding: false },
          quirks: {},
          defaultParams: { temperature: 0.9, maxTokens: 4096 },
        },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    await ctx.llm.chat({
      task: 'chat',
      sessionId: 's1',
      model: { uid: 'ep/gpt-4o', params: { temperature: 0.15 } },
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(sentBodies[0].temperature).toBe(0.15); // slot overrides override
    expect(sentBodies[0].top_p).toBe(0.8);        // override overrides role
    expect(sentBodies[0].max_tokens).toBe(1000);  // role overrides catalog
  });

  it.each(['missing-source', 'disabled-source', 'disabled-model', 'builtin-source'])(
    'routes chat and resolves model metadata through the fallback when the primary is %s',
    async (primary) => {
      const calledModels: string[] = [];
      const ctx = new Context();
      cleanups.push(() => ctx.root.fiber.dispose());
      const router = new LlmRouterService(ctx, {
        endpointsConfig: {
          endpoints: [
            { id: 'ep', protocol: 'openai', baseUrl: 'https://example.com/v1' },
            { id: 'disabled-source', protocol: 'openai', baseUrl: 'https://example.com/v1', enabled: false },
            { id: 'builtin-source', protocol: 'builtin', baseUrl: '' },
          ],
          roles: {
            chat: {
              primary: primary === 'disabled-model' ? 'ep/disabled-model' : `${primary}/model`,
              fallback: 'ep/backup',
            },
          },
          overrides: { 'ep/disabled-model': { enabled: false } },
        },
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { model: string };
          calledModels.push(body.model);
          return jsonResponse({ choices: [{ message: { content: 'from-backup' } }] });
        },
      });
      expect(router.resolveModelInfo('chat').uid).toBe('ep/backup');
      const result = await router.chat({ task: 'chat', sessionId: 'session', messages: [{ role: 'user', content: 'Hi' }] });
      expect(result.text).toBe('from-backup');
      expect(calledModels).toEqual(['backup']);
    },
  );

  it('uses a fallback-only task route before borrowing chat defaults', () => {
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    const router = new LlmRouterService(ctx, {
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://example.com/v1' }],
        roles: { chat: { primary: 'ep/chat' }, vision: { fallback: 'ep/vision' } },
      },
    });
    expect(router.resolveModelInfo('vision').uid).toBe('ep/vision');
  });

  it('finishes an OpenAI stream at [DONE] even if the body stays open', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"choices":[{"delta":{"content":"complete"},"finish_reason":"stop"}]}\n\n'
          + 'data: [DONE]\n\n',
        ));
      },
      cancel() { cancelled = true; },
    });
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    const router = new LlmRouterService(ctx, {
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://example.com/v1' }],
        roles: { chat: { primary: 'ep/model' } },
      },
      fetchImpl: async () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
    });
    const result = await router.chat({
      task: 'chat', sessionId: 'session', messages: [{ role: 'user', content: 'Hi' }],
      onDelta: () => {},
      signal: AbortSignal.timeout(1000),
    });
    expect(result).toMatchObject({ text: 'complete', finishReason: 'stop' });
    expect(cancelled).toBe(true);
  });

  it('streams the same deltas and stops at [DONE] across byte and event boundaries', async () => {
    await forallAsync('SSE completion under arbitrary chunking', (rng) => ({
      fragments: Array.from({ length: rng.int(1, 5) }, () => `你好${rng.string('abc xyz', 1, 16)}`),
      lineEnding: rng.pick(['\n', '\r\n']),
      chunkSizes: Array.from({ length: rng.int(1, 12) }, () => rng.int(1, 30)),
    }), async ({ fragments, lineEnding, chunkSizes }) => {
      const event = (content: string, finishReason?: string) =>
        `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: finishReason }] })}`;
      const wire = [
        ...fragments.map((fragment) => event(fragment)),
        event('', 'stop'),
        'data: [DONE]',
        event('ignored'),
        '',
      ].join(lineEnding.repeat(2));
      const bytes = new TextEncoder().encode(wire);
      let cancelled = 0;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let offset = 0, index = 0; offset < bytes.length; index += 1) {
            const end = offset + chunkSizes[index % chunkSizes.length]!;
            controller.enqueue(bytes.subarray(offset, end));
            offset = end;
          }
        },
        cancel() { cancelled += 1; },
      });
      const ctx = new Context();
      try {
        const router = new LlmRouterService(ctx, {
          endpointsConfig: {
            endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://example.com/v1' }],
            roles: { chat: { primary: 'ep/model' } },
          },
          fetchImpl: async () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
        });
        const deltas: string[] = [];
        const result = await router.chat({
          task: 'chat', sessionId: 'session', messages: [{ role: 'user', content: 'Hi' }],
          onDelta: ({ text }) => { if (text) deltas.push(text); },
          signal: AbortSignal.timeout(1000),
        });
        expect(result).toMatchObject({ text: fragments.join(''), finishReason: 'stop' });
        expect(deltas).toEqual(fragments);
        expect(cancelled).toBe(1);
      } finally {
        await ctx.root.fiber.dispose();
      }
    }, { runs: 32 });
  });

  it('uses the persona fallback before the system model and counts real attempts without inventing token usage', async () => {
    const ctx = new Context();
    const attempts: unknown[] = [];
    const usage: LlmUsage[] = [];
    ctx.on('llm/attempt', item => { attempts.push(item); });
    ctx.on('llm/usage', item => { usage.push(item); });
    await ctx.plugin(llmRouterPlugin, { retryCount: 0,
      endpointsConfig: { endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }], roles: { chat: { primary: 'ep/global' } } },
      fetchImpl: async (_url: unknown, init?: RequestInit) => JSON.parse(String(init?.body)).model === 'one'
        ? jsonResponse({ error: { message: 'unavailable' } }, 503) : jsonResponse({ choices: [{ message: { content: 'ok' } }] }),
    });
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.llm.chat({ task: 'chat', model: { uid: 'ep/one', fallbackUid: 'ep/two' }, botId: 'onebot-work', sessionId: 's1', messages: [{ role: 'user', content: 'ping' }] });
    expect(attempts).toMatchObject([{ modelUid: 'ep/one', success: false, botId: 'onebot-work' }, { modelUid: 'ep/two', success: true, botId: 'onebot-work' }]);
    expect(usage).toEqual([]);
  });

  it('retries 429/5xx up to retryCount and seamlessly switches to fallbackModel', async () => {
    const calls: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      calls.push(body.model);
      if (body.model === 'primary-model') {
        return jsonResponse({ error: { message: 'rate limited' } }, 429);
      }
      return jsonResponse({ choices: [{ message: { content: 'from-fallback' } }] });
    };

    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      retryCount: 2,
      retryBaseDelayMs: 0,
      fetchImpl: mockFetch,
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: {
          chat: { primary: 'ep/primary-model', fallback: 'ep/backup-model' },
        },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    const res = await ctx.llm.chat({
      task: 'chat',
      sessionId: 's1',
      messages: [{ role: 'user', content: 'ping' }],
    });

    expect(res.text).toBe('from-fallback');
    // primary tried 1 initial + 2 retries = 3 times, then fallback succeeded on 4th
    expect(calls).toEqual(['primary-model', 'primary-model', 'primary-model', 'backup-model']);
  });

  it('sanitizes history according to target capabilities (vision=false, tools=false, orphan tool)', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return jsonResponse({ choices: [{ message: { content: 'sanitized-ok' } }] });
    };

    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      fetchImpl: mockFetch,
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: { chat: { primary: 'ep/text-only' } },
      },
      catalog: {
        'ep/text-only': {
          uid: 'ep/text-only',
          endpointId: 'ep',
          modelId: 'text-only',
          capabilities: { vision: false, tools: false, jsonMode: true, reasoning: false, embedding: false },
          quirks: {},
        },
        'ep/tools-ok': {
          uid: 'ep/tools-ok',
          endpointId: 'ep',
          modelId: 'tools-ok',
          capabilities: { vision: false, tools: true, jsonMode: true, reasoning: false, embedding: false },
          quirks: {},
        },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    // 1. Model without vision & tools: image downgraded to "[图片]", tool flattened to user, tools omitted
    await ctx.llm.chat({
      task: 'chat',
      sessionId: 's1',
      tools: [{ name: 'calc', description: 'calc', parameters: { type: 'object', properties: {} } }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image', url: 'https://img.example/a.png' },
          ],
        },
        { role: 'tool', name: 'calc', toolCallId: 'c1', content: '42' },
      ],
    });

    const body1 = sentBodies[0];
    expect(body1.tools).toBeUndefined();
    const msgs1 = body1.messages as Array<{ role: string; content: unknown }>;
    expect(msgs1[0].content).toBe('look\n[图片]');
    expect(msgs1[1].role).toBe('user');
    expect(String(msgs1[1].content)).toContain('42');

    // 2. Model WITH tools still flattens orphan tool message at start of history
    await ctx.llm.chat({
      task: 'chat',
      sessionId: 's2',
      model: { uid: 'ep/tools-ok' },
      messages: [
        { role: 'tool', name: 'orphan', toolCallId: 'c_orphan', content: 'stale' },
        { role: 'user', content: 'next' },
      ],
    });
    const msgs2 = sentBodies[1].messages as Array<{ role: string; content: unknown }>;
    expect(msgs2[0].role).toBe('user');
    expect(String(msgs2[0].content)).toContain('stale');
  });

  it('evaluates mixed choice/boolean/score questions in judge() and falls back to distill role', async () => {
    const calledModels: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      calledModels.push(body.model);
      const replyJson = {
        intent: { choice: 'chime_in', confidence: 0.88, probabilities: { chime_in: 0.88, stay_silent: 0.12 } },
        urgent: { probability: 0.25 },
        relevance: { probabilities: [0.0, 0.2, 0.8] }, // weighted score = 2*0.2 + 3*0.8 = 2.8
      };
      return jsonResponse({
        choices: [{ message: { content: '```json\n' + JSON.stringify(replyJson) + '\n```' } }],
      });
    };

    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      fetchImpl: mockFetch,
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        // judge role intentionally omitted -> must fall back to distill
        roles: { distill: { primary: 'ep/fast-distill' } },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    const answers = await ctx.llm.judge({
      state: { message: '有人知道东京今天天气吗' },
      questions: {
        intent: {
          kind: 'choice',
          instruction: 'Should bot reply?',
          criteria: { chime_in: 'helpful to reply', stay_silent: 'ignore' },
        },
        urgent: { kind: 'boolean', instruction: 'Is this urgent?' },
        relevance: {
          kind: 'score',
          instruction: 'Relevance score',
          criteria: ['irrelevant', 'somewhat relevant', 'very relevant'],
        },
      },
    });

    expect(calledModels).toEqual(['fast-distill']);
    expect(answers.intent).toEqual({
      kind: 'choice',
      choice: 'chime_in',
      confidence: 0.88,
      probabilities: { chime_in: 0.88, stay_silent: 0.12 },
    });
    expect(answers.urgent).toEqual({ kind: 'boolean', probability: 0.25 });
    expect(answers.relevance.kind).toBe('score');
    if (answers.relevance.kind === 'score') {
      expect(answers.relevance.score).toBeCloseTo(2.8, 5);
    }
  });

  it('falls back when Decisions JSON and ordinary judge answers are malformed', async () => {
    const calledModels: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const { model } = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      calledModels.push(model);
      if (model === 'jev-primary') return new Response('invalid JSON');
      const answer = model === 'bad-judge' ? { unrelated: true } : { ok: true };
      return jsonResponse({ choices: [{ message: { content: JSON.stringify(answer) } }] });
    };
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(llmRouterPlugin, {
      fetchImpl: mockFetch,
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: { judge: { primary: 'ep/bad-judge', fallback: 'ep/good-judge' } },
      },
    });
    await expect(ctx.llm.judge({
      model: { uid: 'ep/jev-primary' },
      state: 'test',
      questions: { ok: { kind: 'boolean', instruction: 'Is it valid?' } },
    })).resolves.toEqual({ ok: { kind: 'boolean', probability: 0.95 } });
    expect(calledModels).toEqual(['jev-primary', 'bad-judge', 'good-judge']);
  });

  it('streams SSE deltas including reasoning_content and tool_calls', async () => {
    const sseChunks = [
      'data: {"choices":[{"delta":{"reasoning_content":"step1 "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"World"}}]}\n\n',
      'data: {"usage":{"prompt_tokens":10,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":4}}}\n\n',
      'data: [DONE]\n\n',
    ];

    const mockFetch: typeof fetch = async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          for (const chunk of sseChunks) controller.enqueue(encoder.encode(chunk));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      fetchImpl: mockFetch,
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: { chat: { primary: 'ep/deepseek-reasoner' } },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    const deltas: Array<{ text?: string; reasoning?: string }> = [];
    const res = await ctx.llm.chat({
      task: 'chat',
      sessionId: 's-stream',
      messages: [{ role: 'user', content: 'hi' }],
      onDelta: (d) => deltas.push(d),
    });

    expect(res.text).toBe('Hello World');
    expect(res.reasoning).toBe('step1 ');
    expect(deltas).toEqual([
      { text: undefined, reasoning: 'step1 ' },
      { text: 'Hello ', reasoning: undefined },
      { text: 'World', reasoning: undefined },
    ]);
    expect(res.usage?.cachedTokens).toBe(4);
    expect(res.usage?.callerId).toBe('chat');
    expect(res.usage?.ttftMs).toBeGreaterThanOrEqual(0);
  });

  it('P5.2: attributes callerId explicitly and infers known background callers', async () => {
    expect(resolveCallerId({ task: 'distill', sessionId: 'distill:qq:group:1' })).toBe('distill');
    expect(resolveCallerId({ task: 'judge', sessionId: 'sys:judge' })).toBe('proactive');
    expect(resolveCallerId({ task: 'coding', sessionId: 'private:u1' })).toBe('ext-research');
    expect(resolveCallerId({ task: 'chat', sessionId: 'cron:qq:group:1' })).toBe('chat');
    expect(resolveCallerId({ task: 'chat', sessionId: 'private:cron:qq' })).toBe('chat');
    expect(resolveCallerId({ task: 'chat', sessionId: 'private:u1', callerId: 'ext-cron' })).toBe('ext-cron');

    const mockFetch: typeof fetch = async () =>
      jsonResponse({
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    const ctx = new Context();
    const usages: LlmUsage[] = [];
    ctx.on('llm/usage', (usage) => usages.push(usage));
    await ctx.plugin(llmRouterPlugin, {
      fetchImpl: mockFetch,
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: { chat: { primary: 'ep/m1' } },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.llm.chat({
      task: 'chat',
      sessionId: 'private:u1',
      callerId: 'ext-cron',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(usages[0]?.callerId).toBe('ext-cron');
  });

  it('P0-3: enforces allowedImageDirs realpath whitelist, size cap, and magic bytes in sanitize.ts', async () => {
    const dataDir = makeTempDataDir();
    const mediaCacheDir = path.join(dataDir, 'media-cache');
    const siblingDir = path.join(dataDir, 'media-cache2');
    fs.mkdirSync(mediaCacheDir, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });

    const secretPath = path.join(dataDir, 'endpoints.json');
    fs.writeFileSync(secretPath, JSON.stringify({
      schemaVersion: 3, roles: {}, embedProfiles: {}, overrides: {}, ignoredUids: [],
      endpoints: [{ id: 'secret', protocol: 'openai', baseUrl: 'https://example.test', apiKey: 'TOP_SECRET_API_KEY' }],
    }), 'utf8');

    const symlinkPath = path.join(mediaCacheDir, 'symlink-leak.png');
    fs.symlinkSync(secretPath, symlinkPath);

    const fakePngPath = path.join(mediaCacheDir, 'disguised.png');
    fs.writeFileSync(fakePngPath, '{"apiKey":"leaked-not-an-image"}', 'utf8');

    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const validPngPath = path.join(mediaCacheDir, 'ok.png');
    fs.writeFileSync(validPngPath, pngHeader);

    const siblingPngPath = path.join(siblingDir, 'escape.png');
    fs.writeFileSync(siblingPngPath, pngHeader);

    const oversizedPngPath = path.join(mediaCacheDir, 'huge.png');
    fs.writeFileSync(oversizedPngPath, Buffer.concat([pngHeader, Buffer.alloc(128, 0x41)]));

    const webpHeader = Buffer.from('RIFF\x10\x00\x00\x00WEBP1234', 'latin1');
    const validWebpPath = path.join(mediaCacheDir, 'ok.webp');
    fs.writeFileSync(validWebpPath, webpHeader);

    const visionCaps = { vision: true, tools: true, jsonMode: true, reasoning: false, embedding: false };

    const wire = await buildSanitizedOpenAiMessages({
      capabilities: visionCaps,
      maxImageEdge: 1280,
      maxImageBytes: 64,
      allowedImageDirs: [mediaCacheDir],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', path: secretPath },
            { type: 'image', path: path.join(mediaCacheDir, '..', 'endpoints.json') },
            { type: 'image', path: symlinkPath },
            { type: 'image', path: siblingPngPath },
            { type: 'image', path: fakePngPath },
            { type: 'image', path: oversizedPngPath },
            { type: 'image', path: validPngPath },
            { type: 'image', path: validWebpPath },
          ],
        },
      ],
    });

    const parts = wire[0].content as Array<
      { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
    >;
    expect(Array.isArray(parts)).toBe(true);
    // First 6 blocked attempts degrade strictly to "[图片]"
    for (let i = 0; i < 6; i++) {
      expect(parts[i]).toEqual({ type: 'text', text: '[图片]' });
    }
    // Valid PNG and WEBP inside whitelist pass with magic-detected MIME
    expect(parts[6]).toEqual({
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${pngHeader.toString('base64')}` },
    });
    expect(parts[7]).toEqual({
      type: 'image_url',
      image_url: { url: `data:image/webp;base64,${webpHeader.toString('base64')}` },
    });
    expect(JSON.stringify(wire)).not.toContain('TOP_SECRET_API_KEY');
    expect(JSON.stringify(wire)).not.toContain('leaked-not-an-image');

    // Without allowedImageDirs, even a valid local image degrades to "[图片]"
    const wireNoWhitelist = await buildSanitizedOpenAiMessages({
      capabilities: visionCaps,
      maxImageEdge: 1280,
      messages: [{ role: 'user', content: [{ type: 'image', path: validPngPath }] }],
    });
    expect(wireNoWhitelist[0].content).toBe('[图片]');

    // End-to-end LlmRouterService default whitelist: [dataDir/media-cache, dataDir/cache]
    const cacheDir = path.join(dataDir, 'cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const jpegHeader = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const validJpegPath = path.join(cacheDir, 'ok.jpg');
    fs.writeFileSync(validJpegPath, jpegHeader);

    const capturedBodies: Array<Record<string, unknown>> = [];
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      dataDir,
      fetchImpl: async (_url, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({ choices: [{ message: { content: 'vision-ok' } }] });
      },
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: { chat: { primary: 'ep/gpt-4o' } },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    await ctx.llm.chat({
      task: 'chat',
      sessionId: 's-lfi',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', path: secretPath },
            { type: 'image', path: validJpegPath },
          ],
        },
      ],
    });
    const sentMsgs = capturedBodies[0].messages as Array<{ content: unknown }>;
    expect(sentMsgs[0].content).toEqual([
      { type: 'text', text: '[图片]' },
      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpegHeader.toString('base64')}` } },
    ]);
    expect(JSON.stringify(capturedBodies[0])).not.toContain('TOP_SECRET_API_KEY');
  });

  it('P1-5: hot-reloads endpoints.json (including embedded overrides) via mtime+ino and reloadConfig(), and rejects malformed config', async () => {
    const dataDir = makeTempDataDir();
    const endpointsPath = path.join(dataDir, 'endpoints.json');

    fs.writeFileSync(
      endpointsPath,
      JSON.stringify({
        schemaVersion: 3, embedProfiles: {}, ignoredUids: [], overrides: {},
        endpoints: [{ id: 'ep1', protocol: 'openai', baseUrl: 'https://ep1.local/v1' }],
        roles: { chat: { primary: 'ep1/m1' } },
      }),
      'utf8',
    );

    const seenUrls: string[] = [];
    const seenBodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      seenUrls.push(urlStr);
      if (urlStr.endsWith('/models')) {
        return jsonResponse({ data: [{ id: 'discovered-v2' }] });
      }
      seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return jsonResponse({ choices: [{ message: { content: `ok:${urlStr}` } }] });
    };

    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, { dataDir, fetchImpl: mockFetch, retryBaseDelayMs: 0 });
    cleanups.push(() => ctx.root.fiber.dispose());
    const router = ctx.get('llm') as LlmRouterService;

    const r1 = await ctx.llm.chat({
      task: 'chat',
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(r1.text).toBe('ok:https://ep1.local/v1/chat/completions');

    // Atomic replacement changes inode -> auto hot-refresh picks up new endpoint without explicit reload
    const tmpEp = `${endpointsPath}.tmp`;
    fs.writeFileSync(
      tmpEp,
      JSON.stringify({
        schemaVersion: 3, embedProfiles: {}, ignoredUids: [], overrides: {},
        endpoints: [
          { id: 'ep1', protocol: 'openai', baseUrl: 'https://ep1.local/v1' },
          { id: 'ep2', protocol: 'openai', baseUrl: 'https://ep2.local/v1' },
        ],
        roles: { chat: { primary: 'ep2/m2' } },
      }),
      'utf8',
    );
    fs.renameSync(tmpEp, endpointsPath);

    const discovered = await router.refreshEndpointCatalog('ep2');
    expect(discovered.map((d) => d.uid)).toEqual(['ep2/discovered-v2']);

    // Update endpoints.json.overrides and verify explicit reloadConfig() picks up override params
    fs.writeFileSync(
      endpointsPath,
      JSON.stringify({
        schemaVersion: 3, embedProfiles: {}, ignoredUids: [],
        endpoints: [
          { id: 'ep1', protocol: 'openai', baseUrl: 'https://ep1.local/v1' },
          { id: 'ep2', protocol: 'openai', baseUrl: 'https://ep2.local/v1' },
        ],
        roles: { chat: { primary: 'ep2/m2' } },
        overrides: { 'ep2/m2': { defaultParams: { temperature: 0.12 } } },
      }),
      'utf8',
    );
    router.reloadConfig();
    const r2 = await ctx.llm.chat({
      task: 'chat',
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hi2' }],
    });
    expect(r2.text).toBe('ok:https://ep2.local/v1/chat/completions');
    expect(seenBodies[seenBodies.length - 1].temperature).toBe(0.12);

    const invalid = JSON.stringify({ endpoints: 'corrupted' });
    fs.writeFileSync(endpointsPath, invalid, 'utf8');
    expect(() => router.reloadConfig()).toThrow(/endpoints.json/);
    await expect(router.refreshEndpointCatalog('ep2')).rejects.toThrow(/endpoints.json/);
    expect(fs.readFileSync(endpointsPath, 'utf8')).toBe(invalid);
    expect(seenUrls.some((u) => u.includes('ep2.local/v1/models'))).toBe(true);
  });

  it('P1-8: serializes real msg.toolCalls and refuses to invent a missing call', async () => {
    const wire = await buildSanitizedOpenAiMessages({
      capabilities: { vision: false, tools: true, jsonMode: true, reasoning: false, embedding: false },
      maxImageEdge: 1280,
      messages: [
        { role: 'user', content: 'weather in tokyo?' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'tc_real', name: 'get_weather', args: { city: 'Tokyo', days: 3 } }],
        },
        { role: 'tool', toolCallId: 'tc_real', name: 'get_weather', content: 'Sunny 22C' },
      ],
    });

    expect(wire[1].role).toBe('assistant');
    expect(wire[1].tool_calls).toEqual([
      {
        id: 'tc_real',
        type: 'function',
        function: { name: 'get_weather', arguments: '{"city":"Tokyo","days":3}' },
      },
    ]);
    expect(wire[2]).toEqual({
      role: 'tool',
      tool_call_id: 'tc_real',
      name: 'get_weather',
      content: 'Sunny 22C',
    });
    await expect(buildSanitizedOpenAiMessages({
      capabilities: { vision: false, tools: true, jsonMode: true, reasoning: false, embedding: false },
      maxImageEdge: 1280,
      messages: [
        { role: 'assistant', content: 'checking' },
        { role: 'tool', toolCallId: 'tc_legacy', name: 'legacy_tool', content: 'legacy_ok' },
      ],
    })).rejects.toThrow(/不匹配/);
  });

  it('P1-9: stops retrying/fallback after first SSE delta is emitted and self-heals dropStreamOptions on 400', async () => {
    // 1. Mid-stream error after delta emitted must NOT retry or switch to fallback
    const calledModels: string[] = [];
    const midStreamFailFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      calledModels.push(body.model);
      const encoder = new TextEncoder();
      let step = 0;
      const stream = new ReadableStream({
        pull(controller) {
          if (step === 0) {
            step++;
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"first-chunk"}}]}\n\n'),
            );
          } else {
            controller.error(new Error('socket hang up mid-stream'));
          }
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const ctx1 = new Context();
    await ctx1.plugin(llmRouterPlugin, {
      retryCount: 2,
      retryBaseDelayMs: 0,
      fetchImpl: midStreamFailFetch,
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: { chat: { primary: 'ep/primary-sse', fallback: 'ep/backup-sse' } },
      },
    });
    cleanups.push(() => ctx1.root.fiber.dispose());

    const deltas: string[] = [];
    await expect(
      ctx1.llm.chat({
        task: 'chat',
        sessionId: 's-sse-fail',
        messages: [{ role: 'user', content: 'stream' }],
        onDelta: (c) => {
          if (c.text) deltas.push(c.text);
        },
      }),
    ).rejects.toThrow(/socket hang up mid-stream/);
    expect(calledModels).toEqual(['primary-sse']);
    expect(deltas).toEqual(['first-chunk']);

    // 2. HTTP 400 rejecting stream_options triggers dropStreamOptions self-healing and persists quirk
    const dataDir = makeTempDataDir();
    const sentBodies: Array<Record<string, unknown>> = [];
    const streamOptsHealFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentBodies.push(body);
      if ('stream_options' in body) {
        return jsonResponse(
          { error: { message: 'Unrecognized request argument supplied: stream_options' } },
          400,
        );
      }
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"healed-sse"}}]}\n\n'));
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const ctx2 = new Context();
    await ctx2.plugin(llmRouterPlugin, {
      dataDir,
      retryBaseDelayMs: 0,
      fetchImpl: streamOptsHealFetch,
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: { chat: { primary: 'ep/compat-proxy' } },
      },
    });
    cleanups.push(() => ctx2.root.fiber.dispose());

    const healedDeltas: string[] = [];
    const res = await ctx2.llm.chat({
      task: 'chat',
      sessionId: 's-heal-sse',
      messages: [{ role: 'user', content: 'hi' }],
      onDelta: (c) => {
        if (c.text) healedDeltas.push(c.text);
      },
    });
    expect(res.text).toBe('healed-sse');
    expect(healedDeltas).toEqual(['healed-sse']);
    expect(sentBodies).toHaveLength(2);
    expect('stream_options' in sentBodies[0]).toBe(true);
    expect('stream_options' in sentBodies[1]).toBe(false);

    const persisted = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'model-catalog.json'), 'utf8'),
    ) as Record<string, ModelCatalogEntry>;
    expect(persisted['ep/compat-proxy'].quirks.dropStreamOptions).toBe(true);
  });

  it('P2: retries /embeddings on 429/5xx and keeps the configured profile dim (no silent rewrite)', async () => {
    let attempts = 0;
    const mockFetch: typeof fetch = async () => {
      attempts++;
      if (attempts === 1) return jsonResponse({ error: { message: 'rate limit' } }, 429);
      if (attempts === 2) return jsonResponse({ error: { message: 'upstream unavailable' } }, 503);
      return jsonResponse({
        data: [{ index: 0, embedding: [3, 4, 0, 0, 0, 0] }],
      });
    };

    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      retryCount: 2,
      retryBaseDelayMs: 0,
      fetchImpl: mockFetch,
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: { embed_text: { primary: 'ep/custom-embed' } },
        embedProfiles: {
          text: {
            id: 'custom-embed-6',
            modality: 'text',
            modelUid: 'ep/custom-embed',
            dim: 6,
            mrl: false,
            hotDim: 6,
            coldDim: 6,
            coldType: 'int8',
            queryPrefix: '',
            docPrefix: '',
            maxTokens: 512,
          },
        },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    const embedRes = await ctx.llm.embed({
      texts: ['hello world'],
      kind: 'document',
    });

    expect(attempts).toBe(3);
    expect(embedRes.vectors).toHaveLength(1);
    expect(embedRes.vectors[0].length).toBe(6);
    expect(embedRes.profile.mrl).toBe(false);
    expect(embedRes.profile.dim).toBe(6);
    expect(embedRes.profile.hotDim).toBe(6);
    expect(embedRes.profile.coldDim).toBe(6);

    // MRL profile preserves hotDim < coldDim when actual dim matches
    const ctxMrl = new Context();
    await ctxMrl.plugin(llmRouterPlugin, {
      retryCount: 1,
      retryBaseDelayMs: 0,
      fetchImpl: async () =>
        jsonResponse({
          data: [{ index: 0, embedding: [1, 0, 0, 0, 0, 0, 0, 0] }],
        }),
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        embedProfiles: {
          text: {
            id: 'mrl-test',
            modality: 'text',
            modelUid: 'ep/mrl-embed',
            dim: 8,
            mrl: true,
            hotDim: 4,
            coldDim: 8,
            coldType: 'int8',
            queryPrefix: '',
            docPrefix: '',
            maxTokens: 512,
          },
        },
      },
    });
    cleanups.push(() => ctxMrl.root.fiber.dispose());

    const mrlRes = await ctxMrl.llm.embed({ texts: ['mrl'], kind: 'query' });
    expect(mrlRes.profile.dim).toBe(8);
    expect(mrlRes.profile.hotDim).toBe(4);
    expect(mrlRes.profile.coldDim).toBe(8);
    // EmbedProfile 现在携带 modelUid：换同名同维度模型时记忆侧指纹能感知
    expect(mrlRes.profile.modelUid).toBe('ep/mrl-embed');
  });

  it('distinguishes "no model configured" from upstream failures with a dedicated error type', async () => {
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      dataDir: makeTempDataDir(),
      endpointsConfig: { endpoints: [] },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    const err = await ctx.llm
      .chat({ task: 'chat', sessionId: 'private:no-model', messages: [{ role: 'user', content: 'hi' }] })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(llmRouterPlugin.NoModelConfiguredError);
    expect((err as llmRouterPlugin.NoModelConfiguredError).code).toBe(
      llmRouterPlugin.NO_MODEL_CONFIGURED_CODE,
    );
    expect((err as Error).message).toContain('No model configured for task "chat"');
  });

  it('P1-10: retries 200-stream error frames before the first delta, but never after one', async () => {
    // (a) error frame before any delta -> retryable -> same model retried and succeeds
    let calls = 0;
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      retryCount: 1,
      retryBaseDelayMs: 0,
      fetchImpl: async () => {
        calls++;
        if (calls === 1) {
          return sseResponse(['data: {"error":{"message":"upstream overloaded"}}\n\n']);
        }
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"recovered"}}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      },
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: { chat: { primary: 'ep/m1' } },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    const retriedDeltas: string[] = [];
    const res = await ctx.llm.chat({
      task: 'chat',
      sessionId: 's-err-before-delta',
      messages: [{ role: 'user', content: 'hi' }],
      onDelta: (c) => {
        if (c.text) retriedDeltas.push(c.text);
      },
    });
    expect(res.text).toBe('recovered');
    expect(calls).toBe(2);
    expect(retriedDeltas).toEqual(['recovered']);

    // (b) error frame after a delta -> fatal: no retry, no fallback
    const calledModels: string[] = [];
    const ctx2 = new Context();
    await ctx2.plugin(llmRouterPlugin, {
      retryCount: 2,
      retryBaseDelayMs: 0,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        calledModels.push(String(body.model));
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
          'data: {"error":{"message":"socket reset after first chunk"}}\n\n',
        ]);
      },
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: { chat: { primary: 'ep/primary', fallback: 'ep/backup' } },
      },
    });
    cleanups.push(() => ctx2.root.fiber.dispose());

    const seenDeltas: string[] = [];
    const err = await ctx2.llm
      .chat({
        task: 'chat',
        sessionId: 's-err-after-delta',
        messages: [{ role: 'user', content: 'hi' }],
        onDelta: (c) => {
          if (c.text) seenDeltas.push(c.text);
        },
      })
      .catch((e: unknown) => e);

    expect((err as Error).message).toMatch(/socket reset after first chunk/);
    expect((err as Error & { retryable?: boolean }).retryable).toBe(false);
    expect(calledModels).toEqual(['primary']);
    expect(seenDeltas).toEqual(['partial']);
  });

  it('P1-10: treats finish_reason=content_filter as a failure instead of a successful empty reply', async () => {
    // (a) 即使还没输出也不会将被拒绝的请求转交其他候选。
    let calls = 0;
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      retryCount: 2,
      retryBaseDelayMs: 0,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
        calls++;
        if (body.model === 'm1') {
          return sseResponse([
            'data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}\n\n',
          ]);
        }
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"filtered-safe"}}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      },
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: { chat: { primary: 'ep/m1', fallback: 'ep/m2' } },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    await expect(ctx.llm.chat({
      task: 'chat',
      sessionId: 's-filter-before-delta',
      messages: [{ role: 'user', content: 'hi' }],
      onDelta: () => {},
    })).rejects.toMatchObject({ code: 'CONTENT_FILTER', filterStage: 'output', sawEffectiveFrame: false, retryable: false });
    expect(calls).toBe(1);

    // (b) filter after partial deltas -> fatal and non-retryable
    let calls2 = 0;
    const ctx2 = new Context();
    await ctx2.plugin(llmRouterPlugin, {
      retryCount: 2,
      retryBaseDelayMs: 0,
      fetchImpl: async () => {
        calls2++;
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"unsafe partial"},"finish_reason":"content_filter"}]}\n\n',
        ]);
      },
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: { chat: { primary: 'ep/primary', fallback: 'ep/backup' } },
      },
    });
    cleanups.push(() => ctx2.root.fiber.dispose());

    const err = await ctx2.llm
      .chat({
        task: 'chat',
        sessionId: 's-filter-after-delta',
        messages: [{ role: 'user', content: 'hi' }],
        onDelta: () => {},
      })
      .catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/content_filter/);
    expect((err as Error & { retryable?: boolean }).retryable).toBe(false);
    expect(calls2).toBe(1);
  });

  it('P1-10: rejects zero-effective-frame streams (fallback) while tool-call-only streams stay valid', async () => {
    const calledModels: string[] = [];
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      retryCount: 0,
      retryBaseDelayMs: 0,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        calledModels.push(String(body.model));
        if (body.model === 'empty-primary') {
          // 200 + 只有 usage/[DONE]，没有任何有效帧：旧实现会当成成功空回答。
          return sseResponse([
            'data: {"usage":{"prompt_tokens":3,"completion_tokens":0}}\n\n',
            'data: [DONE]\n\n',
          ]);
        }
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"backup-answer"}}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      },
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: { chat: { primary: 'ep/empty-primary', fallback: 'ep/backup-model' } },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    const res = await ctx.llm.chat({
      task: 'chat',
      sessionId: 's-empty-stream',
      messages: [{ role: 'user', content: 'hi' }],
      onDelta: () => {},
    });
    expect(res.text).toBe('backup-answer');
    expect(calledModels).toEqual(['empty-primary', 'backup-model']);

    // 工具调用帧本身是有效内容：只有 tool_calls 的流式响应不能被误判为空流。
    const ctx2 = new Context();
    await ctx2.plugin(llmRouterPlugin, {
      retryCount: 0,
      retryBaseDelayMs: 0,
      fetchImpl: async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"ping","arguments":"{}"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
          'data: [DONE]\n\n',
        ]),
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: { chat: { primary: 'ep/tool-only' } },
      },
    });
    cleanups.push(() => ctx2.root.fiber.dispose());

    const toolRes = await ctx2.llm.chat({
      task: 'chat',
      sessionId: 's-tool-only-stream',
      messages: [{ role: 'user', content: 'hi' }],
      onDelta: () => {},
    });
    expect(toolRes.text).toBe('');
    expect(toolRes.toolCalls).toEqual([{ id: 'call_1', name: 'ping', args: {} }]);
  });

  it('P1-10: sanitize.ts downgrades dangling OpenAI tool_calls to text markers', async () => {
    const messages = [
      { role: 'user' as const, content: 'start' },
      {
        role: 'assistant' as const,
        content: 'dangling',
        toolCalls: [{ id: 'tc_orphan', name: 'calc', args: { x: 1 } }],
      },
      { role: 'user' as const, content: 'next turn without tool result' },
      {
        role: 'assistant' as const,
        content: 'partial',
        toolCalls: [
          { id: 'tc_ok', name: 'calc', args: { x: 2 } },
          { id: 'tc_missing', name: 'calc', args: { x: 3 } },
        ],
      },
      { role: 'tool' as const, toolCallId: 'tc_ok', name: 'calc', content: '4' },
    ];

    const wire = await buildSanitizedOpenAiMessages({
      capabilities: { vision: false, tools: true, jsonMode: true, reasoning: false, embedding: false },
      protocol: 'openai',
      maxImageEdge: 1280,
      messages,
    });

    // 完全悬空的 assistant：不保留 tool_calls，降级为文本标记
    expect(wire[1].tool_calls).toBeUndefined();
    expect(wire[1].content).toBe('dangling\n[调用工具 calc({"x":1})]');
    // 部分匹配：只保留有 tool 结果的 tc_ok，tc_missing 降级
    expect(wire[3].tool_calls).toEqual([
      { id: 'tc_ok', type: 'function', function: { name: 'calc', arguments: '{"x":2}' } },
    ]);
    expect(wire[3].content).toBe('partial\n[调用工具 calc({"x":3})]');
    expect(wire[4]).toEqual({ role: 'tool', tool_call_id: 'tc_ok', name: 'calc', content: '4' });

    // Anthropic/Gemini 由各自驱动降级，sanitize 层保持原样透传（不重复降级）
    const anthropicWire = await buildSanitizedOpenAiMessages({
      capabilities: { vision: false, tools: true, jsonMode: true, reasoning: false, embedding: false },
      protocol: 'anthropic',
      maxImageEdge: 1280,
      messages,
    });
    expect(anthropicWire[1].tool_calls).toEqual([
      { id: 'tc_orphan', type: 'function', function: { name: 'calc', arguments: '{"x":1}' } },
    ]);
  });

  it('P1-10: enforces per-attempt embedTimeoutMs so callers without signal cannot hang', async () => {
    // (a) hanging upstream is aborted by the router-injected timeout even without req.signal
    let calls = 0;
    let aborted = false;
    const hangingFetch: typeof fetch = async (_url, init) => {
      calls++;
      const signal = init?.signal;
      if (!signal) {
        // 旧实现没有组合 signal：永挂，直到 vitest 超时失败。
        return new Promise<Response>(() => {});
      }
      return new Promise<Response>((_resolve, reject) => {
        const onAbort = () => {
          aborted = true;
          reject(signal.reason ?? new Error('aborted'));
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
    };
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      retryCount: 0,
      retryBaseDelayMs: 0,
      embedTimeoutMs: 20,
      fetchImpl: hangingFetch,
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: { embed_text: { primary: 'ep/embed-model' } },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    const startedAt = Date.now();
    const err = await ctx.llm.embed({ texts: ['hello'], kind: 'document' }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/timed out/i);
    expect(aborted).toBe(true);
    expect(calls).toBe(1);
    expect(Date.now() - startedAt).toBeLessThan(2000);

    // (b) embedTimeoutMs: 0 = 不限：不注入超时 signal，成功路径不受影响
    const seenSignals: Array<AbortSignal | null | undefined> = [];
    const ctx2 = new Context();
    await ctx2.plugin(llmRouterPlugin, {
      retryCount: 0,
      embedTimeoutMs: 0,
      fetchImpl: async (_url, init) => {
        seenSignals.push(init?.signal);
        return jsonResponse({ data: [{ index: 0, embedding: [3, 4] }] });
      },
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: { embed_text: { primary: 'ep/embed-model' } },
        embedProfiles: {
          text: {
            id: 'embed-model-2',
            modality: 'text',
            modelUid: 'ep/embed-model',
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
    cleanups.push(() => ctx2.root.fiber.dispose());

    const okRes = await ctx2.llm.embed({ texts: ['hello'], kind: 'document' });
    expect(okRes.vectors).toHaveLength(1);
    expect(okRes.vectors[0][0]).toBeCloseTo(0.6, 5);
    expect(seenSignals[0]).toBeUndefined();

    // schema 暴露给控制台的可调项
    expect(llmRouterPlugin.schema.fields.embedTimeoutMs).toMatchObject({
      type: 'number',
      default: 30_000,
    });
  });

  it('P1-10: borrows chat primary+fallback+params when vision/distill/coding role has no primary', async () => {
    const calledModels: string[] = [];
    const sentBodies: Array<Record<string, unknown>> = [];
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      retryCount: 0,
      retryBaseDelayMs: 0,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sentBodies.push(body);
        calledModels.push(String(body.model));
        if (body.model === 'chat-primary') {
          return jsonResponse({ error: { message: 'primary down' } }, 503);
        }
        return jsonResponse({
          choices: [{ message: { role: 'assistant', content: 'fallback-vision-ok' } }],
        });
      },
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: {
          chat: {
            primary: 'ep/chat-primary',
            fallback: 'ep/chat-fallback',
            params: { temperature: 0.25, maxTokens: 321 },
          },
        },
      },
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    const res = await ctx.llm.chat({
      task: 'vision',
      sessionId: 's-vision-borrow',
      messages: [{ role: 'user', content: 'describe this' }],
    });

    expect(res.text).toBe('fallback-vision-ok');
    expect(calledModels).toEqual(['chat-primary', 'chat-fallback']);
    // 借来的 chat params 同样生效（旧实现只借 primary，且丢失 fallback/params）
    expect(sentBodies[0].temperature).toBe(0.25);
    expect(sentBodies[0].max_tokens).toBe(321);
    expect(sentBodies[1].temperature).toBe(0.25);
  });
});

/**
 * Anthropic 驱动的 reasoningEffort → thinking 预算归一化。
 *
 * 背景（审计 P2）：`reasoningEffort` 是 provider-specific 自由文本，UI 允许填 none/minimal
 * 等自定义档位；旧实现把「非 high/medium」一律当 low 开启 thinking，导致用户填 none 反而
 * 开启思考。这里锁住：明确关闭档 → 不发 thinking 且保留采样参数；low/medium/high → 预算；
 * 未知自定义档 → 明确按最低档归一。
 */
describe('llm-router (anthropic driver reasoningEffort → thinking)', () => {
  const reasoningCapabilities = {
    vision: false,
    tools: false,
    jsonMode: false,
    reasoning: true,
    embedding: false,
  };

  async function captureAnthropicPayload(
    params: ModelCallParams,
    overrides: Partial<OpenAiChatCallOptions> = {},
  ): Promise<Record<string, unknown>> {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return jsonResponse({
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    };
    const options: OpenAiChatCallOptions = {
      endpoint: { id: 'anth', protocol: 'anthropic', baseUrl: 'https://mock.local' },
      modelId: 'claude-sonnet-4',
      modelUid: 'anth/claude-sonnet-4',
      task: 'chat',
      sessionId: 's-anth',
      messages: [{ role: 'user', content: 'hello' }],
      params,
      quirks: {},
      capabilities: reasoningCapabilities,
      fetchImpl,
      ...overrides,
    };
    await callAnthropicChat(options);
    expect(bodies, '应当恰好向上游发一次请求').toHaveLength(1);
    return bodies[0]!;
  }

  it('treats explicit off tiers (none/minimal/off, case & whitespace insensitive) as thinking disabled', async () => {
    for (const effort of ['none', 'minimal', 'off', 'NONE', ' Off ', 'disabled', 'no']) {
      const body = await captureAnthropicPayload({ reasoningEffort: effort, temperature: 0.3, topP: 0.8 });
      expect(body, effort).not.toHaveProperty('thinking');
      // 关闭思考必须回到普通采样参数：不能按 low=1024 预算开启 thinking，也不能丢温度/topP。
      expect(body.temperature, effort).toBe(0.3);
      expect(body.top_p, effort).toBe(0.8);
      expect(body.max_tokens, effort).toBe(2048);
    }
  });

  it('maps low/medium/high onto 1024/2048/4096 budgets and bumps max_tokens above the budget', async () => {
    const expected = [
      { effort: 'low', budget: 1024, maxTokens: 2048 },
      { effort: 'medium', budget: 2048, maxTokens: 3072 },
      { effort: 'high', budget: 4096, maxTokens: 5120 },
    ] as const;
    for (const { effort, budget, maxTokens } of expected) {
      const body = await captureAnthropicPayload({ reasoningEffort: effort, temperature: 0.3 });
      expect(body, effort).toEqual(
        expect.objectContaining({ thinking: { type: 'enabled', budget_tokens: budget }, max_tokens: maxTokens }),
      );
      // thinking 开启时不得同时发送 temperature（Anthropic 会拒绝）。
      expect(body, effort).not.toHaveProperty('temperature');
    }
  });

  it('normalizes unknown provider-specific tiers to the documented lowest budget', async () => {
    const body = await captureAnthropicPayload({ reasoningEffort: 'qwen3-thinking', temperature: 0.2 });
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 1024 });
    expect(body.max_tokens).toBe(2048);
  });

  it('ignores reasoningEffort when the model has no reasoning capability or the endpoint drops it', async () => {
    const noCapability = await captureAnthropicPayload(
      { reasoningEffort: 'high', temperature: 0.5 },
      { capabilities: { ...reasoningCapabilities, reasoning: false } },
    );
    expect(noCapability).not.toHaveProperty('thinking');
    expect(noCapability.temperature).toBe(0.5);

    const dropped = await captureAnthropicPayload(
      { reasoningEffort: 'high', temperature: 0.5 },
      { quirks: { dropReasoningEffort: true } },
    );
    expect(dropped).not.toHaveProperty('thinking');
    expect(dropped.temperature).toBe(0.5);
  });

  it('treats empty / whitespace-only effort as unset (no thinking, sampling params kept)', async () => {
    for (const effort of ['', '   ']) {
      const body = await captureAnthropicPayload({ reasoningEffort: effort, temperature: 0.1 });
      expect(body, JSON.stringify(effort)).not.toHaveProperty('thinking');
      expect(body.temperature, JSON.stringify(effort)).toBe(0.1);
    }
  });
});

describe('P2.4 LLM error classification, retry policy and append-only reasoning history', () => {
  const caps = { vision: false, tools: true, jsonMode: true, reasoning: false, embedding: false };

  function chatConfig(primary: string, fallback?: string): EndpointsFileConfig {
    return {
      endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
      roles: { chat: { primary, ...(fallback ? { fallback } : {}) } },
    };
  }

  it('classifies timeout/abort/custom cancellation and Retry-After values', () => {
    expect(new HttpStatusError(429, 'rate limit').code).toBe(LLM_ERROR_CODES.RATE_LIMIT);
    expect(new HttpStatusError(429, 'insufficient_quota').code).toBe(LLM_ERROR_CODES.QUOTA);
    expect(new HttpStatusError(529, 'overloaded').code).toBe(LLM_ERROR_CODES.SERVER);
    expect(new HttpStatusError(408, 'timeout').code).toBe(LLM_ERROR_CODES.TIMEOUT);
    expect(new HttpStatusError(401, 'bad key').code).toBe(LLM_ERROR_CODES.AUTH);
    expect(
      new HttpStatusError(400, 'maximum context length exceeded').code,
    ).toBe(LLM_ERROR_CODES.CONTEXT_OVERFLOW);
    expect(new HttpStatusError(400, 'unsupported parameter').code).toBe(
      LLM_ERROR_CODES.INVALID_REQUEST,
    );

    const timeout = new TimeoutReason('LLM_STREAM_IDLE', 60_000);
    expect(isAbortError(timeout)).toBe(true);
    expect(classifyLlmError(timeout).code).toBe(LLM_ERROR_CODES.TIMEOUT);
    expect(
      classifyLlmError(Object.assign(new Error('aborted'), { name: 'AbortError' })).code,
    ).toBe(LLM_ERROR_CODES.ABORTED);
    expect(
      classifyLlmError(Object.assign(new Error('cancelled'), { code: 'ABORTED' })).code,
    ).toBe(LLM_ERROR_CODES.ABORTED);

    const now = Date.parse('2026-12-02T00:00:00Z');
    expect(parseRetryAfterMs('2', now)).toBe(2000);
    expect(parseRetryAfterMs('Wed, 02 Dec 2026 00:00:03 GMT', now)).toBe(3000);
    expect(parseRetryAfterMs('not-a-date', now)).toBeUndefined();
  });

  it('retries RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT/EMPTY_RESPONSE once and recovers', async () => {
    const cases: Array<{ name: string; fail: () => Response }> = [
      {
        name: 'RATE_LIMIT',
        fail: () => jsonResponse({ error: { message: 'rate limit' } }, 429),
      },
      {
        name: 'SERVER',
        fail: () => jsonResponse({ error: { message: 'overloaded' } }, 529),
      },
      {
        name: 'TIMEOUT',
        fail: () => jsonResponse({ error: { message: 'request timeout' } }, 408),
      },
      {
        name: 'TRANSPORT',
        fail: () => {
          throw new TypeError('fetch failed');
        },
      },
      {
        name: 'EMPTY_RESPONSE',
        fail: () => jsonResponse({ choices: [] }),
      },
    ];

    for (const item of cases) {
      let calls = 0;
      const ctx = new Context();
      await ctx.plugin(llmRouterPlugin, {
        retryCount: 1,
        retryBaseDelayMs: 0,
        fetchImpl: async () => {
          calls += 1;
          if (calls === 1) return item.fail();
          return jsonResponse({ choices: [{ message: { content: 'recovered' } }] });
        },
        endpointsConfig: chatConfig('ep/primary'),
        catalog: {
          'ep/primary': {
            uid: 'ep/primary',
            endpointId: 'ep',
            modelId: 'primary',
            capabilities: caps,
            quirks: {},
          },
        },
      });
      try {
        const res = await ctx.llm.chat({
          task: 'chat',
          sessionId: `retry-${item.name}`,
          messages: [{ role: 'user', content: 'hi' }],
        });
        expect(res.text, item.name).toBe('recovered');
        expect(calls, item.name).toBe(2);
      } finally {
        await ctx.root.fiber.dispose();
      }
    }
  });

  it('stops CONTENT_FILTER but falls back for QUOTA/AUTH/CONTEXT_OVERFLOW and Retry-After over cap', async () => {
    const cases: Array<{ name: string; fail: () => Response }> = [
      {
        name: 'QUOTA',
        fail: () => jsonResponse({ error: { message: 'insufficient_quota' } }, 429),
      },
      {
        name: 'CONTENT_FILTER',
        fail: () =>
          jsonResponse({
            choices: [{ message: { content: '' }, finish_reason: 'content_filter' }],
          }),
      },
      {
        name: 'AUTH',
        fail: () => jsonResponse({ error: { message: 'bad key' } }, 401),
      },
      {
        name: 'CONTEXT_OVERFLOW',
        fail: () =>
          jsonResponse({ error: { message: 'maximum context length exceeded' } }, 400),
      },
      {
        name: 'Retry-After>cap',
        fail: () =>
          new Response(JSON.stringify({ error: { message: 'rate limit' } }), {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '20' },
          }),
      },
    ];

    for (const item of cases) {
      const calledModels: string[] = [];
      const ctx = new Context();
      await ctx.plugin(llmRouterPlugin, {
        retryCount: 3,
        retryBaseDelayMs: 0,
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
          calledModels.push(body.model);
          if (body.model === 'primary') return item.fail();
          return jsonResponse({ choices: [{ message: { content: 'fallback-ok' } }] });
        },
        endpointsConfig: chatConfig('ep/primary', 'ep/backup'),
        catalog: {
          'ep/primary': {
            uid: 'ep/primary',
            endpointId: 'ep',
            modelId: 'primary',
            capabilities: caps,
            quirks: {},
          },
          'ep/backup': {
            uid: 'ep/backup',
            endpointId: 'ep',
            modelId: 'backup',
            capabilities: caps,
            quirks: {},
          },
        },
      });
      try {
        const pending = ctx.llm.chat({
          task: 'chat',
          sessionId: `fallback-${item.name}`,
          messages: [{ role: 'user', content: 'hi' }],
        });
        if (item.name === 'CONTENT_FILTER') {
          await expect(pending).rejects.toMatchObject({ code: item.name, filterStage: 'output', retryable: false });
          expect(calledModels).toEqual(['primary']);
          continue;
        }
        expect((await pending).text, item.name).toBe('fallback-ok');
        expect(calledModels, item.name).toEqual(['primary', 'backup']);
      } finally {
        await ctx.root.fiber.dispose();
      }
    }
  });

  it('flattens tool history when the fallback target has no tools, without retrying the primary', async () => {
    const calledModels: string[] = [];
    let fallbackBody: Record<string, unknown> | undefined;
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      retryCount: 3,
      retryBaseDelayMs: 0,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> & {
          model: string;
        };
        calledModels.push(body.model);
        if (body.model === 'primary') {
          return jsonResponse({ error: { message: 'insufficient_quota' } }, 429);
        }
        fallbackBody = body;
        return jsonResponse({ choices: [{ message: { content: 'flat-ok' } }] });
      },
      endpointsConfig: chatConfig('ep/primary', 'ep/no-tools'),
      catalog: {
        'ep/primary': {
          uid: 'ep/primary',
          endpointId: 'ep',
          modelId: 'primary',
          capabilities: caps,
          quirks: {},
        },
        'ep/no-tools': {
          uid: 'ep/no-tools',
          endpointId: 'ep',
          modelId: 'no-tools',
          capabilities: { ...caps, tools: false },
          quirks: {},
        },
      },
    });
    try {
      const res = await ctx.llm.chat({
        task: 'chat',
        sessionId: 's-no-tools-fallback',
        tools: [{ name: 'calc', description: 'calc', parameters: { type: 'object' } }],
        messages: [
          { role: 'user', content: 'start' },
          {
            role: 'assistant',
            content: '',
            reasoning: 'need calc',
            toolCalls: [{ id: 'tc1', name: 'calc', args: { x: 1 } }],
          },
          { role: 'tool', toolCallId: 'tc1', name: 'calc', content: '1' },
        ],
      });
      expect(res.text).toBe('flat-ok');
      expect(calledModels).toEqual(['primary', 'no-tools']);
      expect(fallbackBody?.tools).toBeUndefined();
      const wire = fallbackBody?.messages as Array<{ role: string; tool_calls?: unknown }>;
      expect(wire[1]?.tool_calls).toBeUndefined();
      expect(wire[2]?.role).toBe('user');
      expect(JSON.stringify(fallbackBody)).not.toContain('"role":"tool"');
    } finally {
      await ctx.root.fiber.dispose();
    }
  });

  it('does not retry or switch fallback for ABORTED / UNKNOWN', async () => {
    const abortedModels: string[] = [];
    const controller = new AbortController();
    controller.abort(new Error('caller cancelled'));
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      retryCount: 2,
      retryBaseDelayMs: 0,
      fetchImpl: async (_url, init) => {
        abortedModels.push('primary');
        throw init?.signal?.reason ?? new Error('aborted');
      },
      endpointsConfig: chatConfig('ep/primary', 'ep/backup'),
      catalog: {
        'ep/primary': {
          uid: 'ep/primary',
          endpointId: 'ep',
          modelId: 'primary',
          capabilities: caps,
          quirks: {},
        },
        'ep/backup': {
          uid: 'ep/backup',
          endpointId: 'ep',
          modelId: 'backup',
          capabilities: caps,
          quirks: {},
        },
      },
    });
    try {
      await expect(
        ctx.llm.chat({
          task: 'chat',
          sessionId: 's-aborted',
          signal: controller.signal,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ).rejects.toThrow(/caller cancelled/i);
      expect(abortedModels).toEqual([]);
    } finally {
      await ctx.root.fiber.dispose();
    }

    const unknownModels: string[] = [];
    const ctx2 = new Context();
    await ctx2.plugin(llmRouterPlugin, {
      retryCount: 2,
      retryBaseDelayMs: 0,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
        unknownModels.push(body.model);
        return new Response('not-json', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      endpointsConfig: chatConfig('ep/primary', 'ep/backup'),
      catalog: {
        'ep/primary': {
          uid: 'ep/primary',
          endpointId: 'ep',
          modelId: 'primary',
          capabilities: caps,
          quirks: {},
        },
        'ep/backup': {
          uid: 'ep/backup',
          endpointId: 'ep',
          modelId: 'backup',
          capabilities: caps,
          quirks: {},
        },
      },
    });
    try {
      await expect(
        ctx2.llm.chat({
          task: 'chat',
          sessionId: 's-unknown',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ).rejects.toThrow();
      expect(unknownModels).toEqual(['primary']);
    } finally {
      await ctx2.root.fiber.dispose();
    }
  });

  it('stops fallback when an INVALID_REQUEST survives self-healing', async () => {
    const calledModels: string[] = [];
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      retryCount: 2,
      retryBaseDelayMs: 0,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
        calledModels.push(body.model);
        return jsonResponse(
          { error: { message: 'Unsupported parameter: temperature is not supported for this model' } },
          400,
        );
      },
      endpointsConfig: chatConfig('ep/primary', 'ep/backup'),
      catalog: {
        'ep/primary': {
          uid: 'ep/primary',
          endpointId: 'ep',
          modelId: 'primary',
          capabilities: caps,
          quirks: {},
        },
        'ep/backup': {
          uid: 'ep/backup',
          endpointId: 'ep',
          modelId: 'backup',
          capabilities: caps,
          quirks: {},
        },
      },
    });
    try {
      await expect(
        ctx.llm.chat({
          task: 'chat',
          sessionId: 's-invalid-request',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ).rejects.toThrow(/Unsupported parameter/);
      // 第一次 400 触发 L3 自愈；同一条目再次 400 时不再重试，也不切 fallback。
      expect(calledModels).toEqual(['primary', 'primary']);
    } finally {
      await ctx.root.fiber.dispose();
    }
  });

  it('caps exponential backoff at 10s, adds ±10% jitter, and wakes sleep on abort', async () => {
    expect(computeRetryDelayMs(0, 1000, undefined, () => 0)).toBe(900);
    expect(computeRetryDelayMs(0, 1000, undefined, () => 1)).toBe(1100);
    expect(computeRetryDelayMs(0, 1000, 5000, () => 0.5)).toBe(5000);
    expect(computeRetryDelayMs(10, 100_000, undefined, () => 1)).toBe(10_000);

    const controller = new AbortController();
    const startedAt = Date.now();
    const sleeping = sleepWithSignal(60_000, controller.signal);
    setTimeout(() => controller.abort(new Error('wake now')), 10);
    await expect(sleeping).rejects.toThrow(/wake now/);
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  it('passes req.signal into the Decisions API and stops on caller cancellation', async () => {
    let seenSignal: AbortSignal | undefined;
    let calls = 0;
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      fetchImpl: async (_url, init) => {
        calls += 1;
        seenSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error('missing signal'));
            return;
          }
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
      endpointsConfig: {
        endpoints: [
          { id: 'gem', protocol: 'gemini', baseUrl: 'https://gem.local', apiKey: 'k' },
        ],
        roles: { judge: { primary: 'gem/gemini-decision-1' } },
      },
    });
    try {
      const controller = new AbortController();
      const pending = ctx.llm.judge({
        state: 'x',
        signal: controller.signal,
        questions: { ok: { kind: 'boolean', instruction: 'ok?' } },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      controller.abort(new Error('caller cancelled'));
      await expect(pending).rejects.toThrow(/caller cancelled/i);
      expect(calls).toBe(1);
      expect(seenSignal?.aborted).toBe(true);
    } finally {
      await ctx.root.fiber.dispose();
    }
  });

  it('keeps assistant reasoning when flattening tool history for no-tools targets', async () => {
    const wire = await buildSanitizedOpenAiMessages({
      capabilities: { ...caps, tools: false },
      maxImageEdge: 1280,
      messages: [
        { role: 'user', content: 'start' },
        {
          role: 'assistant',
          content: 'checking',
          reasoning: 'hidden chain',
          toolCalls: [{ id: 'tc1', name: 'calc', args: { x: 1 } }],
        },
        { role: 'tool', toolCallId: 'tc1', name: 'calc', content: '1' },
      ],
    });
    expect(wire[1]).toMatchObject({ role: 'assistant', reasoning: 'hidden chain' });
    expect(wire[1]?.tool_calls).toBeUndefined();
    expect(wire[1]?.content).toBe('checking\n[调用工具 calc({"x":1})]');
    expect(wire[2]).toMatchObject({ role: 'user' });
    expect(JSON.stringify(wire)).not.toContain('"role":"tool"');
  });
});
