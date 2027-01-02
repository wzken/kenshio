import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const runtimeEntries = ['data', 'plugins', 'core', 'models', '.env'];
const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, COPYFILE_EXCL } = fs.constants;

export function requireHost(condition, reason) {
  if (!condition) throw new Error(`update: ${reason}`);
}

export function owned(file, directory = true) {
  const s = fs.lstatSync(file);
  requireHost((directory ? s.isDirectory() : s.isFile() && s.nlink === 1)
    && s.uid === process.geteuid() && !(s.mode & 0o6022) && fs.realpathSync(file) === file,
  'unsafe host path or permissions');
  return s;
}

export function syncPath(file) {
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function mountId(fd) {
  const id = fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8').match(/^mnt_id:\s*(\d+)$/m)?.[1];
  requireHost(id, 'missing mount identity');
  return id;
}

// Walk through open directory descriptors. The bot can rename a live workspace
// during rehearsal: never follow an intermediate link or open a FIFO for data.
export function tree(source, { destination, code = false, omit = [], normalize = false } = {}) {
  const device = fs.lstatSync(source).dev;
  let mount;
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(128 * 1024);
  function walk(file, name, out) {
    const entry = fs.lstatSync(file);
    const dir = entry.isDirectory();
    requireHost((dir ? entry.dev === device : entry.isFile() && entry.nlink === 1)
      && !(entry.mode & 0o6000), 'unsafe tree entry');
    const fd = fs.openSync(file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | (dir ? O_DIRECTORY : 0));
    try {
      const s = fs.fstatSync(fd);
      // A regular OverlayFS file may have a different device number while
      // remaining on this mount. Reject bind mounts even on the same device.
      const id = mountId(fd);
      mount ??= id;
      requireHost(id === mount && s.ino === entry.ino && s.dev === entry.dev && s.mode === entry.mode
        && (dir || s.nlink === 1), 'tree changed during inspection');
      if (code) requireHost(s.uid === process.geteuid() && !(s.mode & 0o022), 'untrusted code ownership');
      const mode = normalize ? (dir || s.mode & 0o111 ? 0o755 : 0o644) : s.mode & 0o777;
      const pinned = `/proc/self/fd/${fd}`;
      hash.update(JSON.stringify([name, dir, mode, s.uid, s.gid, dir ? 0 : s.size]));
      if (dir) {
        if (out) fs.mkdirSync(out, { mode: 0o700 });
        for (const child of fs.readdirSync(pinned).sort()) {
          requireHost(!child.includes('\ufffd'), 'invalid filename');
          if (!name && omit.includes(child)) continue;
          walk(path.join(pinned, child), name ? `${name}/${child}` : child, out && path.join(out, child));
        }
      } else {
        if (out) fs.copyFileSync(pinned, out, COPYFILE_EXCL);
        let position = 0;
        while (position < s.size) {
          const length = fs.readSync(fd, buffer, 0, Math.min(s.size - position, buffer.length), position);
          requireHost(length > 0, 'short snapshot read');
          hash.update(buffer.subarray(0, length));
          position += length;
        }
        const end = fs.fstatSync(fd);
        requireHost(s.size === end.size && s.ctimeMs === end.ctimeMs, 'file changed during inspection');
      }
      if (out) {
        const copied = fs.lstatSync(out);
        if (copied.uid !== s.uid || copied.gid !== s.gid) fs.chownSync(out, s.uid, s.gid);
        fs.chmodSync(out, mode);
        syncPath(out);
      }
    } finally { fs.closeSync(fd); }
  }
  walk(source, '', destination);
  return hash.digest('hex');
}

export function copyVerified(source, destination, options = {}) {
  const digest = tree(source, { ...options, destination });
  requireHost(tree(destination, { code: options.code }) === digest, 'snapshot verification failed');
  syncPath(path.dirname(destination));
  return digest;
}

export function copyState(source, destination, rehearsal = false) {
  for (const key of runtimeEntries) {
    if (rehearsal && key === '.env') continue;
    const from = path.join(source, key);
    const info = fs.lstatSync(from, { throwIfNoEntry: false });
    if (!info && (key === 'models' || key === '.env')) continue;
    if (key === '.env') owned(from, false);
    else requireHost(info?.isDirectory() && info.dev === fs.lstatSync(source).dev, 'invalid runtime directory');
    copyVerified(from, path.join(destination, key));
  }
}
