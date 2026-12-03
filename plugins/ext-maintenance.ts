import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import {
  Context,
  pluginLogger,
  writeJsonAtomic,
  type PluginConfigSchema,
  type WebuiResponse,
} from '#kenshio/sdk';

export const name = 'ext-maintenance';
export const inject = { required: ['webui', 'storage'], optional: ['lifecycle', 'pluginManager'] };

export const schema: PluginConfigSchema = {
  title: '运维备份、脱敏诊断与安全增强',
  fields: {
    enableTotp: { type: 'boolean', label: '启用 WebUI TOTP 2FA', default: false },
    autoBackupCron: { type: 'string', label: '每日自动备份时间 (HH:mm)', default: '' },
    maxBackupKeep: { type: 'number', label: '最多保留历史备份份数', default: 7 },
  },
};

// ---------------------------------------------------------------------------
// Base32 / TOTP（RFC 4648 / RFC 6238，无外部依赖）
// ---------------------------------------------------------------------------

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buffer: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32_ALPHABET[(value >> bits) & 31];
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(input: string): Buffer {
  let bits = 0;
  let value = 0;
  const output: number[] = [];
  for (const char of input.toUpperCase().replace(/[^A-Z2-7]/g, '')) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      output.push((value >> bits) & 0xff);
    }
  }
  return Buffer.from(output);
}

/** RFC 6238：HMAC-SHA1 + 30s 步长 + 6 位动态码。 */
export function generateTotp(secret: string, nowMs = Date.now(), stepSec = 30): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(nowMs / 1000 / stepSec)));

  const hmac = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    (hmac[offset + 1]! << 16) |
    (hmac[offset + 2]! << 8) |
    hmac[offset + 3]!;
  return String(binary % 1_000_000).padStart(6, '0');
}

export function verifyTotp(secret: string, code: string, nowMs = Date.now()): boolean {
  const cleaned = String(code ?? '').trim();
  if (!secret || !/^\d{6}$/.test(cleaned)) return false;
  return [-1, 0, 1].some((window) =>
    crypto.timingSafeEqual(
      Buffer.from(generateTotp(secret, nowMs + window * 30_000)),
      Buffer.from(cleaned),
    ),
  );
}

// ---------------------------------------------------------------------------
// TOTP 一次性恢复码：明文只在生成时返回一次，磁盘仅存 SHA-256
// ---------------------------------------------------------------------------

export const RECOVERY_CODE_COUNT = 8;

/** 统一恢复码格式：大写字母数字、忽略连字符（便于用户手输）。 */
export function normalizeRecoveryCode(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toUpperCase().replace(/-/g, '') : '';
}

export function hashRecoveryCode(raw: unknown): string {
  return crypto.createHash('sha256').update(normalizeRecoveryCode(raw)).digest('hex');
}

/** 生成 8 个 10 位十六进制恢复码（5-5 分组显示，哈希按无分隔形式计算）。 */
export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const total = Math.max(1, Math.min(32, Math.floor(count) || RECOVERY_CODE_COUNT));
  const codes: string[] = [];
  while (codes.length < total) {
    const raw = crypto.randomBytes(5).toString('hex').toUpperCase();
    const pretty = `${raw.slice(0, 5)}-${raw.slice(5)}`;
    if (!codes.includes(pretty)) codes.push(pretty);
  }
  return codes;
}

/** 常量时间比较两个十六进制哈希（长度不一致直接判否）。 */
export function recoveryHashMatches(stored: string, candidate: string): boolean {
  try {
    const left = Buffer.from(stored, 'hex');
    const right = Buffer.from(candidate, 'hex');
    return left.length > 0 && left.length === right.length && crypto.timingSafeEqual(left, right);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 诊断脱敏
// ---------------------------------------------------------------------------

const SECRET_KEY_RE = /api[_-]?key|token|secret|password|passwd|hash|authorization|credential|private[_-]?key/i;
const SECRET_VALUE_RE = /^(sk-[a-zA-Z0-9_-]{8,}|gh[pousr]_[a-zA-Z0-9]{10,}|Bearer\s+\S+)/i;
const REDACTED = '***REDACTED***';

function walkRedacted(input: unknown, isSecretKey: (key: string) => boolean): unknown {
  if (Array.isArray(input)) return input.map((item) => walkRedacted(item, isSecretKey));
  if (input && typeof input === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      const secretValue = value !== '' && value != null && typeof value !== 'boolean';
      output[key] = isSecretKey(key) && secretValue ? REDACTED : walkRedacted(value, isSecretKey);
    }
    return output;
  }
  return typeof input === 'string' && SECRET_VALUE_RE.test(input.trim()) ? REDACTED : input;
}

/** 键名启发式脱敏（apiKey/token/... + 值前缀识别），用于没有 schema 元数据的旧数据。 */
export function redactSecrets(input: unknown): unknown {
  return walkRedacted(input, (key) => SECRET_KEY_RE.test(key));
}

/** schema.secret 元数据驱动的键级脱敏：plugin-schemas.json 记录了 secret:true 字段名。 */
export function redactBySecretKeys(input: unknown, keys: Set<string>): unknown {
  return walkRedacted(input, (key) => keys.has(key) || SECRET_KEY_RE.test(key));
}

// ---------------------------------------------------------------------------
// 最小 ustar + gzip 打包（零依赖，备份包可在任意 tar/gzip 工具打开）
// ---------------------------------------------------------------------------

function writeField(header: Buffer, offset: number, length: number, value: string): void {
  header.write(value, offset, length, 'ascii');
}

/** ustar 单字段是 100 字节，长路径必须拆到 prefix（155 字节），否则恢复时会失去原文件名。 */
function splitUstarPath(name: string): { name: string; prefix: string } {
  const normalized = name.replace(/\\/g, '/');
  if (Buffer.byteLength(normalized, 'utf8') <= 100) return { name: normalized, prefix: '' };
  for (let index = normalized.length - 1; index > 0; index--) {
    if (normalized[index] !== '/') continue;
    const prefix = normalized.slice(0, index);
    const leaf = normalized.slice(index + 1);
    if (
      Buffer.byteLength(prefix, 'utf8') <= 155 &&
      Buffer.byteLength(leaf, 'utf8') > 0 &&
      Buffer.byteLength(leaf, 'utf8') <= 100
    ) {
      return { name: leaf, prefix };
    }
  }
  throw new Error(`归档路径过长，无法写入 ustar 头：${normalized}`);
}

export function createTarGz(files: Array<{ name: string; data: Buffer }>): Buffer {
  const chunks: Buffer[] = [];
  const mtime = `${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`;

  for (const file of files) {
    const header = Buffer.alloc(512);
    const split = splitUstarPath(file.name);

    // 文件名 + 权限/uid/gid；超长路径按 ustar prefix 字段无损拆分。
    header.write(split.name, 0, 100, 'utf8');
    if (split.prefix) header.write(split.prefix, 345, 155, 'utf8');
    writeField(header, 100, 8, '0000644\0');
    writeField(header, 108, 8, '0000000\0');
    writeField(header, 116, 8, '0000000\0');

    // size + mtime + 校验和占位
    writeField(header, 124, 12, `${file.data.length.toString(8).padStart(11, '0')}\0`);
    writeField(header, 136, 12, mtime);
    // 校验和占位必须是 8 个空格；写 9 字节会污染 linkname 首字节。
    writeField(header, 148, 8, '        ');

    writeField(header, 257, 6, 'ustar\0');
    writeField(header, 263, 2, '00');

    let checksum = 0;
    for (let i = 0; i < header.length; i++) checksum += header[i]!;
    writeField(header, 148, 8, `${checksum.toString(8).padStart(6, '0')}\0 `);

    const padding = (512 - (file.data.length % 512)) % 512;
    chunks.push(header, file.data, ...(padding ? [Buffer.alloc(padding)] : []));
  }

  // 两个全零块表示归档结束
  chunks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(chunks));
}

export interface TarInspection {
  files: string[];
  bytes: number;
}

interface TarEntry {
  readonly name: string;
  readonly data: Buffer;
}

