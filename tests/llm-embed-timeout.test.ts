import { afterEach, describe, expect, it, vi } from 'vitest';
import { TimeoutReason, timeoutOf } from '../src/engine/timeout.ts';
import type { EndpointConfig, EndpointsFileConfig } from '../src/plugins/llm-router/catalog.ts';
import { resolveEmbedProfile, runEmbedRequest } from '../src/plugins/llm-router/embed.ts';
import { forallAsync } from './helpers/property.ts';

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
  it('distinguishes the configured model from the model that produced fallback vectors', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => new Promise<Response>(() => {}))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ index: 0, embedding: [3, 4] }] }), {
        headers: { 'Content-Type': 'application/json' },
      }));

    expect(resolveEmbedProfile(endpointsConfig)?.modelUid).toBe('ep/primary');
    const pending = request(fetchImpl);
    await vi.advanceTimersByTimeAsync(20);
    expect((await pending).profile.modelUid).toBe('ep/fallback');
  });

  it('keeps endpoint identity in inferred profiles for same-name models', () => {
    const config: EndpointsFileConfig = {
      endpoints: [],
      roles: { embed_text: { primary: 'first/text-embedding-3-small' } },
    };

    expect(resolveEmbedProfile(config)).toMatchObject({ modelUid: 'first/text-embedding-3-small' });
    config.roles = { embed_text: { primary: 'second/text-embedding-3-small' } };
    expect(resolveEmbedProfile(config)).toMatchObject({ modelUid: 'second/text-embedding-3-small' });
  });

  it('reports the endpoint that produced embeddings when two endpoints use the same model name', async () => {
    await forallAsync('embedding producer identity across fallback', (rng) => ({
      model: rng.string('abcdef0123456789', 1, 16),
      suffix: rng.string('abcdef0123456789', 1, 8),
      primaryFails: rng.bool(),
    }), async ({ model, suffix, primaryFails }) => {
      const endpoints = ['primary', 'fallback'].map((role): EndpointConfig => ({
        id: `${role}-${suffix}`, protocol: 'openai', baseUrl: `https://${role}-${suffix}.example.com/v1`,
      }));
      const [primary, fallback] = endpoints;
      const config: EndpointsFileConfig = {
        ...endpointsConfig,
        endpoints,
        roles: { embed_text: { primary: `${primary!.id}/${model}`, fallback: `${fallback!.id}/${model}` } },
      };
      const attempts: Array<{ host: string; model: string }> = [];
      const fetchImpl: typeof fetch = async (url, init) => {
        const host = new URL(String(url)).hostname;
        const body = JSON.parse(String(init?.body)) as { model: string };
        attempts.push({ host, model: body.model });
        if (primaryFails && host.startsWith('primary-')) return Response.json({}, { status: 503 });
        return Response.json({ data: [{ index: 0, embedding: [3, 4] }] });
      };
      const result = await runEmbedRequest({
        req: { texts: ['hello'], kind: 'query' }, endpointsConfig: config,
        findEndpoint: (id) => endpoints.find((item) => item.id === id), fetchImpl, retryCount: 0,
      });
      expect(resolveEmbedProfile(config)?.modelUid).toBe(`${primary!.id}/${model}`);
      expect(result.profile.modelUid).toBe(`${(primaryFails ? fallback : primary)!.id}/${model}`);
      const attempted = primaryFails ? endpoints : [primary!];
      expect(attempts).toEqual(attempted.map(({ id }) => ({ host: `${id}.example.com`, model })));
    }, { runs: 32 });
  });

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
