import type { Context, WorkingMemoryOptions } from '../contracts.ts';
import { createRecentHistoryService } from '../ledger/recent-history.ts';
import { createWorkingMemoryAssembler } from '../ledger/working-memory.ts';

export function installMemoryRecent(ctx: Context, config: Omit<WorkingMemoryOptions, 'recentHistory'> = {}): void {
  const recentHistory = createRecentHistoryService(ctx.storage.db, config);
  ctx.provide('recentHistory', recentHistory);
  ctx.provide('workingMemory', createWorkingMemoryAssembler(ctx.storage.db, {
    ...config, recentHistory, getLongTerm: () => ctx.get('longTermMemory'),
  }));
}
