import fs from 'node:fs';
import type http from 'node:http';
import type { Context, WebuiRequest, WebuiResponse } from '../../contracts.ts';

/** 扩展页路由处理器（真实对象是 http.IncomingMessage/ServerResponse，在 webui 边界处转换）。 */
export type RouteHandler = (req: WebuiRequest, res: WebuiResponse) => unknown;

/** An exact root API registration reserved by trusted application composition. */
export interface ReservedApiRoute {
  readonly owner: { name: string; apply: NonNullable<Context['fiber']['runtime']>['callback'] };
  readonly method: string;
  readonly path: string;
  readonly uploadContentTypes?: readonly string[];
  readonly maxBodyBytes?: number;
  readonly ignoreBody?: boolean;
  readonly bodyError?: (error: unknown) => Record<string, unknown>;
}

export interface RegisteredRoute {
  readonly id: number;
  readonly plugin: string;
  readonly method: string;
  readonly subPath: string;
  readonly segments: string[];
  readonly handler: RouteHandler;
  readonly maxBodyBytes?: number;
  readonly streamUpload?: boolean;
  readonly rootApi?: ReservedApiRoute;
}

export interface RegisteredAction {
  readonly id: number;
  readonly plugin: string;
  readonly actionId: string;
  readonly label: string;
  readonly run: () => Promise<string>;
}

export interface LogEntry {
  ts: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  /** 产生该日志的插件名（核心日志缺省） */
  plugin?: string;
}

const MAX_BODY_BYTES = 5 * 1024 * 1024;
/** 非流式路由（把请求体读进内存/JSON 解析）的硬上限。 */
const HARD_MAX_BODY_BYTES = 64 * 1024 * 1024;
/**
 * 流式上传路由（`streamUpload: true`，直接落盘不占内存）默认**不设 body 上限**。
 * 只受磁盘空间与 HTTP 客户端/代理超时约束；需要限额时由路由显式传 maxBodyBytes。
 */
export const STREAM_UPLOAD_DEFAULT_MAX_BYTES = Number.POSITIVE_INFINITY;
/** 流式上传路由可显式配置的上限：不设硬上限（传 Infinity / 超大数均等价）。 */
export const MAX_STREAM_UPLOAD_BYTES = Number.POSITIVE_INFINITY;

/** 把路由声明的 body 上限收敛到安全区间；流式路由允许更高的显式上限。 */
function normalizeMaxBodyBytes(
  value: number | undefined,
  streamUpload: boolean,
): number | undefined {
  if (value === undefined) return undefined;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
  const cap = streamUpload ? MAX_STREAM_UPLOAD_BYTES : HARD_MAX_BODY_BYTES;
  // 流式路由允许声明很小的上限（测试/低配额场景）；非流式沿用 1MB 下限
  const floor = streamUpload ? 1024 : 1024 * 1024;
  return Math.min(cap, Math.max(floor, Math.floor(numeric)));
}

export class PayloadTooLargeError extends Error {
  readonly status = 413;

  constructor(message = 'Request body exceeds allowed limit') {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

/** 带 HTTP 状态码的请求错误：路由 catch 后按 `status` 回包（如 415 Unsupported Media Type）。 */
export class HttpStatusError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpStatusError';
    this.status = status;
  }
}

export class UnsupportedMediaTypeError extends HttpStatusError {
  constructor(message = 'Unsupported Media Type: expected application/json') {
    super(415, message);
    this.name = 'UnsupportedMediaTypeError';
  }
}