const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_ARCHIVE_FILES = 100_000;

function parseTarGzEntries(archive: Buffer): TarEntry[] {
  let tar: Buffer;
  try {
    tar = zlib.gunzipSync(archive, { maxOutputLength: MAX_ARCHIVE_UNCOMPRESSED_BYTES });
  } catch {
    throw new Error('gzip 解压失败：归档可能已损坏或超过允许大小');
  }

  const entries: TarEntry[] = [];
  const seen = new Set<string>();
  let offset = 0;
  let terminated = false;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      terminated = true;
      break;
    }
    const magic = header.subarray(257, 262).toString('ascii');
    if (magic !== 'ustar') throw new Error('tar 头缺少 ustar 标识');

    const typeflag = header[156] === 0 ? '0' : String.fromCharCode(header[156]!);
    if (typeflag !== '0') {
      throw new Error('归档包含非普通文件（符号链接、硬链接或目录均不允许）');
    }

    const rawName = header.subarray(0, 100);
    const nul = rawName.indexOf(0);
    const leaf = rawName.subarray(0, nul >= 0 ? nul : 100).toString('utf8');
    const rawPrefix = header.subarray(345, 500);
    const prefixNul = rawPrefix.indexOf(0);
    const prefix = rawPrefix.subarray(0, prefixNul >= 0 ? prefixNul : 155).toString('utf8');
    const name = prefix ? `${prefix}/${leaf}` : leaf;
    if (!name) throw new Error('tar 条目文件名为空');

    const sizeText = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = Number.parseInt(sizeText || '0', 8);
    if (!Number.isFinite(size) || size < 0) throw new Error(`tar 条目 ${name} 的长度字段非法`);
    const expected = Number.parseInt(
      header.subarray(148, 156).toString('ascii').replace(/\0.*$/, '').replace(/ /g, '').trim() || '0',
      8,
    );
    if (!Number.isFinite(expected) || expected <= 0) {
      throw new Error(`tar 条目 ${name} 缺少有效校验和`);
    }
    let sum = 0;
    for (let i = 0; i < header.length; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
    if (sum !== expected) throw new Error(`tar 条目 ${name} 校验和不匹配`);

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error(`tar 条目 ${name} 数据越界`);
    if (seen.has(name)) throw new Error(`tar 条目重复：${name}`);
    seen.add(name);
    entries.push({ name, data: Buffer.from(tar.subarray(dataStart, dataEnd)) });
    if (entries.length > MAX_ARCHIVE_FILES) throw new Error('归档文件数量超过允许上限');
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  if (!terminated) throw new Error('tar 归档缺少结束块');
  if (entries.length === 0) throw new Error('归档里没有可读取的文件条目');
  return entries;
}

/**
 * 只读校验备份归档：gzip 可解压 + ustar 头合法 + 每个条目长度落在缓冲区内。
 * 不落盘、不执行任何恢复动作；用于 WebUI 的「校验」按钮。
 */
export function inspectTarGz(archive: Buffer): TarInspection {
  const entries = parseTarGzEntries(archive);
  return { files: entries.map((entry) => entry.name), bytes: archive.length };
}

// ---------------------------------------------------------------------------
// 验签备份清单与两阶段原子恢复
// ---------------------------------------------------------------------------

export interface BackupArchiveManifest {
  readonly formatVersion: 1;
  readonly kenshioVersion: string;
  readonly createdAt: string;
  readonly checksums: Record<string, string>;
}

export interface RestorePrecheckOptions {
  readonly dataDir: string;
  readonly archivePath: string;
  readonly currentVersion?: string;
}

export interface RestorePrecheckResult {
  readonly ok: true;
  readonly stagingDir: string;
  readonly manifest: BackupArchiveManifest;
  readonly files: string[];
  readonly skippedFiles: string[];
  readonly sqliteFiles: string[];
  readonly warnings: string[];
}

export interface RestoreApplyOptions {
  readonly dataDir: string;
  readonly stagingDir: string;
  readonly closeDatabase?: () => void;
  readonly scheduleRestart?: (reason: string) => void;
}

export interface RestoreApplyResult {
  readonly ok: true;
  readonly stagingDir: string;
  readonly rollbackDir: string;
  readonly appliedFiles: number;
  readonly clearedCredentials: string[];
  readonly preservedFiles: string[];
}

const RESTORE_FORMAT_VERSION = 1;
const RESTORE_STAGING_PREFIX = '.restore-staging-';
const RESTORE_ROLLBACK_PREFIX = '.pre-restore-rollback-';
const RESTORE_CREDENTIAL_FILES = new Set([
  'webui-sessions.json',
  'trusted-devices.json',
  'trusted_devices.json',
  'device-trust.json',
  'device_trust.json',
  'login-sessions.json',
  'webauthn-credentials.json',
]);
const RESTORE_ROOT_PRESERVED_FILES = new Set(['endpoints.json']);
const RESTORE_MAINTENANCE_FILES = new Set([
  'plugin-data/ext-maintenance/security-totp.json',
  'plugin-data/ext-maintenance/backup-state.json',
]);

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

interface StagedRestore {
  readonly manifest: BackupArchiveManifest;
  readonly files: string[];
  readonly skippedFiles: string[];
}

function sha256Hex(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function createBackupArchiveManifest(
  files: ReadonlyArray<{ name: string; data: Buffer }>,
  kenshioVersion: string,
  createdAt = new Date().toISOString(),
): BackupArchiveManifest {
  if (!parseSemver(kenshioVersion)) throw new Error(`非法版本号：${kenshioVersion}`);
  const checksums: Record<string, string> = {};
  for (const file of files) {
    const relativePath = validateArchivePath(file.name);
    if (relativePath === 'manifest.json') throw new Error('备份内容不能预先包含 manifest.json');
    if (Object.prototype.hasOwnProperty.call(checksums, relativePath)) {
      throw new Error(`备份内容包含重复路径：${relativePath}`);
    }
    checksums[relativePath] = sha256Hex(file.data);
  }
  return {
    formatVersion: RESTORE_FORMAT_VERSION,
    kenshioVersion,
    createdAt,
    checksums,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function readKenshioVersion(rootDir: string): string {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')) as unknown;
    if (isPlainRecord(raw) && typeof raw.version === 'string' && raw.version.trim()) {
      return raw.version.trim();
    }
  } catch {
    // 测试/裁剪运行目录可能没有 package.json；回落到显式版本号
  }
  return process.env.KENSHIO_VERSION?.trim() || '0.0.0';
}

function parseSemver(raw: string): ParsedSemver | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/i.exec(raw.trim());
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

function validateArchivePath(raw: string): string {
  if (!raw || raw.length > 1024) throw new Error('归档路径为空或过长');
  if (raw.includes('\0') || raw.includes('\\')) throw new Error(`非法归档路径：${raw}`);
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw new Error(`归档路径包含控制字符：${raw}`);
  if (raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) {
    throw new Error(`归档包含绝对路径：${raw}`);
  }
  const segments = raw.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error(`归档路径越界：${raw}`);
  }
  return raw;
}

function isRestoreCredentialPath(relativePath: string): boolean {
  return !relativePath.includes('/') && RESTORE_CREDENTIAL_FILES.has(relativePath);
}

function isPreservedMaintenancePath(relativePath: string): boolean {
  return (
    RESTORE_MAINTENANCE_FILES.has(relativePath) ||
    relativePath.startsWith('plugin-data/ext-maintenance/backups/')
  );
}

function shouldSkipRestorePath(relativePath: string): boolean {
  return isRestoreCredentialPath(relativePath) || isPreservedMaintenancePath(relativePath);
}

function assertAllowedRestorePath(relativePath: string): void {
  const valid =
    relativePath === 'memory.db' ||
    relativePath.startsWith('plugin-data/') ||
    (!relativePath.includes('/') && relativePath.endsWith('.json'));
  if (!valid) throw new Error(`备份包含不允许恢复的路径：${relativePath}`);
}

function parseBackupManifest(data: Buffer): BackupArchiveManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(data.toString('utf8')) as unknown;
  } catch {
    throw new Error('manifest.json 不是合法 JSON');
  }
  if (!isPlainRecord(raw)) throw new Error('manifest.json 必须是 JSON 对象');
  if (raw.formatVersion !== RESTORE_FORMAT_VERSION) {
    throw new Error(`不支持的备份清单版本：${String(raw.formatVersion)}`);
  }
  if (typeof raw.kenshioVersion !== 'string' || !parseSemver(raw.kenshioVersion)) {
    throw new Error('manifest.json 的 kenshioVersion 不是合法 semver');
  }
  if (typeof raw.createdAt !== 'string' || Number.isNaN(Date.parse(raw.createdAt))) {
    throw new Error('manifest.json 的 createdAt 不是合法时间');
  }
  if (!isPlainRecord(raw.checksums)) throw new Error('manifest.json 缺少 checksums 对象');
  const checksums: Record<string, string> = {};
  for (const [rawPath, rawHash] of Object.entries(raw.checksums)) {
    const relativePath = validateArchivePath(rawPath);
    if (relativePath === 'manifest.json') {
      throw new Error('manifest.json 不能把自身列入 checksums');
    }
    assertAllowedRestorePath(relativePath);
    if (!/^[a-f0-9]{64}$/.test(String(rawHash))) {
      throw new Error(`manifest.json 的文件校验值非法：${relativePath}`);
    }
    checksums[relativePath] = String(rawHash);
  }
  return {
    formatVersion: RESTORE_FORMAT_VERSION,
    kenshioVersion: raw.kenshioVersion,
    createdAt: raw.createdAt,
    checksums,
  };
}

