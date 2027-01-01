import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Context, type LlmUsage } from '../../src/contracts.ts';
import { getLedgerMeta, setLedgerMetaValue } from '../../src/ledger/schema.ts';
import { readMemoryUsage } from '../../src/ledger/memory-usage.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { memoryStages, type MemoryCostReport } from '../../src/shared/memory-cost.ts';
import { installMemoryCost, memoryCost } from '../../src/studio/memory-cost.ts';
import { loadMemoryCost, readPrices, summarizeCost } from '../../web/src/views/cognitive/memory-cost.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';

const date = Date.parse('2026-12-31T23:58:00Z');
const day = 86_400_000;
const path = '/api/cognitive/memory-cost';
const scopeKey = 'qq:private:alice';
const modelUid = 'cloud/reasoner';
const key = '2026-12-31';
const rates = readPrices(JSON.stringify({ [modelUid]: { input: 2, cached: 0.5, output: 8 } }));
function setup() {
  const ctx = new Context();
  const db = openLedgerDb();
  let mode: 'full' | 'readonly' | 'off' = 'full';
  const cognitive = createCognitiveLedger(db, () => mode);
  ctx.provide('storage', { db });
  ctx.provide('cognitive', cognitive);
  installMemoryCost(ctx);
  onTestFinished(async () => { await ctx.fiber.dispose(); db.close(); });
  const now = vi.spyOn(Date, 'now').mockReturnValue(date);
  const usage = (patch: Partial<LlmUsage> = {}) => ctx.emit('llm/usage', { task: 'distill', modelUid,
    sessionId: `distill:${scopeKey}`, promptTokens: 100, cachedTokens: 40, completionTokens: 20, latencyMs: 100, ...patch });
  const read = (query?: Record<string, string>) => memoryCost({ db, cognitive }, { method: 'GET', path, query });
  const report = (query?: Record<string, string>) => {
    const response = read(query);
    expect(response.status).toBe(200);
    expect(response.headers?.['Cache-Control']).toBe('no-store');
    return response.body as MemoryCostReport;
  };
  return { db, ctx, usage, now, read, report, setMode: (next: typeof mode) => { mode = next; } };
}

