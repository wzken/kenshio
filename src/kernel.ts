import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Context,
  pluginLogger,
  type SchemaField,
} from './contracts.ts';
import { isSchemaFieldValueValid } from './plugin-kit.ts';
import { defaultMemoryProfile, mountMemoryProfile, type MemoryProfileEntry } from './memory-profile.ts';
import { defaultRuntimeProfile, mountRuntimeProfile, type RuntimeProfileEntry } from './runtime-profile.ts';
import { defaultFoundationProfile, mountFoundationProfile, type FoundationProfileEntry } from './foundation-profile.ts';
import { readSystemSettings } from './plugins/webui/system-settings.ts';
import { pluginIdOfSafeFile } from './plugins/webui/plugin-targets.ts';
import type { MountedProfilePlugins, ReadSavedPluginConfig } from './plugin-profile.ts';


export interface KernelOptions {
  rootDir?: string;
  foundationProfile?: readonly FoundationProfileEntry[];
  memoryProfile?: readonly MemoryProfileEntry[];
  runtimeProfile?: readonly RuntimeProfileEntry[];
  safeMode?: boolean;
  loadUserPlugins?: boolean;
  registerSignalHandlers?: boolean;
  webuiListen?: boolean;
  webuiPort?: number;
  webuiPassword?: string;
  webuiAuthDisabled?: boolean;
  /** 入站语音上限（字节）；缺省 15MB，同时约束 PlatformManager 与 MediaVault 富化。 */
  maxInboundAudioBytes?: number;
  onWebuiListening?: (port: number) => void;
}

interface SavedPluginConfigEntry { enabled?: boolean; config?: Record<string, unknown> }
const RESERVED_CORE_CONFIG_KEYS = new Set([
  'dataDir', 'rootDir', 'fetchImpl', 'exitFn', 'adminsPath', 'safeMode', 'registerSignalHandlers',
  'listen', 'password', 'authDisabled', 'corePlugins', 'onListening', 'imageResizer', 'workerPath',
  '__rootDir', '__dataDir',
]);

function sanitizeSavedCoreConfig(raw: Record<string, unknown> | undefined, schema?: { fields: Record<string, SchemaField> }): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const allowed = schema?.fields ? new Set(Object.keys(schema.fields)) : undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (RESERVED_CORE_CONFIG_KEYS.has(key)) continue;
    if (allowed && !allowed.has(key)) continue;
    const field = schema?.fields[key];
    if (field && !isSchemaFieldValueValid(field, value)) continue;
    out[key] = value;
  }
  return out;
}

function readPluginConfigs(dataDir: string): Record<string, SavedPluginConfigEntry> {
  try {
    const file = path.join(dataDir, 'plugin-configs.json');
    if (!fs.existsSync(file)) return {};
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, SavedPluginConfigEntry>) : {};
  } catch { return {}; }
}

/**
 * v2 回合链开关：v2.1.11 起 v1 `pipeline.dispatch` 已删除，入站恒走 v2 主链；
 * 显式 `KENSHIO_V2_TURN=0` 仍保留为「关闭主动任务」的运维开关（不再回滚执行器）。
 */
export function v2TurnEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.KENSHIO_V2_TURN ?? '1').trim() !== '0';
}

export async function createKernel(options: KernelOptions = {}): Promise<Context> {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const rootDir = options.rootDir ?? process.env.KENSHIO_ROOT_DIR ?? defaultRoot;
  const dataDir = path.join(rootDir, 'data');
  const safeMode = options.safeMode ?? process.env.KENSHIO_SAFE_MODE === '1';
  const loadUserPlugins = options.loadUserPlugins ?? !safeMode;
  const v2Turn = v2TurnEnabled();
  const saved = readPluginConfigs(dataDir);
  const savedConfig: ReadSavedPluginConfig = (name, schema) => sanitizeSavedCoreConfig(saved[name]?.config, schema);
  const systemSettings = readSystemSettings(dataDir);
  const memoryProfile = options.memoryProfile ?? defaultMemoryProfile(() => readSystemSettings(dataDir).timezone);
  const foundationProfile = options.foundationProfile ?? defaultFoundationProfile({
    dataDir,
    safeMode,
    registerSignalHandlers: options.registerSignalHandlers ?? true,
    httpProxy: systemSettings.httpProxy,
    noProxy: systemSettings.noProxy,
    savedConfig,
  });
  const ctx = new Context();
  const mounted: MountedProfilePlugins = new Map();
  try {
    await mountFoundationProfile(ctx, foundationProfile, mounted);
    const kernelLog = pluginLogger(ctx, 'kernel');
    await mountMemoryProfile(ctx, memoryProfile, mounted);
    const runtimeProfile: readonly RuntimeProfileEntry[] = options.runtimeProfile ?? defaultRuntimeProfile({
      dataDir,
      ...(options.maxInboundAudioBytes ? { maxInboundAudioBytes: options.maxInboundAudioBytes } : {}),
      timezone: systemSettings.timezone,
      enableProactive: v2Turn,
      cacheMaxMb: () => readSystemSettings(dataDir).cacheMaxMb,
      webuiConfig: {
        rootDir, dataDir,
        listen: options.webuiListen ?? true,
        ...(options.webuiPort !== undefined ? { port: options.webuiPort } : {}),
        password: options.webuiPassword,
        authDisabled: options.webuiAuthDisabled,
        onListening: options.onWebuiListening,
      },
      savedConfig,
    });
    await mountRuntimeProfile(ctx, runtimeProfile, [...foundationProfile, ...memoryProfile], mounted, loadUserPlugins);
    if (!loadUserPlugins) kernelLog.warn('Startup user plugin loading disabled');
    if (!v2Turn) {
      kernelLog.warn('KENSHIO_V2_TURN=0 ignored: v1 pipeline.dispatch was removed in 2.1.11; inbound always uses the v2 turn chain (proactive jobs stay disabled)');
    }
    return ctx;
  } catch (error) {
    await ctx.root.fiber.dispose();
    throw error;
  }
}

function resolveEntryRealPath(target: string): string {
  try { return fs.realpathSync(target); } catch { return path.resolve(target); }
}

export function isKernelEntryPoint(argv1: string | undefined, moduleUrl: string | undefined): boolean {
  if (!argv1 || !moduleUrl) return false;
  const modulePath = String(moduleUrl).startsWith('file:') ? fileURLToPath(moduleUrl) : String(moduleUrl);
  return resolveEntryRealPath(argv1) === resolveEntryRealPath(modulePath);
}

if (isKernelEntryPoint(process.argv[1], import.meta.url)) {
  createKernel()
    .then(async (ctx) => {
      const log = pluginLogger(ctx, 'kernel');
      log.info(`Kenshio started (safeMode=${ctx.lifecycle.safeMode})`);
      if (process.env.KENSHIO_SMOKE_EXIT === '1') {
        try {
          const plugins = ctx.pluginManager.list().map(({ file, status }) => ({ id: pluginIdOfSafeFile(file), status }));
          const failed = plugins.filter(({ status }) => status === 'failed');
          if (failed.length > 0) throw new Error(`${failed.length} user plugin(s) failed to load: ${failed.map(({ id }) => id).join(',')}`);
          console.log(`[kernel-smoke] ${JSON.stringify({ plugins })}`);
        } finally {
          await ctx.root.fiber.dispose();
        }
      }
    })
    .catch((err) => {
      console.error('[kernel] fatal startup error:', err);
      process.exit(1);
    });
}
