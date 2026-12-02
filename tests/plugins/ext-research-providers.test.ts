import { describe, expect, it } from 'vitest';
import { fetchWithService, isConfigured, parseBing, parseDuckDuckGo, searchWithService } from '../../plugins/ext-research/providers.ts';
import { SERVICE_IDS, SERVICE_LABELS, costOf, formatMoney, parseCaps, parsePriceOverrides } from '../../plugins/ext-research/budget.ts';

interface Recorded { url: string; method: string; body: string; headers: Headers; signal?: AbortSignal }

/** 记录请求形状（URL/method/body/headers）的 mock fetch。 */
function mockFetch(handler: (req: Recorded) => Response | Promise<Response>): { fetchImpl: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const recorded: Recorded = { url: String(input), method: String(init?.method ?? 'GET'), body: String(init?.body ?? ''), headers: new Headers(init?.headers), signal: init?.signal ?? undefined };
    calls.push(recorded);
    return handler(recorded);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const html = (body: string): Response => new Response(body, { status: 200, headers: { 'Content-Type': 'text/html' } });

const DEEPSEEK = { enabled: true, apiKeys: ['k1', 'k2'], baseUrl: 'https://api.deepseek.com' };
const TAVILY = { enabled: true, apiKey: 'tvly-1' };
const SEARXNG = { enabled: true, baseUrl: 'http://127.0.0.1:8080' };
const timeoutMs = 5_000;

describe('ext-research pricing', () => {
  it('exposes service ids, labels and builtin per-thousand prices', () => {
    expect(SERVICE_IDS).toEqual(['deepseek', 'tavily', 'searxng', 'bing', 'duckduckgo']);
    expect(SERVICE_LABELS).toMatchObject({ deepseek: 'DeepSeek', tavily: 'Tavily', searxng: 'SearXNG', bing: 'Bing', duckduckgo: 'DuckDuckGo' });
    expect(costOf('deepseek', 1_000, { exchangeRate: 7.2, overrides: {} })).toBe(5);
    expect(costOf('deepseek', 120, { exchangeRate: 7.2, overrides: {} })).toBeCloseTo(0.6, 6);
  });

  it('converts tavily USD price with the exchange rate and keeps free services free', () => {
    expect(costOf('tavily', 1_000, { exchangeRate: 7.2, overrides: {} })).toBeCloseTo(57.6, 6);
    expect(costOf('tavily', 1_000, { exchangeRate: 7, overrides: {} })).toBeCloseTo(56, 6);
    expect(costOf('tavily', 500, { exchangeRate: 7, overrides: {} })).toBeCloseTo(28, 6);
    for (const service of ['searxng', 'bing', 'duckduckgo'] as const) {
      expect(costOf(service, 9_999, { exchangeRate: 7.2, overrides: {} })).toBe(0);
    }
    expect(costOf('deepseek', 0, { exchangeRate: 7.2, overrides: {} })).toBe(0);
    expect(costOf('deepseek', -5, { exchangeRate: 7.2, overrides: {} })).toBe(0);
    expect(costOf('deepseek', Number.NaN, { exchangeRate: 7.2, overrides: {} })).toBe(0);
  });

  it('parses price overrides, ignoring invalid lines and unknown services', () => {
    expect(parsePriceOverrides('tavily=56\ndeepseek=7')).toEqual({ tavily: 56, deepseek: 7 });
    expect(parsePriceOverrides(' Tavily = 56.5 \nsearxng=0\nbing=abc\nnope=3\n-1=2\n')).toEqual({ tavily: 56.5, searxng: 0 });
    expect(parsePriceOverrides('')).toEqual({});
    expect(parsePriceOverrides(undefined)).toEqual({});
    expect(parsePriceOverrides(['bing=1', 'tavily=-1'])).toEqual({ bing: 1 });
    expect(costOf('tavily', 1_000, { exchangeRate: 7.2, overrides: parsePriceOverrides('tavily=56') })).toBe(56);
    expect(costOf('deepseek', 1_000, { exchangeRate: 7.2, overrides: { deepseek: 0 } })).toBe(0);
  });

  it('parses monthly caps where 0 means unlimited', () => {
    expect(parseCaps('tavily=1000\ndeepseek=500.9')).toEqual({ tavily: 1_000, deepseek: 500 });
    expect(parseCaps('searxng=0\nbing=-1\nnope=5\nnot-a-line')).toEqual({ searxng: 0 });
    expect(parseCaps('')).toEqual({});
    expect(parseCaps(null)).toEqual({});
  });

  it('formats money in ¥0.02 style', () => {
    expect(formatMoney(0.02)).toBe('¥0.02');
    expect(formatMoney(0.015)).toMatch(/^¥0\.0[12]$/);
    expect(formatMoney(1.234)).toBe('¥1.23');
    expect(formatMoney(0)).toBe('¥0.00');
    expect(formatMoney(-1)).toBe('¥0.00');
    expect(formatMoney(Number.NaN)).toBe('¥0.00');
  });
});

describe('ext-research providers: deepseek / tavily', () => {
  it('delegates deepseek search & fetch to DeepSeekClient with auth header', async () => {
    const mock = mockFetch((req) => req.url.endsWith('/v1/tools/search')
      ? json({ results: [{ title: 'D1', url: 'https://ds.example.com/1', summary: '摘要 D' }] })
      : json({ title: '页面 D', content: '正文 D' }));
    const hits = await searchWithService({ ...DEEPSEEK, service: 'deepseek', query: 'AI 新闻', count: 3, needContent: true, oriQuestion: '今天 AI 新闻', fetchImpl: mock.fetchImpl, timeoutMs });
    expect(mock.calls[0]).toMatchObject({ url: 'https://api.deepseek.com/v1/tools/search', method: 'POST' });
    expect(mock.calls[0]!.headers.get('Authorization')).toBe('Bearer k1');
    expect(JSON.parse(mock.calls[0]!.body)).toMatchObject({ query: 'AI 新闻', count: 3, need_content: true, ori_question: '今天 AI 新闻' });
    expect(hits).toEqual([{ title: 'D1', url: 'https://ds.example.com/1', snippet: '摘要 D' }]);

    const page = await fetchWithService({ ...DEEPSEEK, service: 'deepseek', url: 'https://ds.example.com/1', fetchImpl: mock.fetchImpl, timeoutMs });
    expect(mock.calls[1]!.url).toBe('https://api.deepseek.com/v1/tools/fetch');
    // 同一配置复用同一个 DeepSeekClient：多 Key 游标继续轮询到下一个 Key。
    expect(mock.calls[1]!.headers.get('Authorization')).toBe('Bearer k2');
    expect(page).toEqual({ title: '页面 D', content: '正文 D' });
  });

  it('searches tavily with expected payload and dedupes/filters results', async () => {
    const mock = mockFetch(() => json({
      results: [
        { title: 'T1', url: 'https://t.example.com/1', content: '摘要 1' },
        { title: 'T2', url: 'https://t.example.com/2', content: '摘要 2' },
        { title: '坏链接', url: 'ftp://t.example.com/3', content: 'x' },
        { title: '重复', url: 'https://t.example.com/1', content: '重复' },
      ],
    }));
    const hits = await searchWithService({ ...TAVILY, service: 'tavily', query: 'AI 新闻', count: 5, fetchImpl: mock.fetchImpl, timeoutMs });
    expect(mock.calls[0]).toMatchObject({ url: 'https://api.tavily.com/search', method: 'POST' });
    expect(mock.calls[0]!.headers.get('Content-Type')).toContain('application/json');
    expect(JSON.parse(mock.calls[0]!.body)).toEqual({ api_key: 'tvly-1', query: 'AI 新闻', max_results: 5, include_answer: false, search_depth: 'basic' });
    expect(hits).toEqual([
      { title: 'T1', url: 'https://t.example.com/1', snippet: '摘要 1' },
      { title: 'T2', url: 'https://t.example.com/2', snippet: '摘要 2' },
    ]);
  });

  it('caps count at 20 and slices to count', async () => {
    const mock = mockFetch(() => json({ results: [{ title: 'A', url: 'https://a.example.com/1', content: 'a' }, { title: 'B', url: 'https://b.example.com/2', content: 'b' }] }));
    await searchWithService({ ...TAVILY, service: 'tavily', query: 'q', count: 99, fetchImpl: mock.fetchImpl, timeoutMs });
    expect(JSON.parse(mock.calls[0]!.body).max_results).toBe(20);
    await searchWithService({ ...TAVILY, service: 'tavily', query: 'q', count: 0, fetchImpl: mock.fetchImpl, timeoutMs });
    expect(JSON.parse(mock.calls[1]!.body).max_results).toBe(10);
    const hits = await searchWithService({ ...TAVILY, service: 'tavily', query: 'q', count: 1, fetchImpl: mock.fetchImpl, timeoutMs });
    expect(hits).toHaveLength(1);
  });

  it('extracts tavily content and reports empty pages readably', async () => {
    const ok = mockFetch(() => json({ results: [{ url: 'https://a.example.com', title: 'A 页', raw_content: '正文内容' }] }));
    const page = await fetchWithService({ ...TAVILY, service: 'tavily', url: 'https://a.example.com', fetchImpl: ok.fetchImpl, timeoutMs });
    expect(ok.calls[0]!.url).toBe('https://api.tavily.com/extract');
    expect(JSON.parse(ok.calls[0]!.body)).toEqual({ api_key: 'tvly-1', urls: ['https://a.example.com'] });
    expect(page).toEqual({ title: 'A 页', content: '正文内容' });

    const empty = mockFetch(() => json({ results: [] }));
    await expect(fetchWithService({ ...TAVILY, service: 'tavily', url: 'https://a.example.com', fetchImpl: empty.fetchImpl, timeoutMs }))
      .rejects.toThrow(/没有返回正文/);
  });
});

describe('ext-research providers: searxng / bing / duckduckgo', () => {
  it('searches searxng via GET json, slices to count and refuses fetch', async () => {
    const mock = mockFetch(() => json({ results: [
      { title: 'S1', url: 'https://s.example.com/1', content: '内容 1' },
      { title: 'S2', url: 'https://s.example.com/2', content: '内容 2' },
    ] }));
    const hits = await searchWithService({ ...SEARXNG, service: 'searxng', query: 'AI 新闻', count: 1, fetchImpl: mock.fetchImpl, timeoutMs });
    const url = new URL(mock.calls[0]!.url);
    expect(mock.calls[0]!.method).toBe('GET');
    expect(`${url.origin}${url.pathname}`).toBe('http://127.0.0.1:8080/search');
    expect(url.searchParams.get('q')).toBe('AI 新闻');
    expect(url.searchParams.get('format')).toBe('json');
    expect(url.searchParams.get('language')).toBe('zh-CN');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ title: 'S1', url: 'https://s.example.com/1', snippet: '内容 1' });

    for (const service of ['searxng', 'bing', 'duckduckgo'] as const) {
      await expect(fetchWithService({ enabled: true, baseUrl: SEARXNG.baseUrl, service, url: 'https://a.example.com', fetchImpl: mock.fetchImpl, timeoutMs }))
        .rejects.toThrow(/只提供搜索.*DeepSeek\/Tavily/);
    }
    expect(mock.calls).toHaveLength(1);
  });

  it('parses bing b_algo results, decodes entities and drops bad/duplicate urls', async () => {
    const mock = mockFetch(() => html(`
      <ol id="b_results">
        <li class="b_algo"><h2><a href="https://b.example.com/1">结果 <b>一</b></a></h2><p>摘要一 &amp; 更多</p></li>
        <li class="b_algo"><h2><a href="javascript:alert(1)">坏链接</a></h2><p>跳过</p></li>
        <li class="b_algo"><h2><a href="https://b.example.com/2">结果二</a></h2></li>
        <li class="b_algo"><h2><a href="https://b.example.com/1">重复</a></h2><p>重复</p></li>
      </ol>`));
    const hits = await searchWithService({ ...{ enabled: true }, service: 'bing', query: 'AI 新闻', count: 5, fetchImpl: mock.fetchImpl, timeoutMs });
    const url = new URL(mock.calls[0]!.url);
    expect(`${url.origin}${url.pathname}`).toBe('https://cn.bing.com/search');
    expect(url.searchParams.get('q')).toBe('AI 新闻');
    expect(mock.calls[0]!.headers.get('User-Agent')).toContain('Kenshio');
    expect(hits).toEqual([
      { title: '结果 一', url: 'https://b.example.com/1', snippet: '摘要一 & 更多' },
      { title: '结果二', url: 'https://b.example.com/2', snippet: '' },
    ]);
    expect(parseBing('')).toEqual([]);
  });

  it('posts duckduckgo form data, unwraps redirects and pairs snippets', async () => {
    const target = encodeURIComponent('https://d.example.com/1');
    const mock = mockFetch(() => html(`
      <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=${target}&amp;rut=abc">结果 <b>D</b></a>
      <a class="result__snippet" href="https://d.example.com/1">摘要 D &amp; 更多</a>
      <a class="result__a" href="https://d.example.com/2">结果 E</a>
      <a class="result__snippet">摘要 E</a>`));
    const hits = await searchWithService({ ...{ enabled: true }, service: 'duckduckgo', query: 'AI', count: 5, fetchImpl: mock.fetchImpl, timeoutMs });
    expect(mock.calls[0]).toMatchObject({ url: 'https://html.duckduckgo.com/html/', method: 'POST' });
    expect(mock.calls[0]!.headers.get('Content-Type')).toContain('application/x-www-form-urlencoded');
    expect(new URLSearchParams(mock.calls[0]!.body).get('q')).toBe('AI');
    expect(hits).toEqual([
      { title: '结果 D', url: 'https://d.example.com/1', snippet: '摘要 D & 更多' },
      { title: '结果 E', url: 'https://d.example.com/2', snippet: '摘要 E' },
    ]);
    expect(parseDuckDuckGo('')).toEqual([]);
  });
});

