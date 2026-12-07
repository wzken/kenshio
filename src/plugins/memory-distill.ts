import type { Context, Distiller, DistillerOptions, ScopeKey } from '../contracts.ts';
import { createDistiller } from '../ledger/distiller.ts';
import { createProfileSynthesizer } from '../ledger/profile-synthesizer.ts';
import { createReconciliation } from '../ledger/reconciliation.ts';
import { registerMemoryDistillCommand } from '../engine/memory-command.ts';
import { pluginLogger } from '../plugin-kit.ts';

export const DEFAULT_DISTILL_INTERVAL_MS = 5 * 60_000;

export interface MemoryDistillConfig extends Omit<DistillerOptions, 'db' | 'llm' | 'signal'> {
  distillIntervalMs?: number;
  pruneIntervalMs?: number;
  scopesPerRound?: number;
}

export function installMemoryDistill(ctx: Context, config: MemoryDistillConfig = {}): void {
  const db = ctx.storage.db;
  const controller = new AbortController();
  const signal = controller.signal;
  const log = pluginLogger(ctx, 'memory-system');
  const now = config.now ?? Date.now;
  const active = new Set<Promise<unknown>>();
  const timers: Array<ReturnType<typeof setInterval>> = [];
  const distiller = createDistiller({ ...config, db, llm: ctx.llm, signal });
  const reconcile = createReconciliation({ ...config, db, llm: ctx.llm, signal, budget: () => distiller.budget() });
  const synthesize = createProfileSynthesizer({ ...config, db, llm: ctx.llm, signal,
    budget: distiller.budget, recordUsage: distiller.recordUsage, log });
  let scanning = false;
  let maintaining = false;

  function track<T>(task: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const pending = task();
    active.add(pending);
    void pending.then(() => active.delete(pending), () => active.delete(pending));
    return pending;
  }

  const service: Distiller = {
    budget: () => distiller.budget(),
    distill: (scopeKey, personaContext) => track(() => distiller.distill(scopeKey, personaContext)),
  };
  ctx.provide('distiller', service);
  registerMemoryDistillCommand(ctx);

  async function scan(): Promise<void> {
    if (scanning || signal.aborted) return;
    scanning = true;
    try {
      const scopes = db.prepare(
        `SELECT scope_key FROM atoms WHERE kind = 'utterance' AND is_active = 1
         GROUP BY scope_key ORDER BY MAX(seq) DESC LIMIT ?`,
      ).all(Math.max(1, Math.floor(config.scopesPerRound ?? 20))) as Array<{ scope_key: string }>;
      for (const row of scopes) {
        signal.throwIfAborted();
        try {
          await service.distill(row.scope_key as ScopeKey);
        } catch (error) {
          if (signal.aborted) return;
          log.warn(`蒸馏失败（${row.scope_key}，下一轮重试）`, error);
        }
      }
    } finally {
      scanning = false;
    }
  }

  function schedule(task: () => Promise<void>, intervalMs: number): void {
    const timer = setInterval(() => {
      if (signal.aborted) return;
      void track(task).catch((error: unknown) => {
        if (!signal.aborted) log.warn('记忆后台任务失败', error);
      });
    }, Math.max(10, intervalMs));
    timer.unref();
    timers.push(timer);
  }

  schedule(scan, config.distillIntervalMs ?? DEFAULT_DISTILL_INTERVAL_MS);
  async function maintenanceStage(name: string, task: () => Promise<number>, describe: (count: number) => string): Promise<void> {
    signal.throwIfAborted();
    try {
      const count = await task();
      signal.throwIfAborted();
      if (count > 0) log.info(describe(count));
    } catch (error) {
      signal.throwIfAborted();
      log.warn(`${name}失败`, error);
    }
  }

  schedule(async () => {
    if (maintaining) return;
    maintaining = true;
    try {
      await maintenanceStage('情景摘要与索引清理', () => distiller.pruneWithEpisodes({ now: now(), signal }),
        (count) => `已清理 ${count} 条蒸馏原话索引`);
      await maintenanceStage('长期事实整合', reconcile, (count) => `已整合 ${count} 条长期事实`);
      await maintenanceStage('核心块合成', synthesize, (count) => `已提交 ${count} 条核心块草稿等待审核`);
    } finally {
      maintaining = false;
    }
  }, config.pruneIntervalMs ?? 6 * 60 * 60_000);

  ctx.effect(() => async () => {
    controller.abort(new Error('memory-system unloaded'));
    for (const timer of timers) clearInterval(timer);
    timers.length = 0;
    await Promise.allSettled([...active]);
  });
}
