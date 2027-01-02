import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type ChatRequest } from '../src/contracts.ts';
import { TimeoutReason } from '../src/engine/timeout.ts';
import { LlmRouterService, type EndpointsFileConfig, type LlmRouterConfig } from '../src/plugins/llm-router.ts';

const request: ChatRequest = { task: 'chat', sessionId: 's', messages: [{ role: 'user', content: 'hi' }] };
const ok = (text: string) => Response.json({ choices: [{ message: { content: text } }] });
const failed = (status = 503) => Response.json({ error: { message: 'unavailable' } }, { status });
const filtered = () => Response.json({ error: { code: 'content_filter', param: 'prompt' } }, { status: 403 });
function config(): EndpointsFileConfig {
  return {
    schemaVersion: 3, embedProfiles: {}, overrides: {}, ignoredUids: [],
    endpoints: [{ id: 'ep', baseUrl: 'https://fixture.invalid', protocol: 'openai' }],
    roles: { chat: { primary: 'ep/main', fallback: 'ep/spare' } },
  };
}

function limit(attempts: number) {
  return {
    take() {
      if (attempts <= 0) throw Object.assign(new Error('本轮模型请求已达上限'), { code: 'ATTEMPT_BUDGET_EXHAUSTED' });
      attempts--;
    },
  };
}

