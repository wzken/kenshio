import { normalizeNoProxy, type ModelSlotValue, type PluginConfigSchema } from '#kenshio/sdk';
import { normalizeBaseUrl, normalizeKeys, type ServiceRuntimeConfig } from './providers.ts';
import { parseCaps, parsePriceOverrides, SERVICE_IDS, type ServiceId } from './budget.ts';
import { DEFAULT_ORDERS, parseOrder, type Lane } from './router.ts';

export interface ResearchSettings {
  enabled: boolean;
  services: Record<ServiceId, ServiceRuntimeConfig>;
  orders: Record<Lane, ServiceId[]>;
  timeoutMs: number;
  count: number;
  needContent: boolean;
  maxQueries: number;
  maxPages: number;
  pageMaxChars: number;
  model?: ModelSlotValue;
  dailyLimit: number;
  monthlyLimit: number;
  caps: Partial<Record<ServiceId, number>>;
  priceOverrides: Partial<Record<ServiceId, number>>;
  exchangeRate: number;
  circuitThreshold: number;
  cooldownMs: number;
  callLogDays: number;
  guideEnabled: boolean;
  adminOnly: boolean;
  httpProxy: string;
  noProxy: string[];
  /** 测试注入。 */
  fetchImpl?: typeof fetch;
}

