import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { hitRate, pct, type Summary, type UsageRow } from '../../web/src/views/stats/metrics.ts';

const view = '../../web/src/views/ObservabilityView.tsx';
const usage: UsageRow = {
  calls: 2, promptTokens: 100, cachedTokens: 40, completionTokens: 5, totalTokens: 105,
  attempts: 4, failures: 1, failureRate: 0.25, timedAttempts: 2, firstSamples: 1,
  avgAttemptTtftMs: 0, avgAttemptLatencyMs: 90, ttftCalls: 0, avgTtftMs: 0,
};
const summary: Summary = {
  ...usage, range: '3d', retentionDays: 7, totalRequests: 2, interceptedRequests: 0, zeroTokenRate: 0,
  byBot: [{ ...usage, botId: null }], byModel: [], bySession: [],
  trend: [{ ...usage, start: 0, promptTokens: 10, cachedTokens: 10, totalTokens: 15 },
    { ...usage, start: 10_800_000, promptTokens: 90, cachedTokens: 30, totalTokens: 90 }],
};

describe('统计与缓存', () => {
  it('distinguishes missing input from zero hits and uses the summed denominator', () => {
    expect(pct(hitRate({ promptTokens: 0, cachedTokens: 0 }))).toBe('—');
    expect(pct(hitRate({ promptTokens: 1, cachedTokens: 0 }))).toBe('0.0%');
    expect(pct(hitRate(summary))).toBe('40.0%');
  });

  it('renders weighted hits, timing and attempt success without price hints or inferred messages', async () => {
    const { Statistics, ObservabilityView } = await import(view);
    expect(renderToStaticMarkup(createElement(ObservabilityView))).toMatch(/1 小时.*1 天.*3 天.*1 周.*30 天/s);
    const data = { ...summary, estimatedCost: 2, pricedCalls: 2 };
    const html = renderToStaticMarkup(createElement(Statistics, { summary: data }));
    expect(html).toContain('总用量（token）');
    expect(html).toContain('按模型统计 token');
    expect(html).toMatch(/已入账消息.*?—.*?输入缓存命中率.*?40\.0%.*?模型尝试/s);
    expect(html).toMatch(/AI 用量趋势.*?每 3 小时.*?TTFT.*?0 ms.*?90 ms.*?尝试成功率.*?75\.0%/s);
    expect(html).toContain('缓存命中率 40.0%');
    expect(html).not.toMatch(/消息趋势|平台排行|计价|单价|估算|费用|¥|账单/);
  });

  it('presents only reported usage in both Top 10 lists and exposes ID and full-list copy actions', async () => {
    const { Statistics } = await import(view);
    const rows = [{ ...usage, calls: 0 }, ...Array.from({ length: 11 }, () => usage)];
    const html = renderToStaticMarkup(createElement(Statistics, { summary: {
      ...summary, bySession: rows.map((item, i) => ({ ...item, sessionId: `会话-${i}` })),
      byModel: rows.map((item, i) => ({ ...item, modelUid: `模型-${i}` })),
    } }));
    expect(html).toContain('aria-label="复制模型排行"');
    expect(html).toContain('105 token');
    expect(html).toContain('aria-label="复制会话模型用量排行"');
    for (const kind of ['会话', '模型']) {
      expect(html).toContain(`aria-label="复制${kind}-10"`);
      expect(html).not.toContain(`复制${kind}-11`);
      expect(html).not.toContain(`复制${kind}-0`);
    }
  });

  it('renders recorded messages and ranked adapters independently from usage', async () => {
    const { Statistics } = await import(view);
    const html = renderToStaticMarkup(createElement(Statistics, { messages: {
      range: '24h', platforms: [{ platform: 'unknown', count: 2 }, { platform: 'bot-a', count: 5 }],
      trend: [{ start: 0, count: 5 }, { start: 3_600_000, count: 2 }],
    } }));
    expect(html).toMatch(/已入账消息.*?>7<.*?消息趋势.*?平台排行.*?bot-a.*?来源不明/s);
    expect(html).toContain('vector-effect="non-scaling-stroke"');
    expect(html).toContain('5 条');
    expect(html).not.toContain('AI 用量趋势');
  });
});
