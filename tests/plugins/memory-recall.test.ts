import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type UnifiedMessageEvent, type RecallQuery } from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import * as memoryRecall from '../../src/plugins/memory-recall.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { indexAtomFts } from '../../src/ledger/indexes.ts';
import { createFakeLlm } from '../engine/live-harness.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

describe('memory-recall lifecycle', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.unstubAllGlobals();
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup() {
    const ctx = new Context();
    const db = openLedgerDb();
    const llm = createFakeLlm().service;
    ctx.provide('storage', { db });
    ctx.provide('cognitive', createCognitiveLedger(db));
    ctx.provide('llm', llm);
    await ctx.plugin(pipelinePlugin, {});
    cleanups.push(async () => { await ctx.root.fiber.dispose(); db.close(); });
    return { ctx, db, llm };
  }

  it('owns the active recall tool and rejects mismatched model embeddings on backfill', async () => {
    const { ctx, db, llm } = await setup();
    const embed = llm.embed.bind(llm);
    const requests = vi.fn(async (request: Parameters<typeof embed>[0]) => {
      const result = await embed(request);
      return request.kind === 'document'
        ? { ...result, profile: { ...result.profile, modelUid: 'other/embed' } }
        : result;
    });
    llm.embed = requests;
    const claimSeq = seedAtom(db, { id: 'claim', kind: 'claim', subjectKey: 'drink', scopeKey: 'qq:group:100', content: '用户爱喝拿铁' });
    indexAtomFts(db, { seq: claimSeq, content: '用户爱喝拿铁' });
    const event: UnifiedMessageEvent = {
      platform: 'onebot', chatType: 'group', sessionId: 'group:100', groupId: '100',
      senderId: 'u1', senderName: 'U1', text: 'hi', isAtBot: true, isReplyToBot: false,
      reply: async () => {},
    };
    for (let cycle = 0; cycle < 2; cycle++) {
      const owner = await ctx.plugin(memoryRecall, { backfillIntervalMs: 60_000 });
      expect(ctx.get('recall')).toBeDefined();
      expect(ctx.get('embeddingBackfill')).toBeDefined();
      const recalled = await ctx.pipeline.invokeTool('memory_recall', { query: '拿铁' }, event);
      expect(recalled).toContain('atomId=claim');
      const evidence = await ctx.pipeline.invokeTool('memory_evidence', { atomId: 'claim' }, event);
      expect(evidence).toContain('用户爱喝拿铁');
      expect(requests).toHaveBeenCalledWith(expect.objectContaining({ kind: 'query', texts: ['拿铁'] }));
      expect(await ctx.get('embeddingBackfill')!.runOnce()).toBe(0);
      expect(db.prepare('SELECT COUNT(*) FROM vec_atoms_hot').pluck().get()).toBe(0);
      await owner.dispose();
      expect(ctx.get('recall')).toBeUndefined();
      expect(ctx.get('embeddingBackfill')).toBeUndefined();
      await expect(ctx.pipeline.invokeTool('memory_recall', { query: '拿铁' }, event)).rejects.toThrow();
      await expect(ctx.pipeline.invokeTool('memory_evidence', { atomId: 'claim' }, event)).rejects.toThrow();
    }
  });

  it('requires opt-in and sends only visible bounded candidates, reranking before the final limit', async () => {
    const { ctx, db } = await setup();
    for (const [id, text, scopeKey] of [
      ['first', '咖啡 first', 'qq:group:100'],
      ['second', `咖啡 second ${'x'.repeat(900)}`, 'qq:group:100'],
      ['private', '咖啡 private-secret', 'qq:group:200'],
    ] as const) {
      const seq = seedAtom(db, { id, scopeKey, content: text });
      indexAtomFts(db, { seq, content: text });
    }
    const request = vi.fn(async (_input: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { documents: string[]; query: string };
      expect(body.documents).toHaveLength(2);
      expect(body.documents.every((text) => text.length <= 800)).toBe(true);
      expect(body.documents.join(' ')).not.toContain('private-secret');
      return Response.json({ results: body.documents.map((text, index) => ({ index, relevance_score: text.includes('second') ? 1 : 0 })) });
    });
    vi.stubGlobal('fetch', request);
    const query: RecallQuery = { scopeKey: 'qq:group:100', viewer: { scopeKey: 'qq:group:100', chatType: 'group', network: 'qq' },
      text: '咖啡', limit: 1, charBudget: 120 };
    const config = { rerankBaseUrl: 'https://93.184.216.34/rerank', rerankApiKey: 'test-key' };
    const disabled = await ctx.plugin(memoryRecall, config);
    await ctx.recall.recallAsync!(query, new AbortController().signal);
    expect(request).not.toHaveBeenCalled();
    await disabled.dispose();
    await ctx.plugin(memoryRecall, { ...config, rerankEnabled: true });
    const result = await ctx.recall.recallAsync!(query, new AbortController().signal);
    expect(request).toHaveBeenCalledTimes(1);
    expect(result.hits.map((hit) => hit.atomId)).toEqual(['second']);
    expect(result.text.length).toBeLessThanOrEqual(120);
    expect(result.debug.final).toBe(1);
    expect(result.debug.chars).toBe(result.text.length);
    request.mockImplementationOnce(async () => Response.json({ results: [{ index: 0, relevance_score: 1 }] }));
    const fallback = await ctx.recall.recallAsync!(query, new AbortController().signal);
    expect(fallback.hits).toEqual(ctx.recall.recall(query).hits);
  });

});
