#!/usr/bin/node
// Install a reviewed copy as /srv/kenshio/adapter, NOT a link into current.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { copyVerified, owned, requireHost, syncPath } from './activation-tree.mjs';

const host = '/srv/kenshio';
const unit = 'kenshio.service';
const latch = `${host}/state/closed`;
const env = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
const check = condition => requireHost(condition, 'Linux service check failed');
const buildAt = dir => JSON.parse(fs.readFileSync(path.join(dir, 'build-info.json'), 'utf8'));

// bwrap resolves directory FDs back to their paths. After dropping privileges
// it cannot traverse state/ (0700), by design. Give only this child a private
// mount view of selected inputs; never chmod state or expose its parent tree.
function isolated(input) {
  const point = fs.mkdtempSync(`${host}/.probe-`);
  try {
    const child = spawnSync('/usr/bin/unshare', ['--mount', '--propagation', 'private', '--',
      process.execPath, fileURLToPath(import.meta.url), 'private-probe'], {
      env, input: JSON.stringify({ ...input, point }), encoding: 'utf8', maxBuffer: 65536,
      stdio: ['pipe', 'pipe', 'ignore'], timeout: input.timeoutMs - 250, killSignal: 'SIGKILL',
    });
    check(child.status === 0 && !child.error);
    return JSON.parse(child.stdout);
  } finally {
    check(path.dirname(point) === host && fs.realpathSync(point) === point && owned(point).isDirectory());
    fs.rmdirSync(point);
  }
}

