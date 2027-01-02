import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONTRACT_VERSION } from '../src/contracts.ts';
import { createKernel } from '../src/kernel.ts';
import { LEDGER_SCHEMA_VERSION } from '../src/ledger/schema.ts';
import { readCurrentVersion, readPackageVersion, readUpdateBuild } from '../src/plugins/webui/version.ts';
import type { discover, DiscoveryResult } from '../src/runtime/update-discovery.ts';
import { updateWork } from '../src/runtime/update-idle.ts';
import { createUpdateService, discoveryId, type UpdateHostStatus } from '../src/runtime/update-service.ts';
import { inMaintenanceWindow, stablePatch, validWindow, versionChannel, type UpdateBuild } from '../src/shared/update.ts';

const current: UpdateBuild = { version: '2.7.0', revision: 'a'.repeat(40), channel: 'stable', distribution: 'archive',
  ledgerSchema: LEDGER_SCHEMA_VERSION, pluginContract: CONTRACT_VERSION };
const target = { version: '2.7.1', revision: 'b'.repeat(40), channel: 'stable' as const, notes: '修复',
  url: 'https://github.com/wzken/kenshio/releases/tag/v2.7.1' };
const available: DiscoveryResult = { state: 'available', target, etag: '"update-1"' };
const digest = 'f'.repeat(64);
const minute = 60_000;
const hour = 60 * minute;
const epoch = Date.parse('2027-01-02T02:30:00Z');
const cleanup: Array<() => unknown> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  while (cleanup.length) await cleanup.pop()!();
});

function temporary() {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'kenshio-update-service-'));
  cleanup.push(() => {
    expect(fs.realpathSync(root)).toBe(root);
    expect(path.dirname(root)).toBe(parent);
    expect(path.basename(root)).toMatch(/^kenshio-update-service-/);
    fs.rmSync(root, { recursive: true });
  });
  return root;
}

function write(root: string, file: string, value: unknown) {
  const dest = path.join(root, file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, typeof value === 'string' ? value : JSON.stringify(value));
}

function build(root: string, extra = {}) {
  write(root, 'package.json', { version: current.version });
  write(root, 'build-info.json', { formatVersion: 1, ...current, ...extra });
}

function heartbeat(root: string, at: number, changes: Partial<UpdateHostStatus> = {}) {
  write(root, 'update-control/status.json', { at, revision: current.revision!, phase: 'idle', channel: 'stable',
    allowRequests: true, allowApply: true, autoAllowed: true, window: '02:00-03:00 UTC', ...changes } satisfies UpdateHostStatus);
}

function harness() {
  const root = temporary();
  const clock = { now: epoch };
  const discovery = vi.fn<typeof discover>().mockResolvedValue(available);
  const host = (changes?: Partial<UpdateHostStatus>) => heartbeat(root, clock.now, changes);
  const boot = (overrides: Partial<UpdateBuild> = {}, safeMode = false) => {
    const service = createUpdateService({ root, current: { ...current, ...overrides }, discovery, now: () => clock.now, safeMode });
    cleanup.push(service.stop);
    return service;
  };
  const requestFile = path.join(root, 'data/updates/request.json');
  const request = () => JSON.parse(fs.readFileSync(requestFile, 'utf8')) as { nonce: string; action: string; targetId: string };
  return { root, clock, host, boot, discovery, request, requestFile };
}

