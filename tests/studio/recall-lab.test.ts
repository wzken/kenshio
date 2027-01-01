import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { estimateTextTokens } from '../../src/engine/token-estimate.ts';
import { createKernel } from '../../src/kernel.ts';
import { ensureVectorIndex } from '../../src/ledger/indexes.ts';
import { createRecallService, inspectScopedRecall } from '../../src/ledger/recall.ts';
import { updateRecallPolicy } from '../../src/ledger/recall-policy.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { recallLab } from '../../src/studio/recall-lab.ts';
import { viewerFor } from '../../src/studio/routes.ts';
import { compareHits, runRecallLab, type LabResult } from '../../web/src/views/cognitive/recall-lab.ts';
import { insertVector, openVectorLedgerDb } from '../ledger/ledger-test-utils.ts';

const scopeKey = 'qq:group:trip';
const partition = { scopeKey, visibility: 'group_shared' } as const;
const path = '/api/cognitive/recall-lab';
const vector = () => Promise.resolve(Float32Array.of(1, 0, 0, 0));

function setup() {
  const db = openVectorLedgerDb(4);
  onTestFinished(() => { db.close(); });
  const cognitive = createCognitiveLedger(db);
  const recall = createRecallService(db);
  const embedQuery = vi.fn(vector);
  const options = { db, cognitive, recall, embedQuery };
  const ask = (body: Record<string, unknown> = {}) => recallLab(options, { method: 'POST', path,
    body: { scopeKey, text: '望远镜', ...body } });
  const add = (id: string, content: string) => cognitive.appendClaim({ ...partition, id, subjectKey: id, content,
    meta: { confidence: 0.92, sourceTrust: 'inbound_group' } });
  return { db, cognitive, recall, ask, add, embedQuery, options };
}

afterEach(() => { vi.unstubAllGlobals(); });

it('re-runs the graph from different seeds, accounts for exact packed text, and never touches access or calls providers by default', async () => {
  const { db, ask, add, cognitive, embedQuery } = setup();
  const lens = add('lens', '望远镜需要三脚架。');
  add('site', '集合地点在山顶。');
  cognitive.link({ ...partition, relation: 'RELATES', srcId: 'lens', dstId: 'site', weight: 1 });
  const before = db.serialize();
  const response = await ask({ compare: { limit: 8, charBudget: 2000, excludedAtomIds: [lens.id] } });
  expect(response.status).toBe(200);
  expect(response.headers?.['Cache-Control']).toBe('no-store');
  const { baseline, comparison } = response.body as LabResult;
  expect(baseline.hits.map(row => row.atomId)).toEqual(['lens', 'site']);
  expect(baseline.text).toBe(baseline.hits.map(row => row.injected).join('\n'));
  expect(baseline.estimatedTokens).toBe(estimateTextTokens(baseline.text));
  expect(baseline.hits[1]?.reserved).toBe(true);
  expect(baseline.hits[0]?.retentionEligible).toBe(true);
  for (const hit of baseline.hits) {
    const total = hit.contributions.reduce((n, item) => n + item.score, 0);
    expect(Object.values(hit.factors).reduce((n, factor) => n * factor, total)).toBeCloseTo(hit.score, 10);
  }
  expect(comparison?.text).toBe('');
  expect(comparison?.debug.paths.find(row => row.path === 'graph')?.candidates).toBe(0);
  expect(compareHits(baseline, comparison!)).toEqual({ added: [], removed: baseline.hits.map(hit => hit.seq), delta: -baseline.estimatedTokens });
  expect(embedQuery).not.toHaveBeenCalled();
  expect(db.serialize().equals(before)).toBe(true);
});