function verifySqliteIntegrity(filePath: string): void {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(filePath, { readOnly: true, enableForeignKeyConstraints: false });
    const rows = db.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>;
    const values = rows.flatMap((row) => Object.values(row).map((value) => String(value)));
    if (values.length === 0 || !values.every((value) => value.toLowerCase() === 'ok')) {
      throw new Error(values.join('; ') || '无返回');
    }
  } catch (error) {
    throw new Error(`SQLite 只读 integrity_check 失败：${errorText(error)}`);
  } finally {
    try {
      db?.close();
    } catch {
      // 已关闭或初始化失败
    }
  }
}

function resolveWithin(rootDir: string, relativePath: string): string {
  const target = path.resolve(rootDir, relativePath);
  if (target !== rootDir && !target.startsWith(rootDir + path.sep)) {
    throw new Error(`路径越界：${relativePath}`);
  }
  return target;
}

function assertNoSymlink(filePath: string, label: string): fs.Stats {
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink()) throw new Error(`${label} 不允许符号链接`);
  return stat;
}

export function preCheckRestore(options: RestorePrecheckOptions): RestorePrecheckResult {
  const dataDir = path.resolve(options.dataDir);
  if (!fs.existsSync(dataDir) || !fs.statSync(dataDir).isDirectory()) {
    throw new Error('data 目录不存在或不是目录');
  }
  const archivePath = path.resolve(options.archivePath);
  const archiveStat = assertNoSymlink(archivePath, '上传的备份文件');
  if (!archiveStat.isFile()) throw new Error('上传的备份不是普通文件');

  const entries = parseTarGzEntries(fs.readFileSync(archivePath));
  const manifestEntries = entries.filter((entry) => entry.name === 'manifest.json');
  if (manifestEntries.length !== 1) throw new Error('备份必须且只能包含一个 manifest.json');
  const manifest = parseBackupManifest(manifestEntries[0]!.data);

  const currentVersion = options.currentVersion ?? readKenshioVersion(path.dirname(dataDir));
  const current = parseSemver(currentVersion);
  const backupVersion = parseSemver(manifest.kenshioVersion);
  if (!current) throw new Error(`当前版本号不是合法 semver：${currentVersion}`);
  if (!backupVersion) throw new Error(`备份版本号不是合法 semver：${manifest.kenshioVersion}`);
  const warnings: string[] = [];
  if (current.major !== backupVersion.major) {
    throw new Error(
      `备份主版本 ${manifest.kenshioVersion} 与当前版本 ${currentVersion} 不兼容，已拒绝恢复`,
    );
  }
  if (current.minor !== backupVersion.minor) {
    warnings.push(
      `备份次版本 ${manifest.kenshioVersion} 与当前版本 ${currentVersion} 不同，将按兼容模式继续。`,
    );
  }

  const entryByName = new Map<string, TarEntry>();
  for (const entry of entries) {
    const name = validateArchivePath(entry.name);
    if (name === 'manifest.json') continue;
    assertAllowedRestorePath(name);
    entryByName.set(name, entry);
  }
  for (const relativePath of Object.keys(manifest.checksums)) {
    const entry = entryByName.get(relativePath);
    if (!entry) throw new Error(`清单声明的文件不存在：${relativePath}`);
    const actual = sha256Hex(entry.data);
    if (actual !== manifest.checksums[relativePath]) {
      throw new Error(`SHA-256 校验失败：${relativePath}`);
    }
  }
  for (const name of entryByName.keys()) {
    if (!Object.prototype.hasOwnProperty.call(manifest.checksums, name)) {
      throw new Error(`归档包含清单未登记的文件：${name}`);
    }
  }
  if (!entryByName.has('memory.db')) throw new Error('备份缺少 memory.db');

  fs.mkdirSync(dataDir, { recursive: true });
  const realDataDir = fs.realpathSync(dataDir);
  const stagingDir = fs.mkdtempSync(path.join(realDataDir, `${RESTORE_STAGING_PREFIX}${Date.now()}-`));
  fs.chmodSync(stagingDir, 0o700);

  const files: string[] = [];
  const skippedFiles: string[] = [];
  for (const entry of entryByName.values()) {
    if (shouldSkipRestorePath(entry.name)) {
      skippedFiles.push(entry.name);
      continue;
    }
    const target = resolveWithin(stagingDir, entry.name);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, entry.data, { mode: 0o600, flag: 'wx' });
    files.push(entry.name);
  }
  fs.mkdirSync(path.join(stagingDir, 'plugin-data'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(stagingDir, 'manifest.json'),
    manifestEntries[0]!.data,
    { mode: 0o600, flag: 'wx' },
  );

  const sqliteFiles = files.filter((name) => name.toLowerCase().endsWith('.db'));
  for (const relativePath of sqliteFiles) {
    verifySqliteIntegrity(resolveWithin(stagingDir, relativePath));
  }
  return {
    ok: true,
    stagingDir,
    manifest,
    files,
    skippedFiles,
    sqliteFiles,
    warnings,
  };
}

function collectStagedFiles(stagingDir: string): string[] {
  const files: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relativePath = path.relative(stagingDir, full).replace(/\\/g, '/');
      const stat = assertNoSymlink(full, `staging/${relativePath}`);
      if (stat.isDirectory()) visit(full);
      else if (stat.isFile()) {
        files.push(relativePath);
        if (files.length > MAX_ARCHIVE_FILES) throw new Error('staging 文件数量超过允许上限');
      } else {
        throw new Error(`staging 包含不支持的文件类型：${relativePath}`);
      }
    }
  };
  visit(stagingDir);
  return files;
}

function verifyStagedRestore(stagingDir: string): StagedRestore {
  const manifestPath = path.join(stagingDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) throw new Error('staging 缺少 manifest.json');
  assertNoSymlink(manifestPath, 'staging/manifest.json');
  const manifest = parseBackupManifest(fs.readFileSync(manifestPath));
  const staged = collectStagedFiles(stagingDir).filter((name) => name !== 'manifest.json');
  const stagedSet = new Set(staged);
  const skippedFiles: string[] = [];

  for (const relativePath of staged) {
    assertAllowedRestorePath(relativePath);
    if (shouldSkipRestorePath(relativePath)) {
      throw new Error(`staging 不应包含排除文件：${relativePath}`);
    }
    const expected = manifest.checksums[relativePath];
    if (!expected) throw new Error(`staging 包含清单未登记的文件：${relativePath}`);
    const actual = sha256Hex(fs.readFileSync(resolveWithin(stagingDir, relativePath)));
    if (actual !== expected) throw new Error(`staging SHA-256 校验失败：${relativePath}`);
  }
  for (const [relativePath, expected] of Object.entries(manifest.checksums)) {
    if (shouldSkipRestorePath(relativePath)) {
      skippedFiles.push(relativePath);
      continue;
    }
    if (!stagedSet.has(relativePath)) throw new Error(`staging 缺少清单文件：${relativePath}`);
    if (!expected) throw new Error(`清单校验值为空：${relativePath}`);
  }
  if (!stagedSet.has('memory.db')) throw new Error('staging 缺少 memory.db');
  verifySqliteIntegrity(resolveWithin(stagingDir, 'memory.db'));
  return { manifest, files: staged, skippedFiles };
}

