import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { activateUpdate, recoverUpdate } from '../scripts/update/activate.mjs';

const temp = fs.realpathSync(os.tmpdir());
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    if (fs.realpathSync(root) !== root || path.dirname(root) !== temp || !path.basename(root).startsWith('host-update-')) throw new Error();
    fs.rmSync(root, { recursive: true });
  }
});

// Real fixed executable and Linux advisory lock, synthetic supervisor / kernel.
// A failed adapter may exit, mutate files or lose a reply, not just throw.
const adapter = `#!${process.execPath}
const fs = require('node:fs');
const { releaseDir, shadowDir, botUid } = JSON.parse(fs.readFileSync(0, 'utf8'));
const action = process.argv[2];
const mode = fs.readFileSync('mode', 'utf8');
if (process.env.HOME || process.env.NODE_OPTIONS) process.exit(4);
fs.appendFileSync('calls', action + '\\n');
const plugins = ['conversation-core', 'storage-sqlite', 'turn-runtime', 'ext-fixture'];
const report = { ok: true };
if (action === 'prepare') {
  fs.mkdirSync(releaseDir + '/node_modules');
  fs.writeFileSync(releaseDir + '/node_modules/dep', 'offline');
  if (mode === 'prepare-change') fs.writeFileSync(releaseDir + '/kernel', 'changed');
}
if (action === 'stop') {
  if (mode === 'expired') {
    process.stdout.write(JSON.stringify({ ok:true, busy:true, untouched:true }));
    process.exit(0);
  }
  if (fs.existsSync('stopped')) process.exit(6);
  fs.writeFileSync(releaseDir + '/data/final', 'last write');
  fs.writeFileSync('stopped', '1');
  report.stopped = true;
  if (mode !== 'legacy') report.plugins = mode === 'degraded' ? [...plugins, 'private-old', 'private-old'] : plugins;
}
if (action === 'fence') {
  if (!fs.existsSync('stopped')) process.exit(5);
  Object.assign(report, { stopped:true, closed:true, noWrites:mode !== 'uncertain', noEffects:true });
}
if (action === 'rehearse' || action === 'canary') {
  if (shadowDir === releaseDir || fs.existsSync(shadowDir + '/.env') || !fs.existsSync(shadowDir + '/data/workspaces/x')) process.exit(3);
  fs.writeFileSync(shadowDir + '/data/memory.db', 'only in rehearsal');
  Object.assign(report, { offline:mode !== 'online', isolated:true, noTasks:true, uid:botUid });
  if (action === 'canary') {
    if (fs.realpathSync('current') !== releaseDir || !fs.existsSync('stopped')) process.exit(7);
    if (mode === 'bad-canary') process.exit(2);
    if (mode === 'unknown') { fs.writeFileSync('mode', 'uncertain'); process.exit(3); }
    if (mode === 'write') fs.writeFileSync(releaseDir + '/data/memory.db', 'business');
    if (mode === 'tamper') {
      const backup = fs.readdirSync('state').find(file => file.startsWith('snapshot-'));
      fs.writeFileSync('state/' + backup + '/data/memory.db', 'corrupt');
      process.exit(2);
    }
  }
}
if (action === 'start') {
  if (fs.realpathSync('current') !== releaseDir || !fs.existsSync('stopped')) process.exit(8);
  fs.unlinkSync('stopped');
  report.live = true;
  if (mode === 'lose-reply') { fs.writeFileSync(releaseDir + '/data/memory.db', 'business'); process.exit(1); }
  if (mode === 'plugin') plugins.pop();
  if (mode === 'invalid-plugins') plugins.push('../private');
  if (mode === 'degraded' || mode === 'added') plugins.push('private-new');
}
if (releaseDir && action !== 'prepare' && action !== 'stop') {
  Object.assign(report, JSON.parse(fs.readFileSync(releaseDir + '/build-info.json')), { safeMode:false, workspace:true, plugins });
  if (action === 'canary' && mode === 'wrong-sha') report.revision = 'f'.repeat(40);
  if (action === 'start' && mode === 'safe') report.safeMode = true;
}
process.stdout.write(JSON.stringify(report));
`;

