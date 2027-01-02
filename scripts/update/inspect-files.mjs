import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

// Only constant, operator-facing messages cross the host/Studio boundary. Never
// forward filesystem, SQLite, plugin or JSON errors (which may include secrets).
export class Refusal extends Error {}
export function requireSafe(ok, reason) {
  if (!ok) throw new Refusal(reason);
}

export const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const stat = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
export const inside = (dir, file) => file === dir || file.startsWith(dir + path.sep);

export function directory(dir) {
  const entry = stat(dir);
  if (!path.isAbsolute(dir) || path.resolve(dir) !== dir || path.dirname(dir) === dir
    || fs.realpathSync.native(dir) !== dir || !entry?.isDirectory()) throw new Error();
  return entry;
}

export function hostDirectory(dir) {
  const entry = directory(dir);
  for (let folder = dir; path.dirname(folder) !== folder; folder = path.dirname(folder)) {
    const s = stat(folder);
    if (![0n, BigInt(process.geteuid())].includes(s.uid) || !s.isDirectory()
      || ((s.mode & 0o022n) && (folder === dir || !(s.mode & 0o1000n)))) throw new Error();
  }
  return entry;
}

export function privateCopy(stageDir, inspect) {
  requireSafe(stageDir, '核对运行数据需要独立的宿主私有暂存区');
  const stage = hostDirectory(stageDir);
  requireSafe(!(stage.mode & 0o077n) && stage.uid === BigInt(process.geteuid()), '宿主暂存区必须由当前用户独占');
  const temp = fs.mkdtempSync(path.join(stageDir, 'inspect-'));
  const created = stat(temp);
  try {
    return inspect(temp);
  } finally {
    const end = stat(temp);
    if (path.dirname(temp) !== stageDir || !end?.isDirectory() || created.ino !== end.ino || created.dev !== end.dev) throw new Error();
    fs.rmSync(temp, { recursive: true });
  }
}

export function unchanged(before, after) {
  return before === after || (!!before && !!after && before.dev === after.dev && before.ino === after.ino
    && before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs && before.size === after.size);
}

const decoder = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });
export function walk(dir, visit, skip = () => false, onDirectory = () => {}) {
  const root = directory(dir);
  let count = 0;
  function scan(folder, before, relative, depth) {
    if (depth > 64) throw new Error();
    // Pinned Linux directory handles keep a bot-side rename from redirecting
    // a nested read into another tree. OverlayFS may report a different dev
    // for regular files, but directory traversal never crosses a device.
    const fd = fs.openSync(folder, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      if (!unchanged(before, fs.fstatSync(fd, { bigint: true }))) throw new Error();
      const pinned = `/proc/self/fd/${fd}`;
      for (const bytes of fs.readdirSync(pinned, { encoding: 'buffer' })) {
        const name = decoder.decode(bytes);
        if (++count > 500_000 || name.includes('\\')) throw new Error();
        const file = path.join(pinned, name);
        const entry = stat(file);
        const key = relative ? `${relative}/${name}` : name;
        if (!entry || (!entry.isDirectory() && !(entry.isFile() && entry.nlink === 1n))) throw new Error();
        if (!depth && skip(name, entry)) continue;
        if (entry.isDirectory()) {
          if (entry.dev !== root.dev) throw new Error();
          onDirectory(key, entry);
          scan(file, entry, key, depth + 1);
        } else visit(file, key, entry);
      }
      if (!unchanged(before, stat(folder))) throw new Error();
    } finally { fs.closeSync(fd); }
  }
  scan(dir, root, '', 0);
}

// Bound reads even if a file grows mid-scan. Open the last component without
// following links, compare the handle to both path observations, reject races.
export function readChunks(file, before, consume) {
  if (!before?.isFile() || before.nlink !== 1n) throw new Error();
  const { O_NOFOLLOW, O_RDONLY, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    if (!unchanged(before, fs.fstatSync(fd, { bigint: true }))) throw new Error();
    const buffer = Buffer.allocUnsafe(Number(before.size > 131072n ? 131072n : before.size));
    for (let left = before.size; left > 0n;) {
      const n = fs.readSync(fd, buffer, 0, Math.min(Number(left), buffer.length), null);
      if (!n) throw new Error();
      consume(buffer.subarray(0, n));
      left -= BigInt(n);
    }
    if (!unchanged(before, stat(file))) throw new Error();
  } finally { fs.closeSync(fd); }
}

export function digest(file, entry) {
  const hash = createHash('sha256');
  readChunks(file, entry, bytes => hash.update(bytes));
  return hash.digest('hex');
}

export function contents(file, before, limit = 16n * 1024n * 1024n) {
  if (!before || before.size > limit) throw new Error();
  const buffer = Buffer.alloc(Number(before.size));
  let offset = 0;
  readChunks(file, before, bytes => { offset += bytes.copy(buffer, offset); });
  return buffer;
}

export const decodeJson = bytes => JSON.parse(decoder.decode(bytes));
export const json = file => decodeJson(contents(file, stat(file)));

export function checkSpace(dir, bytes) {
  const { bavail, bsize } = fs.statfsSync(dir, { bigint: true });
  requireSafe(bsize > 0n && bavail * bsize >= bytes, '磁盘可用空间不足，请为暂存和备份腾出空间');
}