/** 单个请求头的字符串值；重复头（Node 通常已用 ", " 连接）按非字符串处理。 */
function headerValue(value: string | string[] | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** Content-Type 是否是 JSON（`application/json` 或 `application/*+json`，忽略 charset 等参数）。 */
export function isJsonContentType(req: http.IncomingMessage): boolean {
  const raw = headerValue(req.headers['content-type']);
  if (!raw) return false;
  const mime = raw.split(';')[0]?.trim().toLowerCase() ?? '';
  return mime === 'application/json' || mime.endsWith('+json');
}

/**
 * 请求是否真的带了请求体（无 Content-Length 且非 chunked 时 Node 视为空体）。
 * 用于区分"无 body 的 JSON 调用"（`POST /snapshot` 等，允许省略 Content-Type）
 * 与"带 body 却用非 JSON Content-Type"（`text/plain` 表单构造 JSON 的攻击手法）。
 */
export function requestHasBody(req: http.IncomingMessage): boolean {
  const declared = headerValue(req.headers['content-length']);
  if (declared !== undefined) {
    const length = Number(declared);
    if (Number.isFinite(length)) return length > 0;
  }
  return headerValue(req.headers['transfer-encoding']) !== undefined;
}

/** 二进制上传 MIME，供统一 Carrier 区分上传与普通 JSON 写请求。 */
export function isUploadContentType(req: http.IncomingMessage): boolean {
  const mime = requestMimeType(req) ?? '';
  return (
    mime === 'application/octet-stream' ||
    mime === 'application/zip' ||
    mime === 'multipart/form-data' ||
    mime.startsWith('image/') ||
    mime.startsWith('audio/') ||
    mime.startsWith('video/')
  );
}

export function requestMimeType(req: http.IncomingMessage): string | undefined {
  return headerValue(req.headers['content-type'])?.split(';')[0]?.trim().toLowerCase();
}

export interface ApiRequestTrustOptions {
  readonly bindHost: string;
  readonly trustedHosts?: readonly string[];
  readonly allowNonJsonBody?: boolean;
}

export type ApiRequestTrustResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: 403 | 415;
      readonly error: string;
    };

interface ParsedAuthority {
  readonly hostname: string;
  readonly authority: string;
}

function normalizeHostname(hostname: string): string {
  const lower = hostname.toLowerCase();
  return lower.endsWith('.') ? lower.slice(0, -1) : lower;
}

function authorityCandidate(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes('://')) return trimmed;
  if (!trimmed.startsWith('[') && (trimmed.match(/:/g)?.length ?? 0) > 1) {
    return `http://[${trimmed}]`;
  }
  return `http://${trimmed}`;
}

function parseAuthority(raw: string): ParsedAuthority | undefined {
  if (!raw.trim()) return undefined;
  try {
    const parsed = new URL(authorityCandidate(raw));
    if (
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return undefined;
    }
    return {
      hostname: normalizeHostname(parsed.hostname),
      authority: parsed.host.toLowerCase(),
    };
  } catch {
    return undefined;
  }
}

function isLoopbackHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]') return true;
  const octets = hostname.split('.');
  if (octets.length !== 4 || octets[0] !== '127') return false;
  return octets.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const value = Number(part);
    return value >= 0 && value <= 255;
  });
}

