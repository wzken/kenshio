import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { PluginState } from '../../host/context.ts';
import { bundles } from '../../shared/bundles.ts';
import { Context, Service, type PluginConfigSchema, type PluginManagerService } from '../../contracts.ts';
import { writeJsonAtomic } from '../../plugin-kit.ts';
import { assertSavedPluginConfigs, readSavedPluginConfigs, type SavedPluginConfig } from '../../runtime/plugin-config-file.ts';
import { redactLogText } from '../logging/index.ts';
import {
  assertPluginConfigNumberConstraints,
  createPluginSnapshot,
  CoreConfigActivationError,
  configChangesRequireRestart,
  disposePluginFiber,
  fillSchemaDefaults,
  mergeSchemaSecrets,
  redactSchemaSecrets,
  secretFieldKeys,
  importPluginModule,
  listPluginSnapshots,
  importPluginDirectory,
  normalizePluginModule,
  preparePluginSnapshotRestore,
  resolvePluginSnapshot,
  type ConfigActivationResult,
  type CorePluginMeta,
  type DetailedPluginInfo,
  type ManagedUserPlugin,
} from './plugin-utils.ts';
import { assertSafePluginFile, pluginIdOfSafeFile } from '../../runtime/plugin-targets.ts';
import { BundledPlugins } from './plugin-bundled.ts';
import { moduleManifest } from './plugin-manifest.ts';
import { serviceReview } from './plugin-impact.ts';
import { PackageReviews, publishPackage, type PackageTarget } from './plugin-install.ts';
import { lifecycleFor, RemovalReviews, type RemovalResult } from './plugin-removal.ts';
import { stageRemoval } from './plugin-removal-files.ts';
import { assertCurrentConfig, assertModuleSchema, assertPackageConfig, readPackageDirectory } from './plugin-package-schema.ts';

export {
  assertSafePluginFile,
  normalizePluginModule,
  type CorePluginMeta,
  type DetailedPluginInfo,
  type SavedPluginConfig,
};

/**
 * `data/plugin-schemas.json` 的磁盘格式：
 * ```json
 * { "version": 1, "plugins": { "<插件 id>": ["accessToken", "..."] } }
 * ```
 * 只记录密钥字段名，不记录任何值；用于阻止新版 Schema 将已有密钥公开。
 */
const PLUGIN_SCHEMAS_VERSION = 1;

function userPluginStatus(item: ManagedUserPlugin): DetailedPluginInfo['status'] {
  if (item.status !== 'running') return item.status;
  if (item.fiber?.state === PluginState.active) return 'running';
  return item.fiber?.state === PluginState.failed ? 'failed' : 'disabled';
}

class PluginReloadError extends Error {
  readonly restored: boolean;

  constructor(message: string, restored: boolean) {
    super(message);
    this.restored = restored;
  }
}

interface SavedPluginSchemasFile {
  version: number;
  plugins: Record<string, string[]>;
}

export const name = 'plugin-manager';
export const provide = 'pluginManager';

export interface PluginManagerConfig {
  rootDir: string;
  dataDir: string;
  corePlugins?: CorePluginMeta[];
}

export function apply(ctx: Context, config: PluginManagerConfig): void {
  new PluginManagerServiceImpl(ctx, config);
}

export class PluginManagerServiceImpl extends Service implements PluginManagerService {
  private readonly ownerCtx: Context;
  private readonly rootDir: string;
  private readonly dataDir: string;
  private readonly pluginsDir: string;
  private readonly bundled: BundledPlugins;
  private readonly historyDir: string;
  private readonly configsPath: string;
  private readonly schemasPath: string;
  private readonly coreMetas: CorePluginMeta[];
  private readonly managed = new Map<string, ManagedUserPlugin>();
  private readonly reviews = new PackageReviews();
  private readonly removals = new RemovalReviews();
  private readonly fileLocks = new Map<string, Promise<void>>();
  private readonly runningCoreConfigs = new Map<string, Record<string, unknown>>();
  /** Bundled code is immutable: keep its last working config, never a user-editable code revision. */
  private readonly workingSnapshots = new Map<string, { revision?: string; config: Record<string, unknown> }>();
  private savedConfigs: Record<string, SavedPluginConfig>;
  private configFileExists: boolean;
  /** 稳定 id → schema 里 `secret: true` 的键名。 */
  private savedSecretKeys: Record<string, string[]>;
  private importNonce = 1;
  private disposed = false;

  constructor(
    ctx: Context,
    opts: PluginManagerConfig,
  ) {
    super(ctx, 'pluginManager');
    this.ownerCtx = ctx;
    this.rootDir = opts.rootDir;
    this.dataDir = opts.dataDir;
    this.pluginsDir = path.join(this.rootDir, 'plugins');
    this.bundled = new BundledPlugins(this.pluginsDir);
    this.historyDir = path.join(this.dataDir, 'plugin-history');
    this.configsPath = path.join(this.dataDir, 'plugin-configs.json');
    this.schemasPath = path.join(this.dataDir, 'plugin-schemas.json');
    this.coreMetas = opts.corePlugins ?? [];
    const savedConfigs = readSavedPluginConfigs(this.configsPath);
    this.savedConfigs = savedConfigs ?? {};
    this.configFileExists = savedConfigs !== undefined;
    this.savedSecretKeys = this.readSavedSecretKeys();
    this.validateSavedConfigs(this.savedConfigs);
    // 核心插件由内核在启动时注入 schema，不会走 loadEntry：这里同步落一份键名记录，
    // 保证即便某个核心插件后续不可用，其 secret 配置也不会明文下发。
    for (const meta of this.coreMetas) {
      const saved = this.savedConfigs[meta.name]?.config ?? {};
      this.runningCoreConfigs.set(meta.name, structuredClone(saved));
      if (meta.schema) this.recordPluginSecretKeys(meta.name, [...secretFieldKeys(meta.schema)]);
    }

    ctx.effect(() => async () => {
      this.disposed = true;
      this.reviews.dispose();
      this.removals.invalidate();
      // Join file operations before releasing their shared state.
      await Promise.all(this.fileLocks.values());
      for (const entry of this.managed.values()) entry.releaseCopy?.();
      this.managed.clear();
    });
  }

  private assertRunning(): void {
    if (this.disposed || this.ownerCtx.fiber.state !== PluginState.active) {
      throw new Error('Plugin manager is stopping');
    }
  }

