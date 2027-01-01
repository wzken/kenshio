import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type UnifiedMessageEvent, type RecallQuery } from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import * as memorySystem from '../../src/plugins/memory-system.ts';
import { installMemoryRecall } from '../../src/plugins/memory-recall.ts';
import * as conversation from '../../src/plugins/conversation-core.ts';
import { indexAtomFts, readVectorIndexMarker } from '../../src/ledger/indexes.ts';
import { createFakeLlm } from '../engine/live-harness.ts';
import { seedAtom } from '../ledger/ledger-test-utils.ts';
import * as storage from '../../src/plugins/storage-sqlite/index.ts';

describe('memory-recall lifecycle', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.unstubAllGlobals();
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup() {
    const ctx = new Context();
    await ctx.plugin(storage, { dbPath: ':memory:' });
    const { db } = ctx.storage;
    const llm = createFakeLlm().service;
    ctx.provide('llm', llm);
    await ctx.plugin(pipelinePlugin, {});
    await ctx.plugin(conversation);
    cleanups.push(async () => { await ctx.root.fiber.dispose(); });
    return { ctx, db, llm };
  }

  it('installs read-only recall without creating an index, recording access or starting backfill', async () => {
    const { ctx, db } = await setup();
    const seq = seedAtom(db, { id: 'visible', kind: 'claim', subjectKey: 'drink', scopeKey: 'qq:group:100', content: '用户爱喝拿铁' });
    indexAtomFts(db, { seq, content: '用户爱喝拿铁' });
    const owner = await ctx.plugin({
      name: 'read-only-recall', inject: ['storage', 'cognitive', 'sessionAccess', 'pipeline', 'llm'],
      apply(child: Context) {
        memorySystem.installLongTermProvider(child, db, 'readonly');
        installMemoryRecall(child, {}, false);
      },
    });
    expect(ctx.sessionAccess.longTermMode).toBe('readonly');
    expect(ctx.get('embeddingBackfill')).toBeUndefined();
    expect(ctx.recall.recordAutoAccess).toBeUndefined();
    expect(readVectorIndexMarker(db)).toBeUndefined();
    const query = { scopeKey: 'qq:group:100', viewer: { scopeKey: 'qq:group:100', chatType: 'group', network: 'qq' }, text: '拿铁' } as const;
    const recall = ctx.recall;
    expect(recall.recall(query).hits.map(hit => hit.atomId)).toEqual(['visible']);
    await owner.dispose();
    expect(ctx.sessionAccess.longTermMode).toBe('off');
    expect(() => recall.recall(query)).toThrow('memory-system unloaded');
  });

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
      const owner = await ctx.plugin(memorySystem, { backfillIntervalMs: 60_000 });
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

  it('starts in standby and rebuilds for a new model while discarding an in-flight old batch', async () => {
    const { ctx, db, llm } = await setup();
    const initial = llm.embedProfile('text')!;
    const profile = vi.spyOn(llm, 'embedProfile').mockReturnValue(undefined);
    const embed = vi.spyOn(llm, 'embed');
    await ctx.plugin(memorySystem, { backfillIntervalMs: 60_000 });
    const backfill = ctx.get('embeddingBackfill')!;
    expect(await backfill.runOnce()).toBe(0);
    expect(embed).not.toHaveBeenCalled();
    expect(readVectorIndexMarker(db)).toBeUndefined();

    profile.mockReturnValue(initial);
    const oldTarget = { dimension: initial.hotDim, modelId: initial.modelUid ?? '' };
    expect((await backfill.rebuild(async () => oldTarget)).index.available).toBe(true);
    seedAtom(db, { id: 'old-batch', kind: 'claim', subjectKey: 'old-batch', scopeKey: 'qq:group:100', content: 'old batch claim' });
    const oldResult = Promise.withResolvers<Awaited<ReturnType<typeof llm.embed>>>();
    embed.mockReturnValueOnce(oldResult.promise);
    const oldBatch = backfill.runOnce();
    const oldSignal = embed.mock.calls.at(-1)![0].signal;

    const next = { ...initial, modelUid: 'new/same-dimension' };
    profile.mockReturnValue(next);
    const nextVectors = Promise.withResolvers<Awaited<ReturnType<typeof llm.embed>>>();
    embed.mockReturnValueOnce(nextVectors.promise);
    const nextTarget = { dimension: next.hotDim, modelId: next.modelUid };
    expect((await backfill.rebuild(async () => nextTarget)).index.rebuilt).toBe(true);
    expect(oldSignal?.aborted).toBe(true);
    expect(await oldBatch).toBe(0);
    oldResult.resolve({ profile: initial, vectors: [new Float32Array([1, 0, 0, 0])] });
    await Promise.resolve();
    expect(db.prepare('SELECT COUNT(*) FROM vec_atoms_hot').pluck().get()).toBe(0);
    nextVectors.resolve({ profile: next, vectors: [new Float32Array([0, 1, 0, 0])] });
    await vi.waitFor(() => expect(db.prepare('SELECT COUNT(*) FROM vec_atoms_hot').pluck().get()).toBe(1));
    expect(readVectorIndexMarker(db)).toMatchObject(nextTarget);
  });

  it('drops query vectors held across a same-model rebuild', async () => {
    const { ctx, db, llm } = await setup();
    await ctx.plugin(memorySystem, { backfillIntervalMs: 60_000 });
    const profile = llm.embedProfile('text')!;
    const target = { dimension: profile.hotDim, modelId: profile.modelUid ?? '' };
    const signal = new AbortController().signal;
    const prepared = await ctx.recall.queryEmbedding!('query', signal);
    expect(prepared).toBeInstanceOf(Float32Array);
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof llm.embed>>>();
    vi.spyOn(llm, 'embed').mockReturnValueOnce(pending.promise);
    const encoding = ctx.recall.queryEmbedding!('query', signal);
    const backfill = ctx.get('embeddingBackfill')!;
    expect((await backfill.rebuild(async () => target)).index.rebuilt).toBe(true);
    pending.resolve({ profile, vectors: [new Float32Array([1, 0, 0, 0])] });
    expect(await encoding).toBeUndefined();

    const seq = seedAtom(db, { id: 'post-rebuild', kind: 'claim', subjectKey: 'fresh', scopeKey: 'qq:group:100', content: 'different content' });
    db.prepare('INSERT INTO vec_atoms_hot (rowid, embedding) VALUES (CAST(? AS INTEGER), ?)')
      .run(seq, Buffer.from(new Float32Array([1, 0, 0, 0]).buffer));
    const query: RecallQuery = { text: 'query', scopeKey: 'qq:group:100',
      viewer: { scopeKey: 'qq:group:100', chatType: 'group', network: 'qq' } };
    const hotCandidates = (embedding?: Float32Array) => ctx.recall.recall({ ...query, embedding })
      .debug.paths.find((path) => path.path === 'hot')?.candidates;
    expect(hotCandidates(prepared)).toBe(0);
    expect(hotCandidates(await ctx.recall.queryEmbedding!('query', signal))).toBe(1);
  });

  it.each([false, true])('keeps direct hits alongside the graph reserve within budget with reranking %s', async (rerankEnabled) => {
    const { ctx, db } = await setup();
    for (let i = 0; i < 6; i += 1) {
      const content = `望远镜 ${String(i).repeat(i === 5 ? 1000 : 76)}`;
      const seq = seedAtom(db, { id: `match-${i}`, content });
      indexAtomFts(db, { seq, content });
    }
    seedAtom(db, { id: 'graph-only', content: `木箱里有备用三脚架 ${'甲'.repeat(1000)}` });
    db.prepare(`INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at)
      VALUES ('match-0', 'graph-only', 'RELATES', 'qq:group:100', 'group_shared', ?)`).run(Date.now());
    const fetchRerank = vi.fn(async (_input: string, init: RequestInit) => {
      const { documents } = JSON.parse(String(init.body)) as { documents: string[] };
      return Response.json({ results: documents.map((text, index) => ({
        index, relevance_score: text.includes('555') ? 2 : text.includes('三脚架') ? 0 : 1,
      })) });
    });
    vi.stubGlobal('fetch', fetchRerank);
    await ctx.plugin(memorySystem, { rerankEnabled, rerankBaseUrl: 'https://93.184.216.34/rerank', rerankApiKey: 'test-key' });
    const query: RecallQuery = { scopeKey: 'qq:group:100', viewer: { scopeKey: 'qq:group:100', chatType: 'group', network: 'qq' },
      text: '望远镜', limit: 6, charBudget: 91 };
    const result = await ctx.recall.recallAsync!(query, new AbortController().signal);
    expect(fetchRerank).toHaveBeenCalledTimes(rerankEnabled ? 1 : 0);
    expect(result.hits.map((hit) => hit.atomId)).toEqual([rerankEnabled ? 'match-5' : expect.stringMatching(/^match-/), 'graph-only']);
    expect(result.text.match(/^\[\d+\]/gm)).toEqual(result.hits.map(({ seq }) => `[${seq}]`));
    expect(result.text).toContain('木箱里有备用三脚架');
    expect(result.text.length).toBeLessThanOrEqual(query.charBudget!);
    expect(result.debug.final).toBe(2);
    expect(result.debug.truncated).toBe(true);

    const tight = await ctx.recall.recallAsync!({ ...query, charBudget: 9 }, new AbortController().signal);
    expect(tight.hits.map((hit) => hit.atomId)).toEqual([rerankEnabled ? 'match-5' : expect.stringMatching(/^match-/)]);
    expect(tight.text).toContain('望远镜');
    expect(tight.text.length).toBeLessThanOrEqual(9);
  });

  it('reserves the graph neighbor preferred by the remote reranker', async () => {
    const { ctx, db } = await setup();
    for (let index = 0; index < 6; index += 1) {
      const content = `望远镜 evidence-${index}`;
      const seq = seedAtom(db, { id: `direct-${index}`, content });
      indexAtomFts(db, { seq, content });
    }
    const link = db.prepare(`INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, weight, created_at)
      VALUES ('direct-0', ?, 'RELATES', 'qq:group:100', 'group_shared', ?, ?)`);
    seedAtom(db, { id: 'local', content: 'local neighbor' });
    seedAtom(db, { id: 'remote', content: 'remote neighbor' });
    link.run('local', 1, Date.now());
    link.run('remote', 0.8, Date.now());
    vi.stubGlobal('fetch', vi.fn(async (_input: string, init: RequestInit) => {
      const { documents } = JSON.parse(String(init.body)) as { documents: string[] };
      return Response.json({ results: documents.map((text, index) => ({
        index, relevance_score: text.includes('evidence') ? 1 : text.includes('remote') ? 0.9 : 0.1,
      })) });
    }));
    await ctx.plugin(memorySystem, { rerankEnabled: true, rerankBaseUrl: 'https://93.184.216.34/rerank', rerankApiKey: 'test-key' });
    const query: RecallQuery = { scopeKey: 'qq:group:100', viewer: { scopeKey: 'qq:group:100', chatType: 'group', network: 'qq' },
      text: '望远镜', limit: 6 };
    const local = ctx.recall.recall(query).hits.filter(({ paths }) => paths.length === 1 && paths[0] === 'graph');
    expect(local.map(({ atomId }) => atomId)).toEqual(['local']);
    const result = await ctx.recall.recallAsync!(query, new AbortController().signal);
    expect(result.hits).toHaveLength(6);
    expect(result.hits.slice(0, 5).every(({ atomId }) => atomId.startsWith('direct-'))).toBe(true);
    expect(result.hits.at(-1)?.atomId).toBe('remote');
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
    const disabled = await ctx.plugin(memorySystem, config);
    await ctx.recall.recallAsync!(query, new AbortController().signal);
    expect(request).not.toHaveBeenCalled();
    await disabled.dispose();
    await ctx.plugin(memorySystem, { ...config, rerankEnabled: true });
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
