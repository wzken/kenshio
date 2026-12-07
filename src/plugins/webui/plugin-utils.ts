import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pluginIdOfSafeFile } from '../../runtime/plugin-targets.ts';
import { pathToFileURL } from 'node:url';
import type { Context, PluginConfigSchema, PluginManifest } from '../../contracts.ts';
import { isSchemaFieldValueValid, SECRET_PLACEHOLDER } from '../../plugin-kit.ts';
import { pluginConfigNumberError } from '../../plugin-config-number.ts';

export interface CorePluginMeta {
  name: string;
  schema?: PluginConfigSchema;
  enabled?: boolean;
  /** 保存后可在当前进程安全替换的配置；缺省表示需要整机重启。 */
  hotReload?: (config: Record<string, unknown>) => void | Promise<void>;
  getStatus?: () => { status: 'running' | 'disabled' } | { status: 'failed'; error: string };
}

export interface ConfigActivationResult {
  reloaded: boolean;
  requiresRestart: boolean;
  error?: string;
  activationFailed?: boolean;
  restored?: boolean;
}

export class CoreConfigActivationError extends Error {
  readonly restored: boolean;

  constructor(message: string, restored = false) {
    super(message);
    this.restored = restored;
  }
}

export async function disposePluginFiber(fiber: Context['fiber']): Promise<void> {
  let cleanupError: Error | undefined;
  const target = fiber.ctx.fiber;
  const removeExporter = target.ctx.root.logger.exporter({
    export(message) {
      if (message.type !== 'error' || cleanupError) return;
      let owner = message.fiber?.deref();
      while (owner) {
        if (owner === target) {
          const cause: unknown = message.args[0];
          cleanupError = cause instanceof Error ? cause : new Error(String(cause));
          break;
        }
        const parent = owner.parent.fiber;
        if (parent === owner) break;
        owner = parent;
      }
    },
  });
  try {
    await fiber.dispose();
    if (cleanupError) throw cleanupError;
  } finally {
    await removeExporter();
  }
}

export interface DetailedPluginInfo {
  id: string;
  file?: string;
  name: string;
  isCore: boolean;
  enabled: boolean;
  status: 'running' | 'failed' | 'disabled';
  error?: string;
  schema?: PluginConfigSchema;
  config: Record<string, unknown>;
  /**
   * 插件未加载且没有可信的 schema/键名记录：`config` 已被整体隐藏，
   * 前端应展示"先启用/修复插件"的提示，而不是把它当成空配置保存。
   */
  configHidden?: boolean;
  /** 清单与版本信息（`version` / `minCoreVersion` / `author` / `repo`） */
  manifest?: PluginManifest;
}

export interface RawPluginModule {
  name?: string;
  inject?: string[] | { required?: string[]; optional?: string[] } | Record<string, unknown>;
  schema?: PluginConfigSchema;
  apply?: (ctx: Context, config: Record<string, unknown>) => unknown;
  /** 可选清单元信息（与 `plugin.json` 取并集，代码内声明优先） */
  version?: string;
  minCoreVersion?: number;
  author?: string;
  repo?: string;
  description?: string;
}

export interface ManagedUserPlugin {
  file: string;
  id: string;
  name: string;
  /** 由 `plugin.json` 与代码导出合并得到的清单元信息 */
  manifest?: PluginManifest;
  enabled: boolean;
  status: 'running' | 'failed' | 'disabled';
  error?: string;
  schema?: PluginConfigSchema;
  fiber?: Context['fiber'];
  disposalError?: string;
}

export function normalizePluginModule(mod: RawPluginModule, fallbackName: string) {
  if (typeof mod.apply !== 'function') {
    throw new Error(`Plugin "${fallbackName}" must export an apply(ctx, config) function`);
  }
  const rawInject = mod.inject;
  let inject: string[] | Record<string, unknown> | undefined;
  if (Array.isArray(rawInject)) {
    inject = rawInject;
  } else if (rawInject && typeof rawInject === 'object') {
    const obj = rawInject as { required?: unknown; optional?: unknown };
    if (Array.isArray(obj.required) || Array.isArray(obj.optional)) {
      inject = Array.isArray(obj.required)
        ? obj.required.filter((item): item is string => typeof item === 'string')
        : [];
    } else {
      inject = rawInject as Record<string, unknown>;
    }
  }
  return {
    name: mod.name ?? fallbackName,
    inject,
    apply: mod.apply,
  };
}

