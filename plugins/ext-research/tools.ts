import crypto from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import type { Context, LlmService, ModelSlotValue, UnifiedMessageEvent } from '../../src/contracts.ts';
import type { ResearchSettings } from './config.ts';
import { SERVICE_LABELS } from './budget.ts';
import type { SearchHit } from './providers.ts';
import { RouterError, type SearchRouter } from './router.ts';

export interface ResultItem {
  title: string;
  url: string;
  snippet: string;
  content?: string;
}

/** 搜索结果 → 带引用编号的纯文本（不同引擎返回的摘要长度不一，统一截断）。 */
export function formatResults(query: string, results: ResultItem[], withContent = false, via?: string): string {
  if (results.length === 0) return `没有搜到「${query}」的结果，可以换个说法或补充更具体的关键词。`;
  const body = results.map((r, i) => {
    const content = withContent && r.content ? `\n   正文摘录：${r.content.slice(0, 1_200)}` : '';
    return `[${i + 1}] ${r.title}\n   URL: ${r.url}\n   摘要：${r.snippet || '（无摘要）'}${content}`;
  });
  const source = via ? `（来自 ${via}）` : '';
  return `搜索「${query}」的结果${source}（引用时用 [编号]，例如 [1]）：\n${body.join('\n')}`.slice(0, 3_800);
}

/**
 * 「先研究再回答」：搜索路由负责取资料（多引擎自动换家），对话模型负责归纳。
 * 依赖注入 search/fetchPage，避免和 router 循环引用。
 */
export interface ResearchOptions {
  question: string;
  search: (query: string, opts: { signal?: AbortSignal }) => Promise<SearchHit[]>;
  fetchPage: (url: string, opts: { signal?: AbortSignal }) => Promise<{ title: string; content: string }>;
  llm?: Pick<LlmService, 'chat'>;
  model?: ModelSlotValue;
  maxQueries: number;
  maxPages: number;
  pageMaxChars: number;
  totalBudgetMs: number;
  sessionId: string;
  signal?: AbortSignal;
  log?: (message: string) => void;
}

export interface ResearchResult {
  answer: string;
  queries: string[];
  sources: Array<{ title: string; url: string; read: boolean }>;
}

const PLAN_SYSTEM = '你是搜索规划助手。根据用户问题生成覆盖不同角度的搜索查询，只输出 JSON：{"queries":["查询1","查询2"]}，不要解释。';
const ANSWER_SYSTEM = '你是严谨的研究助理。只依据给出的资料回答：先给 2-4 句结论，再列关键依据并标注来源编号（如 [1]）；资料不足就直接说明，禁止编造。纯文本、不用 Markdown 标题，总长度不超过 900 字。';

function remaining(deadline: number): number {
  return deadline - Date.now();
}

function budgetSignal(parent: AbortSignal | undefined, deadline: number, reserveMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(1, remaining(deadline) - reserveMs));
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

