import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runUpdate } from '../scripts/update.mjs';
import { permitted, runHost, validRequest } from '../scripts/update/controller.mjs';
import { mailbox } from '../scripts/update/host-io.mjs';
import * as hostIO from '../scripts/update/host-io.mjs';

const revision = 'a'.repeat(40);
const current = { formatVersion: 1, revision, version: '2.7.0', channel: 'stable', distribution: 'archive' };
const candidate = { version: '2.7.1', digest: 'e'.repeat(64) };
const now = Date.parse('2026-10-05T23:59:00Z');
const req = { nonce: randomUUID(), revision, channel: 'stable', action: 'apply', targetRevision: 'b'.repeat(40),
  targetId: candidate.digest, version: candidate.version, at: now, automatic: false };
const roots: string[] = [];
const temp = fs.realpathSync(os.tmpdir());
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of roots.splice(0)) {
    expect(fs.realpathSync(dir)).toBe(dir);
    expect(path.dirname(dir)).toBe(temp);
    expect(path.basename(dir)).toMatch(/^kenshio-controller-/);
    fs.rmSync(dir, { recursive: true });
  }
});

function fixture() {
  const hostDir = fs.mkdtempSync(path.join(temp, 'kenshio-controller-'));
  roots.push(hostDir);
  const root = path.join(hostDir, 'releases', 'initial');
  const state = path.join(hostDir, 'state');
  const dir = path.join(root, 'data', 'updates');
  for (const name of [state, dir]) fs.mkdirSync(name, { mode: 0o700, recursive: true });
  fs.symlinkSync('releases/initial', path.join(hostDir, 'current'));
  const botUid = process.geteuid!() + 1;
  const config = { botUid, requiredPlugins: ['turn-runtime'], update: { channel: 'stable', publicKey: 'not a key' } };
  const put = (file: string, value: unknown) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  put(path.join(hostDir, 'host.json'), config);
  put(path.join(root, 'build-info.json'), current);
  const request = path.join(dir, 'request.json');
  put(request, { ...req, at: Date.now() });
  const receipt = path.join(state, 'controller.json');
  const status = path.join(root, 'update-control', 'status.json');
  const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async input => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith('/releases?per_page=30')) return Response.json([{ tag_name: 'v2.7.1', draft: false, prerelease: false }]);
    if (url.endsWith('/git/ref/tags/v2.7.1')) return Response.json({ ref: 'refs/tags/v2.7.1', object: { type: 'commit', sha: req.targetRevision } });
    throw new Error('unexpected request');
  };
  const run = (command: string, confirm?: string) => runHost({ command, hostDir, fetchImpl, confirm });
  return { hostDir, root, dir, state, request, receipt, status, config, put, read, run, calls };
}

