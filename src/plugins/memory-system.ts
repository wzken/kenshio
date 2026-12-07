import type { Context, PluginConfigSchema, WorkingMemoryOptions } from '../contracts.ts';
import { COGNITIVE_ROUTES } from '../studio/cognitive-api.ts';
import { registerMemoryStudio } from '../studio/memory-registration.ts';
import { DEFAULT_DISTILL_INTERVAL_MS, installMemoryDistill, type MemoryDistillConfig } from './memory-distill.ts';
import { installMemoryLedger } from './memory-ledger.ts';
import { installMemoryRecent } from './memory-recent.ts';
import { installMemoryRecall, type MemoryRecallConfig } from './memory-recall.ts';

export const name = 'memory-system';
export const inject = ['storage', 'llm', 'pipeline'];
export const studioRoutes = COGNITIVE_ROUTES;

export interface MemorySystemConfig extends MemoryDistillConfig, Omit<MemoryRecallConfig, 'timezone'>, Omit<WorkingMemoryOptions, 'recentHistory' | 'timezone'> {}

export const schema: PluginConfigSchema = {
  title: '记忆系统',
  fields: {
    distillIntervalMs: {
      type: 'number', label: '蒸馏扫描间隔（毫秒）', default: DEFAULT_DISTILL_INTERVAL_MS, requiresRestart: true,
      slider: { min: 1000, max: 60 * 60_000, step: 1000 },
    },
  },
};

export function readMemorySystemConfig(config: Record<string, unknown>): MemorySystemConfig {
  const interval = config.distillIntervalMs;
  return {
    distillIntervalMs: typeof interval === 'number' && Number.isInteger(interval) && interval >= 1000 && interval <= 60 * 60_000
      ? interval : DEFAULT_DISTILL_INTERVAL_MS,
  };
}

export function apply(ctx: Context, config: MemorySystemConfig = {}): void {
  installMemoryLedger(ctx);
  installMemoryRecent(ctx, config);
  installMemoryRecall(ctx, config);
  installMemoryDistill(ctx, config);
  void ctx.inject(['webui'], (child) => registerMemoryStudio(child));
}
