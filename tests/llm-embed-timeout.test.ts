import { afterEach, describe, expect, it, vi } from 'vitest';
import { TimeoutReason, timeoutOf } from '../src/engine/timeout.ts';
import type { EndpointConfig, EndpointsFileConfig } from '../src/plugins/llm-router/catalog.ts';
import { runEmbedRequest } from '../src/plugins/llm-router/embed.ts';

const endpoint: EndpointConfig = { id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' };
const endpointsConfig: EndpointsFileConfig = {
  endpoints: [endpoint],
  roles: { embed_text: { primary: 'ep/primary', fallback: 'ep/fallback' } },
  embedProfiles: {
    text: {
      id: 'test', modality: 'text', dim: 2, mrl: false, hotDim: 2, coldDim: 2,
      coldType: 'float', queryPrefix: '', docPrefix: '', maxTokens: 512,
    },
  },
};

function request(fetchImpl: typeof fetch, signal?: AbortSignal) {
  return runEmbedRequest({
    req: { texts: ['hello'], kind: 'query', ...(signal ? { signal } : {}) },
    endpointsConfig,
    findEndpoint: () => endpoint,
    fetchImpl,
    embedTimeoutMs: 20,
    retryCount: 2,
    retryBaseDelayMs: 0,
  });
}

afterEach(() => vi.useRealTimers());

describe('embedding stage deadlines', () => {
  it('interrupts non-cooperative attempts and advances directly to fallback', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      signals.push(init!.signal!);
      return new Promise<Response>(() => {});
    });
    const failed = expect(request(fetchImpl)).rejects.toThrow('Embedding request timed out after 20ms');
    await vi.advanceTimersByTimeAsync(40);
    await failed;
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(signals.every((signal) => timeoutOf(signal, 'EMBED_CALL')?.timeoutMs === 20)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves external cancellation without retry or fallback', async () => {
    vi.useFakeTimers();
    const upstream = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>(async () => new Promise<Response>(() => {}));
    const reason = new TimeoutReason('RECALL_EMBED', 10);
    const failed = expect(request(fetchImpl, upstream.signal)).rejects.toBe(reason);
    upstream.abort(reason);
    await failed;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('short-circuits pre-cancelled input before fetch', async () => {
    vi.useFakeTimers();
    const reason = new Error('stopped');
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(request(fetchImpl, AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('disposes successful attempt timers without aborting the completed request', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const fetchImpl: typeof fetch = async (_url, init) => {
      signal = init!.signal!;
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: [3, 4] }] }), {
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const result = await request(fetchImpl);
    expect(result.vectors[0]![0]).toBeCloseTo(0.6);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(50);
    expect(signal?.aborted).toBe(false);
  });
});