function fixture(mode = '') {
  const hostDir = fs.mkdtempSync(path.join(temp, 'host-update-'));
  roots.push(hostDir);
  const file = (...parts: string[]) => path.join(hostDir, ...parts);
  const old = file('releases', 'old');
  const stagedDir = file('state', 'candidate', 'kenshio');
  const active = () => fs.realpathSync(file('current'));
  const policy = { botUid: (process.geteuid?.() ?? 0) + 1, requiredPlugins: ['ext-fixture'] };
  const current = { revision: 'a'.repeat(40), ledgerSchema: 10, version: '2.7.0', distribution: 'archive' };
  const target = { ...current, revision: 'b'.repeat(40), version: '2.7.1' };
  fs.mkdirSync(file('state'), { mode: 0o700 });
  for (const [root, build] of [[old, current], [stagedDir, target]] as const) {
    fs.mkdirSync(path.join(root, 'bundled-plugins'), { recursive: true });
    fs.writeFileSync(path.join(root, 'build-info.json'), JSON.stringify(build));
    fs.writeFileSync(path.join(root, 'kernel'), build.version);
  }
  for (const dir of ['data/workspaces', 'data/updates', 'plugins', 'models', 'core', 'node_modules', 'update-control']) {
    fs.mkdirSync(path.join(old, dir), { recursive: true });
  }
  for (const name of ['.env', 'plugins/local.ts', 'data/memory.db', 'data/memory.db-wal', 'data/workspaces/x', 'core/boot', 'models/local', 'data/updates/request', 'update-control/drain.json']) {
    fs.writeFileSync(path.join(old, name), name, { mode: 0o600 });
  }
  fs.symlinkSync('releases/old', file('current'));
  fs.writeFileSync(file('adapter'), adapter, { mode: 0o700 });
  fs.writeFileSync(file('host.json'), JSON.stringify(policy));
  fs.writeFileSync(file('mode'), mode);
  fs.writeFileSync(file('calls'), '');
  const calls = () => fs.readFileSync(file('calls'), 'utf8').split('\n').filter(Boolean);
  const phases: string[] = [];
  const preflight = async ({ phase }: { phase: string }) => { phases.push(phase); return { ok: true, issues: [] }; };
  const options = { hostDir, stagedDir, current, target, preflight, idle: async () => true };
  return { options, hostDir, phases, active, old, file, calls };
}

