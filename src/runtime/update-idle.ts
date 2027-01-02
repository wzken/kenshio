import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '../contracts.ts';

const MAX_DRAIN_MS = 15 * 60_000;
const HEARTBEAT_MS = 3_000;

// Work can start before the managed runtime is discovered. Keep the counters
// with their owners, not with an installation or its timer.
class Activity {
  active = 0;
  handingOff = false;
  readonly probes = new Map<() => boolean, string>();
  until = 0;
  changed?: () => void;
  readonly handle = Object.freeze({
    draining: () => Date.now() < this.until,
    begin: () => {
      if (++this.active === 1) this.changed?.();
      let open = true;
      return () => {
        if (!open) return;
        open = false;
        if (--this.active === 0) this.changed?.();
      };
    },
  });
}

const owners = new WeakMap<object, Activity>();
function activity(owner: object): Activity {
  let state = owners.get(owner);
  if (!state) owners.set(owner, state = new Activity());
  return state;
}

/** SDK: no control-file access, no authority to lift the drain or release another owner's work. */
export function updateWork(ctx: Context, isIdle?: () => boolean) {
  const state = activity(ctx.root ?? ctx);
  if (isIdle) {
    state.probes.set(isIdle, ctx.fiber?.name);
    ctx.effect(() => () => {
      state.probes.delete(isIdle);
      state.changed?.();
    });
    state.changed?.();
  }
  return state.handle;
}

// The scheduler is also used without a host, so bind by instance, never by process.
export function actorWork(actor: object) {
  return activity(actor).handle;
}

// An ingress accepted before the drain may still be validating media. Allow
// only its synchronous submission, not unrelated work in a later async turn.
export function handOffToActor<T>(actor: object | undefined, submit: () => T): T {
  if (!actor) return submit();
  const state = activity(actor);
  const previous = state.handingOff;
  state.handingOff = true;
  try { return submit(); } finally { state.handingOff = previous; }
}

export function actorDraining(actor: object): boolean {
  const state = activity(actor);
  return !state.handingOff && state.handle.draining();
}

function idleService(service: unknown): boolean {
  return !!service && typeof service === 'object' && 'isUpdateIdle' in service
    && typeof service.isUpdateIdle === 'function' && service.isUpdateIdle() === true;
}

function readDrain(rootDir: string, revision: string, now: number): number {
  const dir = path.join(rootDir, 'update-control');
  const parent = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!parent) return 0;
  if (!parent.isDirectory()) throw new Error('Invalid update control directory');
  const file = path.join(dir, 'drain.json');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return 0;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512) throw new Error('Invalid drain file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) {
      throw new Error('Drain file changed');
    }
    const buffer = Buffer.alloc(513);
    if (fs.readSync(fd, buffer) !== stat.size) throw new Error('Drain file changed');
    const text = buffer.toString('utf8', 0, stat.size);
    // Neither allowed value can contain a colon. JSON.parse alone would
    // silently accept a repeated field and keep the last value.
    if (text.split(':').length !== 3) throw new Error('Invalid drain fields');
    const lease: unknown = JSON.parse(text);
    if (!lease || typeof lease !== 'object' || Object.keys(lease).length !== 2
      || !('revision' in lease) || typeof lease.revision !== 'string' || !/^[a-f0-9]{40}$/u.test(lease.revision)
      || !('until' in lease) || typeof lease.until !== 'number'
      || !Number.isSafeInteger(lease.until) || lease.until > now + MAX_DRAIN_MS) throw new Error('Invalid drain lease');
    return lease.revision === revision && lease.until > now ? lease.until : 0;
  } finally {
    fs.closeSync(fd);
  }
}

