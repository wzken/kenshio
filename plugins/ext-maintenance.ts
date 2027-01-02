import { definePlugin } from '#kenshio/sdk';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import zlib from 'node:zlib';
import {
  Context,
  CONTRACT_VERSION,
  assertBackupLedger,
  assertBundledStorage,
  checkBackupMedia,
  pluginLogger,
  updateWork,
  writeJsonAtomic,
  base32Encode,
  generateRecoveryCodes,
  hashRecoveryCode,
  type PluginConfigSchema,
  type WebuiResponse,
} from '#kenshio/sdk';

export {
  base32Decode,
  base32Encode,
  generateRecoveryCodes,
  generateTotp,
  hashRecoveryCode,
  normalizeRecoveryCode,
  recoveryHashMatches,
  verifyTotp,
} from '#kenshio/sdk';

export const { name, inject, apply, packageId } = definePlugin('ext-maintenance', { required: ['webui', 'storage'], optional: ['lifecycle', 'pluginManager', 'updates'] }, setup);

export const schema: PluginConfigSchema = {
  title: '运维备份、脱敏诊断与安全增强',
  fields: {
    enableTotp: { type: 'boolean', label: '启用 WebUI TOTP 2FA', default: false },
    autoBackupCron: { type: 'string', label: '每日自动备份时间 (HH:mm)', default: '' },
    maxBackupKeep: { type: 'number', label: '最多保留历史备份份数', default: 7 },
  },
};

// TOTP verification and persistent recovery-code state live in WebUI core.

// ---------------------------------------------------------------------------
// 诊断脱敏
// ---------------------------------------------------------------------------

const SECRET_KEY_RE = /api[_-]?key|token|secret|password|passwd|hash|authorization|credential|private[_-]?key|^httpProxy$/i;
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

