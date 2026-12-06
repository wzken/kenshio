import crypto from 'node:crypto';
import { raceWithSignal } from '../engine/timeout.ts';
import { isIpLiteral, isPrivateAddress, readResponseBytesBounded, resolveHostAddresses } from './net-guard.ts';

const RERANK_BREAKER_DELAYS_MS = [300_000, 600_000, 1_200_000, 1_800_000] as const;
const MAX_RERANK_BYTES = 512 * 1024;

export interface RerankConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

/**
 * 校验 URL 只能是「无凭证的 http/https 公网地址」。
 * 直接拿字面量主机做判定；域名留给 `assertPublicUrl` 做 DNS 复核。
 */
export function assertPublicHttpUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl ?? '').trim());
  } catch {
    throw new Error('无效的 URL 地址');
  }

  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
    throw new Error('仅允许无凭证的 http/https 公网 URL');
  }

  const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || /[\s%\x00-\x1f]/.test(host) || host === 'localhost' || /\.(localhost|local|internal)$/.test(host)) {
    throw new Error(`拦截内网/本地地址: ${host}`);
  }

  if (isIpLiteral(host) && isPrivateAddress(host)) throw new Error(`拦截内网/保留 IP: ${host}`);

  return parsed.href;
}

/**
 * 域名先做 DNS 解析，再对每个返回地址做同一套公网判定（防 `nip.io` 类解析绕过），
 * 并给 DNS 查询本身加 3s 上限与整体抓取 deadline。
 */
