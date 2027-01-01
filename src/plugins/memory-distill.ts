import type { Context, DistillerOptions } from '../contracts.ts';
import { installDreamScheduler } from '../ledger/dream-scheduler.ts';
import { registerMemoryDistillCommand } from '../engine/memory-command.ts';
import { pluginLogger } from '../plugin-kit.ts';

export const DEFAULT_DISTILL_INTERVAL_MS = 5 * 60_000;

export interface MemoryDistillConfig extends Omit<DistillerOptions, 'db' | 'llm' | 'signal'> {
  distillIntervalMs?: number;
  pruneIntervalMs?: number;
  scopesPerRound?: number;
}

export function installMemoryDistill(ctx: Context, config: MemoryDistillConfig = {}): void {
  const limit = config.scopesPerRound ?? 20;
  const scheduler = installDreamScheduler({
    ...config, db: ctx.storage.db, llm: ctx.llm, log: pluginLogger(ctx, 'memory-system'),
    partitions: Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 20,
    scanMs: Math.max(10, config.distillIntervalMs ?? DEFAULT_DISTILL_INTERVAL_MS),
    maintenanceMs: Math.max(10, config.pruneIntervalMs ?? 6 * 60 * 60_000),
  });
  ctx.effect(() => scheduler.stop);
  ctx.provide('distiller', scheduler.service);
  registerMemoryDistillCommand(ctx);
}
