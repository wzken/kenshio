import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

const TOKEN_STORAGE_KEY = 'kenshio_token';

export function getAuthToken(): string {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function setAuthToken(token: string): void {
  try {
    if (token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota / private mode failures
  }
}

export function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  const token = getAuthToken();
  if (token) {
    headers['X-Kenshio-Token'] = token;
  }
  return headers;
}

export interface ApiError extends Error {
  status?: number;
  data?: Record<string, unknown>;
}

export interface ConfigSaveResult {
  requiresRestart?: boolean;
  activationFailed?: boolean;
  restored?: boolean;
  diskRestored?: boolean;
}

export async function savePluginConfig<T extends ConfigSaveResult>(
  method: 'PUT' | 'POST',
  url: string,
  body: unknown,
): Promise<T> {
  try {
    return await api<T>(method, url, body);
  } catch (error) {
    const response = error as ApiError | undefined;
    if (response?.status === 409 && response.data?.activationFailed === true
      && response.data.saved === false && typeof response.data.diskRestored === 'boolean') {
      return response.data as T;
    }
    throw error;
  }
}

export function configActivationFailure(result: ConfigSaveResult): string {
  const disk = result.diskRestored === true
    ? '失败插件的磁盘配置已恢复。' : '无法确认磁盘配置已恢复，请在重启前核对配置文件。';
  return `热重载失败。${disk}${result.restored ? '已恢复原运行配置。' : '请检查日志并确认插件运行状态。'}`;
}

export async function api<T = unknown>(
  method: string,
  url: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<T> {
  const headers = authHeaders({
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...extraHeaders,
  });
  const init: RequestInit = { method, headers };
  if (signal) init.signal = signal;
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent('kenshio:unauthorized'));
    const err: ApiError = new Error('登录已过期');
    err.status = 401;
    throw err;
  }
  const data: unknown = await res.json().catch(() => ({}));
  if (!res.ok) {
    const payload = data !== null && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : undefined;
    const err: ApiError = new Error(typeof payload?.error === 'string' && payload.error ? payload.error : `HTTP ${res.status}`);
    err.status = res.status;
    err.data = payload;
    throw err;
  }
  return data as T;
}

/**
 * Strictly normalizes and validates a sandboxed extension subPath against path traversal
 * and cross-plugin scope escape. Mirrors the security contract verified by tests/webui.test.ts.
 */
export function resolveExtApiUrl(pluginName: string, rawSubPath: string): string {
  if (!pluginName) {
    throw new Error('Forbidden: no active extension plugin');
  }
  const raw = String(rawSubPath ?? '');
  const qIdx = raw.indexOf('?');
  const pathPart = (qIdx >= 0 ? raw.slice(0, qIdx) : raw).replace(/^\/+/, '');
  const queryPart = qIdx >= 0 ? raw.slice(qIdx) : '';
  if (/\.\.|\\|%2e|%2f|%5c|#/i.test(pathPart)) {
    throw new Error('Forbidden: invalid extension API path');
  }
  const expectedPrefix = `/api/ext/${encodeURIComponent(pluginName)}/`;
  const candidate = expectedPrefix + pathPart + queryPart;
  const resolved = new URL(candidate, window.location.origin);
  if (resolved.origin !== window.location.origin || !resolved.pathname.startsWith(expectedPrefix)) {
    throw new Error('Forbidden: extension API path escapes plugin scope');
  }
  return resolved.pathname + resolved.search;
}

/**
 * 错误 toast 文案：`发生了什么` + `下一步`，原始 err.message 只作括号里的次要说明。
 *
 * 用户需要的是「怎么继续」，不是异常对象：英文堆栈、HTTP 码这类噪声只写进浏览器
 * 控制台供排障，不糊到 toast 上；只有短且含中文的后端校验信息才作为次要说明展示。
 */
export function errorCopy(what: string, next: string, err?: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const detail = raw.replace(/\s+/g, ' ').trim();
  const readable = Boolean(detail) && /[\u4e00-\u9fff]/.test(detail) && detail.length <= 40;
  if (detail && !readable && typeof console !== 'undefined') {
    console.warn(`[kenshio] ${what}`, err);
  }
  return readable ? `${what}，${next}（${detail}）` : `${what}，${next}`;
}

export function formatUptime(sec?: number): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '—';
  const total = Math.floor(sec);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (days > 0) return `${days}天 ${hours}小时 ${mins}分`;
  if (hours > 0) return `${hours}小时 ${mins}分`;
  if (mins > 0) return `${mins}分 ${secs}秒`;
  return `${secs}秒`;
}

export function formatContextWindow(tokens?: number): string {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return '';
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1000)}K`;
  }
  return String(tokens);
}

export function formatTimeShort(ts?: string): string {
  if (!ts) return '';
  // 服务端可能给 13 位毫秒 / 10 位秒级时间戳：格式化成 HH:MM:SS，别把裸数字丢给用户。
  if (/^\d{13}$/.test(ts) || /^\d{10}$/.test(ts)) {
    const ms = ts.length === 13 ? Number(ts) : Number(ts) * 1000;
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) {
      return date.toLocaleTimeString('zh-CN', { hour12: false });
    }
  }
  if (ts.length >= 19 && ts.includes('T')) return ts.slice(11, 19);
  return ts;
}