export function fillSchemaDefaults(
  schema: PluginConfigSchema | undefined,
  saved: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (schema) {
    for (const [key, field] of Object.entries(schema.fields)) {
      const defaultValue = saved && field.type === 'select'
        ? field.legacyDefault ?? field.default
        : field.default;
      if (defaultValue !== undefined) {
        out[key] = structuredClone(defaultValue);
      }
    }
  }
  if (saved) {
    Object.assign(out, saved);
  }
  return out;
}

/** schema 中标了 `secret: true` 的字段名（无 schema 时为空集合）。 */
export function secretFieldKeys(schema: PluginConfigSchema | undefined): Set<string> {
  const keys = new Set<string>();
  if (!schema?.fields) return keys;
  for (const [key, field] of Object.entries(schema.fields)) {
    if ((field as { secret?: boolean }).secret) keys.add(key);
  }
  return keys;
}

/**
 * 持久化兜底：插件加载成功后会把 secret 键名写进 `data/plugin-schemas.json`，
 * 于是重启后插件未加载（被禁用 / 加载失败）时也能按同一份键名脱敏。
 * 这里把 schema 与历史记录里的键名取并集，任何一边认为是 secret 都按 secret 处理。
 */
export function mergeSecretKeys(
  schema: PluginConfigSchema | undefined,
  fallbackKeys?: Iterable<string>,
): Set<string> {
  const secretKeys = secretFieldKeys(schema);
  if (fallbackKeys) {
    for (const key of fallbackKeys) {
      if (typeof key === 'string' && key) secretKeys.add(key);
    }
  }
  return secretKeys;
}

/**
 * 输出用：把 secret 字段的非空值替换为哨兵，避免 API Key / Token 进入浏览器、
 * devtools、反向代理缓存或日志。
 *
 * `fallbackKeys` 是插件未加载（`schema === undefined`）时使用的持久化键名。
 */
export function redactSchemaSecrets(
  schema: PluginConfigSchema | undefined,
  config: Record<string, unknown>,
  fallbackKeys?: Iterable<string>,
): Record<string, unknown> {
  const secretKeys = mergeSecretKeys(schema, fallbackKeys);
  if (secretKeys.size === 0) return config;
  const out: Record<string, unknown> = { ...config };
  for (const key of secretKeys) {
    const value = out[key];
    if (typeof value === 'string' && value !== '') out[key] = SECRET_PLACEHOLDER;
    else if (value !== undefined && value !== null && typeof value !== 'string') out[key] = SECRET_PLACEHOLDER;
  }
  return out;
}

/**
 * 写入用：PUT 载荷里等于哨兵（或缺失）的 secret 字段保留磁盘上的原值，
 * 这样前端无需回传明文即可保存其它字段。
 *
 * `fallbackKeys` 是插件未加载（`schema === undefined`）时使用的持久化键名。
 */
export function mergeSchemaSecrets(
  schema: PluginConfigSchema | undefined,
  incoming: Record<string, unknown>,
  existing: Record<string, unknown> | undefined,
  fallbackKeys?: Iterable<string>,
): Record<string, unknown> {
  const secretKeys = mergeSecretKeys(schema, fallbackKeys);
  if (secretKeys.size === 0) {
    // 即便没有已知 secret 键，也绝不允许把哨兵字面量写进磁盘（可能是前端误回传）。
    return stripSecretPlaceholder(incoming);
  }
  const out: Record<string, unknown> = { ...incoming };
  for (const key of secretKeys) {
    const next = out[key];
    const keepRequested = next === SECRET_PLACEHOLDER || next === undefined;
    if (!keepRequested) continue;
    if (existing && Object.prototype.hasOwnProperty.call(existing, key)) out[key] = existing[key];
    else delete out[key];
  }
  return out;
}

/**
 * 磁盘防线：删掉顶层值恰好是哨兵字面量的字段。任何保存路径都必须在落盘前过这一步，
 * 否则"前端误回传哨兵 + 无 schema/无记录"就会把真密钥写成 `__KENSHIO_KEEP__`。
 */
export function stripSecretPlaceholder(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config };
  for (const key of Object.keys(out)) {
    if (out[key] === SECRET_PLACEHOLDER) delete out[key];
  }
  return out;
}

/**
 * 无 schema 且无持久化键名记录时的保守合并：我们不知道哪些字段是密钥，
 * 于是只接受用户显式输入的值；等于哨兵或缺失的字段沿用磁盘旧值（旧值也没有则删除），
 * 保证"哨兵字面量不落盘、真值不被覆盖"。
 */
