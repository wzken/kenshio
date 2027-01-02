import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Context,
  pluginLogger,
  type SchemaField,
} from './contracts.ts';
import { isSchemaFieldValueValid } from './plugin-kit.ts';
import { recoverInterruptedTurns } from './ledger/schema.ts';
import * as conversationCore from './plugins/conversation-core.ts';
import { defaultMemoryProfile, mountMemoryProfile, type MemoryProfileEntry } from './memory-profile.ts';
import { defaultRuntimeProfile, mountRuntimeProfile, type RuntimeProfileEntry } from './runtime-profile.ts';
import { defaultFoundationProfile, mountFoundationProfile, type FoundationProfileEntry } from './foundation-profile.ts';
import { readSystemSettings } from './runtime/system-settings.ts';
import { installUpdateIdle } from './runtime/update-idle.ts';
import { readSavedPluginConfigs } from './runtime/plugin-config-file.ts';
import { pluginIdOfSafeFile } from './runtime/plugin-targets.ts';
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
    if (RESERVED_CORE_CONFIG_KEYS.has(key) || (allowed && !allowed.has(key))) throw new TypeError(`不支持的核心配置项 ${key}`);
    const field = schema?.fields[key];
    if (field?.type === 'boolean' && field.requiresRestart && typeof value !== 'boolean') {
      throw new TypeError(`配置项 ${key} 必须是布尔值，拒绝按默认值启用`);
    }
    if (field && !isSchemaFieldValueValid(field, value)) throw new TypeError(`配置项 ${key} 格式无效`);
    out[key] = value;
  }
  return out;
}

export async function createKernel(options: KernelOptions = {}): Promise<Context> {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const rootDir = options.rootDir ?? process.env.KENSHIO_ROOT_DIR ?? defaultRoot;
  const dataDir = path.join(rootDir, 'data');
  const safeMode = options.safeMode ?? process.env.KENSHIO_SAFE_MODE === '1';
  const loadUserPlugins = options.loadUserPlugins ?? !safeMode;
  const saved = readSavedPluginConfigs(path.join(dataDir, 'plugin-configs.json')) ?? {};
  const savedConfig: ReadSavedPluginConfig = (name, schema) => sanitizeSavedCoreConfig(saved[name]?.config, schema);
  const systemSettings = readSystemSettings(dataDir);
  const memoryProfile = options.memoryProfile ?? defaultMemoryProfile(() => readSystemSettings(dataDir).timezone, savedConfig);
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
    if (memoryProfile.some(({ plugin }) => plugin === conversationCore)) recoverInterruptedTurns(ctx.storage.db, Date.now());
    const runtimeProfile: readonly RuntimeProfileEntry[] = options.runtimeProfile ?? defaultRuntimeProfile({
      dataDir,
      ...(options.maxInboundAudioBytes ? { maxInboundAudioBytes: options.maxInboundAudioBytes } : {}),
      enableProactive: true,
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
    const build = ctx.get('updates')?.status().current;
    if (build?.distribution === 'archive' && build.revision && process.env.KENSHIO_SMOKE_EXIT !== '1') {
      const stop = installUpdateIdle(ctx, rootDir, build.revision, build.version);
      ctx.on('bot/before-shutdown', async () => stop());
      ctx.effect(() => stop);
    }
    if (!loadUserPlugins) kernelLog.warn('Startup user plugin loading disabled');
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