function privateProbe({ releaseDir, shadowDir, botUid, timeoutMs, point }) {
  check(path.dirname(point) === host && /^\.probe-[a-zA-Z0-9]{6}$/.test(path.basename(point))
    && (owned(point).mode & 0o777) === 0o700 && fs.readdirSync(point).length === 0
    && fs.statSync('/proc/self/ns/mnt').ino !== fs.statSync(`/proc/${process.ppid}/ns/mnt`).ino
    && !fs.readFileSync('/proc/self/mountinfo', 'utf8').includes(' shared:'));
  const mount = (...args) => check(spawnSync('/usr/bin/mount', ['--no-mtab', ...args], { env, stdio: 'ignore' }).status === 0);
  mount('-t', 'tmpfs', '-o', 'nodev,nosuid,mode=0755,size=1m', 'tmpfs', point);
  const fds = [];
  const binds = [];
  const bind = (root, name, writable = false) => {
    const file = path.join(root, name);
    check(fs.realpathSync(file) === file);
    const directory = fs.lstatSync(file).isDirectory();
    const source = directory ? path.join(point, name) : file;
    if (directory) {
      fs.mkdirSync(source);
      mount('--bind', file, source);
    }
    const fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    if (writable) check(fs.fstatSync(fd).uid === botUid);
    fds.push(fd);
    const type = fs.fstatSync(fd).isDirectory() ? (writable ? '--bind-fd' : '--ro-bind-fd') : '--ro-bind-data';
    binds.push(type, String(fds.length + 2), `/app/${name}`);
  };
  try {
    owned(path.join(host, 'activation-probe.mjs'), false);
    bind(host, 'activation-probe.mjs');
    for (const key of ['src', 'node_modules', 'public', 'bundled-plugins', 'package.json', 'build-info.json']) bind(releaseDir, key);
    for (const key of ['data', 'plugins']) bind(shadowDir, key, true);
    // No production tree, .env, host /run, /home or /etc. The private copy
    // of data may still contain credentials; the network namespace is mandatory.
    const result = spawnSync('/usr/bin/setpriv', [
      `--reuid=${botUid}`, `--regid=${botUid}`, '--clear-groups', '--no-new-privs', '--bounding-set=-all',
      '/usr/bin/bwrap', '--die-with-parent', '--new-session', '--unshare-user', '--unshare-pid',
      '--unshare-ipc', '--unshare-uts', '--unshare-net', '--disable-userns',
      '--cap-drop', 'ALL', '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'PATH', '/usr/bin',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--dir', '/app', ...binds,
      '--chdir', '/app', '--', '/usr/bin/node', '/app/activation-probe.mjs', '--shadow',
    ], { cwd: '/', env, timeout: timeoutMs - 500, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore', ...fds] });
    check(result.status === 0 && !result.error);
    const lines = result.stdout.split('\n').filter(line => line.startsWith('KenshioProbe:'));
    check(lines.length === 1);
    return { ...JSON.parse(lines[0].slice('KenshioProbe:'.length)), offline: true, isolated: true, noTasks: true };
  } finally { for (const fd of fds) fs.closeSync(fd); }
}

function systemctl(...args) {
  const r = spawnSync('/usr/bin/systemctl', ['--no-ask-password', ...args, unit], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  check(!r.error && r.status === 0);
  return r.stdout.trim();
}

function fenced(botUid) {
  owned(latch, false);
  check(systemctl('show', '--property=ActiveState', '--value') === 'inactive');
  // Dedicated account; no sidecars, user managers or additional writers.
  for (const pid of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    let status;
    try { status = fs.readFileSync(`/proc/${pid}/status`, 'utf8'); } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') continue;
      throw error;
    }
    const ids = status.match(/^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m);
    check(ids && !ids.slice(1).map(Number).includes(botUid));
  }
  return { stopped: true, closed: true, noWrites: true, noEffects: true };
}

// The heartbeat is bot-writable. Cross-check its freshness, service lineage,
// actual executable directory and the open ledger inode before accepting it.
function running(releaseDir, botUid, since) {
  const { O_NOFOLLOW, O_DIRECTORY, O_RDONLY, O_NONBLOCK } = fs.constants;
  const fds = [];
  try {
    const open = (file, directory = true) => {
      const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | (directory ? O_DIRECTORY : O_NONBLOCK));
      fds.push(fd);
      return `/proc/self/fd/${fd}`;
    };
    const data = open(path.join(releaseDir, 'data'));
    const updates = open(`${data}/updates`);
    const heart = open(`${updates}/runtime.json`, false);
    const stat = fs.statSync(heart);
    check(stat.isFile() && stat.nlink === 1 && stat.size < 65536 && stat.uid === botUid && stat.mtimeMs >= since);
    const bytes = Buffer.alloc(65536);
    const n = fs.readSync(fds.at(-1), bytes);
    check(n === stat.size && n < bytes.length && fs.statSync(heart).ctimeMs === stat.ctimeMs);
    const { at, revision, version, pid, safeMode, plugins, idle, draining } = JSON.parse(bytes.toString('utf8', 0, n));
    const build = buildAt(releaseDir);
    check(Number.isSafeInteger(at) && at >= since && at <= Date.now() && Date.now() - at < 10000
      && build.revision === revision && build.version === version && Number.isSafeInteger(pid) && pid > 1);
    const proc = `/proc/${pid}`;
    const main = Number(systemctl('show', '--property=MainPID', '--value'));
    check(main > 1 && fs.statSync(proc).uid === botUid && fs.realpathSync(`${proc}/cwd`) === releaseDir
      && fs.readFileSync(`${proc}/status`, 'utf8').match(/^PPid:\s+(\d+)$/m)?.[1] === String(main));
    const ledger = fs.lstatSync(`${data}/memory.db`);
    check(ledger.isFile() && ledger.nlink === 1 && fs.readdirSync(`${proc}/fd`).some(name => {
      const s = fs.statSync(`${proc}/fd/${name}`, { throwIfNoEntry: false });
      return s?.ino === ledger.ino && s.dev === ledger.dev;
    }));
    const workspace = fs.lstatSync(`${data}/workspaces`, { throwIfNoEntry: false }) ?? fs.statSync(data);
    check(workspace.isDirectory() && workspace.uid === botUid && (workspace.mode & 0o700) === 0o700);
    return { revision, version, plugins, safeMode, idle, draining, pid, at, ledgerSchema: build.ledgerSchema, workspace: true, live: true };
  } finally { for (const fd of fds) fs.closeSync(fd); }
}

async function handle(action, input) {
  const { releaseDir, botUid, timeoutMs } = input;
  check(process.cwd() === host && process.geteuid() === 0 && Number.isSafeInteger(botUid) && botUid > 0);
  if (action === 'private-probe') return privateProbe(input);
  if (action === 'prepare') {
    const hash = createHash('sha256').update(fs.readFileSync(path.join(releaseDir, 'package-lock.json'))).digest('hex');
    const cache = path.join(host, 'state', 'deps', hash, 'node_modules');
    owned(cache);
    copyVerified(cache, path.join(releaseDir, 'node_modules'), { code: true });
    return {};
  }
  if (action === 'rehearse' || action === 'canary') return isolated(input);
  if (action === 'fence') return fenced(botUid);
  check(fs.realpathSync(`${host}/current`) === releaseDir);
  if (action === 'stop') {
    let plugins;
    try {
      const control = path.join(releaseDir, 'update-control');
      const lease = path.join(control, 'drain.json');
      owned(control);
      const stat = owned(lease, false);
      check(stat.size <= 512);
      const before = running(releaseDir, botUid, Math.floor(stat.mtimeMs));
      const { revision, until } = JSON.parse(fs.readFileSync(lease, 'utf8'));
      const remaining = until - Date.now();
      check(before.idle === true && before.draining === true && before.safeMode === false && revision === before.revision
        && Number.isSafeInteger(until) && remaining > 60000 && remaining <= 900000 && owned(lease, false).ino === stat.ino);
      check(Array.isArray(before.plugins) && input.requiredPlugins.every(id => before.plugins.includes(id))
        && before.plugins.every(id => typeof id === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(id)));
      plugins = before.plugins;
    } catch { return { busy: true, untouched: true }; }
    fs.writeFileSync(latch, 'closed\n', { flag: 'wx', mode: 0o600, flush: true });
    syncPath(path.dirname(latch));
    systemctl('stop');
    return { ...fenced(botUid), plugins };
  }
  check(action === 'start');
  fenced(botUid);
  fs.unlinkSync(latch);
  syncPath(path.dirname(latch));
  const since = Date.now();
  systemctl('start');
  let first;
  while (Date.now() - since < timeoutMs - 500) {
    try {
      const live = running(releaseDir, botUid, since);
      if (first && live.pid !== first.pid) throw new Error('service restarted');
      first ??= live;
      if (live.at - first.at >= 3000) return live;
    } catch { /* A partial pulse never qualifies. */ }
    await delay(500);
  }
  throw new Error('service not healthy');
}

try {
  const result = await handle(process.argv[2], JSON.parse(fs.readFileSync(0, 'utf8')));
  process.stdout.write(JSON.stringify({ ...result, ok: true }));
} catch { process.exitCode = 1; }
