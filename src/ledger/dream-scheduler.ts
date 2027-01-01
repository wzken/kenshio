import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { DistillResult, Distiller, DistillerOptions, PluginLogger, ScopeKey } from '../contracts.ts';
import { createDistiller } from './distiller.ts';
import { createProfileSynthesizer } from './profile-synthesizer.ts';
import { createReconciliation } from './reconciliation.ts';
import { getLedgerMeta, setLedgerMetaValue } from './schema.ts';
import { parseScopeKey } from './scope-key.ts';

type Kind = 'scan' | 'maintenance' | 'manual';
type Phase = 'distill' | 'episodes' | 'reconcile' | 'synthesize';
type Metric = 'scanned' | 'written' | 'secondary' | 'calls' | 'reported' | 'tokens' | 'errors' | 'deferred';
export type DreamProgress = (field: Metric, increment?: number) => void;
type Status = 'running' | 'done' | 'partial' | 'cancelled';
type Stage = Record<Metric, number> & { phase: Phase; status: Status | 'waiting'; startedAt?: number; finishedAt?: number };
interface Run {
  id: string;
  kind: Kind;
  scopeKey?: ScopeKey;
  startedAt: number;
  finishedAt?: number;
  status: Status;
  stages: Stage[];
}
export type DreamCommand =
  | { action: 'pause' | 'resume'; revision: string; confirm: 'global' }
  | { action: 'run'; revision: string; scopeKey: ScopeKey; confirm: 'shared' }
  | { action: 'retry'; revision: string; scopeKey: ScopeKey; runId: string; confirm: 'shared' }
  | { action: 'cancel'; revision: string; runId: string; confirm: 'global' | 'shared'; scopeKey?: ScopeKey };

type Settings = DistillerOptions & { scanMs: number; maintenanceMs: number; partitions: number; log: PluginLogger };
const plans: Record<Kind, Phase[]> = {
  scan: ['distill'], maintenance: ['episodes', 'reconcile', 'synthesize'],
  manual: ['distill', 'episodes', 'reconcile', 'synthesize'],
};
const POLICY_KEY = 'dream:automatic';
const controllers = new WeakMap<Database, ReturnType<typeof installDreamScheduler>>();
export const dreamSchedulerFor = (db: Database) => controllers.get(db);

function paused(db: Database) {
  const policy = getLedgerMeta(db, POLICY_KEY);
  if (policy === undefined || policy === 'enabled') return false;
  if (policy !== 'paused') throw new Error('Invalid automatic memory schedule');
  return true;
}

