#!/usr/bin/env node
/**
 * Build a Kenshio core release ZIP (pure TS + built `public/`) plus the
 * `release.json` manifest for offline release inspection.
 *
 * ZIP layout is intentionally flat: `src/...` and `public/...` at the archive
 * root. 该 ZIP 只用于离线归档/人工检查；进程内 A/B 槽位与在线更新器均已移除，
 * 升级走镜像替换。
 *
 * `release.json` is deliberately NOT inside the ZIP: it is fetched separately
 * from the repository main branch during release publication, and its `sha256`
 * covers the ZIP bytes only.
 *
 * Usage:
 *   node scripts/build-release.mjs --version 0.2.0 \
 *     --repo kenshio/kenshio --build-ui
 *
 * Outputs (default `dist/release/`):
 *   <version>/kenshio-core-<version>.zip
 *   <version>/release.json
 *   <version>/SHA256SUMS
 *   release.json                  # convenience copy of the latest manifest
 */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { computeLockHash } from './lock-hash.mjs';

export const RELEASE_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;
export const MAX_ARCHIVE_ENTRIES = 10_000;
export const MAX_EXTRACTED_BYTES = 256 * 1024 * 1024;
const PAYLOAD_ROOTS = ['src', 'public'];
const REQUIRED_FILES = ['src/kernel.ts', 'src/contracts.ts', 'public/index.html', 'public/theme.css'];

function fail(message) {
  throw new Error(message);
}

export function validateReleaseVersion(version) {
  return typeof version === 'string'
    && RELEASE_VERSION_RE.test(version)
    && !version.includes('..');
}

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function collectDirectory(rootDir, relativeRoot, entries, state) {
  const absoluteRoot = path.join(rootDir, relativeRoot);
  if (!fs.existsSync(absoluteRoot)) fail(`Missing release payload directory: ${relativeRoot}/`);
  if (!fs.statSync(absoluteRoot).isDirectory()) fail(`Release payload is not a directory: ${relativeRoot}/`);

  const walk = (absoluteDir, relativeDir) => {
    const dirents = fs.readdirSync(absoluteDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      if (dirent.name === '.DS_Store' || dirent.name === 'Thumbs.db') continue;
      const absolutePath = path.join(absoluteDir, dirent.name);
      const relativePath = path.posix.join(relativeDir, dirent.name);
      if (dirent.isSymbolicLink()) {
        fail(`Symlinks are not allowed in a core release: ${relativePath}`);
      }
      if (dirent.isDirectory()) {
        walk(absolutePath, relativePath);
        continue;
      }
      if (!dirent.isFile()) fail(`Unsupported file type in release payload: ${relativePath}`);
      const data = fs.readFileSync(absolutePath);
      state.totalBytes += data.length;
      state.entryCount += 1;
      if (state.entryCount > MAX_ARCHIVE_ENTRIES) {
        fail(`Release exceeds ${MAX_ARCHIVE_ENTRIES} files (${relativePath})`);
      }
      if (state.totalBytes > MAX_EXTRACTED_BYTES) {
        fail(`Release exceeds ${MAX_EXTRACTED_BYTES} uncompressed bytes (${relativePath})`);
      }
      entries.push({ path: relativePath, data });
    }
  };

  walk(absoluteRoot, relativeRoot);
}

/**
 * Build a deterministic, ZIP64-free core release archive.
 * Fixed DOS timestamp, sorted entries, store/deflate only, no data descriptor.
 */
export function createReleaseZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.path, 'utf8');
    const crc = crc32(entry.data);
    const deflated = zlib.deflateRawSync(entry.data, { level: 9 });
    const useDeflate = deflated.length < entry.data.length;
    const compressed = useDeflate ? deflated : entry.data;
    const method = useDeflate ? 8 : 0;
    if (entry.data.length > 0xffffffff || compressed.length > 0xffffffff) {
      fail(`ZIP64 is not supported: ${entry.path}`);
    }

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6); // flags: no data descriptor / encryption
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); // DOS time (fixed)
    local.writeUInt16LE(0x0021, 12); // DOS date 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, v2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file 0644
    central.writeUInt32LE(offset, 42);

    localParts.push(local, nameBuf, compressed);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

export function collectReleasePayload(rootDir = process.cwd()) {
  const entries = [];
  const state = { totalBytes: 0, entryCount: 0 };
  for (const root of PAYLOAD_ROOTS) collectDirectory(rootDir, root, entries, state);
  entries.sort((a, b) => a.path.localeCompare(b.path));
  const present = new Set(entries.map((entry) => entry.path));
  for (const required of REQUIRED_FILES) {
    if (!present.has(required)) {
      const hint = required.startsWith('public/') ? '; run npm run build:ui or pass --build-ui before packaging' : '';
      fail(`Required release file is missing: ${required}${hint}`);
    }
  }
  if (entries.length === 0) fail('Release payload is empty');
  return { entries, totalBytes: state.totalBytes };
}

function writeFileAtomic(targetPath, data) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, targetPath);
}

function runUiBuild(rootDir) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npm, ['run', 'build:ui'], { cwd: rootDir, stdio: 'inherit' });
}

