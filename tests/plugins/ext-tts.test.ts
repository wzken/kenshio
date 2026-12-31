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
  type WebuiRequest,
  type WebuiResponse,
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
  const routes = new Map<string, (req: WebuiRequest, res?: WebuiResponse) => unknown>();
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
      mode: 'auto',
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
  options: Partial<PipelineRequest> = {},
): Promise<ReplyContent | null | void> {
  const req = { ...makePipelineRequest(event), ...options };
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

const referenceWav = Buffer.from(
  '524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000000000000',
  'hex',
);
const referenceUpload = {
  fileName: 'reference.wav',
  mimeType: 'audio/wav',
  audioBase64: referenceWav.toString('base64'),
  promptText: '这段是参考音频。',
  promptLang: 'zh',
  textLang: 'en',
};

async function createVoice(env: Awaited<ReturnType<typeof createTtsEnv>>, body: Record<string, unknown>) {
  const result = await env.routes.get('POST /voices')!({ body }) as {
    ok: boolean;
    voice: { id: string; voiceId?: string; localAudioFile?: string };
  };
  expect(result).toMatchObject({ ok: true, voice: { id: expect.any(String) } });
  return result.voice;
}

async function getReferenceSample(env: Awaited<ReturnType<typeof createTtsEnv>>, id: string) {
  const response = {
    status: 0,
    headers: new Headers(),
    chunks: [] as Buffer[],
    writeHead(status: number, headers?: Record<string, string | number | string[]>) {
      this.status = status;
      for (const [key, value] of Object.entries(headers ?? {})) this.headers.set(key, String(value));
    },
    write(chunk: string | Uint8Array) { this.chunks.push(Buffer.from(chunk)); },
    end(chunk?: string | Uint8Array) { if (chunk !== undefined) this.chunks.push(Buffer.from(chunk)); },
  };
  await env.routes.get('GET /voices/:id/sample')!({ params: { id } }, response);
  return { status: response.status, headers: response.headers, bytes: Buffer.concat(response.chunks) };
}

describe('ext-tts outbound speech', () => {
  it.each(['auto', 'tool'])('chooses explicit > platform session > active persona > global in %s mode', async (mode) => {
    const h = await createLiveHarness();
    mockWebui(h.ctx);
    const dataDir = path.join(h.root, 'data');
    const store = extTts.createVoiceStore(dataDir);
    const add = (voiceId: string) => store.create({ name: voiceId, voiceId, provider: 'openai_compatible',
      promptText: '', promptLang: 'zh', textLang: 'zh' });
    const session = add('session');
    const persona = add('persona');
    const inputs: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      inputs.push(JSON.parse(String(init.body)).voice);
      return fakeAudioResponse(Uint8Array.from([1, 2]));
    }));
    try {
      h.ctx.cognitive.personas.create({ id: 'reader', name: 'reader', body: 'reader', preferences: { voiceProfileId: persona.id } });
      h.ctx.cognitive.personas.create({ id: 'plain', name: 'plain', body: 'plain' });
      h.ctx.pipeline.registerTurnRule({ id: 'choose-reader', resolve: ({ event }) => ({ personaId: event.senderId === 'u3' ? 'plain' : 'reader' }) });
      await h.ctx.plugin(extTts, { enabled: true, mode, voice: 'global', baseUrl: 'https://8.8.8.8', __dataDir: dataDir,
        sessionVoices: { 'qq:private:u1': session.id, 'telegram:private:u2': session.id } });
      const speak = async (uid: string, voice?: string) => {
        if (mode === 'tool') h.llm.controller.toolCallsQueue.push([{ id: `speech-${uid}`, name: 'tts_speak', args: { text: '朗读', voice } }]);
        await h.send(privateEvent({ senderId: uid, sessionId: `private:${uid}`, text: '用语音回复' }));
      };
      for (const uid of ['u1', 'u2', 'u3']) await speak(uid);
      if (mode === 'tool') await speak('u1', 'explicit');
      expect(inputs).toEqual(mode === 'tool' ? ['session', 'persona', 'global', 'explicit'] : ['session', 'persona', 'global']);
      store.delete(session.id);
      await speak('u1');
      const fallback = h.delivered.at(-1)?.content;
      expect(fallback).not.toHaveProperty('records');
      expect(typeof fallback === 'string' ? fallback : fallback?.text).toBeTruthy();
      expect(inputs).toHaveLength(mode === 'tool' ? 4 : 3);
    } finally { await h.close(); }
  });

  it('respects tool ceilings, cancellation and unload without writing delayed automatic audio', async () => {
    const env = await createTtsEnv({ mode: 'auto', dualOutput: false });
    const controller = new AbortController();
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      if (!controller.signal.aborted) controller.abort();
      else await env.pluginScope.dispose();
      expect(init.signal?.aborted).toBe(true);
      return fakeAudioResponse(Uint8Array.from([1, 2]));
    });
    vi.stubGlobal('fetch', fetchMock);
    const event = makeEvent();
    expect(await runAfterLlm(env.ctx, '原文', event, { decision: { allowedTools: [], decidedBy: {} } })).toBe('原文');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await runAfterLlm(env.ctx, '原文', event, { signal: controller.signal })).toBe('原文');
    expect(await runAfterLlm(env.ctx, '原文', event)).toBe('原文');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fs.readdirSync(path.join(env.dataDir, 'cache', 'ext-tts'))).toEqual([]);
  });

  it('refuses linked cache ancestors without creating files outside dataDir', async () => {
    const dataDir = makeDataDir();
    const outside = makeDataDir();
    fs.symlinkSync(outside, path.join(dataDir, 'cache'), 'dir');
    const ctx = new Context();
    ctx.provide('pipeline', {} as never);
    mockWebui(ctx);
    const scope = await ctx.plugin(extTts, { __dataDir: dataDir, enabled: true, baseUrl: 'https://8.8.8.8', mode: 'auto' });
    vi.stubGlobal('fetch', vi.fn(async () => fakeAudioResponse(Uint8Array.from([1, 2]))));
    try {
      expect(await runAfterLlm(ctx, '原文')).toBe('原文');
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally { await scope.dispose(); }
  });

  it('requires explicit opt-in to automatic speech for every config', () => {
    expect(fillSchemaDefaults(extTts.schema, undefined).mode).toBe('tool');
    expect(fillSchemaDefaults(extTts.schema, { enabled: true }).mode).toBe('tool');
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

  it('preserves a substantive multi-line LLM reply alongside tts_speak when dualOutput=true', async () => {
    const bytes = Uint8Array.from([0x49, 0x44, 0x33, 7, 8, 9]);
    vi.stubGlobal('fetch', vi.fn(async () => fakeAudioResponse(bytes)));
    const llm = createFakeLlm({ reply: '1. 第一条要点\n2. 第二条要点\n3. 第三条要点' });
    const h = await createLiveHarness({ llm });
    mockWebui(h.ctx);
    try {
      await h.ctx.plugin(extTts, { enabled: true, baseUrl: 'https://8.8.8.8', mode: 'tool', dualOutput: true });
      llm.controller.toolCallsQueue.push([{ id: 'tts-2', name: 'tts_speak', args: { text: '已为你整理好三条要点。' } }]);
      await h.send(privateEvent({ text: '列个清单并用语音总结一下' }));
      expect(h.delivered).toHaveLength(1);
      expect(h.delivered[0]!.content).toMatchObject({
        text: '1. 第一条要点\n2. 第二条要点\n3. 第三条要点',
        records: [expect.any(String)],
      });
    } finally {
      await h.close();
    }
  });

  it('accepts browser-reported video/mp4, video/ogg and octet-stream MIME when audio magic bytes match', () => {
    const m4a = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypM4A ', 'latin1'), Buffer.alloc(8)]);
    const ogg = Buffer.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]);
    const mp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    expect(extTts.validateReferenceAudio(m4a, 'voice.m4a', 'video/mp4').mime).toBe('audio/mp4');
    expect(extTts.validateReferenceAudio(ogg, 'voice.ogg', 'video/ogg').mime).toBe('audio/ogg');
    expect(extTts.validateReferenceAudio(mp3, 'voice.mp3', 'application/octet-stream').mime).toBe('audio/mpeg');
    expect(() => extTts.validateReferenceAudio(Buffer.from('not-audio'), 'voice.m4a', 'video/mp4')).toThrow('不符');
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
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer sk-test-secret-12345');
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
    const unrelated = path.join(cache, 'other.mp3');
    fs.writeFileSync(unrelated, 'unrelated');
    fs.writeFileSync(stale, 'old');
    fs.writeFileSync(fresh, 'new');
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    fs.utimesSync(stale, old, old);
    fs.utimesSync(unrelated, old, old);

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
    expect(fs.existsSync(unrelated)).toBe(true);
    await scope.dispose();
  });
});