export function mergeUnknownSecrets(
  incoming: Record<string, unknown>,
  existing: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...incoming };
  for (const [key, value] of Object.entries(out)) {
    if (value !== SECRET_PLACEHOLDER && value !== undefined) continue;
    if (existing && Object.prototype.hasOwnProperty.call(existing, key)) out[key] = existing[key];
    else delete out[key];
  }
  return stripSecretPlaceholder(out);
}

export function filterConfigBySchema(
  schema: PluginConfigSchema | undefined,
  raw: Record<string, unknown>,
): Record<string, unknown> {
  if (!schema?.fields) return {};
  const allowed = new Set(Object.keys(schema.fields));
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!allowed.has(key)) continue;
    const field = schema.fields[key];
    if (field && !isSchemaFieldValueValid(field, value)) continue;
    out[key] = value;
  }
  return out;
}

export function assertPluginConfigNumberConstraints(schema: PluginConfigSchema | undefined, config: Record<string, unknown>): void {
  if (!schema) return;
  for (const [key, field] of Object.entries(schema.fields)) {
    if (field.type !== 'number' || !Object.hasOwn(config, key)) continue;
    if (field.min === undefined && field.max === undefined && !field.integer) continue;
    const error = pluginConfigNumberError(field, config[key]);
    if (error) throw new Error(`字段「${field.label}」(${key}) ${error}`);
  }
}

/** 只比较标了 `requiresRestart` 的字段；缺失值先按 schema 默认值补齐。 */
export function configChangesRequireRestart(
  schema: PluginConfigSchema | undefined,
  previous: Record<string, unknown> | undefined,
  next: Record<string, unknown> | undefined,
): boolean {
  if (!schema) return false;
  const before = fillSchemaDefaults(schema, previous);
  const after = fillSchemaDefaults(schema, next);
  for (const [key, field] of Object.entries(schema.fields)) {
    if (field.requiresRestart === true && !isDeepStrictEqual(before[key], after[key])) return true;
  }
  return false;
}

/**
 * 目录快照完成标记（F3）：目录快照先完整拷到 `<ts>.partial/`，写入本标记后再 `rename`
 * 成正式目录；列表只认带标记的目录。半拷贝残骸（进程被杀/磁盘满）永远不会被当成可用版本。
 */
export const SNAPSHOT_COMPLETE_MARKER = '.kenshio-snapshot-complete';

/** 请求的快照不存在（客户端错误，HTTP 400；区别于磁盘/权限错误的 500）。 */
export class SnapshotNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotNotFoundError';
  }
}

function isCompleteSnapshotDir(dirPath: string, name: string): boolean {
  if (name.startsWith('.') || name.endsWith('.partial')) return false;
  try {
    return fs.existsSync(path.join(dirPath, SNAPSHOT_COMPLETE_MARKER));
  } catch {
    return false;
  }
}

export function listPluginSnapshots(historyDir: string, safeFile: string): string[] {
  const pluginId = pluginIdOfSafeFile(safeFile);
  const dir = path.join(historyDir, pluginId);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => {
      if (d.isDirectory()) return isCompleteSnapshotDir(path.join(dir, d.name), d.name);
      return (
        d.isFile() &&
        d.name.endsWith('.ts') &&
        !d.name.endsWith('.d.ts') &&
        !d.name.endsWith('.partial')
      );
    })
    .map((d) => (d.isDirectory() ? d.name : d.name.slice(0, -3)))
    .sort()
    .reverse();
}