function publish(rootDir: string, data: string): fs.Stats {
  const parent = path.join(rootDir, 'data');
  const dir = path.join(parent, 'updates');
  if (!fs.lstatSync(parent).isDirectory()) throw new Error('Invalid data directory');
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir, { mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('Invalid runtime status directory');
  const tmp = path.join(dir, `.runtime-${randomUUID()}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    let stat: fs.Stats;
    try {
      fs.writeFileSync(fd, data);
      stat = fs.fstatSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, path.join(dir, 'runtime.json'));
    return stat;
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* Never replace a complete heartbeat with a partial file. */ }
    throw error;
  }
}

export function installUpdateIdle(ctx: Context, rootDir: string, revision: string, version: string): () => void {
  const host = activity(ctx.root);
  if (host.changed) throw new Error('Update heartbeat already installed');
  const actor = ctx.get('actor');
  const scheduler = actor && owners.get(actor);
  let stopped = false;
  let queued = false;
  let last = '';
  let published: fs.Stats | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let controlValid = true;
  let plugins: string[] = [];
  const refresh = (force = false) => {
    if (stopped) return;
    const at = Date.now();
    let idle = false;
    let safeMode = true;
    try {
      const mode = ctx.lifecycle.safeMode;
      if (typeof mode !== 'boolean') throw new Error('Unknown safe mode');
      // listDetailed scans package directories. Never rescan them for each
      // message; inventory is refreshed at every pulse and drain transition.
      if (force || !plugins.length) {
        plugins = [];
        const entries = ctx.pluginManager.listDetailed();
        if (!entries.some(entry => entry.isCore && entry.status === 'running')
          || !entries.every(({ id, status }) => typeof id === 'string' && id && ['running', 'disabled', 'failed'].includes(status))) {
          throw new Error('Unknown plugin status');
        }
        plugins = entries.filter(item => item.status === 'running').map(item => item.id).sort();
      }
      safeMode = mode;
      const probes = new Set(host.probes.values());
      idle = controlValid && ctx.root.fiber.state === 'active' && host.active === 0 && scheduler?.active === 0
        && !!actor && ctx.get('actor') === actor && idleService(actor) && idleService(ctx.get('ingress'))
        && idleService(ctx.get('jobs')) && idleService(ctx.get('approval'))
        && ['ext-cron', 'ext-maintenance'].every(id => !plugins.includes(id) || probes.has(id))
        && [...host.probes.keys()].every(isIdle => isIdle() === true);
    } catch { /* A missing or throwing provider is never evidence of quiescence. */ }
    const status = { revision, version, idle, safeMode, plugins, draining: host.handle.draining(), pid: process.pid };
    const key = JSON.stringify(status);
    if (!force && key === last) return;
    try {
      published = publish(rootDir, JSON.stringify({ ...status, at }));
      last = key;
    } catch { /* No fresh heartbeat means no handover. Retry on the next pulse. */ }
  };
  const changed = () => {
    if (queued || stopped) return;
    queued = true;
    queueMicrotask(() => { queued = false; refresh(); });
  };
  const poll = (force: boolean) => {
    const prior = host.until;
    const valid = controlValid;
    try {
      host.until = readDrain(rootDir, revision, Date.now());
      controlValid = true;
    } catch {
      controlValid = false;
      if (!host.handle.draining()) host.until = 0;
    }
    if (scheduler) scheduler.until = host.until;
    if (prior !== host.until) {
      clearTimeout(expiry);
      if (host.until) {
        expiry = setTimeout(() => poll(false), Math.max(0, host.until - Date.now()));
        expiry.unref();
      }
    }
    if (force || valid !== controlValid || prior !== host.until) refresh(true);
  };
  host.changed = changed;
  if (scheduler) scheduler.changed = changed;
  const offAsked = ctx.on('approval/asked', changed);
  const offDecided = ctx.on('approval/decided', changed);
  const offPlugin = ctx.on('internal/plugin', () => { plugins = []; changed(); });
  poll(true);
  const heartbeat = setInterval(() => poll(true), HEARTBEAT_MS);
  const control = setInterval(() => poll(false), 500);
  heartbeat.unref();
  control.unref();
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(heartbeat);
    clearInterval(control);
    clearTimeout(expiry);
    offAsked();
    offDecided();
    offPlugin();
    host.changed = undefined;
    host.until = 0;
    if (scheduler) {
      scheduler.changed = undefined;
      scheduler.until = 0;
    }
    if (!published) return;
    try {
      const parent = path.join(rootDir, 'data');
      const dir = path.join(parent, 'updates');
      if (!fs.lstatSync(parent).isDirectory() || !fs.lstatSync(dir).isDirectory()) return;
      const file = path.join(dir, 'runtime.json');
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.dev === published.dev && stat.ino === published.ino) fs.unlinkSync(file);
    } catch { /* A missing/unwritable heartbeat also expires at the supervising host. */ }
  };
}
