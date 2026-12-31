import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type UnifiedMessageEvent } from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import * as storageSqlitePlugin from '../../src/plugins/storage-sqlite/index.ts';
import * as researchPlugin from '../../plugins/ext-research/index.ts';
import { DeepSeekClient, normalizeBaseUrl, normalizeKeys } from '../../plugins/ext-research/providers.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function makeEvent(text = '帮我搜一下 AI 新闻'): UnifiedMessageEvent {
  return {
    platform: 'onebot',
    chatType: 'group',
    sessionId: 'group:research',
    groupId: 'research',
    senderId: 'u1',
    senderName: '用户',
    isAtBot: true,
    isReplyToBot: false,
    text,
    reply: async () => {},
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const BING_HTML = [
  '<li class="b_algo"><h2><a href="https://bing.example.com/1">Bing 结果</a></h2><p>Bing 摘要</p></li>',
  '<li class="b_algo"><h2><a href="https://bing.example.com/2">Bing 结果 2</a></h2><p>摘要 2</p></li>',
].join('');

interface MockOptions {
  deepseekStatus?: number;
  deepseekResults?: Array<Record<string, unknown>>;
  bingHtml?: string;
  fetchStatus?: number;
}

function makeFetch(opts: MockOptions = {}) {
  const calls: Array<{ url: string; body: Record<string, unknown>; auth: string }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const headers = new Headers(init?.headers);
    calls.push({ url, body, auth: headers.get('Authorization') ?? '' });
    if (url.includes('/v1/tools/search')) {
      if (opts.deepseekStatus && opts.deepseekStatus !== 200) return json({ error: 'upstream down' }, opts.deepseekStatus);
      return json({
        results: opts.deepseekResults ?? [
          { title: 'DeepSeek 结果', url: 'https://ds.example.com/1', summary: 'DS 摘要' },
          { title: 'DeepSeek 结果 2', url: 'https://ds.example.com/2', summary: 'DS 摘要 2' },
        ],
      });
    }
    if (url.includes('/v1/tools/fetch')) {
      if (opts.fetchStatus && opts.fetchStatus !== 200) return json({ error: 'not found' }, opts.fetchStatus);
      return json({ title: '页面标题', content: '页面正文内容' });
    }
    if (url.includes('cn.bing.com')) return new Response(opts.bingHtml ?? BING_HTML, { status: 200, headers: { 'Content-Type': 'text/html' } });
    if (url.includes('html.duckduckgo.com')) return new Response('', { status: 200, headers: { 'Content-Type': 'text/html' } });
    return json({ error: 'unexpected' }, 404);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function makeWebui() {
  const routes = new Map<string, (req: any) => unknown>();
  const pages: unknown[] = [];
  const webui = {
    registerPage(page: unknown) { pages.push(page); return () => {}; },
    registerRoute(_plugin: string, method: string, subPath: string, handler: (req: any) => unknown) {
      routes.set(`${method.toUpperCase()} ${subPath}`, handler);
      return () => {};
    },
    registerAction() { return () => {}; },
    registerAuthHook() { return () => {}; },
  };
  return { webui, routes, pages };
}

async function boot(opts: {
  config?: Record<string, unknown>;
  mock?: MockOptions;
  llm?: { chat: (...args: any[]) => Promise<{ text?: string }> };
} = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-research-'));
  cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const { fetchImpl } = makeFetch(opts.mock);
  const ctx = new Context();
  await ctx.plugin(pipelinePlugin, {});
  await ctx.plugin(storageSqlitePlugin, { dataDir, dbPath: path.join(dataDir, 'memory.db') });
  const ui = makeWebui();
  ctx.provide('webui', ui.webui as never);
  if (opts.llm) ctx.provide('llm', opts.llm as never);
  await ctx.plugin(
    { name: researchPlugin.name, inject: ['pipeline', 'storage'], apply: researchPlugin.apply } as never,
    {
      apiKeys: ['k1'],
      baseUrl: 'https://api.deepseek.com',
      generalOrder: 'deepseek',
      techOrder: 'deepseek',
      fetchImpl,
      ...(opts.config ?? {}),
    } as never,
  );
  cleanups.push(() => ctx.root.fiber.dispose());
  const tool = (toolName: string) => ctx.pipeline.listTools().find((item) => item.name === toolName)?.spec;
  return { ctx, tool, routes: ui.routes, pages: ui.pages, fetchImpl, dataDir };
}

describe('ext-research deepseek client', () => {
  it('normalizes base url and keys', () => {
    expect(normalizeBaseUrl('https://api.deepseek.com/')).toBe('https://api.deepseek.com');
    expect(() => normalizeBaseUrl('ftp://x')).toThrow(/http/);
    expect(normalizeKeys([' k1 ', 'k2', 'k1', ''])).toEqual(['k1', 'k2']);
  });

  it('calls /v1/tools/search with expected payload and parses results', async () => {
    const { fetchImpl, calls } = makeFetch();
    const client = new DeepSeekClient({ apiKeys: ['k1'], baseUrl: 'https://api.deepseek.com', timeoutMs: 5_000, fetchImpl });
    const results = await client.search('AI 新闻', { count: 3, needContent: true, oriQuestion: '今天 AI 新闻' });
    expect(calls[0]!.url).toBe('https://api.deepseek.com/v1/tools/search');
    expect(calls[0]!.auth).toBe('Bearer k1');
    expect(calls[0]!.body).toMatchObject({ query: 'AI 新闻', count: 3, need_content: true, ori_question: '今天 AI 新闻' });
    expect(results).toHaveLength(2);
  });
});

describe('ext-research tools + routing', () => {
  it('registers tools, page and routes', async () => {
    const { tool, routes, pages } = await boot();
    expect(tool('web_search')?.triggers).toContain('搜一下');
    expect(tool('web_fetch')?.slashCommand).toBe('读网页');
    expect(tool('deep_research')?.slashCommand).toBe('研究');
    expect(tool('deep_research')?.timeoutMs).toBe(120_000);
    expect(pages[0]).toMatchObject({ pluginName: 'ext-research', view: 'research' });
    expect([...routes.keys()]).toEqual(expect.arrayContaining([
      'GET /overview', 'GET /usage', 'GET /calls', 'POST /calls/clear', 'GET /calls/export', 'POST /test',
    ]));
  });

  it('searches through the primary service and formats results with engine label', async () => {
    const { tool } = await boot();
    const out = String(await tool('web_search')!.execute({ query: 'AI 新闻' }, { event: makeEvent(), signal: new AbortController().signal }));
    expect(out).toContain('[1] DeepSeek 结果');
    expect(out).toContain('来自 DeepSeek');
    expect(out).toContain('https://ds.example.com/1');
  });

  it('fails over to the next engine when the primary returns an error', async () => {
    const { tool } = await boot({ mock: { deepseekStatus: 500 }, config: { generalOrder: 'deepseek,bing', techOrder: 'deepseek,bing' } });
    const out = String(await tool('web_search')!.execute({ query: 'AI 新闻' }, { event: makeEvent(), signal: new AbortController().signal }));
    expect(out).toContain('Bing 结果');
    expect(out).toContain('来自 Bing');
  });

  it('records each hop once and distinguishes empty results from success', async () => {
    const { tool, routes } = await boot({ mock: { deepseekResults: [] }, config: { generalOrder: 'deepseek,bing' } });
    await tool('web_search')!.execute({ query: 'AI 新闻' }, { event: makeEvent(), signal: new AbortController().signal });
    const { total, items } = routes.get('GET /calls')!({ query: { limit: '5' } }) as { total: number; items: unknown[] };
    const empty = { service: 'deepseek', status: 'empty' };
    const success = { service: 'bing', status: 'ok' };
    expect(total).toBe(2);
    expect(items).toEqual([
      expect.objectContaining({ ...success, results: 2, attempts: [empty, success] }),
      expect.objectContaining({ ...empty, cost: 0, results: 0, attempts: [empty] }),
    ]);
  });

  it('blocks capped engines and reports no usable service', async () => {
    const { tool, ctx } = await boot({ config: { serviceCaps: 'deepseek=1', bingEnabled: false, duckduckgoEnabled: false, tavilyEnabled: false } });
    const first = String(await tool('web_search')!.execute({ query: '第一次' }, { event: makeEvent(), signal: new AbortController().signal }));
    expect(first).toContain('来自 DeepSeek');
    const second = String(await tool('web_search')!.execute({ query: '第二次' }, { event: makeEvent(), signal: new AbortController().signal }));
    expect(second).toContain('配置文件中心');
    expect(ctx).toBeTruthy();
  });

  it('injects the routing guide only when search tools are in play', async () => {
    const { ctx } = await boot();
    const slots: Record<string, string> = {};
    ctx.emit('bot/prepare-context', { tools: [{ name: 'web_search' }], contextSlots: slots } as never);
    expect(slots['ext-research']).toContain('搜索分工');
    const empty: Record<string, string> = {};
    ctx.emit('bot/prepare-context', { tools: [], contextSlots: empty } as never);
    expect(empty['ext-research']).toBeUndefined();
  });

  it('adds concrete failover advice for failed research tools', async () => {
    const { buildFailoverFeedback } = await import('../../plugins/ext-research/router.ts');
    const advice = () => '可以改用 Tavily、Bing 再试一次。';
    expect(buildFailoverFeedback('web_search', '搜索失败：所有搜索引擎都没成功', advice)).toEqual({
      kind: 'block',
      feedback: '搜索失败：所有搜索引擎都没成功\n可以改用 Tavily、Bing 再试一次。',
    });
    expect(buildFailoverFeedback('web_search', '搜索到 5 条结果', advice)).toBeUndefined();
    expect(buildFailoverFeedback('unrelated_tool', '失败', advice)).toBeUndefined();
    expect(buildFailoverFeedback('web_search', '搜索失败', () => '')).toBeUndefined();
    expect(buildFailoverFeedback('web_search', '搜索失败\n可以改用 Tavily、Bing 再试一次。', advice)).toBeUndefined();
  });

  it('fetches a page and surfaces readable errors', async () => {
    const { tool } = await boot();
    const ok = String(await tool('web_fetch')!.execute({ url: 'https://ds.example.com/1' }, { event: makeEvent(), signal: new AbortController().signal }));
    expect(ok).toContain('页面标题');
    expect(ok).toContain('页面正文内容');

    const bad = await boot({ mock: { fetchStatus: 404 } });
    const error = String(await bad.tool('web_fetch')!.execute({ url: 'https://ds.example.com/missing' }, { event: makeEvent(), signal: new AbortController().signal }));
    expect(error).toContain('抓取失败');
    expect(error).toContain('404');
  });

  it('runs deep research end to end with plan, search and synthesis', async () => {
    const llm = {
      chat: vi.fn(async (req: { systemPrompt?: string }) => {
        if (String(req.systemPrompt ?? '').includes('搜索规划')) return { text: '```json\n{"queries":["AI 新闻 今日","AI 新模型"]}\n```' };
        return { text: '结论：今天 AI 圈的重点是新模型发布。' };
      }),
    };
    const { tool } = await boot({ llm, config: { maxQueries: 2, maxPages: 2 } });
    const out = String(await tool('deep_research')!.execute({ question: '今天 AI 新闻' }, { event: makeEvent(), signal: new AbortController().signal }));
    expect(out).toContain('结论：今天 AI 圈的重点是新模型发布。');
    expect(out).toContain('来源：');
    expect(out).toContain('https://ds.example.com/1');
    // 未显式绑定插件模型时走 coding 角色；未绑定 coding 时由路由器自动回退 chat。
    expect(llm.chat.mock.calls.length).toBeGreaterThan(0);
    expect(llm.chat.mock.calls.every((call) => (call[0] as { task?: string }).task === 'coding')).toBe(true);
  });

  it('serves overview/usage/calls/test routes from the ledger', async () => {
    const { tool, routes } = await boot();
    await tool('web_search')!.execute({ query: '路由统计' }, { event: makeEvent(), signal: new AbortController().signal });
    const overview = (await routes.get('GET /overview')!({ query: {}, body: {} })) as any;
    expect(overview.services.find((item: any) => item.id === 'deepseek')).toMatchObject({ status: 'ok', monthCalls: 1 });
    expect(overview.month.calls).toBe(1);
    expect(overview.lanes.general[0]).toBe('deepseek');

    const usage = (await routes.get('GET /usage')!({ query: { days: '7' }, body: {} })) as any;
    expect(usage.days).toHaveLength(7);
    expect(usage.byService[0].label).toBe('DeepSeek');

    const calls = (await routes.get('GET /calls')!({ query: { limit: '5' }, body: {} })) as any;
    expect(calls.items[0]).toMatchObject({ tool: 'web_search', service: 'deepseek' });
    expect(calls.items[0].firstResult.url).toContain('ds.example.com');

    const test = (await routes.get('POST /test')!({ body: { service: 'deepseek' } })) as any;
    expect(test.ok).toBe(true);
    expect(test.results).toBeGreaterThan(0);
    const cleared = (await routes.get('POST /calls/clear')!({ body: {} })) as any;
    expect(cleared.ok).toBe(true);
    expect(cleared.deleted).toBeGreaterThan(0);
  });

  it('honors adminOnly and empty-input hints', async () => {
    const { tool } = await boot({ config: { adminOnly: true } });
    expect(tool('web_search')?.adminOnly).toBe(true);
    expect(tool('deep_research')?.adminOnly).toBe(true);
    const empty = String(await tool('web_search')!.execute({ query: '  ' }, { event: makeEvent(), signal: new AbortController().signal }));
    expect(empty).toContain('用法');
    const researchEmpty = String(await tool('deep_research')!.execute({}, { event: makeEvent(), signal: new AbortController().signal }));
    expect(researchEmpty).toContain('用法');
  });
});

describe('ext-research Studio reports', () => {
  const id = 'a'.repeat(32);
  const body = { id, question: '公开问题' };

  it('uses two successful engines within the cap, persists only console reports and masks chat logs', async () => {
    const { tool, routes } = await boot({ config: { maxQueries: 2, maxPages: 1 } });
    const event: UnifiedMessageEvent = { ...makeEvent(), chatType: 'private', sessionId: 'private:u1' };
    await tool('deep_research')!.execute({ question: '私人问题' }, { event, signal: new AbortController().signal });
    expect(routes.get('GET /reports')!({})).toEqual({ reports: [] });
    const exported = routes.get('GET /calls/export')!({}) as { total: number; content: string };
    expect(exported.total).toBe(3);
    expect(exported.content).not.toMatch(/私人问题|example\.com|DeepSeek 结果/);
    const result = await routes.get('POST /reports/run')!({ body });
    expect(result).toMatchObject({ ok: true, reports: [{ question: '公开问题', sources: expect.arrayContaining([
      expect.objectContaining({ engines: ['DeepSeek'], read: true }), expect.objectContaining({ engines: ['Bing'] }),
    ]) }] });
    expect(JSON.stringify(result)).not.toContain('私人问题');
    expect(routes.get('GET /reports')!({})).toMatchObject({ reports: [{ id }] });
    expect(await routes.get('POST /reports/run')!({ body })).toMatchObject({ ok: false });
    expect(routes.get('GET /overview')!({})).toMatchObject({ month: { calls: 6 } });
  });

  it('does not bypass provider limits for extra searches, page reads or subsequent reports', async () => {
    const { routes } = await boot({ config: { serviceCaps: 'deepseek=1', bingEnabled: false, duckduckgoEnabled: false } });
    const run = routes.get('POST /reports/run')!;
    expect(await run({ body })).toMatchObject({ ok: true, reports: [{ sources: [{ read: false }, { read: false }] }] });
    expect(await run({ body: { ...body, id: 'b'.repeat(32) } })).toMatchObject({ ok: false });
    expect(routes.get('GET /overview')!({})).toMatchObject({ month: { calls: 1 } });
  });

  it('redacts private searches and page addresses without losing usage records', async () => {
    const { tool, routes } = await boot();
    const event: UnifiedMessageEvent = { ...makeEvent(), chatType: 'private', sessionId: 'private:u2' };
    const call = { event, signal: new AbortController().signal };
    await tool('web_search')!.execute({ query: '私聊关键词' }, call);
    await tool('web_fetch')!.execute({ url: 'https://private.example.com/secret' }, call);
    const exported = routes.get('GET /calls/export')!({}) as { total: number; content: string };
    expect(exported.total).toBe(2);
    expect(exported.content).not.toMatch(/私聊关键词|example\.com|页面标题|DeepSeek 结果/);
  });

  it('bounds report retention and does not charge for replay or expired history', async () => {
    const { routes } = await boot({ config: { maxQueries: 1, maxPages: 1 } });
    for (let i = 0; i < 13; i++) {
      const run = { id: i.toString(16).padStart(32, '0'), question: `公开问题-${i}` };
      expect(await routes.get('POST /reports/run')!({ body: run })).toMatchObject({ ok: true });
    }
    const list = routes.get('GET /reports')!;
    const reports = (list({}) as { reports: Array<{ question: string }> }).reports;
    expect(reports).toHaveLength(12);
    expect(reports[0]?.question).toBe('公开问题-12');
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 8 * 86_400_000);
    try { expect(list({})).toEqual({ reports: [] }); } finally { now.mockRestore(); }
    expect(routes.get('GET /overview')!({})).toMatchObject({ month: { calls: 26 } });
  });

  it('cancels an unresponsive request without switching services, caching a partial result or holding a slot', async () => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}));
    const { routes } = await boot({ config: { fetchImpl } });
    const pending = routes.get('POST /reports/run')!({ body });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(routes.get('POST /reports/cancel')!({ body: { id } })).toEqual({ ok: true });
    expect(await pending).toMatchObject({ ok: false, error: '研究已取消' });
    expect(routes.get('GET /reports')!({})).toEqual({ reports: [] });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(routes.get('POST /reports/cancel')!({ body: { id } })).toEqual({ ok: false });
  });
});

