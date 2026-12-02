import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { Context, UnifiedMessageEvent } from '../../src/contracts.ts';
import type { BudgetGuard } from '../../plugins/ext-research/budget.ts';
import { normalizeSettings } from '../../plugins/ext-research/config.ts';
import type { CallLedger } from '../../plugins/ext-research/ledger.ts';
import { SearchRouter } from '../../plugins/ext-research/router.ts';
import { IMAGE_SEARCH_TRIGGERS, assertPublicImageUrl, runImageSearch } from '../../plugins/ext-research/tools.ts';
import { registerResearchTools } from '../../plugins/ext-research/tools.ts';

const tempDirs: string[] = [];
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

function makeCacheDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-image-search-'));
  tempDirs.push(dir);
  return path.join(dir, 'image-search');
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
}

function image(body = PNG, type = 'image/png'): Response {
  return new Response(new Uint8Array(body), { status: 200, headers: { 'content-type': type } });
}

function imageRouter(settings: ReturnType<typeof normalizeSettings>, fetchImpl: typeof fetch) {
  const budget = {
    check: (_service: string, opts: { enabled: boolean; configured: boolean }) => opts.enabled && opts.configured
      ? { ok: true, code: 'ok', message: '正常' }
      : { ok: false, code: opts.enabled ? 'nokey' : 'off', message: opts.enabled ? '未配置' : '已关闭' },
    unitCost: () => 0,
    hold: () => {},
    release: () => {},
    recordSuccess: () => {},
    recordFailure: () => {},
  } as unknown as BudgetGuard;
  const ledger = { record: () => {} } as unknown as CallLedger;
  return new SearchRouter({
    services: settings.services,
    orders: {
      general: ['tavily', 'searxng', 'bing', 'duckduckgo', 'deepseek'],
      tech: ['tavily', 'searxng', 'bing', 'duckduckgo', 'deepseek'],
      fetch: ['deepseek', 'tavily'],
    },
    timeoutMs: settings.timeoutMs,
    count: settings.count,
    needContent: settings.needContent,
    exchangeRate: settings.exchangeRate,
    priceOverrides: settings.priceOverrides,
    ledger,
    budget,
    fetchImpl,
    log: () => {},
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('ext-research image_search', () => {
  it('Tavily 搜图解析、SSRF 公网校验、落盘并按本地路径投递', async () => {
    const cacheDir = makeCacheDir();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('api.tavily.com/search')) {
        return json({ images: [{ url: 'https://93.184.216.34/a.png' }, { url: 'https://93.184.216.34/b.jpg' }] });
      }
      if (url.endsWith('.png')) return image(PNG, 'image/png');
      if (url.endsWith('.jpg')) return image(Buffer.from('ffd8ffe0', 'hex'), 'image/jpeg');
      throw new Error(`unexpected fetch: ${url}`);
    });
    const settings = normalizeSettings({ tavilyApiKey: 'tvly-test' });
    const result = await runImageSearch({
      query: '橘猫 壁纸', count: 2, platform: 'onebot', cacheDir, settings,
      router: imageRouter(settings, fetchMock as unknown as typeof fetch),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.images).toHaveLength(2);
    for (const file of result.images) {
      expect(path.isAbsolute(file)).toBe(true);
      expect(fs.existsSync(file)).toBe(true);
      expect(fs.statSync(file).size).toBeGreaterThan(0);
    }
    expect(result.text).toContain('已发送 2 张图片');
    expect(result.text).toContain('93.184.216.34');
    expect(result.text).not.toContain('data:image');
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('127.0.0.1'))).toBe(false);
  });

  it('SearXNG images 解析与 img_src 提取', async () => {
    const cacheDir = makeCacheDir();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/search?')) {
        expect(url).toContain('categories=images');
        expect(url).toContain('format=json');
        return json({ results: [{ img_src: 'https://93.184.216.34/s.png' }] });
      }
      if (url.endsWith('.png')) return image();
      throw new Error(`unexpected fetch: ${url}`);
    });
    const settings = normalizeSettings({
      tavilyApiKey: '',
      searxngEnabled: true,
      searxngBaseUrl: 'https://searx.example.com',
    });
    const result = await runImageSearch({
      query: '城市', count: 1, platform: 'webchat', cacheDir, settings,
      router: imageRouter(settings, fetchMock as unknown as typeof fetch),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.images).toHaveLength(1);
    expect(result.images[0]!.startsWith('data:image/png;base64,')).toBe(true);
    expect(result.text).toContain('已发送 1 张图片');
  });

  it('内网/回环图片被 SSRF 拦截，且不会发起下载请求', async () => {
    const cacheDir = makeCacheDir();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('api.tavily.com/search')) {
        return json({ images: [{ url: 'http://127.0.0.1/a.png' }, { url: 'http://[::1]/b.png' }] });
      }
      throw new Error(`blocked image fetch: ${url}`);
    });
    const settings = normalizeSettings({ tavilyApiKey: 'tvly-test' });
    const result = await runImageSearch({
      query: '猫', count: 2, platform: 'onebot', cacheDir, settings,
      router: imageRouter(settings, fetchMock as unknown as typeof fetch),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.images).toEqual([]);
    expect(result.text).toContain('没有找到可发送的图片');
    expect(fetchMock.mock.calls).toHaveLength(1);
  });

  it('SDK 统一判定 IPv6 回环、链路本地、NAT64 与 zone 边界', async () => {
    for (const url of [
      'http://[::1]/loopback.png',
      'http://[fe80::1]/link-local.png',
      'http://[64:ff9b::a00:1]/nat64.png',
    ]) {
      await expect(assertPublicImageUrl(url), url).rejects.toThrow('已拦截私网/回环图片地址');
    }
    await expect(assertPublicImageUrl('http://[fe80::1%25eth0]/zone.png'))
      .rejects.toThrow(/图片地址不合法|已拦截私网/);
    await expect(assertPublicImageUrl('https://93.184.216.34/public.png'))
      .resolves.toBeInstanceOf(URL);
  });

  it('非 image/* 响应与超过 10MB 的图片被跳过', async () => {
    const cacheDir = makeCacheDir();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('api.tavily.com/search')) {
        return json({ images: ['https://93.184.216.34/html', 'https://93.184.216.34/huge.png'] });
      }
      if (url.endsWith('/html')) return new Response('<html>no</html>', { status: 200, headers: { 'content-type': 'text/html' } });
      if (url.endsWith('/huge.png')) return new Response(new Uint8Array(PNG), { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(11 * 1024 * 1024) } });
      throw new Error(`unexpected fetch: ${url}`);
    });
    const settings = normalizeSettings({ tavilyApiKey: 'tvly-test' });
    const result = await runImageSearch({
      query: '猫', count: 2, platform: 'onebot', cacheDir, settings,
      router: imageRouter(settings, fetchMock as unknown as typeof fetch),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.images).toEqual([]);
    expect(fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : []).toEqual([]);
  });

  it('count 参数硬上限为 3，超出只下载 3 张', async () => {
    const cacheDir = makeCacheDir();
    const imageCalls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('api.tavily.com/search')) {
        return json({ images: Array.from({ length: 5 }, (_, index) => `https://93.184.216.34/${index}.png`) });
      }
      imageCalls.push(url);
      return image();
    });
    const settings = normalizeSettings({ tavilyApiKey: 'tvly-test' });
    const result = await runImageSearch({
      query: '猫', count: 99, platform: 'onebot', cacheDir, settings,
      router: imageRouter(settings, fetchMock as unknown as typeof fetch),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(imageCalls).toHaveLength(3);
    expect(result.images).toHaveLength(3);
  });

  it('工具注册为非常驻，并在 execute 返回 outboundImages', async () => {
    const cacheDir = makeCacheDir();
    const dataDir = path.dirname(cacheDir);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('api.tavily.com/search')) return json({ images: ['https://93.184.216.34/a.png'] });
      return image();
    });
    const settings = normalizeSettings({ tavilyApiKey: 'tvly-test', fetchImpl: fetchMock as unknown as typeof fetch });
    const tools: Array<{
      name: string;
      resident?: boolean;
      triggers?: string[];
      scope?: string;
      execute: (args: Record<string, unknown>, call: { event?: UnifiedMessageEvent }) => Promise<string | { text?: string; images?: string[] }>;
    }> = [];
    const fakeCtx = { pipeline: { registerTool: (tool: unknown) => tools.push(tool as never) } } as unknown as Context;
    registerResearchTools(fakeCtx, {
      ctx: fakeCtx,
      router: {
        availability: () => ({}),
        searchImages: async () => ({ candidates: [{ url: 'https://93.184.216.34/a.png' }] }),
      } as never,
      settings,
      dataDir,
      log: { info: () => {}, warn: () => {} },
    });

    const tool = tools.find((item) => item.name === 'image_search');
    expect(tool).toBeDefined();
    expect(tool!.resident).toBe(false);
    expect(tool!.scope).toBe('all');
    expect(tool!.triggers).toEqual(IMAGE_SEARCH_TRIGGERS);

    const output = await tool!.execute({ query: '猫', count: 1 }, { event: { platform: 'onebot' } as UnifiedMessageEvent });
    expect(typeof output).toBe('object');
    const reply = output as { text: string; images: string[] };
    expect(reply.images).toHaveLength(1);
    expect(fs.existsSync(reply.images[0]!)).toBe(true);
    expect(reply.text).not.toContain(reply.images[0]!);
  });
  it('无 Key 时回退 Bing 公开图片页并解析 murl', async () => {
    const cacheDir = makeCacheDir();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('bing.com/images/search')) {
        return new Response('<a murl=&quot;https://93.184.216.34/bing.png&quot;>x</a>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (url.endsWith('bing.png')) return image();
      throw new Error(`unexpected fetch: ${url}`);
    });
    const settings = normalizeSettings({ tavilyApiKey: '', searxngEnabled: false });
    const result = await runImageSearch({
      query: '猫', count: 1, platform: 'onebot', cacheDir, settings,
      router: imageRouter(settings, fetchMock as unknown as typeof fetch),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.images).toHaveLength(1);
    expect(result.text).toContain('已发送 1 张图片');
  });

});