describe('ext-research providers: errors, configuration and validation', () => {
  it('reports HTTP status with a truncated body and network failures in Chinese', async () => {
    const failing = mockFetch(() => new Response('x'.repeat(500), { status: 500 }));
    const httpError = await searchWithService({ ...TAVILY, service: 'tavily', query: 'q', count: 1, fetchImpl: failing.fetchImpl, timeoutMs }).catch((err: Error) => err);
    expect(httpError).toBeInstanceOf(Error);
    expect((httpError as Error).message).toContain('Tavily 接口返回 HTTP 500');
    expect((httpError as Error).message.length).toBeLessThan(260);
    expect((httpError as Error).message.endsWith('…')).toBe(true);

    const offline = mockFetch(() => { throw new Error('ECONNREFUSED'); });
    await expect(searchWithService({ ...TAVILY, service: 'tavily', query: 'q', count: 1, fetchImpl: offline.fetchImpl, timeoutMs }))
      .rejects.toThrow(/Tavily 请求失败：ECONNREFUSED/);

    const broken = mockFetch(() => new Response('not json', { status: 200 }));
    await expect(searchWithService({ ...TAVILY, service: 'tavily', query: 'q', count: 1, fetchImpl: broken.fetchImpl, timeoutMs }))
      .rejects.toThrow(/不是合法 JSON/);
  });

  it('passes an AbortSignal to fetch and rethrows caller aborts untouched', async () => {
    const mock = mockFetch(() => json({ results: [] }));
    await searchWithService({ ...TAVILY, service: 'tavily', query: 'q', count: 1, fetchImpl: mock.fetchImpl, timeoutMs });
    expect(mock.calls[0]!.signal).toBeInstanceOf(AbortSignal);

    const controller = new AbortController();
    controller.abort();
    const aborted = mockFetch(() => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); });
    await expect(searchWithService({ ...TAVILY, service: 'tavily', query: 'q', count: 1, signal: controller.signal, fetchImpl: aborted.fetchImpl, timeoutMs }))
      .rejects.toMatchObject({ name: 'AbortError' });
  });

  it('validates isConfigured per service and enabled switch', () => {
    expect(isConfigured('deepseek', { enabled: true, apiKeys: ['k'] })).toBe(true);
    expect(isConfigured('deepseek', { enabled: true, apiKeys: [] })).toBe(false);
    expect(isConfigured('deepseek', { enabled: false, apiKeys: ['k'] })).toBe(false);
    expect(isConfigured('tavily', { enabled: true, apiKey: 'tvly' })).toBe(true);
    expect(isConfigured('tavily', { enabled: true, apiKey: '  ' })).toBe(false);
    expect(isConfigured('searxng', { enabled: true, baseUrl: 'http://127.0.0.1:8080' })).toBe(true);
    expect(isConfigured('searxng', { enabled: true })).toBe(false);
    expect(isConfigured('bing', { enabled: true })).toBe(true);
    expect(isConfigured('bing', { enabled: false })).toBe(false);
    expect(isConfigured('duckduckgo', { enabled: true })).toBe(true);
  });

  it('fails readably for disabled/unconfigured services, empty query and bad urls', async () => {
    await expect(searchWithService({ enabled: false, service: 'bing', query: 'q', count: 1, fetchImpl: mockFetch(() => html('')).fetchImpl, timeoutMs }))
      .rejects.toThrow(/关闭/);
    await expect(searchWithService({ enabled: true, service: 'tavily', query: 'q', count: 1, fetchImpl: mockFetch(() => json({})).fetchImpl, timeoutMs }))
      .rejects.toThrow(/Tavily 还没有配置 API Key/);
    await expect(searchWithService({ enabled: true, service: 'searxng', query: 'q', count: 1, fetchImpl: mockFetch(() => json({})).fetchImpl, timeoutMs }))
      .rejects.toThrow(/实例地址/);
    await expect(searchWithService({ enabled: true, service: 'bing', query: '   ', count: 1, fetchImpl: mockFetch(() => html('')).fetchImpl, timeoutMs }))
      .rejects.toThrow(/关键词为空/);
    await expect(searchWithService({ enabled: true, service: 'bing', query: 'x'.repeat(300), count: 1, fetchImpl: mockFetch(() => html('')).fetchImpl, timeoutMs }))
      .rejects.toThrow(/关键词过长/);
    await expect(fetchWithService({ ...TAVILY, service: 'tavily', url: 'ftp://x', fetchImpl: mockFetch(() => json({})).fetchImpl, timeoutMs }))
      .rejects.toThrow(/http\(s\)/);
  });

  it('rejects invalid base urls with readable messages', async () => {
    const fetchImpl = mockFetch(() => json({})).fetchImpl;
    await expect(searchWithService({ enabled: true, apiKey: 'tvly', baseUrl: 'ftp://api.tavily.com', service: 'tavily', query: 'q', count: 1, fetchImpl, timeoutMs }))
      .rejects.toThrow(/只支持 http\/https/);
    await expect(searchWithService({ enabled: true, apiKey: 'tvly', baseUrl: 'not a url', service: 'tavily', query: 'q', count: 1, fetchImpl, timeoutMs }))
      .rejects.toThrow(/不合法/);
    await expect(searchWithService({ enabled: true, apiKey: 'tvly', baseUrl: 'https://user:pass@api.tavily.com', service: 'tavily', query: 'q', count: 1, fetchImpl, timeoutMs }))
      .rejects.toThrow(/账号密码/);
  });
});