describe('update identity and UTC policy', () => {
  it('uses package and local build metadata, not retired core pointers, and fails closed on inconsistent identities', () => {
    const root = temporary();
    expect(readPackageVersion(root)).toBe('0.1.0');
    expect(readUpdateBuild(root).distribution).toBe('unknown');
    build(root);
    write(root, 'core/current', '99.0.0');
    expect(readCurrentVersion(root)).toBe(current.version);
    expect(readUpdateBuild(root)).toEqual(current);
    for (const invalid of [{ revision: null }, { revision: '0'.repeat(40) }, { version: '2.7.1' }, { ledgerSchema: -1 },
      { pluginContract: 999 }, { channel: 'dev' }, { distribution: 'other' }, { formatVersion: 2 }]) {
      build(root, invalid);
      expect(readUpdateBuild(root)).toMatchObject({ distribution: 'unknown', revision: null });
    }
    build(root, { distribution: 'docker', revision: null });
    expect(readUpdateBuild(root)).toMatchObject({ distribution: 'docker', revision: null });
    write(root, 'build-info.json', '{');
    expect(readUpdateBuild(root).distribution).toBe('unknown');
  });

  it('reads only local source hints; does not follow external worktree links or use them as an archive', () => {
    const root = temporary();
    write(root, 'package.json', { version: '2.7.0-dev' });
    write(root, '.git/HEAD', 'ref: refs/heads/main\n');
    write(root, '.git/refs/heads/main', `${current.revision}\n`);
    expect(readUpdateBuild(root)).toMatchObject({ distribution: 'source', revision: current.revision, channel: 'dev' });
    write(root, '.git/HEAD', 'ref: refs/heads/../outside');
    write(root, '.git/refs/outside', current.revision);
    expect(readUpdateBuild(root)).toMatchObject({ distribution: 'unknown', revision: null });
    write(root, '.git/HEAD', current.revision);
    expect(readUpdateBuild(root).distribution).toBe('source');
  });

  it('limits automated upgrades to increasing stable patch numbers and end-exclusive UTC windows', () => {
    expect(['2.7.0', '2.7.0-rc.1', '2.7.0-beta', '2.7.0-dev.2', '2.07.0', 'v2.7.0', '2.7.0+x'].map(versionChannel))
      .toEqual(['stable', 'beta', 'beta', 'dev', undefined, undefined, undefined]);
    expect(stablePatch('2.7.9', '2.7.10')).toBe(true);
    for (const v of ['2.7.9', '2.7.8', '2.8.0', '3.7.10', '2.7.10-beta.1', '2.7.10-dev']) expect(stablePatch('2.7.9', v)).toBe(false);
    expect(stablePatch('2.7.0-rc.2', '2.7.1')).toBe(false);
    expect(inMaintenanceWindow('02:30-03:30 UTC', epoch)).toBe(true);
    expect(inMaintenanceWindow('02:30-03:30 UTC', epoch + hour)).toBe(false);
    expect(inMaintenanceWindow('23:00-03:00 UTC', epoch)).toBe(true);
    expect(inMaintenanceWindow('23:00-03:00 UTC', epoch - 3 * hour)).toBe(true);
    expect(validWindow('23:00-03:00 UTC')).toBe(true);
    for (const window of ['02:30-02:30 UTC', '02:00-24:00 UTC', '02:00-03:00', '02:00-03:60 UTC']) {
      expect(validWindow(window)).toBe(false);
      expect(inMaintenanceWindow(window, epoch)).toBe(false);
    }
  });
});

