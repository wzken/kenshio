import crypto from 'node:crypto';
import { assertPublicHttpUrl } from '#kenshio/sdk';
import { SERVICE_LABELS, type ServiceId } from './budget.ts';

export interface SearchHit { title: string; url: string; snippet: string; content?: string }
export interface ImageCandidate { url: string; provider: string }

/** 单个服务的运行期配置（由插件配置归一化而来）。 */
export interface ServiceRuntimeConfig {
  enabled: boolean;
  apiKey?: string;
  apiKeys?: string[];
  baseUrl?: string;
}

interface TransportOptions { fetchImpl?: typeof fetch; timeoutMs?: number; signal?: AbortSignal }

export type SearchWithServiceOptions = ServiceRuntimeConfig & TransportOptions & {
  service: ServiceId;
  query: string;
  count: number;
  needContent?: boolean;
  oriQuestion?: string;
};
export type FetchWithServiceOptions = ServiceRuntimeConfig & TransportOptions & { service: ServiceId; url: string };
export type ImageSearchWithServiceOptions = ServiceRuntimeConfig & TransportOptions & {
  service: ServiceId;
  query: string;
  count: number;
};

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_COUNT = 20;
const MAX_QUERY_CHARS = 256;
const MAX_URL_CHARS = 8_192;
const MAX_DETAIL_CHARS = 200;
const MAX_CONTENT_CHARS = 120_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_CANDIDATES = 40;
const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };
const UA = 'Mozilla/5.0 (compatible; Kenshio/0.1)';
const DEFAULT_BASE: Partial<Record<ServiceId, string>> = {
  tavily: 'https://api.tavily.com',
  bing: 'https://cn.bing.com',
  duckduckgo: 'https://html.duckduckgo.com',
};
const IMAGE_BASE: Partial<Record<ServiceId, string>> = {
  tavily: 'https://api.tavily.com',
  bing: 'https://www.bing.com',
};
const MISSING_HINT: Partial<Record<ServiceId, string>> = {
  deepseek: 'API Key（apiKeys）',
  tavily: 'API Key（tavilyKey）',
  searxng: '实例地址（baseUrl）',
};
export const IMAGE_SERVICES: readonly ServiceId[] = ['tavily', 'searxng', 'bing'];

const str = (value: unknown): string => String(value ?? '').trim();
const clipText = (text: unknown, max: number): string => {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
};
const timeoutOf = (opts: TransportOptions): number => {
  const value = Math.round(Number(opts.timeoutMs));
  return Number.isFinite(value) && value > 0 ? Math.max(2_000, Math.min(60_000, value)) : DEFAULT_TIMEOUT_MS;
};

/** 读取响应体时强制字节上限，避免异常大响应撑爆内存。 */
async function readCappedBuffer(res: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error('上游响应体超过大小上限');
  const reader = res.body?.getReader();
  if (!reader) {
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.byteLength > maxBytes) throw new Error('上游响应体超过大小上限');
    return buffer;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('上游响应体超过大小上限');
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

async function readCappedText(res: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
  return (await readCappedBuffer(res, maxBytes)).toString('utf8');
}

async function readCappedJson<T>(res: Response, service: ServiceId): Promise<T> {
  const text = await readCappedText(res);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${SERVICE_LABELS[service]} 返回的不是合法 JSON`);
  }
}

async function detailSuffix(res: Response): Promise<string> {
  const text = clipText(await readCappedText(res, 8_192).catch(() => ''), MAX_DETAIL_CHARS);
  return text ? `：${text}` : '';
}

export function normalizeBaseUrl(raw: unknown): string {
  const text = String(raw ?? '').trim() || 'https://api.deepseek.com';
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`DeepSeek 接口地址不合法：${text.slice(0, 80)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('DeepSeek 接口地址只支持 http/https');
  if (url.username || url.password) throw new Error('DeepSeek 接口地址不能包含账号密码');
  return url.toString().replace(/\/+$/, '');
}

export function normalizeKeys(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\n,]/) : [];
  const out: string[] = [];
  for (const item of list) {
    const key = String(item ?? '').trim();
    if (key && !out.includes(key)) out.push(key);
  }
  return out;
}