function parseQueries(text: string, limit: number): string[] {
  const body = String(text ?? '').replace(/```(?:json)?/gi, ' ').trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return [];
  try {
    const parsed = JSON.parse(body.slice(start, end + 1)) as { queries?: unknown };
    if (!Array.isArray(parsed.queries)) return [];
    const out: string[] = [];
    for (const item of parsed.queries) {
      const q = String(item ?? '').trim();
      if (q && q.length <= 128 && !out.includes(q)) out.push(q);
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

function dedupe(results: SearchHit[], limit: number): SearchHit[] {
  const seen = new Set<string>();
  const out: SearchHit[] = [];
  for (const item of results) {
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

async function callLlm(opts: ResearchOptions, deadline: number, systemPrompt: string, userContent: string): Promise<string> {
  if (!opts.llm) return '';
  const ms = Math.min(40_000, Math.max(1_000, remaining(deadline)));
  const timeout = AbortSignal.timeout(ms);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const res = await opts.llm.chat({
    ...(opts.model ? { model: opts.model } : {}),
    task: opts.model ? 'chat' : 'coding',
    sessionId: opts.sessionId,
    systemPrompt,
    messages: [{ role: 'user', content: userContent }],
    signal,
  });
  return String(res?.text ?? '').trim();
}

export async function runDeepResearch(opts: ResearchOptions): Promise<ResearchResult> {
  const question = String(opts.question ?? '').trim();
  if (!question) throw new Error('研究问题为空');
  if (question.length > 500) throw new Error('研究问题过长（上限 500 字）');
  const deadline = Date.now() + Math.max(10_000, opts.totalBudgetMs);
  const maxQueries = Math.max(1, Math.min(4, Math.floor(opts.maxQueries) || 2));
  const maxPages = Math.max(1, Math.min(5, Math.floor(opts.maxPages) || 3));
  const log = opts.log ?? (() => {});

  let queries: string[] = [];
  if (opts.llm && remaining(deadline) > 8_000) {
    try {
      const planned = await callLlm(opts, deadline, PLAN_SYSTEM, `问题：${question}\n最多 ${maxQueries} 条查询。`);
      queries = parseQueries(planned, maxQueries);
    } catch (err) {
      log(`research plan failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (queries.length === 0) queries = [question];
  queries = [...new Set(queries)].slice(0, maxQueries);

  const collected: SearchHit[] = [];
  for (const query of queries) {
    if (remaining(deadline) < 4_000) { log('research search skipped: budget exhausted'); break; }
    try {
      const results = await opts.search(query, { signal: budgetSignal(opts.signal, deadline, 1_500) });
      collected.push(...results);
    } catch (err) {
      if (opts.signal?.aborted) break;
      log(`research search failed for "${query.slice(0, 40)}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const sources = dedupe(collected, Math.max(3, Math.min(8, maxPages + 4)));
  if (sources.length === 0) {
    return {
      answer: '没搜到可用资料，可以换个说法、补充更具体的关键词，或稍后再试。',
      queries,
      sources: [],
    };
  }

  const read: Array<{ title: string; url: string; text: string }> = [];
  for (const source of sources.slice(0, maxPages)) {
    if (remaining(deadline) < 5_000) break;
    try {
      const content = source.content && source.content.length >= 200
        ? source.content
        : (await opts.fetchPage(source.url, { signal: budgetSignal(opts.signal, deadline, 1_000) })).content;
      read.push({ title: source.title, url: source.url, text: content.slice(0, opts.pageMaxChars) });
    } catch (err) {
      if (opts.signal?.aborted) break;
      log(`research fetch failed (${source.url.slice(0, 80)}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const material = [
    sources.map((s, i) => `[${i + 1}] ${s.title} — ${s.url}\n${s.snippet || '（无摘要）'}`).join('\n'),
    read.length > 0
      ? `\n精读正文：\n${read.map((p) => `[${sources.findIndex((s) => s.url === p.url) + 1}] ${p.title}\n${p.text}`).join('\n\n')}`
      : '',
  ].join('\n').slice(0, 14_000);

  let answer = '';
  if (opts.llm && remaining(deadline) > 6_000) {
    try {
      answer = await callLlm(opts, deadline, ANSWER_SYSTEM, `问题：${question}\n\n资料：\n${material}`);
    } catch (err) {
      log(`research synthesis failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!answer) {
    answer = `没来得及做归纳，先给你搜到的资料：\n${sources.map((s, i) => `[${i + 1}] ${s.title} — ${s.url}\n${s.snippet || ''}`).join('\n')}`;
  }

  const sourceLines = sources.map((s, i) => `[${i + 1}] ${s.title} — ${s.url}`);
  return {
    answer: `${answer}\n\n来源：\n${sourceLines.join('\n')}`.slice(0, 2_400),
    queries,
    sources: sources.map((s) => ({ title: s.title, url: s.url, read: read.some((p) => p.url === s.url) })),
  };
}

/**
 * 搜图并安全落盘：只在本地缓存图片，绝不把外网 URL 直接交给 QQ/OneBot。
 * 候选由 SearchRouter.searchImages() 获取（每跳预算/熔断/记账），这里只做 SSRF、
 * MIME/magic、字节上限校验与本地落盘。
 */
export const IMAGE_SEARCH_TRIGGERS = ['找图', '搜图', '发张图', '配图', '壁纸', '来张图', '找张图'];
const MAX_COUNT = 3;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_INLINE_BYTES = 3 * 1024 * 1024;
const CACHE_TTL_MS = 24 * 60 * 60_000;
const FETCH_TIMEOUT_MS = 8_000;
const USER_AGENT = 'Mozilla/5.0 (compatible; Kenshio/0.1; +https://github.com/kenshio)';
const MIME_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
};

export interface ImageSearchRouter {
  searchImages(input: { query: string; count?: number; signal?: AbortSignal }): Promise<{
    candidates: Array<{ url: string; provider: string }>;
  }>;
}

export interface ImageSearchOptions {
  query: string;
  count?: number;
  platform?: string;
  cacheDir: string;
  settings: ResearchSettings;
  router: ImageSearchRouter;
  fetchImpl?: typeof fetch;
  resolveHost?: (hostname: string) => Promise<string[]>;
  now?: () => number;
  signal?: AbortSignal;
  log?: { warn(message: string): void };
}

export interface ImageSearchResult {
  text: string;
  images: string[];
}

interface Downloaded {
  file: string;
  size: number;
  host: string;
  mime: string;
}

const textOf = (value: unknown): string => String(value ?? '').trim();

async function defaultResolveHost(hostname: string): Promise<string[]> {
  const rows = await lookup(hostname, { all: true, verbatim: true });
  return rows.map((row) => row.address);
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0)
    || (a === 198 && (b === 18 || b === 19));
}

function isPrivateIpv6(ip: string): boolean {
  const value = ip.toLowerCase();
  if (value === '::' || value === '::1') return true;
  if (value.startsWith('::ffff:')) return isPrivateIpv4(value.slice(7));
  return value.startsWith('fc') || value.startsWith('fd')
    || value.startsWith('fe8') || value.startsWith('fe9')
    || value.startsWith('fea') || value.startsWith('feb')
    || value.startsWith('ff');
}

/** 只放行 http(s) 公网地址；DNS 解析到任一私网地址即拒绝（防 DNS rebinding 辅助）。 */
export async function assertPublicImageUrl(
  raw: string,
  resolveHost: (hostname: string) => Promise<string[]> = defaultResolveHost,
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('图片地址不合法');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('图片地址只支持 http/https');
  if (url.username || url.password) throw new Error('图片地址不能包含账号密码');
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('已拦截私网/回环图片地址');
  }
  const directIp = net.isIP(host);
  if (directIp === 4 && isPrivateIpv4(host)) throw new Error('已拦截私网/回环图片地址');
  if (directIp === 6 && isPrivateIpv6(host)) throw new Error('已拦截私网/回环图片地址');
  if (directIp === 0) {
    let addresses: string[];
    try {
      addresses = await resolveHost(host);
    } catch {
      throw new Error('图片域名无法解析');
    }
    if (addresses.length === 0) throw new Error('图片域名无法解析');
    for (const address of addresses) {
      if ((net.isIP(address) === 4 && isPrivateIpv4(address)) || (net.isIP(address) === 6 && isPrivateIpv6(address))) {
        throw new Error('已拦截私网/回环图片地址');
      }
    }
  }
  return url;
}

function timeoutSignal(parent?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

async function readCappedBody(res: Response): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) throw new Error('图片超过 10MB 上限');
  const reader = res.body?.getReader();
  if (!reader) {
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.byteLength > MAX_IMAGE_BYTES) throw new Error('图片超过 10MB 上限');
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
      if (total > MAX_IMAGE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error('图片超过 10MB 上限');
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

function magicMatches(mime: string, body: Buffer): boolean {
  if (mime === 'image/png') return body.length >= 8 && body.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  if (mime === 'image/jpeg') return body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff;
  if (mime === 'image/gif') return body.length >= 4 && body.subarray(0, 4).toString('ascii') === 'GIF8';
  if (mime === 'image/webp') return body.length >= 12 && body.subarray(0, 4).toString('ascii') === 'RIFF' && body.subarray(8, 12).toString('ascii') === 'WEBP';
  if (mime === 'image/avif') return body.length >= 12 && body.subarray(4, 8).toString('ascii') === 'ftyp';
  return false;
}

async function downloadImage(
  candidate: { url: string },
  cacheDir: string,
  fetchImpl: typeof fetch,
  resolveHost: (hostname: string) => Promise<string[]>,
  signal?: AbortSignal,
): Promise<Downloaded> {
  if (signal?.aborted) throw new Error('已取消');
  const url = await assertPublicImageUrl(candidate.url, resolveHost);
  const res = await fetchImpl(url.toString(), {
    redirect: 'error',
    signal: timeoutSignal(signal),
    headers: { Accept: 'image/*', 'User-Agent': USER_AGENT },
  });
  if (!res.ok) throw new Error(`图片下载 HTTP ${res.status}`);
  const mime = textOf(res.headers.get('content-type')).split(';')[0]?.trim().toLowerCase() ?? '';
  if (!mime.startsWith('image/') || mime === 'image/svg+xml') throw new Error('响应不是受支持的位图');
  const ext = MIME_EXT[mime];
  if (!ext) throw new Error(`不支持图片类型 ${mime}`);
  const body = await readCappedBody(res);
  if (!magicMatches(mime, body)) throw new Error('图片 magic bytes 与类型不匹配');
  const hash = crypto.createHash('sha256').update(body).digest('hex');
  const file = path.join(cacheDir, `${hash}${ext}`);
  try {
    await writeFile(file, body, { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  return { file, size: body.byteLength, host: url.hostname, mime };
}

async function pruneCache(cacheDir: string, now: number): Promise<void> {
  let names: string[];
  try {
    names = await readdir(cacheDir);
  } catch {
    return;
  }
  await Promise.all(names.map(async (name) => {
    const file = path.join(cacheDir, name);
    try {
      const info = await stat(file);
      if (now - info.mtimeMs > CACHE_TTL_MS) await rm(file, { force: true });
    } catch {
      /* 已被其他请求删除 */
    }
  }));
}

async function payloadFor(downloaded: Downloaded, platform: string | undefined): Promise<string | undefined> {
  if (platform !== 'webchat' && platform !== 'web') return downloaded.file;
  if (downloaded.size > MAX_INLINE_BYTES) return undefined;
  try {
    return `data:${downloaded.mime};base64,${(await readFile(downloaded.file)).toString('base64')}`;
  } catch {
    return undefined;
  }
}

/** 搜图主入口：返回可直接发给平台的消息（OneBot 本地路径 / WebChat data URL）。 */
export async function runImageSearch(options: ImageSearchOptions): Promise<ImageSearchResult> {
  const query = textOf(options.query);
  const count = Math.max(1, Math.min(MAX_COUNT, Math.floor(Number(options.count) || 1)));
  const fetchImpl = options.fetchImpl ?? fetch;
  const resolveHost = options.resolveHost ?? defaultResolveHost;
  const now = options.now ?? Date.now;
  const warn = (message: string): void => options.log?.warn(message);

  if (!query) return { text: '用法：给我一个搜索关键词，例如「猫 壁纸」。', images: [] };
  await mkdir(options.cacheDir, { recursive: true });
  await pruneCache(options.cacheDir, now());
  let candidates: Array<{ url: string }> = [];
  try {
    candidates = (await options.router.searchImages({ query, count, signal: options.signal })).candidates;
  } catch (err) {
    warn(`图片搜索失败：${err instanceof Error ? err.message : String(err)}`);
  }
  const images: string[] = [];
  const hosts = new Set<string>();
  for (const candidate of candidates) {
    if (images.length >= count) break;
    if (options.signal?.aborted) break;
    try {
      const downloaded = await downloadImage(candidate, options.cacheDir, fetchImpl, resolveHost, options.signal);
      const payload = await payloadFor(downloaded, options.platform);
      if (!payload) continue;
      images.push(payload);
      hosts.add(downloaded.host);
    } catch (err) {
      warn(`跳过图片 ${candidate.url.slice(0, 120)}：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  await pruneCache(options.cacheDir, now());
  if (images.length === 0) {
    return { text: '没有找到可发送的图片（候选图被安全校验拦截或搜图源不可用），可以换个关键词再试。', images: [] };
  }
  const source = hosts.size > 0 ? `（来源：${[...hosts].slice(0, 3).join('、')}）` : '';
  return { text: `已发送 ${images.length} 张图片${source}。`, images };
}

export interface ToolDeps {
  ctx: Context;
  router: SearchRouter;
  settings: ResearchSettings;
  dataDir: string;
  log: { info(message: string): void; warn(message: string): void };
}

const NO_SERVICE_HINT = '还没有可用的搜索服务：到「配置文件中心 → 联网研究」配置 DeepSeek Key、Tavily Key、SearXNG 地址或打开免 Key 的 Bing/DuckDuckGo 后再试。';

function unavailableHint(router: SearchRouter): string {
  const states = Object.values(router.availability());
  const count = (code: string) => states.filter((state) => state.code === code).length;
  const reasons: string[] = [];
  if (count('nokey') > 0) reasons.push(`${count('nokey')} 家未配置 Key/地址`);
  if (count('circuit') > 0) reasons.push(`${count('circuit')} 家熔断冷却中`);
  if (count('cap') > 0) reasons.push(`${count('cap')} 家本月调用达上限`);
  if (count('budget') > 0) reasons.push(`${count('budget')} 家超出费用预算`);
  if (count('off') > 0) reasons.push(`${count('off')} 家已关闭`);
  if (reasons.length === 0) return NO_SERVICE_HINT;
  return `当前没有可用搜索服务：${reasons.join('；')}。可在「搜索与研究 → 设置」调整配置、预算或重置熔断，或到「配置文件中心 → 联网研究」检查后再试。`;
}

function errorText(err: unknown): string {
  if (err instanceof Error && err.name === 'AbortError') return '已取消或超时';
  if (err instanceof RouterError) return `${err.message}。${err.advice}`.trim();
  return err instanceof Error ? err.message : String(err);
}

/** 注册 web_search / web_fetch / image_search / deep_research。路由与记账都在 SearchRouter 内部完成。 */
export function registerResearchTools(ctx: Context, deps: ToolDeps): void {
  const { router, settings, dataDir, log } = deps;
  const usable = () => Object.values(router.availability()).filter((item) => item.ok).length;
  const timeout = Math.max(2_000, Math.min(60_000, settings.timeoutMs));

  ctx.pipeline.registerTool({
    name: 'web_search',
    slashCommand: '搜索',
    triggers: ['搜索一下', '搜一下', '帮我搜', '查一下', '最新消息', '新闻', '网上查', '查资料', '百度一下'],
    scope: 'all',
    adminOnly: settings.adminOnly,
    timeoutMs: Math.max(25_000, timeout + 5_000),
    description: '联网搜索最新信息，自动选择最合适的搜索引擎并在失败时换一家，返回标题/链接/摘要 + 引用编号；需要细节再用 web_fetch',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词（≤128 字）' },
        count: { type: 'number', description: '可选：返回条数（1-20）' },
        need_content: { type: 'boolean', description: '可选：是否同时返回正文（默认按插件配置）' },
        ori_question: { type: 'string', description: '可选：用户的原始问题，帮助搜索理解上下文' },
      },
      required: ['query'],
    },
    async execute(args: { query?: string; count?: number; need_content?: boolean; ori_question?: string }, call: { event?: UnifiedMessageEvent; signal?: AbortSignal }) {
      if (usable() === 0) return unavailableHint(router);
      const query = String(args?.query ?? '').trim();
      if (!query) return '用法：给我一个搜索关键词。';
      const withContent = typeof args?.need_content === 'boolean' ? args.need_content : settings.needContent;
      try {
        const outcome = await router.search({
          tool: 'web_search',
          query,
          count: Math.max(1, Math.min(20, Number(args?.count) || settings.count)),
          needContent: withContent,
          oriQuestion: String(args?.ori_question ?? '').trim() || undefined,
          signal: call?.signal,
        });
        return formatResults(query, outcome.hits, withContent, SERVICE_LABELS[outcome.via]);
      } catch (err) {
        log.warn(`web_search failed: ${errorText(err)}`);
        return `搜索失败：${errorText(err)}`;
      }
    },
  });

  ctx.pipeline.registerTool({
    name: 'web_fetch',
    slashCommand: '读网页',
    triggers: ['http://', 'https://', '读一下网页', '打开这个链接', '看看这个链接', '抓取网页', '总结链接'],
    scope: 'all',
    adminOnly: settings.adminOnly,
    timeoutMs: Math.max(25_000, timeout + 5_000),
    description: '抓取指定网页并返回标题与正文（自动转纯文本），适合配合 web_search 精读某条结果',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: 'http(s) 网页地址' } },
      required: ['url'],
    },
    async execute(args: { url?: string }, call: { event?: UnifiedMessageEvent; signal?: AbortSignal }) {
      const url = String(args?.url ?? '').trim();
      if (!/^https?:\/\//i.test(url)) return '用法：给我一个 http(s) 网页地址。';
      try {
        const page = await router.fetchPage(url, { tool: 'web_fetch', signal: call?.signal });
        return [`URL: ${url}`, page.title ? `标题: ${page.title}` : '', '', page.content.slice(0, 6_000), '', `来源: ${SERVICE_LABELS[page.via]}`]
          .filter((line) => line !== '')
          .join('\n');
      } catch (err) {
        log.warn(`web_fetch failed: ${errorText(err)}`);
        return `抓取失败：${errorText(err)}`;
      }
    },
  });

  ctx.pipeline.registerTool({
    name: 'image_search',
    slashCommand: '搜图',
    triggers: IMAGE_SEARCH_TRIGGERS,
    scope: 'all',
    adminOnly: settings.adminOnly,
    resident: false,
    timeoutMs: 45_000,
    description: '按关键词搜索图片并直接发送到当前聊天（最多 3 张）；图片先由服务端做 SSRF 校验并下载到本地缓存，再把本地文件投递给平台，不把外网 URL 透传给 QQ',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '图片关键词（如「橘猫 壁纸」「赛博朋克 城市」）' },
        count: { type: 'number', description: '发送张数，默认 1，最多 3' },
      },
      required: ['query'],
    },
    async execute(args: { query?: string; count?: number }, call: { event?: UnifiedMessageEvent; signal?: AbortSignal }) {
      const query = String(args?.query ?? '').trim();
      if (!query) return '用法：给我一个搜图关键词，例如「猫 壁纸」。';
      const result = await runImageSearch({
        query,
        count: Math.max(1, Math.min(3, Number(args?.count) || 1)),
        platform: call?.event?.platform,
        cacheDir: path.join(dataDir, 'cache', 'image-search'),
        settings,
        router,
        ...(settings.fetchImpl ? { fetchImpl: settings.fetchImpl } : {}),
        signal: call?.signal,
        log: { warn: (message) => log.warn(message) },
      });
      return result.images.length > 0 ? { text: result.text, images: result.images } : result.text;
    },
  });

  ctx.pipeline.registerTool({
    name: 'deep_research',
    slashCommand: '研究',
    triggers: ['研究一下', '帮我研究', '深入查一下', '调研一下', '查清楚', '分析一下最新'],
    scope: 'all',
    adminOnly: settings.adminOnly,
    timeoutMs: 120_000,
    description: '多步研究：先规划多个搜索、精读前几篇网页，再归纳成带来源的结论（约 10-60 秒）',
    parameters: {
      type: 'object',
      properties: { question: { type: 'string', description: '要研究的问题（越具体越好）' } },
      required: ['question'],
    },
    async execute(args: { question?: string; _raw?: string }, call: { event?: UnifiedMessageEvent; signal?: AbortSignal }) {
      const question = String(args?.question ?? args?._raw ?? '').trim();
      if (!question) return '用法：/研究 <问题>，或说“帮我研究一下 …”。';
      if (usable() === 0) return unavailableHint(router);
      const llm = ctx.get('llm') as LlmService | undefined;
      try {
        const result = await runDeepResearch({
          question,
          search: async (query, opts) => (await router.search({ tool: 'deep_research', query, signal: opts.signal })).hits,
          fetchPage: (url, opts) => router.fetchPage(url, { tool: 'web_fetch', signal: opts.signal }),
          llm: llm && typeof llm.chat === 'function' ? llm : undefined,
          ...(settings.model ? { model: settings.model } : {}),
          maxQueries: settings.maxQueries,
          maxPages: settings.maxPages,
          pageMaxChars: settings.pageMaxChars,
          totalBudgetMs: 100_000,
          sessionId: call?.event?.sessionId ?? 'sys:research',
          signal: call?.signal,
          log: (message) => log.warn(message),
        });
        log.info(`research done: ${question.slice(0, 60)} queries=${result.queries.length} sources=${result.sources.length} read=${result.sources.filter((s) => s.read).length}`);
        return result.answer;
      } catch (err) {
        log.warn(`deep_research failed: ${errorText(err)}`);
        return `研究失败：${errorText(err)}`;
      }
    },
  });
}
