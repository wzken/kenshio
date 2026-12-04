import { configureSystemProxy, pluginLogger, systemProxyFetch, type Context } from '#kenshio/sdk';
import { BudgetGuard } from './budget.ts';
import { normalizeSettings, schema } from './config.ts';
import { CallLedger } from './ledger.ts';
import { SearchRouter, buildFailoverFeedback } from './router.ts';
import { registerResearchTools } from './tools.ts';
import { registerResearchWebui } from './routes.ts';

export const name = 'ext-research';
export const inject = { required: ['pipeline', 'storage'], optional: ['webui', 'llm'] };
export { schema };

const GUIDE_TOOL_NAMES = new Set(['web_search', 'deep_research']);

/** 联网研究：多引擎搜索 + 自动换家 + 用量/预算 + 扩展页面。 */
export function apply(ctx: Context, config: Record<string, unknown> = {}): void {
  const injected = config.__systemSettings;
  const systemSettings = injected && typeof injected === 'object' && !Array.isArray(injected)
    ? injected as Record<string, unknown>
    : {};
  const settings = normalizeSettings({
    ...config,
    ...(config.httpProxy === undefined && typeof systemSettings.httpProxy === 'string'
      ? { httpProxy: systemSettings.httpProxy }
      : {}),
    ...(config.noProxy === undefined && Array.isArray(systemSettings.noProxy)
      ? { noProxy: systemSettings.noProxy }
      : {}),
  });
  configureSystemProxy(settings);
  const runtimeSettings: typeof settings = settings.fetchImpl
    ? settings
    : { ...settings, fetchImpl: systemProxyFetch };
  if (!settings.enabled) return;
  const log = pluginLogger(ctx, name);

  const storage = ctx.get('storage');
  if (!storage) {
    log.warn('storage 服务不可用，联网研究插件未启用');
    return;
  }
  const ledger = new CallLedger(storage.db, settings.callLogDays);
  ledger.prune();
  const budget = new BudgetGuard({
    dailyLimit: settings.dailyLimit,
    monthlyLimit: settings.monthlyLimit,
    caps: settings.caps,
    circuitThreshold: settings.circuitThreshold,
    cooldownMs: settings.cooldownMs,
    exchangeRate: settings.exchangeRate,
    overrides: settings.priceOverrides,
    stats: {
      costSince: (since, service) => ledger.costSince(since, service),
      callsSince: (since, service) => ledger.callsSince(since, service),
    },
  });
  const router = new SearchRouter({
    services: settings.services,
    orders: settings.orders,
    timeoutMs: settings.timeoutMs,
    count: settings.count,
    needContent: settings.needContent,
    exchangeRate: settings.exchangeRate,
    priceOverrides: settings.priceOverrides,
    ledger,
    budget,
    ...(runtimeSettings.fetchImpl ? { fetchImpl: runtimeSettings.fetchImpl } : {}),
    log: (message) => log.warn(message),
  });

  registerResearchTools(ctx, { ctx, router, settings: runtimeSettings, dataDir: storage.dataDir, log });
  registerResearchWebui(ctx, {
    pluginName: name,
    settings: runtimeSettings,
    router,
    ledger,
    budget,
  });

  // 分工提示：只在本轮真的注入了搜索工具时写进本轮临时槽位（不进 L1 历史，不破坏系统提示缓存）。
  if (settings.guideEnabled) {
    ctx.on('bot/prepare-context', (req) => {
      const tools = Array.isArray(req.tools) ? req.tools : [];
      if (!tools.some((tool) => GUIDE_TOOL_NAMES.has(tool.name))) return;
      req.contextSlots[name] = router.guide();
    });
  }

  // 失败换家：工具结果是「失败/没搜到」时补一句可用替代，模型同一轮就能换个引擎继续。
  ctx.on('tools/post-execute', (exec, result) =>
    buildFailoverFeedback(exec.toolName, typeof result === 'string' ? result : '', (toolName) => router.failoverAdvice(toolName)),
  );

  const timer = setInterval(() => {
    try {
      ledger.prune();
    } catch (err) {
      log.warn(`prune research calls failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, 6 * 60 * 60_000);
  timer.unref?.();
  ctx.effect(() => () => clearInterval(timer));

  const ready = Object.values(router.availability()).filter((item) => item.ok).length;
  log.info(`联网研究已启用：${ready} 个可用搜索服务，日志保留 ${settings.callLogDays} 天`);
}
