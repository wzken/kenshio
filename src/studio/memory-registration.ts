import type { Context } from '../contracts.ts';
import { readSystemSettings } from '../runtime/system-settings.ts';
import { CONVERSATION_ROUTES, MEMORY_ROUTES, createCognitiveApi } from './cognitive-api.ts';
import { error, registerStudioRoutes } from './routes.ts';
import { personaToolSources } from './persona-api.ts';

export function registerConversationStudio(ctx: Context): void {
  registerStudioRoutes(ctx, 'conversation-core', CONVERSATION_ROUTES, () => createCognitiveApi({
    db: ctx.storage.db, cognitive: ctx.cognitive, backfill: ctx.get('embeddingBackfill'),
    personaTools: () => personaToolSources(ctx),
  }, CONVERSATION_ROUTES));
}

/** Registrations belong to the calling memory module's host scope. */
export function registerMemoryStudio(ctx: Context): void {
  registerStudioRoutes(ctx, 'memory-system', MEMORY_ROUTES, () => {
    const storage = ctx.get('storage');
    if (!storage) return { routes: [], handle: async () => error(503, 'storage unavailable') };
    const recall = ctx.get('recall');
    return createCognitiveApi({
      db: storage.db,
      timezone: () => readSystemSettings(storage.dataDir).timezone,
      cognitive: ctx.get('cognitive'),
      recall,
      distiller: ctx.get('distiller'),
      backfill: ctx.get('embeddingBackfill'),
      ...(recall?.queryEmbedding ? {
        embedQuery: (text: string) => recall.queryEmbedding!(text, new AbortController().signal),
      } : {}),
    }, MEMORY_ROUTES);
  });
}
