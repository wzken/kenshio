import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context, EmbedProfile, EmbedResult, WebuiService } from '../src/contracts.ts';
import { openLedgerDb } from './ledger/ledger-test-utils.ts';
import { readVectorIndexMarker } from '../src/ledger/indexes.ts';
import { startEmbeddingBackfill } from '../src/ledger/embedding-backfill.ts';
import { registerModelApi } from '../src/plugins/llm-router/webui-routes.ts';

interface CapturedResponse {
  status: number;
  body: string;
  headersSent: boolean;
  writableEnded: boolean;
  writeHead: (status: number) => void;
  end: (chunk?: string) => void;
}

function captureResponse(): CapturedResponse {
  return {
    status: 0,
    body: '',
    headersSent: false,
    writableEnded: false,
    writeHead(status: number) {
      this.status = status;
      this.headersSent = true;
    },
    end(chunk?: string) {
      this.body = chunk ?? '';
      this.writableEnded = true;
    },
  };
}

describe('POST /api/models/embedding/rebuild', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  function setup() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-embed-rebuild-'));
    const db = openLedgerDb();
    cleanups.push(() => {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const profile = {
      id: 'embed-text',
      modality: 'text',
      modelUid: 'local/embedding-test',
      dim: 8,
      hotDim: 6,
      coldDim: 6,
      coldType: 'float',
      docPrefix: '',
      queryPrefix: '',
      maxTokens: 8192,
      mrl: true,
    } as EmbedProfile;
    const vector = new Float32Array([1, 0, 0, 0, 0, 0]);
    const embed = vi.fn(async (): Promise<EmbedResult> => ({
      vectors: [vector],
      profile,
    }));
    const llm = { embed, embedProfile: vi.fn(() => profile), chat: vi.fn(), reloadConfig: vi.fn() };
    const backfill = startEmbeddingBackfill({ db, embed: async () => [], intervalMs: 60_000 });
    cleanups.push(() => backfill.stop());
    const routes = new Map<string, Parameters<WebuiService['registerRoute']>[3]>();
    const ctx = {
      get: (key: string) => {
        if (key === 'embeddingBackfill') return backfill;
        return undefined;
      },
      webui: {
        registerRoute(_owner: string, method: string, path: string, handler: Parameters<WebuiService['registerRoute']>[3]) {
          routes.set(`${method} ${path}`, handler);
        },
      },
    } as unknown as Context;
    registerModelApi(ctx, dataDir, llm);
    return { db, profile, llm, embed, rebuild: async () => {
      const res = captureResponse();
      await routes.get('POST /api/models/embedding/rebuild')!({}, res);
      return res;
    } };
  }

  it('校验实测向量后按档位的 hotDim 建立热/冷索引', async () => {
    const { db, embed, rebuild } = setup();
    const res = await rebuild();

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as {
      ok: boolean;
      dimension: number;
      modelId: string;
      profile: EmbedProfile;
      index: { available: boolean; dimension: number };
      backfill: { running: boolean };
    };
    expect(embed).toHaveBeenCalledTimes(1);
    expect(body).toMatchObject({
      ok: true,
      dimension: 6,
      modelId: 'local/embedding-test',
      profile: { modelUid: 'local/embedding-test' },
      index: { available: true, dimension: 6 },
    });
    expect(readVectorIndexMarker(db)).toMatchObject({
      dimension: 6,
      modelId: 'local/embedding-test',
      type: 'float',
    });
    const generation = readVectorIndexMarker(db)?.generation;
    const repeated = await rebuild();
    expect(repeated.status).toBe(200);
    expect(JSON.parse(repeated.body)).toMatchObject({ index: { rebuilt: true } });
    expect(readVectorIndexMarker(db)?.generation).not.toBe(generation);
  });

  it('keeps the current index when the active model changes during a probe and serializes a second probe', async () => {
    const { db, llm, embed, profile, rebuild } = setup();
    expect((await rebuild()).status).toBe(200);
    const baseline = readVectorIndexMarker(db);
    const started = Promise.withResolvers<void>();
    const firstProbe = Promise.withResolvers<EmbedResult>();
    const secondProbe = Promise.withResolvers<EmbedResult>();
    const secondStarted = Promise.withResolvers<void>();
    embed.mockImplementationOnce(() => {
      started.resolve();
      return firstProbe.promise;
    }).mockImplementationOnce(() => {
      secondStarted.resolve();
      return secondProbe.promise;
    });
    const first = rebuild();
    await started.promise;
    const changed = { ...profile, modelUid: 'local/new' };
    llm.embedProfile.mockReturnValue(changed);
    const second = rebuild();
    await Promise.resolve();
    expect(embed).toHaveBeenCalledTimes(2);
    firstProbe.resolve({ profile, vectors: [new Float32Array(6)] });
    expect((await first).status).toBe(409);
    await secondStarted.promise;
    expect(readVectorIndexMarker(db)).toEqual(baseline);
    secondProbe.resolve({ profile: changed, vectors: [new Float32Array(6)] });
    expect((await second).status).toBe(200);
    expect(readVectorIndexMarker(db)?.modelId).toBe(changed.modelUid);
  });

  it('rejects fallback model vectors and vectors at the raw dimension', async () => {
    const { db, embed, profile, rebuild } = setup();
    embed.mockResolvedValueOnce({ profile: { ...profile, modelUid: 'fallback/embed' }, vectors: [new Float32Array(6)] });
    expect((await rebuild()).status).toBe(502);
    embed.mockResolvedValueOnce({ profile, vectors: [new Float32Array(8)] });
    expect((await rebuild()).status).toBe(502);
    expect(readVectorIndexMarker(db)).toBeUndefined();
  });
});