export interface DeepSeekSearchResult { title: string; url: string; snippet: string; content?: string }
export interface DeepSeekSearchOptions { count: number; needContent?: boolean; oriQuestion?: string; signal?: AbortSignal }

const RETRYABLE_STATUS = new Set([401, 402, 429]);

/** DeepSeek 搜索/抓取客户端：多 Key 轮询 + 401/402/429 换 Key 重试；不打印密钥。 */
export class DeepSeekClient {
  private readonly apiKeys: string[];
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private cursor = 0;

  constructor(opts: { apiKeys: string[]; baseUrl: string; timeoutMs: number; fetchImpl?: typeof fetch }) {
    this.apiKeys = normalizeKeys(opts.apiKeys);
    this.baseUrl = normalizeBaseUrl(opts.baseUrl);
    this.timeoutMs = Math.max(2_000, Math.min(60_000, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS));
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  get configured(): boolean {
    return this.apiKeys.length > 0;
  }

  private nextKey(tried: Set<string>): string | undefined {
    for (let i = 0; i < this.apiKeys.length; i++) {
      const key = this.apiKeys[this.cursor % this.apiKeys.length]!;
      this.cursor = (this.cursor + 1) % this.apiKeys.length;
      if (!tried.has(key)) {
        tried.add(key);
        return key;
      }
    }
    return undefined;
  }

  private async post<T>(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    if (this.apiKeys.length === 0) throw new Error('还没有配置 DeepSeek API Key（插件设置里的 apiKeys），填好后再试');
    const tried = new Set<string>();
    let lastError: Error | undefined;
    for (let attempt = 0; attempt < this.apiKeys.length; attempt++) {
      signal?.throwIfAborted();
      const key = this.nextKey(tried);
      if (!key) break;
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method: 'POST',
          redirect: 'error',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: merged,
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        lastError = new Error(`DeepSeek 请求失败：${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (res.status === 200) return readCappedJson<T>(res, 'deepseek');
      const detail = await detailSuffix(res);
      lastError = new Error(`DeepSeek 接口返回 HTTP ${res.status}${detail}`);
      if (!RETRYABLE_STATUS.has(res.status)) throw lastError;
    }
    throw lastError ?? new Error('DeepSeek 请求失败：没有可用的 API Key');
  }

  async search(query: string, opts: DeepSeekSearchOptions): Promise<DeepSeekSearchResult[]> {
    const q = String(query ?? '').trim();
    if (!q) throw new Error('搜索关键词为空');
    if (q.length > 128) throw new Error('搜索关键词过长（DeepSeek 上限 128 字）');
    const count = Math.max(1, Math.min(50, Math.floor(opts.count) || 10));
    const payload: Record<string, unknown> = { query: q, count, need_content: opts.needContent === true };
    const ori = String(opts.oriQuestion ?? '').trim();
    if (ori && ori.length <= 128) payload.ori_question = ori;
    const data = await this.post<{ results?: Array<Record<string, unknown>> }>('/v1/tools/search', payload, opts.signal);
    const results: DeepSeekSearchResult[] = [];
    for (const item of data.results ?? []) {
      const url = String(item.url ?? '').trim();
      if (!/^https?:\/\//i.test(url)) continue;
      const snippet = String(item.summary ?? item.snippet ?? '').trim();
      const content = opts.needContent && typeof item.content === 'string' ? item.content.trim() : undefined;
      results.push({
        title: String(item.title ?? '').trim() || url,
        url,
        snippet,
        ...(content ? { content } : {}),
      });
    }
    return results;
  }

  async fetchPage(url: string, opts: { signal?: AbortSignal } = {}): Promise<{ title: string; content: string }> {
    const target = String(url ?? '').trim();
    if (!/^https?:\/\//i.test(target) || target.length > MAX_URL_CHARS) throw new Error('需要一个 http(s) 网页地址');
    const data = await this.post<{ title?: unknown; content?: unknown }>('/v1/tools/fetch', { url: target }, opts.signal);
    const content = String(data.content ?? '').trim();
    if (!content) throw new Error('DeepSeek 没有返回正文（页面可能需要登录或是空页面）');
    return { title: String(data.title ?? '').trim(), content };
  }
}

/**
 * 客户端缓存：同一服务配置（baseUrl + 超时 + Key 指纹）复用同一个实例，
 * 否则每次请求都新建 `DeepSeekClient`，多 Key 轮询游标永远停在第一个 Key。
 */
const clientCache = new Map<string, DeepSeekClient>();
const fetchIds = new WeakMap<object, number>();
let nextFetchId = 1;

function fetchIdentity(fetchImpl: typeof fetch | undefined): number {
  if (!fetchImpl) return 0;
  const key = fetchImpl as unknown as object;
  const existing = fetchIds.get(key);
  if (existing) return existing;
  const id = nextFetchId++;
  fetchIds.set(key, id);
  return id;
}

function clientKey(opts: ServiceRuntimeConfig & TransportOptions): string {
  const keys = normalizeKeys(opts.apiKeys);
  const keyPrint = crypto.createHash('sha256').update(keys.join('\u0000')).digest('hex').slice(0, 24);
  return [str(opts.baseUrl) || 'https://api.deepseek.com', timeoutOf(opts), keys.length, keyPrint, fetchIdentity(opts.fetchImpl)].join('|');
}

function deepseekClient(opts: ServiceRuntimeConfig & TransportOptions): DeepSeekClient {
  const key = clientKey(opts);
  const cached = clientCache.get(key);
  if (cached) return cached;
  const client = new DeepSeekClient({
    apiKeys: normalizeKeys(opts.apiKeys),
    baseUrl: str(opts.baseUrl) || 'https://api.deepseek.com',
    timeoutMs: timeoutOf(opts),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
  if (clientCache.size >= 16) {
    const oldest = clientCache.keys().next().value;
    if (oldest !== undefined) clientCache.delete(oldest);
  }
  clientCache.set(key, client);
  return client;
}

type JsonResults = { results?: Array<Record<string, unknown>>; images?: unknown };

const jsonHits = (data: JsonResults): SearchHit[] =>
  (data.results ?? []).map((item) => ({ title: str(item.title), url: str(item.url), snippet: str(item.content) || str(item.snippet) }));

function finish(hits: SearchHit[], count: number): SearchHit[] {
  const seen = new Set<string>(), out: SearchHit[] = [];
  for (const hit of hits) {
    const url = str(hit.url);
    if (!/^https?:\/\//i.test(url) || url.length > MAX_URL_CHARS || seen.has(url)) continue;
    seen.add(url);
    out.push({
      title: clipText(hit.title, 300) || url,
      url,
      snippet: clipText(hit.snippet, 1_200),
      ...(hit.content ? { content: String(hit.content).slice(0, MAX_CONTENT_CHARS) } : {}),
    });
  }
  return out.slice(0, count);
}

function finishImages(items: ImageCandidate[], count: number): ImageCandidate[] {
  const seen = new Set<string>(), out: ImageCandidate[] = [];
  for (const item of items) {
    const url = str(item.url);
    if (!/^https?:\/\//i.test(url) || url.length > MAX_URL_CHARS || seen.has(url)) continue;
    seen.add(url);
    out.push({ url, provider: item.provider });
    if (out.length >= Math.min(MAX_IMAGE_CANDIDATES, Math.max(1, count))) break;
  }
  return out;
}

/** 统一请求器：超时 + 外部 signal 合并，错误翻译成中文（含截断响应详情）。 */
function requester(opts: TransportOptions, service: ServiceId) {
  const label = SERVICE_LABELS[service], timeoutMs = timeoutOf(opts), fetchImpl = opts.fetchImpl ?? fetch;
  return async (url: string, init: RequestInit = {}): Promise<Response> => {
    const signal = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    const res = await fetchImpl(url, { ...init, signal, redirect: 'error' }).catch((err: unknown) => {
      if (opts.signal?.aborted) throw err;
      const name = err instanceof Error ? err.name : '';
      if (name === 'AbortError' || name === 'TimeoutError') throw new Error(`${label} 请求超时（${timeoutMs} 毫秒）`);
      throw new Error(`${label} 请求失败：${err instanceof Error ? err.message : String(err)}`);
    });
    if (!res.ok) throw new Error(`${label} 接口返回 HTTP ${res.status}${await detailSuffix(res)}`);
    return res;
  };
}

function httpBase(cfg: ServiceRuntimeConfig, service: ServiceId, image = false): string {
  const label = SERVICE_LABELS[service];
  const text = str(cfg.baseUrl) || (image ? IMAGE_BASE[service] : DEFAULT_BASE[service]) || '';
  if (!text) throw new Error(`还没有填写 ${label} 地址：到「联网研究」设置里填实例地址后再试`);
  let url: URL;
  try { url = new URL(text); } catch { throw new Error(`${label} 地址不合法：${text.slice(0, 80)}`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${label} 地址只支持 http/https`);
  if (url.username || url.password) throw new Error(`${label} 地址不能包含账号密码`);
  return url.toString().replace(/\/+$/, '');
}

export function isConfigured(service: ServiceId, cfg: ServiceRuntimeConfig): boolean {
  if (!cfg.enabled) return false;
  return service === 'deepseek' ? normalizeKeys(cfg.apiKeys).length > 0
    : service === 'tavily' ? !!str(cfg.apiKey)
      : service === 'searxng' ? !!str(cfg.baseUrl)
        : true;
}

function assertConfigured(service: ServiceId, cfg: ServiceRuntimeConfig): void {
  if (!cfg.enabled) throw new Error(`${SERVICE_LABELS[service]} 已在「联网研究」设置里关闭，换一家再试`);
  if (!isConfigured(service, cfg)) throw new Error(`${SERVICE_LABELS[service]} 还没有配置 ${MISSING_HINT[service] ?? ''}：到「联网研究」设置里补好后再试`);
}

async function tavilySearch(opts: SearchWithServiceOptions, query: string, count: number): Promise<SearchHit[]> {
  const body = JSON.stringify({ api_key: str(opts.apiKey), query, max_results: count, include_answer: false, search_depth: 'basic' });
  const res = await requester(opts, 'tavily')(`${httpBase(opts, 'tavily')}/search`, { method: 'POST', headers: JSON_HEADERS, body });
  return jsonHits(await readCappedJson<JsonResults>(res, 'tavily'));
}

async function tavilyFetch(opts: FetchWithServiceOptions, url: string): Promise<{ title: string; content: string }> {
  const body = JSON.stringify({ api_key: str(opts.apiKey), urls: [url] });
  const res = await requester(opts, 'tavily')(`${httpBase(opts, 'tavily')}/extract`, { method: 'POST', headers: JSON_HEADERS, body });
  const hit = ((await readCappedJson<JsonResults>(res, 'tavily')).results ?? []).find((item) => str(item.raw_content));
  if (!hit) throw new Error('Tavily 没有返回正文（页面可能需要登录或是空页面）');
  return { title: str(hit.title) || str(hit.url) || url, content: String(hit.raw_content).slice(0, MAX_CONTENT_CHARS) };
}

async function searxngSearch(opts: SearchWithServiceOptions, query: string): Promise<SearchHit[]> {
  const qs = new URLSearchParams({ q: query, format: 'json', language: 'zh-CN' }).toString();
  const res = await requester(opts, 'searxng')(`${httpBase(opts, 'searxng')}/search?${qs}`, { headers: { Accept: 'application/json' } });
  return jsonHits(await readCappedJson<JsonResults>(res, 'searxng'));
}

async function bingSearch(opts: SearchWithServiceOptions, query: string): Promise<SearchHit[]> {
  const headers = { Accept: 'text/html', 'Accept-Language': 'zh-CN,zh;q=0.9', 'User-Agent': UA };
  const res = await requester(opts, 'bing')(`${httpBase(opts, 'bing')}/search?${new URLSearchParams({ q: query }).toString()}`, { headers });
  return parseBing(await readCappedText(res));
}

async function duckduckgoSearch(opts: SearchWithServiceOptions, query: string): Promise<SearchHit[]> {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html', 'User-Agent': UA };
  const body = new URLSearchParams({ q: query }).toString();
  const res = await requester(opts, 'duckduckgo')(`${httpBase(opts, 'duckduckgo')}/html/`, { method: 'POST', headers, body });
  return parseDuckDuckGo(await readCappedText(res));
}

export async function searchWithService(opts: SearchWithServiceOptions): Promise<SearchHit[]> {
  assertConfigured(opts.service, opts);
  const query = str(opts.query);
  if (!query) throw new Error('搜索关键词为空');
  if (query.length > MAX_QUERY_CHARS) throw new Error(`搜索关键词过长（上限 ${MAX_QUERY_CHARS} 字）`);
  const count = Math.max(1, Math.min(MAX_COUNT, Math.floor(Number(opts.count)) || 10));
  const hits = opts.service === 'deepseek' ? await deepseekClient(opts).search(query, {
    count,
    needContent: opts.needContent === true,
    oriQuestion: opts.oriQuestion,
    signal: opts.signal,
  })
    : opts.service === 'tavily' ? await tavilySearch(opts, query, count)
      : opts.service === 'searxng' ? await searxngSearch(opts, query)
        : opts.service === 'bing' ? await bingSearch(opts, query)
          : await duckduckgoSearch(opts, query);
  return finish(hits, count);
}

export async function fetchWithService(opts: FetchWithServiceOptions): Promise<{ title: string; content: string }> {
  assertConfigured(opts.service, opts);
  const url = str(opts.url);
  if (!/^https?:\/\//i.test(url) || url.length > MAX_URL_CHARS) throw new Error('需要一个 http(s) 网页地址');
  assertPublicHttpUrl(url);
  if (opts.service === 'deepseek') return deepseekClient(opts).fetchPage(url, { signal: opts.signal });
  if (opts.service === 'tavily') return tavilyFetch(opts, url);
  throw new Error(`${SERVICE_LABELS[opts.service]} 只提供搜索，抓取网页请用 web_fetch 的 DeepSeek/Tavily`);
}

function tavilyImages(payload: unknown): ImageCandidate[] {
  const raw = payload && typeof payload === 'object' ? (payload as { images?: unknown }).images : undefined;
  if (!Array.isArray(raw)) return [];
  const out: ImageCandidate[] = [];
  for (const item of raw) {
    const url = typeof item === 'string' ? item : item && typeof item === 'object' ? str((item as { url?: unknown }).url) : '';
    if (url) out.push({ url, provider: 'Tavily' });
  }
  return out;
}

function searxngImages(payload: unknown): ImageCandidate[] {
  const raw = payload && typeof payload === 'object' ? (payload as { results?: unknown }).results : undefined;
  if (!Array.isArray(raw)) return [];
  const out: ImageCandidate[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const url = str((item as { img_src?: unknown }).img_src) || str((item as { thumbnail_src?: unknown }).thumbnail_src);
    if (url) out.push({ url, provider: 'SearXNG' });
  }
  return out;
}

function decodeBingUrl(raw: string): string {
  return raw.replace(/&amp;/g, '&').replace(/\\\//g, '/').replace(/&quot;/g, '"');
}

function bingImages(html: string): ImageCandidate[] {
  const out: ImageCandidate[] = [];
  const seen = new Set<string>();
  const patterns = [/murl(?:&quot;)?\s*[:=]\s*&quot;(.*?)&quot;/g, /"murl"\s*:\s*"(https?:\\\/\\\/[^"]+)"/g];
  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) {
      const url = decodeBingUrl(match[1] ?? '');
      if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
      seen.add(url);
      out.push({ url, provider: 'Bing' });
    }
  }
  return out;
}

/** 按服务搜索图片候选（不下载、不落盘；SSRF/大小校验由工具层统一完成）。 */
export async function searchImagesWithService(opts: ImageSearchWithServiceOptions): Promise<ImageCandidate[]> {
  assertConfigured(opts.service, opts);
  const query = str(opts.query);
  if (!query) throw new Error('搜索关键词为空');
  if (query.length > MAX_QUERY_CHARS) throw new Error(`搜索关键词过长（上限 ${MAX_QUERY_CHARS} 字）`);
  const count = Math.max(1, Math.min(10, Math.floor(Number(opts.count)) || 1));
  if (opts.service === 'tavily') {
    const body = JSON.stringify({
      api_key: str(opts.apiKey),
      query,
      max_results: Math.min(10, count * 4),
      include_answer: false,
      include_images: true,
    });
    const res = await requester(opts, 'tavily')(`${httpBase(opts, 'tavily', true)}/search`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body,
    });
    return finishImages(tavilyImages(await readCappedJson<JsonResults>(res, 'tavily')), count);
  }
  if (opts.service === 'searxng') {
    const qs = new URLSearchParams({ q: query, categories: 'images', format: 'json', safesearch: '1' });
    const res = await requester(opts, 'searxng')(`${httpBase(opts, 'searxng')}/search?${qs.toString()}`, {
      headers: { Accept: 'application/json' },
    });
    return finishImages(searxngImages(await readCappedJson<JsonResults>(res, 'searxng')), count);
  }
  if (opts.service === 'bing') {
    const qs = new URLSearchParams({ q: query, form: 'HDRSC2', first: '1' });
    const res = await requester(opts, 'bing')(`${httpBase(opts, 'bing', true)}/images/search?${qs.toString()}`, {
      headers: { Accept: 'text/html', 'Accept-Language': 'zh-CN,zh;q=0.9', 'User-Agent': UA },
    });
    return finishImages(bingImages(await readCappedText(res)), count);
  }
  throw new Error(`${SERVICE_LABELS[opts.service]} 不支持图片搜索`);
}

export interface HtmlHit { title: string; url: string; snippet: string }

const plainText = (html: string): string => decodeEntities(String(html ?? '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

function decodeEntities(text: string): string {
  return String(text ?? '')
    .replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)))
    .replace(/&amp;/gi, '&');
}