if (process.platform !== 'linux') {
  it('fails closed without Linux', async () => {
    await expect(recoverUpdate({ hostDir: temp })).rejects.toThrow('Linux');
  });
} else describe('host activation transaction', () => {
  it('runs the real reduced kernel on a disposable SQLite fixture without running extensions', () => {
    const root = fs.mkdtempSync(path.join(temp, 'host-update-'));
    roots.push(root);
    fs.mkdirSync(path.join(root, 'data'));
    fs.mkdirSync(path.join(root, 'plugins'));
    fs.writeFileSync(path.join(root, 'plugins', 'ext-fixture.ts'), 'process.exit(9);');
    fs.writeFileSync(path.join(root, 'build-info.json'), JSON.stringify({ revision: 'a'.repeat(40), version: '2.7.0' }));
    const db = new DatabaseSync(path.join(root, 'data', 'memory.db'));
    try { db.exec('VACUUM'); } finally { db.close(); }
    fs.symlinkSync(new URL('../src', import.meta.url), path.join(root, 'src'));
    fs.copyFileSync(new URL('../scripts/update/activation-probe.mjs', import.meta.url), path.join(root, 'probe.mjs'));
    const result = spawnSync(process.execPath, ['probe.mjs', '--shadow'], {
      cwd: root, timeout: 12000, encoding: 'utf8', env: { HOME: root, KENSHIO_WEBUI_PASSWORD: 'fixture-password' },
    });
    if (!process.getuid?.()) {
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('isolated probe only');
      return;
    }
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout.split('KenshioProbe:')[1].split('\n')[0]);
    expect(report).toMatchObject({ workspace: true, safeMode: false, ledgerSchema: 10 });
    expect(report.plugins).toEqual(expect.arrayContaining(['conversation-core', 'storage-sqlite', 'turn-runtime']));
    for (const id of ['ext-fixture', 'jobs', 'adapter-lifecycle', 'maintenance-runtime', 'proactive-runtime']) {
      expect(report.plugins).not.toContain(id);
    }
  });

  it('switches a complete copy only after offline and post-stop probes and leaves a verified snapshot', async () => {
    const { options, active, old, file, phases, calls } = fixture();
    expect(await activateUpdate(options)).toEqual({ ok: true, status: 'activated' });
    expect(phases).toEqual(['initial', 'stopped']);
    expect(calls()).toEqual(['prepare', 'rehearse', 'stop', 'fence', 'canary', 'fence', 'start']);
    expect(active()).not.toBe(old);
    const snapshot = file('state', `snapshot-${path.basename(active())}`);
    for (const name of ['.env', 'plugins/local.ts', 'data/memory.db', 'data/memory.db-wal', 'data/workspaces/x', 'core/boot', 'models/local', 'data/updates/request']) {
      for (const root of [snapshot, old, active()]) expect(fs.readFileSync(path.join(root, name), 'utf8')).toBe(name);
    }
    expect(fs.readFileSync(path.join(active(), 'data/final'), 'utf8')).toBe('last write');
    expect(fs.existsSync(path.join(active(), 'update-control'))).toBe(false);
    expect(fs.readFileSync(path.join(active(), 'node_modules/dep'), 'utf8')).toBe('offline');
    expect(fs.readFileSync(path.join(active(), 'kernel'), 'utf8')).toBe(options.target.version);
    expect(await recoverUpdate(options)).toMatchObject({ status: 'idle' });
  });

  it.each(['degraded', 'added', 'legacy'])('compares actual stop/start sets and never rewinds non-critical changes: %s', async mode => {
    const { options, active, old, calls, file } = fixture(mode);
    const result = await activateUpdate(options);
    expect(result).toMatchObject({ ok: true, status: 'activated', reason: expect.stringMatching(
      mode === 'degraded' ? /降级.*1 个.*新增 1 个/ : mode === 'added' ? /新增 1 个/ : /无法核对/) });
    expect(JSON.stringify(result)).not.toContain('private-');
    expect(active()).not.toBe(old);
    const record = JSON.parse(fs.readFileSync(file('state', `activation-${path.basename(active())}.json`), 'utf8'));
    if (mode !== 'legacy') expect(record.plugins).toEqual({ missing: mode === 'degraded' ? ['private-old'] : [], added: ['private-new'] });
    expect(calls().filter(a => a === 'start')).toHaveLength(1);
    expect(await recoverUpdate(options)).toMatchObject({ status: 'idle' });
  });

  it('serializes independent invocations, never stops when busy and can rehearse without activation', async () => {
    const { options, calls, active, old } = fixture();
    expect(await activateUpdate({ ...options, rehearseOnly: true })).toMatchObject({ status: 'rehearsed' });
    const idle = async () => {
      expect(await recoverUpdate(options)).toMatchObject({ status: 'busy' });
      return false;
    };
    expect(await activateUpdate({ ...options, idle })).toMatchObject({ status: 'busy' });
    expect(calls()).toEqual(['prepare', 'rehearse', 'prepare', 'rehearse']);
    expect(active()).toBe(old);
  });

  it('does not retry or switch if the lease expires between idle and stop', async () => {
    const { options, calls, active, old } = fixture('expired');
    expect(await activateUpdate(options)).toMatchObject({ status: 'busy' });
    expect(calls()).toEqual(['prepare', 'rehearse', 'stop']);
    expect(active()).toBe(old);
    expect(await recoverUpdate(options)).toMatchObject({ status: 'idle' });
  });

  it('releases the lock after a real interrupted process, then verifies the saved snapshot before resuming', async () => {
    const { options, calls, active, old } = fixture();
    const module = new URL('../scripts/update/activate.mjs', import.meta.url).href;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import { activateUpdate } from ${JSON.stringify(module)};
      await activateUpdate({ ...${JSON.stringify(options)}, idle: async () => true,
        preflight: async ({phase}) => { if (phase === 'stopped') process.exit(82); return {ok:true}; } });
    `], { cwd: options.hostDir, timeout: 9000, encoding: 'utf8', env: {} });
    expect(result.status, result.stderr).toBe(82);
    await expect(activateUpdate(options)).rejects.toMatchObject({ code: 'UPDATE_MANUAL' });
    expect(await recoverUpdate(options)).toMatchObject({ status: 'recovered' });
    expect(active()).toBe(old);
    expect(calls()).toEqual(['prepare', 'rehearse', 'stop', 'fence', 'fence', 'start']);
  });

  it.each(['online', 'prepare-change'])('refuses %s before stopping the old process', async mode => {
    const { options, calls, active, old } = fixture(mode);
    await expect(activateUpdate(options)).rejects.toThrow();
    expect(calls()).not.toContain('stop');
    expect(active()).toBe(old);
  });

  it('rejects a writable adapter, bot updater, unrelated roots, links and incompatible identities', async () => {
    const { options, calls, old, file } = fixture();
    await expect(activateUpdate({ ...options, stagedDir: old })).rejects.toThrow('staging');
    await expect(activateUpdate({ ...options, current: { ...options.current, ledgerSchema: 9 } })).rejects.toThrow('incompatible');
    await expect(activateUpdate({ ...options, preflight: async () => ({ ok: false }) })).rejects.toThrow('preflight');
    fs.chmodSync(file('adapter'), 0o777);
    await expect(activateUpdate(options)).rejects.toThrow('permissions');
    fs.chmodSync(file('adapter'), 0o700);
    fs.symlinkSync(file('host.json'), path.join(options.stagedDir, 'secret'));
    await expect(activateUpdate(options)).rejects.toThrow('unsafe tree');
    fs.writeFileSync(file('host.json'), JSON.stringify({ botUid: process.geteuid?.(), requiredPlugins: ['x'] }));
    await expect(activateUpdate(options)).rejects.toThrow('policy');
    expect(calls()).toEqual([]);
  });

  it.each(['bad-canary', 'wrong-sha', 'drift'])('recovers the untouched old tree once and quarantines %s', async mode => {
    const { options, calls, active, old } = fixture(mode);
    if (mode === 'drift') options.idle = async () => { fs.writeFileSync(path.join(options.stagedDir, 'kernel'), 'tampered'); return true; };
    await expect(activateUpdate(options)).rejects.toMatchObject({ code: 'UPDATE_ROLLED_BACK' });
    expect(active()).toBe(old);
    expect(calls().filter(a => a === 'start')).toHaveLength(1);
    await expect(activateUpdate(options)).rejects.toThrow('quarantined');
    expect(await recoverUpdate(options)).toMatchObject({ status: 'idle' });
  });

  it('requires a fresh fence before recovering an interrupted switch and never replays the failed target', async () => {
    const { options, file, active, old, calls } = fixture('unknown');
    await expect(activateUpdate(options)).rejects.toMatchObject({ code: 'UPDATE_MANUAL' });
    expect(active()).not.toBe(old);
    await expect(recoverUpdate(options)).rejects.toMatchObject({ code: 'UPDATE_MANUAL' });
    fs.mkdirSync(path.join(active(), 'update-control'));
    fs.writeFileSync(path.join(active(), 'update-control/status.json'), '{"phase":"blocked"}');
    fs.writeFileSync(file('mode'), '');
    expect(await recoverUpdate(options)).toMatchObject({ status: 'recovered' });
    expect(active()).toBe(old);
    expect(calls().filter(a => a === 'start')).toHaveLength(1);
    await expect(activateUpdate(options)).rejects.toThrow('quarantined');
  });

  it.each(['write', 'tamper', 'plugin', 'invalid-plugins', 'safe', 'lose-reply'])('never rewinds after %s or repeats a possible start', async mode => {
    const { options, active, old, calls } = fixture(mode);
    await expect(activateUpdate(options)).rejects.toMatchObject({ code: 'UPDATE_MANUAL' });
    const before = calls().filter(a => a === 'start');
    await expect(recoverUpdate(options)).rejects.toMatchObject({ code: 'UPDATE_MANUAL' });
    await expect(activateUpdate(options)).rejects.toMatchObject({ code: 'UPDATE_MANUAL' });
    expect(calls().filter(a => a === 'start')).toEqual(before);
    expect(active()).not.toBe(old);
    if (mode === 'write' || mode === 'lose-reply') expect(fs.readFileSync(path.join(active(), 'data/memory.db'), 'utf8')).toBe('business');
  });
});
