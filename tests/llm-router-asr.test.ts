import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '../src/contracts.ts';
import * as llmRouterPlugin from '../src/plugins/llm-router.ts';
import type { EndpointsFileConfig } from '../src/plugins/llm-router.ts';

const WAV_BYTES = Uint8Array.from([
  ...Array.from(new TextEncoder().encode('RIFF')),
  0x24, 0x00, 0x00, 0x00,
  ...Array.from(new TextEncoder().encode('WAVEfmt ')),
  0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
]);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function asrEndpoints(overrides: Partial<EndpointsFileConfig> = {}): EndpointsFileConfig {
  return {
    // 127.0.0.1 显式自托管：ASR 只允许管理员配置的端点，不做公网-only 限制。
    endpoints: [{ id: 'local', protocol: 'openai', baseUrl: 'http://127.0.0.1:9999/v1', apiKey: 'sk-asr-test' }],
    roles: { asr: { primary: 'local/whisper-1' } },
    ...overrides,
  };
}

describe('llm-router ASR transcribe', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function createRouter(
    endpointsConfig: EndpointsFileConfig,
    options: {
      fetchImpl: typeof fetch;
      retryCount?: number;
      retryBaseDelayMs?: number;
      asrTimeoutMs?: number;
    },
  ): Promise<Context> {
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      endpointsConfig,
      fetchImpl: options.fetchImpl,
      retryCount: options.retryCount ?? 0,
      retryBaseDelayMs: options.retryBaseDelayMs ?? 0,
      ...(options.asrTimeoutMs !== undefined ? { asrTimeoutMs: options.asrTimeoutMs } : {}),
    });
    cleanups.push(() => ctx.root.fiber.dispose());
    return ctx;
  }

  it('builds OpenAI-compatible multipart with auth/model/language/prompt and parses JSON', async () => {
    const captured: Array<{ url: string; init: RequestInit }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      captured.push({ url: String(input), init: init ?? {} });
      return jsonResponse({ text: '  明天下午三点开会  ', language: 'zh', duration: 2.5 });
    };
    const ctx = await createRouter(asrEndpoints(), { fetchImpl: mockFetch });

    const result = await ctx.llm.transcribe({
      audio: WAV_BYTES,
      mimeType: 'audio/wav',
      language: 'zh',
      prompt: '会议纪要',
    });

    expect(result).toEqual({
      text: '明天下午三点开会',
      language: 'zh',
      durationSec: 2.5,
      model: 'local/whisper-1',
    });

    expect(captured).toHaveLength(1);
    const url = new URL(captured[0]!.url);
    expect(url.pathname).toBe('/v1/audio/transcriptions');
    const headers = new Headers(captured[0]!.init.headers as HeadersInit);
    expect(headers.get('authorization')).toBe('Bearer sk-asr-test');
    // multipart 的 boundary 必须由 fetch 生成，不能手写 Content-Type。
    expect(headers.get('content-type')).toBeNull();

    const form = captured[0]!.init.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get('model')).toBe('whisper-1');
    expect(form.get('language')).toBe('zh');
    expect(form.get('prompt')).toBe('会议纪要');
    const file = form.get('file') as File;
    expect(file.name).toMatch(/\.wav$/);
    expect(file.type).toBe('audio/wav');
    expect(file.size).toBe(WAV_BYTES.byteLength);
  });

  it('skips disabled ASR candidates before sending the audio, including explicit choices', async () => {
    const seen: FormDataEntryValue[] = [];
    const ctx = await createRouter(asrEndpoints({
      roles: { asr: { primary: 'local/primary', fallback: 'local/backup' } },
      overrides: { 'local/primary': { enabled: false }, 'local/explicit': { enabled: false } },
    }), { fetchImpl: async (_url, init) => {
      seen.push((init?.body as FormData).get('model')!);
      return jsonResponse({ text: '备用已转写' });
    } });
    const result = await ctx.llm.transcribe({ audio: WAV_BYTES, mimeType: 'audio/wav', model: 'local/explicit' });
    expect(result.model).toBe('local/backup');
    expect(seen).toEqual(['backup']);
  });

  it('throws a distinguishable AsrNotConfiguredError when roles.asr is absent (no chat fallback)', async () => {
    const ctx = await createRouter(
      {
        endpoints: [{ id: 'local', protocol: 'openai', baseUrl: 'https://mock.local/v1' }],
        roles: { chat: { primary: 'local/chat' } },
      },
      { fetchImpl: async () => jsonResponse({ text: 'should not be called' }) },
    );

    const err = await ctx.llm
      .transcribe({ audio: WAV_BYTES, mimeType: 'audio/wav' })
      .catch((error: unknown) => error);

    expect(err).toBeInstanceOf(llmRouterPlugin.AsrNotConfiguredError);
    expect((err as llmRouterPlugin.AsrNotConfiguredError).code).toBe(
      llmRouterPlugin.ASR_NOT_CONFIGURED_CODE,
    );
    expect(err).not.toBeInstanceOf(llmRouterPlugin.NoModelConfiguredError);
  });

  it('aborts a hanging transcription on timeoutMs and surfaces AsrTimeoutError', async () => {
    const mockFetch: typeof fetch = async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error('missing abort signal'));
          return;
        }
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
    const ctx = await createRouter(asrEndpoints(), { fetchImpl: mockFetch });

    const startedAt = Date.now();
    const err = await ctx.llm
      .transcribe({ audio: WAV_BYTES, mimeType: 'audio/wav', timeoutMs: 40 })
      .catch((error: unknown) => error);

    expect(err).toBeInstanceOf(llmRouterPlugin.AsrTimeoutError);
    expect((err as Error).message).toContain('超时');
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  it('retries retryable 5xx, then succeeds; 4xx is not retried', async () => {
    let calls = 0;
    const retrying: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) return new Response('upstream boom', { status: 500 });
      return jsonResponse({ text: 'retry-ok' });
    };
    const ctxRetry = await createRouter(asrEndpoints(), {
      fetchImpl: retrying,
      retryCount: 1,
      retryBaseDelayMs: 0,
    });
    await expect(ctxRetry.llm.transcribe({ audio: WAV_BYTES, mimeType: 'audio/wav' })).resolves.toMatchObject({
      text: 'retry-ok',
    });
    expect(calls).toBe(2);

    let badCalls = 0;
    const rejecting: typeof fetch = async () => {
      badCalls += 1;
      return new Response('unsupported audio encoding', { status: 400 });
    };
    const ctxBad = await createRouter(asrEndpoints(), {
      fetchImpl: rejecting,
      retryCount: 3,
      retryBaseDelayMs: 0,
    });
    const bad = await ctxBad.llm
      .transcribe({ audio: WAV_BYTES, mimeType: 'audio/wav' })
      .catch((error: unknown) => error);
    expect(bad).toBeInstanceOf(Error);
    expect((bad as { status?: number }).status).toBe(400);
    expect(badCalls).toBe(1);
  });
});
