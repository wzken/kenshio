import { pluginLogger, type Context } from '../contracts.ts';
import { createActorScheduler } from '../engine/actor.ts';
import { installConversationBoundary } from '../engine/conversation-boundary.ts';
import { createEffectDispatcher } from '../engine/effects.ts';
import { createExplicitStateGraph } from '../engine/graph.ts';
import { createIngress } from '../engine/ingress.ts';
import { DEFAULT_PIPELINE_RUNTIME_CONFIG } from '../engine/pipeline.ts';
import { createTurnRunner } from '../engine/turn-runner.ts';
import { createInboundEnricher } from '../runtime/media-ingest.ts';
import { readSystemSettings } from '../runtime/system-settings.ts';
import { registerFlowStudio } from '../studio/flow-api.ts';

export { FLOW_ROUTES as studioRoutes } from '../studio/flow-api.ts';

export const name = 'turn-runtime';
export const provide = ['graph', 'actor', 'effects', 'ingress'];
export const inject = ['storage', 'platform', 'pipeline', 'cognitive', 'media', 'llm', 'governance'];

export interface TurnRuntimeConfig {
  maxInboundAudioBytes?: number;
}

export function apply(ctx: Context, options: TurnRuntimeConfig = {}): void {
  const { platform, media, pipeline, governance, llm, cognitive } = ctx;
  const db = ctx.storage.db;
  installConversationBoundary(ctx);
  const getConfig = () => pipeline.getConfig?.() ?? DEFAULT_PIPELINE_RUNTIME_CONFIG;
  const graph = createExplicitStateGraph();
  const actor = createActorScheduler({ debounceMs: () => getConfig().debounceMs });
  const lifetime = new AbortController();
  const effects = createEffectDispatcher({
    db, platform, personas: cognitive.personas, lifetime: lifetime.signal, memory: cognitive,
    get learning() { return cognitive.longTermMode === 'full'; },
  });
  ctx.provide('graph', graph);
  ctx.provide('actor', actor);
  ctx.provide('effects', effects);

  const turnLog = pluginLogger(ctx, 'turn');
  const mediaIngestLog = pluginLogger(ctx, 'media-ingest');
  const runner = createTurnRunner({
    ctx, db, graph, actor, effects, platform, pipeline, governance, llm, media,
    timezone: () => readSystemSettings(ctx.storage.dataDir).timezone,
    enricher: createInboundEnricher({
      media,
      ...(options.maxInboundAudioBytes ? { maxAudioBytes: options.maxInboundAudioBytes } : {}),
      fetchVoiceTranscript: async ({ impulse, signal }) => {
        if (!impulse.adapterId || !impulse.messageId) return undefined;
        return platform.fetchVoiceTranscript(impulse.adapterId, impulse.messageId, signal);
      },
      log: { warn: (message, error) => mediaIngestLog.warn(message, error) },
    }),
    log: { info: (message) => turnLog.info(message), warn: (message, error) => turnLog.warn(message, error) },
    config: getConfig(),
    getConfig,
  });
  const ingressLog = pluginLogger(ctx, 'ingress');
  const ingress = createIngress({
    ctx, platform, pipeline, runner,
    log: { info: (message) => ingressLog.info(message), warn: (message, error) => ingressLog.warn(message, error) },
  });
  ctx.provide('ingress', ingress);
  void ctx.inject(['webui'], (child) => registerFlowStudio(child, graph));

  const detach = platform.onInbound((message) => ingress.deliver(message));
  let shutdown: Promise<void> | undefined;
  function stop(): Promise<void> {
    if (!shutdown) {
      detach();
      shutdown = runner.shutdown().finally(() => {
        lifetime.abort(new Error('turn-runtime stopped'));
      });
    }
    return shutdown;
  }
  ctx.on('bot/before-shutdown', stop);
  ctx.effect(() => stop);
}
