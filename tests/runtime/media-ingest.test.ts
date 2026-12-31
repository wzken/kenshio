import { describe, expect, it, vi } from 'vitest';
import type {
  MediaAsset,
  MediaEnrichOptions,
  MediaEnrichOutcome,
  MediaEnricherInput,
  MediaPutInput,
  MediaVault,
  UnifiedImpulse,
  Visibility,
} from '../../src/contracts.ts';
import {
  createAsrEnricher,
  createInboundEnricher,
  createVisionEnricher,
} from '../../src/runtime/media-ingest.ts';

/**
 * MEDIA-INGEST：入站多附件富化 + Vision 超时降级。
 * - 一条消息最多富化 4 个附件，每个独立 try/catch，聚合文本用 '\n' 拼接；
 * - vision 自己兜超时（默认 20s），超时只降级成可读中文 warn，绝不冒泡打断主链。
 */

const PUBLIC_BASE = 'http://93.184.216.34';
const SCOPE = 'qq:group:100';

function png(tag: number): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, tag]);
}

function wav(tag: number): Uint8Array {
  const bytes = new Uint8Array(17);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  bytes.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  bytes[16] = tag;
  return bytes;
}

function impulse(id = 'impulse-1'): UnifiedImpulse {
  return {
    id,
    kind: 'message',
    scopeKey: SCOPE as UnifiedImpulse['scopeKey'],
    chatType: 'group',
    network: 'qq',
    text: '看这个',
    receivedAt: Date.UTC(2026, 0, 1, 12, 0, 0),
  };
}

interface Route {
  bytes: Uint8Array;
  mime: string;
}

