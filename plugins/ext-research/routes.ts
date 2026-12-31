import type { Context, WebuiRequest } from '#kenshio/sdk';
import type { BudgetGuard } from './budget.ts';
import { SERVICE_IDS, SERVICE_LABELS, formatMoney, costOf, isServiceId, type ServiceId } from './budget.ts';
import type { ResearchSettings } from './config.ts';
import type { CallLedger } from './ledger.ts';
import { isConfigured, searchWithService } from './providers.ts';
import { classifyLane, type Lane, type SearchRouter } from './router.ts';
import type { ResearchResult, ResearchRunner } from './tools.ts';

export interface RouteDeps {
  pluginName: string;
  research: ResearchRunner;
  settings: ResearchSettings;
  router: SearchRouter;
  ledger: CallLedger;
  budget: BudgetGuard;
}

export type WebuiDeps = RouteDeps;

const STATUS_TEXT: Record<string, string> = {
  ok: '正常',
  off: '已关闭',
  nokey: '未配置',
  circuit: '熔断暂停',
  cap: '本月达上限',
  budget: '超预算暂停',
};

function monthStart(now = Date.now()): number {
  const date = new Date(now);
  date.setDate(1);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function dayStart(now = Date.now()): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function overview(deps: RouteDeps) {
  const { ledger, router, budget, settings } = deps;
  const availability = router.availability();
  const start = monthStart();
  const services = SERVICE_IDS.map((id) => {
    const state = availability[id]!;
    const lastError = ledger.list({ service: id, limit: 1 }).items[0]?.error ?? '';
    const cap = settings.caps[id] ?? 0;
    return {
      id,
      label: SERVICE_LABELS[id],
      enabled: state.enabled,
      configured: state.configured,
      status: state.code,
      statusText: STATUS_TEXT[state.code] ?? state.code,
      statusMessage: state.message,
      monthCalls: ledger.callsSince(start, id),
      monthCost: ledger.costSince(start, id),
      cap,
      capUsed: cap > 0 ? ledger.callsSince(start, id) : 0,
      circuitOpen: budget.circuit(id).open,
      lastError,
    };
  });
  return {
    month: {
      calls: ledger.callsSince(start),
      successCalls: ledger.successCallsSince(start),
      cost: ledger.costSince(start),
      limit: settings.monthlyLimit,
      dailyCost: ledger.costSince(dayStart()),
      dailyLimit: settings.dailyLimit,
    },
    services,
    lanes: { general: router.order('general'), tech: router.order('tech'), fetch: router.order('fetch') },
    recent: ledger.recent(5),
  };
}

function usage(deps: RouteDeps, req: WebuiRequest) {
  const days = Math.max(1, Math.min(90, Number(req.query?.days) || 30));
  const summary = deps.ledger.summary(days);
  return {
    days: summary.days,
    byService: summary.byService.map((item) => ({
      ...item,
      label: isServiceId(item.id) ? SERVICE_LABELS[item.id] : item.id,
    })),
    byTool: summary.byTool,
    total: summary.total,
  };
}

function calls(deps: RouteDeps, req: WebuiRequest) {
  const query = req.query ?? {};
  const result = deps.ledger.list({
    limit: Number(query.limit) || 20,
    offset: Number(query.offset) || 0,
    service: String(query.service ?? '').trim() || undefined,
    tool: String(query.tool ?? '').trim() || undefined,
    status: String(query.status ?? '').trim() || undefined,
    q: String(query.q ?? '').trim() || undefined,
  });
  return {
    total: result.total,
    items: result.items.map((item) => ({
      id: item.id,
      ts: item.ts,
      tool: item.tool,
      service: item.service,
      ok: item.ok,
      status: item.status,
      query: item.query,
      ms: item.ms,
      cost: item.cost,
      results: item.results,
      error: item.error,
      firstResult: item.firstTitle ? { title: item.firstTitle, url: item.firstUrl } : null,
      attempts: item.attempts,
    })),
  };
}

async function testService(deps: RouteDeps, req: WebuiRequest) {
  const service = String(req.body?.service ?? '').trim();
  if (!isServiceId(service)) return { ok: false, error: '未知服务' };
  const cfg = deps.settings.services[service as ServiceId];
  if (!cfg.enabled) return { ok: false, error: '该服务已关闭，先在设置里打开再测' };
  if (!isConfigured(service, cfg)) return { ok: false, error: '该服务还没配置 Key 或地址，先补全再测' };
  const started = Date.now();
  try {
    const hits = await searchWithService({
      ...cfg,
      service,
      query: 'Kenshio 联网搜索连通性测试',
      count: 3,
      ...(deps.settings.fetchImpl ? { fetchImpl: deps.settings.fetchImpl } : {}),
      timeoutMs: deps.settings.timeoutMs,
    });
    const ms = Date.now() - started;
    deps.ledger.record({ tool: 'test', service, status: 'ok', query: '连通性测试', ms, cost: 0, results: hits.length });
    deps.budget.recordSuccess(service);
    return { ok: true, ms, results: hits.length };
  } catch (err) {
    const ms = Date.now() - started;
    const message = err instanceof Error ? err.message : String(err);
    deps.ledger.record({ tool: 'test', service, status: 'error', query: '连通性测试', ms, cost: 0, error: message });
    return { ok: false, ms, error: message };
  }
}

/** 注册「搜索与研究」扩展页 + 页面 API。webui 服务缺失时安静跳过（纯工具模式）。 */
export function registerResearchWebui(ctx: Context, deps: WebuiDeps): void {
  const webui = ctx.get('webui');
  if (!webui) return;
  webui.registerPage({
    pluginName: deps.pluginName,
    title: '搜索与研究',
    group: 'extension',
    icon: '🔎',
    tooltip: '搜索服务状态、分工顺序、用量花费与调用日志',
    view: 'research',
  });
  registerResearchRoutes(ctx, deps);
}

/** 注册扩展页面 API（全部挂在 `/api/ext/<plugin>/`）。 */
export function registerResearchRoutes(ctx: Context, deps: RouteDeps): void {
  const webui = ctx.get('webui');
  if (!webui) return;
  const { pluginName } = deps;
  // 只有控制台主动发起的研究才可进入这里。聊天工具没有报告缓存访问入口。
  const cache = ctx.storage.cache(pluginName);
  const cacheKey = 'studio-reports-v1';
  const ttl = 7 * 86_400_000;
  type Report = ResearchResult & { id: string; question: string; createdAt: number };
  const list = () => (cache.get<Report[]>(cacheKey) ?? []).filter((row) => row.createdAt > Date.now() - ttl);
  const active = new Map<string, AbortController>();
  webui.registerRoute(pluginName, 'GET', '/reports', () => ({ reports: list() }));
  webui.registerRoute(pluginName, 'POST', '/reports/cancel', (req) => {
    const controller = active.get(String(req.body?.id));
    controller?.abort();
    return { ok: Boolean(controller) };
  });
  webui.registerRoute(pluginName, 'POST', '/reports/run', async (req, res) => {
    const id = String(req.body?.id ?? '');
    const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
    if (!question || question.length > 500) return { ok: false, error: '请输入 1–500 字的研究问题' };
    if (!/^[\da-f]{32}$/i.test(id) || active.has(id) || list().some((r) => r.id === id)) return { ok: false, error: '请求编号无效或重复' };
    if (active.size >= 2) return { ok: false, error: '已有两项研究正在进行，请稍后再试' };
    const controller = new AbortController();
    active.set(id, controller);
    const cancel = () => controller.abort();
    res?.once?.('close', cancel);
    try {
      const result = await deps.research(question, `sys:studio-research:${id}`, controller.signal);
      controller.signal.throwIfAborted();
      if (!result.sources.length) return { ok: false, error: '没有可用资料，请检查服务、预算或调整关键词' };
      const report = { ...result, id, question, createdAt: Date.now() };
      const reports = [report, ...list()].slice(0, 12);
      cache.set(cacheKey, reports, ttl);
      return { ok: true, reports };
    } catch (err) {
      return { ok: false, error: controller.signal.aborted || (err instanceof Error && err.name === 'AbortError') ? '研究已取消' : '研究未完成，请稍后再试' };
    } finally {
      res?.off?.('close', cancel);
      active.delete(id);
    }
  });
  webui.registerRoute(pluginName, 'GET', '/overview', () => overview(deps));
  webui.registerRoute(pluginName, 'GET', '/usage', (req) => usage(deps, req));
  webui.registerRoute(pluginName, 'GET', '/calls', (req) => calls(deps, req));
  webui.registerRoute(pluginName, 'POST', '/calls/clear', () => ({ ok: true, deleted: deps.ledger.clear() }));
  webui.registerRoute(pluginName, 'GET', '/calls/export', (req) => {
    const limit = Math.max(1, Math.min(5_000, Number(req.query?.limit) || 5_000));
    const rows = deps.ledger.listForExport(limit);
    return { ok: true, total: rows.length, content: rows.map((row) => JSON.stringify(row)).join('\n') };
  });
  webui.registerRoute(pluginName, 'POST', '/test', (req) => testService(deps, req));
  webui.registerRoute(pluginName, 'POST', '/circuit/reset', (req) => {
    const raw = String(req.body?.service ?? '').trim();
    if (raw && raw !== 'all' && !isServiceId(raw)) return { ok: false, error: '未知服务' };
    const service = raw && raw !== 'all' ? raw as ServiceId : undefined;
    deps.budget.reset(service);
    return { ok: true, service: service ?? 'all', availability: deps.router.availability() };
  });
  webui.registerRoute(pluginName, 'POST', '/try', async (req) => {
    const query = String(req.body?.query ?? '').trim();
    if (!query) return { ok: false, error: '搜索关键词不能为空' };
    if (query.length > 256) return { ok: false, error: '搜索关键词过长（上限 256 字）' };
    const rawLane = String(req.body?.lane ?? '').trim();
    const lane: Lane | undefined = rawLane === 'general' || rawLane === 'tech' ? rawLane : classifyLane(query);
    const count = Math.max(1, Math.min(20, Number(req.body?.count) || 5));
    const started = Date.now();
    try {
      // router 内部按真实尝试只记一次账；/try 不再额外补记，避免双计。
      const outcome = await deps.router.search({ tool: 'try', query, lane, count });
      return {
        ok: true, query, lane, via: outcome.via, ms: Date.now() - started,
        attempts: outcome.attempts,
        hits: outcome.hits.map((hit) => ({ title: hit.title, url: hit.url, snippet: hit.snippet, ...(hit.content ? { content: hit.content.slice(0, 1_200) } : {}) })),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: message,
        attempts: error && typeof error === 'object' && 'attempts' in error ? (error as { attempts?: unknown }).attempts : [],
      };
    }
  });
}

export { formatMoney, costOf };