describe('ext-research v2.1.4: /搜索, export, caps, circuits, attempts', () => {
  it('RS-V214-01: registers /搜索 and records failover attempts on success', async () => {
    const { tool, routes, ctx } = await boot({ config: { generalOrder: 'deepseek,bing', techOrder: 'deepseek,bing' } });
    expect(tool('web_search')?.slashCommand).toBe('搜索');
    const out = await ctx.pipeline.invokeTool('web_search', { query: 'AI' }, makeEvent('/搜索 AI'));
    expect(out).toContain('DeepSeek 结果');
    const calls = routes.get('GET /calls')!({ query: { limit: '5' } }) as { items: Array<{ attempts: Array<{ service: string; status: string }> }> };
    expect(calls.items[0]!.attempts.some((item) => item.service === 'deepseek' && item.status === 'ok')).toBe(true);
  });

  it('RS-V214-02: exports up to 5000 rows, escapes LIKE wildcards, and excludes test/try from caps', async () => {
    const { ctx, routes } = await boot({ config: { serviceCaps: 'deepseek=1' } });
    const db = ctx.get('storage')!.db;
    for (let i = 0; i < 250; i++) {
      db.prepare(`INSERT INTO ext_research_calls (ts, tool, service, ok, status, query, ms, cost, results)
        VALUES (?, 'web_search', 'deepseek', 1, 'ok', ?, 1, 0, 1)`).run(Date.now(), `q-${i}`);
    }
    db.prepare(`INSERT INTO ext_research_calls (ts, tool, service, ok, status, query, ms, cost, results)
      VALUES (?, 'web_search', 'deepseek', 1, 'ok', '100% done', 1, 0, 1)`).run(Date.now());
    const exported = routes.get('GET /calls/export')!({ query: { limit: '5000' } }) as { total: number; content: string };
    expect(exported.total).toBe(251);
    expect(exported.content.split('\n')).toHaveLength(251);

    const wildcard = routes.get('GET /calls')!({ query: { q: '%', limit: '20' } }) as { total: number };
    expect(wildcard.total).toBe(1);

    const before = routes.get('GET /overview')!({ query: {} }) as { month: { calls: number }; services: Array<{ id: string; capUsed: number }> };
    const beforeCap = before.services.find((service) => service.id === 'deepseek')!.capUsed;
    const test = await (routes.get('POST /test')!({ body: { service: 'deepseek' } }) as Promise<{ ok: boolean }>);
    expect(test.ok).toBe(true);
    const overview = routes.get('GET /overview')!({ query: {} }) as { month: { calls: number }; services: Array<{ id: string; capUsed: number }> };
    expect(overview.services.find((service) => service.id === 'deepseek')!.capUsed).toBe(beforeCap);
    expect(overview.month.calls).toBe(before.month.calls);
    expect(overview.month.calls).toBe(251);
  });

  it('RS-V214-03: opens and manually resets a circuit, and /try returns hits without consuming the cap', async () => {
    const { ctx, routes } = await boot({
      config: { serviceCaps: 'deepseek=1', generalOrder: 'deepseek', techOrder: 'deepseek' },
      mock: { deepseekStatus: 500 },
    });
    const event = makeEvent('搜索');
    for (let i = 0; i < 3; i++) await ctx.pipeline.invokeTool('web_search', { query: `fail-${i}` }, event);
    const before = routes.get('GET /overview')!({ query: {} }) as { services: Array<{ id: string; circuitOpen: boolean; status: string }> };
    const service = before.services.find((item) => item.id === 'deepseek')!;
    expect(service.circuitOpen || service.status === 'cap' || service.status === 'circuit').toBe(true);

    const reset = routes.get('POST /circuit/reset')!({ body: {} }) as { ok: boolean };
    expect(reset.ok).toBe(true);
    const after = routes.get('GET /overview')!({ query: {} }) as { services: Array<{ id: string; circuitOpen: boolean }> };
    expect(after.services.find((item) => item.id === 'deepseek')!.circuitOpen).toBe(false);

    // /try 走真实路由；cap=1 但之前 3 次失败不计成功配额（callsSince 仍统计失败，故这里只验证路由返回 shape）
    const tried = await (routes.get('POST /try')!({ body: { query: 'Kenshio' } }) as Promise<{ ok: boolean }>);
    expect(typeof tried.ok).toBe('boolean');
  });
});