function parseTarGzEntries(archive: Buffer, budget = { bytes: MAX_ARCHIVE_UNCOMPRESSED_BYTES, files: MAX_ARCHIVE_FILES }): TarEntry[] {
  let tar: Buffer;
  try {
    tar = zlib.gunzipSync(archive, { maxOutputLength: budget.bytes });
    budget.bytes -= tar.length;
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
    if (--budget.files < 0) throw new Error('归档文件数量超过允许上限');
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
// 备份清单与两阶段原子恢复。校验和不是签名，上传包必须来自可信保管者。
// ---------------------------------------------------------------------------

type UpdateBuild = ReturnType<Context['updates']['status']>['current'];
type BackupBuild = Pick<UpdateBuild, 'revision' | 'distribution' | 'pluginContract'> & {
  channel: UpdateBuild['channel'] | null;
  ledgerSchema: number | null;
};

export interface BackupArchiveManifest {
  readonly formatVersion: 1 | 2;
  readonly build?: BackupBuild;
  readonly coverage?: ReturnType<typeof backupCoverage>;
  readonly sqlitePluginVersions?: Record<string, number>;
  readonly redacted: boolean;
  readonly kenshioVersion: string;
  readonly createdAt: string;
  readonly checksums: Record<string, string>;
}

export interface RestorePrecheckOptions {
  readonly ctx?: Context;
  readonly dataDir: string;
  readonly archivePath: string;
}

export interface RestorePrecheckResult {
  readonly ok: true;
  readonly compatibility: ReturnType<typeof compareBuild>;
  readonly diff: ReturnType<typeof previewChanges>;
  readonly incremental: boolean;
  readonly stagingDir: string;
  readonly manifest: BackupArchiveManifest;
  readonly files: string[];
  readonly skippedFiles: string[];
  readonly sqliteFiles: string[];
}

export interface RestoreApplyOptions {
  readonly ctx?: Context;
  readonly dataDir: string;
  readonly scope: RestoreScope;
  readonly stagingDir: string;
  readonly closeDatabase?: () => void;
  readonly scheduleRestart?: (reason: string) => void;
}

export interface RestoreApplyResult {
  readonly ok: true;
  readonly compatibility: ReturnType<typeof compareBuild>;
  readonly stagingDir: string;
  readonly rollbackDir: string;
  readonly appliedFiles: number;
  readonly clearedCredentials: string[];
  readonly preservedFiles: string[];
}

const RESTORE_FORMAT_VERSION = 2;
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

interface StagedRestore {
  readonly manifest: BackupArchiveManifest;
  readonly compatibility: ReturnType<typeof compareBuild>;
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
  ctx?: Context,
): BackupArchiveManifest {
  if (!isSemver(kenshioVersion)) throw new Error(`非法版本号：${kenshioVersion}`);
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
    // 保留无宿主的 v1 离线工具；在线创建始终显式传 ctx，即使没有更新服务。
    formatVersion: ctx ? RESTORE_FORMAT_VERSION : 1,
    ...(ctx ? { build: localBuild(ctx, kenshioVersion), coverage: backupCoverage(files) } : {}),
    kenshioVersion,
    redacted: false,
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
  const raw: unknown = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  if (!isPlainRecord(raw) || typeof raw.version !== 'string' || !isSemver(raw.version)) {
    throw new Error('无法确定当前 Kenshio 版本');
  }
  return raw.version;
}

function isSemver(raw: string): boolean {
  return /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/.test(raw);
}

class BackupMismatch extends Error {}

function parseBuild(value: unknown): BackupBuild {
  if (!isPlainRecord(value) || Object.keys(value).length !== 5) throw new BackupMismatch('备份构建标识无效');
  const { revision, distribution, channel, ledgerSchema, pluginContract } = value;
  if ((revision !== null && (typeof revision !== 'string' || !/^[a-f0-9]{40}$/.test(revision) || /^0+$/.test(revision)))
    || (distribution !== 'source' && distribution !== 'archive' && distribution !== 'docker' && distribution !== 'unknown')
    || (channel !== null && channel !== 'stable' && channel !== 'beta' && channel !== 'dev')
    || (ledgerSchema !== null && (!Number.isSafeInteger(ledgerSchema) || Number(ledgerSchema) < 1))
    || !Number.isSafeInteger(pluginContract) || Number(pluginContract) < 1) throw new BackupMismatch('备份构建标识无效');
  return { revision, distribution, channel, ledgerSchema: ledgerSchema === null ? null : Number(ledgerSchema), pluginContract: Number(pluginContract) };
}

function localBuild(ctx: Context | undefined, version: string): BackupBuild {
  let current: UpdateBuild | undefined;
  try { current = ctx?.get('updates')?.status().current; } catch { /* 服务不可用时只做归档与完整性演练 */ }
  if (!current) return { distribution: 'unknown', revision: null, channel: null, ledgerSchema: null, pluginContract: CONTRACT_VERSION };
  if (current.version !== version || current.pluginContract !== CONTRACT_VERSION) throw new BackupMismatch('本机版本或 SDK 契约与运行中的构建不一致，请重启后核对');
  const { revision, distribution, channel, ledgerSchema, pluginContract } = current;
  return parseBuild({ revision, distribution, channel, ledgerSchema, pluginContract });
}

function hasIdentity(build?: BackupBuild): boolean {
  return Boolean(build?.revision && build.ledgerSchema && build.channel && build.distribution !== 'unknown');
}

function compareBuild(build: BackupBuild | undefined, current: BackupBuild): { state: 'matched' | 'blocked' | 'manual'; message: string } {
  if (build) {
    if (build.revision && current.revision && build.revision !== current.revision) return { state: 'blocked', message: '版本号相同但构建提交不同，请使用原提交的安装。' };
    if (build.ledgerSchema && current.ledgerSchema && build.ledgerSchema !== current.ledgerSchema) return { state: 'blocked', message: '账本格式不同，不支持自动迁移。' };
    if (build.pluginContract !== current.pluginContract) return { state: 'blocked', message: '插件 SDK 契约不同，请使用原安装。' };
    if (hasIdentity(build) && hasIdentity(current)) {
      if (build.channel !== current.channel || build.distribution !== current.distribution) return { state: 'blocked', message: '构建来源或渠道不同，请使用原安装。' };
      return { state: 'matched', message: build.distribution === 'source' ? '源码提交相同，未核实工作树改动。' : '构建标识相同，未验证归档来源。' };
    }
  }
  return { state: 'manual', message: '构建身份不完整，仅可下载和校验。请在原安装或镜像副本中人工核对。' };
}

type CheckMode = 'online' | 'offline' | 'drill';
function checkBuild(manifest: BackupArchiveManifest, version: string, current: BackupBuild, mode: CheckMode) {
  if (manifest.kenshioVersion !== version) throw new BackupMismatch(`备份版本 ${manifest.kenshioVersion} 与当前版本 ${version} 不一致，已拒绝恢复`);
  const result = compareBuild(manifest.build, current);
  if (mode === 'offline' && manifest.formatVersion === 1) {
    return { ...result, message: '旧清单未记录构建身份。离线操作前须人工核对原安装及数据副本。' };
  }
  if (result.state === 'blocked' || (mode !== 'drill' && result.state === 'manual')) throw new BackupMismatch(result.message);
  return result;
}

// SDK 没有通用插件数据版本。仅记录有明确读写契约的文件标记，不猜测任意 JSON 中的 version。
const SAMPLES_FILE = 'plugin-data/ext-persona-learn/samples.json';
function backupCoverage(files: Iterable<{ name: string; data?: Buffer }>) {
  const pluginDataVersions: Record<string, number> = {};
  let rootJson = 0, pluginFiles = 0, memory = false;
  for (const { name, data } of files) {
    if (shouldSkipRestorePath(name)) continue;
    if (name === 'memory.db') memory = true;
    else if (!name.startsWith('plugin-data/')) rootJson++;
    else {
      pluginFiles++;
      if (name !== SAMPLES_FILE || !data || data.length > 1024 * 1024) continue;
      try {
        const raw: unknown = JSON.parse(data.toString('utf8'));
        if (isPlainRecord(raw) && Array.isArray(raw.samples) && Number.isSafeInteger(raw.version) && Number(raw.version) > 0) {
          pluginDataVersions[name] = Number(raw.version);
        }
      } catch { /* 无可核实的版本 */ }
    }
  }
  return { memory, rootJson, pluginFiles, pluginDataVersions, unversionedPluginFiles: pluginFiles - Object.keys(pluginDataVersions).length,
    excludes: ['workspace', 'media-originals', 'endpoints', 'sessions', 'totp', 'maintenance-backups', 'host'] };
}

function checkCoverage(manifest: BackupArchiveManifest, files: Iterable<{ name: string; data?: Buffer }>) {
  if (manifest.formatVersion === 2 && !isDeepStrictEqual(manifest.coverage, backupCoverage(files))) {
    throw new BackupMismatch('备份覆盖范围或插件数据版本与实际内容不一致');
  }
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
  return RESTORE_ROOT_PRESERVED_FILES.has(relativePath) || isRestoreCredentialPath(relativePath) || isPreservedMaintenancePath(relativePath);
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
  const allowed = ['formatVersion', 'kenshioVersion', 'createdAt', 'checksums', 'redacted'];
  if (raw.formatVersion === RESTORE_FORMAT_VERSION) allowed.push('build', 'coverage', 'sqlitePluginVersions');
  if (Object.keys(raw).some(key => !allowed.includes(key))) throw new Error('不支持的清单字段或部分备份');
  if (typeof raw.redacted !== 'boolean') throw new Error('脱敏标识无效');
  if (raw.formatVersion !== 1 && raw.formatVersion !== RESTORE_FORMAT_VERSION) {
    throw new Error(`不支持的备份清单版本：${String(raw.formatVersion)}`);
  }
  if (typeof raw.kenshioVersion !== 'string' || !isSemver(raw.kenshioVersion)) {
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
    if (typeof rawHash !== 'string' || !/^[a-f0-9]{64}$/.test(rawHash)) {
      throw new Error(`manifest.json 的文件校验值非法：${relativePath}`);
    }
    checksums[relativePath] = rawHash;
  }
  return {
    formatVersion: raw.formatVersion,
    ...(raw.formatVersion === 2 ? { build: parseBuild(raw.build), coverage: raw.coverage as BackupArchiveManifest['coverage'] } : {}),
    ...(raw.sqlitePluginVersions !== undefined ? { sqlitePluginVersions: parsePluginVersions(raw.sqlitePluginVersions) } : {}),
    kenshioVersion: raw.kenshioVersion,
    redacted: raw.redacted,
    createdAt: raw.createdAt,
    checksums,
  };
}

// Only these storage.ensureSchema owners are known here. Never expose arbitrary
// meta keys/values, use a release's default version, or read the live connection.
const PLUGIN_SCHEMAS = ['ext-cron', 'ext-cron-intents', 'ext-knowledge-base', 'ext-observability', 'conversation-links',
  'conversation-boundary', 'media-runtime', 'proactive-runtime', 'memory-system'];

function parsePluginVersions(raw: unknown): Record<string, number> {
  if (!isPlainRecord(raw) || Object.entries(raw).some(([key, value]) => !PLUGIN_SCHEMAS.includes(key)
    || !Number.isSafeInteger(value) || Number(value) < 1)) throw new BackupMismatch('插件表版本标记无效');
  return raw as Record<string, number>;
}

function pluginVersions(db: DatabaseSync) {
  const versions: Record<string, number> = {};
  if (!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='meta' AND sql LIKE 'CREATE TABLE %'").get()) return versions;
  const marker = db.prepare("SELECT CASE WHEN typeof(value)='text' AND length(value) BETWEEN 1 AND 15 THEN value END AS version FROM main.meta WHERE key=?");
  for (const id of PLUGIN_SCHEMAS) {
    const value = marker.get(`schema_ver:${id}`)?.version;
    if (typeof value === 'string' && /^[1-9]\d{0,14}$/.test(value)) versions[id] = Number(value);
  }
  return versions;
}

function snapshotVersions(file: string) {
  const db = new DatabaseSync(`${pathToFileURL(file).href}?immutable=1`, { readOnly: true, allowExtension: false });
  try { return pluginVersions(db); } finally { db.close(); }
}

function verifySqliteIntegrity(filePath: string, ledger?: BackupArchiveManifest, mediaRoot?: string) {
  let db: DatabaseSync | undefined;
  try {
    if (fs.statSync(filePath).size === 0) throw new Error('数据库为空');
    // 独立快照没有旁路日志。普通 readOnly 打开 WAL 库仍会生成 -shm/-wal，
    // 污染待复核的文件集。插件若自带日志则仍按原方式核验，不忽略其内容。
    const standalone = !['-wal', '-shm', '-journal'].some(suffix => fs.existsSync(filePath + suffix));
    db = new DatabaseSync(standalone ? `${pathToFileURL(filePath).href}?immutable=1` : filePath,
      { readOnly: true, enableForeignKeyConstraints: false });
    const rows = db.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>;
    const values = rows.flatMap((row) => Object.values(row).map((value) => String(value)));
    if (values.length === 0 || !values.every((value) => value.toLowerCase() === 'ok')) {
      throw new Error(values.join('; ') || '无返回');
    }
    if (ledger) {
      assertBackupLedger(db);
      if (ledger.formatVersion === 2) {
        try { assertBundledStorage(db); }
        catch { throw new BackupMismatch('插件表结构或版本不完整，请核对原安装与备份。'); }
        if (!isDeepStrictEqual(ledger.sqlitePluginVersions ?? {}, pluginVersions(db))) {
          throw new BackupMismatch('插件表版本标记与备份账本不一致');
        }
      }
    }
    if (ledger && mediaRoot) return checkBackupMedia(db, mediaRoot);
  } catch (error) {
    if (error instanceof BackupMismatch) throw error;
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

const RESTORE_SCOPES = ['all', 'memory', 'config', 'plugins'] as const;
type RestoreScope = typeof RESTORE_SCOPES[number];

function fileScope(file: string): Exclude<RestoreScope, 'all'> {
  return file === 'memory.db' ? 'memory' : file.startsWith('plugin-data/') ? 'plugins' : 'config';
}

function previewChanges(dataDir: string, files: string[], manifest: BackupArchiveManifest) {
  const totals = { added: 0, changed: 0, same: 0, removed: 0, unchecked: 0 };
  const items: Array<{ path: string; status: keyof typeof totals; scope: RestoreScope }> = [];
  const pending = new Set(files);
  let budget = 64 * 1024 * 1024;
  let visited = 0;
  const record = (file: string, status: keyof typeof totals) => {
    totals[status]++;
    if (status !== 'same' && items.length < 300) items.push({ path: file, status, scope: fileScope(file) });
  };
  const visit = (prefix: string): void => {
    for (const entry of fs.readdirSync(path.join(dataDir, prefix), { withFileTypes: true })) {
      if (++visited > MAX_ARCHIVE_FILES * 2) throw new Error('当前数据文件过多，无法安全预览');
      const file = prefix + entry.name;
      if (!prefix && file !== 'memory.db' && file !== 'plugin-data' && !file.endsWith('.json')) continue;
      if (shouldSkipRestorePath(file) || file === 'plugin-data/ext-maintenance/backups') continue;
      const full = resolveWithin(dataDir, file);
      const stat = assertNoSymlink(full, '当前数据');
      if (stat.isDirectory() && (file === 'plugin-data' || prefix)) { visit(`${file}/`); continue; }
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('当前数据包含不支持的文件');
      if (!pending.delete(file)) { record(file, 'removed'); continue; }
      // 运行中的数据库可能另有 WAL；不以主文件哈希宣称相同。
      if (file === 'memory.db' || stat.size > budget) { record(file, 'unchecked'); continue; }
      budget -= stat.size;
      record(file, sha256Hex(fs.readFileSync(full)) === manifest.checksums[file] ? 'same' : 'changed');
    }
  };
  visit('');
  for (const file of pending) record(file, 'added');
  return { totals, items };
}

// 增量包故意没有 manifest.json，旧版恢复也不能将其误认成完整备份。
const DELTA_INDEX = 'incremental-index';
const PAIR_MAGIC = 'KSH-PAIR-1:';
function checkedBase(entries: TarEntry[], version: string, current: BackupBuild, mode: CheckMode) {
  const index = entries.find(entry => entry.name === 'manifest.json');
  if (!index) throw new Error('增量需要完整基准备份');
  const manifest = parseBackupManifest(index.data);
  checkBuild(manifest, version, current, mode);
  if (manifest.redacted || !manifest.checksums['memory.db'] || Object.keys(manifest.checksums).length !== entries.length - 1) throw new Error('基准无效或已脱敏');
  for (const entry of entries) {
    if (entry !== index && manifest.checksums[entry.name] !== sha256Hex(entry.data)) throw new Error('基准 SHA-256 校验失败');
  }
  checkCoverage(manifest, entries.filter(entry => entry !== index));
  return manifest;
}

function unpackRestore(archive: Buffer, version: string, current: BackupBuild, mode: CheckMode) {
  if (archive.subarray(0, PAIR_MAGIC.length).toString() !== PAIR_MAGIC) {
    const entries = parseTarGzEntries(archive);
    if (entries.some(e => e.name === DELTA_INDEX)) throw new Error('增量包必须与原始全量备份一起上传');
    return { entries, incremental: false };
  }
  const offset = PAIR_MAGIC.length + 4;
  const split = offset + archive.readUInt32BE(PAIR_MAGIC.length);
  if (split <= offset || split >= archive.length) throw new Error('增量文件组合无效');
  const parts = [archive.subarray(offset, split), archive.subarray(split)];
  const budget = { bytes: MAX_ARCHIVE_UNCOMPRESSED_BYTES, files: MAX_ARCHIVE_FILES };
  const first = parseTarGzEntries(parts[0]!, budget);
  const second = parseTarGzEntries(parts[1]!, budget);
  const deltaFirst = first.some(e => e.name === DELTA_INDEX);
  const [base, delta] = deltaFirst ? [second, first] as const : [first, second] as const;
  const index = delta.find(e => e.name === DELTA_INDEX);
  if (!index) throw new Error('缺少增量索引');
  const metadata: unknown = JSON.parse(index.data.toString('utf8'));
  if (!isPlainRecord(metadata) || metadata.version !== 1 || metadata.base !== sha256Hex(parts[deltaFirst ? 1 : 0]!)) throw new Error('增量与基准备份不匹配');
  const original = checkedBase(base, version, current, mode);
  if (!isPlainRecord(metadata.target)) throw new Error('增量缺少目标清单');
  const manifestData = Buffer.from(JSON.stringify(metadata.target));
  const manifest = parseBackupManifest(manifestData);
  const removed = Object.keys(original.checksums).filter(file => !manifest.checksums[file]).sort();
  if (JSON.stringify(metadata.removed) !== JSON.stringify(removed)) throw new Error('增量删除清单不一致');
  if (original.kenshioVersion !== manifest.kenshioVersion || manifest.redacted) throw new Error('增量版本或脱敏状态不匹配');
  const entries = delta.filter(e => e !== index);
  if (entries.some(e => e.name === 'manifest.json' || original.checksums[e.name] === manifest.checksums[e.name])) throw new Error('增量条目无效');
  for (const entry of base) {
    if (entry.name !== 'manifest.json' && original.checksums[entry.name] === manifest.checksums[entry.name]) entries.push(entry);
  }
  entries.push({ name: 'manifest.json', data: manifestData });
  return { entries, incremental: true, baseLedger: { manifest: original, data: base.find(entry => entry.name === 'memory.db')!.data } };
}

function validateRestoreArchive(archive: Buffer, version: string, current: BackupBuild, mode: CheckMode) {
  if (archive.length > MAX_ARCHIVE_UNCOMPRESSED_BYTES) throw new Error('归档过大');
  const { entries, incremental, baseLedger } = unpackRestore(archive, version, current, mode);
  const manifestEntries = entries.filter((entry) => entry.name === 'manifest.json');
  if (manifestEntries.length !== 1) throw new Error('备份必须且只能包含一个 manifest.json');
  const manifest = parseBackupManifest(manifestEntries[0]!.data);
  const compatibility = checkBuild(manifest, version, current, mode);
  if (!manifest.redacted && entries.some(entry => entry.name.endsWith('.json') && entry.data.includes(REDACTED))) {
    throw new Error('拒绝恢复未标记的脱敏占位符');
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
  checkCoverage(manifest, entryByName.values());
  return { entryByName, manifest, incremental, compatibility, baseLedger };
}

function stageCheckedArchive(stagingDir: string, { entryByName, manifest, baseLedger }: ReturnType<typeof validateRestoreArchive>, mediaRoot?: string) {
  const files: string[] = [];
  const skippedFiles: string[] = [];
  for (const entry of entryByName.values()) {
    if (shouldSkipRestorePath(entry.name)) {
      skippedFiles.push(entry.name);
      continue;
    }
    const target = resolveWithin(stagingDir, entry.name);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    if (entry.name === 'memory.db' && baseLedger?.manifest.formatVersion === 2 && baseLedger.data !== entry.data) {
      // The delta replaces memory.db. Inspect the discarded base too, using
      // only this new staging inode, before publishing a staging manifest.
      const fd = fs.openSync(target, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, baseLedger.data);
        verifySqliteIntegrity(target, baseLedger.manifest);
        fs.ftruncateSync(fd, 0);
        if (fs.writeSync(fd, entry.data, 0, entry.data.length, 0) !== entry.data.length) throw new Error('暂存账本写入不完整');
      } finally { fs.closeSync(fd); }
    } else {
      if (entry.name === 'memory.db' && baseLedger && !isDeepStrictEqual(baseLedger.manifest.sqlitePluginVersions, manifest.sqlitePluginVersions)) {
        throw new BackupMismatch('相同账本的插件表版本标记不一致');
      }
      fs.writeFileSync(target, entry.data, { mode: 0o600, flag: 'wx' });
    }
    files.push(entry.name);
  }
  fs.mkdirSync(path.join(stagingDir, 'plugin-data'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(stagingDir, 'manifest.json'),
    Buffer.from(JSON.stringify(manifest)),
    { mode: 0o600, flag: 'wx' },
  );

  const sqliteFiles = files.filter((name) => name.toLowerCase().endsWith('.db'));
  let media: ReturnType<typeof checkBackupMedia>;
  for (const relativePath of sqliteFiles) {
    const ledger = relativePath === 'memory.db';
    const report = verifySqliteIntegrity(resolveWithin(stagingDir, relativePath), ledger ? manifest : undefined, mediaRoot);
    if (ledger) media = report;
  }
  return { files, skippedFiles, sqliteFiles, media };
}

export function preCheckRestore(options: RestorePrecheckOptions, slot?: BackupEntry): RestorePrecheckResult {
  const dataDir = path.resolve(options.dataDir);
  if (!fs.existsSync(dataDir) || !fs.statSync(dataDir).isDirectory()) {
    throw new Error('data 目录不存在或不是目录');
  }
  const archivePath = path.resolve(options.archivePath);
  const archiveStat = assertNoSymlink(archivePath, '上传的备份文件');
  if (!archiveStat.isFile() || archiveStat.nlink !== 1) throw new Error('上传的备份不是独立普通文件');
  if (archiveStat.size > MAX_ARCHIVE_UNCOMPRESSED_BYTES) throw new Error('归档过大');
  const archive = slot ? readSlot(archivePath, slot) : fs.readFileSync(archivePath);
  const version = readKenshioVersion(path.dirname(dataDir));
  const checked = validateRestoreArchive(archive, version, localBuild(options.ctx, version), options.ctx ? 'online' : 'offline');
  if (slot && checked.manifest.redacted !== slot.redacted) throw new Error('归档脱敏状态与槽位不符');
  const { entryByName, manifest, incremental } = checked;
  const realDataDir = fs.realpathSync(dataDir);
  const diff = previewChanges(realDataDir, [...entryByName.keys()].filter(file => !shouldSkipRestorePath(file)), manifest);
  const stagingDir = fs.mkdtempSync(path.join(realDataDir, `${RESTORE_STAGING_PREFIX}${Date.now()}-`));
  fs.chmodSync(stagingDir, 0o700);
  const { files, skippedFiles, sqliteFiles } = stageCheckedArchive(stagingDir, checked);
  return { ok: true, compatibility: checked.compatibility, stagingDir, manifest, diff, incremental, files, skippedFiles, sqliteFiles };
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

function verifyStagedRestore(stagingDir: string, version: string, current: BackupBuild, mode: CheckMode): StagedRestore {
  const manifestPath = path.join(stagingDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) throw new Error('staging 缺少 manifest.json');
  assertNoSymlink(manifestPath, 'staging/manifest.json');
  const manifest = parseBackupManifest(fs.readFileSync(manifestPath));
  const compatibility = checkBuild(manifest, version, current, mode);
  const staged = collectStagedFiles(stagingDir).filter((name) => name !== 'manifest.json');
  const stagedSet = new Set(staged);
  const skippedFiles: string[] = [];
  let samples: Buffer | undefined;

  for (const relativePath of staged) {
    assertAllowedRestorePath(relativePath);
    if (shouldSkipRestorePath(relativePath)) {
      throw new Error(`staging 不应包含排除文件：${relativePath}`);
    }
    const expected = manifest.checksums[relativePath];
    if (!expected) throw new Error(`staging 包含清单未登记的文件：${relativePath}`);
    const data = fs.readFileSync(resolveWithin(stagingDir, relativePath));
    if (relativePath === SAMPLES_FILE) samples = data;
    if (!manifest.redacted && relativePath.endsWith('.json') && data.includes(REDACTED)) throw new Error('拒绝恢复脱敏占位符');
    const actual = sha256Hex(data);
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
  checkCoverage(manifest, staged.map(name => ({ name, data: name === SAMPLES_FILE ? samples : undefined })));
  verifySqliteIntegrity(resolveWithin(stagingDir, 'memory.db'), manifest);
  return { manifest, compatibility, files: staged, skippedFiles };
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
  const { scope } = options;
  if (!RESTORE_SCOPES.includes(scope)) throw new Error('恢复范围无效');
  const version = readKenshioVersion(path.dirname(dataDir));
  const stagedRestore = verifyStagedRestore(stagingDir, version, localBuild(options.ctx, version), options.ctx ? 'online' : 'offline');
  if (stagedRestore.manifest.redacted && scope !== 'memory') throw new Error('脱敏备份仅允许恢复记忆库');
  const selected = new Set(stagedRestore.files.filter(file => scope === 'all' || fileScope(file) === scope));
  if (!selected.size) throw new Error('备份未包含所选范围');
  const installMemory = scope === 'all' || scope === 'memory';
  const installPlugins = scope === 'all' || scope === 'plugins';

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
      if (scope !== 'all' && !isRestoreCredentialPath(name) && !selected.has(name)) continue;
      const saved = path.join(rollbackRoot, name);
      if (moveIfExists(path.join(realDataDir, name), saved)) {
        movedLive.push({ original: path.join(realDataDir, name), saved });
        if (isRestoreCredentialPath(name)) clearedCredentials.push(name);
      }
    }

    for (const suffix of installMemory ? ['', '-wal', '-shm'] : []) {
      const name = `memory.db${suffix}`;
      const saved = path.join(rollbackDatabase, name);
      if (moveIfExists(path.join(realDataDir, name), saved)) {
        movedLive.push({ original: path.join(realDataDir, name), saved });
        movedDatabase = true;
      }
    }

    const livePluginData = path.join(realDataDir, 'plugin-data');
    if (installPlugins && moveIfExists(livePluginData, rollbackPluginData)) {
      movedLive.push({ original: livePluginData, saved: rollbackPluginData });
    }

    const install = (relativePath: string): void => {
      const source = resolveWithin(stagingDir, relativePath);
      const destination = resolveWithin(realDataDir, relativePath);
      if (!moveIfExists(source, destination)) throw new Error(`staging 缺少待安装文件：${relativePath}`);
      installed.push(destination);
    };

    for (const relativePath of selected) {
      if (relativePath === 'memory.db' || relativePath.startsWith('plugin-data/')) continue;
      install(relativePath);
    }
    if (installMemory) install('memory.db');

    if (installPlugins) {
      const stagedPluginData = path.join(stagingDir, 'plugin-data');
      if (!fs.existsSync(stagedPluginData)) throw new Error('staging 缺少 plugin-data');
      if (!moveIfExists(stagedPluginData, livePluginData)) throw new Error('无法切换 plugin-data');
      installed.push(livePluginData);

      for (const relativePath of [...RESTORE_MAINTENANCE_FILES, 'plugin-data/ext-maintenance/backups']) {
        const saved = path.join(rollbackPluginData, relativePath.slice('plugin-data/'.length));
        if (!fs.existsSync(saved)) continue;
        copyRestoreTree(saved, resolveWithin(realDataDir, relativePath));
        preservedFiles.push(relativePath);
      }
    }

    options.scheduleRestart?.('restore-applied');
    return {
      ok: true,
      compatibility: stagedRestore.compatibility,
      stagingDir,
      rollbackDir,
      appliedFiles: selected.size,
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
  build?: BackupBuild;
  slot: number;
  sha256: string;
  redacted: boolean;
  file: string;
  createdAt: string;
  size: number;
  filesCount: number;
  drill?: BackupDrill;
}

interface BackupDrill {
  checkedAt: string;
  passed: boolean;
  mtimeMs?: number;
  ctimeMs?: number;
  media?: ReturnType<typeof checkBackupMedia>;
}

function validDrill(value: unknown): boolean {
  if (value === undefined) return true; // 原有槽位没有演练记录，不能当作已验证。
  if (!isPlainRecord(value) || typeof value.passed !== 'boolean' || typeof value.checkedAt !== 'string'
    || !Number.isFinite(Date.parse(value.checkedAt))) return false;
  if (value.passed && (!Number.isFinite(value.mtimeMs) || !Number.isFinite(value.ctimeMs))) return false;
  const media = value.media;
  return media === undefined || (isPlainRecord(media) && typeof media.limited === 'boolean'
    && ['matched', 'missing', 'mismatch', 'unchecked'].every(key => Number.isSafeInteger(media[key]) && Number(media[key]) >= 0));
}

function readSlot(file: string, entry: BackupEntry): Buffer {
  const stat = assertNoSymlink(file, '备份');
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== entry.size || stat.size > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
    throw new Error('备份不是有效的独立文件');
  }
  const archive = fs.readFileSync(file);
  if (sha256Hex(archive) !== entry.sha256) throw new Error('归档与槽位清单不匹配');
  return archive;
}

// 新面板按列表中的归档摘要操作。旧客户端不带条件时仍可使用单调递增的文件编号。
function slotConflict(expected: string | string[] | undefined, record?: BackupEntry): boolean {
  return expected !== undefined && (!record || expected !== `"${record.sha256}"`);
}
const SLOT_CHANGED = '备份已轮换或与列表不符，请刷新后重新选择。';

interface BackupManifest {
  nextSlot: number;
  items: BackupEntry[];
}

const BACKUP_STATE_FILE = 'backup-state.json'; // lastAutoDay 持久化，插件重载/重启后同一分钟不重复自动备份
const BACKUP_FILE_RE = /^backup-slot-\d+\.tar\.gz$/;
const BACKUP_TICK_MS = 30_000;
const CLEANUP_DAY_MS = 86_400_000;
const CLEANUP_LOG_RETENTION_DAYS = 14;
const CLEANUP_TRACE_RETENTION_DAYS = 30;
const CLEANUP_TRACE_BATCH = 1000;
const CLEANUP_JSONL_LOG_RE = /^kenshio-(\d{4})-(\d{2})-(\d{2})(?:\.\d+)?\.jsonl$/;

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

function setup(ctx: Context, config: Record<string, unknown> = {}): void {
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
  const totp = ctx.webui.totpState;
  if (!totp) throw new Error('WebUI 2FA 服务不可用');
  // 轮换、清理和删除仅限本版本目录，其他版本的索引和归档保持原样。
  let versionDir: string | undefined;
  const slotsDir = () => {
    const version = readKenshioVersion(rootDir);
    versionDir ??= path.join(backupsDir, version);
    if (path.basename(versionDir) !== version) throw new Error('应用版本已变更，请重启后备份');
    for (const dir of [path.dirname(pluginDir), pluginDir, backupsDir, versionDir]) {
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw new Error('备份目录不安全');
    }
    return versionDir;
  };
  const manifestPath = () => path.join(slotsDir(), 'manifest.json');
  const statePath = path.join(pluginDir, BACKUP_STATE_FILE);

  if (!assertNoSymlink(path.dirname(pluginDir), '插件数据').isDirectory() || !assertNoSymlink(pluginDir, '维护数据').isDirectory()) {
    throw new Error('维护数据目录无效');
  }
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
  let stopped = false;
  const work = updateWork(ctx, () => !stopped && !backupRunning && !autoBackupRunning && !restoreApplying);
  let settled: Promise<void> | undefined;
  let lastFailure = false;
  const cache = ctx.storage.cache(name);

  const checkCache = () => {
    if (path.resolve(cache.dir) !== path.resolve(dataDir, 'cache', name)
      || !assertNoSymlink(path.dirname(cache.dir), '缓存').isDirectory() || !assertNoSymlink(cache.dir, '缓存').isDirectory()) {
      throw new Error('备份缓存目录不安全');
    }
  };

  // 演练目录不在恢复入口认可的 staging 范围内。只移除本次创建的临时树，
  // 文件交给缓存服务处理，目录必须已经为空，绝不跟随符号链接。
  const clearDrill = (dir: string): void => {
    if (!assertNoSymlink(dir, '演练目录').isDirectory()) throw new Error('演练目录已变化');
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) clearDrill(child);
      else if (entry.isFile()) cache.removeFile(path.relative(cache.dir, child));
    }
    fs.rmdirSync(dir);
  };

  const rehearse = (archive: Buffer, record?: BackupEntry, inspectMedia = false) => {
    const version = readKenshioVersion(rootDir);
    const current = localBuild(ctx, version);
    const mode = record ? 'drill' : 'online'; // 组合增量演练不得降级到仅检查完整性。
    const checked = validateRestoreArchive(archive, version, current, mode);
    if (record && (checked.incremental || checked.manifest.redacted !== record.redacted || checked.entryByName.size + 1 !== record.filesCount)) {
      throw new Error('归档与槽位信息不一致');
    }
    checkCache();
    const dir = fs.mkdtempSync(path.join(cache.dir, 'drill-'));
    try {
      const { media } = stageCheckedArchive(dir, checked, inspectMedia ? dataDir : undefined);
      verifyStagedRestore(dir, version, current, mode);
      if (record) record.build = checked.manifest.build;
      return { media, compatibility: checked.compatibility };
    } finally {
      clearDrill(dir);
    }
  };

  /**
   * 通过 cache.removeFile 删除已移到 cache 的文件。
   * 插件编码红线禁止直接 fs.rm* / fs.unlink*；先 rename 到插件 cache 再由核心代删。
   */
  const discardPath = (fullPath: string): void => {
    if (!fs.existsSync(fullPath)) return;
    checkCache();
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

  // security-totp.json remains the persisted source of truth. Core owns the active store.
  const isTotpOn = (): boolean => totp.enabled;
  const totpSnapshot = () => totp.snapshot;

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

  const walkDataDir = (dir: string, add: (full: string, relative: string) => void): void => {
    if (!fs.existsSync(dir) || path.resolve(dir) === path.resolve(backupsDir)) return;
    if (!assertNoSymlink(dir, '插件数据').isDirectory()) throw new Error('插件数据不是目录');

    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = path.relative(dataDir, fullPath).replace(/\\/g, '/');
      if (isSensitiveRel(relativePath)) continue;
      if (entry.name.includes('\\') || entry.isSymbolicLink()) throw new Error('插件数据包含不安全路径');

      if (entry.isDirectory()) {
        walkDataDir(fullPath, add);
      } else if (entry.isFile()) {
        add(fullPath, relativePath);
      } else throw new Error('插件数据含特殊文件');
    }
  };

  const maxKeepOf = (): number => Number.isSafeInteger(config.maxBackupKeep) ? Math.max(1, Number(config.maxBackupKeep)) : 7;
  const loadManifest = (): BackupManifest => {
    const file = manifestPath();
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return { nextSlot: 0, items: [] };
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('备份槽位清单不安全');
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isPlainRecord(raw) || !Number.isSafeInteger(raw.nextSlot) || Number(raw.nextSlot) < 0 ||
      !Array.isArray(raw.items) || !raw.items.every(item => isPlainRecord(item) &&
        Number.isSafeInteger(item.slot) && Number(item.slot) >= 0 && item.file === `backup-slot-${item.slot}.tar.gz` &&
        typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256) && typeof item.redacted === 'boolean' &&
        typeof item.createdAt === 'string' && Number.isFinite(Date.parse(item.createdAt)) &&
        Number.isSafeInteger(item.size) && Number(item.size) > 0 && Number.isSafeInteger(item.filesCount) && Number(item.filesCount) >= 2 && validDrill(item.drill))
      || new Set(raw.items.map(item => item.slot)).size !== raw.items.length) {
      throw new Error('备份槽位清单无效，拒绝替换');
    }
    for (const item of raw.items) if (item.build !== undefined) item.build = parseBuild(item.build);
    return { nextSlot: Number(raw.nextSlot), items: raw.items };
  };

  /** 删除备份文件（先移到插件 cache，再由核心 removeFile 代删，避免直接 fs.rm*）。 */
  const removeBackupFile = (file: string): boolean => {
    const target = path.resolve(slotsDir(), file);
    if (!BACKUP_FILE_RE.test(file) || path.dirname(target) !== path.resolve(slotsDir())) return false;
    if (!fs.existsSync(target)) return false;
    discardPath(target);
    return true;
  };

  const drillState = (item: BackupEntry) => {
    try {
      const stat = assertNoSymlink(path.join(slotsDir(), item.file), '备份');
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== item.size) return 'changed';
      if (!item.drill) return 'unchecked';
      if (!item.drill.passed) return 'failed';
      return stat.mtimeMs === item.drill.mtimeMs && stat.ctimeMs === item.drill.ctimeMs ? 'passed' : 'changed';
    } catch { return 'changed'; }
  };

  const recheckSlot = (record: BackupEntry) => {
    const file = path.join(slotsDir(), record.file);
    const before = assertNoSymlink(file, '备份');
    const { compatibility } = rehearse(readSlot(file, record), record);
    const { mtimeMs, ctimeMs, ino, dev } = assertNoSymlink(file, '备份');
    if (before.ino !== ino || before.dev !== dev || before.mtimeMs !== mtimeMs || before.ctimeMs !== ctimeMs) {
      throw new Error('演练期间备份已变化');
    }
    record.drill = { checkedAt: new Date().toISOString(), passed: true, mtimeMs, ctimeMs, media: record.drill?.media };
    return compatibility;
  };

  const runBackup = async (redact = false, base?: BackupEntry) => {
    if (work.draining()) return { ok: false, code: 'busy' as const, error: '更新排空中，暂不启动备份。' };
    // 单飞：手动与自动备份共用一个锁；重复请求走 409，不共享半成品归档。
    if (stopped || backupRunning || restoreApplying) {
      return {
        ok: false,
        code: 'busy' as const,
        error: restoreApplying ? '恢复任务正在执行，请稍后再试。' : '已有备份任务正在执行，请稍后再试。',
      };
    }
    backupRunning = true;
    const completed = work.begin();
    let finish!: () => void;
    settled = new Promise<void>(resolve => { finish = resolve; });
    try {
      const manifest = loadManifest();
      const originals = manifest.items;
      const maxKeep = maxKeepOf();
      if (redact && maxKeep === 1 && originals.some(item => !item.redacted)) {
        return { ok: false, code: 'busy' as const, error: '只保留一份时，不能用仅可恢复记忆的脱敏包替换全量基准。' };
      }
      checkCache();
      try {
        ctx.storage.db.pragma?.('wal_checkpoint(PASSIVE)');
      } catch {
        try {
          ctx.storage.db.exec?.('PRAGMA wal_checkpoint(PASSIVE)');
        } catch {
          // 无 pragma/exec 的实现直接跳过 checkpoint
        }
      }

      const scratch = fs.mkdtempSync(path.join(cache.dir, 'snapshot-'));
      let databaseBuffer: Buffer;
      let sqlitePluginVersions: Record<string, number>;
      try {
        const snapshot = path.join(scratch, 'memory-snapshot.db');
        await ctx.storage.db.backup(snapshot);
        if (stopped) throw new Error('已停止备份');
        const stat = assertNoSymlink(snapshot, '数据库快照');
        if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > MAX_ARCHIVE_UNCOMPRESSED_BYTES) throw new Error('数据库快照无效');
        databaseBuffer = fs.readFileSync(snapshot);
        sqlitePluginVersions = snapshotVersions(snapshot);
      } finally {
        clearDrill(scratch);
      }

      const files: Array<{ name: string; data: Buffer }> = [{ name: 'memory.db', data: databaseBuffer }];
      let remaining = MAX_ARCHIVE_UNCOMPRESSED_BYTES - databaseBuffer.length;
      const secretKeys = redact ? new Set([...schemaSecretKeys().values()].flatMap(keys => [...keys])) : undefined;
      const addFile = (full: string, relative: string) => {
        const stat = assertNoSymlink(full, '备份内容');
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('备份内容不是独立文件');
        if (stat.size > remaining || files.length >= MAX_ARCHIVE_FILES - 1) throw new Error('备份超限');
        let data = fs.readFileSync(full);
        if (relative.endsWith('.json') && (secretKeys || !relative.includes('/'))) {
          const json: unknown = JSON.parse(data.toString('utf8'));
          if (secretKeys) data = Buffer.from(JSON.stringify(redactBySecretKeys(json, secretKeys)));
        }
        remaining -= data.length;
        if (remaining < 0) throw new Error('备份超限');
        files.push({ name: relative, data });
      };

      // data/ 根目录下的 JSON 配置（system.json / plugin-configs.json / ...）
      if (fs.existsSync(dataDir)) {
        for (const entry of fs.readdirSync(dataDir, { withFileTypes: true })) {
          if (!entry.name.endsWith('.json') || isSensitiveRel(entry.name)) continue;
          addFile(path.join(dataDir, entry.name), entry.name);
        }
      }

      walkDataDir(path.join(dataDir, 'plugin-data'), addFile);

      const archiveManifest = { ...createBackupArchiveManifest(files, readKenshioVersion(rootDir), undefined, ctx), redacted: redact, sqlitePluginVersions };
      if (path.basename(slotsDir()) !== archiveManifest.kenshioVersion) throw new Error('应用版本已变更，请重启后备份');
      if (base) {
        const source = path.join(slotsDir(), base.file);
        const raw = readSlot(source, base);
        if (drillState(base) !== 'passed') rehearse(raw, base);
        const entries = parseTarGzEntries(raw);
        const original = checkedBase(entries, archiveManifest.kenshioVersion, archiveManifest.build!, 'online');
        const changed = files.filter(file => original.checksums[file.name] !== archiveManifest.checksums[file.name]);
        const removed = Object.keys(original.checksums).filter(file => !archiveManifest.checksums[file]).sort();
        changed.push({ name: DELTA_INDEX, data: Buffer.from(JSON.stringify({ version: 1, base: base.sha256, removed, target: archiveManifest })) });
        const length = [...entries, ...changed].reduce((sum, item) => sum + 512 + Math.ceil(item.data.length / 512) * 512, 2048);
        if (length > MAX_ARCHIVE_UNCOMPRESSED_BYTES || entries.length + changed.length > MAX_ARCHIVE_FILES) throw new Error('组合归档超限');
        const delta = createTarGz(changed);
        if (raw.length + delta.length + PAIR_MAGIC.length + 4 > MAX_ARCHIVE_UNCOMPRESSED_BYTES) throw new Error('组合归档超限');
        const header = Buffer.alloc(PAIR_MAGIC.length + 4);
        header.write(PAIR_MAGIC);
        header.writeUInt32BE(raw.length, PAIR_MAGIC.length);
        rehearse(Buffer.concat([header, raw, delta]));
        return { ok: true, delta };
      }
      // 恢复插件目录会复制本机备份，文件戳变化不代表原始全量已失效。
      // 未找到仍通过的全量时，必须先复核登记的基准，不能让脱敏包将其挤走。
      // 版本服务暂不可用时，新包仅可人工核对，不能让它挤走最后一份有构建标识的全量。
      const current = archiveManifest.build!;
      const passed = originals.filter(item => !item.redacted && drillState(item) === 'passed');
      const identified = passed.find(item => hasIdentity(item.build));
      if (maxKeep === 1 && identified && !hasIdentity(current)) {
        return { ok: false, code: 'busy' as const, error: '构建身份未知，未替换唯一有构建标识的全量包。请先另存原件或增加保留份数。' };
      }
      let full: BackupEntry | undefined = passed.find(item => compareBuild(item.build, current).state === 'matched') ?? identified ?? passed[0];
      if (redact && !full) {
        full = originals.find(item => !item.redacted);
        if (full) {
          try { recheckSlot(full); }
          catch { return { ok: false, code: 'busy' as const, error: '无法复核全量基准，未轮换已有备份。请先校验或创建未脱敏全量包。' }; }
        }
      }
      files.push({
        name: 'manifest.json',
        data: Buffer.from(JSON.stringify(archiveManifest, null, 2)),
      });
      const archive = createTarGz(files);
      // 写到尚未发布的空闲编号，再原子切换索引。即使只保留一份，
      // 索引写失败也不会让原索引指向新内容。所有读取入口只认已提交索引。
      const dir = slotsDir();
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const occupied = new Set([...fs.readdirSync(dir), ...manifest.items.map(item => item.file)]);
      let slot = originals.reduce((next, item) => Math.max(next, item.slot + 1), manifest.nextSlot);
      while (Number.isSafeInteger(slot) && occupied.has(`backup-slot-${slot}.tar.gz`)) slot++;
      if (!Number.isSafeInteger(slot + 1)) throw new Error('备份编号超限');
      const file = `backup-slot-${slot}.tar.gz`;
      const entry: BackupEntry = {
        slot,
        sha256: sha256Hex(archive),
        redacted: redact,
        file,
        createdAt: new Date().toISOString(),
        size: archive.length,
        filesCount: files.length,
      };

      const target = path.join(dir, file);
      try {
        fs.writeFileSync(target, archive, { mode: 0o600, flag: 'wx', flush: true });
        const { media } = rehearse(readSlot(target, entry), entry, true);
        const { mtimeMs, ctimeMs } = assertNoSymlink(target, '备份');
        entry.drill = { checkedAt: new Date().toISOString(), passed: true, mtimeMs, ctimeMs, media };
        // 有多个槽位时，先保留最近通过演练的全量包，不让脱敏或损坏的包挤走它。
        const previous = full ?? originals.find(item => !item.redacted && drillState(item) === 'unchecked')
          ?? originals.find(item => drillState(item) === 'passed');
        const keep = manifest.items.slice(0, maxKeep - 1);
        if (previous && keep.length && !keep.includes(previous)) keep[keep.length - 1] = previous;
        manifest.items = [entry, ...keep];
        manifest.nextSlot = slot + 1;
        writeJson(manifestPath(), manifest);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          try { discardPath(target); } catch { /* 仅未索引的文件留待下次清理 */ }
        }
        throw error;
      }
      lastFailure = false;
      for (const old of originals) {
        if (manifest.items.includes(old)) continue;
        try { removeBackupFile(old.file); } catch { log.warn('备份已验证，旧槽位未能清理'); }
      }
      return { ok: true, backup: entry, backups: manifest.items };
    } catch (error) {
      if (!base) lastFailure = true;
      if (error instanceof BackupMismatch) return { ok: false, code: 'busy' as const, error: error.message };
      log.error('备份或只读演练失败，请检查备份目录、可用空间与数据完整性。');
      return { ok: false, code: 'failed' as const, error: '备份或只读演练失败，未轮换已有备份。请检查可用空间和数据完整性。' };
    } finally {
      backupRunning = false;
      finish();
      completed();
    }
  };

  // 自动备份：持久化 lastAutoDay（重载不重复）+ 同一时区日键下错过窗口则补跑一次。
  let lastAutoDay = String(readJson<{ lastAutoDay?: unknown }>(statePath, {}).lastAutoDay ?? '');

  const autoTime = () => typeof config.autoBackupCron === 'string'
    ? config.autoBackupCron.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/) : null;
  ctx.effect(() => {
    const timer = setInterval(() => {
      const match = autoTime();
      if (!match || stopped) return;
      const hour = Number(match[1]);
      const minute = Number(match[2]);

      const { hhmm, day } = zonedParts(new Date());
      if (day === lastAutoDay) return;
      if (Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)) < hour * 60 + minute) return;
      if (autoBackupRunning || work.draining()) return;

      autoBackupRunning = true;
      const completed = work.begin();
      void (async () => {
        try {
          const result = await runBackup(false);
          if (stopped) return;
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
          completed();
        }
      })();
    }, BACKUP_TICK_MS);
    return async () => {
      stopped = true;
      clearInterval(timer);
      await settled;
    };
  });

  const verifyCurrentTotpOrRecovery = (rawCode: unknown, rawRecovery: unknown): boolean =>
    totp.verifyCodeOrConsumeRecovery(rawCode, rawRecovery);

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
    if (work.draining()) return sendRouteError(res, 409, '更新排空中，暂不清理。');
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
              const match = CLEANUP_JSONL_LOG_RE.exec(entry.name);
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
        details.traces.removedRows = ctx.storage.pruneTurnTraces(
          now - details.traces.retentionDays * CLEANUP_DAY_MS, details.traces.batchLimit,
        );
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
    const baseHash = req?.body?.baseSha256;
    let base: BackupEntry | undefined;
    if (baseHash !== undefined) {
      if (req.body?.redact || typeof baseHash !== 'string' || !/^[a-f0-9]{64}$/.test(baseHash)) return sendRouteError(res, 400, '增量基准无效，不支持脱敏增量');
      base = loadManifest().items.find(item => item.sha256 === baseHash && !item.redacted && BACKUP_FILE_RE.test(item.file));
      if (!base) return sendRouteError(res, 409, '基准已轮换或不可用，请刷新');
    }
    const result = await runBackup(Boolean(req?.body?.redact), base);
    if (!result.ok && result.code === 'busy') return sendRouteError(res, 409, result.error);
    if (!result.ok) return sendRouteError(res, 500, result.error ?? '备份失败，请查看服务端日志。');
    if (result.delta) {
      res.writeHead?.(200, { 'Content-Type': 'application/gzip', 'Cache-Control': 'no-store', 'Content-Disposition': 'attachment; filename="incremental.tar.gz"' });
      res.end?.(result.delta);
      return;
    }
    return result;
  });

  // 查询只看本版本的索引和文件戳，不重新读归档、扫描媒体或触发备份。
  const backupStatus = () => {
    const automatic = Boolean(autoTime());
    const attention: string[] = [];
    let backups: Array<BackupEntry & { state: ReturnType<typeof drillState>; compatibility: ReturnType<typeof compareBuild> }> = [];
    try {
      const current = localBuild(ctx, readKenshioVersion(rootDir));
      backups = loadManifest().items.map(item => ({ ...item, state: drillState(item), compatibility: compareBuild(item.build, current) }));
    } catch {
      attention.push('无法读取当前版本的备份索引。请先检查目录和索引，勿删除原件。');
    }
    const verified = backups.find(item => item.state === 'passed');
    const full = backups.find(item => !item.redacted && item.state === 'passed' && item.compatibility.state === 'matched');
    if (lastFailure) attention.push('上次备份未完成。请检查可用空间与数据完整性，已有备份未轮换。');
    if (backups.some(item => item.state === 'failed' || item.state === 'changed')) {
      attention.push('有备份缺失、变化或校验失败，请重新校验或另做备份。');
    }
    if (backups.length && !full) attention.push('尚无构建标识相同且通过只读演练的未脱敏全量包。请保留原安装、数据和备份。');
    if (automatic && full && Date.now() - Date.parse(full.createdAt) > 36 * 3_600_000) attention.push('最近一次验证通过的全量备份已超过 36 小时，请检查自动备份。');
    const report = verified?.drill?.media;
    const media = report && { matched: report.matched, missing: report.missing, mismatch: report.mismatch, unchecked: report.unchecked, limited: report.limited };
    if (media && (media.mismatch || media.missing)) attention.push('独立公共素材有缺失或内容不符，请核对原件与另存副本。未自动修复或删除。');
    return {
      backups,
      summary: {
        automatic, attention, media,
        lastFullAt: full ? new Date(full.createdAt).toISOString() : undefined,
        coverage: '热备不是宿主快照。包括记忆库、根 JSON 配置和插件数据，不含工作区目录、媒体原件、模型端点、登录会话和两步验证密钥。',
      },
    };
  };

  ctx.webui.registerRoute(name, 'GET', '/backups', () => {
    return {
      ok: true,
      maxBackupKeep: maxKeepOf(),
      ...backupStatus(),
      totpEnabled: isTotpOn(),
      recoveryCodesRemaining: (totpSnapshot().recoveryHashes ?? []).length,
      lastAutoDay,
    };
  });

  ctx.webui.registerRoute(name, 'GET', '/backups/:file', (req, res) => {
    const file = String(req?.params?.file ?? '');
    const target = path.resolve(slotsDir(), file);
    const validName = BACKUP_FILE_RE.test(file) && path.dirname(target) === path.resolve(slotsDir());
    if (!validName) return sendRouteError(res, 400, '无效的备份文件名');
    const record = loadManifest().items.find(item => item.file === file);
    if (slotConflict(req.headers?.['if-match'], record)) return sendRouteError(res, 409, SLOT_CHANGED);
    if (!record) return sendRouteError(res, 400, '备份文件不存在');
    let buffer: Buffer;
    try { buffer = readSlot(target, record); }
    catch { return sendRouteError(res, 409, '备份已变化或不可用，请重新校验'); }
    if (res?.writeHead) {
      res.writeHead?.(200, {
        'Content-Type': 'application/gzip',
        'Cache-Control': 'no-store',
        ETag: `"${record.sha256}"`,
        'Content-Disposition': `attachment; filename="${file}"`,
      });
      res.end?.(buffer);
      return;
    }
    return buffer;
  });

  ctx.webui.registerRoute(name, 'DELETE', '/backups/:file', (req, res) => {
    if (work.draining()) return sendRouteError(res, 409, '更新排空中，暂不删除备份。');
    const file = String(req?.params?.file ?? '');
    const target = path.resolve(slotsDir(), file);
    if (!BACKUP_FILE_RE.test(file) || path.dirname(target) !== path.resolve(slotsDir())) {
      return sendRouteError(res, 400, '无效的备份文件名');
    }
    if (backupRunning || restoreApplying) return sendRouteError(res, 409, '备份或恢复中，请稍后再试');
    const manifest = loadManifest();
    const record = manifest.items.find(item => item.file === file);
    if (slotConflict(req.headers?.['if-match'], record)) return sendRouteError(res, 409, SLOT_CHANGED);
    if (!record) return sendRouteError(res, 404, '备份文件不存在');
    if (fs.existsSync(target) && !assertNoSymlink(target, '备份').isFile()) return sendRouteError(res, 400, '备份文件无效');
    manifest.items = manifest.items.filter((item) => item.file !== file);
    writeJson(manifestPath(), manifest);
    removeBackupFile(file);
    return { ok: true, file, backups: manifest.items };
  });

  ctx.webui.registerRoute(name, 'POST', '/backups/:file/verify', (req, res) => {
    if (work.draining()) return sendRouteError(res, 409, '更新排空中，暂不校验备份。');
    const file = String(req?.params?.file ?? '');
    const target = path.resolve(slotsDir(), file);
    if (!BACKUP_FILE_RE.test(file) || path.dirname(target) !== path.resolve(slotsDir())) {
      return sendRouteError(res, 400, '无效的备份文件名');
    }
    if (backupRunning || restoreApplying) return sendRouteError(res, 409, '备份或恢复中，请稍后再试');
    const manifest = loadManifest();
    const record = manifest.items.find(item => item.file === file);
    if (slotConflict(req.headers?.['if-match'], record)) return sendRouteError(res, 409, SLOT_CHANGED);
    if (!record) return sendRouteError(res, 404, '备份文件不存在');
    try {
      const compatibility = recheckSlot(record);
      writeJson(manifestPath(), manifest);
      return {
        ok: true,
        file,
        entries: record.filesCount,
        bytes: record.size,
        manifestFilesCount: record.filesCount,
        matchesManifest: true,
        compatibility,
        createdAt: record.createdAt,
      };
    } catch (error) {
      if (error instanceof BackupMismatch) return { ok: false, file, error: error.message };
      record.drill = { checkedAt: new Date().toISOString(), passed: false };
      try { writeJson(manifestPath(), manifest); } catch { log.warn('校验结果未能保存'); }
      return { ok: false, file, error: '归档只读演练失败，请检查备份完整性及版本。' };
    }
  });

  ctx.webui.registerRoute(
    name,
    'POST',
    '/restore/precheck',
    (req, res) => {
      if (work.draining()) return sendRouteError(res, 409, '更新排空中，暂不预检恢复。');
      try {
        const uploadPath = String(req?.body?.uploadPath ?? '');
        if (!uploadPath) return sendRouteError(res, 400, '缺少上传的备份归档');
        const contentType = String(req?.headers?.['content-type'] ?? '').toLowerCase();
        let archivePath = uploadPath;
        let slot: BackupEntry | undefined;
        if (contentType.includes('application/json')) {
          const body = JSON.parse(fs.readFileSync(uploadPath, 'utf8')) as unknown;
          if (!isPlainRecord(body)) return sendRouteError(res, 400, '预检请求必须是 JSON 对象');
          const file = typeof body.file === 'string' ? body.file : '';
          const target = path.resolve(slotsDir(), file);
          if (!BACKUP_FILE_RE.test(file) || path.dirname(target) !== path.resolve(slotsDir())) {
            return sendRouteError(res, 400, 'file 必须是现有备份槽位文件名');
          }
          slot = loadManifest().items.find(item => item.file === file);
          if (slotConflict(req.headers?.['if-match'], slot)) return sendRouteError(res, 409, SLOT_CHANGED);
          if (!slot) return sendRouteError(res, 404, '备份文件不存在');
          archivePath = target;
        }
        return preCheckRestore({ ctx, dataDir, archivePath }, slot);
      } catch (error) {
        return sendRouteError(res, 400, errorText(error));
      }
    },
    { streamUpload: true, maxBodyBytes: MAX_ARCHIVE_UNCOMPRESSED_BYTES },
  );

  ctx.webui.registerRoute(name, 'POST', '/restore/apply', (req, res) => {
    if (work.draining()) return sendRouteError(res, 409, '更新排空中，暂不执行恢复。');
    if (restoreApplying) return sendRouteError(res, 409, '已有恢复任务正在执行，请稍后再试');
    if (backupRunning || autoBackupRunning) {
      return sendRouteError(res, 409, '备份任务正在执行，请稍后再恢复');
    }
    const stagingDir = String(req?.body?.stagingDir ?? '');
    if (!stagingDir) return sendRouteError(res, 400, '缺少 stagingDir');
    const scope = req.body?.scope;
    if (!RESTORE_SCOPES.some(value => value === scope)) return sendRouteError(res, 400, '恢复范围无效');
    const lifecycle = ctx.get('lifecycle');
    if (!lifecycle) return sendRouteError(res, 503, 'Lifecycle service unavailable');

    restoreApplying = true;
    let applied = false;
    try {
      const result = applyRestore({
        ctx,
        dataDir,
        stagingDir,
        scope: scope as RestoreScope,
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
      return sendRouteError(res, error instanceof BackupMismatch ? 409 : 500, errorText(error));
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
        safeMode: Boolean(ctx.get('lifecycle')?.safeMode),
      },
      bootState: redactSecrets(readJson(bootStatePath(), null)),
      backup: backupStatus().summary,
      plugins: ctx.get('pluginManager')?.list?.() ?? [],
      endpoints: redactSecrets(readJson(path.join(dataDir, 'endpoints.json'), {})),
      pluginConfigs,
      system: redactSecrets(readJson(path.join(dataDir, 'system.json'), {})),
    };
  });

  ctx.webui.registerRoute(name, 'POST', '/totp/setup', (req) => {
    const current = totpSnapshot();
    const recoveryRemaining = (current.recoveryHashes ?? []).length;
    if (req?.body?.statusOnly) {
      return {
        ok: true,
        enabled: isTotpOn(),
        hasSecret: Boolean(current.secret),
        pending: Boolean(current.pendingSecret),
        recoveryCodesRemaining: recoveryRemaining,
      };
    }

    // 已启用必须先证明持有当前 2FA：6 位动态码或一次性恢复码，防止登录态被直接换绑。
    if (isTotpOn() && !verifyCurrentTotpOrRecovery(req?.body?.code ?? req?.body?.totpCode, req?.body?.recoveryCode)) {
      return {
        ok: false,
        enabled: true,
        error: '已启用 2FA：请先输入当前 6 位动态码或有效恢复码后再轮换密钥',
        recoveryCodesRemaining: (totpSnapshot().recoveryHashes ?? []).length,
      };
    }

    const latest = totpSnapshot();
    const secret = base32Encode(crypto.randomBytes(20));
    if (!totp.save({ ...latest, pendingSecret: secret, secret: latest.secret || secret })) {
      return { ok: false, error: '无法保存 2FA 设置' };
    }
    return {
      ok: true,
      secret,
      otpauthUrl: `otpauth://totp/Kenshio:admin?secret=${secret}&issuer=Kenshio`,
      enabled: isTotpOn(),
      recoveryCodesRemaining: (totpSnapshot().recoveryHashes ?? []).length,
    };
  });

  ctx.webui.registerRoute(name, 'POST', '/totp/verify', (req) => {
    const code = String(req?.body?.code ?? req?.body?.totpCode ?? '').trim();
    if (!/^\d{6}$/.test(code)) return { ok: false, enabled: isTotpOn(), error: '动态验证码无效' };

    const disable =
      req?.body?.action === 'disable' || req?.body?.enable === false || req?.body?.enabled === false;
    const current = totpSnapshot();
    const candidate = disable ? current.secret : (current.pendingSecret || current.secret);
    if (!totp.verifyTotp(code, candidate)) return { ok: false, enabled: isTotpOn(), error: '动态验证码无效' };

    if (disable) {
      if (!totp.save({ secret: current.secret, enabled: false })) {
        return { ok: false, enabled: isTotpOn(), error: '无法保存 2FA 设置' };
      }
      config.enableTotp = false;
      return { ok: true, enabled: false, recoveryCodesRemaining: 0 };
    }

    // 启用成功才生成恢复码：磁盘只留哈希，明文仅在本次响应返回一次。
    const recoveryCodes = generateRecoveryCodes();
    const next = {
      secret: candidate,
      enabled: true,
      recoveryHashes: recoveryCodes.map((value) => hashRecoveryCode(value)),
    };
    if (!totp.save(next)) return { ok: false, enabled: isTotpOn(), error: '无法保存 2FA 设置' };
    config.enableTotp = true;
    return {
      ok: true,
      enabled: true,
      recoveryCodes,
      recoveryCodesRemaining: recoveryCodes.length,
    };
  });
}
