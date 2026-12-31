import type { Context } from './contracts.ts';
import { mountPluginProfile, type MountedProfilePlugins, type PluginProfileEntry, type ReadSavedPluginConfig } from './plugin-profile.ts';
import * as memorySystem from './plugins/memory-system.ts';
import * as conversationCore from './plugins/conversation-core.ts';

export interface MemoryProfileEntry extends PluginProfileEntry {
  services: readonly ('cognitive' | 'sessionAccess' | 'recentHistory' | 'workingMemory' | 'longTermMemory' | 'recall' | 'distiller' | 'embeddingBackfill')[];
}

export function defaultMemoryProfile(
  timezone: () => string | undefined = () => undefined,
  savedConfig?: ReadSavedPluginConfig,
): readonly MemoryProfileEntry[] {
  const config = memorySystem.readMemorySystemConfig(savedConfig?.(memorySystem.name, memorySystem.schema) ?? {});
  const mode = memorySystem.longTermMode(config);
  const services: MemoryProfileEntry['services'][number][] = [];
  if (mode !== 'off') services.push('longTermMemory', 'recall');
  if (mode === 'full') services.push('distiller', 'embeddingBackfill');
  return [
    { plugin: conversationCore, config: { timezone }, services: REQUIRED_SERVICES },
    { plugin: memorySystem, config: { ...config, timezone }, services },
  ];
}

const REQUIRED_SERVICES = ['cognitive', 'recentHistory', 'workingMemory', 'sessionAccess'] as const;

export async function mountMemoryProfile(ctx: Context, profile: readonly MemoryProfileEntry[], mounted: MountedProfilePlugins): Promise<void> {
  await mountPluginProfile(ctx, 'Memory', profile, REQUIRED_SERVICES, mounted);
}
