import type { Context, PluginConfigSchema } from './contracts.ts';
import { describeProfilePlugins, isProfilePluginActive, mountPluginProfile, type MountedProfilePlugins, type PluginProfileEntry, type ReadSavedPluginConfig } from './plugin-profile.ts';
import * as webui from './plugins/webui/index.ts';
import type { WebuiPluginConfig } from './plugins/webui/index.ts';
import type { ReservedApiRoute } from './plugins/webui/http-utils.ts';
import * as pluginManager from './plugins/webui/plugin-manager.ts';
import type { PluginManagerConfig } from './plugins/webui/plugin-manager.ts';
import type { CorePluginMeta } from './plugins/webui/plugin-utils.ts';
import * as onebot from './plugins/adapter-onebot/index.ts';
import * as telegram from './plugins/adapter-telegram/index.ts';
import type { PlatformRuntimeConfig } from './plugins/platform-runtime.ts';
import type { MediaRuntimeConfig } from './plugins/media-runtime.ts';
import type { TurnRuntimeConfig } from './plugins/turn-runtime.ts';
import type { Config as ProactiveRuntimeConfig } from './plugins/proactive-runtime.ts';
import type { Config as MaintenanceRuntimeConfig } from './plugins/maintenance-runtime.ts';
import type { AdapterLifecycleConfig } from './plugins/adapter-lifecycle.ts';
import * as platformRuntime from './plugins/platform-runtime.ts';
import * as mediaRuntime from './plugins/media-runtime.ts';
import * as governanceRuntime from './plugins/governance/index.ts';
import * as turnRuntime from './plugins/turn-runtime.ts';
import * as jobsRuntime from './plugins/jobs/index.ts';
import * as proactiveRuntime from './plugins/proactive-runtime.ts';
import * as maintenanceRuntime from './plugins/maintenance-runtime.ts';
import * as adapterLifecycleRuntime from './plugins/adapter-lifecycle.ts';
import * as mediaStudio from './studio/media-registration.ts';
import * as chatConfig from './plugins/chat-config/index.ts';
import * as userPluginLoader from './plugins/user-plugin-loader.ts';

export type RuntimeProfileEntry = PluginProfileEntry;

export function composeStudioApiRoutes(plugins: readonly PluginProfileEntry['plugin'][]): readonly ReservedApiRoute[] {
  const routes: ReservedApiRoute[] = [];
  const keys = new Set<string>();
  for (const plugin of plugins) {
    if (!plugin.studioRoutes?.length) continue;
    if (typeof plugin !== 'object' || typeof plugin.apply !== 'function') {
      throw new Error(`Studio routes require an object plugin with apply: ${plugin.name}`);
    }
    for (const { method: declaredMethod, path, maxBodyBytes, uploadContentTypes, ignoreBody, bodyError } of plugin.studioRoutes) {
      const method = declaredMethod.toUpperCase();
      const key = `${method} ${path}`;
      if (keys.has(key)) throw new Error(`Duplicate Studio API route: ${key}`);
      keys.add(key);
      routes.push({ method, path, maxBodyBytes, uploadContentTypes, ignoreBody, bodyError, owner: plugin });
    }
  }
  return routes;
}

export interface RuntimeProfileOptions {
  dataDir: string;
  maxInboundAudioBytes?: number;
  enableProactive: boolean;
  cacheMaxMb: () => number;
  webuiConfig: WebuiPluginConfig;
  savedConfig?: ReadSavedPluginConfig;
}