function isRfc1918Host(hostname: string): boolean {
  const octets = hostname.split('.');
  if (octets.length !== 4) return false;
  if (
    !octets.every((part) => {
      if (!/^\d{1,3}$/.test(part)) return false;
      const value = Number(part);
      return value >= 0 && value <= 255;
    })
  ) {
    return false;
  }
  const first = Number(octets[0]);
  const second = Number(octets[1]);
  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

function isWildcardBindHost(hostname: string): boolean {
  return hostname === '0.0.0.0' || hostname === '::' || hostname === '[::]';
}

/**
 * 把一次 `/api/*` 请求的信任条件收敛成一个决定。
 *
 * Host 是 DNS Rebinding 的权威边界：只接受 loopback、实际 bindHost 与显式
 * `trustedHosts`。通配绑定且没有 trustedHosts 时，仅为 RFC1918 私网地址保留
 * 容器/局域网兼容；任何公网域名都必须显式列入白名单。
 */
export function evaluateApiRequestTrust(
  req: http.IncomingMessage,
  opts: ApiRequestTrustOptions,
): ApiRequestTrustResult {
  const host = parseAuthority(headerValue(req.headers.host) ?? '');
  if (!host) {
    return { ok: false, status: 403, error: 'Forbidden: missing or invalid Host header' };
  }

  const bindHost = parseAuthority(opts.bindHost);
  const trustedHostnames = new Set<string>();
  for (const raw of opts.trustedHosts ?? []) {
    const parsed = parseAuthority(raw);
    if (parsed) trustedHostnames.add(parsed.hostname);
  }
  const wildcardBind = Boolean(bindHost && isWildcardBindHost(bindHost.hostname));
  const hostAllowed =
    isLoopbackHost(host.hostname) ||
    host.hostname === bindHost?.hostname ||
    trustedHostnames.has(host.hostname) ||
    (wildcardBind && trustedHostnames.size === 0 && isRfc1918Host(host.hostname));
  if (!hostAllowed) {
    return { ok: false, status: 403, error: 'Forbidden: untrusted Host header' };
  }

  const fetchSite = headerValue(req.headers['sec-fetch-site'])?.toLowerCase();
  if (fetchSite === 'cross-site') {
    return { ok: false, status: 403, error: 'Forbidden: cross-site request rejected' };
  }

  const rawOrigin = headerValue(req.headers.origin);
  if (rawOrigin !== undefined) {
    if (rawOrigin.toLowerCase() === 'null') {
      return { ok: false, status: 403, error: 'Forbidden: opaque Origin rejected' };
    }
    try {
      const origin = new URL(rawOrigin);
      if (
        (origin.protocol !== 'http:' && origin.protocol !== 'https:') ||
        origin.username ||
        origin.password ||
        origin.pathname !== '/' ||
        origin.search ||
        origin.hash ||
        origin.host.toLowerCase() !== host.authority
      ) {
        return { ok: false, status: 403, error: 'Forbidden: Origin must match Host' };
      }
    } catch {
      return { ok: false, status: 403, error: 'Forbidden: invalid Origin' };
    }
  } else {
    const rawReferer = headerValue(req.headers.referer);
    if (rawReferer !== undefined) {
      try {
        const referer = new URL(rawReferer);
        if (
          (referer.protocol !== 'http:' && referer.protocol !== 'https:') ||
          referer.host.toLowerCase() !== host.authority
        ) {
          return { ok: false, status: 403, error: 'Forbidden: Referer must match Host' };
        }
      } catch {
        return { ok: false, status: 403, error: 'Forbidden: invalid Referer' };
      }
    }
  }

  const method = (req.method ?? 'GET').toUpperCase();
  if (
    (method === 'POST' || method === 'PUT' || method === 'PATCH') &&
    requestHasBody(req) &&
    !isJsonContentType(req) &&
    !opts.allowNonJsonBody
  ) {
    return {
      ok: false,
      status: 415,
      error: 'Unsupported Media Type: expected application/json',
    };
  }

  return { ok: true };
}

/**
 * 解码并重新编码各个 API 路径段，移除重复与末尾的分隔符。
 * 门禁与路由共用结果，参数里的编码分隔符仍属于同一个路径段。
 */
export function canonicalizeApiPath(rawPathname: string): string | undefined {
  if (!rawPathname.startsWith('/')) return undefined;
  const segments: string[] = [];
  for (const rawSegment of rawPathname.split('/')) {
    if (rawSegment === '') continue;
    const segment = safeDecodeURIComponent(rawSegment);
    if (segment === undefined || segment.includes('\0')) return undefined;
    if (segment.split(/[\\/]+/).some((part) => part.trim() === '..')) return undefined;
    segments.push(encodeURIComponent(segment));
  }
  return segments.length > 0 ? `/${segments.join('/')}` : '/';
}

/**
 * 解码单个 URL 片段；畸形的百分号编码返回 undefined。
 */
export function safeDecodeURIComponent(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/**
 * 写 JSON 响应。
 *
 * 幂等保护：响应一旦开始写（`headersSent`）或已结束，就直接放弃并仅在已结束时静默返回。
 * 之前只判 `writableEnded`，在"handler 已 writeHead+end、上层兜底又 sendJson"的路径上
 * 会抛 `ERR_HTTP_HEADERS_SENT`；该异常发生在 createServer 的 `.catch` 回调里，
 * 属于**未捕获异常 → 整个 bot 进程退出**（2026-11-21 实测：打开扩展页后服务直接挂掉）。
 */
export function sendJson(res: WebuiResponse, status: number, payload: unknown): void {
  if (res.writableEnded || res.headersSent) {
    if (!res.writableEnded) {
      try {
        res.end?.();
      } catch {
        // 已经无法安全收尾，交给连接层处理
      }
    }
    return;
  }
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  if (status === 413) {
    headers.Connection = 'close';
  }
  res.writeHead?.(status, headers);
  res.end?.(JSON.stringify(payload));
}

export function readRequestBuffer(
  req: http.IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const clHeader = req.headers['content-length'];
    const declaredLen = typeof clHeader === 'string' ? Number(clHeader) : Number.NaN;
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      req.pause();
      reject(new PayloadTooLargeError());
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      reject(err);
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        fail(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => fail(err));
  });
}