describe('router continuity from real model attempts', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length) await cleanups.pop()!();
  });

  function setup(respond: (model: string, messages: unknown) => Response | Promise<Response>, options: LlmRouterConfig = {}) {
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    const calls: string[] = [];
    const attempts: string[] = [];
    ctx.on('llm/attempt', item => { attempts.push(`${item.modelUid}:${item.success}`); });
    const router = new LlmRouterService(ctx, {
      endpointsConfig: config(), retryCount: 0, retryBaseDelayMs: 0, ...options,
      fetchImpl: async (_url, init) => {
        const body: { model: string; messages?: unknown } = init?.body instanceof FormData
          ? { model: String(init.body.get('model')) } : JSON.parse(String(init?.body));
        expect(body).not.toHaveProperty('attemptBudget');
        calls.push(body.model);
        return respond(body.model, body.messages);
      },
    });
    return { router, calls, attempts };
  }

  it('counts a turn model deadline after dispatch but not a user cancellation, without resending either request', async () => {
    let controller = new AbortController();
    let reason = new Error('cancelled');
    const { router, calls } = setup(model => {
      if (model === 'spare') return ok('backup');
      controller.abort(reason);
      throw reason;
    });
    for (const code of ['cancel', 'cancel', 'timeout', 'timeout']) {
      controller = new AbortController();
      if (code === 'timeout') reason = new TimeoutReason('LLM_CALL', 1000);
      await expect(router.chat({ ...request, signal: controller.signal })).rejects.toBeDefined();
    }
    await expect(router.chat(request)).resolves.toMatchObject({ text: 'backup' });
    expect(calls).toEqual(['main', 'main', 'main', 'main', 'spare']);
  });

  it('temporarily yields the failing model, permits one concurrent half-open call and restores the configured order', async () => {
    let now = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const probing = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<Response>();
    let state = 'down';
    const { router, calls, attempts } = setup(model => {
      if (model === 'main' && state === 'down') return failed();
      if (model === 'main' && state === 'probe') { probing.resolve(); return reply.promise; }
      return ok(model);
    });
    await router.chat(request);
    await router.chat(request);
    expect(router.resolveModelInfo('chat').uid).toBe('ep/spare');
    await router.chat(request);
    expect(calls).toEqual(['main', 'spare', 'main', 'spare', 'spare']);
    now += 30_001;
    state = 'probe';
    expect(router.resolveModelInfo('chat').uid).toBe('ep/main');
    expect(calls).toHaveLength(5);
    const first = router.chat(request);
    await probing.promise;
    await expect(router.chat(request)).resolves.toMatchObject({ text: 'spare' });
    state = 'up';
    reply.resolve(ok('main'));
    await expect(first).resolves.toMatchObject({ text: 'main' });
    await expect(router.chat(request)).resolves.toMatchObject({ text: 'main' });
    expect(calls.slice(5)).toEqual(['main', 'spare', 'main']);
    expect(attempts).toHaveLength(calls.length);
  });

  it('reopens on half-open failure, releases budget-denied probes, and never sends a paid background probe', async () => {
    let now = 200_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { router, calls } = setup(model => model === 'main' ? failed(429) : ok(model), { retryCount: 1 });
    await router.chat(request);
    now += 30_001;
    await expect(router.chat({ ...request, attemptBudget: limit(0) })).rejects.toMatchObject({ code: 'ATTEMPT_BUDGET_EXHAUSTED' });
    expect(calls).toEqual(['main', 'main', 'spare']);
    await router.chat(request);
    await router.chat(request);
    expect(calls.slice(3)).toEqual(['main', 'spare', 'spare']);
    now += 300_000;
    expect(calls).toHaveLength(6);
  });

  it('keeps a single enabled model usable without multiplying retries when no alternative exists', async () => {
    const endpointsConfig = config();
    endpointsConfig.overrides = { 'ep/spare': { enabled: false } };
    let down = true;
    const { router, calls } = setup(model => down ? failed() : ok(model), { retryCount: 1, endpointsConfig });
    await expect(router.chat(request)).rejects.toMatchObject({ code: 'SERVER' });
    await expect(router.chat(request)).rejects.toMatchObject({ code: 'SERVER' });
    down = false;
    await expect(router.chat(request)).resolves.toMatchObject({ text: 'main' });
    expect(calls).toEqual(['main', 'main', 'main', 'main']);
  });

  it('preserves a cooldown on identical reload, isolates model identities and never writes route state', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-health-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const filename = path.join(dataDir, 'endpoints.json');
    const original = config();
    fs.writeFileSync(filename, JSON.stringify(original));
    const { router, calls } = setup(model => model === 'main' ? failed() : ok(model), {
      endpointsConfig: undefined, dataDir, retryCount: 1,
    });
    await router.chat(request);
    original.endpoints[0] = { protocol: 'openai', baseUrl: 'https://fixture.invalid', id: 'ep' };
    fs.writeFileSync(filename, JSON.stringify(original));
    router.reloadConfig();
    await router.chat(request);
    await router.chat({ ...request, model: { uid: 'ep/other' } });
    expect(calls).toEqual(['main', 'main', 'spare', 'spare', 'other']);
    expect(fs.readFileSync(filename, 'utf8')).toBe(JSON.stringify(original));
    expect(fs.readdirSync(dataDir)).toEqual(['endpoints.json']);
    original.endpoints[0].apiKey = 'replaced';
    fs.writeFileSync(filename, JSON.stringify(original));
    router.reloadConfig();
    expect(router.resolveModelInfo('chat').uid).toBe('ep/main');
    expect(calls).toHaveLength(5);
  });

  it('never opens a circuit on user cancellation, filters, invalid requests, auth or context limits', async () => {
    const controller = new AbortController();
    let mode = 0;
    const { router, calls } = setup(model => {
      if (model !== 'main') return ok(model);
      if (mode === 0) { controller.abort(new Error('cancelled')); return failed(); }
      if (mode === 1) return filtered();
      if (mode === 2) return failed(400);
      if (mode === 3) return failed(401);
      return Response.json({ error: { message: 'maximum context length exceeded' } }, { status: 400 });
    });
    for (; mode < 5; mode++) {
      for (let i = 0; i < 2; i++) {
        const pending = router.chat({ ...request, ...(mode === 0 ? { signal: controller.signal } : {}) });
        if (mode < 3) await expect(pending).rejects.toThrow();
        else await expect(pending).resolves.toMatchObject({ text: 'spare' });
      }
      expect(router.resolveModelInfo('chat').uid).toBe('ep/main');
    }
    expect(calls.filter(model => model === 'main')).toHaveLength(9);
  });

  it('shares retryCount across persona, role and fallback candidates even without a turn budget', async () => {
    const { router, calls, attempts } = setup(() => failed(), { retryCount: 2 });
    await expect(router.chat({ ...request, model: { uid: 'ep/first', fallbackUid: 'ep/second' } }))
      .rejects.toMatchObject({ code: 'SERVER' });
    expect(calls).toEqual(['first', 'first', 'first', 'second', 'main', 'spare']);
    expect(attempts).toEqual(calls.map(model => `ep/${model}:false`));
  });

  it('bounds extra retries across fallback for ASR and embedding too', async () => {
    const endpointsConfig = config();
    endpointsConfig.roles!.asr = { primary: 'ep/audio', fallback: 'ep/audio2' };
    endpointsConfig.roles!.embed_text = { primary: 'ep/vector', fallback: 'ep/vector2' };
    const { router, calls } = setup(() => failed(), { endpointsConfig, retryCount: 2 });
    await expect(router.transcribe({ audio: Uint8Array.of(1), mimeType: 'audio/wav' })).rejects.toMatchObject({ code: 'SERVER' });
    expect(calls).toEqual(['audio', 'audio', 'audio', 'audio2']);
    await expect(router.embed({ texts: ['hi'], kind: 'query' })).rejects.toMatchObject({ code: 'SERVER' });
    expect(calls.slice(4)).toEqual(['vector', 'vector', 'vector', 'vector2']);
  });

  it('uses a common turn budget for healing, retries, fallback and later calls; exhaustion is not an attempt', async () => {
    let n = 0;
    const { router, calls, attempts } = setup(() => ++n === 1
      ? Response.json({ error: { message: 'Unsupported parameter: temperature is not supported' } }, { status: 400 })
      : failed(), { retryCount: 1 });
    const attemptBudget = limit(3);
    for (let i = 0; i < 2; i++) {
      await expect(router.chat({ ...request, attemptBudget })).rejects.toMatchObject({ code: 'ATTEMPT_BUDGET_EXHAUSTED' });
    }
    expect(calls).toEqual(['main', 'main', 'main']);
    expect(attempts).toEqual(['ep/main:false', 'ep/main:false', 'ep/main:false']);
  });

  it('uses a placeholder without a vision attempt while the only caption model is half-open and busy', async () => {
    let now = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const probing = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<Response>();
    const endpointsConfig = config();
    endpointsConfig.roles!.vision = { primary: 'ep/vision' };
    endpointsConfig.overrides = { 'ep/main': { capabilities: { vision: false } }, 'ep/vision': { capabilities: { vision: true } } };
    const input: ChatRequest = { ...request, messages: [{ role: 'user', content: [{ type: 'image', url: 'https://fixture.invalid/p.png' }] }] };
    const { router, calls, attempts } = setup((model, messages) => {
      if (model !== 'vision') return ok(JSON.stringify(messages));
      if (now === 100_000) return failed();
      probing.resolve();
      return reply.promise;
    }, { imageCaption: true, endpointsConfig });

    await router.chat(input);
    await router.chat(input);
    now += 30_001;
    const first = router.chat(input);
    await probing.promise;
    let recovered;
    try {
      const take = vi.fn(limit(1).take);
      const result = await router.chat({ ...input, attemptBudget: { take } });
      expect(result.text).toContain('[图片]');
      expect(result.text).not.toContain('image_url');
      expect(result.text).not.toContain('https://fixture.invalid/p.png');
      expect(take).toHaveBeenCalledTimes(1);
      expect(calls).toEqual(['vision', 'main', 'vision', 'main', 'vision', 'main']);
      expect(attempts.slice(4)).toEqual(['ep/main:true']);
    } finally {
      reply.resolve(ok('橘猫'));
      recovered = await first;
    }
    expect(recovered.text).toContain('[图片描述] 橘猫');
    expect(attempts.slice(5)).toEqual(['ep/vision:true', 'ep/main:true']);
  });

  it('stops captioning and chat on rejection, cancellation or shared budget exhaustion', async () => {
    const endpointsConfig = config();
    endpointsConfig.roles!.vision = { primary: 'ep/vision', fallback: 'ep/another' };
    endpointsConfig.overrides = { 'ep/main': { capabilities: { vision: false } }, 'ep/vision': { capabilities: { vision: true } },
      'ep/another': { capabilities: { vision: true } } };
    const controller = new AbortController();
    const reason = new Error('cancel caption');
    let mode = 'reject';
    const { router, calls } = setup(model => {
      if (mode === 'reject') return filtered();
      if (mode === 'cancel') controller.abort(reason);
      return ok(model);
    }, { imageCaption: true, endpointsConfig });
    const input: ChatRequest = { ...request, messages: [{ role: 'user', content: [{ type: 'image', url: 'https://fixture.invalid/p.png' }] }] };
    await expect(router.chat(input)).rejects.toMatchObject({ code: 'CONTENT_FILTER', filterStage: 'input' });
    mode = 'cancel';
    await expect(router.chat({ ...input, signal: controller.signal })).rejects.toBe(reason);
    mode = 'ok';
    const take = vi.fn(limit(0).take);
    await expect(router.chat({ ...input, attemptBudget: { take } })).rejects.toMatchObject({ code: 'ATTEMPT_BUDGET_EXHAUSTED' });
    expect(take).toHaveBeenCalledTimes(1);
    await expect(router.chat({ ...input, attemptBudget: limit(1) })).rejects.toMatchObject({ code: 'ATTEMPT_BUDGET_EXHAUSTED' });
    expect(calls).toEqual(['vision', 'vision', 'vision']);
  });

  it('enforces the same turn limit for Decisions API and ordinary judge fallback', async () => {
    const endpointsConfig = config();
    endpointsConfig.roles!.judge = { primary: 'ep/jev-1', fallback: 'ep/main' };
    const { router, calls } = setup(() => failed(), { endpointsConfig });
    await expect(router.judge({ attemptBudget: limit(1), state: {}, questions: { ready: { kind: 'boolean', instruction: 'ready?' } } }))
      .rejects.toMatchObject({ code: 'ATTEMPT_BUDGET_EXHAUSTED' });
    expect(calls).toEqual(['jev-1']);
  });
});
