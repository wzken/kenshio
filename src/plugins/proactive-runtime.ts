import type { Context } from '../contracts.ts';
import { turnInputObserved } from '../engine/contracts.ts';
import { installSocialControl } from '../engine/social-control.ts';
import { installGroupParticipation } from '../engine/social-room.ts';
import { createProactiveScheduler } from '../engine/proactive/scheduler.ts';
import { careInspectors } from '../engine/proactive/care.ts';
import { createProactiveFeedback, createProactiveInputObserver } from '../engine/proactive/feedback.ts';
import { createProactiveReplyGenerator } from '../engine/proactive/reply.ts';
import { createProactiveConfigStore } from '../ledger/proactive-config.ts';
import { startPeriodicJob } from '../runtime/background-jobs.ts';
import { readSystemSettings } from '../runtime/system-settings.ts';
import { pluginLogger } from '../plugin-kit.ts';
import { registerProactiveStudio } from '../studio/proactive-api.ts';

export { PROACTIVE_ROUTES as studioRoutes } from '../studio/proactive-api.ts';

export const name = 'proactive-runtime';
export const inject = ['storage', 'cognitive', 'actor', 'effects', 'media', 'platform', 'pipeline', 'llm'];

export interface Config {
  enableProactive: boolean;
  intervalMs?: number;
}

export function apply(ctx: Context, config: Config): void {
  const log = pluginLogger(ctx, name);
  const { actor, effects, cognitive, platform, media, llm } = ctx;
  if (!actor || !effects) throw new Error('proactive-runtime requires actor and effects');
  const db = ctx.storage.db;
  const getTimezone = () => readSystemSettings(ctx.storage.dataDir).timezone;
  const configStore = createProactiveConfigStore(db, undefined, getTimezone);
  const feedback = createProactiveFeedback({ db });
  const lifetime = new AbortController();
  installSocialControl(ctx, config.enableProactive);
  installGroupParticipation(ctx, lifetime.signal);
  const canReadMemory = () => cognitive.longTermMode === 'full' || cognitive.longTermMode === 'readonly';
  const getRecall = () => canReadMemory() ? ctx.get('recall') : undefined;
  const scheduler = createProactiveScheduler({
    db, actor, effects, feedback,
    signal: lifetime.signal,
    personas: cognitive.personas,
    privacy: cognitive.privacy,
    getRecall,
    get allowOpenLoops() { return canReadMemory(); },
    get allowCare() { return config.enableProactive && cognitive.longTermMode === 'full' && !lifetime.signal.aborted; },
    media: media.proactiveMemeEnabled === true ? media : undefined,
    platform,
    getOutboundSafety: () => {
      const policy = ctx.pipeline.getConfig?.();
      if (!policy) return undefined;
      return {
        blockedWords: policy.blockedWords,
        replyText: policy.safetyReplyText,
        alsoUseInResponse: policy.alsoUseInResponse,
      };
    },
    getTimezone,
    llm,
    generateReply: createProactiveReplyGenerator({
      personas: cognitive.personas,
      getWorkingMemory: () => ctx.get('workingMemory'),
      getRecall,
      llm,
      residentTools: () => ctx.pipeline.listTools()
        .filter((tool) =>
          tool.spec.slashOnly !== true &&
          tool.policy?.enabled !== false &&
          (tool.policy?.resident ?? tool.spec.resident ?? false) === true)
        .map((tool) => ({ ...tool.spec, name: tool.name, resident: true })),
    }),
  });
  let stopped = false;
  const active = new Set<ReturnType<typeof scheduler.tick>>();
  const proactive: typeof scheduler = {
    inspectCare: scheduler.inspectCare,
    scheduleFollowup(input) {
      if (stopped) throw new Error('proactive-runtime stopped');
      return scheduler.scheduleFollowup(input);
    },
    tick(at) {
      if (stopped) return Promise.reject(new Error('proactive-runtime stopped'));
      const pending = scheduler.tick(at);
      active.add(pending);
      void pending.then(() => active.delete(pending), () => active.delete(pending));
      return pending;
    },
  };
  ctx.provide('feedback', feedback);
  ctx.provide('proactive', proactive);
  careInspectors.set(db, scheduler.inspectCare);
  const observeInput = createProactiveInputObserver(db, configStore, feedback);
  ctx.on(turnInputObserved, (input, synthetic) => {
    if (!stopped) observeInput(input, synthetic);
  });
  void ctx.inject(['webui'], (child) => registerProactiveStudio(child, configStore));
  const job = startPeriodicJob(async () => {
    if (stopped) return;
    try {
      const at = Date.now();
      const result = await proactive.tick(at);
      if (stopped) return;
      feedback.sweep(at);
      if (result.enqueued > 0) {
        log.info(`主动跟进：due=${result.due} enqueued=${result.enqueued} deferred=${result.deferred ?? 0}`);
      }
    } catch (error) {
      if (!stopped) log.warn('主动跟进 tick 失败', error);
    }
  }, config.enableProactive ? config.intervalMs ?? 60_000 : undefined);
  async function stop(): Promise<void> {
    stopped = true;
    if (careInspectors.get(db) === scheduler.inspectCare) careInspectors.delete(db);
    lifetime.abort(new Error('proactive-runtime stopped'));
    await Promise.allSettled([job.stop(), ...active]);
  }
  ctx.on('bot/before-shutdown', stop);
  ctx.effect(() => stop);
}
