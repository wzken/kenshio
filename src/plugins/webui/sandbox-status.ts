/**
 * 隔离沙箱 / 工作区健康探测（只读）。
 *
 * 配置来源：ext-sandbox 插件的 schema 默认值 + 已保存的 plugin-configs。
 * Sidecar 地址与令牌只从环境变量读取，**绝不**出现在响应里（前端只需要"配置没配"）。
 */
import fs from 'node:fs';
import path from 'node:path';

export interface SandboxStatus {
  configured: boolean;
  reachable: boolean;
  allowGroupUsers: boolean;
  allowPrivateUsers: boolean;
  timeoutSec: number;
  maxFileSizeMb: number;
  workspaceCount: number;
}

export interface SandboxStatusOptions {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  /** ext-sandbox 的持久化配置（plugin-configs.json 中该插件条目）。 */
  config?: Record<string, unknown>;
  fetchImpl?: typeof fetch;
  /** 默认 2000ms；单测可缩短。 */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_SEC = 30;
const MIN_TIMEOUT_SEC = 5;
const MAX_TIMEOUT_SEC = 60;
const DEFAULT_MAX_FILE_SIZE_MB = 20;
const MIN_MAX_FILE_SIZE_MB = 1;
const MAX_MAX_FILE_SIZE_MB = 100;
const DEFAULT_PROBE_TIMEOUT_MS = 2_000;

function boolOf(raw: unknown, fallback: boolean): boolean {
  return typeof raw === 'boolean' ? raw : fallback;
}

function intOf(raw: unknown, fallback: number, min: number, max: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** 把 `KENSHIO_SANDBOX_URL` 归一成健康检查地址；非法/未配置返回 undefined。 */
export function resolveSandboxHealthUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const rawUrl = String(env.KENSHIO_SANDBOX_URL ?? '').trim();
  const token = String(env.KENSHIO_SANDBOX_TOKEN ?? '').trim();
  if (!rawUrl || !token) return undefined;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    if (url.username || url.password) return undefined;
    url.hash = '';
    url.search = '';
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/health`;
    return url.toString();
  } catch {
    return undefined;
  }
}

function countWorkspaces(dataDir: string): number {
  try {
    return fs
      .readdirSync(path.join(dataDir, 'workspaces'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory()).length;
  } catch {
    return 0;
  }
}

export async function getSandboxStatus(options: SandboxStatusOptions): Promise<SandboxStatus> {
  const env = options.env ?? process.env;
  const config = options.config ?? {};
  const healthUrl = resolveSandboxHealthUrl(env);
  const timeoutMs = intOf(options.timeoutMs, DEFAULT_PROBE_TIMEOUT_MS, 100, 10_000);
  let reachable = false;

  if (healthUrl) {
    const fetchImpl = options.fetchImpl ?? fetch;
    try {
      const resp = await fetchImpl(healthUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      reachable = resp.ok;
    } catch {
      reachable = false;
    }
  }

  return {
    configured: Boolean(healthUrl),
    reachable,
    allowGroupUsers: boolOf(config.allowGroupUsers, false),
    allowPrivateUsers: boolOf(config.allowPrivateUsers, false),
    timeoutSec: intOf(config.defaultTimeoutSec, DEFAULT_TIMEOUT_SEC, MIN_TIMEOUT_SEC, MAX_TIMEOUT_SEC),
    maxFileSizeMb: intOf(
      config.maxFileSizeMb,
      DEFAULT_MAX_FILE_SIZE_MB,
      MIN_MAX_FILE_SIZE_MB,
      MAX_MAX_FILE_SIZE_MB,
    ),
    workspaceCount: countWorkspaces(options.dataDir),
  };
}
