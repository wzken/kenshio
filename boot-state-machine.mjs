import fs from 'node:fs';
import path from 'node:path';

/**
 * Pure boot state machine for Kenshio's outer supervisor (`boot.mjs`).
 *
 * State persisted in `core/.boot-state.json`（Boot 独占目录；`core/` 仅 boot.mjs 可写）。
 * 旧 `data/*.boot-state.json` 属于 Bot 可写区，已废弃且永不读取。
 * `kernel.ts` never touches boot state and only reads `KENSHIO_SAFE_MODE`.
 */

export const BOOT_STATE_FILENAME = '.boot-state.json';

export const EXIT_OK = 0;
export const EXIT_RESTART = 42;
export const EXIT_UPDATE = 43;

export const HEALTHY_UPTIME_MS = 15_000;
export const CRASH_THRESHOLD = 3;
export const NORMAL_RESTART_DELAY_MS = 1_000;
export const SAFE_MODE_BACKOFF_INITIAL_MS = 5_000;
export const SAFE_MODE_BACKOFF_MAX_MS = 300_000;
/** 连续 exit 43（更新请求/apply 失败）判定窗口：窗口内再次 43 视为异常热循环。 */
export const RAPID_UPDATE_WINDOW_MS = 60_000;

/**
 * @typedef {Object} BootState
 * @property {number} crashCount
 * @property {boolean} justUpdated
 * @property {boolean} safeMode
 * @property {{ at: string; reason: string } | null} [rolledBack]
 * @property {number} backoffMs
 * @property {number} [lastUpdateExitAt] 上次 exit 43 的时间戳（ms），用于 60s 连续 43 判定
 */

/**
 * @typedef {Object} ExitEvent
 * @property {number | null} exitCode
 * @property {string | null} [signal]
 * @property {number} uptimeMs
 * @property {boolean} [hasPrevious]
 * @property {string} [nowIso]
 */

/**
 * @typedef {Object} BootDecision
 * @property {'exit' | 'restart' | 'apply-update' | 'rollback' | 'enter-safe-mode' | 'backoff-restart'} action
 * @property {number} [exitCode]
 * @property {number} [delayMs]
 * @property {BootState} nextState
 */

/**
 * Create a clean default BootState.
 * @returns {BootState}
 */
export function createInitialState() {
  return {
    crashCount: 0,
    justUpdated: false,
    safeMode: false,
    rolledBack: null,
    backoffMs: 0,
  };
}

/**
 * Normalize raw JSON loaded from the boot state file (legacy or current path).
 * @param {unknown} raw
 * @returns {BootState}
 */
export function normalizeState(raw) {
  const base = createInitialState();
  if (!raw || typeof raw !== 'object') return base;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  const rolledBack =
    obj.rolledBack &&
    typeof obj.rolledBack === 'object' &&
    typeof (/** @type {any} */ (obj.rolledBack).at) === 'string' &&
    typeof (/** @type {any} */ (obj.rolledBack).reason) === 'string'
      ? {
          at: /** @type {string} */ (/** @type {any} */ (obj.rolledBack).at),
          reason: /** @type {string} */ (/** @type {any} */ (obj.rolledBack).reason),
        }
      : null;

  /** @type {BootState} */
  const normalized = {
    crashCount:
      typeof obj.crashCount === 'number' && Number.isFinite(obj.crashCount) && obj.crashCount >= 0
        ? Math.floor(obj.crashCount)
        : 0,
    justUpdated: Boolean(obj.justUpdated),
    safeMode: Boolean(obj.safeMode),
    rolledBack,
    backoffMs:
      typeof obj.backoffMs === 'number' && Number.isFinite(obj.backoffMs) && obj.backoffMs >= 0
        ? Math.floor(obj.backoffMs)
        : 0,
  };
  // 仅在持久化里确实存在时附加该可选字段：让旧状态文件/畸形输入的 normalize 结果保持原形状。
  if (
    typeof obj.lastUpdateExitAt === 'number' &&
    Number.isFinite(obj.lastUpdateExitAt) &&
    obj.lastUpdateExitAt > 0
  ) {
    normalized.lastUpdateExitAt = Math.floor(obj.lastUpdateExitAt);
  }
  return normalized;
}