function moveIfExists(source: string, destination: string): boolean {
  if (!fs.existsSync(source)) return false;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.renameSync(source, destination);
  return true;
}

function copyRestoreTree(source: string, destination: string): void {
  const stat = assertNoSymlink(source, source);
  if (stat.isDirectory()) {
    fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
    for (const entry of fs.readdirSync(source)) {
      copyRestoreTree(path.join(source, entry), path.join(destination, entry));
    }
    return;
  }
  if (!stat.isFile()) return;
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
}

export function applyRestore(options: RestoreApplyOptions): RestoreApplyResult {
  const dataDir = path.resolve(options.dataDir);
  if (!fs.existsSync(dataDir) || !fs.statSync(dataDir).isDirectory()) {
    throw new Error('data 目录不存在或不是目录');
  }
  const realDataDir = fs.realpathSync(dataDir);
  const stagingInput = path.resolve(options.stagingDir);
  const stagingStat = assertNoSymlink(stagingInput, 'staging 目录');
  if (!stagingStat.isDirectory()) throw new Error('staging 不是目录');
  const stagingDir = fs.realpathSync(stagingInput);
  if (
    path.dirname(stagingDir) !== realDataDir ||
    !path.basename(stagingDir).startsWith(RESTORE_STAGING_PREFIX)
  ) {
    throw new Error('staging 目录不在受控的 data/.restore-staging-* 范围内');
  }
  const stagedRestore = verifyStagedRestore(stagingDir);

  const rollbackDir = fs.mkdtempSync(
    path.join(realDataDir, `${RESTORE_ROLLBACK_PREFIX}${Date.now()}-`),
  );
  fs.chmodSync(rollbackDir, 0o700);
  const rollbackRoot = path.join(rollbackDir, 'data-root');
  const rollbackPluginData = path.join(rollbackDir, 'plugin-data');
  const rollbackDatabase = path.join(rollbackDir, 'database');
  const rollbackInstalled = path.join(rollbackDir, 'installed-restore');

  const movedLive: Array<{ original: string; saved: string }> = [];
  const installed: string[] = [];
  const clearedCredentials: string[] = [];
  const preservedFiles: string[] = [];
  let movedDatabase = false;
  let closeAttempted = false;

  const restoreMovedLive = (): void => {
    for (const item of [...movedLive].reverse()) {
      if (!fs.existsSync(item.saved)) continue;
      const destination = item.original;
      if (fs.existsSync(destination)) {
        const relativePath = path.relative(realDataDir, destination).replace(/\\/g, '/');
        moveIfExists(destination, path.join(rollbackInstalled, relativePath));
      }
      moveIfExists(item.saved, destination);
    }
  };

  try {
    closeAttempted = true;
    options.closeDatabase?.();

    const liveRootJson = fs.readdirSync(realDataDir)
      .filter((name) => name !== 'endpoints.json' && name.endsWith('.json'))
      .sort();
    for (const name of liveRootJson) {
      if (RESTORE_ROOT_PRESERVED_FILES.has(name)) continue;
      const saved = path.join(rollbackRoot, name);
      if (moveIfExists(path.join(realDataDir, name), saved)) {
        movedLive.push({ original: path.join(realDataDir, name), saved });
        if (isRestoreCredentialPath(name)) clearedCredentials.push(name);
      }
    }

    for (const suffix of ['', '-wal', '-shm']) {
      const name = `memory.db${suffix}`;
      const saved = path.join(rollbackDatabase, name);
      if (moveIfExists(path.join(realDataDir, name), saved)) {
        movedLive.push({ original: path.join(realDataDir, name), saved });
        movedDatabase = true;
      }
    }

    const livePluginData = path.join(realDataDir, 'plugin-data');
    if (moveIfExists(livePluginData, rollbackPluginData)) {
      movedLive.push({ original: livePluginData, saved: rollbackPluginData });
    }

    const install = (relativePath: string): void => {
      const source = resolveWithin(stagingDir, relativePath);
      const destination = resolveWithin(realDataDir, relativePath);
      if (!moveIfExists(source, destination)) throw new Error(`staging 缺少待安装文件：${relativePath}`);
      installed.push(destination);
    };

    for (const relativePath of stagedRestore.files) {
      if (relativePath === 'memory.db' || relativePath.startsWith('plugin-data/')) continue;
      install(relativePath);
    }
    install('memory.db');

    const stagedPluginData = path.join(stagingDir, 'plugin-data');
    if (!fs.existsSync(stagedPluginData)) throw new Error('staging 缺少 plugin-data');
    const livePluginDataDir = path.join(realDataDir, 'plugin-data');
    if (!moveIfExists(stagedPluginData, livePluginDataDir)) throw new Error('无法切换 plugin-data');
    installed.push(livePluginDataDir);

    for (const relativePath of RESTORE_MAINTENANCE_FILES) {
      const saved = path.join(rollbackPluginData, relativePath.slice('plugin-data/'.length));
      if (!fs.existsSync(saved)) continue;
      const destination = resolveWithin(livePluginDataDir, relativePath.slice('plugin-data/'.length));
      copyRestoreTree(saved, destination);
      preservedFiles.push(relativePath);
    }
    const savedBackups = path.join(rollbackPluginData, 'ext-maintenance', 'backups');
    if (fs.existsSync(savedBackups)) {
      copyRestoreTree(savedBackups, path.join(livePluginDataDir, 'ext-maintenance', 'backups'));
      preservedFiles.push('plugin-data/ext-maintenance/backups');
    }

    options.scheduleRestart?.('restore-applied');
    return {
      ok: true,
      stagingDir,
      rollbackDir,
      appliedFiles: stagedRestore.files.length,
      clearedCredentials,
      preservedFiles,
    };
  } catch (error) {
    const rollbackErrors: string[] = [];
    for (const target of [...installed].reverse()) {
      try {
        const relativePath = path.relative(realDataDir, target).replace(/\\/g, '/');
        moveIfExists(target, path.join(rollbackInstalled, relativePath));
      } catch (rollbackError) {
        rollbackErrors.push(errorText(rollbackError));
      }
    }
    try {
      restoreMovedLive();
    } catch (rollbackError) {
      rollbackErrors.push(errorText(rollbackError));
    }
    if (closeAttempted || movedDatabase) {
      try {
        options.scheduleRestart?.('restore-rollback');
      } catch (restartError) {
        rollbackErrors.push(errorText(restartError));
      }
    }
    const rollbackSuffix = rollbackErrors.length > 0 ? `；回滚异常：${rollbackErrors.join('；')}` : '';
    throw new Error(`恢复失败，已自动回滚：${errorText(error)}${rollbackSuffix}`);
  }
}

// ---------------------------------------------------------------------------
// 备份 / 诊断 / 2FA 路由
// ---------------------------------------------------------------------------

interface BackupEntry {
  slot: number;
  file: string;
  createdAt: string;
  size: number;
  filesCount: number;
}

interface BackupManifest {
  nextSlot: number;
  items: BackupEntry[];
}

interface TotpState {
  secret: string;
  pendingSecret?: string;
  enabled: boolean;
  /** 一次性恢复码的 SHA-256（十六进制）；明文只在启用时返回一次。 */
  recoveryHashes?: string[];
}

