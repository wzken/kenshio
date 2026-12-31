import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '../../src/contracts.ts';
import * as storageSqlitePlugin from '../../src/plugins/storage-sqlite/index.ts';
import type { StorageSqliteService } from '../../src/plugins/storage-sqlite/index.ts';
import { BudgetGuard } from '../../plugins/ext-research/budget.ts';
import { normalizeSettings } from '../../plugins/ext-research/config.ts';
import { formatResults } from '../../plugins/ext-research/tools.ts';
import { classifyLane, parseOrder, guideText, DEFAULT_ORDERS } from '../../plugins/ext-research/router.ts';
import { CallLedger } from '../../plugins/ext-research/ledger.ts';
import { costOf, formatMoney, parsePriceOverrides } from '../../plugins/ext-research/budget.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeStorage(): Promise<StorageSqliteService> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-ext-research-'));
  cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const ctx = new Context();
  await ctx.plugin(storageSqlitePlugin, { dataDir, dbPath: path.join(dataDir, 'memory.db') });
  cleanups.push(() => ctx.root.fiber.dispose());
  return ctx.storage as StorageSqliteService;
}

describe('ext-research ledger', () => {
  it('rejects a log without attempts before creating an index or changing existing rows', async () => {
    const { db } = await makeStorage();
    db.exec(`CREATE TABLE ext_research_calls (id INTEGER PRIMARY KEY, ts INTEGER, tool TEXT, service TEXT,
      ok INTEGER, status TEXT, query TEXT, ms INTEGER, cost REAL, results INTEGER, error TEXT, first_title TEXT, first_url TEXT);
      INSERT INTO ext_research_calls(id, ts, query) VALUES(7, 1, 'original')`);
    const snapshot = () => ({
      schema: db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='ext_research_calls'").all(),
      calls: db.prepare('SELECT * FROM ext_research_calls').all(),
    });
    const before = snapshot();
    expect(() => new CallLedger(db)).toThrow(/attempts/);
    expect(snapshot()).toEqual(before);
  });

  it('records calls, filters them and aggregates usage/costs', async () => {
    const storage = await makeStorage();
    const ledger = new CallLedger(storage.db, 14);
    ledger.record({ tool: 'web_search', service: 'deepseek', status: 'ok', query: 'AI 新闻', ms: 800, cost: 0.005, results: 5, firstTitle: '标题', firstUrl: 'https://a.example.com' });
    ledger.record({ tool: 'web_search', service: 'tavily', status: 'ok', query: '代码示例', ms: 500, cost: 0.02, results: 3 });
    ledger.record({ tool: 'web_fetch', service: 'deepseek', status: 'error', query: 'https://x.example.com', ms: 300, cost: 0, error: 'HTTP 404' });

    expect(ledger.list({ limit: 10 }).total).toBe(3);
    expect(new CallLedger(storage.db).list().total).toBe(3);
    expect(ledger.list({ service: 'tavily' }).items).toHaveLength(1);
    expect(ledger.list({ status: 'error' }).items[0]!.error).toContain('404');
    expect(ledger.list({ q: 'AI' }).total).toBe(1);
    expect(ledger.list({ limit: 1, offset: 2 }).items).toHaveLength(1);

    const summary = ledger.summary(30);
    expect(summary.total.calls).toBe(2); // 只统计成功调用
    expect(summary.total.cost).toBeCloseTo(0.025, 6);
    expect(summary.total.calls + summary.byService.reduce((sum, item) => sum + item.calls, 0)).toBe(summary.total.calls * 2);
    expect(summary.days).toHaveLength(30);
    expect(summary.byTool.find((item) => item.tool === 'web_search')?.calls).toBe(2);

    const start = Date.now() - 60_000;
    expect(ledger.costSince(start)).toBeGreaterThan(0);
    expect(ledger.callsSince(start, 'deepseek')).toBe(2);
    expect(ledger.callsSince(start, 'bing')).toBe(0);

    const recent = ledger.recent(2);
    expect(recent).toHaveLength(2);
    expect(recent[0]!.tool).toBe('web_fetch');
  });

  it('prunes old rows and clears the log', async () => {
    const storage = await makeStorage();
    const ledger = new CallLedger(storage.db, 7);
    storage.db
      .prepare('INSERT INTO ext_research_calls (ts, tool, service, ok, status, query, ms, cost, results) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(Date.now() - 30 * 24 * 60 * 60 * 1000, 'web_search', 'bing', 1, 'ok', '老记录', 10, 0, 1);
    ledger.record({ tool: 'web_search', service: 'bing', status: 'ok', query: '新记录', ms: 10, cost: 0, results: 1 });
    expect(ledger.list({ limit: 10 }).total).toBe(2);
    expect(ledger.prune()).toBeGreaterThanOrEqual(1);
    expect(ledger.list({ limit: 10 }).total).toBe(1);
    expect(ledger.clear()).toBe(1);
    expect(ledger.list({ limit: 10 }).total).toBe(0);
  });
});

describe('ext-research budget guard', () => {
  function makeGuard(overrides: Partial<ConstructorParameters<typeof BudgetGuard>[0]> = {}) {
    let cost = 0;
    let calls = 0;
    const guard = new BudgetGuard({
      dailyLimit: 0,
      monthlyLimit: 0,
      caps: {},
      circuitThreshold: 3,
      cooldownMs: 60_000,
      exchangeRate: 7.2,
      overrides: {},
      stats: {
        costSince: () => cost,
        callsSince: () => calls,
      },
      now: () => Date.now(),
      ...overrides,
    });
    return {
      guard,
      setCost: (value: number) => { cost = value; },
      setCalls: (value: number) => { calls = value; },
    };
  }

  it('checks enabled/configured, per-service caps and daily/monthly budgets', () => {
    const { guard, setCost, setCalls } = makeGuard({ dailyLimit: 0.05, monthlyLimit: 1, caps: { tavily: 2 } });
    expect(guard.check('deepseek', { enabled: false, configured: true })).toMatchObject({ ok: false, code: 'off' });
    expect(guard.check('deepseek', { enabled: true, configured: false })).toMatchObject({ ok: false, code: 'nokey' });
    expect(guard.check('deepseek', { enabled: true, configured: true }).ok).toBe(true);

    setCalls(2);
    expect(guard.check('tavily', { enabled: true, configured: true })).toMatchObject({ ok: false, code: 'cap' });

    setCost(0.05);
    expect(guard.check('deepseek', { enabled: true, configured: true })).toMatchObject({ ok: false, code: 'budget' });
  });

  it('opens the circuit after consecutive failures and recovers on success', () => {
    const { guard } = makeGuard();
    guard.recordFailure('deepseek');
    guard.recordFailure('deepseek');
    expect(guard.circuit('deepseek').open).toBe(false);
    guard.recordFailure('deepseek');
    expect(guard.circuit('deepseek').open).toBe(true);
    expect(guard.check('deepseek', { enabled: true, configured: true })).toMatchObject({ ok: false, code: 'circuit' });
    guard.recordSuccess('deepseek');
    expect(guard.check('deepseek', { enabled: true, configured: true }).ok).toBe(true);
  });

  it('reserves in-flight calls so concurrent requests cannot overshoot the cap', () => {
    const { guard, setCalls } = makeGuard({ caps: { tavily: 2 } });
    setCalls(1);
    expect(guard.check('tavily', { enabled: true, configured: true }).ok).toBe(true);
    guard.hold('tavily');
    expect(guard.check('tavily', { enabled: true, configured: true })).toMatchObject({ ok: false, code: 'cap' });
    guard.release('tavily');
    expect(guard.check('tavily', { enabled: true, configured: true }).ok).toBe(true);
  });
});

describe('ext-research lanes/pricing/format', () => {
  it('classifies tech questions and normalizes order lists', () => {
    expect(classifyLane('这段 TypeScript 报错怎么修')).toBe('tech');
    expect(classifyLane('今天有什么科技新闻')).toBe('general');
    expect(parseOrder('tavily, deepseek ,unknown', DEFAULT_ORDERS.general).slice(0, 2)).toEqual(['tavily', 'deepseek']);
    const order = parseOrder('bing', DEFAULT_ORDERS.tech);
    expect(order[0]).toBe('bing');
    expect(new Set(order).size).toBe(order.length);
    expect(order.length).toBe(5);
  });

  it('renders a deterministic guide mentioning primary services', () => {
    const text = guideText(DEFAULT_ORDERS, { deepseek: true, tavily: true, searxng: false, bing: true, duckduckgo: true });
    expect(text).toContain('搜索分工');
    expect(text).toContain('DeepSeek');
    expect(text).toContain('Tavily');
    expect(text).toBe(guideText(DEFAULT_ORDERS, { deepseek: true, tavily: true, searxng: false, bing: true, duckduckgo: true }));
  });

  it('computes costs in CNY with overrides and formats money', () => {
    expect(costOf('deepseek', 1000, { exchangeRate: 7.2, overrides: {} })).toBeCloseTo(5, 6);
    expect(costOf('tavily', 1000, { exchangeRate: 7.2, overrides: {} })).toBeCloseTo(8 * 7.2, 6);
    expect(costOf('bing', 1000, { exchangeRate: 7.2, overrides: {} })).toBe(0);
    expect(parsePriceOverrides('tavily=56\nbing=0')).toEqual({ tavily: 56, bing: 0 });
    expect(costOf('tavily', 1000, { exchangeRate: 7.2, overrides: { tavily: 56 } })).toBeCloseTo(56, 6);
    expect(formatMoney(0.02)).toContain('0.02');
  });

  it('formats search results with citations and optional content', () => {
    expect(formatResults('q', [])).toContain('没有搜到');
    const text = formatResults('q', [{ title: 'T', url: 'https://u.example.com', snippet: 'S', content: 'C' }], true, 'DeepSeek');
    expect(text).toContain('[1] T');
    expect(text).toContain('来自 DeepSeek');
    expect(text).toContain('正文摘录');
  });

  it('normalizes settings with defaults and overrides', () => {
    const settings = normalizeSettings({ apiKeys: ['k1', 'k1'], tavilyApiKey: 'tk', dailyBudget: 3, serviceCaps: 'tavily=1000' });
    expect(settings.services.deepseek.apiKeys).toEqual(['k1']);
    expect(settings.services.tavily.apiKey).toBe('tk');
    expect(settings.dailyLimit).toBe(3);
    expect(settings.caps.tavily).toBe(1000);
    expect(settings.orders.tech[0]).toBe('tavily');
    expect(settings.services.searxng.enabled).toBe(false);
  });
});
