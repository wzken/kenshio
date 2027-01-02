import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type ActorJob, type EffectDispatcher, type WebuiService } from '../../src/contracts.ts';
import { createLiveHarness, groupEvent } from '../engine/live-harness.ts';
import { createProactiveScheduler } from '../../src/engine/proactive/scheduler.ts';
import * as jobs from '../../src/plugins/jobs/index.ts';
import * as cron from '../../plugins/ext-cron/index.ts';
import * as maintenance from '../../plugins/ext-maintenance.ts';
import { installUpdateIdle, updateWork } from '../../src/runtime/update-idle.ts';

const revision = 'a'.repeat(40);
const version = '2.7.0';
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  while (cleanups.length) await cleanups.pop()!();
});

function job(id: string): ActorJob {
  const scopeKey = 'qq:group:100';
  return { id, actorUid: id, scopeKey, impulse: {
    id, kind: 'message', scopeKey, chatType: 'group', network: 'qq', text: 'test', receivedAt: Date.now(),
  } };
}

async function setup(debounce = 0) {
  const h = await createLiveHarness({ actorDebounceMs: debounce });
  cleanups.push(() => h.close());
  const { root, ctx } = h;
  const extensions = new Set<string>();
  const entries = () => [
    { id: 'turn-runtime', status: 'running', isCore: true },
    { id: 'inactive', status: 'disabled', isCore: false },
    ...[...extensions].map(id => ({ id, status: 'running', isCore: false })),
  ];
  ctx.provide('pluginManager', { listDetailed: entries });
  const effects: EffectDispatcher = { async dispatch() { return []; } };
  ctx.provide('effects', effects);
  const jobsScope = await ctx.plugin(jobs, {});
  const control = path.join(root, 'update-control');
  fs.mkdirSync(control);
  const file = path.join(root, 'data', 'updates', 'runtime.json');
  const lease = path.join(control, 'drain.json');
  const write = (value: unknown) => fs.writeFileSync(lease, JSON.stringify(value));
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8')) as { at: number; idle: boolean; draining: boolean };
  const start = () => {
    const stop = installUpdateIdle(ctx, root, revision, version);
    cleanups.push(stop);
    return stop;
  };
  const routes = new Map<string, Parameters<WebuiService['registerRoute']>[3]>();
  const webui = () => ctx.provide('webui', {
    registerPage: () => () => {},
    registerRoute(_name: string, method: string, key: string, handler: Parameters<WebuiService['registerRoute']>[3]) {
      routes.set(`${method} ${key}`, handler);
      return () => {};
    },
    totpState: {},
  });
  vi.useFakeTimers();
  return { ...h, actor: ctx.actor!, file, lease, read, write, start, routes, webui, extensions, effects, jobsScope };
}