function ddgUrl(raw: string): string {
  const text = raw.trim();
  const absolute = text.startsWith('//') ? `https:${text}` : text;
  try { return new URL(absolute, 'https://duckduckgo.com').searchParams.get('uddg') || absolute; } catch { return absolute; }
}

export function parseBing(html: string): HtmlHit[] {
  const out: HtmlHit[] = [];
  for (const block of html.matchAll(/<li[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>([\s\S]*?)<\/li>/gi)) {
    const body = block[1] ?? '';
    const anchor = body.match(/<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!anchor) continue;
    const snippet = (body.match(/<p[^>]*>([\s\S]*?)<\/p>/i) ?? [])[1] ?? '';
    out.push({ title: plainText(anchor[2] ?? ''), url: decodeEntities(anchor[1] ?? ''), snippet: plainText(snippet) });
  }
  return out;
}

export function parseDuckDuckGo(html: string): HtmlHit[] {
  const out: HtmlHit[] = [];
  for (const link of html.matchAll(/<a[^>]*class="([^"]*)"([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const cls = link[1] ?? '';
    const href = ((link[2] ?? '').match(/href="([^"]*)"/i) ?? [])[1] ?? '';
    if (cls.includes('result__a')) out.push({ title: plainText(link[3] ?? ''), url: ddgUrl(decodeEntities(href)), snippet: '' });
    else if (cls.includes('result__snippet') && out.length > 0) out[out.length - 1]!.snippet = plainText(link[3] ?? '');
  }
  return out;
}