function fakeFetch(routes: Record<string, Route>): typeof fetch {
  return (async (input: unknown) => {
    const route = routes[String(input)];
    if (!route) {
      return {
        ok: false,
        status: 404,
        headers: new Headers(),
        arrayBuffer: async () => new ArrayBuffer(0),
      } as unknown as Response;
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': route.mime }),
      arrayBuffer: async () => Uint8Array.from(route.bytes).buffer,
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

interface FakeVaultOptions {
  /** 返回富化文本；抛错时由入站富化降级。 */
  enrich?: (asset: MediaAsset, kind: 'vision' | 'asr') => Promise<string | undefined>;
}

function createFakeVault(options: FakeVaultOptions = {}) {
  const puts: MediaPutInput[] = [];
  const putAssets: MediaAsset[] = [];
  const enrichCalls: Array<{ sha256: string; kind: 'vision' | 'asr' }> = [];
  const touchCalls: string[] = [];
  const blobs = new Map<string, Uint8Array>();
  const assets = new Map<string, MediaAsset>();
  let counter = 0;

  const vault = {
    async put(input: MediaPutInput): Promise<MediaAsset> {
      counter += 1;
      const asset: MediaAsset = {
        sha256: String(counter).padStart(64, 'a'),
        ext: input.ext ?? 'png',
        mime: input.mime ?? 'application/octet-stream',
        kind:
          input.role === 'file' || input.ext === 'txt'
            ? 'file'
            : input.ext === 'wav'
              ? 'audio'
              : 'image',
        bytes: input.data.byteLength,
        role: input.role ?? 'ephemeral',
        scopeKey: input.scopeKey,
        visibility: input.visibility,
        reviewStatus: 'approved',
        moodTags: [],
        createdAt: Date.now(),
      };
      assets.set(asset.sha256, asset);
      blobs.set(asset.sha256, Uint8Array.from(input.data));
      puts.push(input);
      putAssets.push(asset);
      return asset;
    },
    async enrich(input: MediaEnrichOptions): Promise<MediaEnrichOutcome> {
      const asset = assets.get(input.sha256);
      if (!asset) throw new Error('asset not found');
      enrichCalls.push({ sha256: input.sha256, kind: input.kind });
      const enrichedText = await options.enrich?.(asset, input.kind);
      const updated: MediaAsset = enrichedText ? { ...asset, enrichedText } : asset;
      assets.set(input.sha256, updated);
      return { asset: updated, cached: false, tokens: 1 };
    },
    touch(sha256: string): void {
      touchCalls.push(sha256);
    },
    readBlob(asset: MediaAsset): Promise<Uint8Array> {
      return Promise.resolve(blobs.get(asset.sha256) ?? new Uint8Array());
    },
  };

  return {
    vault: vault as unknown as MediaVault,
    puts,
    putAssets,
    enrichCalls,
    touchCalls,
  };
}

function createLog() {
  const calls: Array<{ message: string; error?: unknown }> = [];
  return {
    calls,
    log: {
      warn(message: string, error?: unknown): void {
        calls.push({ message, ...(error === undefined ? {} : { error }) });
      },
    },
  };
}

function ingester(
  vault: MediaVault,
  fetchImpl: typeof fetch,
  log: { warn(message: string, error?: unknown): void },
  overrides: { maxImageBytes?: number; maxAudioBytes?: number } = {},
) {
  return createInboundEnricher({
    media: vault,
    fetchImpl,
    log,
    timeoutMs: 5_000,
    ...overrides,
  });
}

const VISIBILITY: Visibility = 'group_shared';

describe('MEDIA-INGEST 多附件富化', () => {
  it('MEDIA-INGEST-01: 一条消息的两张图都被落库并聚合成 enrichedText', async () => {
    const { vault, puts, putAssets, enrichCalls } = createFakeVault({
      enrich: async (asset) => (asset.sha256.endsWith('1') ? '第一张：一只橘猫' : '第二张：一杯咖啡'),
    });
    const fetchImpl = fakeFetch({
      [`${PUBLIC_BASE}/cat.png`]: { bytes: png(1), mime: 'image/png' },
      [`${PUBLIC_BASE}/coffee.png`]: { bytes: png(2), mime: 'image/png' },
    });
    const { log, calls } = createLog();

    const result = await ingester(vault, fetchImpl, log).ingest({
      images: [{ url: `${PUBLIC_BASE}/cat.png` }, { url: `${PUBLIC_BASE}/coffee.png` }],
      impulse: impulse(),
      visibility: VISIBILITY,
    });

    expect(puts).toHaveLength(2);
    expect(puts.map((put) => put.ext)).toEqual(['png', 'png']);
    expect(enrichCalls).toHaveLength(2);
    expect(result.results[0]?.sha256).toBe(putAssets[0]!.sha256);
    expect(result.results[0]?.kind).toBe('vision');
    expect(result.results).toHaveLength(2);
    expect(result.results?.map((item) => item.sha256)).toEqual(putAssets.map((asset) => asset.sha256));
    expect(result.enrichedText).toBe('第一张：一只橘猫\n第二张：一杯咖啡');
    expect(calls.some((call) => call.message.includes('失败'))).toBe(false);
  });

  it('MEDIA-INGEST-02: 超过 4 个附件只处理前 4 个，其余记一条 warn 跳过', async () => {
    const { vault, puts } = createFakeVault({ enrich: async () => undefined });
    const routes: Record<string, Route> = {};
    const images = Array.from({ length: 6 }, (_, index) => {
      const url = `${PUBLIC_BASE}/img-${index}.png`;
      routes[url] = { bytes: png(index), mime: 'image/png' };
      return { url };
    });
    const { log, calls } = createLog();

    const result = await ingester(vault, fakeFetch(routes), log).ingest({
      images,
      impulse: impulse(),
      visibility: VISIBILITY,
    });

    expect(puts).toHaveLength(4);
    expect(result.results).toHaveLength(4);
    const skipped = calls.filter((call) => call.message.includes('附件过多'));
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.message).toContain('已跳过 2 个');
  });

  it('MEDIA-INGEST-03: 单个附件富化失败只 warn，其它附件继续且结果仍返回', async () => {
    const { vault, puts } = createFakeVault({
      enrich: async (asset) => {
        if (asset.sha256.endsWith('1')) throw new Error('vision upstream 500');
        return '第二张：一张封面';
      },
    });
    const fetchImpl = fakeFetch({
      [`${PUBLIC_BASE}/bad.png`]: { bytes: png(11), mime: 'image/png' },
      [`${PUBLIC_BASE}/good.png`]: { bytes: png(12), mime: 'image/png' },
    });
    const { log, calls } = createLog();

    const result = await ingester(vault, fetchImpl, log).ingest({
      images: [{ url: `${PUBLIC_BASE}/bad.png` }, { url: `${PUBLIC_BASE}/good.png` }],
      impulse: impulse(),
      visibility: VISIBILITY,
    });

    expect(puts).toHaveLength(2);
    expect(result.results).toHaveLength(2);
    expect(result.enrichedText).toBe('第二张：一张封面');
    expect(calls.some((call) => call.message.includes('富化失败'))).toBe(true);
  });

  it('MEDIA-INGEST-04: 完全相同的富化文本只保留一份', async () => {
    const { vault } = createFakeVault({ enrich: async () => '同一张表情包：猫猫疑惑' });
    const fetchImpl = fakeFetch({
      [`${PUBLIC_BASE}/a.png`]: { bytes: png(21), mime: 'image/png' },
      [`${PUBLIC_BASE}/b.png`]: { bytes: png(22), mime: 'image/png' },
    });
    const { log } = createLog();

    const result = await ingester(vault, fetchImpl, log).ingest({
      images: [{ url: `${PUBLIC_BASE}/a.png` }, { url: `${PUBLIC_BASE}/b.png` }],
      impulse: impulse(),
      visibility: VISIBILITY,
    });

    expect(result.results).toHaveLength(2);
    expect(result.enrichedText).toBe('同一张表情包：猫猫疑惑');
  });

  it('MEDIA-INGEST-05: 超过图片体积上限的附件跳过且不落库', async () => {
    const { vault, puts } = createFakeVault({ enrich: async () => '不应出现' });
    const fetchImpl = fakeFetch({
      [`${PUBLIC_BASE}/huge.png`]: { bytes: png(31), mime: 'image/png' },
    });
    const { log, calls } = createLog();

    const result = await ingester(vault, fetchImpl, log, { maxImageBytes: 4 }).ingest({
      images: [{ url: `${PUBLIC_BASE}/huge.png` }],
      impulse: impulse(),
      visibility: VISIBILITY,
    });

    expect(puts).toHaveLength(0);
    expect(result).toEqual({ results: [] });
    expect(calls.some((call) => call.message.includes('超过上限'))).toBe(true);
  });
});

describe('MEDIA-INGEST ASR 降级', () => {
  it('MEDIA-INGEST-06: ASR 未配置时多条语音只 warn 一次，资产仍落库', async () => {
    const { vault, puts } = createFakeVault({
      enrich: async () => {
        throw Object.assign(new Error('ASR 未配置'), {
          code: 'ERR_LLM_ASR_NOT_CONFIGURED',
          name: 'AsrNotConfiguredError',
        });
      },
    });
    const fetchImpl = fakeFetch({
      [`${PUBLIC_BASE}/a.wav`]: { bytes: wav(1), mime: 'audio/wav' },
      [`${PUBLIC_BASE}/b.wav`]: { bytes: wav(2), mime: 'audio/wav' },
    });
    const { log, calls } = createLog();

    const result = await ingester(vault, fetchImpl, log).ingest({
      audios: [{ url: `${PUBLIC_BASE}/a.wav` }, { url: `${PUBLIC_BASE}/b.wav` }],
      impulse: impulse(),
      visibility: VISIBILITY,
    });

    expect(puts).toHaveLength(2);
    expect(puts.map((put) => put.ext)).toEqual(['wav', 'wav']);
    expect(result.results).toHaveLength(2);
    expect(result.enrichedText).toBeUndefined();
    expect(calls.filter((call) => call.message.includes('ASR 未配置'))).toHaveLength(1);
  });

  it('MEDIA-INGEST-07: AMR 只存不转写，不把不支持的编码丢给 ASR', async () => {
    const { vault, puts, enrichCalls } = createFakeVault();
    const amr = new Uint8Array([0x23, 0x21, 0x41, 0x4d, 0x52, 0x0a, 0x01]);
    const { log, calls } = createLog();

    const result = await ingester(vault, fakeFetch({}), log).ingest({
      audios: [{ data: amr }],
      impulse: impulse(),
      visibility: VISIBILITY,
    });

    expect(puts).toHaveLength(1);
    expect(puts[0]!.ext).toBe('amr');
    expect(enrichCalls).toHaveLength(0);
    expect(result.results[0]?.sha256).toBeTruthy();
    expect(result.results[0]?.kind).toBe('asr');
    expect(calls.some((call) => call.message.includes('不受上游 ASR 支持'))).toBe(true);
  });
});

describe('MEDIA-INGEST Vision 超时', () => {
  function hangingLlm() {
    const signals: Array<AbortSignal | undefined> = [];
    return {
      signals,
      llm: {
        chat: (req: { signal?: AbortSignal }): Promise<{ text: string }> => {
          signals.push(req.signal);
          return new Promise<{ text: string }>((_resolve, reject) => {
            req.signal?.addEventListener(
              'abort',
              () => reject(req.signal?.reason instanceof Error ? req.signal.reason : new Error('aborted')),
              { once: true },
            );
          });
        },
      },
    };
  }

  const asset: MediaAsset = {
    sha256: 'a'.repeat(64),
    ext: 'png',
    mime: 'image/png',
    kind: 'image',
    bytes: 9,
    role: 'ephemeral',
    scopeKey: SCOPE as MediaAsset['scopeKey'],
    visibility: 'group_shared',
    reviewStatus: 'approved',
    moodTags: [],
    createdAt: 0,
  };

  it('MEDIA-INGEST-08: Vision 超时抛可读中文错误，并确实 abort 了上游', async () => {
    const { llm, signals } = hangingLlm();
    const enricher = createVisionEnricher(() => llm, { timeoutMs: 30 });
    const input: MediaEnricherInput = { asset, data: png(41) };

    await expect(enricher(input)).rejects.toThrow(/视觉描述超时（30ms）/);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
  });

  it.each(['vision', 'asr'] as const)('forwards caller cancellation to %s and stops waiting for its result', async (kind) => {
    const caller = new AbortController();
    const modelResult = Promise.withResolvers<{ text: string; model: string }>();
    const model = vi.fn((_request: { signal?: AbortSignal }) => modelResult.promise);
    const run = kind === 'vision'
      ? createVisionEnricher(() => ({ chat: model }))
      : createAsrEnricher(() => ({ transcribe: model }));
    const data = kind === 'vision' ? png(43) : wav(43);
    const result = run({ asset, data, signal: caller.signal });
    const modelSignal = model.mock.calls[0]?.[0].signal;
    expect(modelSignal?.aborted).toBe(false);
    const reason = new Error('caller requested cancellation');
    caller.abort(reason);
    await expect(result).rejects.toBe(reason);
    expect(modelSignal?.reason).toBe(reason);
    modelResult.resolve({ text: 'late result', model: 'test-model' });
  });

  it('MEDIA-INGEST-09: 入站富化吞掉 Vision 超时，只 warn 不打断主链', async () => {
    const { llm } = hangingLlm();
    const vision = createVisionEnricher(() => llm, { timeoutMs: 30 });
    const { vault, puts } = createFakeVault({
      enrich: async (target) => {
        const outcome = await vision({ asset: target, data: png(42) });
        return outcome.caption;
      },
    });
    const { log, calls } = createLog();

    const result = await ingester(
      vault,
      fakeFetch({ [`${PUBLIC_BASE}/slow.png`]: { bytes: png(43), mime: 'image/png' } }),
      log,
    ).ingest({
      images: [{ url: `${PUBLIC_BASE}/slow.png` }],
      impulse: impulse(),
      visibility: VISIBILITY,
    });

    expect(puts).toHaveLength(1);
    expect(result.results[0]?.sha256).toBeTruthy();
    expect(result.enrichedText).toBeUndefined();
    const failure = calls.find((call) => call.message.includes('富化失败'));
    expect(failure).toBeDefined();
    expect(String((failure!.error as Error | undefined)?.message)).toContain('视觉描述超时');
    // 不写空串：ASR/Vision 失败都不得产生 enriched_text。
    expect(calls.some((call) => call.message.includes('ASR'))).toBe(false);
  });

  it('关闭入包后，协议标记的表情仍作为普通图片交给 Vision', async () => {
    const { vault, puts } = createFakeVault({ enrich: async () => '一只猫' });
    const result = await ingester(
      { ...vault, autoIntakeMemes: false },
      fakeFetch({ [`${PUBLIC_BASE}/meme.png`]: { bytes: png(45), mime: 'image/png' } }),
      createLog().log,
    ).ingest({
      images: [{ url: `${PUBLIC_BASE}/meme.png`, isAnimatedMeme: true, sourceKind: 'qq_meme' }],
      impulse: impulse(), visibility: VISIBILITY,
    });
    expect(puts[0]?.role).toBe('ephemeral');
    expect(result.enrichedText).toContain('一只猫');
  });

  it('MEDIA-INGEST-10: 动画表情线索先以 meme 入库，即使 Vision 未配置也保留', async () => {
    const { vault, puts } = createFakeVault({
      enrich: async () => { throw new Error('Vision 未配置'); },
    });
    const { log } = createLog();
    const result = await ingester(
      vault,
      fakeFetch({ [`${PUBLIC_BASE}/meme.gif`]: { bytes: png(44), mime: 'image/png' } }),
      log,
    ).ingest({
      images: [{ url: `${PUBLIC_BASE}/meme.gif`, isAnimatedMeme: true, sourceKind: 'qq_meme' }],
      impulse: impulse(),
      visibility: VISIBILITY,
    });

    expect(puts).toHaveLength(1);
    expect(puts[0]!.role).toBe('meme');
    expect(puts[0]!.isAnimatedMeme).toBe(true);
    expect(result.results[0]?.sha256).toBeTruthy();
    expect(result.enrichedText).toBeUndefined();
  });
});

describe('P3.4 媒体预算、并发与通用文件', () => {
  it('MEDIA-INGEST-P34: 通用文件以 role=file 落库并生成 [文件 #assetId name (size)] 标签', async () => {
    const { vault, puts } = createFakeVault();
    const { log } = createLog();
    const result = await ingester(vault, fakeFetch({}), log).ingest({
      files: [{ name: 'notes.txt', data: new TextEncoder().encode('hello'), mime: 'text/plain' }],
      impulse: impulse(),
      visibility: VISIBILITY,
    });
    expect(puts).toHaveLength(1);
    expect(puts[0]!.role).toBe('file');
    expect(puts[0]!.caption).toBe('notes.txt');
    expect(result.results?.[0]?.kind).toBe('file');
    expect(result.enrichedText).toMatch(/^\[文件 #[a-f0-9]{64} notes\.txt \(5 B\)\]$/);
  });

  it('MEDIA-INGEST-P34: QQ 语音 ASR 未配置时走 fetch_ptt_text 兜底', async () => {
    const { vault, puts } = createFakeVault({
      enrich: async () => {
        throw Object.assign(new Error('ASR 未配置'), {
          code: 'ERR_LLM_ASR_NOT_CONFIGURED',
          name: 'AsrNotConfiguredError',
        });
      },
    });
    const { log } = createLog();
    const fetchVoiceTranscript = async () => '兜底转写文本';
    const result = await createInboundEnricher({
      media: vault,
      fetchImpl: fakeFetch({
        [`${PUBLIC_BASE}/voice.wav`]: { bytes: wav(7), mime: 'audio/wav' },
      }),
      fetchVoiceTranscript,
      log,
    }).ingest({
      audios: [{ url: `${PUBLIC_BASE}/voice.wav` }],
      impulse: impulse(),
      visibility: VISIBILITY,
    });
    expect(puts).toHaveLength(1);
    expect(result.enrichedText).toBe('[语音转写] 兜底转写文本');
    expect(result.results?.[0]?.kind).toBe('asr');
  });

  it('MEDIA-INGEST-P34: 25s 总预算到点后放弃非协作下载，绝不无限等待', async () => {
    vi.useFakeTimers();
    try {
      const { vault } = createFakeVault();
      const { log, calls } = createLog();
      const hangingFetch = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
      const pending = createInboundEnricher({
        media: vault,
        fetchImpl: hangingFetch,
        budgetMs: 25,
        concurrency: 2,
        log,
      }).ingest({
        images: Array.from({ length: 4 }, (_, index) => ({
          url: `${PUBLIC_BASE}/hang-${index}.png`,
        })),
        impulse: impulse(),
        visibility: VISIBILITY,
      });
      await vi.advanceTimersByTimeAsync(25);
      const result = await pending;
      expect(result).toEqual({ results: [] });
      expect(calls.some((call) => call.message.includes('总预算'))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
