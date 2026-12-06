import { afterEach, describe, expect, it, vi } from 'vitest';
import { queryEmbeddingForRecall } from '../../src/engine/recall-embedding.ts';
import { createFakeLlm } from './live-harness.ts';
import { openVectorLedgerDb } from '../ledger/ledger-test-utils.ts';
import { setLedgerMetaValue } from '../../src/ledger/schema.ts';
import { VECTOR_INDEX_MARKER } from '../../src/ledger/indexes.ts';

describe('shared recall query embedding', () => {
  afterEach(() => vi.useRealTimers());

  it('rejects same-dimension vectors from a different actual fallback model', async () => {
    const db = openVectorLedgerDb(4);
    try {
      setLedgerMetaValue(db, VECTOR_INDEX_MARKER, JSON.stringify({ dimension: 4, driver: 'better-sqlite3', type: 'float', modelId: 'fake/embed' }));
      const llm = createFakeLlm().service;
      const embed = llm.embed.bind(llm);
      llm.embed = async (request) => {
        const result = await embed(request);
        return { ...result, profile: { ...result.profile, modelUid: 'another/embed' } };
      };
      const warn = vi.fn();
      expect(await queryEmbeddingForRecall({ db, llm, text: 'query', signal: new AbortController().signal, log: { warn } })).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('模型与索引不一致'), expect.anything());
    } finally {
      db.close();
    }
  });

  it('bounds non-cooperative providers with a real deadline', async () => {
    vi.useFakeTimers();
    const llm = createFakeLlm().service;
    llm.embed = () => new Promise(() => {});
    const pending = queryEmbeddingForRecall({ llm, text: 'query', signal: new AbortController().signal, timeoutMs: 20 });
    await vi.advanceTimersByTimeAsync(20);
    expect(await pending).toBeUndefined();
  });

  it('propagates turn cancellation while an embedding is pending', async () => {
    const llm = createFakeLlm().service;
    llm.embed = () => new Promise(() => {});
    const controller = new AbortController();
    const pending = queryEmbeddingForRecall({ llm, text: 'query', signal: controller.signal });
    controller.abort(new Error('turn cancelled'));
    await expect(pending).rejects.toThrow('turn cancelled');
  });
});