export function defaultRuntimeProfile(options: RuntimeProfileOptions): readonly RuntimeProfileEntry[] {
  const saved = (plugin: { name: string; schema: PluginConfigSchema }) => options.savedConfig?.(plugin.name, plugin.schema) ?? {};
  const rootDir = options.webuiConfig.rootDir ?? process.cwd();
  return [
    {
      plugin: pluginManager,
      config: { rootDir, dataDir: options.dataDir } satisfies PluginManagerConfig,
      services: ['pluginManager'],
    },
    {
      plugin: webui,
      config: { ...saved(webui), rootDir, dataDir: options.dataDir, ...options.webuiConfig },
      services: ['webui'],
    },
    {
      plugin: platformRuntime,
      config: { maxInboundAudioBytes: options.maxInboundAudioBytes } satisfies PlatformRuntimeConfig,
      services: ['platform'],
    },
    {
      plugin: mediaRuntime,
      config: { ...saved(mediaRuntime), dataDir: options.dataDir, maxInboundAudioBytes: options.maxInboundAudioBytes } satisfies MediaRuntimeConfig,
      services: ['media'],
    },
    {
      plugin: governanceRuntime,
      config: { ...saved(governanceRuntime), dataDir: options.dataDir },
      services: ['governance'],
      hotReload: (ctx, config) => ctx.governance.updateConfig?.(config),
    },
    {
      plugin: turnRuntime,
      config: { maxInboundAudioBytes: options.maxInboundAudioBytes } satisfies TurnRuntimeConfig,
      services: ['graph', 'actor', 'effects', 'ingress'],
    },
    {
      plugin: jobsRuntime, config: saved(jobsRuntime), services: ['jobs'],
      hotReload: (ctx, config) => ctx.jobs.updateConfig?.(config),
    },
    {
      plugin: proactiveRuntime,
      config: { enableProactive: options.enableProactive } satisfies ProactiveRuntimeConfig,
      services: ['feedback', 'proactive'],
    },
    {
      plugin: maintenanceRuntime,
      config: { dataDir: options.dataDir, cacheMaxMb: options.cacheMaxMb } satisfies MaintenanceRuntimeConfig,
      services: ['updates'],
    },
    {
      plugin: adapterLifecycleRuntime,
      config: { dataDir: options.dataDir, onebot: saved(onebot), telegram: saved(telegram) } satisfies AdapterLifecycleConfig,
      services: ['adapterLifecycle'],
    },
    { plugin: mediaStudio, config: {}, services: [] },
    {
      plugin: chatConfig,
      services: [],
    },
    { plugin: userPluginLoader, services: [] },
  ];
}

const REQUIRED_RUNTIME_SERVICES = ['pluginManager', 'platform', 'media', 'governance', 'graph', 'actor', 'effects', 'ingress'] as const;

export async function mountRuntimeProfile(
  ctx: Context,
  profile: readonly RuntimeProfileEntry[],
  precedingEntries: readonly PluginProfileEntry[],
  mounted: MountedProfilePlugins,
  loadUserPlugins: boolean,
): Promise<void> {
  const selected = loadUserPlugins ? profile : profile.filter(({ plugin }) => plugin !== userPluginLoader);
  const coreProfile = [...precedingEntries, ...selected];
  const metas = describeProfilePlugins(ctx, coreProfile, mounted);
  if (!metas.some(({ name }) => name === chatConfig.name)) metas.push({ name: chatConfig.name, enabled: false });
  const adaptersEnabled = selected.some(({ plugin }) => plugin === adapterLifecycleRuntime);
  for (const [plugin, key] of [[onebot, 'onebot'], [telegram, 'telegram']] as const) {
    if (metas.some(({ name }) => name === plugin.name)) {
      if (adaptersEnabled) throw new Error(`Duplicate core plugin name: ${plugin.name}`);
      continue;
    }
    const meta: CorePluginMeta = { name: plugin.name, schema: plugin.schema, enabled: adaptersEnabled };
    if (adaptersEnabled) {
      meta.hotReload = (config) => ctx.adapterLifecycle[key].hotReload(config);
      meta.getStatus = () => isProfilePluginActive(mounted, adapterLifecycleRuntime.name)
        ? ctx.get('adapterLifecycle')?.[key].status() ?? { status: 'failed', error: 'Adapter lifecycle unavailable' }
        : { status: 'disabled' };
    }
    metas.push(meta);
  }

  const entries = selected.map((entry) => {
    if (entry.plugin === pluginManager) {
      return { ...entry, config: { ...entry.config as PluginManagerConfig, corePlugins: metas } };
    }
    if (entry.plugin === webui) {
      return { ...entry, config: { ...entry.config as WebuiPluginConfig, reservedApiRoutes: composeStudioApiRoutes(coreProfile.map(({ plugin }) => plugin)) } };
    }
    return entry;
  });
  const coreEntries = entries.filter(({ plugin }) => plugin !== userPluginLoader);
  const loader = entries.find(({ plugin }) => plugin === userPluginLoader);
  await mountPluginProfile(ctx, 'Runtime', coreEntries, REQUIRED_RUNTIME_SERVICES, mounted, loader ? [loader] : []);
}