/** One controller per active memory-system. Manual tasks cannot enter another scope or persona. */
export function installDreamScheduler(settings: Settings) {
  const { db, log, scanMs, maintenanceMs, partitions, now = Date.now } = settings;
  if (controllers.has(db)) throw new Error('Memory scheduler already installed');
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  const primary = createDistiller({ ...settings, signal });
  const history: Run[] = [];
  let revision: string = randomUUID();
  let pause = paused(db);
  let active: { run: Run; abort: AbortController } | undefined;
  let current: Promise<unknown> | undefined;
  // Keep at most one overdue tick of each kind, even if a provider stalls across multiple intervals.
  const pending = new Set<'scan' | 'maintenance'>();
  const tickAt = { scan: now() + scanMs, maintenance: now() + maintenanceMs };

  function step(run: Run, stage: Stage, cancel: AbortSignal) {
    const { scopeKey: sharedScope } = run;
    const progress: DreamProgress = (name, by = 1) => { stage[name] += by; };
    const options = { ...settings, sharedScope, signal: cancel, progress };
    const worker = createDistiller(options);
    const measured = { ...options, budget: worker.budget, recordUsage: worker.recordUsage };
    const record = (r: DistillResult) => {
      progress('written', r.claims);
      progress('secondary', r.supersedes);
      if (!r.ok) progress(r.skipped === 'budget' || r.skipped === 'backoff' ? 'deferred' : 'errors');
    };
    switch (stage.phase) {
      case 'distill': return (async () => {
        const queue = sharedScope ? [{ scopeKey: sharedScope, personaId: null }] : worker.pendingPartitions(partitions);
        for (const { scopeKey, personaId } of queue) {
          cancel.throwIfAborted();
          try { record(await worker.distillPartition(scopeKey, personaId)); }
          catch { cancel.throwIfAborted(); progress('errors'); }
        }
      })();
      case 'episodes': return worker.pruneWithEpisodes({ now: now(), signal: cancel, sharedScope });
      case 'reconcile': return createReconciliation(measured)();
      case 'synthesize': return createProfileSynthesizer(measured)();
    }
  }

  async function execute(run: Run, cancel: AbortSignal) {
    // Allow the caller to mark the scheduler busy before touching providers, including synchronous mocks.
    await Promise.resolve();
    for (const stage of run.stages) {
      if (cancel.aborted) break;
      stage.startedAt = now();
      stage.status = 'running';
      try { await step(run, stage, cancel); }
      catch { if (!cancel.aborted) stage.errors++; }
      stage.finishedAt = now();
      stage.status = cancel.aborted ? 'cancelled' : stage.errors || stage.deferred ? 'partial' : 'done';
      if (stage.errors) log.warn(`记忆整理 ${stage.phase} 遇到 ${stage.errors} 次失败，未完成项请核对模型、预算或存储。`);
    }
    run.finishedAt = now();
    run.status = cancel.aborted ? 'cancelled' : run.stages.some(s => s.status === 'partial') ? 'partial' : 'done';
    if (!signal.aborted) {
      history.unshift(run);
      if (history.length > 20) history.length = 20;
    }
  }

  function advance() {
    if (current || pause || signal.aborted) return;
    const next = pending.values().next().value;
    if (next) { pending.delete(next); start(next); }
  }
  function start(kind: Kind, scopeKey?: ScopeKey) {
    const abort = new AbortController();
    const run: Run = { id: randomUUID(), kind, scopeKey, startedAt: now(), status: 'running',
      stages: plans[kind].map(phase => ({ phase, status: 'waiting', scanned: 0, written: 0, secondary: 0,
        calls: 0, reported: 0, tokens: 0, errors: 0, deferred: 0 })) };
    active = { run, abort };
    current = execute(run, AbortSignal.any([signal, abort.signal])).finally(() => {
      active = undefined;
      current = undefined;
      advance();
    });
    return run.id;
  }
  function timer(kind: 'scan' | 'maintenance', interval: number) {
    const handle = setInterval(() => {
      if (signal.aborted) return;
      tickAt[kind] = now() + interval;
      if (pause) return;
      if (active?.run.kind !== kind) pending.add(kind);
      advance();
    }, interval);
    handle.unref();
    return handle;
  }
  const timers = [timer('scan', scanMs), timer('maintenance', maintenanceMs)];
  const service: Distiller = {
    budget: primary.budget,
    distill(scopeKey, persona) {
      signal.throwIfAborted();
      if (current) return Promise.resolve({ ok: false, error: '已有记忆整理任务，请稍后重试', budget: primary.budget(),
        processed: 0, claims: 0, relations: 0, supersedes: 0, tokensUsed: 0 });
      const task = primary.distill(scopeKey, persona).finally(() => { current = undefined; advance(); });
      current = task;
      return task;
    },
  };
  function snapshot(scopeKey?: ScopeKey) {
    const visible = (run: Run) => !run.scopeKey || run.scopeKey === scopeKey;
    return {
      revision, paused: pause, scanMs, maintenanceMs, nextScan: pause ? null : tickAt.scan,
      nextMaintenance: pause ? null : tickAt.maintenance, budget: primary.budget(), busy: !!current,
      active: active && visible(active.run) ? structuredClone(active.run) : null,
      cancelling: !!active && visible(active.run) && active.abort.signal.aborted,
      history: structuredClone(history.filter(visible)),
    };
  }
  function command(body: DreamCommand) {
    if (signal.aborted || body.revision !== revision) return false;
    switch (body.action) {
      case 'pause': case 'resume': {
        const next = body.action === 'pause';
        if (body.confirm !== 'global' || next === pause || paused(db) !== pause) return false;
        setLedgerMetaValue(db, POLICY_KEY, next ? 'paused' : 'enabled', now());
        pause = next;
        pending.clear();
        break;
      }
      case 'cancel': {
        if (!active || active.run.id !== body.runId || active.abort.signal.aborted || body.scopeKey !== active.run.scopeKey
          || body.confirm !== (active.run.scopeKey ? 'shared' : 'global')) return false;
        active.abort.abort(new Error('Memory task cancelled'));
        break;
      }
      case 'run': case 'retry': {
        const scope = parseScopeKey(body.scopeKey);
        if (current || !scope || scope.network === 'persona' || body.confirm !== 'shared') return false;
        const last = history.find(r => r.scopeKey === body.scopeKey);
        if (body.action === 'retry' && (!last || last.id !== body.runId || last.status === 'done')) return false;
        start('manual', body.scopeKey);
        break;
      }
      default: return false;
    }
    revision = randomUUID();
    return true;
  }
  async function stop() {
    if (controllers.get(db) === scheduler) controllers.delete(db);
    lifetime.abort(new Error('memory-system unloaded'));
    timers.forEach(clearInterval);
    pending.clear();
    if (current) await Promise.allSettled([current]);
  }
  const scheduler = { service, snapshot, command, stop };
  controllers.set(db, scheduler);
  return scheduler;
}
