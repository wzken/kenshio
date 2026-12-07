import type { Context } from './contracts.ts';
import { mountPluginProfile, type MountedProfilePlugins, type PluginProfileEntry, type ReadSavedPluginConfig } from './plugin-profile.ts';
import * as memorySystem from './plugins/memory-system.ts';

export interface MemoryProfileEntry extends PluginProfileEntry {
  services: readonly ('cognitive' | 'recentHistory' | 'workingMemory' | 'recall' | 'distiller' | 'embeddingBackfill')[];
}

export function defaultMemoryProfile(
  timezone: () => string | undefined = () => undefined,
  savedConfig?: ReadSavedPluginConfig,
): readonly MemoryProfileEntry[] {
  return [{
    plugin: memorySystem,
    config: { ...memorySystem.readMemorySystemConfig(savedConfig?.(memorySystem.name, memorySystem.schema) ?? {}), timezone },
    services: ['cognitive', 'recentHistory', 'workingMemory', 'recall', 'distiller', 'embeddingBackfill'],
  }];
}

const REQUIRED_SERVICES = ['cognitive', 'recentHistory', 'workingMemory'] as const;

export function mountMemoryProfile(ctx: Context, profile: readonly MemoryProfileEntry[], mounted: MountedProfilePlugins): Promise<void> {
  return mountPluginProfile(ctx, 'Memory', profile, REQUIRED_SERVICES, mounted);
}