describe('update service and host mailbox', () => {
  it('offers discovery without host authority and rejects any extra parameters', async () => {
    const h = harness();
    const service = h.boot();
    expect(service.status()).toMatchObject({ mode: 'notify', phase: 'idle', hostManaged: false });
    const status = await service.act({ action: 'check' });
    expect(status).toMatchObject({ phase: 'available', hostManaged: false, canPrepare: false, canApply: false, target });
    for (const action of ['prepare', 'apply'] as const) {
      await expect(service.act({ action, targetId: status.target!.id })).rejects.toMatchObject({ statusCode: 409 });
    }
    await expect(service.act({ action: 'settings', channel: 'stable', mode: 'auto' })).rejects.toMatchObject({ statusCode: 403 });
    await expect(service.act({ action: 'check', mode: 'auto' })).rejects.toMatchObject({ statusCode: 400 });
    expect(fs.existsSync(h.requestFile)).toBe(false);
    expect(h.discovery).toHaveBeenCalledOnce();
  });

  it('requires a live matching archive host, valid channel and explicit request permission at action time', async () => {
    const h = harness();
    h.host();
    const svc = h.boot();
    const status = await svc.act({ action: 'check' });
    expect(status.canPrepare).toBe(true);
    for (const changes of [{ at: epoch - 5 * minute - 1 }, { at: epoch + 1 }, { channel: 'beta' as const },
      { revision: 'c'.repeat(40) }, { allowRequests: false }, { allowRequests: undefined }]) {
      h.host(changes);
      expect(svc.status()).toMatchObject({ canPrepare: false, canApply: false, autoAllowed: false });
      await expect(svc.act({ action: 'prepare', targetId: status.target!.id })).rejects.toMatchObject({ statusCode: 409 });
    }
    h.host();
    for (const distribution of ['source', 'unknown', 'docker'] as const) expect(h.boot({ distribution }).status().hostManaged).toBe(false);
    expect(h.boot({}, true).status().hostManaged).toBe(false);
    expect(fs.existsSync(h.requestFile)).toBe(false);
  });

  it('coalesces concurrent checks, throttles repeats and discards a late answer after shutdown', async () => {
    const h = harness();
    const svc = h.boot();
    const first = Promise.withResolvers<DiscoveryResult>();
    h.discovery.mockReturnValueOnce(first.promise);
    const results = [svc.act({ action: 'check' }), svc.act({ action: 'check' })];
    expect(svc.status().phase).toBe('checking');
    await expect(svc.act({ action: 'settings', mode: 'manual', channel: 'beta' })).rejects.toMatchObject({ statusCode: 409 });
    expect(h.discovery).toHaveBeenCalledOnce();
    first.resolve(available);
    const [a, b] = await Promise.all(results);
    expect(a).toEqual(b);
    await expect(svc.act({ action: 'check' })).rejects.toMatchObject({ statusCode: 429 });
    h.clock.now += minute;
    const next = Promise.withResolvers<DiscoveryResult>();
    h.discovery.mockReturnValueOnce(next.promise);
    const stopped = svc.act({ action: 'check' });
    svc.stop();
    expect(h.discovery.mock.calls.at(-1)![0].signal?.aborted).toBe(true);
    next.resolve({ state: 'current' });
    await expect(stopped).rejects.toThrow();
    expect(h.boot().status().target).toEqual(a.target);
  });

  it('persists preferences and deferral, binding cached results to one channel and current revision', async () => {
    const h = harness();
    const svc = h.boot();
    await svc.act({ action: 'settings', mode: 'manual', channel: 'stable' });
    await svc.tick();
    expect(h.discovery).not.toHaveBeenCalled();
    const { target: found } = await svc.act({ action: 'check' });
    const snoozed = await svc.act({ action: 'defer', targetId: found!.id });
    expect(snoozed.snoozedUntil).toBe(epoch + 24 * hour);
    svc.stop();
    const restarted = h.boot();
    expect(restarted.status()).toMatchObject({ mode: 'manual', target: found, snoozedUntil: snoozed.snoozedUntil });
    h.discovery.mockResolvedValueOnce({ state: 'unchanged', etag: available.etag });
    expect((await restarted.act({ action: 'check' })).target).toEqual(found);
    expect(h.discovery.mock.calls.at(-1)![0].etag).toBe(available.etag);
    const other = h.boot({ revision: 'c'.repeat(40) }).status();
    expect(other.mode).toBe('manual');
    expect(other.target).toBeUndefined();
    const switched = await restarted.act({ action: 'settings', mode: 'notify', channel: 'beta' });
    expect(switched.target).toBeUndefined();
    expect(switched.snoozedUntil).toBeUndefined();
    await restarted.tick();
    expect(h.discovery.mock.calls.at(-1)![0]).toMatchObject({ channel: 'beta', etag: undefined });
  });

  it('separates discovery ID from verified digest and waits for the matching host acknowledgement across restarts', async () => {
    const h = harness();
    h.host();
    const svc = h.boot();
    const id = discoveryId(target);
    expect((await svc.act({ action: 'check' })).target?.id).toBe(id);
    expect((await svc.act({ action: 'prepare', targetId: id })).phase).toBe('preparing');
    const req = h.request();
    expect(req).toEqual({ action: 'prepare', automatic: false, nonce: expect.any(String), at: epoch, channel: 'stable',
      revision: current.revision, version: target.version, targetRevision: target.revision, targetId: id });
    svc.stop();
    const restarted = h.boot();
    const ready = { phase: 'ready' as const, digest, targetRevision: target.revision };
    h.host({ ...ready, acknowledged: 'not-the-request' });
    expect(restarted.status()).toMatchObject({ phase: 'preparing', canApply: false });
    h.host({ ...ready, acknowledged: req.nonce, digest: 'invalid' });
    expect(restarted.status().canApply).toBe(false);
    h.host({ ...ready, acknowledged: req.nonce, allowApply: false });
    expect(restarted.status().canApply).toBe(false);
    h.host({ ...ready, acknowledged: req.nonce });
    expect(restarted.status()).toMatchObject({ phase: 'ready', canApply: true, compatibility: 'compatible', target: { id: digest } });
    await expect(restarted.act({ action: 'apply', targetId: id })).rejects.toMatchObject({ statusCode: 409 });
    const result = await restarted.act({ action: 'apply', targetId: digest });
    expect(result).toMatchObject({ phase: 'waiting', canApply: false });
    expect(h.request()).toMatchObject({ action: 'apply', targetId: digest, automatic: false });
    expect(h.request().nonce).not.toBe(req.nonce);
    await expect(restarted.act({ action: 'apply', targetId: digest })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('requires stable opt-in and a UTC window; never automates a cross-minor, cross-major or prerelease update', async () => {
    const h = harness();
    const svc = h.boot();
    const enable = () => svc.act({ action: 'settings', channel: 'stable', mode: 'auto' });
    for (const changes of [{ allowApply: false }, { autoAllowed: false }, { window: undefined },
      { window: '99:00-03:00 UTC' }, { window: '02:00-02:00 UTC' }]) {
      h.host(changes);
      await expect(enable()).rejects.toMatchObject({ statusCode: 403 });
    }
    h.host();
    await expect(svc.act({ action: 'settings', channel: 'beta', mode: 'auto' })).rejects.toMatchObject({ statusCode: 403 });
    await enable();
    for (const version of ['2.8.0', '3.0.0', '2.7.2-beta.1']) {
      h.clock.now += 24 * hour;
      h.host();
      h.discovery.mockResolvedValueOnce({ state: 'available', target: { ...target, version, channel: versionChannel(version)!,
        url: `https://github.com/wzken/kenshio/releases/tag/v${version}` } });
      await svc.tick();
      expect(fs.existsSync(h.requestFile)).toBe(false);
    }
  });

  it('automates only inside the window and after deferral, submitting prepare and apply once each', async () => {
    const h = harness();
    h.host({ window: '23:00-00:00 UTC' });
    const svc = h.boot();
    await svc.act({ action: 'settings', channel: 'stable', mode: 'auto' });
    await svc.tick();
    expect(svc.status().canPrepare).toBe(true);
    expect(fs.existsSync(h.requestFile)).toBe(false);
    await svc.act({ action: 'defer', targetId: discoveryId(target) });
    h.host();
    await svc.tick();
    expect(fs.existsSync(h.requestFile)).toBe(false);
    h.clock.now += 24 * hour;
    h.host();
    await svc.tick();
    const prepare = h.request();
    expect(prepare).toMatchObject({ action: 'prepare', automatic: true, targetId: discoveryId(target) });
    await svc.tick();
    expect(h.request()).toEqual(prepare);
    h.host({ phase: 'ready', targetRevision: target.revision, acknowledged: prepare.nonce, digest });
    await svc.tick();
    const apply = h.request();
    expect(apply).toMatchObject({ action: 'apply', automatic: true, targetId: digest });
    h.host({ phase: 'failed', targetRevision: target.revision, acknowledged: apply.nonce });
    await svc.tick();
    await svc.tick();
    expect(h.request()).toEqual(apply);
    expect(svc.status().phase).toBe('failed');
  });

  it('does not resubmit a timed-out automatic request after the next scheduled check or a restart', async () => {
    const h = harness();
    h.host();
    const svc = h.boot();
    await svc.act({ action: 'settings', channel: 'stable', mode: 'auto' });
    await svc.tick();
    const request = h.request();
    expect(request.action).toBe('prepare');
    h.clock.now += 6 * minute;
    h.host();
    expect(svc.status()).toMatchObject({ phase: 'failed', canPrepare: false, canApply: false });
    svc.stop();
    h.clock.now = epoch + 24 * hour;
    h.host();
    const restarted = h.boot();
    await restarted.tick();
    expect(restarted.status()).toMatchObject({ phase: 'failed', canPrepare: false });
    expect(h.request()).toEqual(request);
    expect(h.discovery).toHaveBeenCalledOnce();
  });

  it('schedules one delayed check, leaves unknown and safe installations dormant, and stops polling on teardown', async () => {
    vi.useFakeTimers();
    const h = harness();
    const svc = h.boot();
    svc.start();
    svc.start();
    h.boot({ distribution: 'unknown' }).start();
    h.boot({}, true).start();
    await vi.advanceTimersByTimeAsync(89_999);
    expect(h.discovery).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(h.discovery).toHaveBeenCalledOnce();
    svc.stop();
    h.clock.now += 24 * hour;
    await vi.advanceTimersByTimeAsync(2 * minute);
    expect(h.discovery).toHaveBeenCalledOnce();
  });

  it('backs off discovery failures, redacts upstream details and refuses to overwrite a damaged record', async () => {
    const h = harness();
    const svc = h.boot();
    h.discovery.mockRejectedValueOnce(new Error('secret-failure'));
    await svc.tick();
    expect(svc.status().phase).toBe('failed');
    expect(JSON.stringify(svc.status())).not.toContain('secret-failure');
    h.clock.now += minute;
    await svc.tick();
    expect(h.discovery).toHaveBeenCalledOnce();
    h.clock.now += hour;
    await svc.tick();
    expect(svc.status().phase).toBe('available');
    svc.stop();
    write(h.root, 'data/updates/preferences.json', '{bad');
    const broken = h.boot();
    expect(broken.status().phase).toBe('blocked');
    await broken.tick();
    await expect(broken.act({ action: 'check' })).rejects.toMatchObject({ statusCode: 503 });
    expect(fs.readFileSync(path.join(h.root, 'data/updates/preferences.json'), 'utf8')).toBe('{bad');
  });
});

// Exercise the real carrier and plugin mount, not handleApiRequest in isolation.
// Only the ephemeral loopback server is contacted; never check GitHub here.
async function bootStudio(authDisabled: boolean) {
  const root = temporary();
  build(root);
  heartbeat(root, Date.now());
  const password = 'update-service-fixture';
  const ready = Promise.withResolvers<number>();
  const ctx = await createKernel({ rootDir: root, safeMode: false, loadUserPlugins: false, registerSignalHandlers: false,
    webuiAuthDisabled: authDisabled, webuiPassword: password, webuiPort: 0, onWebuiListening: ready.resolve });
  cleanup.push(() => ctx.root.fiber.dispose());
  const base = `http://127.0.0.1:${await ready.promise}`;
  const headers: Record<string, string> = { Origin: base, 'Content-Type': 'application/json' };
  const request = (method: string, value?: unknown, overrides = {}, route = '/api/updates') => fetch(`${base}${route}`, {
    method, headers: { ...headers, ...overrides }, body: value === undefined ? undefined : JSON.stringify(value), redirect: 'error',
  });
  async function login() {
    const response = await request('POST', { password }, {}, '/api/auth/login');
    expect(response.status).toBe(200);
    headers['X-Kenshio-Token'] = (await response.json() as { token: string }).token;
  }
  return { root, request, login, ctx };
}

describe('managed archive kernel and private Studio route', () => {
  const settings = { action: 'settings', channel: 'beta', mode: 'manual' };
  it('requires authentication and same origin, limits input and returns only public update fields', async () => {
    const { ctx, root, request, login } = await bootStudio(false);
    expect((await request('GET')).status).toBe(401);
    expect((await request('POST', settings)).status).toBe(401);
    await login();
    expect((await request('POST', settings, { Origin: 'https://other.invalid' })).status).toBe(403);
    expect((await request('GET', undefined, { 'X-Kenshio-Ext-Plugin': 'ext-example' })).status).toBe(403);
    expect((await request('POST', settings, { 'Content-Type': 'text/plain' })).status).toBe(415);
    expect((await request('POST', { ...settings, url: 'https://other.invalid' })).status).toBe(400);
    expect((await request('POST', { ...settings, note: 'x'.repeat(2048) })).status).toBe(413);
    expect((await request('DELETE')).status).toBe(405);
    const response = await request('GET');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const info = await response.json();
    expect(info).toMatchObject({ current, channel: 'stable', phase: 'idle', hostManaged: true });
    expect(JSON.stringify(info)).not.toContain(root);
    expect(await (await request('GET', undefined, {}, '/api/status')).json()).toMatchObject({ build: current });
    expect(await (await request('POST', settings)).json()).toMatchObject({ channel: 'beta', mode: 'manual' });
    expect(ctx.get('updates')?.status().mode).toBe('manual');
    expect(fs.existsSync(path.join(root, 'data/updates/request.json'))).toBe(false);
  });

  it('denies the update route entirely in authentication-disabled mode and suppresses host permissions', async () => {
    const { ctx, request } = await bootStudio(true);
    expect((await request('GET')).status).toBe(403);
    expect((await request('POST', settings)).status).toBe(403);
    expect(await (await request('GET', undefined, {}, '/api/status')).json()).not.toHaveProperty('build');
    expect(ctx.get('updates')?.status()).toMatchObject({ hostManaged: false, autoAllowed: false });
  });

  it('publishes a real idle archive heartbeat, follows in-flight work, and withdraws it on disposal', async () => {
    const { ctx, root } = await bootStudio(false);
    const file = path.join(root, 'data/updates/runtime.json');
    const read = () => JSON.parse(fs.readFileSync(file, 'utf8')) as { idle: boolean; plugins: string[] };
    expect(read()).toMatchObject({ revision: current.revision, version: current.version, idle: true, draining: false,
      pid: process.pid, safeMode: false, plugins: expect.arrayContaining(['maintenance-runtime', 'turn-runtime', 'jobs']) });
    const finish = updateWork(ctx).begin();
    await Promise.resolve();
    expect(read().idle).toBe(false);
    finish();
    await Promise.resolve();
    expect(read().idle).toBe(true);
    await ctx.root.fiber.dispose();
    expect(fs.existsSync(file)).toBe(false);
  });
});
