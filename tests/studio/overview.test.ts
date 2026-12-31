import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ModelsPayload, PluginItem, StatusData } from '../../web/src/types.ts';

// Let Vitest compile JSX using the web project rather than the root NodeNext project.
const view = '../../web/src/views/OverviewView.tsx';
const chart = '../../web/src/views/overview/UsageTrend.tsx';
async function render(modelsData: ModelsPayload, plugins: PluginItem[] = [], extra: Partial<StatusData> = {}) {
  const { OverviewView } = await import(view);
  return renderToStaticMarkup(createElement(OverviewView, {
    status: { version: '2', safeMode: false, nodeVersion: '22', pages: [], routeOwners: ['ext-webchat'], ...extra },
    modelsData, plugins, onNavigate: vi.fn(), onOpenExt: vi.fn(), onRestart: vi.fn(),
  }));
}

describe('Studio 首页', () => {
  it('新实例先呈现模型、机器人、试聊，不给缺失的统计画柱子', async () => {
    const html = await render({ endpoints: { endpoints: [] }, catalog: {}, overrides: {} });
    expect(html).toMatch(/先连接一个模型.*添加模型.*接入机器人.*开始试聊.*模型用量/s);
    expect(html).toContain('用量统计尚未启用');
    expect(html).not.toContain('逐小时用量');
    expect(html).not.toContain('记忆管理');
  });

  it('只在主力模型所属提供商和机器人都启用时自动切到趋势', async () => {
    const models: ModelsPayload = {
      endpoints: { endpoints: [{ id: 'a', protocol: 'openai', baseUrl: '' }, { id: 'b', protocol: 'ollama', baseUrl: '' }], roles: { chat: { primary: 'a/m' } } },
      catalog: { 'a/m': { uid: 'a/m', endpointId: 'a', modelId: 'm', capabilities: { tools: true, vision: false, embedding: false, reasoning: false, jsonMode: true } } },
      overrides: {},
    };
    const bot: PluginItem = { id: 'qq', name: 'adapter-onebot', enabled: true, isCore: true, status: 'running', config: { mode: 'forward' } };
    expect(await render(models)).toContain('选择聊天平台');
    const connection = { adapter: 'onebot-extra', name: '小助手', state: 'listening' };
    expect(await render(models, [bot])).toContain('选择聊天平台');
    expect(await render(models, [bot], { connections: [connection] })).toContain('监听中');
    const html = await render(models, [bot], { connections: [{ ...connection, state: 'connected' }], replied: true });
    expect(html).toMatch(/模型用量.*对话接入.*1 \/ 1 在线.*小助手.*已成功投递回复.*测试主模型/s);
    models.endpoints.endpoints[0]!.enabled = false;
    expect(await render(models, [bot])).toContain('先连接一个模型');
  });

  it('只累计图中 24 个桶，缓存不重复计入，缺桶、重复桶与负数不当作零', async () => {
    const { trendSeries } = await import(chart);
    const hours = Array.from({ length: 24 }, (_, i) => ({
      hour: i * 3_600_000, calls: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0,
    }));
    expect(trendSeries(hours, 'calls').total).toBe(0);
    Object.assign(hours[3]!, { calls: 2, promptTokens: 100, cachedTokens: 60, completionTokens: 20 });
    expect(trendSeries(hours, 'tokens')).toMatchObject({ total: 120, peak: 120 });
    expect(trendSeries(hours, 'calls').values[3]).toBe(2);
    expect(trendSeries(hours.slice(1), 'calls')).toBeNull();
    expect(trendSeries([hours[1], ...hours.slice(1)], 'calls')).toBeNull();
    hours[0]!.calls = -1;
    expect(trendSeries(hours, 'calls')).toBeNull();
  });
});
