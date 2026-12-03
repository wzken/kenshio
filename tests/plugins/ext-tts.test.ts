import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  Context,
  type PipelineRequest,
  type PluginLogger,
  type ReplyContent,
  type ToolSpec,
  type UnifiedMessageEvent,
} from '../../src/contracts.ts';
import { buildOneBotSendRequest } from '../../src/plugins/adapter-onebot/send.ts';
import { fillSchemaDefaults } from '../../src/plugins/webui/plugin-utils.ts';
import { createFakeLlm, createLiveHarness, privateEvent } from '../engine/live-harness.ts';
import * as webchat from '../../plugins/ext-webchat/index.ts';
import * as extTts from '../../plugins/ext-tts.ts';

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-tts-'));
  tempDirs.push(dir);
  return dir;
}

function mockWebui(ctx: Context): void {
  ctx.provide('webui', {
    registerPage() { return () => {}; },
    registerRoute() { return () => {}; },
  } as never);
}

function makeEvent(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
  return {
    platform: 'onebot',
    chatType: 'private',
    sessionId: 'onebot:private:u-1',
    senderId: 'u-1',
    senderName: 'User',
    isAtBot: true,
    isReplyToBot: false,
    text: 'hello',
    reply: async () => {},
    ...overrides,
  };
}

function makePipelineRequest(event = makeEvent()): PipelineRequest {
  return {
    event,
    decision: { decidedBy: {} },
    contextSlots: {},
    tools: [],
    history: [],
  } as PipelineRequest;
}

async function createTtsEnv(config: Record<string, unknown> = {}) {
  const dataDir = makeDataDir();
  const ctx = new Context();
  const routes = new Map<string, (req: {
    body?: Record<string, unknown>;
    query?: Record<string, string>;
    params?: Record<string, string>;
  }, res?: {
    status?: number;
    headers?: Record<string, unknown>;
    payload?: unknown;
  }) => unknown>();
  const warnings: string[] = [];
  const tools = new Map<string, ToolSpec>();
  ctx.provide('pipeline', {
    registerTool(tool: ToolSpec) {
      tools.set(tool.name, tool);
      return () => { tools.delete(tool.name); };
    },
  } as never);
  const logger: PluginLogger = {
    level: 'debug',
    debug() {},
    info() {},
    warn(message) { warnings.push(String(message)); },
    error() {},
  };
  ctx.provide('logs', {
    forPlugin() { return logger; },
    setLevel() {},
    listLevels() { return {}; },
    defaultLevel: 'debug',
  } as never);
  ctx.provide('webui', {
    registerPage() { return () => {}; },
    registerRoute(
      _plugin: string,
      method: string,
      route: string,
      handler: (typeof routes extends Map<string, infer H> ? H : never),
    ) {
      routes.set(`${method} ${route}`, handler);
      return () => {};
    },
    registerAction() { return () => {}; },
    registerAuthHook() { return () => {}; },
  } as never);
  const pluginScope = await ctx.plugin(
    { name: extTts.name, inject: extTts.inject, apply: extTts.apply },
    fillSchemaDefaults(extTts.schema, {
      enabled: true,
      baseUrl: 'https://8.8.8.8',
      apiKey: 'sk-test-secret-12345',
      ...config,
      __dataDir: dataDir,
    }),
  );
  return { ctx, dataDir, routes, tools, warnings, pluginScope };
}

async function runAfterLlm(
  ctx: Context,
  reply: ReplyContent,
  event = makeEvent(),
): Promise<ReplyContent | null | void> {
  const req = makePipelineRequest(event);
  const callbacks = ctx.events.dispatch('serial', ['bot/after-llm', req, reply, undefined]);
  let current: ReplyContent | null | void = reply;
  for (const callback of callbacks) {
    const next = await callback?.(req, current as ReplyContent, undefined);
    if (next !== undefined) current = next;
  }
  return current;
}

