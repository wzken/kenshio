import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BOOT_STATE_FILENAME,
  createInitialState,
  loadBootState,
  markHealthy,
  normalizeState,
  saveBootState,
  HEALTHY_UPTIME_MS,
} from './boot-state-machine.mjs';

/**
 * Kenshio 外层守护进程（单进程、无 A/B 槽位）：
 * - 子进程只拉起 `src/kernel.ts`，退出码 0 = 正常关机，42 = 优雅重启；
 * - 其它退出码计入崩溃；连续崩溃进入 `KENSHIO_SAFE_MODE=1` 并按指数退避重启；
 * - 存活满 15s 视为健康，清零崩溃计数与退避；安全模式保持到显式运维重启。
 *
 * 进程内 A/B 热更新已移除：核心升级通过替换镜像/容器完成，避免宿主 core/ 旧 release
 * 覆盖镜像内代码。状态文件放 core/（独立持久卷，Bot 子进程无写权限）。
 */

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(ROOT_DIR, 'data');
const PLUGINS_DIR = path.join(ROOT_DIR, 'plugins');
const CORE_DIR = path.join(ROOT_DIR, 'core');
const STATE_PATH = process.env.KENSHIO_BOOT_STATE_PATH
  ? path.resolve(ROOT_DIR, process.env.KENSHIO_BOOT_STATE_PATH)
  : path.join(CORE_DIR, BOOT_STATE_FILENAME);
const SHUTDOWN_GRACE_MS = 15_000;
const CRASH_THRESHOLD = 3;
const SAFE_MODE_BACKOFF_INITIAL_MS = 5_000;
const SAFE_MODE_BACKOFF_MAX_MS = 300_000;

function ensureRuntimeDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(PLUGINS_DIR, { recursive: true });
  fs.mkdirSync(CORE_DIR, { recursive: true });
}

function loadState() {
  try {
    const loaded = loadBootState({
      statePath: STATE_PATH,
    });
    return loaded.state;
  } catch (err) {
    console.error('[boot] failed to load boot state, falling back to defaults:', err);
    return createInitialState();
  }
}

function saveState(state) {
  try {
    saveBootState({ statePath: STATE_PATH }, state);
  } catch (err) {
    console.error('[boot] failed to save boot state:', err);
  }
}

