import { describe, expect, it } from 'vitest';
import type { EndpointConfig } from '../src/plugins/llm-router/catalog.ts';
import type { EmbedProfile } from '../src/contracts.ts';
import type { EmbedRequest } from '../src/contracts.ts';
import { EmbedResponseError, runEmbedRequest } from '../src/plugins/llm-router/embed.ts';

/**
 * LLM-EMBED-STRICT：嵌入响应必须严格校验条数/维度/数值，且**绝不静默改写**
 * `profile.dim`。历史实现用 `syncProfileDim` 把维度改成上游实际返回的长度，
 * 结果已建表的 vec0 索引与后续查询向量悄悄错位，索引损坏但日志不报错。
 */

const PROFILE_DIM = 4;

function profile(overrides: Partial<EmbedProfile> = {}): EmbedProfile {
  return {
    id: 'strict-embed',
    modality: 'text',
    modelUid: 'ep/embed-4',
    dim: PROFILE_DIM,
    mrl: false,
    hotDim: PROFILE_DIM,
    coldDim: PROFILE_DIM,
    coldType: 'float',
    queryPrefix: '',
    docPrefix: '',
    maxTokens: 512,
    ...overrides,
  };
}

function endpoint(): EndpointConfig {
  return { id: 'ep', protocol: 'openai', baseUrl: 'https://mock.local/v1' };
}

async function embedWith(
  vectors: number[][],
  opts: { texts?: string[]; profile?: EmbedProfile; rawBody?: string; warnings?: unknown[] } = {},
): Promise<{ profile: EmbedProfile; vectors: Float32Array[]; warnings: unknown[] }> {
  const warnings: unknown[] = opts.warnings ?? [];
  // JSON 无法表达 NaN/Infinity（会被序列化成 null），需要原样构造响应体。
  const body = opts.rawBody ?? JSON.stringify({
    data: vectors.map((embedding, index) => ({ index, embedding })),
  });
  const fetchImpl = (async () =>
    new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  const req: EmbedRequest = { texts: opts.texts ?? ['hello'], kind: 'document' };
  const result = await runEmbedRequest({
    req,
    endpointsConfig: {
      endpoints: [endpoint()],
      embedProfiles: { text: opts.profile ?? profile() },
    },
    findEndpoint: () => endpoint(),
    fetchImpl,
    retryCount: 0,
    log: (message: string, detail?: unknown) => warnings.push({ message, detail }),
  });
  return { ...result, warnings };
}

describe('EMBED-STRICT: 上游向量响应严格校验', () => {
  it('条数与输入不一致 → 明确报错，不进入索引', async () => {
    const err = await embedWith([[1, 0, 0, 0]], { texts: ['a', 'b'] }).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(EmbedResponseError);
    expect((err as EmbedResponseError).code).toBe('count_mismatch');
    expect((err as Error).message).toMatch(/count mismatch/i);
  });

  it('维度与已配置/已建表维度不一致 → 报错且不改写 profile.dim', async () => {
    const warnings: unknown[] = [];
    const configured = profile({ dim: PROFILE_DIM, hotDim: PROFILE_DIM, coldDim: PROFILE_DIM });
    const err = await embedWith([[1, 0, 0]], { profile: configured, warnings }).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(EmbedResponseError);
    expect((err as EmbedResponseError).code).toBe('dim_mismatch');
    expect((err as Error).message).toContain(`expects ${PROFILE_DIM}`);
    // 档位对象没有被偷偷改成 3 维（调用方拿到的仍是原始配置）。
    expect(configured.dim).toBe(PROFILE_DIM);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('NaN / Infinity 向量 → 拒绝写入', async () => {
    const nonFinite = await embedWith([], {
      rawBody: '{"data":[{"index":0,"embedding":[1,1e999,0,0]}]}',
    }).catch((error: unknown) => error);
    expect((nonFinite as EmbedResponseError).code).toBe('invalid_value');
  });

  it('空向量 → 拒绝（不把 0 维写进 vec0）', async () => {
    const err = await embedWith([[]]).catch((error: unknown) => error);
    expect((err as EmbedResponseError).code).toBe('empty_vector');
  });

  it('合法响应保留配置档位（不再由实际长度反推 dim）', async () => {
    const result = await embedWith([[3, 4, 0, 0]]);
    expect(result.vectors).toHaveLength(1);
    expect(result.vectors[0]!.length).toBe(PROFILE_DIM);
    expect(result.profile.dim).toBe(PROFILE_DIM);
    expect(result.profile.hotDim).toBe(PROFILE_DIM);
    expect(result.profile.coldDim).toBe(PROFILE_DIM);
  });

  it('MRL 返回原始 dim 时按 hotDim 截断并重新 L2 归一化', async () => {
    const result = await embedWith([[3, 4, 0, 0]], {
      profile: profile({ dim: 4, hotDim: 2, coldDim: 2, mrl: true }),
    });
    expect(result.profile.dim).toBe(4);
    expect(result.profile.hotDim).toBe(2);
    expect(result.vectors[0]![0]).toBeCloseTo(0.6, 6);
    expect(result.vectors[0]![1]).toBeCloseTo(0.8, 6);
  });

  it('MRL 上游直接返回 hotDim 时同样放行，并保持热表维度', async () => {
    const result = await embedWith([[3, 4]], {
      profile: profile({ dim: 4, hotDim: 2, coldDim: 2, mrl: true }),
    });
    expect(result.vectors[0]).toHaveLength(2);
    expect(result.vectors[0]![0]).toBeCloseTo(0.6, 6);
    expect(result.vectors[0]![1]).toBeCloseTo(0.8, 6);
  });

  it('非 MRL 仍拒绝 hotDim 以外的错误维度', async () => {
    const err = await embedWith([[1, 0]], {
      profile: profile({ dim: 4, hotDim: 2, coldDim: 2, mrl: false }),
    }).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(EmbedResponseError);
    expect((err as EmbedResponseError).code).toBe('dim_mismatch');
  });
});