/**
 * Read JSON quietly; missing/corrupt both return undefined (caller falls back to defaults).
 * @param {string | null | undefined} filePath
 * @returns {unknown}
 */
function readJsonQuiet(filePath) {
  if (!filePath) return undefined;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return undefined; }
}

/**
 * Persist boot state atomically (tmp+rename) to the Boot-exclusive path.
 * 目录不存在会自动创建（core/ 在全新部署时可能尚未存在）。
 * @param {{ statePath: string }} paths
 * @param {unknown} state
 */
export function saveBootState({ statePath }, state) {
  if (typeof statePath !== 'string' || statePath.length === 0) {
    throw new Error('saveBootState: statePath is required');
  }
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(normalizeState(state), null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, statePath);
}

/**
 * Load boot state from the single Boot-exclusive path. Missing or corrupt files
 * fall back to a clean initial state; deprecated `data/` paths are never read.
 * 路径由调用方注入（boot.mjs 传 core/.boot-state.json；测试可传任意临时目录）。
 * @param {{ statePath: string }} paths
 * @returns {{ state: BootState }}
 */
export function loadBootState({ statePath }) {
  if (typeof statePath !== 'string' || statePath.length === 0) {
    throw new Error('loadBootState: statePath is required');
  }
  const current = readJsonQuiet(statePath);
  return { state: current === undefined ? createInitialState() : normalizeState(current) };
}

/**
 * Mark child process as healthy after surviving `HEALTHY_UPTIME_MS`.
 * Resets crash counter, `justUpdated`, and safe-mode backoff while preserving `safeMode`.
 * @param {BootState} state
 * @returns {BootState}
 */
export function markHealthy(state) {
  return {
    ...state,
    crashCount: 0,
    justUpdated: false,
    backoffMs: 0,
    // 子进程存活满健康窗口，说明之前的一轮更新握手已结束，连续 43 计数从头开始。
    lastUpdateExitAt: undefined,
  };
}

/**
 * Decide next supervisor action from current state and child exit metadata.
 * @param {BootState} rawState
 * @param {ExitEvent} exit
 * @returns {BootDecision}
 */