function num(raw: unknown, fallback: number, min: number, max: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function text(raw: unknown): string {
  return String(raw ?? '').trim();
}

export function normalizeSettings(config: Record<string, unknown> = {}): ResearchSettings {
  let baseUrl = 'https://api.deepseek.com';
  try {
    baseUrl = normalizeBaseUrl(config.baseUrl);
  } catch {
    /* 非法地址回落到默认值，页面保存时可再改 */
  }
  const apiKeys = normalizeKeys(config.apiKeys);
  const model = config.model && typeof config.model === 'object' && String((config.model as { uid?: unknown }).uid ?? '').trim()
    ? (config.model as ModelSlotValue)
    : undefined;
  const services: Record<ServiceId, ServiceRuntimeConfig> = {
    deepseek: { enabled: config.deepseekEnabled !== false, apiKeys, baseUrl },
    tavily: {
      enabled: config.tavilyEnabled !== false,
      apiKey: text(config.tavilyApiKey),
      baseUrl: text(config.tavilyBaseUrl),
    },
    searxng: { enabled: config.searxngEnabled === true, baseUrl: text(config.searxngBaseUrl) },
    bing: { enabled: config.bingEnabled !== false, baseUrl: text(config.bingBaseUrl) },
    duckduckgo: { enabled: config.duckduckgoEnabled !== false, baseUrl: text(config.duckduckgoBaseUrl) },
  };
  return {
    enabled: config.enabled !== false,
    services,
    orders: {
      general: parseOrder(config.generalOrder, DEFAULT_ORDERS.general),
      tech: parseOrder(config.techOrder, DEFAULT_ORDERS.tech),
      fetch: parseOrder(config.fetchOrder, DEFAULT_ORDERS.fetch),
    },
    timeoutMs: num(config.timeoutMs, 20_000, 2_000, 60_000),
    count: num(config.count, 8, 1, 20),
    needContent: config.needContent === true,
    maxQueries: num(config.maxQueries, 2, 1, 4),
    maxPages: num(config.maxPages, 3, 1, 5),
    pageMaxChars: num(config.pageMaxChars, 2_500, 500, 6_000),
    ...(model ? { model } : {}),
    dailyLimit: num(config.dailyBudget, 0, 0, 1_000_000),
    monthlyLimit: num(config.monthlyBudget, 0, 0, 10_000_000),
    caps: parseCaps(config.serviceCaps),
    priceOverrides: parsePriceOverrides(config.customPrices),
    exchangeRate: num(config.exchangeRate, 7.2, 1, 20),
    circuitThreshold: num(config.circuitThreshold, 3, 0, 10),
    cooldownMs: num(config.circuitCooldownSec, 300, 30, 3_600) * 1_000,
    callLogDays: num(config.callLogDays, 14, 1, 90),
    guideEnabled: config.guideEnabled !== false,
    adminOnly: config.adminOnly === true,
    httpProxy: text(config.httpProxy),
    noProxy: normalizeNoProxy(config.noProxy),
    ...(config.fetchImpl ? { fetchImpl: config.fetchImpl as typeof fetch } : {}),
  };
}

export { SERVICE_IDS };

export const schema: PluginConfigSchema = {
  title: '联网研究（多引擎搜索 + 自动换家 + 用量预算）',
  fields: {
    enabled: { type: 'boolean', label: '启用联网搜索与研究', default: true },
    apiKeys: { type: 'string[]', label: 'DeepSeek API Key（可填多个，失败自动轮询换 Key）', secret: true, default: [] },
    baseUrl: { type: 'string', label: 'DeepSeek 接口地址', help: '默认 https://api.deepseek.com；走中转时改这里', default: 'https://api.deepseek.com' },
    deepseekEnabled: { type: 'boolean', label: '启用 DeepSeek 搜索/抓取', default: true },
    tavilyEnabled: { type: 'boolean', label: '启用 Tavily 搜索（免费每月 1000 次，技术类更准）', default: true },
    tavilyApiKey: { type: 'string', label: 'Tavily API Key', secret: true, default: '' },
    tavilyBaseUrl: { type: 'string', label: 'Tavily 接口地址（留空用官方地址）', default: '' },
    searxngEnabled: { type: 'boolean', label: '启用 SearXNG 搜索（自建实例，免费）', default: false },
    searxngBaseUrl: { type: 'string', label: 'SearXNG 实例地址（如 https://searx.example.com）', default: '' },
    bingEnabled: { type: 'boolean', label: '启用 Bing 搜索（免 Key 的兜底）', default: true },
    bingBaseUrl: { type: 'string', label: 'Bing 地址（留空用官方地址）', default: '' },
    duckduckgoEnabled: { type: 'boolean', label: '启用 DuckDuckGo 搜索（免 Key 的兜底）', default: true },
    duckduckgoBaseUrl: { type: 'string', label: 'DuckDuckGo 地址（留空用官方地址）', default: '' },
    generalOrder: { type: 'textarea', label: '一般问题优先顺序（逗号分隔）', help: '可选 deepseek/tavily/searxng/bing/duckduckgo；失败或没结果会自动换下一家', default: 'deepseek,bing,tavily,searxng,duckduckgo' },
    techOrder: { type: 'textarea', label: '技术问题优先顺序（逗号分隔）', help: '代码/文档/报错类问题会走这个顺序', default: 'tavily,deepseek,bing,searxng,duckduckgo' },
    fetchOrder: { type: 'textarea', label: '网页抓取优先顺序（逗号分隔）', help: '目前只有 DeepSeek 与 Tavily 支持抓取，其他引擎会自动跳过', default: 'deepseek,tavily' },
    timeoutMs: { type: 'number', label: '单次搜索/抓取超时（毫秒）', default: 20_000, slider: { min: 2_000, max: 60_000, step: 1_000 } },
    count: { type: 'number', label: '搜索返回结果条数', default: 8, slider: { min: 1, max: 20, step: 1 } },
    needContent: { type: 'boolean', label: '搜索时顺便取正文（更耗配额）', default: false },
    maxQueries: { type: 'number', label: '研究时最多搜索几个查询', default: 2, slider: { min: 1, max: 4, step: 1 } },
    maxPages: { type: 'number', label: '研究时最多精读几篇网页', default: 3, slider: { min: 1, max: 5, step: 1 } },
    pageMaxChars: { type: 'number', label: '单篇正文摘录字符上限', default: 2_500, slider: { min: 500, max: 6_000, step: 250 } },
    model: { type: 'model', label: '研究归纳模型（留空=默认对话模型）', default: { uid: '' } satisfies ModelSlotValue },
    dailyBudget: { type: 'number', label: '每日费用上限（元，0=不限）', default: 0, slider: { min: 0, max: 200, step: 1 } },
    monthlyBudget: { type: 'number', label: '每月费用上限（元，0=不限）', default: 0, slider: { min: 0, max: 2000, step: 5 } },
    serviceCaps: { type: 'textarea', label: '单服务每月调用上限（每行一个，如 tavily=1000；0=不限）', default: 'tavily=1000' },
    customPrices: { type: 'textarea', label: '自定义单价（每千次多少元，每行一个，如 tavily=56）', default: '' },
    exchangeRate: { type: 'number', label: '美元汇率（美元定价服务换算成元）', default: 7.2, slider: { min: 1, max: 20, step: 0.1 } },
    circuitThreshold: { type: 'number', label: '连续失败几次后暂停该服务', default: 3, slider: { min: 0, max: 10, step: 1 } },
    circuitCooldownSec: { type: 'number', label: '暂停多久后重试（秒）', default: 300, slider: { min: 30, max: 3_600, step: 30 } },
    callLogDays: { type: 'number', label: '调用日志保留天数', default: 14, slider: { min: 1, max: 90, step: 1 } },
    guideEnabled: { type: 'boolean', label: '向模型说明搜索分工（约 60 字）', default: true },
    adminOnly: { type: 'boolean', label: '仅 Bot 管理员可用', default: false },
  },
};
