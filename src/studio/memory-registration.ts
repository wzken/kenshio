import type { Context, WebuiRequest, WebuiResponse } from '../contracts.ts';
import { COGNITIVE_ROUTES, createCognitiveApi } from './cognitive-api.ts';
import type { CognitiveApiOptions, StudioMethod } from './types.ts';

export type MemoryStudioCapability = 'memory-ledger' | 'memory-recent' | 'memory-recall' | 'memory-distill';

const TITLES: Record<MemoryStudioCapability, string> = {
  'memory-ledger': '认知账本',
  'memory-recent': '近期上下文',
  'memory-recall': '记忆召回',
  'memory-distill': '记忆蒸馏',
};

export function memoryStudioRouteOwner(path: string): MemoryStudioCapability {
  if (path === '/api/cognitive/recall-sandbox') return 'memory-recall';
  if (path === '/api/cognitive/distill') return 'memory-distill';
  return 'memory-ledger';
}

/** Registrations belong to the calling memory plugin's Cordis fiber. */
export function registerMemoryStudio(ctx: Context, capability: MemoryStudioCapability): void {
  ctx.webui.registerPage({ pluginName: capability, title: TITLES[capability], group: 'cognitive', view: capability });
  for (const route of COGNITIVE_ROUTES.filter((item) => memoryStudioRouteOwner(item.path) === capability)) {
    ctx.webui.registerRoute(capability, route.method, route.path, async (request: WebuiRequest, response: WebuiResponse) => {
      const storage = ctx.get('storage');
      if (!storage) {
        response.writeHead?.(503, { 'Content-Type': 'application/json' });
        response.end?.(JSON.stringify({ error: 'storage unavailable' }));
        return;
      }
      const recall = ctx.get('recall');
      const options: CognitiveApiOptions = {
        db: storage.db,
        cognitive: ctx.get('cognitive'),
        graph: ctx.get('graph'),
        recall,
        distiller: ctx.get('distiller'),
        backfill: ctx.get('embeddingBackfill'),
        workingMemory: ctx.get('workingMemory'),
        ...(recall?.queryEmbedding ? {
          embedQuery: (text: string) => recall.queryEmbedding!(text, new AbortController().signal),
        } : {}),
      };
      const pathname = route.path.replace(/:([A-Za-z][A-Za-z0-9]*)/g, (_, key: string) => encodeURIComponent(request.params?.[key] ?? ''));
      const result = await createCognitiveApi(options).handle({
        method: route.method as StudioMethod,
        path: pathname,
        query: request.query,
        body: request.body,
        headers: request.headers,
      });
      response.writeHead?.(result.status, { 'Content-Type': 'application/json', ...result.headers });
      response.end?.(JSON.stringify(result.body));
    });
  }
}