export function decide(rawState, exit) {
  const state = normalizeState(rawState);
  const { exitCode, signal = null, uptimeMs, hasPrevious = true } = exit;
  const nowIso = exit.nowIso ?? new Date().toISOString();

  // Normal shutdown (exit 0 without fatal signal): boot.mjs exits 0 so Docker `on-failure` stays stopped.
  if (exitCode === EXIT_OK && !signal) {
    return {
      action: 'exit',
      exitCode: EXIT_OK,
      nextState: {
        ...state,
        crashCount: 0,
        backoffMs: 0,
      },
    };
  }

  // Graceful restart (exit 42): immediate relaunch. Only a bot that has been healthy
  // (>= HEALTHY_UPTIME_MS) gets the "clean restart" treatment; a 42 within the startup
  // window means something keeps asking to restart right after boot, which must keep
  // counting as a crash so safe mode / backoff / rollback still apply.
  if (exitCode === EXIT_RESTART && !signal && uptimeMs >= HEALTHY_UPTIME_MS) {
    return {
      action: 'restart',
      delayMs: 0,
      nextState: {
        ...state,
        crashCount: 0,
        safeMode: false,
        backoffMs: 0,
      },
    };
  }

  // Core update handoff (exit 43): apply A/B slot swap and mark justUpdated=true.
  // `crashCount` is intentionally preserved: if the apply then fails (Boot keeps the counter),
  // the following crash streak must still reach the rollback branch instead of only safe mode.
  // A second 43 within RAPID_UPDATE_WINDOW_MS is treated as an abnormal hot loop: it delays the
  // relaunch and counts as a crash, so repeated update requests cannot spin with zero delay.
  if (exitCode === EXIT_UPDATE && !signal) {
    const nowMs = Date.parse(nowIso);
    const lastUpdateExitAt = typeof state.lastUpdateExitAt === 'number' ? state.lastUpdateExitAt : null;
    const rapidUpdate =
      lastUpdateExitAt !== null &&
      Number.isFinite(nowMs) &&
      nowMs - lastUpdateExitAt <= RAPID_UPDATE_WINDOW_MS;
    if (!rapidUpdate) {
      return {
        action: 'apply-update',
        delayMs: 0,
        nextState: {
          ...state,
          justUpdated: true,
          safeMode: false,
          rolledBack: null,
          backoffMs: 0,
          lastUpdateExitAt: Number.isFinite(nowMs) ? nowMs : Date.now(),
        },
      };
    }
    const nextCrashCount = state.crashCount + 1;
    if (state.safeMode) {
      // 已在安全模式仍反复出现 43：保持安全模式并指数退避，不再每次清零安全模式。
      const rapidBackoff =
        state.backoffMs > 0
          ? Math.min(state.backoffMs * 2, SAFE_MODE_BACKOFF_MAX_MS)
          : SAFE_MODE_BACKOFF_INITIAL_MS;
      return {
        action: 'backoff-restart',
        delayMs: rapidBackoff,
        nextState: {
          ...state,
          crashCount: nextCrashCount,
          safeMode: true,
          backoffMs: rapidBackoff,
          lastUpdateExitAt: nowMs,
        },
      };
    }
    if (nextCrashCount < CRASH_THRESHOLD) {
      return {
        action: 'apply-update',
        delayMs: NORMAL_RESTART_DELAY_MS,
        nextState: {
          ...state,
          crashCount: nextCrashCount,
          justUpdated: true,
          safeMode: false,
          backoffMs: 0,
          lastUpdateExitAt: nowMs,
        },
      };
    }
    // Rapid 43 crossed the crash threshold: the update request flow itself is looping.
    // Enter safe mode instead of retrying forever; keep the 43 timestamp so a following
    // rapid 43 keeps backing off instead of resetting safe mode again.
    return {
      action: 'enter-safe-mode',
      delayMs: NORMAL_RESTART_DELAY_MS,
      nextState: {
        ...state,
        crashCount: 0,
        justUpdated: false,
        safeMode: true,
        backoffMs: 0,
        lastUpdateExitAt: nowMs,
      },
    };
  }

  // Unexpected exit / crash:
  // If child survived >= 15s, previous streak is considered healthy and cleared.
  if (uptimeMs >= HEALTHY_UPTIME_MS) {
    return {
      action: 'restart',
      delayMs: NORMAL_RESTART_DELAY_MS,
      nextState: {
        ...state,
        crashCount: 0,
        justUpdated: false,
        backoffMs: 0,
        lastUpdateExitAt: undefined,
      },
    };
  }

  // Crashed within 15s window.
  const nextCrashCount = state.crashCount + 1;

  if (nextCrashCount < CRASH_THRESHOLD) {
    return {
      action: 'restart',
      delayMs: NORMAL_RESTART_DELAY_MS,
      nextState: {
        ...state,
        crashCount: nextCrashCount,
      },
    };
  }

  // Reached crash threshold (>= 3 crashes within 15s):
  // 1. Just updated core and previous release exists -> rollback A/B symlink.
  if (state.justUpdated && hasPrevious) {
    return {
      action: 'rollback',
      delayMs: NORMAL_RESTART_DELAY_MS,
      nextState: {
        crashCount: 0,
        justUpdated: false,
        safeMode: false,
        rolledBack: {
          at: nowIso,
          reason: `Crashed ${nextCrashCount} times within ${HEALTHY_UPTIME_MS / 1000}s after core update (exit=${exitCode ?? signal ?? 'unknown'})`,
        },
        backoffMs: 0,
      },
    };
  }

  // 2. Not yet in safe mode (plugin fault, or rolled back and still crashing) -> enter safe mode.
  if (!state.safeMode) {
    return {
      action: 'enter-safe-mode',
      delayMs: NORMAL_RESTART_DELAY_MS,
      nextState: {
        ...state,
        crashCount: 0,
        justUpdated: false,
        safeMode: true,
        backoffMs: 0,
      },
    };
  }

  // 3. Already in safe mode and crashed >= 3 times -> exponential backoff (5s -> 10s -> ... -> 5min).
  const nextBackoff =
    state.backoffMs > 0
      ? Math.min(state.backoffMs * 2, SAFE_MODE_BACKOFF_MAX_MS)
      : SAFE_MODE_BACKOFF_INITIAL_MS;

  return {
    action: 'backoff-restart',
    delayMs: nextBackoff,
    nextState: {
      ...state,
      crashCount: nextCrashCount,
      safeMode: true,
      backoffMs: nextBackoff,
    },
  };
}
