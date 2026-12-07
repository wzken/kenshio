import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Context, Service, type PluginConfigSchema, type PluginManagerService } from '../../contracts.ts';
import { isSchemaFieldValueValid, writeJsonAtomic } from '../../plugin-kit.ts';
import { readSavedPluginConfigs, type SavedPluginConfig } from '../../runtime/plugin-config-file.ts';
import { redactLogText } from '../logging/index.ts';
import { cleanupLegacyCopyDirs } from './plugin-cleanup.ts';
import {
  assertPluginConfigNumberConstraints,
  createPluginSnapshot,
  CoreConfigActivationError,
  configChangesRequireRestart,
  disposePluginFiber,
  fillSchemaDefaults,
  filterConfigBySchema,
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
import { assertSafePluginFile, listPluginTargets, pluginIdOfSafeFile } from '../../runtime/plugin-targets.ts';
import { checkContractCompatibility, mergeManifest, readPluginManifest } from './plugin-manifest.ts';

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
 * { "version": 1, "plugins": { "<插件 id 或 name>": ["accessToken", "..."] } }
 * ```
 * 只记录"哪些字段是 secret"，**不记录任何值**；插件每次成功加载都会刷新，用于
 * 插件被禁用/加载失败（此时拿不到 schema）时的脱敏与哨兵合并兜底。
 */
const PLUGIN_SCHEMAS_VERSION = 1;
// Cordis exposes FiberState as a type-only const enum.
const ACTIVE_FIBER_STATE: Context['fiber']['state'] = 2;
const FAILED_FIBER_STATE: Context['fiber']['state'] = 3;

function userPluginStatus(item: ManagedUserPlugin): DetailedPluginInfo['status'] {
  if (item.status !== 'running') return item.status;
  if (item.fiber?.state === ACTIVE_FIBER_STATE) return 'running';
  return item.fiber?.state === FAILED_FIBER_STATE ? 'failed' : 'disabled';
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
  private readonly historyDir: string;
  private readonly configsPath: string;
  private readonly schemasPath: string;
  private readonly coreMetas: CorePluginMeta[];
  private readonly managed = new Map<string, ManagedUserPlugin>();
  private readonly fileLocks = new Map<string, Promise<void>>();
  private readonly runningCoreConfigs = new Map<string, Record<string, unknown>>();
  private readonly workingSnapshots = new Map<string, { revision: string; config: Record<string, unknown> }>();
  private savedConfigs: Record<string, SavedPluginConfig>;
  private configFileExists: boolean;
  /** 插件名/id → schema 里 `secret: true` 的键名（持久化兜底，见 PLUGIN_SCHEMAS_VERSION 注释） */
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
    this.historyDir = path.join(this.dataDir, 'plugin-history');
    this.configsPath = path.join(this.dataDir, 'plugin-configs.json');
    this.schemasPath = path.join(this.dataDir, 'plugin-schemas.json');
    this.coreMetas = opts.corePlugins ?? [];
    try {
      const removedCopies = cleanupLegacyCopyDirs(this.pluginsDir);
      if (removedCopies > 0) console.warn(`[pluginManager] cleaned ${removedCopies} legacy .copy-* director${removedCopies === 1 ? 'y' : 'ies'}`);
    } catch (err) {
      console.error('[pluginManager] cleanupLegacyCopyDirs failed:', err);
    }
    const savedConfigs = readSavedPluginConfigs(this.configsPath);
    this.savedConfigs = savedConfigs ?? {};
    this.configFileExists = savedConfigs !== undefined;
    this.savedSecretKeys = this.readSavedSecretKeys();
    // 核心插件由内核在启动时注入 schema，不会走 loadEntry：这里同步落一份键名记录，
    // 保证即便某个核心插件后续不可用，其 secret 配置也不会明文下发。
    for (const meta of this.coreMetas) {
      const saved = this.savedConfigs[meta.name]?.config ?? {};
      this.runningCoreConfigs.set(meta.name, structuredClone(meta.schema ? filterConfigBySchema(meta.schema, saved) : saved));
      if (meta.schema) this.recordPluginSecretKeys(meta.name, [...secretFieldKeys(meta.schema)]);
    }

    ctx.effect(() => async () => {
      this.disposed = true;
      // Cordis disposes the child fibers. Join file operations before releasing their shared state.
      await Promise.all(this.fileLocks.values());
      this.managed.clear();
    });
  }

  private assertRunning(): void {
    if (this.disposed || this.ownerCtx.fiber.state !== ACTIVE_FIBER_STATE) {
      throw new Error('Plugin manager is stopping');
    }
  }

  private async withFileLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    this.assertRunning();
    const prev = this.fileLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => gate);
    this.fileLocks.set(key, chain);
    await prev;
    try {
      this.assertRunning();
      return await fn();
    } finally {
      release();
      if (this.fileLocks.get(key) === chain) {
        this.fileLocks.delete(key);
      }
    }
  }

  private persistSavedConfig(id: string, value: SavedPluginConfig, entry?: ManagedUserPlugin): void {
    const disk = readSavedPluginConfigs(this.configsPath);
    if ((disk !== undefined) !== this.configFileExists || !isDeepStrictEqual(disk ?? {}, this.savedConfigs)) {
      throw new Error('plugin-configs.json 已变更，请重新加载配置后再保存');
    }
    const next = { ...this.savedConfigs, [id]: value };
    if (entry && entry.name !== entry.id && !this.coreMetas.some((core) => core.name === entry.name)
      && ![...this.managed.values()].some((other) => other !== entry && other.id === entry.name)) {
      delete next[entry.name];
    }
    writeJsonAtomic(this.configsPath, next);
    this.savedConfigs = next;
    this.configFileExists = true;
  }

  readSavedConfigsForUpdate(): Record<string, SavedPluginConfig> {
    this.assertRunning();
    const disk = readSavedPluginConfigs(this.configsPath);
    if (disk === undefined && this.configFileExists) throw new Error('plugin-configs.json 已丢失');
    return disk ?? {};
  }

  /**
   * 从磁盘重新加载 `plugin-configs.json` 到内存副本。
   *
   * 配置中心的整体文件 PUT（`PUT /api/configs/plugin-configs.json`）不经过本服务，
   * 若不同步内存副本，下一次插件启停/保存会用旧的 `savedConfigs` 整表回写，
   * 把刚保存的配置整体覆盖掉（双源回写 P1）。同时通知支持热更新的核心模块。
   */
  async reloadSavedConfigs(): Promise<Omit<ConfigActivationResult, 'reloaded'>> {
    this.assertRunning();
    const previous = this.savedConfigs;
    const disk = readSavedPluginConfigs(this.configsPath);
    if (disk === undefined && this.configFileExists) throw new Error('plugin-configs.json 已丢失');
    const next = disk ?? {};
    this.savedConfigs = { ...next };
    this.configFileExists = disk !== undefined;
    const results = await Promise.all([
      ...this.coreMetas.map((core) => this.withFileLock(core.name, () => this.applyCoreConfig(core, next[core.name]?.config ?? {}))),
      ...Array.from(this.managed.values(), (entry) => this.withFileLock(entry.file, () => this.reconcileUserConfig(entry, previous, next))),
    ]);
    const failures = results.filter((result) => result.error);
    return {
      requiresRestart: results.some((result) => result.requiresRestart),
      ...(failures.length ? {
        activationFailed: true,
        restored: failures.every((result) => result.restored === true),
        error: failures.map((result) => result.error).join('\n'),
      } : {}),
    };
  }

  private async applyCoreConfig(core: CorePluginMeta, config: Record<string, unknown>, explicit = false): Promise<ConfigActivationResult> {
    if (core.enabled === false) return { reloaded: false, requiresRestart: false };
    const running = this.runningCoreConfigs.get(core.name) ?? {};
    const candidate = core.schema ? filterConfigBySchema(core.schema, config) : config;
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
    try {
      const applied = structuredClone(next);
      await core.hotReload(next);
      if (core.getStatus?.().status === 'disabled') return savedForRestart;
      this.runningCoreConfigs.set(core.name, applied);
      return { reloaded: true, requiresRestart };
    } catch (error) {
      console.error(`[pluginManager] failed to hot-reload core "${core.name}":`, error);
      if (error instanceof CoreConfigActivationError) {
        return { reloaded: false, requiresRestart, activationFailed: true, restored: error.restored, error: error.message };
      }
      const status = core.getStatus?.();
      if (status?.status === 'disabled') return savedForRestart;
      if (status?.status === 'failed') return { reloaded: false, requiresRestart: false, error: status.error };
      return { reloaded: false, requiresRestart: true };
    }
  }

  private async reconcileUserConfig(entry: ManagedUserPlugin, previous: Record<string, SavedPluginConfig>, next: Record<string, SavedPluginConfig>): Promise<ConfigActivationResult> {
    const before = this.getSavedConfigForEntry(entry, previous);
    const desired = this.getSavedConfigForEntry(entry, next);
    const enabled = desired?.enabled !== false;
    const unchanged = { reloaded: false, requiresRestart: false };
    if (entry.status === 'disabled' && !entry.fiber && isDeepStrictEqual(before, desired)) return unchanged;
    if (this.disposed) return { ...unchanged, requiresRestart: !isDeepStrictEqual(before, desired) };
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

  /** 记录某个键名（插件 id 或 name）的 secret 字段名；内容不变时不写盘。 */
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

  /** 插件加载成功后调用：把 schema 的 secret 键名持久化（id 与 name 各记一份）。 */
  private recordSchemaSecretKeys(entry: ManagedUserPlugin): void {
    if (!entry.schema) return;
    const keys = [...secretFieldKeys(entry.schema)];
    this.recordPluginSecretKeys(entry.id, keys);
    if (entry.name && entry.name !== entry.id) this.recordPluginSecretKeys(entry.name, keys);
  }

  /**
   * 查询某插件（按 id 或 name）持久化的 secret 键名。
   * 返回 `undefined` 表示没有可信记录（保守分支：配置整体不返回、拒绝保存），
   * 返回空数组表示上次成功加载时确定"没有 secret 字段"。
   */
  secretKeysForPlugin(idOrName: string): string[] | undefined {
    const keys = this.savedSecretKeys[idOrName];
    return keys ? [...keys] : undefined;
  }

  private secretKeysForEntry(entry: ManagedUserPlugin): string[] | undefined {
    return (
      this.savedSecretKeys[entry.id] ??
      (entry.name !== entry.id ? this.savedSecretKeys[entry.name] : undefined)
    );
  }

  /** 把已保存配置脱敏成可下发形态；无 schema 且无记录时整体隐藏（返回空对象）。 */
  private redactSavedConfig(
    schema: ManagedUserPlugin['schema'],
    saved: Record<string, unknown> | undefined,
    fallbackKeys: string[] | undefined,
  ): { config: Record<string, unknown>; configHidden: boolean } {
    const filled = fillSchemaDefaults(schema, saved);
    if (schema) return { config: redactSchemaSecrets(schema, filled), configHidden: false };
    if (fallbackKeys !== undefined) {
      return {
        config: redactSchemaSecrets(undefined, filled, fallbackKeys),
        configHidden: false,
      };
    }
    // 没有可信 schema 记录：不知道哪些是密钥，整体不返回配置（避免明文下发）。
    return { config: {}, configHidden: Object.keys(filled).length > 0 };
  }

  private getSavedConfigForEntry(entry: ManagedUserPlugin, configs = this.savedConfigs): SavedPluginConfig | undefined {
    return (
      configs[entry.id] ??
      (entry.name !== entry.id ? configs[entry.name] : undefined)
    );
  }

  private scanPluginFiles(): string[] {
    return listPluginTargets(this.pluginsDir).map((target) => target.relPath);
  }

  private ensureEntry(file: string): ManagedUserPlugin {
    const safeFile = assertSafePluginFile(file);
    let entry = this.managed.get(safeFile);
    if (!entry) {
      const id = pluginIdOfSafeFile(safeFile);
      const cfg = this.savedConfigs[id];
      entry = {
        file: safeFile,
        id,
        name: id,
        enabled: cfg?.enabled !== false,
        status: 'disabled',
      };
      this.managed.set(safeFile, entry);
    }
    return entry;
  }

  /** 清理已被删除且未运行的旧条目。 */
  private pruneStaleEntries(): void {
    for (const [file, item] of this.managed) {
      if (fs.existsSync(path.join(this.pluginsDir, file))) continue;
      if (item.disposalError || this.fileLocks.has(file)) continue;
      if (!item.fiber) {
        this.managed.delete(file);
        continue;
      }
      void this.withFileLock(file, async () => {
        if (fs.existsSync(path.join(this.pluginsDir, file))) return;
        await this.unloadEntry(item);
        this.managed.delete(file);
      }).catch(() => {});
    }
  }

  private resolveSafePluginFile(idOrFile: string): string {
    this.pruneStaleEntries();
    for (const item of this.managed.values()) {
      if (item.file === idOrFile || item.id === idOrFile || item.name === idOrFile) {
        return item.file;
      }
    }
    return assertSafePluginFile(idOrFile);
  }

  async loadAllUserPlugins(): Promise<void> {
    const files = this.scanPluginFiles();
    for (const file of files) {
      await this.withFileLock(file, async () => {
        const entry = this.ensureEntry(file);
        if (!entry.enabled) {
          entry.status = 'disabled';
          return;
        }
        await this.reloadUnlocked(file).catch(() => {});
      });
    }
  }

  private async unloadEntry(entry: ManagedUserPlugin): Promise<void> {
    if (entry.disposalError) throw new Error(entry.disposalError);
    const previous = entry.fiber;
    if (!previous) return;
    try {
      await disposePluginFiber(previous);
      entry.fiber = undefined;
    } catch (error) {
      entry.status = 'failed';
      entry.disposalError = `Cannot confirm plugin "${entry.file}" stopped: ${redactLogText(error instanceof Error ? error.message : String(error))}`;
      entry.error = entry.disposalError;
      console.error(entry.error);
      throw new Error(entry.error);
    }
  }

  private async loadEntry(entry: ManagedUserPlugin, revision: string, options: { config?: Record<string, unknown>; restoredConfig?: Record<string, unknown> }): Promise<void> {
    this.assertRunning();

    try {
      const fullPath = path.join(this.pluginsDir, entry.file);
      const source = resolvePluginSnapshot(this.workingHistoryDir, entry.file, revision).entry;
      const mod = entry.file.endsWith('/index.ts')
        ? await importPluginDirectory(this.pluginsDir, entry.id, this.importNonce++, path.dirname(source))
        : await importPluginModule(fullPath, this.importNonce++, source);
      this.assertRunning();

      const sourceManifest = entry.file.endsWith('/index.ts')
        ? readPluginManifest(path.dirname(path.dirname(source)), path.basename(path.dirname(source)))
        : readPluginManifest(this.pluginsDir, entry.id);
      const manifest = mergeManifest(mod, sourceManifest);
      const compat = checkContractCompatibility(manifest);
      entry.manifest = manifest;
      if (!compat.ok) {
        entry.status = 'failed';
        entry.error = compat.reason;
        throw new Error(compat.reason);
      }

      const normalized = normalizePluginModule(mod, entry.id);
      entry.name = normalized.name;
      entry.schema = mod.schema;
      // 只要模块导入成功拿到 schema 就记下 secret 键名（即使随后 apply 抛错，
      // 这份记录也能保证旧配置不会明文下发）。
      this.recordSchemaSecretKeys(entry);

      const configured = options.config ?? this.getSavedConfigForEntry(entry)?.config;
      const resolvedConfig = structuredClone(options.restoredConfig ?? fillSchemaDefaults(mod.schema, configured));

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
      } catch (error) {
        entry.fiber = pending;
        try {
          await this.unloadEntry(entry);
        } catch {
          throw new Error(`${redactLogText(error instanceof Error ? error.message : String(error))}. ${entry.disposalError}`);
        }
        throw error;
      }
      this.assertRunning();
      entry.fiber = fork;
      entry.status = 'running';
      entry.error = undefined;
      this.workingSnapshots.set(entry.file, { revision, config: resolvedConfig });
    } catch (err) {
      entry.status = 'failed';
      entry.error = err instanceof Error ? err.message : String(err);
      console.error(`[pluginManager] failed to load "${entry.file}":`, err);
    }
  }

  private get workingHistoryDir(): string {
    return path.join(this.historyDir, '.working');
  }

  private async reloadUnlocked(safeFile: string, options: { snapshot?: string; config?: Record<string, unknown> } = {}): Promise<void> {
    const entry = this.ensureEntry(safeFile);
    if (entry.disposalError) throw new Error(entry.disposalError);
    const requestedSnapshot = options.snapshot;
    if (!entry.enabled) {
      await this.unloadEntry(entry);
      this.ownerCtx.get('pipeline')?.setToolPolicySourceAvailable(entry.name, null);
      this.assertRunning();
      if (requestedSnapshot !== undefined) {
        const staged = preparePluginSnapshotRestore(this.pluginsDir, this.historyDir, safeFile, requestedSnapshot);
        try { staged.restore(); } finally { staged.dispose(); }
      }
      entry.status = 'disabled';
      return;
    }

    const previous = this.workingSnapshots.get(safeFile);
    let recovery: ReturnType<typeof preparePluginSnapshotRestore> | undefined;
    let candidate: ReturnType<typeof preparePluginSnapshotRestore> | undefined;
    try {
      let revision: string;
      try {
        if (entry.fiber && !previous) throw new Error('Last working snapshot is missing');
        if (previous) recovery = preparePluginSnapshotRestore(this.pluginsDir, this.workingHistoryDir, safeFile, previous.revision);
        const source = requestedSnapshot === undefined ? undefined : resolvePluginSnapshot(this.historyDir, safeFile, requestedSnapshot).entry;
        revision = createPluginSnapshot(this.pluginsDir, this.workingHistoryDir, safeFile, source, previous?.revision);
        if (requestedSnapshot !== undefined) {
          candidate = preparePluginSnapshotRestore(this.pluginsDir, this.workingHistoryDir, safeFile, revision);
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
      if (previous && recovery && !entry.disposalError) {
        try {
          recovery.restore();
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
      if (!this.disposed && this.ownerCtx.fiber.state === ACTIVE_FIBER_STATE) {
        this.ownerCtx.emit('plugin/reloaded', safeFile);
      }
    }
  }

  list(): { file: string; enabled: boolean; status: 'running' | 'failed' | 'disabled' }[] {
    this.pruneStaleEntries();
    for (const file of this.scanPluginFiles()) {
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
    for (const file of this.scanPluginFiles()) {
      this.ensureEntry(file);
    }

    const coreItems: DetailedPluginInfo[] = this.coreMetas.map((meta) => {
      const status = meta.enabled === false ? { status: 'disabled' as const } : meta.getStatus?.() ?? { status: 'running' as const };
      const saved = this.savedConfigs[meta.name];
      const redacted = this.redactSavedConfig(
        meta.schema,
        saved?.config,
        meta.schema ? undefined : this.savedSecretKeys[meta.name],
      );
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
        const saved = this.getSavedConfigForEntry(item);
        const redacted = this.redactSavedConfig(
          item.schema,
          saved?.config,
          item.schema ? undefined : this.secretKeysForEntry(item),
        );
        const status = userPluginStatus(item);
        return {
          id: item.id,
          file: item.file,
          name: item.name,
          isCore: false,
          enabled: item.enabled,
          status,
          error: item.error ?? (status === 'failed' ? 'Plugin activation failed' : undefined),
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
    return this.withFileLock(safeFile, () => this.reloadUnlocked(safeFile));
  }

  async setEnabled(file: string, on: boolean): Promise<void> {
    const safeFile = this.resolveSafePluginFile(file);
    return this.withFileLock(safeFile, async () => {
      const entry = this.ensureEntry(safeFile);
      const prevCfg = this.getSavedConfigForEntry(entry);
      this.persistSavedConfig(entry.id, {
        ...(prevCfg ?? {}),
        enabled: on,
      }, entry);

      await this.setUserPluginEnabled(entry, on);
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
      this.ownerCtx.emit('plugin/reloaded', entry.file);
    }
  }

  async savePluginConfig(
    idOrFile: string,
    newConfig: Record<string, unknown>,
  ): Promise<ConfigActivationResult> {
    const core = this.coreMetas.find((m) => m.name === idOrFile);
    if (core) {
      return this.withFileLock(core.name, async () => {
        const prevConfig = this.savedConfigs[core.name]?.config;
        const fallbackKeys = core.schema ? undefined : this.savedSecretKeys[core.name];
        if (!core.schema && fallbackKeys === undefined && Object.keys(prevConfig ?? {}).length > 0) {
          throw new Error(
            `核心插件「${core.name}」缺少配置 Schema 记录，已拒绝保存以免覆盖现有密钥；请重启 Bot 让内核重新注入 Schema 后再保存。`,
          );
        }
        assertPluginConfigNumberConstraints(core.schema, newConfig);
        const merged = mergeSchemaSecrets(core.schema, newConfig, prevConfig, fallbackKeys);
        const filtered = core.schema ? filterConfigBySchema(core.schema, merged) : merged;
        this.persistSavedConfig(core.name, {
          ...(this.savedConfigs[core.name] ?? {}),
          enabled: true,
          config: filtered,
        });
        return this.applyCoreConfig(core, filtered, true);
      });
    }

    const safeFile = this.resolveSafePluginFile(idOrFile);
    return this.withFileLock(safeFile, async () => {
      const entry = this.ensureEntry(safeFile);
      const prevCfg = this.getSavedConfigForEntry(entry);
      const fallbackKeys = entry.schema ? undefined : this.secretKeysForEntry(entry);
      if (!entry.schema && fallbackKeys === undefined) {
        // 没有 schema 也没有历史键名记录：无法分辨哪些是密钥，写入可能把哨兵字面量
        // 当值存盘或覆盖真值，因此拒绝保存并给出可操作的下一步。
        throw new Error(
          `插件「${entry.name || entry.id}」尚未成功加载且没有可信的配置字段记录，已拒绝保存；请先在插件页启用或修复该插件并热重载，成功加载后再保存配置。`,
        );
      }
      const {
        __rootDir: _r,
        __dataDir: _d,
        __systemSettings: _s,
        ...cleanCfg
      } = newConfig;
      assertPluginConfigNumberConstraints(entry.schema, cleanCfg);
      const merged = mergeSchemaSecrets(entry.schema, cleanCfg, prevCfg?.config, fallbackKeys);
      this.persistSavedConfig(entry.id, {
        ...(prevCfg ?? {}),
        enabled: entry.enabled,
        config: entry.schema ? filterConfigBySchema(entry.schema, merged) : merged,
      }, entry);

      if (entry.enabled) {
        try {
          await this.reloadUnlocked(safeFile);
          return { reloaded: true, requiresRestart: false };
        } catch (error) {
          return {
            reloaded: false,
            requiresRestart: false,
            activationFailed: true,
            restored: error instanceof PluginReloadError && error.restored,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
      return { reloaded: false, requiresRestart: false };
    });
  }

  private configTarget(idOrFile: string) {
    const core = this.coreMetas.find((meta) => meta.name === idOrFile);
    if (core) return { key: core.name, schema: core.schema, core };
    const file = this.resolveSafePluginFile(idOrFile);
    if (!fs.existsSync(path.join(this.pluginsDir, file))) throw new Error('配置目标不可用');
    const entry = this.ensureEntry(file);
    return { key: file, schema: entry.schema, entry };
  }

  private selectConfigFields(schema: PluginConfigSchema | undefined, saved: Record<string, unknown> | undefined, fields: readonly string[]) {
    if (!schema) throw new Error('配置目标缺少可信 Schema');
    for (const key of fields) {
      const field = Object.hasOwn(schema.fields, key) ? schema.fields[key] : undefined;
      if (!field || (field.type === 'string' && field.secret)) throw new Error('配置字段不可访问');
    }
    return Object.fromEntries(fields.filter((key) => saved && Object.hasOwn(saved, key)).map((key) => [key, structuredClone(saved?.[key])]));
  }

  getConfigFields(idOrFile: string, fields: readonly string[]): Record<string, unknown> {
    const target = this.configTarget(idOrFile);
    const saved = target.entry ? this.getSavedConfigForEntry(target.entry) : this.savedConfigs[target.key];
    return this.selectConfigFields(target.schema, saved?.config, fields);
  }

  async patchConfigFields(idOrFile: string, patch: Record<string, unknown>, expected: Record<string, unknown>) {
    const { key } = this.configTarget(idOrFile);
    const proposed = structuredClone(patch);
    const previous = structuredClone(expected);
    const fields = Object.keys(proposed);
    return this.withFileLock(key, async () => {
      const { core, entry, schema } = this.configTarget(idOrFile);
      const saved = entry ? this.getSavedConfigForEntry(entry) : this.savedConfigs[key];
      if (this.disposed || fields.length === 0 || !schema
        || !isDeepStrictEqual(this.selectConfigFields(schema, saved?.config, fields), previous)) {
        throw new Error('配置已变更，请重新发起提案');
      }
      assertPluginConfigNumberConstraints(schema, proposed);
      for (const field of fields) {
        if (!isSchemaFieldValueValid(schema.fields[field]!, proposed[field])) throw new Error('配置字段值无效');
      }
      const config = { ...saved?.config, ...proposed };
      const requiresRestart = configChangesRequireRestart(schema, saved?.config, config);
      const id = entry?.id ?? key;
      this.persistSavedConfig(id, { ...saved, enabled: entry?.enabled ?? true, config }, entry);
      // Persistence succeeded. Report activation separately if reload fails.
      if (core) return this.applyCoreConfig(core, config, true);
      try {
        if (entry?.enabled) {
          await this.reloadUnlocked(entry.file);
          return { reloaded: true, requiresRestart: false };
        }
      } catch {
        return { reloaded: false, requiresRestart: true };
      }
      return { reloaded: false, requiresRestart };
    });
  }

  listSnapshots(file: string): string[] {
    const safeFile = this.resolveSafePluginFile(file);
    return listPluginSnapshots(this.historyDir, safeFile);
  }

  async snapshot(file: string): Promise<string> {
    const safeFile = this.resolveSafePluginFile(file);
    return this.withFileLock(safeFile, async () =>
      createPluginSnapshot(this.pluginsDir, this.historyDir, safeFile),
    );
  }

  async rollback(file: string, ts?: string): Promise<void> {
    const safeFile = this.resolveSafePluginFile(file);
    return this.withFileLock(safeFile, async () => {
      const { revision } = resolvePluginSnapshot(this.historyDir, safeFile, ts);
      await this.reloadUnlocked(safeFile, { snapshot: revision });
    });
  }
}
