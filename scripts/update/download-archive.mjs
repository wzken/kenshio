// Only the regular-file ZIP subset emitted by createReleaseZip is accepted.
// No external extractor, permissions, links, extra fields, or data descriptors.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { crc32, inflateRawSync } from 'node:zlib';

const MiB = 1024 * 1024;
const required = new Set([
  'build-info.json', 'package.json', 'package-lock.json', 'boot.mjs', 'boot-state-machine.mjs',
  'tsconfig.json', 'LICENSE', 'src/kernel.ts', 'src/contracts.ts', 'src/ledger/schema.ts', 'src/sdk.ts',
  'public/index.html', 'public/theme.css', 'README.md', 'CHANGELOG.md', 'specs/v2-manifest.json',
  'docker/sandbox/runner.py', 'docker/sandbox/matplotlibrc', 'config-schemas.json', 'scripts/update.mjs',
  'scripts/lock-hash.mjs', 'scripts/fetch-bge-m3.mjs', 'scripts/pack-plugins.mjs', 'scripts/official-plugin-files.mjs',
]);

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function readJson(bytes) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('更新文件不是有效的 UTF-8 JSON');
  }
}

function check(condition) {
  if (!condition) throw new Error('完整包 ZIP 格式、路径或大小不安全');
}

function projectPath(name) {
  const text = name.toString('utf8');
  check(name.length <= 512 && Buffer.from(text).equals(name) && text === text.normalize('NFC'));
  const parts = text.split('/');
  check(parts.shift() === 'kenshio' && parts.length <= 32);
  for (const part of parts) {
    check(part && !part.startsWith('.') && !/[. ]$|[<>:"\\|?*\p{Cc}\p{Cf}]/u.test(part)
      && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)
      && part.toLowerCase() !== 'node_modules');
  }
  const file = parts.join('/');
  check(required.has(file) || /^(?:src|bundled-plugins)\/(?:[\w-]+\/)*[\w.-]+\.ts$/.test(file)
    || /^public\/assets\/[\w.-]+\.(?:css|js)$/.test(file) || /^scripts\/(?:[\w-]+\/)*[\w.-]+\.mjs$/.test(file));
  return file;
}

// Validate every name, boundary, type and size before the first inflate or write.
function indexZip(zip) {
  const end = zip.length - 22;
  check(end >= 0 && zip.readUInt32LE(end) === 0x06054b50 && zip.readUInt32LE(end + 4) === 0
    && zip.readUInt16LE(end + 20) === 0);
  const count = zip.readUInt16LE(end + 10);
  const central = zip.readUInt32LE(end + 16);
  check(count > 0 && count <= 10_000 && count === zip.readUInt16LE(end + 8)
    && central + zip.readUInt32LE(end + 12) === end);
  let local = 0;
  let cursor = central;
  let total = 0;
  const entries = new Map();
  const names = new Set();
  for (let i = 0; i < count; i++) {
    check(cursor + 46 <= end && zip.readUInt32LE(cursor) === 0x02014b50
      && zip.readUInt16LE(cursor + 4) === 0x0314 && zip.readUInt16LE(cursor + 6) === 20
      && zip.readUInt16LE(cursor + 8) === 0 && zip.readUInt32LE(cursor + 30) === 0
      && zip.readUInt16LE(cursor + 34) === 0 && zip.readUInt32LE(cursor + 38) === 0x81a40000
      && zip.readUInt32LE(cursor + 42) === local);
    const method = zip.readUInt16LE(cursor + 10);
    const crc = zip.readUInt32LE(cursor + 16);
    const length = zip.readUInt32LE(cursor + 20);
    const size = zip.readUInt32LE(cursor + 24);
    const nameLength = zip.readUInt16LE(cursor + 28);
    const start = local + 30 + nameLength;
    total += size;
    check((method === 0 ? size === length : method === 8 && size > length)
      && size <= 64 * MiB && total <= 256 * MiB && size <= Math.max(MiB, length * 200)
      && cursor + 46 + nameLength <= end && start + length <= central);
    const name = zip.subarray(cursor + 46, cursor + 46 + nameLength);
    // Version, flags, method, time/date, CRC, sizes and both lengths must agree.
    check(zip.readUInt32LE(local) === 0x04034b50
      && zip.subarray(local + 4, local + 30).equals(zip.subarray(cursor + 6, cursor + 32))
      && zip.subarray(local + 30, start).equals(name));
    const file = projectPath(name);
    const folded = file.toUpperCase();
    check(!names.has(folded));
    names.add(folded);
    entries.set(file, { method, crc, size, data: zip.subarray(start, start + length) });
    cursor += 46 + nameLength;
    local = start + length;
  }
  check(local === central && cursor === end);
  for (const file of names) {
    for (let i = file.indexOf('/'); i !== -1; i = file.indexOf('/', i + 1)) check(!names.has(file.slice(0, i)));
  }
  return entries;
}

function unpack({ data, method, size, crc }) {
  let bytes = data;
  if (method === 8) {
    const result = inflateRawSync(data, { info: true, maxOutputLength: size });
    check(result.engine.bytesWritten === data.length);
    bytes = result.buffer;
  }
  check(bytes.length === size && crc32(bytes) === crc);
  return bytes;
}

// The caller owns a freshly created private directory and removes it on error.
export function extractArchive(zip, root, build, signal) {
  const entries = indexZip(zip);
  const files = Object.keys(build.files);
  const plugins = files.filter((name) => name.startsWith('bundled-plugins/'));
  if (![...required].every((name) => entries.has(name)) || !files.some((name) => /^public\/assets\/[^/]+\.js$/.test(name))
    || files.length !== entries.size - 1 || files.includes('build-info.json') || files.some((name) => !entries.has(name))
    || plugins.length === 0 || plugins.length !== Object.keys(build.bundledFiles).length
    || plugins.some((name) => build.files[name] !== build.bundledFiles[name.slice('bundled-plugins/'.length)])) {
    throw new Error('完整包与签名文件清单不一致');
  }
  for (const [name, entry] of entries) {
    signal?.throwIfAborted();
    const bytes = unpack(entry);
    if (name === 'build-info.json' ? !isDeepStrictEqual(readJson(bytes), build) : sha256(bytes) !== build.files[name]) {
      throw new Error('包内构建信息或文件摘要不一致');
    }
    if (name === 'package.json' || name === 'package-lock.json') {
      const pkg = readJson(bytes);
      if (pkg?.version !== build.version || (name === 'package-lock.json' && pkg.packages?.['']?.version !== build.version)) {
        throw new Error('包内版本与发布版本不一致');
      }
    }
    const output = path.join(root, name);
    mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
    writeFileSync(output, bytes, { flag: 'wx', mode: 0o600 });
  }
}
