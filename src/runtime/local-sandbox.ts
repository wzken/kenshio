import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LocalSandboxRequest, LocalSandboxService, SandboxResponse } from '../contracts.ts';

const IMAGE_RUNNER = '/opt/sandbox/runner.py';
const SOURCE_RUNNER = fileURLToPath(new URL('../../docker/sandbox/runner.py', import.meta.url));
const MAX_CODE_BYTES = 128 * 1024;
// JSON escaping can use six bytes per output byte. Leave room for changed paths.
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const PROBE_CACHE_MS = 15_000;
const UNAVAILABLE = 'isolated local sandbox unavailable';

const PROBE_REASON_LABELS: Record<string, string> = {
  landlock_unsupported: '宿主机内核未启用 Landlock（需 Linux 5.13+），或请启用独立 Sidecar 沙盒',
  seccomp_unsupported: '容器环境未启用 seccomp 或缺少 libseccomp2',
  unsupported_arch: '当前 CPU 架构暂不支持内置沙盒（仅支持 x86_64 / arm64）',
  root_uid_forbidden: '内置沙盒禁止以 root 身份运行，请使用非特权用户（如 UID 1000）',
  workspace_invalid: '工作区目录不可写或路径无效',
  probe_failed: '内置沙盒自检未通过，请确认 python3 与系统隔离特性可用',
};

function describeProbeReason(raw: unknown): string {
  if (typeof raw === 'string' && Object.hasOwn(PROBE_REASON_LABELS, raw)) {
    return PROBE_REASON_LABELS[raw]!;
  }
  return PROBE_REASON_LABELS.probe_failed!;
}

function invoke(
  runner: string, root: string, timeoutMs: number, request?: LocalSandboxRequest,
): Promise<unknown> {
  return new Promise((resolveResult, reject) => {
    request?.signal.throwIfAborted();
    const child = spawn('/usr/bin/python3', ['-I', '-B', runner, request ? '--local-run' : '--local-probe', root], {
      env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const buffers: Buffer[] = [];
    let size = 0;
    let expired = false;
    const stop = () => child.stdin.end();
    const timer = setTimeout(() => {
      expired = true;
      stop();
      child.kill('SIGTERM');
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      request?.signal.removeEventListener('abort', stop);
    };
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_RESPONSE_BYTES) buffers.push(chunk);
      else stop();
    });
    child.on('error', () => {
      cleanup();
      reject(new Error(UNAVAILABLE));
    });
    child.on('close', (code) => {
      cleanup();
      if (request?.signal.aborted) return reject(request.signal.reason);
      if (expired || code !== 0 || size > MAX_RESPONSE_BYTES) return reject(new Error(UNAVAILABLE));
      try {
        resolveResult(JSON.parse(Buffer.concat(buffers).toString('utf8')) as unknown);
      } catch {
        reject(new Error(UNAVAILABLE));
      }
    });
    if (!request) {
      stop();
      return;
    }
    request.signal.addEventListener('abort', stop, { once: true });
    const { scopeHash, language, code, timeoutSec } = request;
    child.stdin.write(`${JSON.stringify({ scopeHash, language, code, timeoutSec })}\n`);
    if (request.signal.aborted) stop();
  });
}

function runnerError(value: unknown): Error | undefined {
  if (value && typeof value === 'object' && 'error' in value && typeof value.error === 'string') {
    return new Error(value.error);
  }
  return undefined;
}

function isResponse(value: unknown): value is SandboxResponse {
  if (!value || typeof value !== 'object') return false;
  const result = value as Partial<SandboxResponse>;
  return typeof result.ok === 'boolean' && Number.isInteger(result.exitCode) && typeof result.timedOut === 'boolean'
    && typeof result.stdout === 'string' && typeof result.stderr === 'string' && Array.isArray(result.changedFiles)
    && result.changedFiles.every((file) => file && typeof file.path === 'string'
      && Number.isSafeInteger(file.size) && file.size >= 0);
}

export function createLocalSandbox(workspacesRoot: string): LocalSandboxService {
  const root = resolve(workspacesRoot);
  let probe: Promise<boolean> | undefined;
  let probedAt = 0;
  let lastReason: string | undefined;
  let running = false;

  function runnerPath(): string {
    return existsSync(IMAGE_RUNNER) ? IMAGE_RUNNER : SOURCE_RUNNER;
  }

  function available(): Promise<boolean> {
    if (process.platform !== 'linux') {
      lastReason = '内置隔离沙盒仅支持 Linux 容器环境，当前平台请配置独立 Sidecar';
      return Promise.resolve(false);
    }
    if (!process.getuid?.()) {
      lastReason = PROBE_REASON_LABELS.root_uid_forbidden;
      return Promise.resolve(false);
    }
    if (!probe || Date.now() - probedAt >= PROBE_CACHE_MS) {
      probedAt = Date.now();
      probe = Promise.resolve().then(() => invoke(runnerPath(), root, 8_000)).then(
        (result) => {
          if (result && typeof result === 'object' && 'ready' in result && result.ready === true) {
            lastReason = undefined;
            return true;
          }
          const code = result && typeof result === 'object' && 'reason' in result ? (result as { reason?: unknown }).reason : undefined;
          lastReason = describeProbeReason(code);
          return false;
        },
        () => {
          lastReason = PROBE_REASON_LABELS.probe_failed;
          return false;
        },
      );
    }
    return probe;
  }

  return {
    available,
    unavailableReason: () => lastReason,
    async execute(request) {
      request.signal.throwIfAborted();
      if (!/^[a-f0-9]{16,64}$/.test(request.scopeHash)
        || (request.language !== 'python' && request.language !== 'bash')
        || !request.code.trim() || Buffer.byteLength(request.code) > MAX_CODE_BYTES
        || !Number.isInteger(request.timeoutSec) || request.timeoutSec < 1 || request.timeoutSec > 60) {
        throw new Error('invalid local sandbox request');
      }
      // Concurrent scripts compete for the same process and container limits.
      if (running) throw new Error('local sandbox busy');
      running = true;
      try {
        if (!await available()) throw new Error(UNAVAILABLE);
        request.signal.throwIfAborted();
        const result = await invoke(runnerPath(), root, request.timeoutSec * 1000 + 5000, request);
        if (isResponse(result)) return result;
        throw runnerError(result) ?? new Error(UNAVAILABLE);
      } finally {
        running = false;
      }
    },
  };
}