export function createPluginSnapshot(
  pluginsDir: string,
  historyDir: string,
  safeFile: string,
  srcPath = path.join(pluginsDir, safeFile),
  protectedRevision?: string,
): string {
  if (!fs.existsSync(srcPath)) {
    throw new Error(`Cannot snapshot missing plugin "${safeFile}"`);
  }
  const pluginId = pluginIdOfSafeFile(safeFile);
  const isDir = safeFile.endsWith('/index.ts');
  const baseTs = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(historyDir, pluginId);
  fs.mkdirSync(dir, { recursive: true });
  let ts = baseTs;
  let seq = 1;
  const taken = () =>
    isDir
      ? fs.existsSync(path.join(dir, ts)) || fs.existsSync(path.join(dir, `${ts}.partial`))
      : fs.existsSync(path.join(dir, `${ts}.ts`)) || fs.existsSync(path.join(dir, `${ts}.ts.partial`));
  while (taken()) {
    ts = `${baseTs}-${String(seq++).padStart(3, '0')}`;
  }
  if (isDir) {
    const target = path.join(dir, ts);
    const partialDir = path.join(dir, `${ts}.partial`);
    // 同 ts 的 ".partial" 只可能是上次崩溃的残骸：先清掉再拷，避免新旧文件混合。
    fs.rmSync(partialDir, { recursive: true, force: true });
    fs.mkdirSync(partialDir, { recursive: true });
    try {
      fs.cpSync(path.dirname(srcPath), partialDir, {
        recursive: true,
        dereference: false,
        filter: (src) =>
          !src.includes(`${path.sep}node_modules`) &&
          path.basename(src) !== SNAPSHOT_COMPLETE_MARKER,
      });
      // 完成标记必须在 rename 之前落盘：列表只认它，避免半拷贝目录被当成可用版本。
      fs.writeFileSync(
        path.join(partialDir, SNAPSHOT_COMPLETE_MARKER),
        JSON.stringify({ ts, createdAt: new Date().toISOString() }),
        'utf8',
      );
      fs.renameSync(partialDir, target);
    } catch (err) {
      try { fs.rmSync(partialDir, { recursive: true, force: true }); } catch { /* 清理失败不掩盖原始错误 */ }
      throw err;
    }
  } else {
    const target = path.join(dir, `${ts}.ts`);
    const partialFile = path.join(dir, `${ts}.ts.partial`);
    try {
      fs.copyFileSync(srcPath, partialFile);
      fs.renameSync(partialFile, target);
    } catch (err) {
      try { if (fs.existsSync(partialFile)) fs.unlinkSync(partialFile); } catch { /* ignore */ }
      throw err;
    }
  }
  // 快照保留策略：每个插件只保留最新 10 份，避免长期演进把 data/plugin-history 撑爆
  // （2GB 容器 + 目录插件整目录 cpSync，旧版本累积很快）。
  prunePluginSnapshots(historyDir, safeFile, MAX_PLUGIN_SNAPSHOTS, protectedRevision);
  return ts;
}

/** 每个插件保留的快照份数上限（`restorePluginSnapshot` 只允许在保留集内选择）。 */
export const MAX_PLUGIN_SNAPSHOTS = 10;

/** 删除超出保留份数的旧快照（含崩溃残留的 `.partial`）；失败只忽略，不影响本次快照。 */
function prunePluginSnapshots(historyDir: string, safeFile: string, keep: number, protectedRevision?: string): void {
  if (!Number.isFinite(keep) || keep <= 0) return;
  const pluginId = pluginIdOfSafeFile(safeFile);
  const dir = path.join(historyDir, pluginId);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.partial')) continue;
    try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); } catch { /* ignore */ }
  }
  const snapshots = listPluginSnapshots(historyDir, safeFile);
  for (const stale of snapshots.slice(keep)) {
    if (stale === protectedRevision) continue;
    const asDir = path.join(dir, stale);
    const asFile = path.join(dir, `${stale}.ts`);
    try {
      if (fs.existsSync(asDir)) fs.rmSync(asDir, { recursive: true, force: true });
      else fs.rmSync(asFile, { force: true });
    } catch {
      /* 清理失败不掩盖快照创建结果：旧快照多留一份不影响正确性 */
    }
  }
}

export function restorePluginSnapshot(
  pluginsDir: string,
  historyDir: string,
  safeFile: string,
  ts?: string,
): string {
  const staged = preparePluginSnapshotRestore(pluginsDir, historyDir, safeFile, ts);
  try {
    staged.restore();
    return staged.revision;
  } finally {
    staged.dispose();
  }
}

export function resolvePluginSnapshot(historyDir: string, safeFile: string, ts?: string) {
  const pluginId = pluginIdOfSafeFile(safeFile);
  const dir = path.join(historyDir, pluginId);
  const snaps = listPluginSnapshots(historyDir, safeFile);
  if (snaps.length === 0) {
    throw new SnapshotNotFoundError(`No snapshots available for "${safeFile}"`);
  }
  const targetTs = ts || snaps[0];
  if (!snaps.includes(targetTs)) {
    throw new SnapshotNotFoundError(`Snapshot "${ts}" not found for "${safeFile}"`);
  }
  const entry = safeFile.endsWith('/index.ts') ? path.join(dir, targetTs, 'index.ts') : path.join(dir, `${targetTs}.ts`);
  return { revision: targetTs, entry };
}