describe('ext-tts voice library', () => {
  it('uploads a SiliconFlow sample, synchronizes the cloud catalog, synthesizes with the URI and removes it on both sides', async () => {
    const uri = 'speech:mock-model:uploaded-voice';
    const remoteUri = 'speech:mock-model:remote-voice';
    const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json({ uri }))
      .mockResolvedValueOnce(Response.json({ results: [
        { uri, customName: 'Cloud duplicate' },
        { uri: remoteUri, customName: 'Remote only' },
      ] }))
      .mockResolvedValueOnce(fakeAudioResponse(Uint8Array.from([1, 2])))
      .mockResolvedValueOnce(Response.json({}));
    vi.stubGlobal('fetch', fetchMock);
    const model = 'FunAudioLLM/CosyVoice2-0.5B';
    const env = await createTtsEnv({ provider: 'siliconflow', baseUrl: 'https://8.8.8.8/v1', model });
    try {
      const voice = await createVoice(env, { name: 'My voice', ...referenceUpload, keepLocal: true });
      expect(voice).toMatchObject({ name: 'My voice', voiceId: uri, provider: 'siliconflow' });
      const [uploadUrl, uploadInit] = fetchMock.mock.calls[0]!;
      expect(uploadUrl).toBe('https://8.8.8.8/v1/uploads/audio/voice');
      expect(uploadInit).toMatchObject({ method: 'POST', redirect: 'error' });
      const headers = new Headers(uploadInit.headers);
      expect(headers.get('Authorization')).toBe('Bearer sk-test-secret-12345');
      expect(headers.has('Content-Type')).toBe(false); // Fetch adds the multipart boundary.
      expect(uploadInit.body).toBeInstanceOf(FormData);
      const form = uploadInit.body as FormData;
      expect(form.get('model')).toBe(model);
      expect(form.get('customName')).toBe('My voice');
      expect(form.get('text')).toBe(referenceUpload.promptText);
      const file = form.get('file') as File;
      expect(file).toBeInstanceOf(File);
      expect(file.type).toBe('audio/wav');
      expect(Buffer.from(await file.arrayBuffer())).toEqual(referenceWav);
      expect(fs.readFileSync(path.join(env.dataDir, 'tts-voices', 'index.json'), 'utf8')).toContain(uri);

      const list = env.routes.get('GET /voices')!;
      expect(await list({})).toMatchObject({ ok: true, voices: [expect.objectContaining({ id: voice.id, voiceId: uri })] });
      expect(fetchMock).toHaveBeenCalledOnce();
      const synced = await list({ query: { sync: '1' } }) as { ok: boolean; voices: Array<{ voiceId: string }> };
      expect(synced.ok).toBe(true);
      expect(synced.voices.map(({ voiceId }) => voiceId).sort()).toEqual([remoteUri, uri].sort());
      expect(synced.voices).toContainEqual(expect.objectContaining({ id: voice.id, name: 'My voice' }));
      expect(fetchMock).toHaveBeenNthCalledWith(2, 'https://8.8.8.8/v1/audio/voice/list', expect.objectContaining({ method: 'GET', redirect: 'error' }));

      expect(await env.routes.get('POST /preview')!({ body: { text: 'Try this voice', voiceProfileId: voice.id } })).toMatchObject({ ok: true });
      const [speechUrl, speechInit] = fetchMock.mock.calls[2]!;
      expect(speechUrl).toBe('https://8.8.8.8/v1/audio/speech');
      expect(speechInit.redirect).toBe('error');
      expect(JSON.parse(String(speechInit.body))).toMatchObject({ model, voice: uri, input: 'Try this voice' });

      expect(await env.routes.get('DELETE /voices/:id')!({ params: { id: voice.id }, query: { remote: '1' } })).toMatchObject({ ok: true });
      const [deleteUrl, deleteInit] = fetchMock.mock.calls[3]!;
      expect(deleteUrl).toBe('https://8.8.8.8/v1/audio/voice/deletions');
      expect(deleteInit).toMatchObject({ method: 'POST', redirect: 'error' });
      expect(JSON.parse(String(deleteInit.body))).toEqual({ uri });
      expect(fs.existsSync(path.join(env.dataDir, 'tts-voices', voice.localAudioFile!))).toBe(false);
      expect(await list({})).toMatchObject({ voices: expect.not.arrayContaining([expect.objectContaining({ voiceId: uri })]) });
    } finally {
      await env.pluginScope.dispose();
    }
  });

  it('rejects private SiliconFlow endpoints and keeps local deletion consistent when remote deletion fails', async () => {
    const secret = 'sk-test-secret-12345';
    const upstreamBearer = 'provider-bearer-private';
    const baseUrl = 'http://127.0.0.1:9876/v1';
    const upstreamError = `request to ${baseUrl} failed: apiKey=${secret} Authorization: Bearer ${upstreamBearer}, host 192.168.2.17`;
    const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockRejectedValue(new Error(upstreamError));
    vi.stubGlobal('fetch', fetchMock);
    const blocked = await createTtsEnv({ provider: 'siliconflow', baseUrl });
    const allowed = await createTtsEnv({ provider: 'siliconflow', baseUrl, allowPrivateEndpoint: true });
    try {
      const upload = { name: 'Clone request', ...referenceUpload };
      expect(await blocked.routes.get('POST /voices')!({ body: upload })).toMatchObject({ ok: false });
      await blocked.routes.get('GET /voices')!({ query: { sync: '1' } });
      expect(fetchMock).not.toHaveBeenCalled();

      const failedUpload = await allowed.routes.get('POST /voices')!({ body: upload });
      expect(failedUpload).toMatchObject({ ok: false });
      const failedSync = await allowed.routes.get('GET /voices')!({ query: { sync: '1' } });
      const local = await createVoice(allowed, { name: 'Existing remote voice', voiceId: 'speech:example' });
      const deleted = await allowed.routes.get('DELETE /voices/:id')!({ params: { id: local.id }, query: { remote: '1' } });
      expect(deleted).toMatchObject({ ok: true, warning: expect.any(String) });
      expect(await allowed.routes.get('GET /voices')!({})).toMatchObject({ ok: true, voices: [] });
      const visible = JSON.stringify([failedUpload, failedSync, deleted, allowed.routes.get('GET /status')!({}), allowed.warnings]);
      for (const value of [secret, upstreamBearer, '127.0.0.1', '192.168.2.17']) {
        expect(visible).not.toContain(value);
      }
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls.every(([, init]) => init.redirect === 'error')).toBe(true);
    } finally {
      await blocked.pluginScope.dispose();
      await allowed.pluginScope.dispose();
    }
  });

  it('stores GPT-SoVITS reference audio under a generated filename and uses the mapped path for preview and the speech tool', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => fakeAudioResponse(Uint8Array.from([1, 2])));
    vi.stubGlobal('fetch', fetchMock);
    const env = await createTtsEnv({ provider: 'gpt_sovits', format: 'wav', mode: 'tool' });
    try {
      const voice = await createVoice(env, { name: 'Japanese reader', ...referenceUpload, promptLang: 'ja', remoteAudioRoot: '/tts-mount' });
      expect(voice).toMatchObject({
        provider: 'gpt_sovits', name: 'Japanese reader', promptText: referenceUpload.promptText,
        promptLang: 'ja', textLang: 'en', createdAt: expect.any(String),
      });
      expect(voice.localAudioFile).toMatch(/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\.wav$/i);
      expect(JSON.stringify(voice)).not.toContain(env.dataDir);
      const file = path.join(env.dataDir, 'tts-voices', voice.localAudioFile!);
      expect(fs.readFileSync(file)).toEqual(referenceWav);
      expect(fetchMock).not.toHaveBeenCalled();

      const sample = await getReferenceSample(env, voice.id);
      expect(sample.status).toBe(200);
      expect(sample.headers.get('Content-Type')).toBe('audio/wav');
      expect(sample.bytes).toEqual(referenceWav);
      expect(await env.routes.get('POST /preview')!({ body: { text: 'Hello', voiceProfileId: voice.id } })).toMatchObject({ ok: true, mimeType: 'audio/wav' });
      const tool = env.tools.get('tts_speak')!;
      for (const selection of ['Japanese reader', voice.id]) {
        await tool.execute({ text: 'Hello', voice: selection }, { signal: new AbortController().signal });
      }
      expect(fetchMock).toHaveBeenCalledTimes(3);
      for (const [url, init] of fetchMock.mock.calls) {
        expect(url).toBe('https://8.8.8.8/tts');
        expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
        expect(JSON.parse(String(init.body))).toMatchObject({
          text: 'Hello',
          text_lang: 'en',
          ref_audio_path: `/tts-mount/${voice.localAudioFile}`,
          prompt_text: referenceUpload.promptText,
          prompt_lang: 'ja',
          media_type: 'wav',
        });
      }
    } finally {
      await env.pluginScope.dispose();
    }
  });

  it('rejects malformed reference uploads, traversal and links out of the voice directory', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const env = await createTtsEnv({ provider: 'gpt_sovits' });
    const outsideDir = makeDataDir();
    try {
      const upload = { name: 'Local voice', ...referenceUpload };
      const post = env.routes.get('POST /voices')!;
      for (const invalid of [
        { mimeType: 'audio/mpeg' },
        { fileName: 'reference.mp4' },
        { fileName: '../reference.wav' },
        { audioBase64: '!!!' },
        { audioBase64: Buffer.from('not a wave file').toString('base64') },
      ]) {
        expect(await post({ body: { ...upload, ...invalid } })).toMatchObject({ ok: false, status: 400 });
      }
      expect(await env.routes.get('GET /voices')!({})).toMatchObject({ ok: true, voices: [] });

      const voice = await createVoice(env, upload);
      expect((await getReferenceSample(env, '../secret.wav')).status).toBe(404);
      const root = path.join(env.dataDir, 'tts-voices');
      const index = path.join(root, 'index.json');
      const samplePath = path.join(root, voice.localAudioFile!);
      const originalIndex = fs.readFileSync(index, 'utf8');
      const bytes = Buffer.from('private bytes outside the voice directory');
      fs.writeFileSync(path.join(env.dataDir, 'secret.wav'), bytes);
      fs.writeFileSync(index, originalIndex.replace(voice.localAudioFile!, '../secret.wav'));
      const tampered = await getReferenceSample(env, voice.id);
      expect(tampered.status).toBeGreaterThanOrEqual(400);
      expect(tampered.bytes.includes(bytes)).toBe(false);
      expect(tampered.bytes.toString()).not.toContain(env.dataDir);
      fs.writeFileSync(index, originalIndex);

      const outsideSample = path.join(outsideDir, voice.localAudioFile!);
      fs.writeFileSync(outsideSample, referenceWav);
      fs.unlinkSync(samplePath);
      expect((await getReferenceSample(env, voice.id)).status).toBe(404);
      fs.linkSync(outsideSample, samplePath);
      expect((await getReferenceSample(env, voice.id)).status).toBeGreaterThanOrEqual(400);
      fs.unlinkSync(samplePath);

      fs.renameSync(root, path.join(env.dataDir, 'unlinked-voices'));
      fs.writeFileSync(path.join(outsideDir, 'index.json'), originalIndex);
      fs.symlinkSync(outsideDir, root, 'junction');
      expect((await getReferenceSample(env, voice.id)).status).toBeGreaterThanOrEqual(400);
      expect(await post({ body: upload })).toMatchObject({ ok: false });
      expect(fs.readdirSync(outsideDir).sort()).toEqual([voice.localAudioFile!, 'index.json'].sort());
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await env.pluginScope.dispose();
    }
  });

  it('sends Fish Speech local audio as JSON base64 and cloud audio by reference_id', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => fakeAudioResponse(Uint8Array.from([1, 2])));
    vi.stubGlobal('fetch', fetchMock);
    const env = await createTtsEnv({ provider: 'fish_speech', baseUrl: 'https://8.8.8.8/v1' });
    try {
      const local = await createVoice(env, { name: 'Self-hosted voice', ...referenceUpload });
      const cloud = await createVoice(env, { name: 'Cloud voice', voiceId: 'fish-reference-123' });
      expect(cloud.localAudioFile).toBeFalsy();
      expect(fetchMock).not.toHaveBeenCalled();
      for (const voice of [local, cloud]) {
        expect(await env.routes.get('POST /preview')!({ body: { text: 'Hello', voiceProfileId: voice.id } })).toMatchObject({ ok: true });
      }
      for (const [url, init] of fetchMock.mock.calls) {
        expect(url).toBe('https://8.8.8.8/v1/tts');
        expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
        expect(new Headers(init.headers).get('Content-Type')).toBe('application/json');
      }
      const localBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1].body));
      expect(localBody).toMatchObject({ text: 'Hello', format: 'mp3', references: [{ audio: referenceUpload.audioBase64, text: referenceUpload.promptText }] });
      expect(localBody.reference_id).toBeUndefined();
      const cloudBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1].body));
      expect(cloudBody).toMatchObject({ text: 'Hello', format: 'mp3', reference_id: cloud.voiceId });
      expect(cloudBody.references ?? []).toEqual([]);
    } finally {
      await env.pluginScope.dispose();
    }
  });

  it.each(['openai_compatible', 'custom_clone'])('saves %s voice IDs and uses them without changing the configured default', async (provider) => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => fakeAudioResponse(Uint8Array.from([1, 2])));
    vi.stubGlobal('fetch', fetchMock);
    const env = await createTtsEnv({ provider, voice: 'default-voice' });
    try {
      const voice = await createVoice(env, { name: 'Gateway voice', voiceId: 'gateway:123', note: 'Try with calm narration' });
      expect(voice).toMatchObject({ provider, note: 'Try with calm narration' });
      const preview = env.routes.get('POST /preview')!;
      expect(await preview({ body: { text: 'Hello', voiceProfileId: voice.id } })).toMatchObject({ ok: true });
      expect(await preview({ body: { text: 'Hello' } })).toMatchObject({ ok: true });
      expect(await env.routes.get('GET /voices')!({})).toMatchObject({
        ok: true,
        voices: [expect.objectContaining({ id: voice.id, lastPreviewAt: expect.any(String) })],
      });
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://8.8.8.8/audio/speech', 'https://8.8.8.8/audio/speech']);
      expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)).voice)).toEqual(['gateway:123', 'default-voice']);
    } finally {
      await env.pluginScope.dispose();
    }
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

    const page = routes.get('GET /sessions/:id/messages')!({ params: { id: 'private:u-1' } }) as {
      messages: Array<{ audios?: string[]; cursor: number }>;
    };
    const audioUrl = page.messages[0]!.audios![0]!;
    const cursor = String(page.messages[0]!.cursor);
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
      query: { sessionId: 'private:u-1', name: audioName, cursor },
    }, response);
    expect(response.status).toBe(200);
    expect(response.headers['Content-Type']).toBe('audio/mpeg');
    expect(Buffer.concat(response.chunks.map((chunk) => Buffer.from(chunk)))).toEqual(Buffer.from([0x49, 0x44, 0x33, 4, 5, 6]));

    const denied = { ...response, status: 0, chunks: [] as Uint8Array[] };
    routes.get('GET /audio')!({
      query: { sessionId: 'private:u-1', name: '../secret.mp3', cursor },
    }, denied);
    expect(denied.status).toBe(404);
    await scope.dispose();
  });
});