export async function readRequestBody(
  req: http.IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<string> {
  const buf = await readRequestBuffer(req, maxBytes);
  return buf.toString('utf8');
}

export async function readJsonBody(req: http.IncomingMessage, maxBytes?: number): Promise<Record<string, unknown>> {
  // JSON 端点强制 JSON Content-Type（F4）：否则跨站 `<form enctype="text/plain">`
  // 可以把合法 JSON 塞进 text/plain body 绕过 Origin 校验。
  // 例外：无 Content-Type 且无 body 的调用（如 `POST /api/plugins/:id/snapshot`）视为空对象，
  // 避免破坏"无 body 的 JSON 端点"这一既有调用方式；带 body 但非 JSON 一律 415。
  if (!isJsonContentType(req)) {
    if (!headerValue(req.headers['content-type']) && !requestHasBody(req)) return {};
    throw new UnsupportedMediaTypeError();
  }
  const raw = await readRequestBody(req, maxBytes);
  if (!raw.trim()) return {};
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
}

export function normalizeRouteSegments(subPath: string): string[] {
  return subPath
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function compileRoute(
  id: number,
  plugin: string,
  method: string,
  subPath: string,
  handler: RouteHandler,
  options?: { maxBodyBytes?: number; streamUpload?: boolean },
): RegisteredRoute {
  const streamUpload = options?.streamUpload === true;
  const maxBodyBytes = normalizeMaxBodyBytes(options?.maxBodyBytes, streamUpload);
  return {
    id,
    plugin,
    method: method.toUpperCase(),
    subPath,
    segments: normalizeRouteSegments(subPath),
    handler,
    ...(maxBodyBytes ? { maxBodyBytes } : {}),
    ...(streamUpload ? { streamUpload: true } : {}),
  };
}

export function matchRoute(
  pattern: string[],
  actual: string[],
): Record<string, string> | undefined {
  if (pattern.length !== actual.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i];
    const a = safeDecodeURIComponent(actual[i]);
    if (a === undefined) return undefined;
    if (p.startsWith(':')) {
      params[p.slice(1)] = a;
    } else if (p !== a) {
      return undefined;
    }
  }
  return params;
}

export function findRegisteredRoute(routes: readonly RegisteredRoute[], method: string, pathname: string, plugin?: string) {
  const segments = normalizeRouteSegments(pathname);
  for (const route of routes) {
    if (route.method !== method || (plugin === undefined ? !route.rootApi : route.rootApi || route.plugin !== plugin)) continue;
    const params = matchRoute(route.segments, segments);
    if (params) return { route, params };
  }
  return undefined;
}

export function readJsonFile<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
