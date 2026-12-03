/**
 * 隔离沙箱 / 工作区健康探测（只读）。
 *
 * 配置来源：ext-sandbox 插件的 schema 默认值 + 已保存的 plugin-configs。
 * Sidecar 地址与令牌只从环境变量读取，**绝不**出现在响应里（前端只需要"配置没配"）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { sandboxSidecarEndpoint, selectSandboxDriver } from '../../runtime/sandbox-config.ts';
import type { LocalSandboxService } from '../../contracts.ts';

export interface SandboxStatus {
  configured: boolean;
  reachable: boolean;
  allowGroupUsers: boolean;
  allowPrivateUsers: boolean;
  timeoutSec: number;
  maxFileSizeMb: number;
  workspaceCount: number;
  driver: 'local' | 'sidecar-http';
  isolation: { seccomp: boolean; landlock: boolean; bwrap: boolean };
  reason?: string;
}

export interface SandboxStatusOptions {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  /** ext-sandbox 的持久化配置（plugin-configs.json 中该插件条目）。 */
  config?: Record<string, unknown>;
  fetchImpl?: typeof fetch;
  localSandbox?: Pick<LocalSandboxService, 'available' | 'unavailableReason'>;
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
  return sandboxSidecarEndpoint('health', env)?.endpoint;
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
  const driver = selectSandboxDriver(config.driverMode, env);
  const healthUrl = driver === 'sidecar-http' ? resolveSandboxHealthUrl(env) : undefined;
  const timeoutMs = intOf(options.timeoutMs, DEFAULT_PROBE_TIMEOUT_MS, 100, 10_000);
  let reachable = false;

  if (driver === 'local') {
    reachable = await options.localSandbox?.available().catch(() => false) ?? false;
  } else if (healthUrl) {
    const fetchImpl = options.fetchImpl ?? fetch;
    try {
      const resp = await fetchImpl(healthUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
      reachable = resp.ok;
    } catch {
      reachable = false;
    }
  }

  const reason = driver === 'local' && !reachable ? options.localSandbox?.unavailableReason?.() : undefined;

  return {
    configured: driver === 'local' ? Boolean(options.localSandbox) : Boolean(healthUrl),
    reachable,
    driver,
    isolation: { seccomp: reachable, landlock: reachable && driver === 'local', bwrap: false },
    ...(reason ? { reason } : {}),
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
