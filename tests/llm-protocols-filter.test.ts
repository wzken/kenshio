import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type ChatRequest } from '../src/contracts.ts';
import { LlmRouterService } from '../src/plugins/llm-router.ts';
import { HttpStatusError, streamErrorCode, withStreamContext } from '../src/plugins/llm-router/openai-driver.ts';
import { classifyLlmError } from '../src/plugins/llm-router/routing.ts';

const request: ChatRequest = { task: 'chat', sessionId: 's', messages: [{ role: 'user', content: 'ping' }] };
const protocols = ['openai', 'gemini', 'anthropic', 'ollama'] as const;
const partial = {
  openai: { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1' }] } }] },
  gemini: { candidates: [{ content: { parts: [{ text: 'before', thought: true }] } }] },
  anthropic: { type: 'content_block_start', content_block: { type: 'tool_use', id: 't', name: 'tool' } },
  ollama: { message: { thinking: 'before' } },
};
const blocked = {
  openai: { choices: [{ delta: { refusal: 'declined' } }] },
  gemini: { candidates: [{ finishReason: 'SAFETY' }] },
  anthropic: { type: 'message_delta', delta: { stop_reason: 'refusal' } },
  ollama: { done: true, done_reason: 'content_filter' },
};
const blockedJson = {
  openai: { choices: [{ message: { refusal: 'declined', content: 'must not leak' } }] },
  gemini: { candidates: [{ finishReason: 'SPII', content: { parts: [{ text: 'must not leak' }] } }] },
  anthropic: { stop_reason: 'refusal', content: [{ type: 'text', text: 'must not leak' }] },
  ollama: { done_reason: 'content_filter', message: { content: 'must not leak' } },
};

describe('structured provider content refusals', () => {
  const contexts: Context[] = [];
  afterEach(async () => { for (const ctx of contexts.splice(0)) await ctx.root.fiber.dispose(); });

  function fixture(protocol: typeof protocols[number], respond: () => Response) {
    const ctx = new Context();
    contexts.push(ctx);
    const calls = vi.fn(respond);
    const router = new LlmRouterService(ctx, {
      retryCount: 2, retryBaseDelayMs: 0,
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol, baseUrl: 'https://mock.invalid', apiKey: 'private-credential' }],
        roles: { chat: { primary: 'ep/main', fallback: 'ep/backup' } },
      },
      fetchImpl: async () => calls(),
    });
    return { calls, router };
  }

  for (const protocol of protocols) {
    const stream = (...frames: unknown[]) => new Response(frames.map(frame =>
      `${protocol === 'ollama' ? '' : 'data: '}${JSON.stringify(frame)}\n\n`).join(''),
    { headers: { 'Content-Type': protocol === 'ollama' ? 'application/x-ndjson' : 'text/event-stream' } });

    it(`${protocol} stops before sending a rejected HTTP request to another candidate`, async () => {
      const { calls, router } = fixture(protocol, () => Response.json({ error: {
        code: 'content_filter', param: 'prompt', message: 'unsupported temperature: private-prompt',
      } }, { status: 400 }));
      const err: unknown = await router.chat(request).catch((error: unknown) => error);
      expect(err).toMatchObject({ status: 400, code: 'CONTENT_FILTER', filterStage: 'input', retryable: false });
      expect(classifyLlmError(err).disposition).toBe('stop');
      expect(JSON.stringify(err)).not.toContain('private-prompt');
      expect(JSON.stringify(err)).not.toContain('private-credential');
      expect(calls).toHaveBeenCalledTimes(1);
    });

    it(`${protocol} rejects JSON before forwarding blocked text even when streaming was requested`, async () => {
      const { calls, router } = fixture(protocol, () => Response.json(blockedJson[protocol]));
      const onDelta = vi.fn();
      for (const withDelta of [false, true]) {
        await expect(router.chat({ ...request, ...(withDelta ? { onDelta } : {}) })).rejects.toMatchObject({
          code: 'CONTENT_FILTER', filterStage: 'output', retryable: false, sawEffectiveFrame: true,
        });
      }
      expect(onDelta).not.toHaveBeenCalled();
      expect(calls).toHaveBeenCalledTimes(2);
    });

    it(`${protocol} stops on the first refusal and retains prior tool/reasoning frames`, async () => {
      for (const prior of [false, true]) {
        const { calls, router } = fixture(protocol, () => stream(...(prior ? [partial[protocol]] : []),
          blocked[protocol], { error: { message: 'server unavailable' } }));
        await expect(router.chat({ ...request, onDelta: vi.fn() })).rejects.toMatchObject({
          code: 'CONTENT_FILTER', filterStage: 'output', sawEffectiveFrame: prior, retryable: false,
        });
        expect(calls).toHaveBeenCalledTimes(1);
      }
    });

    it(`${protocol} recognizes structured errors in successful JSON and stream envelopes`, async () => {
      const frame = { type: 'error', error: { code: 'content_policy_violation', message: 'rate limit' } };
      for (const response of [() => stream(frame), () => Response.json(frame)]) {
        const { calls, router } = fixture(protocol, response);
        await expect(router.chat({ ...request, onDelta: vi.fn() })).rejects.toMatchObject({
          code: 'CONTENT_FILTER', filterStage: 'unknown', sawEffectiveFrame: false,
        });
        expect(calls).toHaveBeenCalledTimes(1);
      }
    });
  }

  it('uses protocol metadata, not HTTP status, error prose, safety settings or generated text', async () => {
    const body = JSON.stringify({ error: { message: 'blocked: safety refused content_filter' } });
    expect(new HttpStatusError(400, body).code).toBe('INVALID_REQUEST');
    for (const status of [401, 403]) expect(new HttpStatusError(status, body).code).toBe('AUTH');
    expect(streamErrorCode('connection refused: IP blocked')).toBe('SERVER');
    const text = '抱歉，我不能回答。safety blocked: content_filter';
    const { calls, router } = fixture('openai', () => Response.json({
      choices: [{ message: { content: text, refusal: null }, finish_reason: 'stop',
        content_filter_results: { violence: { filtered: false } } }],
    }));
    await expect(router.chat(request)).resolves.toMatchObject({ text });
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it('gives explicit inner policy codes priority over auth and preserves stage when adding stream context', () => {
    const err = new HttpStatusError(403, JSON.stringify({ error: {
      code: 'invalid_request_error', innererror: { code: 'ResponsibleAIPolicyViolation' },
    } }));
    expect(withStreamContext(err, true)).toMatchObject({ code: 'CONTENT_FILTER', filterStage: 'input', sawEffectiveFrame: true });
  });

  it.each([200, 403])('stops ASR, embedding and Decisions fallback on a structured rejection (HTTP %i)', async status => {
    const ctx = new Context();
    contexts.push(ctx);
    const calls = vi.fn(async () => Response.json({ error: { code: 'content_filter', param: 'input' } }, { status }));
    const router = new LlmRouterService(ctx, {
      endpointsConfig: {
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://fixture.invalid' }],
        roles: {
          judge: { primary: 'ep/jev-1', fallback: 'ep/backup' },
          embed_text: { primary: 'ep/vector', fallback: 'ep/backup-vector' },
          asr: { primary: 'ep/audio', fallback: 'ep/backup-audio' },
        },
      },
      retryCount: 2, retryBaseDelayMs: 0, fetchImpl: calls,
    });
    const expected = { code: 'CONTENT_FILTER', filterStage: 'input' };
    await expect(router.judge({ state: {}, questions: { ready: { kind: 'boolean', instruction: 'ready?' } } })).rejects.toMatchObject(expected);
    await expect(router.embed({ kind: 'query', texts: ['hi'] })).rejects.toMatchObject(expected);
    await expect(router.transcribe({ audio: Uint8Array.of(1, 2, 3), mimeType: 'audio/wav' })).rejects.toMatchObject(expected);
    expect(calls).toHaveBeenCalledTimes(3);
  });
});
