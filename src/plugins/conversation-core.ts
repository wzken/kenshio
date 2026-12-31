import type { Context, WorkingMemoryOptions } from '../contracts.ts';
import { CONVERSATION_ROUTES } from '../studio/cognitive-api.ts';
import { registerConversationStudio } from '../studio/memory-registration.ts';
import { installConversationLedger } from './memory-ledger.ts';
import { installMemoryRecent } from './memory-recent.ts';

export const name = 'conversation-core';
export const inject = ['storage'];
export const studioRoutes = CONVERSATION_ROUTES;

export function apply(ctx: Context, config: Omit<WorkingMemoryOptions, 'recentHistory'> = {}): void {
  installConversationLedger(ctx);
  installMemoryRecent(ctx, config);
  void ctx.inject(['webui'], registerConversationStudio);
}
