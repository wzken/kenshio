// Privileged Linux side only. Nothing beneath data/ selects a path or executable.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { owned, requireHost, syncPath } from './activation-tree.mjs';

export const exists = file => !!fs.lstatSync(file, { throwIfNoEntry: false });
export function trusted(file, max = 32768) {
  requireHost(owned(file, false).size <= max, 'invalid host file');
  return fs.readFileSync(file);
}
export function writeRecord(dir, name, value, mode = 0o600) {
  owned(dir);
  const tmp = path.join(dir, `.update-${randomUUID()}`);
  fs.writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, path.join(dir, name));
  syncPath(dir);
}
export function activeRoot(hostDir) {
  const link = path.join(hostDir, 'current');
  const s = fs.lstatSync(link);
  const root = path.resolve(hostDir, fs.readlinkSync(link));
  requireHost(s.isSymbolicLink() && s.uid === process.geteuid() && path.dirname(root) === path.join(hostDir, 'releases')
    && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(path.basename(root)) && fs.realpathSync(link) === root, 'invalid current link');
  owned(root);
  return root;
}
export function controlDir(root) {
  const dir = path.join(root, 'update-control');
  if (!exists(dir)) { fs.mkdirSync(dir, { mode: 0o755 }); fs.chmodSync(dir, 0o755); }
  requireHost((owned(dir).mode & 0o005) === 0o005, 'control directory not readable');
  return dir;
}

// Pin each component before looking up the next. No link traversal, blocking
// devices, unbounded reads or acceptance of a file being rewritten in place.
export function mailbox(root, uid, name) {
  const { O_DIRECTORY, O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fds = [];
  try {
    let base = root;
    for (const key of ['data', 'updates', name]) {
      const leaf = key === name;
      const file = path.join(base, key);
      const before = fs.lstatSync(file);
      if (before.uid !== uid || (before.mode & 0o022) || !(leaf ? before.isFile() : before.isDirectory())) return;
      const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | (leaf ? 0 : O_DIRECTORY));
      fds.push(fd);
      const s = fs.fstatSync(fd);
      if (s.dev !== before.dev || s.ino !== before.ino || s.uid !== uid || s.mode !== before.mode) return;
      base = `/proc/self/fd/${fd}`;
      if (!leaf) continue;
      const max = name === 'request.json' ? 2048 : 65536;
      if (s.nlink !== 1 || s.size > max || !s.isFile()) return;
      const buffer = Buffer.alloc(max + 1);
      if (fs.readSync(fd, buffer) !== s.size || s.ctimeMs !== fs.fstatSync(fd).ctimeMs) return;
      return JSON.parse(buffer.toString('utf8', 0, s.size));
    }
  } catch { return; } finally { for (const fd of fds) fs.closeSync(fd); }
}

export async function withControllerLock(dir, task) {
  requireHost(process.platform === 'linux' && path.isAbsolute(dir) && dir !== '/' && path.resolve(dir) === dir, 'Linux host required');
  const owner = owned(dir);
  for (let p = path.dirname(dir); p !== '/'; p = path.dirname(p)) {
    const s = fs.lstatSync(p);
    requireHost([0, owner.uid].includes(s.uid) && (!(s.mode & 0o022) || (s.mode & 0o1000)), 'unsafe ancestor');
  }
  owned(path.join(dir, 'releases'));
  const state = path.join(dir, 'state');
  requireHost((owned(state).mode & 0o777) === 0o700, 'private state directory required');
  const fd = fs.openSync(state, 'r');
  try {
    const result = spawnSync('/usr/bin/flock', ['-n', '3'], { env: {}, stdio: ['ignore', 'ignore', 'ignore', fd] });
    if (result.status === 1) return { phase: 'busy' };
    requireHost(result.status === 0, 'controller lock unavailable');
    const config = JSON.parse(trusted(path.join(dir, 'host.json')));
    requireHost(Number.isSafeInteger(config.botUid) && config.botUid > 0 && config.botUid !== owner.uid, 'separate bot user required');
    return await task({ hostDir: dir, state, config });
  } finally { fs.closeSync(fd); }
}
