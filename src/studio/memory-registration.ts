import type { Context } from '../contracts.ts';
import { COGNITIVE_ROUTES, createCognitiveApi } from './cognitive-api.ts';
import { error, registerStudioRoutes } from './routes.ts';

export type MemoryStudioCapability = 'memory-ledger' | 'memory-recent' | 'memory-recall' | 'memory-distill';

const TITLES: Record<MemoryStudioCapability, string> = {
  'memory-ledger': '认知账本',
  'memory-recent': '近期上下文',
  'memory-recall': '记忆召回',
  'memory-distill': '记忆蒸馏',
};

export function memoryStudioRouteOwner(path: string): Exclude<MemoryStudioCapability, 'memory-recent'> {
  if (path === '/api/cognitive/recall-sandbox') return 'memory-recall';
  if (path === '/api/cognitive/distill') return 'memory-distill';
  return 'memory-ledger';
}

/** Registrations belong to the calling memory plugin's Cordis fiber. */
export function registerMemoryStudio(ctx: Context, capability: MemoryStudioCapability): void {
  ctx.webui.registerPage({ pluginName: capability, title: TITLES[capability], group: 'cognitive', view: capability });
  const routes = COGNITIVE_ROUTES.filter((item) => memoryStudioRouteOwner(item.path) === capability);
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
    });
  });
}