const BACKUP_STATE_FILE = 'backup-state.json'; // lastAutoDay 持久化，插件重载/重启后同一分钟不重复自动备份
const BACKUP_FILE_RE = /^backup-slot-\d+\.tar\.gz$/;
const BACKUP_TICK_MS = 30_000;
const CLEANUP_DAY_MS = 86_400_000;
const CLEANUP_LOG_RETENTION_DAYS = 14;
const CLEANUP_TRACE_RETENTION_DAYS = 30;
const CLEANUP_TRACE_BATCH = 1000;
const CLEANUP_JSONL_LOG_RE = /^kenshio-(\d{4})-(\d{2})-(\d{2})(?:\.\d+)?\.jsonl$/;
const CLEANUP_LEGACY_LOG_RE = /^kenshio-(\d{4})-(\d{2})-(\d{2})(?:\.\d+)?\.log(?:\.\d+)?(?:\.gz)?$/;

function localDayKey(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function localDayStart(year: number, month: number, day: number): number {
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
    ? date.getTime()
    : Number.NaN;
}

/** 可选服务读取：真实 Context 用 get()，测试桩/旧宿主允许回落到属性读取。 */
function optionalService<T>(ctx: Context, name: string): T | undefined {
  try {
    if (typeof ctx.get === 'function') return ctx.get(name) as T | undefined;
  } catch {
    // 真实宿主在缺少 inject 时可能抛错；继续尝试属性回落
  }
  try {
    return (ctx as unknown as Record<string, unknown>)[name] as T | undefined;
  } catch {
    return undefined;
  }
}

export function apply(ctx: Context, config: Record<string, unknown> = {}): void {
  const log = pluginLogger(ctx, name);
  const pluginDir = ctx.storage.pluginDataDir(name);
  const backupsDir = path.join(pluginDir, 'backups');
  const dataDir = path.resolve(pluginDir, '..', '..');
  const rootDir = path.dirname(dataDir);
  const bootStatePath = (): string => {
    const override = process.env.KENSHIO_BOOT_STATE_PATH?.trim();
    return override
      ? path.resolve(rootDir, override)
      : path.join(rootDir, 'core', '.boot-state.json');
  };
  const totpPath = path.join(pluginDir, 'security-totp.json');
  const manifestPath = path.join(backupsDir, 'manifest.json');
  const statePath = path.join(pluginDir, BACKUP_STATE_FILE);

  fs.mkdirSync(backupsDir, { recursive: true });

  const readJson = <T>(file: string, fallback: T): T => {
    try {
      return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as T) : fallback;
    } catch {
      return fallback;
    }
  };
  const writeJson = (file: string, value: unknown): void => writeJsonAtomic(file, value);

  // 单飞锁：手动/自动备份共用。并发进入直接返回 409，绝不共享半成品归档。
  let backupRunning = false;
  let autoBackupRunning = false;
  let restoreApplying = false;
  const cache = ctx.storage.cache(name);

  /**
   * 通过 cache.removeFile 删除已移到 cache 的文件。
   * 插件编码红线禁止直接 fs.rm* / fs.unlink*；先 rename 到插件 cache 再由核心代删。
   */
  const discardPath = (fullPath: string): void => {
    if (!fs.existsSync(fullPath)) return;
    const trashName = `discard-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const trashPath = path.join(cache.dir, trashName);
    fs.mkdirSync(cache.dir, { recursive: true });
    fs.renameSync(fullPath, trashPath);
    cache.removeFile(trashName);
  };

  const sendRouteError = (res: WebuiResponse | undefined, status: number, error: string): unknown => {
    if (res?.writeHead) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end?.(JSON.stringify({ ok: false, error }));
      return undefined;
    }
    return { ok: false, status, error };
  };

  // 自动备份统一按 system.json 的时区算 HH:mm 与"日"键（旧实现本地小时 + UTC 日键混用）。
  const system = readJson<Record<string, unknown>>(path.join(dataDir, 'system.json'), {});
  const timeZone = typeof system.timezone === 'string' ? system.timezone.trim() : '';

  const zonedParts = (date: Date): { hhmm: string; day: string } => {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: timeZone || undefined,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      }).formatToParts(date);
      const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
      return {
        hhmm: `${get('hour')}:${get('minute')}`,
        day: `${get('year')}-${get('month')}-${get('day')}`,
      };
    } catch {
      const pad = (value: number): string => String(value).padStart(2, '0');
      return {
        hhmm: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
        day: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
      };
    }
  };

  // TOTP：security-totp.json 是唯一事实源。文件已存在就忽略 schema 默认 enableTotp，避免禁用后重启复活 2FA。
  let totp: TotpState = fs.existsSync(totpPath)
    ? readJson<TotpState>(totpPath, { secret: '', enabled: false })
    : { secret: '', enabled: Boolean(config.enableTotp) };

  const isTotpOn = (): boolean => Boolean(totp.enabled && totp.secret);

  // 备份默认不包含 TOTP 密钥、endpoints（上游模型凭据）与自身备份状态文件。
  const isSensitiveRel = (relativePath: string): boolean =>
    relativePath === 'endpoints.json' ||
    isRestoreCredentialPath(relativePath) ||
    relativePath.endsWith('/security-totp.json') ||
    relativePath.endsWith(`/${BACKUP_STATE_FILE}`);

  // data/plugin-schemas.json 由 pluginManager 在插件加载成功后按 schema.secret 持久化。
  const schemaSecretKeys = (): Map<string, Set<string>> => {
    const output = new Map<string, Set<string>>();
    const stored = readJson<{ plugins?: Record<string, unknown> }>(
      path.join(dataDir, 'plugin-schemas.json'),
      {},
    ).plugins ?? {};
    for (const [pluginId, keys] of Object.entries(stored)) {
      if (!Array.isArray(keys)) continue;
      output.set(
        pluginId,
        new Set(keys.filter((key): key is string => typeof key === 'string')),
      );
    }
    return output;
  };

  const unionSecretKeys = (): Set<string> =>
    new Set([...schemaSecretKeys().values()].flatMap((keys) => [...keys]));

  const walkDataDir = (dir: string, output: Array<{ name: string; data: Buffer }>, redact: boolean): void => {
    if (!fs.existsSync(dir) || path.resolve(dir) === path.resolve(backupsDir)) return;

    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = path.relative(dataDir, fullPath).replace(/\\/g, '/');
      if (isSensitiveRel(relativePath)) continue;

      if (entry.isDirectory()) {
        walkDataDir(fullPath, output, redact);
      } else if (entry.isFile()) {
        const data =
          redact && entry.name.endsWith('.json')
            ? Buffer.from(JSON.stringify(redactBySecretKeys(readJson(fullPath, {}), unionSecretKeys())))
            : fs.readFileSync(fullPath);
        output.push({ name: relativePath, data });
      }
    }
  };

  const maxKeepOf = (): number => Math.max(1, Number(config.maxBackupKeep) || 7);
  const loadManifest = (): BackupManifest =>
    readJson<BackupManifest>(manifestPath, { nextSlot: 0, items: [] });

  /** 删除备份文件（先移到插件 cache，再由核心 removeFile 代删，避免直接 fs.rm*）。 */
  const removeBackupFile = (file: string): boolean => {
    const target = path.resolve(backupsDir, file);
    if (!BACKUP_FILE_RE.test(file) || path.dirname(target) !== path.resolve(backupsDir)) return false;
    if (!fs.existsSync(target)) return false;
    discardPath(target);
    return true;
  };

  /** 清理不再被 manifest 引用、或 slot 已超出 maxKeep 的残留归档与半成品临时文件。 */
  const pruneStaleBackupFiles = (maxKeep: number, manifest: BackupManifest): number => {
    if (!fs.existsSync(backupsDir)) return 0;
    const kept = new Set(
      manifest.items
        .filter((item) => item && item.slot < maxKeep && typeof item.file === 'string' && BACKUP_FILE_RE.test(item.file))
        .map((item) => item.file),
    );
    let removed = 0;
    for (const entry of fs.readdirSync(backupsDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const isFinal = BACKUP_FILE_RE.test(entry.name);
      const isTemp = entry.name.startsWith('backup-slot-') && !isFinal;
      if (!isFinal && !isTemp) continue;
      if (isTemp || !kept.has(entry.name)) {
        try {
          discardPath(path.join(backupsDir, entry.name));
          removed++;
        } catch (error) {
          log.warn(`清理残留备份失败 ${entry.name}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    return removed;
  };

  const runBackup = async (redact = false) => {
    // 单飞：手动与自动备份共用一个锁；重复请求走 409，不共享半成品归档。
    if (backupRunning || restoreApplying) {
      return {
        ok: false,
        code: 'busy' as const,
        error: restoreApplying ? '恢复任务正在执行，请稍后再试。' : '已有备份任务正在执行，请稍后再试。',
      };
    }
    backupRunning = true;
    try {
      try {
        ctx.storage.db.pragma?.('wal_checkpoint(PASSIVE)');
      } catch {
        try {
          ctx.storage.db.exec?.('PRAGMA wal_checkpoint(PASSIVE)');
        } catch {
          // 无 pragma/exec 的实现直接跳过 checkpoint
        }
      }

      const snapshotRel = 'memory-snapshot.db';
      fs.mkdirSync(cache.dir, { recursive: true });
      cache.removeFile(snapshotRel);
      await ctx.storage.db.backup(path.join(cache.dir, snapshotRel));
      const databaseBuffer = cache.readFile(snapshotRel) ?? Buffer.alloc(0);
      cache.removeFile(snapshotRel);

      const files: Array<{ name: string; data: Buffer }> = [{ name: 'memory.db', data: databaseBuffer }];

      // data/ 根目录下的 JSON 配置（system.json / plugin-configs.json / ...）
      if (fs.existsSync(dataDir)) {
        for (const entry of fs.readdirSync(dataDir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.json') || isSensitiveRel(entry.name)) continue;
          const fullPath = path.join(dataDir, entry.name);
          files.push({
            name: entry.name,
            data: redact
              ? Buffer.from(JSON.stringify(redactBySecretKeys(readJson(fullPath, {}), unionSecretKeys())))
              : fs.readFileSync(fullPath),
          });
        }
      }

      walkDataDir(path.join(dataDir, 'plugin-data'), files, redact);

      const archiveManifest = createBackupArchiveManifest(
        files,
        readKenshioVersion(rootDir),
      );
      files.push({
        name: 'manifest.json',
        data: Buffer.from(JSON.stringify(archiveManifest, null, 2)),
      });
      const archive = createTarGz(files);
      const maxKeep = maxKeepOf();
      const manifest = loadManifest();
      const slot = (Number(manifest.nextSlot) || 0) % maxKeep;
      const file = `backup-slot-${slot}.tar.gz`;
      const entry: BackupEntry = {
        slot,
        file,
        createdAt: new Date().toISOString(),
        size: archive.length,
        filesCount: files.length,
      };

      // 先写同目录临时文件再 rename，下载端永远看不到半截归档。
      const target = path.join(backupsDir, file);
      const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
      try {
        fs.writeFileSync(temp, archive, { mode: 0o600 });
        fs.renameSync(temp, target);
      } catch (error) {
        try { discardPath(temp); } catch { /* 临时文件清理失败不掩盖原始错误 */ }
        throw error;
      }

      manifest.items = [entry, ...manifest.items.filter((item) => item.slot !== slot && item.file !== file)].slice(
        0,
        maxKeep,
      );
      manifest.nextSlot = (slot + 1) % maxKeep;
      writeJson(manifestPath, manifest);
      pruneStaleBackupFiles(maxKeep, manifest);
      return { ok: true, backup: entry, backups: manifest.items };
    } catch (error) {
      log.error('备份失败', error);
      return { ok: false, code: 'failed' as const, error: '备份失败，请查看服务端日志。' };
    } finally {
      backupRunning = false;
    }
  };

  // 自动备份：持久化 lastAutoDay（重载不重复）+ 同一时区日键下错过窗口则补跑一次。
  let lastAutoDay = String(readJson<{ lastAutoDay?: unknown }>(statePath, {}).lastAutoDay ?? '');

  ctx.effect(() => {
    const timer = setInterval(() => {
      const match = String(config.autoBackupCron ?? '')
        .trim()
        .match(/^(\d{1,2}):(\d{2})$/);
      if (!match) return;

      const hour = Number(match[1]);
      const minute = Number(match[2]);
      if (hour > 23 || minute > 59) return;

      const { hhmm, day } = zonedParts(new Date());
      if (day === lastAutoDay) return;
      if (Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)) < hour * 60 + minute) return;
      if (autoBackupRunning) return;

      autoBackupRunning = true;
      void (async () => {
        try {
          const result = await runBackup(false);
          if (!result.ok) {
            // 只有真正成功才写 lastAutoDay：失败/被手动备份占用时下个 tick 会重试。
            log.warn(`自动备份未完成：${result.error ?? '未知错误'}`);
            return;
          }
          lastAutoDay = day;
          try {
            writeJson(statePath, { lastAutoDay });
          } catch (error) {
            log.error('保存自动备份状态失败', error);
          }
        } catch (error) {
          log.error('自动备份失败', error);
        } finally {
          autoBackupRunning = false;
        }
      })();
    }, BACKUP_TICK_MS);
    return () => clearInterval(timer);
  });

  ctx.webui.registerAuthHook(async (req) => {
    if (!isTotpOn()) return true;
    const raw =
      req?.body?.totpCode ?? req?.body?.code ?? req?.headers?.['x-totp'] ?? req?.headers?.['X-TOTP'];
    const code = Array.isArray(raw) ? raw[0] : raw;
    const recovery = req?.body?.recoveryCode ?? req?.body?.recovery_code ?? req?.body?.backupCode
      ?? (typeof code === 'string' && !/^\d{6}$/.test(code.trim()) ? code : undefined);
    return verifyCurrentTotpOrRecovery(code, recovery);
  });


  const verifyCurrentTotpOrRecovery = (rawCode: unknown, rawRecovery: unknown): boolean => {
    const code = String(rawCode ?? '').trim();
    if (isTotpOn() && /^\d{6}$/.test(code) && verifyTotp(totp.secret, code)) return true;
    const recovery = normalizeRecoveryCode(rawRecovery);
    if (!/^[A-Z0-9]{8,16}$/.test(recovery)) return false;
    const candidate = hashRecoveryCode(recovery);
    const hashes = totp.recoveryHashes ?? [];
    const index = hashes.findIndex((stored) => recoveryHashMatches(stored, candidate));
    if (index < 0) return false;
    // 一次性：用掉即从持久化列表移除。
    const next = { ...totp, recoveryHashes: hashes.filter((_, i) => i !== index) };
    writeJson(totpPath, next);
    totp = next;
    return true;
  };

  const dirBytes = (dir: string): number => {
    if (!fs.existsSync(dir)) return 0;
    let total = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      try {
        if (entry.isDirectory()) total += dirBytes(full);
        else if (entry.isFile()) total += fs.statSync(full).size;
      } catch {
        // 统计是旁路：单个文件不可读不应让整页失败
      }
    }
    return total;
  };

  const quickCheck = (): { ok: boolean; result: string } => {
    try {
      const rows = ctx.storage.db.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>;
      const values = rows.flatMap((row) => Object.values(row).map((value) => String(value)));
      const ok = values.length > 0 && values.every((value) => value.toLowerCase() === 'ok');
      return { ok, result: values.join('; ') || '无返回' };
    } catch (error) {
      return { ok: false, result: error instanceof Error ? error.message : String(error) };
    }
  };

  ctx.webui.registerRoute(name, 'POST', '/cleanup', (req, res) => {
    const target = req?.body?.target;
    if (target !== 'cache' && target !== 'logs' && target !== 'traces' && target !== 'all') {
      return sendRouteError(res, 400, 'Invalid cleanup target');
    }
    const now = Date.now();
    const details = {
      cache: { removedFiles: 0, reclaimedBytes: 0, retentionDays: 1 },
      logs: { removedFiles: 0, reclaimedBytes: 0, retentionDays: CLEANUP_LOG_RETENTION_DAYS },
      traces: {
        removedRows: 0,
        reclaimedBytes: 0,
        retentionDays: CLEANUP_TRACE_RETENTION_DAYS,
        batchLimit: CLEANUP_TRACE_BATCH,
      },
    };
    let dataRoot: string;
    try {
      dataRoot = fs.realpathSync(dataDir);
    } catch (error) {
      log.warn('Cleanup failed', error);
      return sendRouteError(res, 500, 'Cleanup failed');
    }
    const inside = (root: string, candidate: string): boolean => {
      const relative = path.relative(root, candidate);
      return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    };
    const cleanFiles = (kind: 'cache' | 'logs'): void => {
      const cacheRoot = fs.realpathSync(cache.dir);
      if (fs.lstatSync(cache.dir).isSymbolicLink() || !inside(dataRoot, cacheRoot)) {
        throw new Error('Plugin cache directory escapes data directory');
      }
      const directory = path.join(dataDir, kind);
      if (!fs.existsSync(directory)) return;
      if (fs.lstatSync(directory).isSymbolicLink()) return;
      const root = fs.realpathSync(directory);
      if (!inside(dataRoot, root)) return;
      const nowDate = new Date(now);
      const todayStart = localDayStart(nowDate.getFullYear(), nowDate.getMonth() + 1, nowDate.getDate());
      const todayKey = localDayKey(nowDate);
      const cacheCutoff = now - details.cache.retentionDays * CLEANUP_DAY_MS;
      const logCutoff = todayStart - (CLEANUP_LOG_RETENTION_DAYS - 1) * CLEANUP_DAY_MS;
      const walk = (current: string, depth: number): void => {
        if (depth > 8 || fs.lstatSync(current).isSymbolicLink()) return;
        const currentReal = fs.realpathSync(current);
        if (currentReal !== root && !inside(root, currentReal)) return;
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
          if (entry.isSymbolicLink()) continue;
          const full = path.join(current, entry.name);
          if (!inside(root, full)) continue;
          if (kind === 'cache' && current === root && (entry.name === name || entry.name === 'webui-uploads')) continue;
          if (entry.isDirectory()) {
            walk(full, depth + 1);
          } else if (entry.isFile()) {
            const stat = fs.lstatSync(full);
            if (!stat.isFile()) continue;
            if (kind === 'cache') {
              if (stat.mtimeMs >= cacheCutoff) continue;
            } else {
              const match = CLEANUP_JSONL_LOG_RE.exec(entry.name) ?? CLEANUP_LEGACY_LOG_RE.exec(entry.name);
              if (!match) continue;
              const dayStart = localDayStart(Number(match[1]), Number(match[2]), Number(match[3]));
              const dayKey = `${match[1]}-${match[2]}-${match[3]}`;
              if (!Number.isFinite(dayStart) || dayStart >= logCutoff || dayKey === todayKey) continue;
            }
            if (!inside(root, fs.realpathSync(full))) continue;
            discardPath(full);
            details[kind].removedFiles++;
            details[kind].reclaimedBytes += stat.size;
          }
        }
      };
      walk(root, 0);
    };
    try {
      if (target === 'cache' || target === 'all') cleanFiles('cache');
      if (target === 'logs' || target === 'all') cleanFiles('logs');
      if (target === 'traces' || target === 'all') {
        const result = ctx.storage.db.prepare(
          "DELETE FROM turn_traces WHERE rowid IN (SELECT rowid FROM turn_traces WHERE started_at < ? AND finished_at > 0 AND outcome != 'running' ORDER BY started_at LIMIT ?)",
        ).run(now - details.traces.retentionDays * CLEANUP_DAY_MS, details.traces.batchLimit);
        details.traces.removedRows = Number(result.changes);
      }
      return { ok: true, reclaimedBytes: details.cache.reclaimedBytes + details.logs.reclaimedBytes, details };
    } catch (error) {
      log.warn('Cleanup failed', error);
      return sendRouteError(res, 500, 'Cleanup failed');
    }
  });

  ctx.webui.registerRoute(name, 'POST', '/backup', async (req, res) => {
    if (req?.body?.redact !== undefined && typeof req.body.redact !== 'boolean') {
      return sendRouteError(res, 400, 'redact 必须是布尔值');
    }
    const result = await runBackup(Boolean(req?.body?.redact));
    if (!result.ok && result.code === 'busy') return sendRouteError(res, 409, result.error);
    if (!result.ok) return sendRouteError(res, 500, result.error ?? '备份失败，请查看服务端日志。');
    return result;
  });

  ctx.webui.registerRoute(name, 'GET', '/backups', () => {
    const maxKeep = maxKeepOf();
    const manifest = loadManifest();
    return {
      ok: true,
      maxBackupKeep: maxKeep,
      backups: manifest.items.filter(
        (item) => item.slot < maxKeep && fs.existsSync(path.join(backupsDir, item.file)),
      ),
      totpEnabled: isTotpOn(),
      recoveryCodesRemaining: (totp.recoveryHashes ?? []).length,
      lastAutoDay,
    };
  });

  ctx.webui.registerRoute(name, 'GET', '/backups/:file', (req, res) => {
    const file = String(req?.params?.file ?? '');
    const target = path.resolve(backupsDir, file);
    const validName = BACKUP_FILE_RE.test(file) && path.dirname(target) === path.resolve(backupsDir);
    if (!validName) return sendRouteError(res, 400, '无效的备份文件名');
    if (!fs.existsSync(target)) return sendRouteError(res, 400, '备份文件不存在');

    const buffer = fs.readFileSync(target);
    if (res?.writeHead) {
      res.writeHead?.(200, {
        'Content-Type': 'application/gzip',
        'Content-Disposition': `attachment; filename="${file}"`,
      });
      res.end?.(buffer);
      return;
    }
    return buffer;
  });

  ctx.webui.registerRoute(name, 'DELETE', '/backups/:file', (req, res) => {
    const file = String(req?.params?.file ?? '');
    const target = path.resolve(backupsDir, file);
    if (!BACKUP_FILE_RE.test(file) || path.dirname(target) !== path.resolve(backupsDir)) {
      return sendRouteError(res, 400, '无效的备份文件名');
    }
    if (!removeBackupFile(file)) return sendRouteError(res, 404, '备份文件不存在');
    const maxKeep = maxKeepOf();
    const manifest = loadManifest();
    manifest.items = manifest.items.filter((item) => item.file !== file);
    writeJson(manifestPath, manifest);
    pruneStaleBackupFiles(maxKeep, manifest);
    return { ok: true, file, backups: manifest.items };
  });

  ctx.webui.registerRoute(name, 'POST', '/backups/:file/verify', (req, res) => {
    const file = String(req?.params?.file ?? '');
    const target = path.resolve(backupsDir, file);
    if (!BACKUP_FILE_RE.test(file) || path.dirname(target) !== path.resolve(backupsDir)) {
      return sendRouteError(res, 400, '无效的备份文件名');
    }
    if (!fs.existsSync(target)) return sendRouteError(res, 404, '备份文件不存在');
    const record = loadManifest().items.find((item) => item.file === file);
    try {
      const inspection = inspectTarGz(fs.readFileSync(target));
      return {
        ok: true,
        file,
        entries: inspection.files.length,
        bytes: inspection.bytes,
        manifestFilesCount: record?.filesCount ?? null,
        matchesManifest: record ? record.filesCount === inspection.files.length : null,
        createdAt: record?.createdAt ?? null,
      };
    } catch (error) {
      return { ok: false, file, error: error instanceof Error ? error.message : '归档校验失败' };
    }
  });

  ctx.webui.registerRoute(
    name,
    'POST',
    '/restore/precheck',
    (req, res) => {
      try {
        const uploadPath = String(req?.body?.uploadPath ?? '');
        if (!uploadPath) return sendRouteError(res, 400, '缺少上传的备份归档');
        const contentType = String(req?.headers?.['content-type'] ?? '').toLowerCase();
        let archivePath = uploadPath;
        if (contentType.includes('application/json')) {
          const body = JSON.parse(fs.readFileSync(uploadPath, 'utf8')) as unknown;
          if (!isPlainRecord(body)) return sendRouteError(res, 400, '预检请求必须是 JSON 对象');
          const file = typeof body.file === 'string' ? body.file : '';
          const target = path.resolve(backupsDir, file);
          if (!BACKUP_FILE_RE.test(file) || path.dirname(target) !== path.resolve(backupsDir)) {
            return sendRouteError(res, 400, 'file 必须是现有备份槽位文件名');
          }
          if (!fs.existsSync(target)) return sendRouteError(res, 404, '备份文件不存在');
          archivePath = target;
        }
        return preCheckRestore({
          dataDir,
          archivePath,
          currentVersion: readKenshioVersion(rootDir),
        });
      } catch (error) {
        return sendRouteError(res, 400, errorText(error));
      }
    },
    { streamUpload: true, maxBodyBytes: MAX_ARCHIVE_UNCOMPRESSED_BYTES },
  );

  ctx.webui.registerRoute(name, 'POST', '/restore/apply', (req, res) => {
    if (restoreApplying) return sendRouteError(res, 409, '已有恢复任务正在执行，请稍后再试');
    if (backupRunning || autoBackupRunning) {
      return sendRouteError(res, 409, '备份任务正在执行，请稍后再恢复');
    }
    const stagingDir = String(req?.body?.stagingDir ?? '');
    if (!stagingDir) return sendRouteError(res, 400, '缺少 stagingDir');
    const lifecycle = optionalService<{
      restartBot(opt: { exitCode: 42; reason: string }): Promise<never>;
    }>(ctx, 'lifecycle');
    if (!lifecycle) return sendRouteError(res, 503, 'Lifecycle service unavailable');

    restoreApplying = true;
    let applied = false;
    try {
      const result = applyRestore({
        dataDir,
        stagingDir,
        closeDatabase: () => {
          try {
            ctx.storage.db.pragma?.('wal_checkpoint(TRUNCATE)');
          } catch {
            try {
              ctx.storage.db.exec?.('PRAGMA wal_checkpoint(TRUNCATE)');
            } catch {
              // 已关闭/内存库
            }
          }
          const storage = ctx.storage as unknown as { close?: () => void };
          if (typeof storage.close === 'function') {
            storage.close();
            return;
          }
          const database = ctx.storage.db as unknown as { close?: () => void };
          database.close?.();
        },
        scheduleRestart: (reason) => {
          setTimeout(() => {
            void lifecycle.restartBot({ exitCode: 42, reason: `webui:${reason}` }).catch((error) => {
              log.error('恢复后重启失败', error);
            });
          }, 150);
        },
      });
      applied = true;
      ctx.webui.invalidateSessions();
      return result;
    } catch (error) {
      return sendRouteError(res, 500, errorText(error));
    } finally {
      if (!applied) restoreApplying = false;
    }
  });

  ctx.webui.registerRoute(name, 'POST', '/integrity-check', () => {
    const memoryBytes = fs.existsSync(path.join(dataDir, 'memory.db'))
      ? fs.statSync(path.join(dataDir, 'memory.db')).size
      : 0;
    const pluginBytes = dirBytes(path.join(dataDir, 'plugin-data'));
    const backupBytes = dirBytes(backupsDir);
    const mediaBytes = dirBytes(path.join(dataDir, 'media'));
    const totalBytes = memoryBytes + pluginBytes + backupBytes + mediaBytes;
    const share = (bytes: number): number => (totalBytes > 0 ? Math.round((bytes / totalBytes) * 10_000) / 100 : 0);
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      quickCheck: quickCheck(),
      sizes: {
        totalBytes,
        memory: { bytes: memoryBytes, share: share(memoryBytes) },
        pluginData: { bytes: pluginBytes, share: share(pluginBytes) },
        backups: { bytes: backupBytes, share: share(backupBytes) },
        media: { bytes: mediaBytes, share: share(mediaBytes) },
        note: '热备包含 memory.db 与 plugin-data，不包含 data/media/blobs。',
      },
    };
  });

  ctx.webui.registerRoute(name, 'GET', '/diagnostics', () => {
    const secretKeys = schemaSecretKeys();
    const configs = readJson<Record<string, unknown>>(path.join(dataDir, 'plugin-configs.json'), {});
    const pluginConfigs: Record<string, unknown> = {};
    for (const [pluginId, pluginConfig] of Object.entries(configs)) {
      pluginConfigs[pluginId] = redactBySecretKeys(pluginConfig, secretKeys.get(pluginId) ?? new Set());
    }

    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      env: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        uptimeSec: Math.floor(process.uptime()),
        safeMode: Boolean(optionalService<{ safeMode?: boolean }>(ctx, 'lifecycle')?.safeMode),
      },
      bootState: redactSecrets(readJson(bootStatePath(), null)),
      plugins: optionalService<{ list?: () => unknown[] }>(ctx, 'pluginManager')?.list?.() ?? [],
      endpoints: redactSecrets(readJson(path.join(dataDir, 'endpoints.json'), {})),
      pluginConfigs,
      system: redactSecrets(readJson(path.join(dataDir, 'system.json'), {})),
    };
  });

  ctx.webui.registerRoute(name, 'POST', '/totp/setup', (req) => {
    const recoveryRemaining = (totp.recoveryHashes ?? []).length;
    if (req?.body?.statusOnly) {
      return {
        ok: true,
        enabled: isTotpOn(),
        hasSecret: Boolean(totp.secret),
        pending: Boolean(totp.pendingSecret),
        recoveryCodesRemaining: recoveryRemaining,
      };
    }

    // 已启用必须先证明持有当前 2FA：6 位动态码或一次性恢复码，防止登录态被直接换绑。
    if (isTotpOn() && !verifyCurrentTotpOrRecovery(req?.body?.code ?? req?.body?.totpCode, req?.body?.recoveryCode)) {
      return {
        ok: false,
        enabled: true,
        error: '已启用 2FA：请先输入当前 6 位动态码或有效恢复码后再轮换密钥',
        recoveryCodesRemaining: (totp.recoveryHashes ?? []).length,
      };
    }

    const secret = base32Encode(crypto.randomBytes(20));
    totp.pendingSecret = secret;
    if (!totp.secret) totp.secret = secret;
    writeJson(totpPath, totp);
    return {
      ok: true,
      secret,
      otpauthUrl: `otpauth://totp/Kenshio:admin?secret=${secret}&issuer=Kenshio`,
      enabled: isTotpOn(),
      recoveryCodesRemaining: (totp.recoveryHashes ?? []).length,
    };
  });

  ctx.webui.registerRoute(name, 'POST', '/totp/verify', (req) => {
    const code = String(req?.body?.code ?? req?.body?.totpCode ?? '').trim();
    if (!/^\d{6}$/.test(code)) return { ok: false, enabled: isTotpOn(), error: '动态验证码无效' };

    const disable =
      req?.body?.action === 'disable' || req?.body?.enable === false || req?.body?.enabled === false;
    const candidate = disable ? totp.secret : (totp.pendingSecret || totp.secret);
    if (!verifyTotp(candidate, code)) return { ok: false, enabled: isTotpOn(), error: '动态验证码无效' };

    if (disable) {
      totp = { secret: totp.secret, enabled: false };
      config.enableTotp = false;
      writeJson(totpPath, totp);
      return { ok: true, enabled: false, recoveryCodesRemaining: 0 };
    }

    // 启用成功才生成恢复码：磁盘只留哈希，明文仅在本次响应返回一次。
    const recoveryCodes = generateRecoveryCodes();
    totp = {
      secret: candidate,
      enabled: true,
      recoveryHashes: recoveryCodes.map((value) => hashRecoveryCode(value)),
    };
    config.enableTotp = true;
    writeJson(totpPath, totp);
    return {
      ok: true,
      enabled: true,
      recoveryCodes,
      recoveryCodesRemaining: recoveryCodes.length,
    };
  });
}