  private async withFileLock<T>(key: string | string[], fn: () => Promise<T>): Promise<T> {
    this.assertRunning();
    // Reserve every affected queue before yielding: a file reload must snapshot
    // the last settled config, not an in-flight candidate that may still fail.
    const keys = typeof key === 'string' ? [key] : key;
    const prev = Promise.all(keys.map(k => this.fileLocks.get(k)));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => gate);
    for (const k of keys) this.fileLocks.set(k, chain);
    await prev;
    try {
      this.assertRunning();
      return await fn();
    } finally {
      release();
      for (const k of keys) if (this.fileLocks.get(k) === chain) this.fileLocks.delete(k);
    }
  }

  private checkedDiskConfigs() {
    const disk = readSavedPluginConfigs(this.configsPath);
    if (disk === undefined && this.configFileExists) throw new Error('plugin-configs.json 已丢失');
    if ((disk !== undefined) !== this.configFileExists || !isDeepStrictEqual(disk ?? {}, this.savedConfigs)) {
      throw new Error('plugin-configs.json 已变更，请重新加载配置后再保存');
    }
    return disk ?? {};
  }

  private assertStableId(entry: ManagedUserPlugin, configs: Record<string, SavedPluginConfig>): void {
    if (entry.name !== entry.id && Object.hasOwn(configs, entry.name)
      && !this.coreMetas.some(core => core.name === entry.name)
      && !this.bundled.scan().targets.some(target => target.id === entry.name)) {
      throw new Error(`plugin-configs.json 不接受插件名称别名，请使用稳定 ID ${entry.id}`);
    }
  }

  private validateSavedConfigs(configs: Record<string, SavedPluginConfig>): void {
    assertSavedPluginConfigs(configs);
    for (const core of this.coreMetas) {
      this.validateSchema(core.name, core.schema, configs[core.name]?.config ?? {});
    }
    for (const entry of this.managed.values()) {
      this.assertStableId(entry, configs);
      if (entry.schema || entry.fiber) this.validateSchema(entry.id, entry.schema, configs[entry.id]?.config ?? {});
    }
  }

  private persistSavedConfig(id: string, value: SavedPluginConfig | undefined): void {
    this.checkedDiskConfigs();
    const next = { ...this.savedConfigs };
    if (value === undefined) delete next[id];
    else next[id] = value;
    this.validateSavedConfigs(next);
    writeJsonAtomic(this.configsPath, next);
    this.savedConfigs = next;
    this.configFileExists = true;
  }

  readSavedConfigsForUpdate(): Record<string, SavedPluginConfig> {
    this.assertRunning();
    if (this.fileLocks.size) throw new Error('插件正在更新，请稍后再保存');
    const disk = this.checkedDiskConfigs();
    this.validateSavedConfigs(disk);
    return disk;
  }

  private async activateSavedConfig(
    previous: Record<string, SavedPluginConfig>, id: string, activate: () => Promise<ConfigActivationResult>,
  ): Promise<ConfigActivationResult> {
    const candidate = this.savedConfigs;
    let result: ConfigActivationResult;
    try {
      result = await activate();
    } catch (error) {
      result = {
        reloaded: false, requiresRestart: false, activationFailed: true,
        restored: (error instanceof PluginReloadError || error instanceof CoreConfigActivationError) && error.restored,
        error: (error instanceof PluginReloadError || error instanceof CoreConfigActivationError) && error.message
          ? error.message : `${id} 热重载失败`,
      };
    }
    if (!result.activationFailed) return result;

    // Restore only this ID, never a stale table.
    // Keep the last good baseline even on I/O failure so later saves fail closed.
    const restored = { ...this.savedConfigs };
    if (Object.hasOwn(previous, id)) restored[id] = previous[id]!;
    else delete restored[id];
    const owned = isDeepStrictEqual(this.savedConfigs[id], candidate[id]);
    try {
      if (!owned) throw new Error('插件配置已变化');
      this.checkedDiskConfigs();
      if (!isDeepStrictEqual(restored, this.savedConfigs)) writeJsonAtomic(this.configsPath, restored);
      return { ...result, diskRestored: true };
    } catch {
      return { ...result, diskRestored: false, error: `${result.error || '插件热重载失败'}；无法确认磁盘配置已恢复，请在重启前检查 plugin-configs.json` };
    } finally {
      if (owned) this.savedConfigs = restored;
    }
  }

  async reloadSavedConfigs(): Promise<Omit<ConfigActivationResult, 'reloaded'>> {
    const entries = [...this.managed.values()];
    const keys = ['.configs', ...this.coreMetas.map(core => core.name), ...entries.map(entry => entry.file)];
    return this.withFileLock(keys, () => this.reloadSavedConfigsUnlocked(entries));
  }

  private async reloadSavedConfigsUnlocked(entries: ManagedUserPlugin[]): Promise<Omit<ConfigActivationResult, 'reloaded'>> {
    const previous = this.savedConfigs;
    const disk = readSavedPluginConfigs(this.configsPath);
    if (disk === undefined && this.configFileExists) throw new Error('plugin-configs.json 已丢失');
    const next = disk ?? {};
    this.validateSavedConfigs(next);
    this.savedConfigs = { ...next };
    this.configFileExists = disk !== undefined;
    const results = await Promise.all([
      ...this.coreMetas.map(core => this.activateSavedConfig(previous, core.name, () => this.applyCoreConfig(core, next[core.name]?.config ?? {}))),
      ...entries.map(entry => this.activateSavedConfig(previous, entry.id, () => this.reconcileUserConfig(entry, previous, next))),
    ]);
    const failures = results.filter((result) => result.activationFailed);
    return {
      requiresRestart: results.some((result) => result.requiresRestart),
      ...(failures.length ? {
        activationFailed: true,
        restored: failures.every((result) => result.restored === true),
        diskRestored: failures.every((result) => result.diskRestored === true),
        error: failures.map((result) => result.error || '插件热重载失败').join('\n'),
      } : {}),
    };
  }

  private async applyCoreConfig(core: CorePluginMeta, config: Record<string, unknown>, explicit = false): Promise<ConfigActivationResult> {
    if (core.enabled === false) return { reloaded: false, requiresRestart: false };
    const running = this.runningCoreConfigs.get(core.name) ?? {};
    const candidate = config;
    const equivalent = (left: Record<string, unknown>, right: Record<string, unknown>) =>
      isDeepStrictEqual(fillSchemaDefaults(core.schema, left), fillSchemaDefaults(core.schema, right));
    const statusBefore = core.getStatus?.().status;
    const savedForRestart = { reloaded: false, requiresRestart: explicit || !equivalent(running, candidate) };
    if (!core.hotReload || statusBefore === 'disabled') return savedForRestart;

    const requiresRestart = configChangesRequireRestart(core.schema, running, candidate);
    const next = { ...candidate };
    for (const [key, field] of Object.entries(core.schema?.fields ?? {})) {
      if (!field.requiresRestart) continue;
      if (Object.hasOwn(running, key)) next[key] = running[key];
      else delete next[key];
    }
    if (statusBefore !== 'failed' && (!explicit || requiresRestart) && isDeepStrictEqual(running, next)) {
      return { reloaded: false, requiresRestart };
    }
    const applied = structuredClone(next);
    await core.hotReload(structuredClone(next));
    const status = core.getStatus?.().status;
    if (status === 'disabled') return savedForRestart;
    if (status === 'failed') throw new CoreConfigActivationError(`${core.name} 热重载失败`);
    this.runningCoreConfigs.set(core.name, applied);
    return { reloaded: true, requiresRestart };
  }

  private async reconcileUserConfig(entry: ManagedUserPlugin, previous: Record<string, SavedPluginConfig>, next: Record<string, SavedPluginConfig>): Promise<ConfigActivationResult> {
    if (this.managed.get(entry.file) !== entry) return { reloaded: false, requiresRestart: false };
    const before = previous[entry.id];
    const desired = next[entry.id];
    const enabled = desired?.enabled !== false;
    const unchanged = { reloaded: false, requiresRestart: false };
    if (entry.status === 'disabled' && !entry.fiber && isDeepStrictEqual(before, desired)) return unchanged;
    if (this.disposed) return { ...unchanged, requiresRestart: !isDeepStrictEqual(before, desired) };
    const wasEnabled = entry.enabled;
    try {
      if (!enabled) {
        if (entry.enabled || entry.fiber) await this.setUserPluginEnabled(entry, false);
        return unchanged;
      }
      const live = this.workingSnapshots.get(entry.file);
      if (entry.status === 'running' && entry.enabled && isDeepStrictEqual(live?.config, fillSchemaDefaults(entry.schema, desired?.config))) return unchanged;
      entry.enabled = true;
      await this.reloadUnlocked(entry.file, { config: desired?.config ?? {} });
      return { ...unchanged, reloaded: true };
    } catch (error) {
      entry.enabled = wasEnabled;
      return {
        ...unchanged,
        activationFailed: true,
        restored: error instanceof PluginReloadError && error.restored,
        error: `${entry.id}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private readSavedSecretKeys(): Record<string, string[]> {
    try {
      if (!fs.existsSync(this.schemasPath)) return {};
      const raw = fs.readFileSync(this.schemasPath, 'utf8');
      if (!raw.trim()) return {};
      const parsed = JSON.parse(raw) as Partial<SavedPluginSchemasFile> | null;
      const source =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.plugins
          ? parsed.plugins
          : {};
      const out: Record<string, string[]> = {};
      for (const [key, value] of Object.entries(source)) {
        if (!key || !Array.isArray(value)) continue;
        out[key] = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
      }
      return out;
    } catch {
      // 记录损坏只会让未加载插件退回"隐藏配置"的保守分支，不影响插件本身加载
      return {};
    }
  }

  private persistSavedSecretKeys(): void {
    writeJsonAtomic(this.schemasPath, {
      version: PLUGIN_SCHEMAS_VERSION,
      plugins: this.savedSecretKeys,
    } satisfies SavedPluginSchemasFile);
  }

  /** 按插件 ID 记录 secret 字段名；内容不变时不写盘。 */
  private recordPluginSecretKeys(key: string, keys: string[]): void {
    if (!key) return;
    const next = [...new Set(keys)].sort();
    const prev = this.savedSecretKeys[key];
    if (
      prev &&
      prev.length === next.length &&
      prev.every((item, idx) => item === next[idx])
    ) {
      return;
    }
    this.savedSecretKeys[key] = next;
    try {
      this.persistSavedSecretKeys();
    } catch (err) {
      // 落盘失败不能让插件加载失败：本次运行仍会用内存里的键名脱敏
      console.error('[pluginManager] failed to persist plugin-schemas.json:', err);
    }
  }

  private recordSchemaSecretKeys(entry: ManagedUserPlugin): void {
    if (!entry.schema) return;
    this.recordPluginSecretKeys(entry.id, [...secretFieldKeys(entry.schema)]);
  }

  secretKeysForPlugin(id: string): string[] | undefined {
    if (!this.coreMetas.some(core => core.name === id) && ![...this.managed.values()].some(entry => entry.id === id)) return;
    const keys = this.savedSecretKeys[id];
    return keys ? [...keys] : undefined;
  }

  /** 历史键名不是当前 Schema；无可信 Schema 时不能判定哪些字段可公开。 */
  private redactSavedConfig(
    schema: ManagedUserPlugin['schema'],
    saved: Record<string, unknown> | undefined,
  ): { config: Record<string, unknown>; configHidden: boolean } {
    if (!schema) return { config: {}, configHidden: Object.keys(saved ?? {}).length > 0 };
    return { config: redactSchemaSecrets(schema, fillSchemaDefaults(schema, saved)), configHidden: false };
  }

  private sourceExists(file: string): boolean {
    return fs.existsSync(path.join(this.bundled.sourceDir(file), file));
  }

  private ensureEntry(file: string): ManagedUserPlugin {
    const safeFile = assertSafePluginFile(file);
    let entry = this.managed.get(safeFile);
    if (!entry) {
      const id = pluginIdOfSafeFile(safeFile);
      if (this.coreMetas.some(core => core.name === id)
        || [...this.managed.values()].some(other => other.id === id)
        || this.bundled.scan().targets.some(target => target.id === id && target.relPath !== safeFile)) {
        throw new Error(`插件 ID 重复：${id}`);
      }
      const cfg = this.savedConfigs[id];
      entry = {
        file: safeFile,
        id,
        name: id,
        enabled: cfg?.enabled !== false,
        status: 'disabled',
      };
      if (safeFile.endsWith('/index.ts')) {
        try {
          this.refreshPackage(entry);
          // If publication was interrupted before persisting the disabled flag,
          // discovery must not implicitly activate a new package on restart.
          if (!cfg && entry.manifest && 'permissions' in entry.manifest) entry.enabled = false;
        } catch (error) {
          entry.status = 'failed';
          entry.error = error instanceof Error ? error.message : String(error);
        }
      }
      this.managed.set(safeFile, entry);
    }
    return entry;
  }

  private validateSchema(id: string, schema: PluginConfigSchema | undefined, saved = this.savedConfigs[id]?.config ?? {}): void {
    const secrets = secretFieldKeys(schema);
    if (this.savedSecretKeys[id]?.some((key) => Object.hasOwn(saved, key) && !secrets.has(key))) {
      throw new Error('不能将已保存的密钥改为公开字段，请先处理旧配置');
    }
    assertCurrentConfig(schema, saved);
  }

  private refreshPackage(entry: ManagedUserPlugin): void {
    const pkg = readPackageDirectory(path.join(this.bundled.sourceDir(entry.file), entry.id), entry.id);
    if (!pkg) return;
    // An incompatible saved config must not hide an otherwise valid package
    // from the removal UI. Only expose the schema after validation succeeds.
    entry.manifest = pkg.manifest;
    this.validateSchema(entry.id, pkg.schema);
    entry.schema = pkg.schema;
    entry.declarativeSchema = !!pkg.schema;
    this.recordSchemaSecretKeys(entry);
  }

  /** 清理已被删除且未运行的旧条目。 */
  private pruneStaleEntries(): void {
    for (const [file, item] of this.managed) {
      if (this.sourceExists(file)) continue;
      if (item.disposalError || this.fileLocks.has(file)) continue;
      if (!item.fiber) {
        this.managed.delete(file);
        continue;
      }
      void this.withFileLock(file, async () => {
        if (this.sourceExists(file)) return;
        await this.unloadEntry(item);
        this.managed.delete(file);
      }).catch(() => {});
    }
  }

  private resolveSafePluginFile(idOrFile: string): string {
    this.pruneStaleEntries();
    for (const item of this.managed.values()) {
      if (item.file === idOrFile || item.id === idOrFile) {
        return item.file;
      }
    }
    const file = assertSafePluginFile(idOrFile);
    const target = this.bundled.scan().targets.find(item => item.id === idOrFile || item.relPath === file);
    if (target) return target.relPath;
    this.bundled.assertUserId(pluginIdOfSafeFile(file));
    if ([...this.managed.values()].some(item => item.name === pluginIdOfSafeFile(file))) throw new Error('不接受插件名称别名');
    return file;
  }

  private packageTarget(id: string): PackageTarget {
    this.assertRunning();
    this.bundled.assertUserId(id);
    const file = `${id}/index.ts`;
    const matches = (value: string) => value.toLowerCase() === id.toLowerCase();
    const root = fs.lstatSync(this.pluginsDir, { throwIfNoEntry: false });
    if (root && !root.isDirectory()) throw new Error('插件根目录不可用');
    const suite = bundles.find(group => matches(`suite-${group.id}`));
    const conflicts = new Set(suite?.modules ?? []);
    for (const group of bundles) {
      if (group.modules.some(matches)) conflicts.add(`suite-${group.id}`);
    }
    if (conflicts.size && this.bundled.scan().targets.some(target => conflicts.has(target.id.toLowerCase()))) {
      throw new Error('已安装同一模块的源码或聚合包，请勿重复安装');
    }
    if (this.coreMetas.some((core) => matches(core.name))
      || [...this.managed.values()].some((item) => item.file !== file && (matches(item.id) || matches(item.name)))
      || (root && fs.readdirSync(this.pluginsDir).some((name) => name !== id && (matches(name) || matches(name.replace(/\.ts$/i, '')))))) {
      throw new Error('插件 id 与已有插件冲突');
    }
    const dir = path.join(this.pluginsDir, id);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    const entry = this.managed.get(file);
    if (!stat) {
      const saved = this.savedConfigs[id];
      if (entry || (saved && saved.enabled !== false)) throw new Error('该插件仍有旧实例或配置，不能作为新包安装');
      return { enabled: false, ...(saved?.config ? { retainedConfig: saved.config } : {}) };
    }
    if (!stat.isDirectory() || !fs.lstatSync(path.join(dir, 'index.ts'), { throwIfNoEntry: false })?.isFile() || entry?.disposalError) {
      throw new Error('拒绝覆盖旧本地目录或状态异常的插件');
    }
    const current = readPackageDirectory(dir, id)?.manifest;
    if (!current) throw new Error('拒绝覆盖旧本地目录或状态异常的插件');
    const enabled = entry?.enabled ?? this.savedConfigs[id]?.enabled === true;
    if (enabled && (!entry || userPluginStatus(entry) !== 'running' || !this.workingSnapshots.has(file))) {
      throw new Error('当前插件未成功加载，请先停用再更新');
    }
    if (enabled && !isDeepStrictEqual(current, entry?.manifest)) throw new Error('运行版本与磁盘清单不符，请核对后重新预审');
    return { enabled, revision: `${stat.dev}:${stat.ino}:${stat.ctimeMs}`,
      current: { version: current.version, permissions: current.permissions, services: serviceReview(entry?.fiber) } };
  }

  async inspectPackage(request: Record<string, unknown>) {
    return this.withFileLock('.inspect', () => this.reviews.inspect(request, (id) => this.packageTarget(id)));
  }

  async installPackage(request: Record<string, unknown>) {
    this.assertRunning();
    const { preview, target, entries, schema, manifest } = this.reviews.confirm(request);
    const { id, update, enabled } = preview;
    const file = `${id}/index.ts`;
    return this.withFileLock(file, async () => {
      if (Date.now() >= preview.expiresAt || !isDeepStrictEqual(target, this.packageTarget(id))) {
        throw new Error('插件状态已变化、服务依赖有变或预审过期，请重新预审');
      }
      this.checkedDiskConfigs();
      this.validateSchema(id, schema);
      if (update) createPluginSnapshot(this.pluginsDir, this.historyDir, file);
      await publishPackage(this.pluginsDir, id, entries, update, async () => {
        if (enabled) {
          await this.reloadUnlocked(file, { requireActive: true });
          return;
        }
        // Use exactly the reviewed metadata. No import or second disk parse is
        // necessary to display the form, even before the first activation.
        if (!update) this.persistSavedConfig(id, { ...this.savedConfigs[id], enabled: false });
        const entry: ManagedUserPlugin = {
          file, id, name: id, enabled: false, status: 'disabled', manifest, schema, declarativeSchema: !!schema,
        };
        this.managed.set(file, entry);
        this.recordSchemaSecretKeys(entry);
        this.notifyReloaded(file);
      });
      return { ok: true as const, id, enabled };
    });
  }

  private removalEntry(id: string) {
    this.assertRunning();
    this.bundled.assertUserId(id);
    const matches = this.bundled.scan().targets.filter(target => target.id.toLowerCase() === id.toLowerCase());
    const file = matches[0]?.relPath;
    if (matches.length !== 1 || !file || pluginIdOfSafeFile(file) !== id
      || this.coreMetas.some(core => core.name.toLowerCase() === id.toLowerCase())
      || [...this.managed.values()].some(item => item.file !== file && item.name.toLowerCase() === id.toLowerCase())) {
      throw new Error('请指定已安装扩展的唯一 ID，核心服务和别名不可清理');
    }
    return this.ensureEntry(file);
  }

  async previewRemoval(id: string) {
    const entry = this.removalEntry(id);
    return this.withFileLock(entry.file, async () => {
      if (entry !== this.removalEntry(id)) throw new Error('插件已被替换，请刷新列表');
      return this.removals.inspect({ pluginsDir: this.pluginsDir, dataDir: this.dataDir }, entry, this.checkedDiskConfigs()[id]);
    });
  }

  async removePlugin(id: string, request: Record<string, unknown>): Promise<RemovalResult> {
    const entry = this.removalEntry(id);
    const { file } = entry;
    const roots = { pluginsDir: this.pluginsDir, dataDir: this.dataDir };
    return this.withFileLock(file, async () => {
      if (entry !== this.removalEntry(id)) throw new Error('插件已被替换，请刷新列表');
      const previous = this.checkedDiskConfigs()[id];
      const plan = this.removals.consume(roots, entry, request, previous);
      const storage = plan.deleteData ? this.ownerCtx.get('storage') : undefined;
      if (plan.deleteData && (storage ? path.resolve(storage.dataDir) !== path.resolve(this.dataDir)
        : fs.existsSync(path.join(this.dataDir, 'memory.db')))) {
        throw new Error('无法核对插件缓存的存储范围，已取消清理');
      }
      // Do not move files until disposal has joined all cleanups. In particular,
      // a plugin can still flush its private store during disposal.
      await this.unloadEntry(entry);
      try {
        this.assertRunning();
        this.ownerCtx.get('pipeline')?.setToolPolicySourceAvailable(entry.name, null);
        plan.verify();
        if (entry !== this.removalEntry(id)) throw new Error('清理目标已变化');
        const disabled = { ...previous, enabled: false };
        // A subsequent I/O failure must not cause a half-removed plugin to boot.
        if (previous?.enabled !== false) this.persistSavedConfig(id, disabled);
        else this.checkedDiskConfigs();
        entry.enabled = false;
        entry.status = 'disabled';
        entry.error = undefined;
        const staged = stageRemoval(roots, plan.paths);
        try {
          const next = plan.deleteConfig ? { enabled: false } : disabled;
          const saved = plan.action === 'uninstall' && !next.config ? undefined : next;
          const db = storage?.db;
          const persist = () => {
            // Cache files have already been staged. PluginCache.clear() would
            // remove a newly created directory, so clear only this owner's rows.
            if (db) db.prepare('DELETE FROM plugin_cache WHERE owner = ?').run(id);
            if (!isDeepStrictEqual(saved, disabled)) this.persistSavedConfig(id, saved);
          };
          if (db) db.transaction(persist).immediate();
          else persist();
        } catch (error) {
          try {
            if (!isDeepStrictEqual(this.savedConfigs[id], disabled)) this.persistSavedConfig(id, disabled);
          } finally { staged.rollback(); }
          throw error;
        }
        if (plan.action === 'uninstall') this.managed.delete(file);
        if (plan.action === 'uninstall' || plan.deleteSnapshots || plan.deleteConfig) this.workingSnapshots.delete(file);
        const warning = staged.commit();
        return { ok: true, action: plan.action, id, ...(warning ? { warning } : {}) };
      } catch (error) {
        if (entry.enabled) {
          entry.status = 'failed';
          entry.error = '扩展已停止，但无法确认停用配置已保存，请检查磁盘配置';
        }
        throw error;
      } finally { this.notifyReloaded(file); }
    });
  }

  async loadAllUserPlugins(): Promise<void> {
    this.pruneStaleEntries();
    const { targets, warnings } = this.bundled.scan();
    for (const warning of warnings.values()) console.warn(`[pluginManager] ${warning}`);
    for (const { relPath: file } of targets) {
      await this.withFileLock(file, async () => {
        if (!this.sourceExists(file)) return;
        const entry = this.ensureEntry(file);
        if (!entry.enabled) {
          entry.status = 'disabled';
          return;
        }
        await this.reloadUnlocked(file).catch(() => {});
      });
    }
  }

  private pluginError(entry: ManagedUserPlugin, error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    const saved = this.savedConfigs[entry.id]?.config;
    const running = this.workingSnapshots.get(entry.file)?.config;
    for (const key of secretFieldKeys(entry.schema)) {
      for (const value of [saved?.[key], running?.[key]]) {
        const secrets = Array.isArray(value) ? value : [value];
        if (secrets.some(secret => typeof secret === 'string' && secret && message.includes(secret))) {
          return '插件错误信息包含密钥，已隐藏';
        }
      }
    }
    return redactLogText(message);
  }

  private async unloadEntry(entry: ManagedUserPlugin): Promise<void> {
    if (entry.disposalError) throw new Error(entry.disposalError);
    const previous = entry.fiber;
    if (!previous) return;
    try {
      await disposePluginFiber(previous);
      entry.fiber = undefined;
      entry.releaseCopy?.();
      entry.releaseCopy = undefined;
    } catch (error) {
      entry.status = 'failed';
      entry.disposalError = `Cannot confirm plugin "${entry.file}" stopped: ${this.pluginError(entry, error)}`;
      entry.error = entry.disposalError;
      console.error(entry.error);
      throw new Error(entry.error);
    }
  }

  private async loadEntry(entry: ManagedUserPlugin, revision: string | undefined, options: { config?: Record<string, unknown>; restoredConfig?: Record<string, unknown>; requireActive?: boolean }): Promise<void> {
    this.assertRunning();

    try {
      const root = this.bundled.sourceDir(entry.file);
      const bundled = root === this.bundled.dir;
      const fullPath = path.join(root, entry.file);
      const source = bundled ? fullPath : resolvePluginSnapshot(this.workingHistoryDir, entry.file, revision).entry;
      const pkg = entry.file.endsWith('/index.ts') ? readPackageDirectory(path.dirname(source), entry.id) : undefined;
      if (pkg) this.validateSchema(entry.id, pkg.schema);
      const copy = bundled || entry.file.endsWith('/index.ts')
        ? await importPluginDirectory(this.pluginsDir, entry.id, this.importNonce++, path.dirname(source), bundled ? path.basename(source) : undefined)
        : undefined;
      entry.releaseCopy = copy?.release;
      const mod = copy?.mod ?? await importPluginModule(fullPath, this.importNonce++, source);
      this.assertRunning();

      entry.manifest = moduleManifest(mod, pkg?.manifest);
      const normalized = normalizePluginModule(mod, entry.id);
      if (!bundled) this.bundled.assertUserId(normalized.name);
      if (bundled && normalized.name !== entry.id) throw new Error('官方插件导出 name 与插件 id 不一致');
      if (pkg?.manifest && normalized.name !== entry.id) throw new Error('插件导出 name 与 plugin.json 的 id 不一致');
      entry.name = normalized.name;
      this.assertStableId(entry, this.savedConfigs);
      const configured = options.config ?? this.savedConfigs[entry.id]?.config;
      if (!pkg) {
        assertModuleSchema(mod.schema);
        this.validateSchema(entry.id, mod.schema, configured);
      }
      entry.schema = pkg ? pkg.schema : mod.schema;
      entry.declarativeSchema = !!pkg?.schema;
      const resolvedConfig = structuredClone(options.restoredConfig ?? fillSchemaDefaults(entry.schema, configured));

      // Provide rootDir/dataDir hint without polluting user schema fields
      const runtimeConfig: Record<string, unknown> = {
        ...structuredClone(resolvedConfig),
        __rootDir: this.rootDir,
        __dataDir: this.dataDir,
      };

      const pending = this.ownerCtx.plugin(normalized, runtimeConfig);
      let fork;
      try {
        fork = await pending;
        if (options.requireActive && fork.state !== PluginState.active) throw new Error('插件依赖未满足，不能替换已启用的版本');
      } catch (error) {
        entry.fiber = pending;
        try {
          await this.unloadEntry(entry);
        } catch {
          throw new Error(`${this.pluginError(entry, error)}. ${entry.disposalError}`);
        }
        throw error;
      }
      this.assertRunning();
      entry.fiber = fork;
      this.recordSchemaSecretKeys(entry);
      entry.status = 'running';
      entry.error = undefined;
      this.workingSnapshots.set(entry.file, { revision, config: resolvedConfig });
    } catch (err) {
      if (!entry.fiber) {
        entry.releaseCopy?.();
        entry.releaseCopy = undefined;
      }
      entry.status = 'failed';
      entry.error = this.pluginError(entry, err);
      console.error(`[pluginManager] failed to load "${entry.file}":`, entry.error);
    }
  }

  private get workingHistoryDir(): string {
    return path.join(this.historyDir, '.working');
  }

  private notifyReloaded(file: string): void {
    this.removals.invalidate(file);
    if (this.disposed || this.ownerCtx.fiber.state !== PluginState.active) return;
    // Observers do not own publication; an exception cannot undo a running module.
    try { this.ownerCtx.emit('plugin/reloaded', file); }
    catch (error) { console.error('[pluginManager] reload observer failed:', error); }
  }

  private async reloadUnlocked(safeFile: string, options: { snapshot?: string; config?: Record<string, unknown>; requireActive?: boolean } = {}): Promise<void> {
    const entry = this.ensureEntry(safeFile);
    if (entry.disposalError) throw new Error(entry.disposalError);
    const requestedSnapshot = options.snapshot;
    const bundled = this.bundled.sourceDir(safeFile) === this.bundled.dir;
    if (requestedSnapshot !== undefined) this.bundled.assertUserId(entry.id);
    if (!entry.enabled) {
      await this.unloadEntry(entry);
      this.ownerCtx.get('pipeline')?.setToolPolicySourceAvailable(entry.name, null);
      this.assertRunning();
      if (requestedSnapshot !== undefined) {
        if (safeFile.endsWith('/index.ts')) {
          const source = resolvePluginSnapshot(this.historyDir, safeFile, requestedSnapshot).entry;
          const pkg = readPackageDirectory(path.dirname(source), entry.id);
          if (pkg) this.validateSchema(entry.id, pkg.schema);
        }
        const staged = preparePluginSnapshotRestore(this.pluginsDir, this.historyDir, safeFile, requestedSnapshot);
        try { staged.restore(); } finally { staged.dispose(); }
      }
      if (safeFile.endsWith('/index.ts')) this.refreshPackage(entry);
      entry.status = 'disabled';
      return;
    }

    // Re-enabling a stopped release module must not start its stale configuration
    // if the newly saved settings fail to activate.
    const previous = bundled && !entry.fiber ? undefined : this.workingSnapshots.get(safeFile);
    let recovery: ReturnType<typeof preparePluginSnapshotRestore> | undefined;
    let candidate: ReturnType<typeof preparePluginSnapshotRestore> | undefined;
    try {
      let revision: string | undefined;
      try {
        if (entry.fiber && !previous) throw new Error('Last working snapshot is missing');
        if (!bundled) {
          if (previous) recovery = preparePluginSnapshotRestore(this.pluginsDir, this.workingHistoryDir, safeFile, previous.revision);
          const source = requestedSnapshot === undefined ? undefined : resolvePluginSnapshot(this.historyDir, safeFile, requestedSnapshot).entry;
          revision = createPluginSnapshot(this.pluginsDir, this.workingHistoryDir, safeFile, source, previous?.revision);
          if (requestedSnapshot !== undefined) {
            candidate = preparePluginSnapshotRestore(this.pluginsDir, this.workingHistoryDir, safeFile, revision);
          }
        }
      } catch (error) {
        entry.error = `Cannot prepare plugin update snapshot: ${error instanceof Error ? error.message : String(error)}`;
        if (!entry.fiber) entry.status = 'failed';
        throw new Error(entry.error, { cause: error });
      }

      this.ownerCtx.get('pipeline')?.suspendToolPolicySource(entry.name);
      await this.unloadEntry(entry);
      this.assertRunning();
      try {
        candidate?.restore();
        await this.loadEntry(entry, revision, options);
      } catch (error) {
        entry.status = 'failed';
        entry.error = error instanceof Error ? error.message : String(error);
      }
      this.assertRunning();
      if (entry.status !== 'failed') return;
      const failure = entry.error ?? `Reload failed for ${safeFile}`;
      let restored = false;
      if (previous && (bundled || recovery) && !entry.disposalError) {
        try {
          recovery?.restore();
          await this.loadEntry(entry, previous.revision, { restoredConfig: previous.config });
          this.assertRunning();
          if (!entry.fiber || entry.disposalError) throw new Error(entry.error ?? 'Restored plugin failed to load');
          restored = true;
          entry.error = `Reload failed, restored the last working version: ${failure}`;
        } catch (error) {
          entry.error = `Reload failed: ${failure}; rollback failed: ${error instanceof Error ? error.message : String(error)}`;
          console.error(`[pluginManager] failed to restore "${safeFile}":`, error);
        }
      }
      throw new PluginReloadError(entry.error ?? failure, restored);
    } finally {
      candidate?.dispose();
      recovery?.dispose();
      this.notifyReloaded(safeFile);
    }
  }

  list(): { file: string; enabled: boolean; status: 'running' | 'failed' | 'disabled' }[] {
    this.pruneStaleEntries();
    for (const { relPath: file } of this.bundled.scan().targets) {
      this.ensureEntry(file);
    }
    return [...this.managed.values()]
      .sort((a, b) => a.file.localeCompare(b.file))
      .map((item) => ({
        file: item.file,
        enabled: item.enabled,
        status: userPluginStatus(item),
      }));
  }

  listDetailed(): DetailedPluginInfo[] {
    this.pruneStaleEntries();
    const { targets, warnings } = this.bundled.scan();
    for (const { relPath: file } of targets) {
      this.ensureEntry(file);
    }

    const coreItems: DetailedPluginInfo[] = this.coreMetas.map((meta) => {
      const status = meta.enabled === false ? { status: 'disabled' as const } : meta.getStatus?.() ?? { status: 'running' as const };
      const saved = this.savedConfigs[meta.name];
      const redacted = this.redactSavedConfig(meta.schema, saved?.config);
      return {
        id: meta.name,
        name: meta.name,
        isCore: true,
        enabled: status.status !== 'disabled',
        ...status,
        schema: meta.schema,
        config: redacted.config,
        ...(redacted.configHidden ? { configHidden: true } : {}),
      };
    });

    const userItems: DetailedPluginInfo[] = [...this.managed.values()]
      .sort((a, b) => a.file.localeCompare(b.file))
      .map((item) => {
        const saved = this.savedConfigs[item.id];
        const redacted = this.redactSavedConfig(item.schema, saved?.config);
        const status = userPluginStatus(item);
        const error = item.error ?? (status === 'failed' ? 'Plugin activation failed' : undefined);
        return {
          id: item.id,
          file: item.file,
          name: item.name,
          isCore: false,
          lifecycle: this.bundled.sourceDir(item.file) === this.bundled.dir
            ? { kind: 'bundled' as const, canClearData: false }
            : lifecycleFor(this.pluginsDir, item),
          enabled: item.enabled,
          status,
          error: [error, warnings.get(item.id)].filter(Boolean).join('；') || undefined,
          schema: item.schema,
          config: redacted.config,
          ...(redacted.configHidden ? { configHidden: true } : {}),
          ...(item.manifest ? { manifest: item.manifest } : {}),
        };
      });

    return [...coreItems, ...userItems];
  }

  async reload(file: string): Promise<void> {
    const safeFile = this.resolveSafePluginFile(file);
    return this.withFileLock(safeFile, async () => {
      if (!this.sourceExists(safeFile)) throw new Error('插件不存在');
      await this.reloadUnlocked(safeFile);
    });
  }

  async setEnabled(file: string, on: boolean): Promise<void> {
    const safeFile = this.resolveSafePluginFile(file);
    return this.withFileLock(safeFile, async () => {
      if (!this.managed.has(safeFile) && !this.sourceExists(safeFile)) throw new Error('插件不存在');
      const entry = this.ensureEntry(safeFile);
      if (entry.disposalError) throw new Error(entry.disposalError);
      const prevCfg = this.savedConfigs[entry.id];
      const previous = this.savedConfigs;
      this.persistSavedConfig(entry.id, {
        ...(prevCfg ?? {}),
        enabled: on,
      });
      const wasEnabled = entry.enabled;
      const result = await this.activateSavedConfig(previous, entry.id, async () => {
        await this.setUserPluginEnabled(entry, on);
        return { reloaded: on, requiresRestart: false };
      });
      if (result.activationFailed) {
        entry.enabled = wasEnabled;
        throw new Error(result.error);
      }
    });
  }

  private async setUserPluginEnabled(entry: ManagedUserPlugin, enabled: boolean): Promise<void> {
    if (enabled) {
      entry.enabled = true;
      await this.reloadUnlocked(entry.file);
    } else {
      await this.unloadEntry(entry);
      this.ownerCtx.get('pipeline')?.setToolPolicySourceAvailable(entry.name, null);
      entry.enabled = false;
      entry.status = 'disabled';
      entry.error = undefined;
      this.notifyReloaded(entry.file);
    }
  }

  private async saveAndActivate(
    target: CorePluginMeta | ManagedUserPlugin, config: Record<string, unknown>, requiresRestart = false,
  ): Promise<ConfigActivationResult> {
    const entry = 'file' in target ? target : undefined;
    const id = entry?.id ?? target.name;
    const previous = this.savedConfigs;
    this.validateSchema(id, target.schema, config);
    this.persistSavedConfig(id, { ...previous[id], enabled: entry?.enabled ?? true, config });
    return this.activateSavedConfig(previous, id, async () => {
      if (!('file' in target)) return this.applyCoreConfig(target, config, true);
      if (!target.enabled) return { reloaded: false, requiresRestart };
      await this.reloadUnlocked(target.file);
      return { reloaded: true, requiresRestart: false };
    });
  }

  async savePluginConfig(
    idOrFile: string,
    newConfig: Record<string, unknown>,
    expectedConfig?: Record<string, unknown>,
  ): Promise<ConfigActivationResult> {
    const core = this.coreMetas.find((m) => m.name === idOrFile);
    const key = core?.name ?? this.resolveSafePluginFile(idOrFile);
    return this.withFileLock(key, async () => {
      if (!core && !this.sourceExists(key)) throw new Error('插件不存在');
      const target = core ?? this.ensureEntry(key);
      const id = 'file' in target ? target.id : target.name;
      const previous = this.savedConfigs[id]?.config;
      if (expectedConfig !== undefined && !isDeepStrictEqual(previous ?? {}, expectedConfig)) throw new Error('配置已变更，请刷新后再保存');
      if (!target.schema) throw new Error('缺少当前配置 Schema，已拒绝保存；请先启用或修复插件');
      assertPluginConfigNumberConstraints(target.schema, newConfig);
      const merged = mergeSchemaSecrets(target.schema, newConfig, previous);
      if ('file' in target && target.declarativeSchema) assertPackageConfig(target.schema, merged);
      return this.saveAndActivate(target, merged);
    });
  }

  private configTarget(idOrFile: string) {
    const core = this.coreMetas.find((meta) => meta.name === idOrFile);
    if (core) return { key: core.name, schema: core.schema, core };
    const file = this.resolveSafePluginFile(idOrFile);
    if (!this.sourceExists(file)) {
      // Chat-side approval targets retain their original ids even when an
      // extension is supplied as a child of an installed distribution package.
      const member = pluginIdOfSafeFile(file);
      const group = bundles.find(item => item.modules.includes(member));
      const entry = group && this.managed.get(`suite-${group.id}/index.ts`);
      if (!entry?.fiber || !entry.declarativeSchema || ![...entry.fiber.children].some(child =>
        child.name === member && child.state === PluginState.active)) throw new Error('配置目标不可用');
      return { key: entry.file, entry, schema: entry.schema, prefix: `${member}__` };
    }
    const entry = this.ensureEntry(file);
    return { key: file, schema: entry.schema, entry };
  }

  private selectConfigFields(schema: PluginConfigSchema | undefined, saved: Record<string, unknown> | undefined, fields: readonly string[]) {
    if (!schema) throw new Error('配置目标缺少可信 Schema');
    for (const key of fields) {
      const field = Object.hasOwn(schema.fields, key) ? schema.fields[key] : undefined;
      if (!field || ('secret' in field && field.secret)) throw new Error('配置字段不可访问');
    }
    return Object.fromEntries(fields.filter((key) => saved && Object.hasOwn(saved, key)).map((key) => [key, structuredClone(saved?.[key])]));
  }

  getConfigFields(idOrFile: string, fields: readonly string[]): Record<string, unknown> {
    const target = this.configTarget(idOrFile);
    const saved = this.savedConfigs[target.entry?.id ?? target.key];
    const prefix = target.prefix ?? '';
    const selected = this.selectConfigFields(target.schema, saved?.config, fields.map(field => prefix + field));
    return Object.fromEntries(Object.entries(selected).map(([key, value]) => [key.slice(prefix.length), value]));
  }

  async patchConfigFields(idOrFile: string, patch: Record<string, unknown>, expected: Record<string, unknown>) {
    const { key, prefix = '' } = this.configTarget(idOrFile);
    const scoped = (values: Record<string, unknown>) => Object.fromEntries(
      Object.entries(structuredClone(values)).map(([field, value]) => [prefix + field, value]),
    );
    const proposed = scoped(patch);
    const previous = scoped(expected);
    const fields = Object.keys(proposed);
    return this.withFileLock(key, async () => {
      const current = this.configTarget(idOrFile);
      if (current.key !== key || (current.prefix ?? '') !== prefix) throw new Error('配置目标已变化，请重新发起提案');
      const { core, entry, schema } = current;
      const saved = this.savedConfigs[entry?.id ?? key];
      if (this.disposed || fields.length === 0 || !schema
        || !isDeepStrictEqual(this.selectConfigFields(schema, saved?.config, fields), previous)) {
        throw new Error('配置已变更，请重新发起提案');
      }
      assertPluginConfigNumberConstraints(schema, proposed);
      if (entry?.declarativeSchema) assertPackageConfig(schema, proposed);
      const config = { ...saved?.config, ...proposed };
      const requiresRestart = configChangesRequireRestart(schema, saved?.config, config);
      const target = core ?? entry;
      if (!target) throw new Error('配置目标不可用');
      const result = await this.saveAndActivate(target, config, requiresRestart);
      if (result.activationFailed) throw new Error(result.diskRestored
        ? '热重载失败，已恢复原磁盘配置，请确认插件运行状态'
        : '热重载失败，无法确认磁盘配置已恢复，请在重启前检查插件配置');
      return result;
    });
  }

  listSnapshots(file: string): string[] {
    const safeFile = this.resolveSafePluginFile(file);
    if (this.bundled.sourceDir(safeFile) === this.bundled.dir) return [];
    return listPluginSnapshots(this.historyDir, safeFile);
  }

  async snapshot(file: string): Promise<string> {
    const safeFile = this.resolveSafePluginFile(file);
    return this.withFileLock(safeFile, async () => {
      this.bundled.assertUserId(pluginIdOfSafeFile(safeFile));
      return createPluginSnapshot(this.pluginsDir, this.historyDir, safeFile);
    });
  }

  async rollback(file: string, ts?: string): Promise<void> {
    const safeFile = this.resolveSafePluginFile(file);
    return this.withFileLock(safeFile, async () => {
      this.bundled.assertUserId(pluginIdOfSafeFile(safeFile));
      if (!fs.existsSync(path.join(this.pluginsDir, safeFile))) throw new Error('插件不存在，不能从快照恢复已卸载插件');
      const { revision } = resolvePluginSnapshot(this.historyDir, safeFile, ts);
      await this.reloadUnlocked(safeFile, { snapshot: revision });
    });
  }
}
