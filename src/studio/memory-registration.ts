import type { Context } from '../contracts.ts';
import { createCognitiveApi } from './cognitive-api.ts';
import { error, registerStudioRoutes } from './routes.ts';
import type { StudioRouteSpec } from './types.ts';

type MemoryStudioCapability = 'memory-ledger' | 'memory-recall' | 'memory-distill';

const TITLES: Record<MemoryStudioCapability, string> = {
  'memory-ledger': '认知账本',
  'memory-recall': '记忆召回',
  'memory-distill': '记忆蒸馏',
};

/** Registrations belong to the calling memory plugin's Cordis fiber. */
export function registerMemoryStudio(ctx: Context, capability: MemoryStudioCapability, routes: readonly StudioRouteSpec[]): void {
  ctx.webui.registerPage({ pluginName: capability, title: TITLES[capability], group: 'cognitive', view: capability });
  registerStudioRoutes(ctx, capability, routes, () => {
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
    }, routes);
  });
}