export async function assertPublicUrl(
  lookupFn: (host: string, opts: { all: true }) => Promise<Array<{ address: string }>>,
  rawUrl: string,
  deadline: number,
): Promise<string> {
  const href = assertPublicHttpUrl(rawUrl);
  const host = new URL(href).hostname.replace(/^\[|\]$/g, '');
  if (isIpLiteral(host)) return href;

  const timeoutMs = Math.min(3000, deadline - Date.now());
  if (timeoutMs <= 0) throw new Error('抓取超时');

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const addresses = await Promise.race([
      lookupFn(host, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('DNS 查询超时')), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (addresses.length === 0) throw new Error("DNS 无有效地址");
    for (const address of addresses) {
      if (!isIpLiteral(address.address)) throw new Error("DNS 无有效地址");
      assertPublicHttpUrl(`http://${address.address.includes(':') ? `[${address.address}]` : address.address}/`);
    }
    return href;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 只保留协议、主机与路径；query/fragment 与 userinfo 永不进日志。 */
export function redactUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}

/** 防止第三方错误文本把 API Key 或完整 query 带回日志。 */
export function redactRerankError(error: unknown, apiKey: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  const withoutQuery = raw.replace(/https?:\/\/[^\s]+/gi, (url) => redactUrlForLog(url));
  return apiKey ? withoutQuery.split(apiKey).join('[redacted]') : withoutQuery;
}

export class RerankCircuitBreaker {
  private fingerprint = '';
  private failures = 0;
  private openUntil = 0;

  private syncFingerprint(fingerprint: string): void {
    if (this.fingerprint === fingerprint) return;
    this.fingerprint = fingerprint;
    this.failures = 0;
    this.openUntil = 0;
  }

  isOpen(fingerprint: string, now = Date.now()): boolean {
    this.syncFingerprint(fingerprint);
    return now < this.openUntil;
  }

  recordSuccess(fingerprint: string): void {
    this.syncFingerprint(fingerprint);
    this.failures = 0;
    this.openUntil = 0;
  }

  recordFailure(fingerprint: string, now = Date.now()): number {
    this.syncFingerprint(fingerprint);
    this.failures += 1;
    const delay = RERANK_BREAKER_DELAYS_MS[Math.min(this.failures - 1, RERANK_BREAKER_DELAYS_MS.length - 1)]!;
    this.openUntil = now + delay;
    return this.openUntil;
  }

  snapshot(fingerprint: string, now = Date.now()): { open: boolean; failures: number; retryAt: number } {
    this.syncFingerprint(fingerprint);
    return { open: now < this.openUntil, failures: this.failures, retryAt: this.openUntil };
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 兼容 `results[]`（Jina/Cohere）与 `data[]`（OpenAI-compatible）两种 rerank 返回。 */
export function parseRerankScores(payload: unknown, count: number): Map<number, number> {
  const root = asRecord(payload);
  if (!root) return new Map();
  const rawEntries = Array.isArray(root.results) ? root.results : Array.isArray(root.data) ? root.data : [];
  const scores = new Map<number, number>();
  for (const rawEntry of rawEntries) {
    const entry = asRecord(rawEntry);
    if (!entry) continue;
    const index = Number(entry.index);
    const score = Number(entry.relevance_score ?? entry.score);
    if (!Number.isInteger(index) || index < 0 || index >= count || !Number.isFinite(score)) continue;
    scores.set(index, score);
  }
  return scores;
}

function rerankFingerprint(config: RerankConfig): string {
  const keyHash = crypto.createHash('sha256').update(config.apiKey).digest('hex');
  return crypto.createHash('sha256').update(`${config.baseUrl}\n${keyHash}`).digest('hex');
}

export interface RerankScores {
  scores?: Map<number, number>;
  circuitOpen: boolean;
}

/** Call the configured provider with already-authorized documents only. */
export function createReranker(config: RerankConfig, options: {
  timeoutMs: number;
  log: { warn(message: string): void };
  lookup?: Parameters<typeof assertPublicUrl>[0];
  now?: () => number;
  label: string;
}) {
  const enabled = Boolean(config.baseUrl && config.apiKey);
  const circuit = new RerankCircuitBreaker();
  const fingerprint = rerankFingerprint(config);
  const now = options.now ?? Date.now;
  const lookup = options.lookup ?? (async (host: string) => (await resolveHostAddresses(host)).map((address) => ({ address })));
  return async (query: string, documents: readonly string[], signal?: AbortSignal): Promise<RerankScores> => {
    const fallback = { circuitOpen: false };
    if (!enabled || documents.length < 2 || signal?.aborted) return fallback;
    if (circuit.isOpen(fingerprint, now())) return { circuitOpen: true };
    const timeout = AbortSignal.timeout(options.timeoutMs);
    const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
    try {
      const url = new URL(config.baseUrl);
      if (url.pathname === '/' || !url.pathname) url.pathname = '/rerank';
      const endpoint = await raceWithSignal(assertPublicUrl(lookup, url.href, now() + options.timeoutMs), combined);
      combined.throwIfAborted();
      const response = await raceWithSignal(fetch(endpoint, {
        method: 'POST', redirect: 'error', signal: combined,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
        body: JSON.stringify({ ...(config.model ? { model: config.model } : {}), query, documents }),
      }), combined);
      if ([401, 402, 403].includes(response.status)) {
        void response.body?.cancel().catch(() => {});
        const retryAt = circuit.recordFailure(fingerprint, now());
        options.log.warn(`${options.label} Rerank 熔断：HTTP ${response.status} @ ${redactUrlForLog(endpoint)}，${Math.ceil((retryAt - now()) / 1000)}s 后重试`);
        return { circuitOpen: true };
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        options.log.warn(`${options.label} Rerank 暂时失败：HTTP ${response.status} @ ${redactUrlForLog(endpoint)}，已降级为 RRF`);
        return fallback;
      }
      const bytes = await raceWithSignal(readResponseBytesBounded(response, MAX_RERANK_BYTES, combined), combined);
      let payload: unknown;
      try { payload = JSON.parse(new TextDecoder().decode(bytes)); }
      catch {
        options.log.warn(`${options.label} Rerank 返回非 JSON @ ${redactUrlForLog(endpoint)}，已降级为 RRF`);
        return fallback;
      }
      const scores = parseRerankScores(payload, documents.length);
      if (!scores.size) {
        options.log.warn(`${options.label} Rerank 返回无有效分数 @ ${redactUrlForLog(endpoint)}，已降级为 RRF`);
        return fallback;
      }
      circuit.recordSuccess(fingerprint);
      return { scores, circuitOpen: false };
    } catch {
      if (!signal?.aborted) options.log.warn(`${options.label} Rerank 调用失败，已降级为 RRF`);
      return fallback;
    }
  };
}