it('constrains all candidate paths, aliases and graph expansion to this shared space before processing limits', async () => {
  const { add, cognitive, ask, db } = setup();
  const own = add('own', '望远镜摆在窗边。');
  for (const extra of [
    { scopeKey: 'qq:group:elsewhere', visibility: 'public' }, { scopeKey: 'qq-aux:group:trip' },
    { personaId: 'secret' }, { visibility: 'private' }, { expiresAt: Date.now() - 10, createdAt: Date.now() - 100 },
    { meta: { sessionOnly: true } },
  ] as const) {
    const atom = cognitive.appendClaim({ ...partition, ...extra, content: '望远镜 不可见', subjectKey: 'secret' });
    insertVector(db, 'vec_atoms_hot', atom.seq, [1, 0, 0, 0]);
  }
  const hidden = cognitive.appendUtterance({ ...partition, content: '望远镜 不可见', authorId: 'secret', meta: { origin: 'inbound' } });
  enqueueMemoryReview(db, { ...partition, kind: 'trust_conflict', dedupeKey: 'hidden', payload: { proposedSourceIds: [hidden.id] } });
  cognitive.privacy.grantMembership({ uid: 'elsewhere', scopeKey: 'qq:group:elsewhere', alias: '望远镜' });
  cognitive.privacy.grantMembership({ uid: 'elsewhere', scopeKey: 'qq:group:elsewhere', alias: '不可见' });
  const retired = add('retired', '望远镜 不可见');
  cognitive.forgetClaim({ scopeKey, atomId: retired.id });
  const report = await ask({ useEmbedding: true });
  expect(report.status).toBe(200);
  expect(JSON.stringify(report)).not.toMatch(/不可见|secret|elsewhere|aliases|retired|qq-aux/);
  const { baseline } = report.body as LabResult;
  expect(baseline.hits.map(row => row.atomId)).toEqual([own.id]);
  expect(baseline.excluded).toEqual([]);
  const noAccess = { ...cognitive.privacy, clause: () => ({ sql: '0', params: [] }) };
  expect(inspectScopedRecall(db, noAccess, { scopeKey, viewer: viewerFor(scopeKey), text: '望远镜', automatic: { inboundAtomIds: [] } }).text).toBe('');
});

it('keeps first-person short states out of the long-term pool and prevents them bridging graph results', async () => {
  const { db, add, cognitive, ask, recall } = setup();
  add('lens', '望远镜');
  const state = cognitive.appendUtterance({ ...partition, content: '我今天有点累。', authorId: 'a', meta: { origin: 'inbound' } });
  insertVector(db, 'vec_atoms_hot', state.seq, [1, 0, 0, 0]);
  add('beyond', '不可见');
  for (const [srcId, dstId] of [['lens', state.id], [state.id, 'beyond']] as const) {
    cognitive.link({ ...partition, srcId, dstId, relation: 'RELATES', weight: 1 });
  }
  const report = await ask();
  expect(JSON.stringify(report)).not.toMatch(/有点累|不可见/);
  const live = recall.recall({ scopeKey, viewer: viewerFor(scopeKey), text: '有点累', embedding: await vector() });
  expect(live.hits.map(row => row.atomId)).not.toContain(state.id);
});

it('only embeds the question with explicit consent, uses one vector for A/B, and tolerates an unavailable model', async () => {
  const { db, add, ask, embedQuery } = setup();
  const match = add('vector', '光学器材');
  insertVector(db, 'vec_atoms_hot', match.seq, [1, 0, 0, 0]);
  const response = await ask({ useEmbedding: true, compare: { limit: 4, charBudget: 6, excludedAtomIds: [] } });
  expect(response.status).toBe(200);
  expect(embedQuery).toHaveBeenCalledExactlyOnceWith('望远镜', expect.any(AbortSignal));
  expect(response.body).toMatchObject({ embeddingAvailable: true, baseline: { hits: [{ atomId: 'vector', paths: ['hot'] }] },
    comparison: { debug: { truncated: true, chars: 6 }, hits: [{ outcome: 'clipped' }] } });
  embedQuery.mockRejectedValueOnce(new Error('secret internal error'));
  const fallback = await ask({ useEmbedding: true });
  expect(fallback.body).toMatchObject({ embeddingAvailable: false, baseline: { hits: [] } });
  expect(JSON.stringify(fallback)).not.toContain('secret');
});

