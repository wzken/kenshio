import { memoryStages, validCostModel, type MemoryCostReport, type MemoryUsage } from '../../../../src/shared/memory-cost.ts';
import { api } from '../../lib/utils.ts';

export type Price = { input: number; cached: number; output: number };
export type Prices = Map<string, Price>;
export const priceKey = 'kenshio:memory-model-rates:1';
export const stages = { distill: '事实提取', episode: '情景摘要', reconciliation: '事实整合', 'profile-synthesis': '画像合成' };
const nonnegative = (n: number) => Number.isSafeInteger(n) && n >= 0;
export const validRate = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1_000_000;

export function readPrices(raw: string | null): Prices {
  if (raw === null) return new Map();
  const data = JSON.parse(raw) as Record<string, Price>;
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Object.entries(data).every(([id, price]) =>
    validCostModel(id) && price && Object.keys(price).length === 3 && [price.input, price.cached, price.output].every(validRate))) {
    throw new Error('本机单价格式错误');
  }
  return new Map(Object.entries(data));
}

export function summarize(rows: MemoryUsage[], prices: Prices) {
  let input = 0, cached = 0, output = 0, reports = 0, priced = 0, sum = 0;
  for (const row of rows) {
    input += row.input; cached += row.cached; output += row.output; reports += row.reports;
    const rate = row.model && prices.get(row.model);
    if (!rate) continue;
    priced += row.reports;
    sum += ((row.input - row.cached) * rate.input + row.cached * rate.cached + row.output * rate.output) / 1e6;
  }
  return { input, cached, output, reports, priced, total: input + output, cost: priced ? sum : null,
    ratio: input ? cached / input : null };
}

export function summarizeCost(report: MemoryCostReport, prices: Prices) {
  const rows = report.global.flatMap(item => item.usage);
  const byModel = new Map<string | null, MemoryUsage[]>();
  for (const row of rows) {
    const bucket = byModel.get(row.model) ?? [];
    bucket.push(row);
    byModel.set(row.model, bucket);
  }
  const sum = (key: 'attempts' | 'failures' | 'invalid' | 'budgetTokens') =>
    report.global.reduce((total, day) => total + (day[key] ?? 0), 0);
  return {
    ...summarize(rows, prices), attempts: sum('attempts'), failures: sum('failures'), invalid: sum('invalid'),
    budget: report.global.some(day => day.budgetTokens !== null) ? sum('budgetTokens') : null,
    trend: report.global.map(item => ({ ...summarize(item.usage, prices), day: item.day })),
    models: [...byModel].map(([model, usage]) => ({ model, ...summarize(usage, prices) })).sort((a, b) => b.total - a.total),
    stages: memoryStages.map(stage => ({ stage, ...summarize(rows.filter(row => row.stage === stage), prices) })),
  };
}

export async function loadMemoryCost(scopeKey: string, days: 7 | 30) {
  const query = new URLSearchParams({ days: String(days) });
  if (scopeKey) query.set('scopeKey', scopeKey);
  const data = await api<MemoryCostReport>('GET', `/api/cognitive/memory-cost?${query}`);
  if (data?.scopeKey !== (scopeKey || null) || data.days !== days || !nonnegative(data.generatedAt) || typeof data.recording !== 'boolean'
    || !Array.isArray(data.global) || data.global.length !== days
    || data.global.some(d => !d || !/^\d{4}-\d{2}-\d{2}$/.test(d.day) || ![d.attempts, d.failures, d.invalid].every(nonnegative)
      || d.failures > d.attempts || (d.budgetTokens !== null && !nonnegative(d.budgetTokens))
      || !Array.isArray(d.usage) || d.usage.length > 128 || d.usage.some(row => !row || !memoryStages.includes(row.stage)
        || (row.model !== null && !validCostModel(row.model)) || ![row.reports, row.input, row.cached, row.output].every(nonnegative)
        || !row.reports || row.cached > row.input))
    || (scopeKey ? !data.context || ![data.context.samples, data.context.skipped].every(nonnegative)
      || typeof data.context.truncated !== 'boolean' || !Array.isArray(data.context.segments) || data.context.segments.length !== 4
      || !data.context.segments.every(nonnegative) : data.context !== null)) throw new Error('用量数据或会话范围不匹配，请刷新后重试');
  return data;
}
