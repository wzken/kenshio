import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { EmbedProfile } from '../src/contracts.ts';
import type { EndpointConfig } from '../src/plugins/llm-router/catalog.ts';
import {
  checkMultimodalEmbedCompatibility,
  formatMultimodalEmbedInput,
  resolveEmbedProfile,
  runEmbedRequest,
} from '../src/plugins/llm-router/embed.ts';

// 1x1 透明 PNG，用于验证本地 MediaVault 图片 + 配文走 EmbeddingGemma 2 多模态 embeddings 协议。
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

const GEMMA_DIM = 768;

function gemmaProfile(modality: 'text' | 'vision'): EmbedProfile {
  return {
    id: modality === 'text' ? 'endpoint-embeddinggemma' : 'endpoint-embeddinggemma-vision',
    modality,
    modelUid: 'local/embeddinggemma-2',
    dim: GEMMA_DIM,
    mrl: true,
    hotDim: 768,
    coldDim: 256,
    coldType: 'float',
    queryPrefix: 'task: search result | query: ',
    docPrefix: 'title: none | text: ',
    maxTokens: 2048,
  };
}

describe('EMBED-MULTIMODAL: EmbeddingGemma 2 图文同空间向量链路', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  it('同维时兼容判定为 ready，维度不一致或缺失视觉向量时拦截降级', () => {
    const text = gemmaProfile('text');
    const vision = gemmaProfile('vision');
    expect(checkMultimodalEmbedCompatibility(text, vision)).toEqual({
      compatible: true,
      reason: 'ready',
      textDim: 768,
      visionDim: 768,
    });
    expect(checkMultimodalEmbedCompatibility(text, { ...vision, dim: 1024 })).toEqual({
      compatible: false,
      reason: 'dimension_mismatch',
      textDim: 768,
      visionDim: 1024,
    });
    expect(checkMultimodalEmbedCompatibility(text, undefined).reason).toBe('missing_vision');
    expect(checkMultimodalEmbedCompatibility(undefined, vision).reason).toBe('missing_text');
  });

  it('未手工写 embedProfiles 时，embeddinggemma 默认推断 768 维 MRL 档位', () => {
    const resolved = resolveEmbedProfile({
      endpoints: [],
      roles: {
        embed_text: { primary: 'local/embeddinggemma-2' },
        embed_vision: { primary: 'local/embeddinggemma-2' },
      },
    }, 'vision');
    expect(resolved?.dim).toBe(768);
    expect(resolved?.mrl).toBe(true);
    expect(resolved?.docPrefix).toBe('title: none | text: ');
  });

  it('EmbeddingGemma 2 图像 + 配文混合输入走 OpenAI 多模态 { content: [image_url, text] } 且与文本查询同维', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-gemma-mm-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const blobsDir = path.join(tmpDir, 'media', 'blobs', 'aa');
    fs.mkdirSync(blobsDir, { recursive: true });
    const imgPath = path.join(blobsDir, 'a'.repeat(64) + '.png');
    fs.writeFileSync(imgPath, PNG_1X1);

    const capturedBodies: Array<Record<string, unknown>> = [];
    const endpoint: EndpointConfig = {
      id: 'local',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8080/v1',
    };
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      capturedBodies.push(parsed);
      const vec = new Array<number>(GEMMA_DIM).fill(0);
      vec[0] = 1;
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: vec }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const endpointsConfig = {
      endpoints: [endpoint],
      roles: {
        embed_text: { primary: 'local/embeddinggemma-2' },
        embed_vision: { primary: 'local/embeddinggemma-2' },
      },
      embedProfiles: {
        text: gemmaProfile('text'),
        vision: gemmaProfile('vision'),
      },
    };

    const docRes = await runEmbedRequest({
      req: {
        texts: [formatMultimodalEmbedInput({ imagePath: imgPath, text: '橘猫在窗边晒太阳' })],
        kind: 'document',
        modality: 'vision',
      },
      endpointsConfig,
      findEndpoint: () => endpoint,
      fetchImpl,
      allowedImageDirs: [path.join(tmpDir, 'media', 'blobs')],
      retryCount: 0,
    });

    const queryRes = await runEmbedRequest({
      req: {
        texts: ['晒太阳的橘猫'],
        kind: 'query',
        modality: 'text',
      },
      endpointsConfig,
      findEndpoint: () => endpoint,
      fetchImpl,
      allowedImageDirs: [path.join(tmpDir, 'media', 'blobs')],
      retryCount: 0,
    });

    expect(docRes.vectors[0]?.length).toBe(GEMMA_DIM);
    expect(queryRes.vectors[0]?.length).toBe(GEMMA_DIM);
    expect(capturedBodies).toHaveLength(2);

    const mmInput = (capturedBodies[0]?.input as Array<{ content: Array<{ type: string; text?: string; image_url?: { url: string } }> }>)[0];
    expect(mmInput?.content).toHaveLength(2);
    expect(mmInput?.content[0]?.type).toBe('image_url');
    expect(mmInput?.content[0]?.image_url?.url.startsWith('data:image/png;base64,')).toBe(true);
    expect(mmInput?.content[1]).toEqual({ type: 'text', text: 'title: none | text: 橘猫在窗边晒太阳' });
    expect(capturedBodies[0]?.dimensions).toBe(GEMMA_DIM);

    expect(capturedBodies[1]?.input).toEqual(['task: search result | query: 晒太阳的橘猫']);
  });
});