it('does not start an aborted query or run local fallback after cancellation even if a provider ignores it', async () => {
  const { options, add } = setup();
  add('lens', '望远镜在窗边');
  const pending = Promise.withResolvers<Float32Array>();
  const embedQuery = vi.fn(() => pending.promise);
  const run = (signal: AbortSignal) => recallLab({ ...options, embedQuery }, { method: 'POST', path, signal,
    body: { scopeKey, text: '望远镜', useEmbedding: true } });
  expect((await run(AbortSignal.abort())).status).toBe(409);
  expect(embedQuery).not.toHaveBeenCalled();
  const controller = new AbortController();
  const result = run(controller.signal);
  expect(embedQuery).toHaveBeenCalledExactlyOnceWith('望远镜', controller.signal);
  controller.abort(new Error('private reason'));
  const reply = await result;
  expect(reply.status).toBe(409);
  expect(JSON.stringify(reply)).not.toMatch(/望远镜|private reason|baseline/);
  pending.resolve(await vector());
});

it('cancels a running provider query on a real Studio HTTP disconnect, not a completed POST body', async () => {
  const temp = fs.realpathSync(os.tmpdir());
  const rootDir = fs.mkdtempSync(nodePath.join(temp, 'kenshio-recall-http-'));
  const password = randomUUID();
  const listening = Promise.withResolvers<number>();
  vi.stubEnv('KENSHIO_WEBUI_HOST', '127.0.0.1');
  try {
    const ctx = await createKernel({ rootDir, safeMode: true, registerSignalHandlers: false,
      webuiPort: 0, webuiPassword: password, onWebuiListening: listening.resolve });
    try {
      const base = `http://127.0.0.1:${await listening.promise}`;
      const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }) });
      expect(login.status).toBe(200);
      const { token } = await login.json() as { token: string };
      const profile = { id: 'test', modality: 'text', dim: 4, hotDim: 4, coldDim: 4, coldType: 'float',
        mrl: false, queryPrefix: '', docPrefix: '', maxTokens: 512 } as const;
      expect(ensureVectorIndex({ db: ctx.storage.db, dimension: 4, rebuild: true }).available).toBe(true);
      vi.spyOn(ctx.llm, 'embedProfile').mockReturnValue(profile);
      const started = Promise.withResolvers<AbortSignal>();
      const provider = vi.spyOn(ctx.llm, 'embed').mockResolvedValue({ vectors: [await vector()], profile })
        .mockImplementationOnce(({ signal }) => new Promise((_, reject) => {
          started.resolve(signal!);
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
        }));
      const post = (signal?: AbortSignal) => fetch(base + path, { method: 'POST', signal,
        headers: { 'X-Kenshio-Token': token, 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ scopeKey, text: '望远镜', useEmbedding: true }) });
      const client = new AbortController();
      const inFlight = post(client.signal);
      const upstream = await started.promise;
      expect(upstream.aborted).toBe(false);
      client.abort();
      await expect(inFlight).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(upstream.reason).toMatchObject({ name: 'AbortError' }));
      const normal = await post();
      expect(normal.status).toBe(200);
      expect(await normal.json()).toMatchObject({ embeddingAvailable: true });
      expect(provider).toHaveBeenCalledTimes(2);
    } finally { await ctx.root.fiber.dispose(); }
  } finally {
    vi.unstubAllEnvs();
    expect(fs.realpathSync(rootDir)).toBe(rootDir);
    expect(nodePath.dirname(rootDir)).toBe(temp);
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

it('uses the current policy only for the baseline and distinguishes budget, rank, and corrections', async () => {
  const { db, ask, add, cognitive } = setup();
  updateRecallPolicy(db, scopeKey, 0, 'lean', null);
  for (let i = 0; i < 8; i++) add('lens' + i, `望远镜用于测量第 ${i} 个目标。`);
  const response = await ask({ compare: { limit: 8, charBudget: 4, excludedAtomIds: [] } });
  const { baseline, comparison } = response.body as LabResult;
  expect(baseline).toMatchObject({ limit: 3, charBudget: 480, excludedCount: 5 });
  expect(baseline.excluded.every(x => x.outcome === 'rank')).toBe(true);
  expect(comparison).toMatchObject({ excludedCount: 8, hits: [] });
  expect(comparison?.excluded.every(x => x.outcome === 'budget')).toBe(true);
  cognitive.appendUtterance({ ...partition, content: '早餐吃面包', authorId: 'lin', meta: { origin: 'inbound' } });
  cognitive.appendUtterance({ ...partition, content: '早餐改成燕麦', authorId: 'lin', meta: { origin: 'inbound' } });
  expect((await ask({ text: '早餐' })).body).toMatchObject({ baseline: { excluded: [{ outcome: 'corrected' }] } });
});

it('abstains on unsupported possessive attributes and isolated qualifiers without hard-coding topics', async () => {
  const { add, ask, recall } = setup();
  add('event', '户外论坛的活动在公园举办。');
  add('note', '临时通知，请带水。');
  for (const text of ['户外论坛的活动主持人是谁？', '临时雨伞']) {
    expect((await ask({ text })).body).toMatchObject({ baseline: { hits: [], excluded: [expect.objectContaining({ outcome: 'weak' })] } });
    expect(recall.recall({ scopeKey, viewer: viewerFor(scopeKey), text }).hits.length).toBeGreaterThan(0);
  }
  add('host', '本届活动主持人是小杨。');
  expect((await ask({ text: '户外论坛的活动主持人是谁？' })).body).toMatchObject({ baseline: {
    hits: expect.arrayContaining([expect.objectContaining({ atomId: 'host' })]),
  } });
});

it('rejects invalid or stale requests before exposing any content and validates frontend trace responses', async () => {
  const { ask, add, options, embedQuery } = setup();
  add('here', '望远镜');
  for (const body of [{ scopeKey: 'all' }, { scopeKey: 'persona:group:1' }, { personaId: 'secret' }, { limit: 0 },
    { charBudget: 6001 }, { text: '' }, { text: 'x'.repeat(501) }, { useEmbedding: 'true' }, { compare: { excludedAtomIds: [] } }]) {
    expect((await ask({ useEmbedding: true, ...body })).status).toBe(400);
  }
  expect(embedQuery).not.toHaveBeenCalled();
  const stale = await ask({ compare: { excludedAtomIds: ['not-here'], limit: 4, charBudget: 400 } });
  expect(stale.status).toBe(409);
  expect(JSON.stringify(stale)).not.toContain('not-here');
  expect((await recallLab({ ...options, recall: undefined }, { method: 'POST', path, body: { scopeKey, text: 'x' } })).status).toBe(404);
  const response = (await ask()).body as LabResult;
  const input = { scopeKey, text: '望远镜', useEmbedding: false };
  const mock = vi.fn().mockResolvedValueOnce(Response.json(response));
  vi.stubGlobal('fetch', mock);
  await expect(runRecallLab(input)).resolves.toMatchObject(response);
  expect(mock.mock.calls[0]?.[0]).toBe(path);
  response.baseline.hits[0]!.scopeKey = 'qq:group:foreign';
  mock.mockResolvedValueOnce(Response.json(response));
  await expect(runRecallLab(input)).rejects.toThrow('会话范围');
});

it('renders read-only diagnosis without displaying retention controls when not writable', async () => {
  const file = '../../web/src/views/cognitive/RecallLab.tsx';
  const { RecallLab, Explanation } = await import(file);
  const props = { scopeKey, writable: false, onJump: vi.fn(), onRetention: vi.fn() };
  const first = renderToStaticMarkup(createElement(RecallLab, props));
  expect(first).toContain('测试召回');
  expect(first).toContain('默认离线');
  const { ask, add } = setup();
  add('lens', '望远镜');
  const row = ((await ask()).body as LabResult).baseline.hits[0]!;
  const detail = renderToStaticMarkup(createElement(Explanation, { ...props, row, skip: false, disabled: false }));
  expect(detail).toContain('全文关键词');
  expect(detail).toContain('留存权重');
  expect(detail).not.toContain('调整留存');
});