/** Build Node Permission Model CLI args for the Bot child process. */
export function buildChildArgs(rootDir = ROOT_DIR, env = process.env, platform = process.platform) {
  const dataDir = path.join(rootDir, 'data');
  const pluginsDir = path.join(rootDir, 'plugins');
  const kernelEntry = path.join(rootDir, 'src', 'kernel.ts');
  return [
    '--permission',
    `--allow-fs-read=${rootDir}`,
    `--allow-fs-write=${dataDir}`,
    `--allow-fs-write=${pluginsDir}`,
    '--allow-addons',
    '--allow-worker',
    // The bundled Linux executor starts a fixed, isolated runner. The default
    // permission policy remains in effect for hosts without local execution.
    ...(platform === 'linux' && env.KENSHIO_LOCAL_SANDBOX === '1'
      ? ['--allow-child-process', '--allow-fs-read=/opt/sandbox/runner.py'] : []),
    ...(process.allowedNodeEnvironmentFlags?.has('--allow-net') ? ['--allow-net'] : []),
    kernelEntry,
  ];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function stateAfterChildFailure(state, exitCode, signal, uptimeMs, healthyTimerFired) {
  const healthy = healthyTimerFired || uptimeMs >= HEALTHY_UPTIME_MS;
  if (exitCode === 42 && !signal && healthy) {
    return { ...markHealthy(state), safeMode: false };
  }
  const next = healthy ? markHealthy(state) : state;
  return { ...next, crashCount: next.crashCount + 1 };
}

async function runSupervisor() {
  ensureRuntimeDirs();
  let state = normalizeState(loadState());
  saveState(state);

  let currentChild = null;
  let shuttingDown = false;

  const forwardShutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[boot] received ${signal}, forwarding SIGTERM to bot child...`);
    if (!currentChild || currentChild.exitCode !== null) process.exit(0);
    currentChild.kill('SIGTERM');
    const forceTimer = setTimeout(() => {
      if (currentChild && currentChild.exitCode === null) {
        console.warn('[boot] child did not exit within 15s, sending SIGKILL');
        currentChild.kill('SIGKILL');
      }
      process.exit(0);
    }, SHUTDOWN_GRACE_MS);
    forceTimer.unref();
  };

  process.on('SIGTERM', () => forwardShutdown('SIGTERM'));
  process.on('SIGINT', () => forwardShutdown('SIGINT'));

  while (!shuttingDown) {
    const env = {
      ...process.env,
      KENSHIO_SAFE_MODE: state.safeMode ? '1' : '0',
      KENSHIO_ROOT_DIR: ROOT_DIR,
    };
    const startedAt = Date.now();
    console.log(`[boot] spawning kernel (safeMode=${state.safeMode}, crashCount=${state.crashCount})`);

    const child = spawn(process.execPath, buildChildArgs(ROOT_DIR), {
      cwd: ROOT_DIR,
      env,
      stdio: ['inherit', 'inherit', 'inherit'],
    });
    currentChild = child;

    let healthy = false;
    const healthyTimer = setTimeout(() => {
      healthy = true;
      state = markHealthy(state);
      saveState(state);
      console.log(`[boot] child healthy (>15s), reset crash counter (safeMode=${state.safeMode})`);
    }, HEALTHY_UPTIME_MS);
    healthyTimer.unref();

    const { exitCode, signal } = await new Promise((resolve) => {
      child.once('exit', (code, sig) => resolve({ exitCode: code, signal: sig }));
      child.once('error', (err) => {
        console.error('[boot] child spawn error:', err);
        resolve({ exitCode: 1, signal: null });
      });
    });

    clearTimeout(healthyTimer);
    currentChild = null;
    if (shuttingDown) process.exit(0);

    const uptimeMs = Date.now() - startedAt;
    console.log(`[boot] child exited (code=${exitCode}, signal=${signal}, uptimeMs=${uptimeMs})`);

    if (exitCode === 0 && !signal) {
      process.exit(0);
    }

    // 进程内 A/B 更新已移除：旧客户端仍可能以 43 请求换链，这里只告警并优雅重启，不再进入崩溃计数。
    if (exitCode === 43 && !signal) {
      console.warn('[boot] exit 43 received, but in-process A/B update is removed; pull a new image to upgrade');
      state = { ...state, crashCount: 0, safeMode: false, backoffMs: 0 };
      saveState(state);
      continue;
    }

    // 健康后的显式 42 立即重启，启动窗口内的 42 仍计入崩溃。
    state = stateAfterChildFailure(state, exitCode, signal, uptimeMs, healthy);
    if (state.crashCount === 0) {
      saveState(state);
      continue;
    }

    if (state.crashCount >= CRASH_THRESHOLD) {
      const wasSafeMode = state.safeMode;
      state.safeMode = true;
      state.backoffMs = !wasSafeMode
        ? SAFE_MODE_BACKOFF_INITIAL_MS
        : state.backoffMs > 0
        ? Math.min(state.backoffMs * 2, SAFE_MODE_BACKOFF_MAX_MS)
        : SAFE_MODE_BACKOFF_INITIAL_MS;
      console.warn(`[boot] entering safe mode (crashes=${state.crashCount}); backoff ${state.backoffMs}ms`);
    } else {
      state.backoffMs = 1000;
    }
    saveState(state);
    if (state.backoffMs > 0) await sleep(state.backoffMs);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runSupervisor().catch((err) => {
    console.error('[boot] fatal supervisor error:', err);
    process.exit(1);
  });
}
