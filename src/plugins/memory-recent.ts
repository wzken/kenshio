import type { Context, WorkingMemoryOptions } from '../contracts.ts';
import { createRecentHistoryService } from '../ledger/recent-history.ts';
import { createWorkingMemoryAssembler } from '../ledger/working-memory.ts';
import { registerMemoryStudio } from '../studio/memory-registration.ts';

export const name = 'memory-recent';
export const inject = ['storage', 'cognitive'];

export function apply(ctx: Context, config: Omit<WorkingMemoryOptions, 'recentHistory'> = {}): void {
  const recentHistory = createRecentHistoryService(ctx.storage.db, config);
  ctx.provide('recentHistory', recentHistory);
  ctx.provide('workingMemory', createWorkingMemoryAssembler(ctx.storage.db, { ...config, recentHistory }));
  void ctx.inject(['webui'], (child) => registerMemoryStudio(child, name));
}