function fakeAudioResponse(bytes: Uint8Array, status = 200): Response {
  return new Response(new Uint8Array(bytes).buffer, {
    status,
    headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': String(bytes.byteLength) },
  });
}

describe('ext-tts outbound speech', () => {
  it('sets on-demand mode for a fresh install and preserves the automatic mode for existing configs', () => {
    expect(fillSchemaDefaults(extTts.schema, undefined).mode).toBe('tool');
    expect(fillSchemaDefaults(extTts.schema, { enabled: true }).mode).toBe('auto');
    expect(fillSchemaDefaults(extTts.schema, { enabled: true, mode: 'tool' }).mode).toBe('tool');
    expect(fillSchemaDefaults(extTts.schema, { enabled: true, mode: 'auto' }).mode).toBe('auto');
  });

  it('registers a non-resident speech tool, uses default and override voices, and never auto-synthesizes in tool mode', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => fakeAudioResponse(Uint8Array.from([1, 2])));
    vi.stubGlobal('fetch', fetchMock);
    const env = await createTtsEnv({ mode: 'tool', voice: 'nova', triggerProbability: 0, maxChars: 20 });
    try {
      const tool = env.tools.get('tts_speak')!;
      expect(tool).toMatchObject({ resident: false, triggers: expect.arrayContaining(['发语音', '读给我听', '用语音回复']) });
      expect(await runAfterLlm(env.ctx, 'plain reply')).toBe('plain reply');
      const call = { signal: new AbortController().signal };
      await expect(tool.execute({ text: '```text\nsymbols\n```' }, call)).rejects.toThrow('不能为空');
      await expect(tool.execute({ text: 'x'.repeat(21) }, call)).rejects.toThrow('maxChars');
      expect(fetchMock).not.toHaveBeenCalled();

      const result = await tool.execute({ text: 'Hello **world**' }, call);
      expect(result).toMatchObject({ text: 'Hello world', records: [expect.any(String)] });
      expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1].body))).toMatchObject({ input: 'Hello world', voice: 'nova' });
      await tool.execute({ text: 'Hi', voice: ' speech:clone ' }, call);
      expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1].body))).toMatchObject({ voice: 'speech:clone' });
      expect(env.routes.get('GET /status')!({})).toMatchObject({ mode: 'tool' });
    } finally {
      await env.pluginScope.dispose();
    }
    expect(env.tools.size).toBe(0);
  });

  it('cancels an in-flight tool synthesis without caching a partial result', async () => {
    const controller = new AbortController();
    const env = await createTtsEnv({ mode: 'tool' });
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      controller.abort(new Error('已取消'));
      expect(init.signal?.aborted).toBe(true);
      return fakeAudioResponse(Uint8Array.from([1, 2]));
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      await expect(env.tools.get('tts_speak')!.execute({ text: '你好' }, { signal: controller.signal })).rejects.toThrow('已取消');
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fs.readdirSync(path.join(env.dataDir, 'cache', 'ext-tts'))).toEqual([]);
    } finally {
      await env.pluginScope.dispose();
    }
  });

  it.each([true, false])('delivers one OneBot record through the live pipeline with dualOutput=%s', async (dualOutput) => {
    const bytes = Uint8Array.from([0x49, 0x44, 0x33, 1, 2, 3]);
    const fetchMock = vi.fn(async () => fakeAudioResponse(bytes));
    vi.stubGlobal('fetch', fetchMock);
    const llm = createFakeLlm({ reply: '你好' });
    const h = await createLiveHarness({ llm });
    mockWebui(h.ctx);
    try {
      await h.ctx.plugin(extTts, { enabled: true, baseUrl: 'https://8.8.8.8', mode: 'tool', dualOutput });
      await h.send(privateEvent());
      expect(llm.calls[0]?.tools?.some((tool) => tool.name === 'tts_speak')).toBeFalsy();
      expect(fetchMock).not.toHaveBeenCalled();
      const dataDir = path.join(h.root, 'data');
      llm.controller.reply = '已经给你发了语音。';
      llm.controller.toolCallsQueue.push([{ id: 'tts-1', name: 'tts_speak', args: { text: '你好，我来读给你听。' } }]);
      await h.send(privateEvent({ text: '用语音回复' }));
      expect(h.delivered).toHaveLength(2);
      const delivered = h.delivered[1]!;
      expect(delivered.adapterId).toBe('onebot');
      expect(delivered.content).toMatchObject({ text: dualOutput ? '你好，我来读给你听。' : '', records: [expect.any(String)] });
      expect(JSON.stringify(llm.calls)).not.toContain('ext-tts');
      const request = buildOneBotSendRequest({
        sessionId: 'private:u1',
        content: delivered.content as ReplyContent,
        mediaRoots: [path.join(dataDir, 'cache')],
      });
      const record = { type: 'record', data: { file: `base64://${Buffer.from(bytes).toString('base64')}` } };
      expect(request).toEqual({ action: 'send_private_msg', params: {
        user_id: 'u1',
        message: dualOutput ? [{ type: 'text', data: { text: '你好，我来读给你听。' } }, record] : [record],
      } });
    } finally {
      await h.close();
    }
  });

  it('calls the OpenAI-compatible endpoint, filters Markdown, caches a controlled audio file and reports status without secrets', async () => {
    const fetchMock = vi.fn(async () => fakeAudioResponse(Uint8Array.from([0x49, 0x44, 0x33, 1, 2, 3])));
    vi.stubGlobal('fetch', fetchMock);
    const env = await createTtsEnv({ voice: 'nova', maxChars: 100 });

    const output = await runAfterLlm(
      env.ctx,
      'Hello **world** https://secret.example/path?token=abc',
    ) as Exclude<ReplyContent, string>;
    expect(output.text).toBe('Hello **world** https://secret.example/path?token=abc');
    expect(output.records).toHaveLength(1);
    const audioPath = output.records![0]!;
    expect(audioPath.startsWith(path.join(env.dataDir, 'cache', 'ext-tts'))).toBe(true);
    expect(fs.readFileSync(audioPath)).toEqual(Buffer.from([0x49, 0x44, 0x33, 1, 2, 3]));

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://8.8.8.8/audio/speech');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test-secret-12345');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ model: 'tts-1', voice: 'nova', response_format: 'mp3' });
    expect(body.input).toBe('Hello world');
    expect(String(body.input)).not.toContain('https://');

    const status = env.routes.get('GET /status')!({}) as Record<string, unknown>;
    expect(status).toMatchObject({
      enabled: true,
      mode: 'auto',
      provider: 'openai_compatible',
      model: 'tts-1',
      voice: 'nova',
      format: 'mp3',
      dualOutput: true,
      triggerProbability: 1,
      maxChars: 100,
      configured: true,
    });
    expect(JSON.stringify(status)).not.toContain('sk-test-secret-12345');
    expect(JSON.stringify(status)).not.toContain('8.8.8.8');
    expect(env.tools.size).toBe(0);
    await env.pluginScope.dispose();
  });

  it('supports edge_http protocol and dualOutput=false returns audio-only content', async () => {
    const fetchMock = vi.fn(async () => fakeAudioResponse(Uint8Array.from([1, 2])));
    vi.stubGlobal('fetch', fetchMock);
    const env = await createTtsEnv({ provider: 'edge_http', dualOutput: false, format: 'wav', voice: 'zh-CN-XiaoxiaoNeural' });
    const output = await runAfterLlm(env.ctx, '语音内容') as Exclude<ReplyContent, string>;
    expect(output.text).toBe('');
    expect(output.records).toHaveLength(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://8.8.8.8/tts');
    expect(JSON.parse(String(init.body))).toEqual({
      text: '语音内容',
      voice: 'zh-CN-XiaoxiaoNeural',
      format: 'wav',
    });
    await env.pluginScope.dispose();
  });

  it('skips synthetic, rich replies, code-only, over-limit and probability-zero messages', async () => {
    const fetchMock = vi.fn(async () => fakeAudioResponse(Uint8Array.from([1])));
    vi.stubGlobal('fetch', fetchMock);
    const env = await createTtsEnv({ maxChars: 20 });

    expect(await runAfterLlm(env.ctx, 'hello', makeEvent({ synthetic: true }))).toBe('hello');
    expect(await runAfterLlm(env.ctx, { text: 'hello', records: ['/tmp/a.mp3'] })).toMatchObject({ text: 'hello' });
    expect(await runAfterLlm(env.ctx, { text: 'hello', forwardNodes: [{ text: 'forward' }] })).toMatchObject({ text: 'hello' });
    expect(await runAfterLlm(env.ctx, '```python\nprint(1)\n```')).toBe('```python\nprint(1)\n```');
    expect(await runAfterLlm(env.ctx, 'x'.repeat(21))).toBe('x'.repeat(21));
    expect(fetchMock).not.toHaveBeenCalled();

    await env.pluginScope.dispose();
    const zero = await createTtsEnv({ triggerProbability: 0 });
    expect(await runAfterLlm(zero.ctx, 'hello')).toBe('hello');
    expect(fetchMock).not.toHaveBeenCalled();
    await zero.pluginScope.dispose();
  });

  it('uses the configured probability in automatic mode', async () => {
    const fetchMock = vi.fn(async () => fakeAudioResponse(Uint8Array.from([1])));
    vi.stubGlobal('fetch', fetchMock);
    const env = await createTtsEnv({ mode: 'auto', triggerProbability: 0.35 });
    vi.spyOn(Math, 'random').mockReturnValueOnce(0.35).mockReturnValueOnce(0.34);
    try {
      expect(await runAfterLlm(env.ctx, 'hello')).toBe('hello');
      expect(await runAfterLlm(env.ctx, 'hello')).toMatchObject({ records: [expect.any(String)] });
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      await env.pluginScope.dispose();
    }
  });

  it('rejects private endpoints by default and only allows configured private endpoints explicitly', async () => {
    const fetchMock = vi.fn(async () => fakeAudioResponse(Uint8Array.from([1, 2])));
    vi.stubGlobal('fetch', fetchMock);
    const blocked = await createTtsEnv({ baseUrl: 'http://127.0.0.1:9999' });
    expect(await runAfterLlm(blocked.ctx, 'hello')).toBe('hello');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(blocked.warnings.join(' ')).toContain('私网');
    await blocked.pluginScope.dispose();

    const allowed = await createTtsEnv({ baseUrl: 'http://127.0.0.1:9999', allowPrivateEndpoint: true });
    const output = await runAfterLlm(allowed.ctx, 'hello') as Exclude<ReplyContent, string>;
    expect(output.records).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await allowed.pluginScope.dispose();
  });

  it('redacts synthesis failures, preserves the original text and enforces the 5MB response cap', async () => {
    const secret = 'sk-test-secret-12345';
    const fetchMock = vi.fn(async () => {
      throw new Error(`provider failed apiKey=${secret} Bearer ${secret}?token=${secret}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const env = await createTtsEnv();
    expect(await runAfterLlm(env.ctx, 'fallback text')).toBe('fallback text');
    const warning = env.warnings.join(' ');
    expect(warning).toContain('[REDACTED]');
    expect(warning).not.toContain(secret);

    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(1), {
      status: 200,
      headers: { 'Content-Length': String(5 * 1024 * 1024 + 1) },
    })));
    expect(await runAfterLlm(env.ctx, 'too large')).toBe('too large');
    expect(env.warnings.join(' ')).toContain('超过');
    await env.pluginScope.dispose();
  });

  it('returns preview audioBase64 and validates maxChars, while status never exposes apiKey', async () => {
    const fetchMock = vi.fn(async () => fakeAudioResponse(Uint8Array.from([9, 8, 7])));
    vi.stubGlobal('fetch', fetchMock);
    const env = await createTtsEnv({ maxChars: 20 });
    const preview = await env.routes.get('POST /preview')!({ body: { text: '试听 **语音**' } }) as Record<string, unknown>;
    expect(preview).toMatchObject({ ok: true, mimeType: 'audio/mpeg' });
    expect(Buffer.from(String(preview.audioBase64), 'base64')).toEqual(Buffer.from([9, 8, 7]));

    const rejected = await env.routes.get('POST /preview')!({ body: { text: 'x'.repeat(21) } }) as Record<string, unknown>;
    expect(rejected).toMatchObject({ ok: false, status: 400 });
    const status = env.routes.get('GET /status')!({}) as Record<string, unknown>;
    expect(status.configured).toBe(true);
    expect(JSON.stringify(status)).not.toContain('sk-test-secret-12345');
    await env.pluginScope.dispose();
  });

  it('registers a standalone tts extension page and supports preview voice overrides', async () => {
    const fetchMock = vi.fn(async () => fakeAudioResponse(Uint8Array.from([4, 5, 6])));
    vi.stubGlobal('fetch', fetchMock);
    const pages: Array<Record<string, unknown>> = [];
    const routes = new Map<string, (req: { body?: Record<string, unknown> }) => unknown>();
    const ctx = new Context();
    ctx.provide('pipeline', {} as never);
    ctx.provide('webui', {
      registerPage(meta: Record<string, unknown>) { pages.push(meta); return () => {}; },
      registerRoute(_plugin: string, method: string, route: string, handler: (req: { body?: Record<string, unknown> }) => unknown) {
        routes.set(`${method} ${route}`, handler);
        return () => {};
      },
      registerAction() { return () => {}; },
      registerAuthHook() { return () => {}; },
    } as never);
    const scope = await ctx.plugin(
      { name: extTts.name, inject: extTts.inject, apply: extTts.apply },
      { enabled: true, mode: 'auto', baseUrl: 'https://8.8.8.8', triggerProbability: 0.35, __dataDir: makeDataDir() },
    );
    expect(pages).toContainEqual(expect.objectContaining({
      pluginName: 'ext-tts',
      title: '语音合成',
      view: 'tts',
    }));
    const status = routes.get('GET /status')!({}) as Record<string, unknown>;
    expect(status.triggerProbability).toBe(0.35);
    const preview = await routes.get('POST /preview')!({
      body: { text: '试听自定义克隆音色', voice: 'speech:custom-clone-voice:123', format: 'wav' },
    }) as Record<string, unknown>;
    expect(preview).toMatchObject({ ok: true, mimeType: 'audio/wav' });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({
      voice: 'speech:custom-clone-voice:123',
      response_format: 'wav',
    });
    await scope.dispose();
  });

  it('cleans audio cache files older than one hour on startup', async () => {
    const dataDir = makeDataDir();
    const cache = path.join(dataDir, 'cache', 'ext-tts');
    fs.mkdirSync(cache, { recursive: true });
    const stale = path.join(cache, '11111111-1111-4111-8111-111111111111.mp3');
    const fresh = path.join(cache, '22222222-2222-4222-8222-222222222222.mp3');
    fs.writeFileSync(stale, 'old');
    fs.writeFileSync(fresh, 'new');
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    fs.utimesSync(stale, old, old);

    const ctx = new Context();
    ctx.provide('pipeline', {} as never);
    ctx.provide('webui', {
      registerPage() { return () => {}; },
      registerRoute() { return () => {}; },
      registerAction() { return () => {}; },
      registerAuthHook() { return () => {}; },
    } as never);
    const scope = await ctx.plugin(
      { name: extTts.name, inject: extTts.inject, apply: extTts.apply },
      { __dataDir: dataDir },
    );
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    await scope.dispose();
  });
});

describe('ext-webchat ext-tts playback boundary', () => {
  it('maps records to an authenticated relative audio route without exposing host paths', async () => {
    const dataDir = makeDataDir();
    const cache = path.join(dataDir, 'cache', 'ext-tts');
    fs.mkdirSync(cache, { recursive: true });
    const audioName = '33333333-3333-4333-8333-333333333333.mp3';
    const audioPath = path.join(cache, audioName);
    fs.writeFileSync(audioPath, Buffer.from([0x49, 0x44, 0x33, 4, 5, 6]));

    const ctx = new Context();
    const routes = new Map<string, (req: {
      params?: Record<string, string>;
      query?: Record<string, string>;
      body?: Record<string, unknown>;
    }, res?: {
      status?: number;
      headers?: Record<string, unknown>;
      chunks?: Uint8Array[];
      writeHead?(status: number, headers?: Record<string, unknown>): void;
      end?(chunk?: Uint8Array): void;
    }) => unknown>();
    let adapter: {
      send(target: {
        adapterId: string;
        endpoint: 'web:private:u-1';
        scopeKey: 'web:private:u-1';
        chatType: 'private';
        targetId: string;
      }, content: { text?: string; records?: string[] }): Promise<void>;
    } | undefined;
    ctx.provide('pipeline', { getConfig: () => ({}) } as never);
    ctx.provide('platform', {
      registerAdapter(value: typeof adapter) {
        adapter = value;
        return () => { adapter = undefined; };
      },
    } as never);
    ctx.provide('webui', {
      registerPage() { return () => {}; },
      registerRoute(
        _plugin: string,
        method: string,
        route: string,
        handler: (typeof routes extends Map<string, infer H> ? H : never),
      ) {
        routes.set(`${method} ${route}`, handler);
        return () => {};
      },
    } as never);
    const scope = await ctx.plugin(
      { name: webchat.name, inject: webchat.inject.required, apply: webchat.apply },
      { __dataDir: dataDir },
    );
    expect(adapter).toBeDefined();
    await adapter!.send({
      adapterId: 'webchat',
      endpoint: 'web:private:u-1',
      scopeKey: 'web:private:u-1',
      chatType: 'private',
      targetId: 'u-1',
    }, { text: 'voice reply', records: [audioPath] });

    const sessions = routes.get('GET /sessions')!({}) as {
      sessions: Array<{ messages: Array<{ audios?: string[] }> }>;
    };
    const audioUrl = sessions.sessions[0]!.messages[0]!.audios![0]!;
    expect(audioUrl).toContain('/api/ext/ext-webchat/audio?');
    expect(audioUrl).not.toContain(dataDir);

    const response = {
      status: 0,
      headers: {} as Record<string, unknown>,
      chunks: [] as Uint8Array[],
      writeHead(status: number, headers?: Record<string, unknown>) { this.status = status; this.headers = headers ?? {}; },
      end(chunk?: Uint8Array) { if (chunk) this.chunks.push(chunk); },
    };
    routes.get('GET /audio')!({
      query: { sessionId: 'private:u-1', name: audioName },
    }, response);
    expect(response.status).toBe(200);
    expect(response.headers['Content-Type']).toBe('audio/mpeg');
    expect(Buffer.concat(response.chunks.map((chunk) => Buffer.from(chunk)))).toEqual(Buffer.from([0x49, 0x44, 0x33, 4, 5, 6]));

    const denied = { ...response, status: 0, chunks: [] as Uint8Array[] };
    routes.get('GET /audio')!({
      query: { sessionId: 'private:u-1', name: '../secret.mp3' },
    }, denied);
    expect(denied.status).toBe(404);
    await scope.dispose();
  });
});