describe('managed update heartbeat', () => {
  it('publishes only live IDs and fixed fields, replaces atomically, invalidates its own file and never polls as a human', async () => {
    const h = await setup();
    h.extensions.add('ext-example');
    expect(fs.existsSync(h.file)).toBe(false);
    const stop = h.start();
    expect(h.read()).toEqual({ revision, version, at: Date.now(), idle: true, safeMode: false,
      plugins: ['ext-example', 'turn-runtime'], draining: false, pid: process.pid });
    const stat = fs.statSync(h.file);
    if (process.platform !== 'win32') expect(stat.mode & 0o777).toBe(0o600);
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.read().at).toBe(Date.now());
    expect(fs.statSync(h.file).ino).not.toBe(stat.ino);
    expect(fs.readdirSync(path.dirname(h.file))).toEqual(['runtime.json']);
    expect(await h.ctx.approval.request({ action: 'check', summary: 'no human' })).toBe('unavailable');
    stop();
    stop();
    await vi.advanceTimersByTimeAsync(6000);
    expect(fs.existsSync(h.file)).toBe(false);
    const dispose = h.start();
    fs.writeFileSync(`${h.file}.next`, 'successor');
    fs.renameSync(`${h.file}.next`, h.file);
    dispose();
    expect(fs.readFileSync(h.file, 'utf8')).toBe('successor');
  });

  it('does not run commands, follow links, or act on a stale, oversized, invalid or wrong-revision lease', async () => {
    const h = await setup();
    h.start();
    const until = Date.now() + 30_000;
    for (const bad of [null, { revision, until, command: 'restart' }, { revision, until: String(until) },
      { revision, until: Date.now() + 1_800_000 }, { revision, until: Date.now() - 1 },
      { revision: 'b'.repeat(40), until }, 'x'.repeat(512)]) {
      h.write(bad);
      await vi.advanceTimersByTimeAsync(500);
      expect(h.read().draining).toBe(false);
    }
    fs.writeFileSync(h.lease, `{"revision":"${revision}","until":0,"until":${until}}`);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.read().draining).toBe(false);
    h.write({ revision, until });
    fs.renameSync(h.lease, `${h.lease}.untrusted`);
    fs.symlinkSync(`${h.lease}.untrusted`, h.lease);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.read()).toMatchObject({ idle: false, draining: false });
    expect(updateWork(h.ctx).draining()).toBe(false);
  });

  it('refuses redirected status directories and unknown work providers', async () => {
    const h = await setup();
    const dir = path.dirname(h.file);
    fs.symlinkSync(path.dirname(h.lease), dir, 'junction');
    h.start();
    expect(fs.readdirSync(path.dirname(h.lease))).toEqual([]);
    fs.unlinkSync(dir);
    h.extensions.add('ext-cron');
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.read().idle).toBe(false);
    h.extensions.clear();
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.read().idle).toBe(true);
    await h.jobsScope.dispose();
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.read().idle).toBe(false);
  });

  it('tracks pre-install debounce, active and queued Actors; rejects new submissions and resumes without aborting when the lease expires', async () => {
    const h = await setup(1000);
    const ready = Promise.withResolvers<void>();
    const run = vi.fn(async () => ready.promise);
    const first = h.actor.submit(job('first'), run);
    const next = h.actor.submit(job('second'), run);
    h.write({ revision, until: Date.now() + 2000 });
    h.start();
    expect(h.actor.pending()).toBe(2);
    expect(h.read()).toMatchObject({ idle: false, draining: true });
    expect(await h.ingress.submit(groupEvent())).toEqual({ kind: 'rejected', reason: 'update-draining' });
    expect(await h.actor.submit(job('blocked'), run)).toMatchObject({ status: 'aborted', error: 'update-draining' });
    expect(() => h.ctx.jobs.start({ kind: 'test', label: 'blocked', run })).toThrow(/排空/);
    const scheduler = createProactiveScheduler({ actor: h.actor, db: h.db });
    expect(await scheduler.tick()).toMatchObject({ enqueued: 0, due: 0, reclaimed: 0 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.actor.pending()).toBe(1);
    expect(h.actor.running()).toBeDefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.read()).toMatchObject({ idle: false, draining: false });
    ready.resolve();
    expect((await Promise.all([first, next])).map(r => r.status)).toEqual(['completed', 'completed']);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.read().idle).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
    expect(await h.actor.submit({ ...job('resumed'), urgent: true }, run)).toMatchObject({ status: 'completed' });
  });

  it('allows an already accepted ingress to finish control checks and hand off once, then expires between polls', async () => {
    const h = await setup();
    const permit = Promise.withResolvers<boolean>();
    vi.spyOn(h.ctx.pipeline, 'handleControl').mockImplementationOnce(() => permit.promise);
    h.start();
    const accepted = h.ingress.submit(groupEvent());
    h.write({ revision, until: Date.now() + 1763 });
    await vi.advanceTimersByTimeAsync(500);
    expect(h.read()).toMatchObject({ idle: false, draining: true });
    expect(h.actor.running()).toBeUndefined();
    permit.resolve(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(await accepted).toMatchObject({ kind: 'turn', result: { status: 'completed' } });
    expect(h.read()).toMatchObject({ idle: true, draining: true });
    await vi.advanceTimersByTimeAsync(1263);
    expect(h.read()).toMatchObject({ idle: true, draining: false, at: Date.now() });
  });

  it('uses scoped dynamic work handles; a probe exception cannot become idle or cross to another host', async () => {
    const h = await setup();
    const unrelated = updateWork(new Context());
    const releaseOther = unrelated.begin();
    const begin = updateWork(h.ctx).begin;
    const finish = begin();
    h.start();
    expect(h.read().idle).toBe(false);
    finish();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.read().idle).toBe(true);
    const consumer = await h.ctx.plugin({ name: 'custom', apply(ctx) {
      updateWork(ctx, () => { throw new Error('unreadable'); });
    } });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.read().idle).toBe(false);
    await consumer.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.read().idle).toBe(true);
    h.write({ revision, until: Date.now() + 2000 });
    await vi.advanceTimersByTimeAsync(500);
    expect(updateWork(h.ctx).draining()).toBe(true);
    expect(unrelated.draining()).toBe(false);
    releaseOther();
  });

  it('keeps cancelled Jobs and already-settled deliveries busy until the actual promises resolve', async () => {
    const h = await setup();
    const running = Promise.withResolvers<void>();
    const id = h.ctx.jobs.start({ kind: 'test', label: 'running', run: () => running.promise });
    h.ctx.jobs.cancel(id);
    h.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.read().idle).toBe(false);
    running.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.read().idle).toBe(true);
    const sent = Promise.withResolvers<void>();
    h.effects.dispatch = async () => { await sent.promise; return []; };
    const sending = h.ctx.jobs.start({ kind: 'test', label: 'sending', owner: 'group:100', run: async () => 1, deliver: () => 'done' });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.ctx.jobs.get(sending)?.status).toBe('completed');
    expect(h.read().idle).toBe(false);
    sent.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.read().idle).toBe(true);
  });

  it('observes blocking approvals, outstanding proposals and claimed asynchronous applications without opening new approvals', async () => {
    const h = await setup();
    const approval = h.ctx.approval;
    const input = { action: 'change', summary: 'review' };
    const gate = Promise.withResolvers<{ applied: boolean }>();
    h.start();
    let pending = '';
    const result = approval.request({ ...input, waitForHuman: true, onPending(id) { pending = id; } });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.read().idle).toBe(false);
    approval.claimBlocking(pending, false);
    expect(await result).toBe('rejected');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.read().idle).toBe(true);
    const proposal = approval.registerProposal({ ...input, onApprove: () => gate.promise });
    if (!proposal.ok) throw new Error(proposal.error);
    h.write({ revision, until: Date.now() + 5000 });
    await vi.advanceTimersByTimeAsync(500);
    expect(h.read()).toMatchObject({ draining: true, idle: false });
    const applied = approval.decideWithResult(proposal.requestId, true);
    expect(await approval.request(input)).toBe('cancelled');
    expect(approval.registerProposal({ ...input, onApprove: () => gate.promise }).ok).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.read().idle).toBe(false);
    gate.resolve({ applied: true });
    await applied;
    await vi.advanceTimersByTimeAsync(0);
    expect(h.read()).toMatchObject({ draining: true, idle: true });
  });

  it('checks real SQLite cron claims, leaves due tasks untouched and rejects a new manual run while draining', async () => {
    const h = await setup();
    h.webui();
    await h.ctx.plugin(cron, { tickIntervalMs: 1000 });
    h.extensions.add(cron.name);
    const add = h.routes.get('POST /jobs')!;
    const runAt = Date.now() - 100;
    expect(add({ body: { id: 'one', name: 'one', runAt, action: 'message', payload: 'remind',
      target: { platform: 'onebot', sessionId: 'group:100' } } }, {})).toMatchObject({ ok: true });
    h.db.prepare('UPDATE ext_cron_jobs SET claiming=1').run();
    h.write({ revision, until: Date.now() + 5000 });
    h.start();
    expect(h.read()).toMatchObject({ idle: false, draining: true });
    h.db.prepare('UPDATE ext_cron_jobs SET claiming=0').run();
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.read()).toMatchObject({ idle: true, draining: true });
    expect(await h.routes.get('POST /jobs/:id/run')!({ params: { id: 'one' } }, {})).toMatchObject({ ok: false });
    expect(h.db.prepare('SELECT enabled, next_run_at, claiming FROM ext_cron_jobs').get()).toEqual({ enabled: 1, next_run_at: runAt, claiming: 0 });
    expect(h.delivered).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.delivered).toHaveLength(1);
  });

  it('waits for a backup already in progress and refuses a new one with HTTP 409', async () => {
    const h = await setup();
    h.webui();
    fs.writeFileSync(path.join(h.root, 'package.json'), JSON.stringify({ version }));
    await h.ctx.plugin(maintenance, {});
    h.extensions.add(maintenance.name);
    const backup = h.routes.get('POST /backup')!;
    const blocked = Promise.withResolvers<never>();
    const snapshot = vi.spyOn(h.db, 'backup').mockReturnValueOnce(blocked.promise);
    const running = backup({}, { writeHead() {}, end() {} });
    h.write({ revision, until: Date.now() + 5000 });
    h.start();
    expect(h.read()).toMatchObject({ idle: false, draining: true });
    const writeHead = vi.fn();
    await backup({}, { writeHead, end() {} });
    expect(writeHead.mock.calls[0]?.[0]).toBe(409);
    expect(snapshot).toHaveBeenCalledTimes(1);
    blocked.reject(new Error('snapshot failed'));
    await running;
    await vi.advanceTimersByTimeAsync(0);
    expect(h.read()).toMatchObject({ idle: true, draining: true });
  });
});
