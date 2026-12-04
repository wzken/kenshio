import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EmbedProfile, EmbedResult } from '../src/contracts.ts';
import { openLedgerDb } from './ledger/ledger-test-utils.ts';
import { readVectorIndexMarker } from '../src/ledger/indexes.ts';
import type { ApiContext } from '../src/plugins/webui/api-routes.ts';
import { handleModelsRoutes } from '../src/plugins/webui/models-routes.ts';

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
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  it('实测 embed 维度，重建热/冷索引并立即重置回填退避与 kick', async () => {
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
      dim: 6,
      hotDim: 6,
      coldDim: 6,
      coldType: 'float',
      docPrefix: '',
      queryPrefix: '',
      maxTokens: 8192,
      mrl: false,
    } as EmbedProfile;
    const vector = new Float32Array([1, 0, 0, 0, 0, 0]);
    const embed = vi.fn(async (): Promise<EmbedResult> => ({
      vectors: [vector],
      profile,
    }));
    const resetBackoff = vi.fn();
    const kick = vi.fn();
    const llm = {
      embed,
      embedProfile: () => profile,
    };
    const ownerCtx = {
      get: (key: string) => {
        if (key === 'llm') return llm;
        if (key === 'storage') return { db };
        if (key === 'embeddingBackfill') {
          return { resetBackoff, kick, running: true };
        }
        return undefined;
      },
    };
    const api = {
      ownerCtx,
      dataDir,
    } as unknown as ApiContext;
    const req = { method: 'POST', headers: {} } as http.IncomingMessage;
    const res = captureResponse();

    const handled = await handleModelsRoutes(
      api,
      req,
      res as unknown as http.ServerResponse,
      new URL('http://local/api/models/embedding/rebuild'),
      '/api/models/embedding/rebuild',
    );

    expect(handled).toBe(true);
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
      backfill: { running: true },
    });
    expect(readVectorIndexMarker(db)).toMatchObject({
      dimension: 6,
      modelId: 'local/embedding-test',
      type: 'float',
    });
    expect(resetBackoff).toHaveBeenCalledTimes(1);
    expect(kick).toHaveBeenCalledTimes(1);
  });
});