describe('privileged controller boundary', () => {
  it('never treats a missing host, unpinned apply or channel override as an installation request', async () => {
    for (const args of [['apply'], ['tick'], ['check', '--url', 'x'], ['recover', '--channel', 'dev'],
      ['apply', '--host', '/not-used', '--confirm', 'latest'], ['preview', '--host', '/not-used', '--channel', 'stable']]) {
      await expect(runUpdate(args)).rejects.toThrow();
    }
    await expect(runUpdate(['--help'])).resolves.toHaveProperty('usage');
  });

  it('rejects arbitrary inputs and accepts older claims only for the exact pending operation', () => {
    expect(validRequest(req, current, 'stable', now)).toBe(true);
    for (const change of [{ path: '/tmp' }, { command: 'run' }, { action: 'recover' }, { nonce: '1' }, { automatic: 1 },
      { at: now + 1 }, { revision: 'c'.repeat(40) }, { targetId: 'latest' }, { version: '2.8.0-dev' }, { channel: 'beta' }]) {
      expect(validRequest({ ...req, ...change }, current, 'stable', now)).toBe(false);
    }
    expect(validRequest(req, current, 'stable', now + 300000)).toBe(false);
    expect(validRequest(req, current, 'stable', now + 300000, true)).toBe(true);
    expect(validRequest(req, current, 'stable', now + 86400000, true)).toBe(false);
  });

  it('cannot widen the preauthorized release line or escape a window by changing the automatic bit', () => {
    const policy = { channel: 'stable', autoAllowed: true, allowApply: true, window: '23:00-02:00 UTC' };
    const pin = { approvedDigest: candidate.digest };
    const major = { ...candidate, version: '3.0.0' };
    for (const automatic of [true, false]) {
      expect(permitted(policy, {}, current, candidate, automatic, now)).toBe(true);
      expect(permitted(policy, pin, current, { ...candidate, pluginReview: { count: 1 } }, automatic, now)).toBe(false);
      expect(permitted(policy, {}, current, major, automatic, now)).toBe(false);
      expect(permitted(policy, pin, current, major, automatic, now)).toBe(!automatic);
      expect(permitted(policy, { approvedDigest: 'd'.repeat(64) }, current, candidate, automatic, now)).toBe(false);
      expect(permitted(policy, {}, current, candidate, automatic, now + 3 * 3600000)).toBe(false);
      expect(permitted({ ...policy, allowApply: false }, pin, current, candidate, automatic, now)).toBe(false);
    }
  });

  if (process.platform === 'linux') {
    it.each([false, true])('requires independent host review regardless of mailbox automatic=%s', async automatic => {
      const f = fixture();
      vi.spyOn(Date, 'now').mockReturnValue(now);
      f.put(path.join(f.hostDir, 'host.json'), { ...f.config, update: { ...f.config.update, allowRequests: true, allowApply: true,
        auto: { start: '23:00', end: '02:00' }, approvedDigest: candidate.digest } });
      expect(await f.run('tick')).toMatchObject({ allowApply: true, autoAllowed: true });
      const pluginReview = { count: 1, ids: ['secret-user-id'], digest: 'd'.repeat(64) };
      f.put(f.receipt, { ...f.read(f.receipt), ...candidate, pluginReview, phase: 'ready', targetRevision: req.targetRevision });
      vi.spyOn(hostIO, 'mailbox').mockImplementation((_root, _uid, name) => name === 'request.json' ? { ...req, automatic } : undefined);
      const status = await f.run('tick');
      expect(status).toMatchObject({ phase: 'ready', acknowledged: req.nonce, allowApply: false, autoAllowed: false, reason: expect.stringMatching(/1 个.*后台写入.*宿主/) });
      expect(f.read(f.receipt).pluginReview).toEqual(pluginReview);
      expect(JSON.stringify(f.read(f.status))).not.toMatch(/secret-user-id|pluginReview|kenshio-controller-|not a key/);
      expect(f.calls).toEqual([]);
      expect(fs.existsSync(path.join(f.root, 'update-control', 'drain.json'))).toBe(false);
    });

    it('does not follow bot-supplied links, trust a different UID, or accept unbounded input', () => {
      const f = fixture();
      const get = () => mailbox(f.root, process.geteuid!(), 'request.json');
      expect(get()).toMatchObject({ nonce: req.nonce });
      expect(mailbox(f.root, f.config.botUid, 'request.json')).toBeUndefined();
      f.put(f.request, { value: 'a'.repeat(4096) });
      expect(get()).toBeUndefined();
      fs.symlinkSync(f.state, path.join(f.root, 'data', 'unexpected'));
      fs.symlinkSync(path.join(f.hostDir, 'host.json'), path.join(f.dir, 'runtime.json'));
      expect(mailbox(f.root, process.geteuid!(), 'runtime.json')).toBeUndefined();
    });

    it('checks without side effects and fails before invoking an adapter if the key is not trusted', async () => {
      const f = fixture();
      expect(await f.run('check')).toMatchObject({ state: 'available', target: { version: candidate.version } });
      expect(fs.existsSync(f.status)).toBe(false);
      expect(await f.run('preview')).toMatchObject({ phase: 'blocked', reason: expect.stringContaining('签名') });
      expect(f.calls).toHaveLength(4);
      expect(JSON.stringify(f.read(f.status))).not.toContain('not a key');
      expect(fs.realpathSync(path.join(f.hostDir, 'current'))).toBe(f.root);
      expect(await f.run('apply', candidate.digest)).toMatchObject({ phase: 'blocked' });
      expect(fs.readdirSync(f.state)).toEqual(['controller.json']);
    });

    it('requires explicit operator opt-in and never retries an ambiguous interrupted start', async () => {
      const f = fixture();
      expect(await f.run('tick')).toMatchObject({ phase: 'idle', allowRequests: false, allowApply: false, autoAllowed: false });
      f.put(f.receipt, { ...f.read(f.receipt), phase: 'applying', targetRevision: req.targetRevision });
      for (const cmd of ['tick', 'preview', 'tick']) {
        expect(await f.run(cmd)).toMatchObject({ manual: true, phase: 'blocked', allowApply: false });
      }
      expect(f.calls).toEqual([]);
      expect(fs.existsSync(path.join(f.root, 'update-control', 'drain.json'))).toBe(false);
    });
  }
});
