import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { stateAfterChildFailure } from '../boot.mjs';
import {
  CRASH_THRESHOLD,
  createInitialState,
  decide,
  EXIT_OK,
  EXIT_RESTART,
  EXIT_UPDATE,
  HEALTHY_UPTIME_MS,
  loadBootState,
  markHealthy,
  NORMAL_RESTART_DELAY_MS,
  normalizeState,
  RAPID_UPDATE_WINDOW_MS,
  SAFE_MODE_BACKOFF_INITIAL_MS,
  SAFE_MODE_BACKOFF_MAX_MS,
  saveBootState,
} from '../boot-state-machine.mjs';

const execFileAsync = promisify(execFile);

describe('boot supervisor child safe mode', () => {
  it.concurrent.each([
    { name: 'explicit mode after a healthy restart', envMode: '1', crashCount: 0, restartDelay: HEALTHY_UPTIME_MS + 100, firstExit: EXIT_RESTART, modes: ['1', '1'], automatic: false },
    { name: 'automatic mode after reaching the crash threshold', envMode: '0', crashCount: CRASH_THRESHOLD - 1, restartDelay: 0, firstExit: 1, modes: ['0', '1'], automatic: true },
  ])('passes $name to real child processes', async ({ envMode, crashCount, restartDelay, firstExit, modes, automatic }) => {
    const tempRoot = fs.realpathSync(os.tmpdir());
    const root = fs.mkdtempSync(path.join(tempRoot, 'kenshio-boot-child-'));
    const statePath = path.join(root, 'state.json');
    const observed = path.join(root, 'data', 'observed.txt');
    try {
      for (const file of ['boot.mjs', 'boot-state-machine.mjs']) {
        fs.copyFileSync(new URL(`../${file}`, import.meta.url), path.join(root, file));
      }
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src', 'kernel.ts'), `
        const fs = require('node:fs');
        const observed = ${JSON.stringify(observed)};
        const first = !fs.existsSync(observed);
        fs.appendFileSync(observed, process.env.KENSHIO_SAFE_MODE + '\\n');
        if (first) setTimeout(() => process.exit(${firstExit}), ${restartDelay});
      `);
      saveBootState({ statePath }, { ...createInitialState(), crashCount });
      await execFileAsync(process.execPath, [path.join(root, 'boot.mjs')], {
        cwd: root, timeout: 25_000, env: { ...process.env, KENSHIO_SAFE_MODE: envMode, KENSHIO_BOOT_STATE_PATH: statePath },
      });
      expect(fs.readFileSync(observed, 'utf8').trim().split('\n')).toEqual(modes);
      expect(loadBootState({ statePath }).state.safeMode).toBe(automatic);
    } finally {
      if (path.dirname(fs.realpathSync(root)) !== tempRoot) throw new Error('Unexpected boot fixture directory');
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('boot-state-machine', () => {
  it('counts exit 43 as a supervisor failure and preserves safe mode', () => {
    const state = { ...createInitialState(), safeMode: true, crashCount: CRASH_THRESHOLD };
    expect(stateAfterChildFailure(state, EXIT_UPDATE, null, 100, false))
      .toMatchObject({ safeMode: true, crashCount: CRASH_THRESHOLD + 1 });
  });

  it.each([true, false])('keeps safe mode after a healthy crash whether the timer fired (%s)', (timerFired) => {
    const state = { ...createInitialState(), safeMode: true, crashCount: 7, backoffMs: 10_000 };
    const uptime = HEALTHY_UPTIME_MS + 1;
    expect(stateAfterChildFailure(state, 1, null, uptime, timerFired))
      .toMatchObject({ safeMode: true, crashCount: 1, backoffMs: 0 });
    expect(stateAfterChildFailure(state, null, 'SIGTERM', uptime, timerFired))
      .toMatchObject({ safeMode: true, crashCount: 1 });
    expect(stateAfterChildFailure(state, EXIT_RESTART, null, uptime, timerFired))
      .toMatchObject({ safeMode: false, crashCount: 0, backoffMs: 0 });
    expect(stateAfterChildFailure(state, EXIT_RESTART, null, HEALTHY_UPTIME_MS - 1, false))
      .toMatchObject({ safeMode: true, crashCount: 8 });
  });

  it('exits cleanly on exit code 0 without restarting', () => {
    const state = { ...createInitialState(), crashCount: 2, backoffMs: 5000 };
    const res = decide(state, { exitCode: EXIT_OK, uptimeMs: 100 });
    expect(res.action).toBe('exit');
    expect(res.exitCode).toBe(0);
    expect(res.nextState.crashCount).toBe(0);
    expect(res.nextState.backoffMs).toBe(0);
  });

  it('restarts immediately on a healthy exit code 42, resets crashes and exits safeMode', () => {
    const state = {
      ...createInitialState(),
      crashCount: 2,
      safeMode: true,
      backoffMs: 20_000,
    };
    const res = decide(state, { exitCode: EXIT_RESTART, uptimeMs: HEALTHY_UPTIME_MS });
    expect(res.action).toBe('restart');
    expect(res.delayMs).toBe(0);
    expect(res.nextState.crashCount).toBe(0);
    expect(res.nextState.safeMode).toBe(false);
    expect(res.nextState.backoffMs).toBe(0);
  });

  it('counts a rapid exit 42 as a crash so a restart loop cannot bypass safeMode', () => {
    const r1 = decide(createInitialState(), { exitCode: EXIT_RESTART, uptimeMs: 800 });
    expect(r1.action).toBe('restart');
    expect(r1.delayMs).toBe(NORMAL_RESTART_DELAY_MS);
    expect(r1.nextState.crashCount).toBe(1);
    expect(r1.nextState.safeMode).toBe(false);

    const r2 = decide(r1.nextState, { exitCode: EXIT_RESTART, uptimeMs: 800 });
    expect(r2.action).toBe('restart');
    expect(r2.nextState.crashCount).toBe(2);

    const r3 = decide(r2.nextState, { exitCode: EXIT_RESTART, uptimeMs: 800 });
    expect(r3.action).toBe('enter-safe-mode');
    expect(r3.nextState.safeMode).toBe(true);
  });

  it('rolls back a core update whose child keeps asking to restart right after boot', () => {
    const state = { ...createInitialState(), justUpdated: true, crashCount: CRASH_THRESHOLD - 1 };
    const res = decide(state, { exitCode: EXIT_RESTART, uptimeMs: 1_000, hasPrevious: true });
    expect(res.action).toBe('rollback');
    expect(res.nextState.justUpdated).toBe(false);
    expect(res.nextState.rolledBack?.reason).toContain('Crashed');
  });

  it('triggers apply-update on exit code 43 and sets justUpdated=true', () => {
    const state = {
      ...createInitialState(),
      safeMode: true,
      rolledBack: { at: '2026-01-01T00:00:00.000Z', reason: 'prev' },
    };
    const res = decide(state, { exitCode: EXIT_UPDATE, uptimeMs: 20_000 });
    expect(res.action).toBe('apply-update');
    expect(res.delayMs).toBe(0);
    expect(res.nextState.justUpdated).toBe(true);
    expect(res.nextState.safeMode).toBe(false);
    expect(res.nextState.crashCount).toBe(0);
    expect(res.nextState.rolledBack).toBeNull();
  });

  it('clears crashCount and justUpdated when surviving >= 15s', () => {
    const state = {
      ...createInitialState(),
      crashCount: 2,
      justUpdated: true,
      safeMode: true,
      backoffMs: 20_000,
    };
    const healthy = markHealthy(state);
    expect(healthy.crashCount).toBe(0);
    expect(healthy.justUpdated).toBe(false);
    expect(healthy.safeMode).toBe(true);
    expect(healthy.backoffMs).toBe(0);

    const res = decide(state, { exitCode: 1, uptimeMs: HEALTHY_UPTIME_MS });
    expect(res.action).toBe('restart');
    expect(res.delayMs).toBe(NORMAL_RESTART_DELAY_MS);
    expect(res.nextState.crashCount).toBe(0);
    expect(res.nextState.justUpdated).toBe(false);
  });

  it('counts consecutive exit 43 within 60s as abnormal and stops the hot loop in safe mode', () => {
    const t0 = Date.parse('2026-11-23T00:00:00.000Z');
    const at = (source: ReturnType<typeof createInitialState>, offsetMs: number) =>
      decide(source, {
        exitCode: EXIT_UPDATE,
        uptimeMs: 500,
        nowIso: new Date(t0 + offsetMs).toISOString(),
      });

    const r1 = at(createInitialState(), 0);
    expect(r1.action).toBe('apply-update');
    expect(r1.delayMs).toBe(0);
    expect(r1.nextState.justUpdated).toBe(true);
    expect(r1.nextState.lastUpdateExitAt).toBe(t0);

    // 60s 内再次 43：不再零延迟重启，而是延迟 + 计入 crashCount。
    const r2 = at(r1.nextState, 10_000);
    expect(r2.action).toBe('apply-update');
    expect(r2.delayMs).toBe(NORMAL_RESTART_DELAY_MS);
    expect(r2.nextState.crashCount).toBe(1);
    expect(r2.nextState.justUpdated).toBe(true);

    const r3 = at(r2.nextState, 20_000);
    expect(r3.action).toBe('apply-update');
    expect(r3.delayMs).toBe(NORMAL_RESTART_DELAY_MS);
    expect(r3.nextState.crashCount).toBe(2);

    // 达到崩溃阈值：更新请求本身在异常热循环，进安全模式刹车。
    const r4 = at(r3.nextState, 30_000);
    expect(r4.action).toBe('enter-safe-mode');
    expect(r4.nextState.safeMode).toBe(true);
    expect(r4.nextState.justUpdated).toBe(false);
    expect(r4.nextState.lastUpdateExitAt).toBe(t0 + 30_000);

    // 安全模式内仍有 43：保持安全模式并按退避拉长间隔，不能再清掉安全模式回到零延迟。
    const r5 = at(r4.nextState, 35_000);
    expect(r5.action).toBe('backoff-restart');
    expect(r5.nextState.safeMode).toBe(true);
    expect(r5.delayMs).toBe(SAFE_MODE_BACKOFF_INITIAL_MS);
  });

  it('treats an exit 43 after the 60s window as a fresh update request', () => {
    const t0 = Date.parse('2026-11-23T00:00:00.000Z');
    const r1 = decide(createInitialState(), {
      exitCode: EXIT_UPDATE,
      uptimeMs: 500,
      nowIso: new Date(t0).toISOString(),
    });
    const t1 = t0 + RAPID_UPDATE_WINDOW_MS + 1_000;
    const r2 = decide(r1.nextState, {
      exitCode: EXIT_UPDATE,
      uptimeMs: 500,
      nowIso: new Date(t1).toISOString(),
    });
    expect(r2.action).toBe('apply-update');
    expect(r2.delayMs).toBe(0);
    expect(r2.nextState.crashCount).toBe(0);
    expect(r2.nextState.lastUpdateExitAt).toBe(t1);
  });

  it('clears the exit-43 streak after a healthy run so normal updates are not counted as crashes', () => {
    const state = { ...createInitialState(), lastUpdateExitAt: 1_700_000_000_000 };
    expect(markHealthy(state).lastUpdateExitAt).toBeUndefined();
    const res = decide(state, { exitCode: 1, uptimeMs: HEALTHY_UPTIME_MS });
    expect(res.nextState.lastUpdateExitAt).toBeUndefined();
  });

  it('keeps justUpdated/crashCount across a failed apply so the next crash streak still reaches rollback', () => {
    const t0 = Date.parse('2026-11-23T00:00:00.000Z');
    // 43 之前已有 2 次崩溃：43 不清零 crashCount，apply 失败后 Boot 也不清 justUpdated。
    const r0 = decide(
      { ...createInitialState(), crashCount: 2 },
      { exitCode: EXIT_UPDATE, uptimeMs: 500, nowIso: new Date(t0).toISOString() },
    );
    expect(r0.action).toBe('apply-update');
    expect(r0.nextState.crashCount).toBe(2);
    expect(r0.nextState.justUpdated).toBe(true);

    // 下一次崩溃再 +1 达到阈值：justUpdated 保留 → 走 A/B 回滚而非安全模式。
    const r1 = decide(r0.nextState, { exitCode: 1, uptimeMs: 500, hasPrevious: true });
    expect(r1.action).toBe('rollback');
    expect(r1.nextState.rolledBack?.reason).toContain('Crashed 3 times');
  });

  it('rolls back after 3 rapid crashes when justUpdated=true and previous exists', () => {
    let state = { ...createInitialState(), justUpdated: true };

    for (let i = 1; i < CRASH_THRESHOLD; i++) {
      const r = decide(state, { exitCode: 1, uptimeMs: 2_000, hasPrevious: true });
      expect(r.action).toBe('restart');
      expect(r.delayMs).toBe(NORMAL_RESTART_DELAY_MS);
      expect(r.nextState.crashCount).toBe(i);
      state = r.nextState;
    }

    const r3 = decide(state, {
      exitCode: 1,
      uptimeMs: 2_000,
      hasPrevious: true,
      nowIso: '2026-11-19T00:00:00.000Z',
    });
    expect(r3.action).toBe('rollback');
    expect(r3.nextState.justUpdated).toBe(false);
    expect(r3.nextState.safeMode).toBe(false);
    expect(r3.nextState.crashCount).toBe(0);
    expect(r3.nextState.rolledBack?.at).toBe('2026-11-19T00:00:00.000Z');
  });

  it('enters safeMode after 3 rapid crashes when not justUpdated (or after rollback)', () => {
    const state = createInitialState();

    const r1 = decide(state, { exitCode: 1, uptimeMs: 1_000 });
    expect(r1.action).toBe('restart');
    expect(r1.nextState.crashCount).toBe(1);

    const r2 = decide(r1.nextState, { exitCode: null, signal: 'SIGSEGV', uptimeMs: 1_000 });
    expect(r2.action).toBe('restart');
    expect(r2.nextState.crashCount).toBe(2);

    const r3 = decide(r2.nextState, { exitCode: 1, uptimeMs: 1_000 });
    expect(r3.action).toBe('enter-safe-mode');
    expect(r3.nextState.safeMode).toBe(true);
    expect(r3.nextState.crashCount).toBe(0);
  });

  it('falls directly to safeMode if justUpdated=true but no previous release exists', () => {
    const state = { ...createInitialState(), justUpdated: true, crashCount: 2 };
    const r3 = decide(state, { exitCode: 1, uptimeMs: 500, hasPrevious: false });
    expect(r3.action).toBe('enter-safe-mode');
    expect(r3.nextState.safeMode).toBe(true);
  });

  it('applies exponential backoff capped at 5 minutes on repeated safeMode crashes', () => {
    let state = { ...createInitialState(), safeMode: true, crashCount: 2 };

    const expectedDelays = [
      SAFE_MODE_BACKOFF_INITIAL_MS, // 5s
      10_000,
      20_000,
      40_000,
      80_000,
      160_000,
      SAFE_MODE_BACKOFF_MAX_MS, // 300s cap
      SAFE_MODE_BACKOFF_MAX_MS, // stays capped at 300s
    ];

    for (const delay of expectedDelays) {
      const res = decide(state, { exitCode: 1, uptimeMs: 500 });
      expect(res.action).toBe('backoff-restart');
      expect(res.delayMs).toBe(delay);
      expect(res.nextState.safeMode).toBe(true);
      expect(res.nextState.backoffMs).toBe(delay);
      state = res.nextState;
    }
  });

  it('normalizes malformed persisted state safely', () => {
    expect(normalizeState(null)).toEqual(createInitialState());
    expect(normalizeState({ crashCount: -5, backoffMs: Number.NaN, safeMode: 1 })).toEqual({
      crashCount: 0,
      justUpdated: false,
      safeMode: true,
      rolledBack: null,
      backoffMs: 0,
    });
  });
});

describe('boot state persistence (core/.boot-state.json only)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length) {
      try { fs.rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch {}
    }
  });

  function makePaths() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-boot-state-'));
    tempDirs.push(root);
    const coreDir = path.join(root, 'core');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(coreDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    return {
      root,
      coreDir,
      dataDir,
      statePath: path.join(coreDir, '.boot-state.json'),
      legacyStatePath: path.join(dataDir, 'boot-state.json'),
    };
  }

  it('writes state to the Boot-exclusive path and never reads deprecated data/ paths', () => {
    const paths = makePaths();
    const initial = loadBootState(paths);
    expect(initial.state).toEqual(createInitialState());

    saveBootState(paths, { ...createInitialState(), crashCount: 2, safeMode: true });
    expect(JSON.parse(fs.readFileSync(paths.statePath, 'utf8'))).toMatchObject({
      crashCount: 2,
      safeMode: true,
    });
    expect(fs.existsSync(`${paths.statePath}.tmp`)).toBe(false);

    // Bot 可写区的旧状态文件属于废弃路径：即使存在也必须完全忽略。
    fs.writeFileSync(
      paths.legacyStatePath,
      JSON.stringify({ crashCount: 99, safeMode: false, justUpdated: true }),
      'utf8',
    );
    const loaded = loadBootState(paths);
    expect(loaded.state.crashCount).toBe(2);
    expect(loaded.state.safeMode).toBe(true);
    expect(loaded.state.justUpdated).toBe(false);
    expect(JSON.parse(fs.readFileSync(paths.statePath, 'utf8')).crashCount).toBe(2);
  });

  it('does not import an obsolete state file when the Boot path is absent', () => {
    const paths = makePaths();
    fs.writeFileSync(
      paths.legacyStatePath,
      JSON.stringify({ crashCount: 2, justUpdated: true, safeMode: false, backoffMs: 5000 }),
      'utf8',
    );

    const res = loadBootState(paths);
    expect(res.state).toEqual(createInitialState());
    expect(fs.existsSync(paths.legacyStatePath)).toBe(true);
  });

  it('persists the exit-43 timestamp so the 60s hot-loop window survives a Boot restart', () => {
    const paths = makePaths();
    const at = 1_700_000_000_000;
    saveBootState(paths, { ...createInitialState(), justUpdated: true, lastUpdateExitAt: at });
    const loaded = loadBootState(paths);
    expect(loaded.state.lastUpdateExitAt).toBe(at);

    // 旧格式（没有该字段）载入后保持可选字段缺失，不影响既有状态断言。
    saveBootState(paths, createInitialState());
    expect(loadBootState(paths).state.lastUpdateExitAt).toBeUndefined();
  });

  it('falls back to defaults for corrupt state files', () => {
    const paths = makePaths();
    fs.writeFileSync(paths.statePath, '{not-json', 'utf8');
    expect(loadBootState(paths).state).toEqual(createInitialState());
    expect(saveBootState(paths, { ...createInitialState(), crashCount: 3 })).toBeUndefined();
    expect(loadBootState(paths).state.crashCount).toBe(3);
  });
});
