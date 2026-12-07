import type { Context } from '../contracts.ts';
import { COGNITIVE_ROUTES, createCognitiveApi } from './cognitive-api.ts';
import { error, registerStudioRoutes } from './routes.ts';

/** Registrations belong to the calling memory plugin's Cordis fiber. */
export function registerMemoryStudio(ctx: Context): void {
  registerStudioRoutes(ctx, 'memory-system', COGNITIVE_ROUTES, () => {
    const storage = ctx.get('storage');
    if (!storage) return { routes: [], handle: async () => error(503, 'storage unavailable') };
    const recall = ctx.get('recall');
    return createCognitiveApi({
      db: storage.db,
      cognitive: ctx.get('cognitive'),
      recall,
      distiller: ctx.get('distiller'),
      backfill: ctx.get('embeddingBackfill'),
      ...(recall?.queryEmbedding ? {
        embedQuery: (text: string) => recall.queryEmbedding!(text, new AbortController().signal),
      } : {}),
    });
  });
}
