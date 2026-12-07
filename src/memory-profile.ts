import type { Context } from './contracts.ts';
import { mountPluginProfile, type MountedProfilePlugins, type PluginProfileEntry, type ReadSavedPluginConfig } from './plugin-profile.ts';
import * as memoryLedger from './plugins/memory-ledger.ts';
import * as memoryRecent from './plugins/memory-recent.ts';
import * as memoryRecall from './plugins/memory-recall.ts';
import * as memoryDistill from './plugins/memory-distill.ts';

export interface MemoryProfileEntry extends PluginProfileEntry {
  services: readonly ('cognitive' | 'recentHistory' | 'workingMemory' | 'recall' | 'distiller')[];
}

/** Default memory capabilities, in dependency order. */
export function defaultMemoryProfile(
  timezone: () => string | undefined = () => undefined,
  savedConfig?: ReadSavedPluginConfig,
): readonly MemoryProfileEntry[] {
  return [
    { plugin: memoryLedger, services: ['cognitive'] },
    { plugin: memoryRecent, config: { timezone }, services: ['recentHistory', 'workingMemory'] },
    { plugin: memoryRecall, config: { timezone }, services: ['recall'] },
    {
      plugin: memoryDistill,
      config: { timezone, distillIntervalMs: memoryDistill.readDistillInterval(savedConfig?.(memoryDistill.name, memoryDistill.schema) ?? {}) },
      services: ['distiller'],
    },
  ];
}

const REQUIRED_SERVICES = ['cognitive', 'recentHistory', 'workingMemory'] as const;

export function mountMemoryProfile(ctx: Context, profile: readonly MemoryProfileEntry[], mounted: MountedProfilePlugins): Promise<void> {
  return mountPluginProfile(ctx, 'Memory', profile, REQUIRED_SERVICES, mounted);
}