export function preparePluginSnapshotRestore(pluginsDir: string, historyDir: string, safeFile: string, ts?: string) {
  const { revision, entry } = resolvePluginSnapshot(historyDir, safeFile, ts);
  const isDir = safeFile.endsWith('/index.ts');
  const target = isDir ? path.dirname(path.join(pluginsDir, safeFile)) : path.join(pluginsDir, safeFile);
  const suffix = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const staging = path.join(pluginsDir, `.${path.basename(target)}.rollback-partial-${suffix}`);
  const dispose = () => {
    try { fs.rmSync(staging, { recursive: isDir, force: true }); } catch { /* ignore cleanup error */ }
  };
  try {
    if (isDir) {
      fs.cpSync(path.dirname(entry), staging, {
        recursive: true,
        dereference: false,
        filter: (src) =>
          path.basename(src) !== SNAPSHOT_COMPLETE_MARKER &&
          !src.includes(`${path.sep}node_modules`),
      });
      if (!fs.statSync(path.join(staging, 'index.ts')).isFile()) throw new Error('Directory snapshot has no index.ts');
    } else {
      fs.copyFileSync(entry, staging);
    }
  } catch (error) {
    dispose();
    throw error;
  }

  return {
    revision,
    dispose,
    restore() {
      const backup = isDir && fs.existsSync(target)
        ? path.join(pluginsDir, `.${path.basename(target)}.rollback-bak-${suffix}`)
        : undefined;
      if (backup) fs.renameSync(target, backup);
      try {
        fs.renameSync(staging, target);
      } catch (error) {
        if (!backup) throw error;
        try {
          fs.renameSync(backup, target);
        } catch (restoreErr) {
          throw new Error(`回滚失败且旧目录恢复失败（备份保留在 ${backup}）：${String(restoreErr)}`, { cause: error });
        }
        throw error;
      }
      if (backup) {
        try { fs.rmSync(backup, { recursive: true, force: true }); } catch { /* ignore cleanup error */ }
      }
    },
  };
}

/**
 * 目录形态插件的加载器：把整个插件目录复制到一个唯一的缓存目录，再从副本的
 * `index.ts` 导入。
 *
 * 为什么不能只对 index.ts 加 `?v=nonce`：Node ESM 里静态导入的子模块会被模块图缓存，
 * 父模块 bust 之后子模块仍是旧实例——改了 `runninghub.ts` 等于没改。复制目录让每个
 * 子模块都是全新文件（新 URL），因此热重载语义与单文件插件一致。
 *
 * 副本同时充当"加载期快照"：加载失败可直接丢弃，不会污染 plugins/ 源目录。
 */
export async function importPluginDirectory(
  pluginsDir: string,
  id: string,
  nonce: number,
  srcDir: string,
): Promise<RawPluginModule> {
  if (!fs.existsSync(path.join(srcDir, 'index.ts'))) {
    throw new Error(`Plugin directory "${id}" has no index.ts`);
  }
  // 暂存副本留在当前包内，确保 #kenshio/sdk 使用根 package.json 的 imports 映射。
  // 以 `.` 开头命名，发现器会忽略它（listPluginTargets 跳过点开头的条目）。
  const cacheRoot = pluginsDir;
  const copyPrefix = `.copy-${id}-`;
  const destDir = path.join(cacheRoot, `${copyPrefix}${Date.now()}_${nonce}`);
  fs.mkdirSync(destDir, { recursive: true });
  fs.cpSync(srcDir, destDir, {
    recursive: true,
    dereference: false,
    filter: (src) => path.basename(src) !== SNAPSHOT_COMPLETE_MARKER && !src.includes(`${path.sep}node_modules${path.sep}`) && !src.endsWith(`${path.sep}node_modules`),
  });
  // 清理更早的副本（同插件的旧 nonce 目录 + 超过 5 分钟的历史遗留），避免无限增长
  try {
    const keep = path.basename(destDir);
    const cutoff = Date.now() - 5 * 60_000;
    for (const stale of fs.readdirSync(cacheRoot)) {
      if (stale === keep || !stale.startsWith('.copy-')) continue;
      const full = path.join(cacheRoot, stale);
      if (stale.startsWith(copyPrefix)) {
        fs.rmSync(full, { recursive: true, force: true });
        continue;
      }
      try {
        if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { recursive: true, force: true });
      } catch {
        // 单个条目清理失败不影响加载
      }
    }
  } catch {
    // 清理失败不影响加载
  }
  const entryPath = path.join(destDir, 'index.ts');
  return (await import(`${pathToFileURL(entryPath).href}?v=${Date.now()}_${nonce}`)) as RawPluginModule;
}

export async function importPluginModule(
  fullPath: string,
  nonce: number,
  source: string,
): Promise<RawPluginModule> {
  const tmpPath = path.join(path.dirname(fullPath), `.load-${Date.now()}-${nonce}-${path.basename(fullPath)}`);
  fs.copyFileSync(source, tmpPath);
  try {
    return (await import(pathToFileURL(tmpPath).href)) as RawPluginModule;
  } finally {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
  }
}