describe('Memory analysis: real usage, aggregate isolation, and optional local prices', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  it('separates budget charges, real usage and attempts; never retains raw user data', () => {
    const { db, ctx, usage, report } = setup();
    db.prepare('INSERT INTO distill_budget VALUES (?, ?, ?)').run('2026-12-31', 12345, date);
    for (const stage of memoryStages) {
      const sessionId = `${stage}:["${scopeKey}","personal-name"]`;
      ctx.emit('llm/attempt', { sessionId, modelUid, callerId: 'distill', latencyMs: 120, success: stage !== 'episode' });
      if (stage !== 'episode') usage({ sessionId });
    }
    usage({ task: 'chat' });
    usage({ sessionId: 'plugin:other' });
    usage({ cachedTokens: 200 });
    usage({ modelUid: 'https://login:password@example.org/provider?token=secret' });
    const response = report();
    const serialized = JSON.stringify([db.prepare('SELECT * FROM memory_usage_daily').all(), db.prepare('SELECT * FROM memory_usage_stages').all(), response]);
    expect(serialized).not.toMatch(/personal-name|alice|secret|password/);
    expect(response.context).toBeNull();
    expect(response.global).toHaveLength(7);
    expect(response.global.at(-1)).toMatchObject({ day: '2026-12-31', attempts: 4, failures: 1, invalid: 1, budgetTokens: 12345 });
    const result = summarizeCost(response, rates);
    expect(result).toMatchObject({ reports: 4, input: 400, output: 80, cached: 160, ratio: .4, total: 480, priced: 3, budget: 12345 });
    expect(result.cost).toBeCloseTo(3 * (60 * 2 + 40 * .5 + 20 * 8) / 1e6, 9);
    expect(result.stages.map(row => row.reports)).toEqual([2, 0, 1, 1]);
  });

  it('uses UTC calendar boundaries, retains only its own 30 days and never updates the budget', () => {
    const { db, now, usage, report } = setup();
    const days = (n: number) => now.mockReturnValue(date + day * n);
    setLedgerMetaValue(db, 'other:2026-12-31', 'sentinel');
    usage(); days(23); usage(); days(24); usage(); days(30); usage();
    expect(summarizeCost(report(), rates).reports).toBe(2);
    expect(summarizeCost(report({ days: '30' }), rates).reports).toBe(3);
    expect(db.prepare('SELECT * FROM memory_usage_daily WHERE day=?').get(key)).toBeUndefined();
    expect(db.prepare('SELECT * FROM memory_usage_stages WHERE day=?').get(key)).toBeUndefined();
    expect(readMemoryUsage(db, key).usage).toEqual([]);
    expect(getLedgerMeta(db, 'other:2026-12-31')).toBe('sentinel');
    expect(db.prepare('SELECT COUNT(*) FROM distill_budget').pluck().get()).toBe(0);
  });

  it('suspends collection when unwritable, and removes both listeners with the plugin', async () => {
    const { ctx, setMode, usage, report } = setup();
    usage();
    setMode('readonly'); usage();
    expect(report().recording).toBe(false);
    setMode('off'); usage();
    setMode('full');
    await ctx.fiber.dispose();
    ctx.emit('llm/attempt', { sessionId: 'distill:qq:group:1024', modelUid, callerId: 'distill', latencyMs: 100, success: false });
    usage();
    expect(summarizeCost(report(), rates)).toMatchObject({ reports: 1, attempts: 0 });
  });

  it('reports only valid, completed frames from the exact shared scope, without impulse or raw details', () => {
    const { db, report, read } = setup();
    const add = db.prepare(`INSERT INTO turn_traces (id, impulse_id, scope_key, route, outcome, segment_tokens,
      impulse_json, started_at, finished_at, persona_id) VALUES (?, 'hidden', ?, 'chat', ?, ?, 'secret', ?, ?, ?)`);
    const frame = JSON.stringify([90, 50, 25, 5].map((tokens, i) => ({ index: i + 1, name: 'private data', tokens })));
    add.run('first', scopeKey, 'committed', frame, date, date, null);
    add.run('other', 'qq:group:alice', 'committed', frame, date, date, null);
    add.run('persona', scopeKey, 'committed', frame, date, date, 'unknown');
    add.run('replay', scopeKey, 'replayed', frame, date, date, null);
    add.run('bad', scopeKey, 'committed', '{}', date, date, null);
    add.run('malformed', scopeKey, 'committed', '{', date, date, null);
    add.run('future', scopeKey, 'committed', frame, date + 1, date + 1, null);
    const result = report({ scopeKey });
    expect(result.context).toEqual({ samples: 1, skipped: 2, truncated: false, segments: [90, 50, 25, 5] });
    expect(JSON.stringify(result)).not.toMatch(/secret|hidden|private data|qq:group|unknown/);
    expect(report().context).toBeNull();
    for (const bad of ['', 'all', 'global', 'persona:private:unknown']) expect(read({ scopeKey: bad }).status).toBe(400);
    expect(read({ days: '90' }).status).toBe(400);
    expect(read({ scopeKey, personaId: 'hidden' }).status).toBe(400);
  });

  it('does not silently repair malformed buckets or throw into the router', () => {
    const { db, usage, read } = setup();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    usage();
    db.prepare('UPDATE memory_usage_stages SET model_uid=? WHERE day=?').run('private', key);
    expect(() => usage()).not.toThrow();
    expect(warning).toHaveBeenCalledOnce();
    const response = read();
    expect(response.status).toBe(503);
    expect(JSON.stringify([response, warning.mock.calls])).not.toContain('private');
    expect(db.prepare('SELECT model_uid,reports FROM memory_usage_stages WHERE day=?').all(key)).toEqual([{ model_uid: 'private', reports: 1 }]);
  });

  it('distinguishes an explicit free model from a missing price and weights the cache ratio by inputs', () => {
    const { usage, report } = setup();
    usage({ promptTokens: 0, cachedTokens: 0 });
    expect(summarizeCost(report(), new Map())).toMatchObject({ ratio: null, cost: null });
    usage({ promptTokens: 1000, cachedTokens: 500 });
    usage({ promptTokens: 200, cachedTokens: 0 });
    const free = readPrices(JSON.stringify({ [modelUid]: { input: 0, cached: 0, output: 0 } }));
    expect(summarizeCost(report(), free)).toMatchObject({ ratio: 500 / 1200, cost: 0, priced: 3 });
    for (const price of [null, { input: -2, cached: 0, output: 8 }, { input: 0, output: 1 }, { input: '2', cached: 0, output: 1 }]) {
      expect(() => readPrices(JSON.stringify({ [modelUid]: price }))).toThrow();
    }
  });

  it('loads and renders missing data honestly, rejecting mismatched scope, days and cache counts', async () => {
    const { usage, report } = setup();
    vi.stubGlobal('localStorage', { getItem: () => null });
    const view = '../../web/src/views/cognitive/MemoryCost.tsx';
    const { CostPanel } = await import(view);
    const markup = () => renderToStaticMarkup(createElement(CostPanel, { report: report() }));
    expect(markup()).toContain('暂无整理用量上报');
    expect(markup()).not.toContain('¥0');
    usage();
    expect(markup()).toContain(`设置单价 ${modelUid}`);
    const data = report({ scopeKey });
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json(data)).mockResolvedValueOnce(Response.json(data))
      .mockResolvedValueOnce(Response.json(data));
    vi.stubGlobal('fetch', fetcher);
    await expect(loadMemoryCost(scopeKey, 7)).resolves.toMatchObject({ scopeKey, days: 7 });
    await expect(loadMemoryCost('', 7)).rejects.toThrow('范围');
    await expect(loadMemoryCost(scopeKey, 30)).rejects.toThrow('范围');
    data.global.at(-1)!.usage[0]!.cached = 9999;
    fetcher.mockResolvedValueOnce(Response.json(data));
    await expect(loadMemoryCost(scopeKey, 7)).rejects.toThrow('范围');
  });
});
