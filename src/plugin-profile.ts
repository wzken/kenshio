import type { Plugin } from '@deepseek-ai/cordis';
import { pluginLogger, type Context, type PluginConfigSchema } from './contracts.ts';
import type { ReservedApiRoute } from './plugins/webui/http-utils.ts';
import type { CorePluginMeta } from './plugins/webui/plugin-utils.ts';

export interface PluginProfileEntry {
  plugin: Plugin & {
    name: string;
    schema?: PluginConfigSchema;
    studioRoutes?: readonly Omit<ReservedApiRoute, 'owner'>[];
  };
  config?: unknown;
  services: readonly string[];
  hotReload?: (ctx: Context, config: Record<string, unknown>) => void | Promise<void>;
}

export type ReadSavedPluginConfig = (name: string, schema: PluginConfigSchema) => Record<string, unknown>;
export type MountedProfilePlugins = Map<string, Context['fiber']>;

export function describeProfilePlugins(
  ctx: Context,
  entries: readonly PluginProfileEntry[],
  mounted: MountedProfilePlugins,
): CorePluginMeta[] {
  const names = new Set<string>();
  return entries.map(({ plugin, hotReload }) => {
    if (names.has(plugin.name)) throw new Error(`Duplicate core plugin name: ${plugin.name}`);
    names.add(plugin.name);
    return {
      name: plugin.name,
      schema: plugin.schema,
      getStatus: () => ({ status: isProfilePluginActive(mounted, plugin.name) ? 'running' : 'disabled' }),
      ...(hotReload && { hotReload: (config: Record<string, unknown>) => hotReload(ctx, config) }),
    };
  });
}

// Cordis declares FiberState as a const enum and does not export a runtime value.
const ACTIVE_FIBER_STATE: Context['fiber']['state'] = 2;

export function isProfilePluginActive(mounted: MountedProfilePlugins, name: string): boolean {
  return mounted.get(name)?.state === ACTIVE_FIBER_STATE;
}

export async function mountPluginProfile(
  ctx: Context,
  label: string,
  profile: readonly PluginProfileEntry[],
  requiredServices: readonly string[],
  mountedPlugins: MountedProfilePlugins,
  finalEntries: readonly PluginProfileEntry[] = [],
): Promise<void> {
  const mounted: Array<[string, Context['fiber']]> = [];
  async function mount(entries: readonly PluginProfileEntry[]): Promise<void> {
    for (const { plugin, config, services } of entries) {
      const fiber = ctx.plugin(plugin, config);
      mounted.push([plugin.name, fiber]);
      mountedPlugins.set(plugin.name, fiber);
      await fiber;
      if (fiber.state !== ACTIVE_FIBER_STATE) {
        throw new Error(`${label} profile plugin ${plugin.name} did not activate. Check its Cordis dependencies and Profile order.`);
      }
      for (const service of services) {
        if (!ctx.get(service) || ![...fiber.provisions].some((impl) => impl.name === service)) {
          throw new Error(`${plugin.name} did not provide ${service}`);
        }
      }
    }
  }
  try {
    await mount(profile);
    for (const service of requiredServices) {
      if (!ctx.get(service)) throw new Error(`${label} profile missing required service: ${service}`);
    }
    await mount(finalEntries);
  } catch (error) {
    for (const [name, fiber] of mounted.reverse()) {
      try {
        await fiber.dispose();
      } catch (cleanupError) {
        pluginLogger(ctx, 'plugin-profile').error(`Failed to dispose ${name} during ${label} profile rollback`, cleanupError);
      } finally {
        if (mountedPlugins.get(name) === fiber) mountedPlugins.delete(name);
      }
    }
    throw error;
  }
}