/**
 * @param {{
 *   rootDir?: string, version?: string, outDir?: string, zipUrl?: string,
 *   repo?: string, nodeRange?: string, lockHash?: string,
 *   buildUi?: boolean, dryRun?: boolean, logger?: Pick<Console,'log'|'warn'>
 * }} opts
 */
export function buildRelease(opts = {}) {
  const rootDir = path.resolve(opts.rootDir ?? process.cwd());
  const logger = opts.logger ?? console;
  const pkgPath = path.join(rootDir, 'package.json');
  if (!fs.existsSync(pkgPath)) fail(`package.json not found at ${pkgPath}`);
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const version = String(opts.version ?? pkg.version ?? '').trim();
  if (!validateReleaseVersion(version)) {
    fail(`Invalid release version "${version}" (expected ${RELEASE_VERSION_RE})`);
  }
  if (opts.buildUi) {
    logger.log('[release] building WebUI via npm run build:ui ...');
    runUiBuild(rootDir);
  }

  const { entries, totalBytes } = collectReleasePayload(rootDir);
  const zipBytes = createReleaseZip(entries);
  const sha256 = sha256Hex(zipBytes);
  const lockHash = String(opts.lockHash ?? computeLockHash(rootDir)).trim();
  if (!lockHash) fail('lockHash must not be empty');
  const nodeRange = String(opts.nodeRange ?? pkg.engines?.node ?? '>=22.18.0').trim();
  const outDir = path.resolve(opts.outDir ?? path.join(rootDir, 'dist', 'release'));
  const versionDir = path.join(outDir, version);
  const zipName = `kenshio-core-${version}.zip`;
  const zipUrl = String(
    opts.zipUrl
      ?? (opts.repo ? `https://github.com/${opts.repo}/releases/download/v${version}/${zipName}` : ''),
  ).trim();

  const manifest = { version, sha256, lockHash, node: nodeRange };
  if (zipUrl) manifest.zipUrl = zipUrl;

  const result = {
    version,
    lockHash,
    sha256,
    node: nodeRange,
    zipName,
    zipBytes,
    zipPath: path.join(versionDir, zipName),
    manifestPath: path.join(versionDir, 'release.json'),
    latestManifestPath: path.join(outDir, 'release.json'),
    checksumsPath: path.join(versionDir, 'SHA256SUMS'),
    manifest,
    entries: entries.map((entry) => ({ path: entry.path, size: entry.data.length })),
    totalBytes,
    dryRun: Boolean(opts.dryRun),
  };

  if (result.dryRun) {
    logger.log(`[release] dry-run: ${entries.length} files, ${totalBytes} bytes, zip ${zipBytes.length} bytes`);
    for (const entry of result.entries) logger.log(`  ${entry.path} (${entry.size} bytes)`);
    return result;
  }

  writeFileAtomic(result.zipPath, zipBytes);
  writeFileAtomic(result.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileAtomic(result.latestManifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileAtomic(result.checksumsPath, `${sha256}  ${zipName}\n`);

  logger.log(`[release] version ${version}`);
  logger.log(`[release] ${entries.length} files, ${totalBytes} bytes -> ${result.zipPath}`);
  logger.log(`[release] sha256 ${sha256}`);
  logger.log(`[release] lockHash ${lockHash}`);
  logger.log(`[release] manifest ${result.manifestPath}`);
  if (!zipUrl) {
    logger.warn('[release] no --zip-url/--repo: release.json has no zipUrl.');
  }
  return result;
}

const HELP = `Kenshio core release builder

Usage: node scripts/build-release.mjs [options]

Options:
  -v, --version <ver>   Release version (default: package.json version)
  -o, --out <dir>       Output directory (default: dist/release)
      --repo <owner/repo>
                        Derive the GitHub Releases zipUrl
      --zip-url <url>   Explicit release asset URL
      --node <range>    Node engine range (default: package.json engines.node)
      --lock-hash <hex> Override the dependency lock fingerprint
      --build-ui        Run npm run build:ui before packaging
      --dry-run         Validate and list payload without writing files
  -h, --help            Show this help

public/ must be generated by npm run build:ui first, or pass --build-ui.
The ZIP contains only src/ and public/ at its root. publish release.json
separately (for example to the repository main branch) and keep
node_modules/.kenshio-lock-hash in the Docker image in sync with lockHash.
`;

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = (name) => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) fail(`${name} requires a value`);
      i += 1;
      return value;
    };
    switch (arg) {
      case '-h':
      case '--help': opts.help = true; break;
      case '-v':
      case '--version': opts.version = take(arg); break;
      case '-o':
      case '--out': opts.outDir = take(arg); break;
      case '--repo': opts.repo = take(arg); break;
      case '--zip-url': opts.zipUrl = take(arg); break;
      case '--node': opts.nodeRange = take(arg); break;
      case '--lock-hash': opts.lockHash = take(arg); break;
      case '--build-ui': opts.buildUi = true; break;
      case '--dry-run': opts.dryRun = true; break;
      default: fail(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write(HELP);
    } else {
      buildRelease(opts);
    }
  } catch (err) {
    console.error(`[release] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
