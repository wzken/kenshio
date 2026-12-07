import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebuiAuthManager } from '../src/plugins/webui/auth-session.ts';
import { forallAsync } from './helpers/property.ts';

function request(headers: http.IncomingHttpHeaders = {}): http.IncomingMessage {
  return {
    headers,
    socket: { remoteAddress: '127.0.0.1', encrypted: false },
  } as unknown as http.IncomingMessage;
}

describe('WebUI token scopes', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
  });

  it('blocks password and session authentication when system settings are corrupt', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-auth-settings-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const existing = new WebuiAuthManager({ dataDir, password: 'existing-password' });
    const session = await existing.login(request(), 'existing-password');
    if (!session.ok) throw new Error('test login failed');
    const settingsFile = path.join(dataDir, 'system.json');
    fs.writeFileSync(settingsFile, '{broken');

    const noPassword = new WebuiAuthManager({ dataDir, password: '' });
    expect(noPassword.initialGeneratedPassword).toBeUndefined();
    expect(fs.readFileSync(settingsFile, 'utf8')).toBe('{broken');

    const blocked = new WebuiAuthManager({ dataDir, password: 'existing-password' });
    expect(blocked.initialGeneratedPassword).toBeUndefined();
    await expect(blocked.login(request(), 'existing-password')).resolves.toMatchObject({ ok: false, status: 503 });
    await expect(blocked.isAuthenticated(request({ authorization: `Bearer ${session.token}` }))).resolves.toBe(false);
    expect(() => blocked.updateSettings({ newPassword: 'replacement-password' })).toThrow('settings unavailable');
    expect(fs.readFileSync(settingsFile, 'utf8')).toBe('{broken');
  });

  it('requires a fresh login when the password changes during an auth hook', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-auth-change-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const auth = new WebuiAuthManager({ dataDir, password: 'initial-password' });
    const hook = Promise.withResolvers<boolean>();
    const removeHook = auth.registerAuthHook(() => hook.promise);
    const pending = auth.login(request(), 'initial-password');
    auth.updateSettings({ newPassword: 'new-password' });
    hook.resolve(true);
    await expect(pending).resolves.toMatchObject({ ok: false, status: 401 });
    removeHook();
    await expect(auth.login(request(), 'new-password')).resolves.toMatchObject({ ok: true });
  });

  it('keeps the existing verifier when durable session revocation fails', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-auth-persist-failure-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const auth = new WebuiAuthManager({ dataDir });
    auth.updateSettings({ newPassword: 'existing-password' });
    const existing = await auth.login(request(), 'existing-password');
    expect(existing.ok).toBe(true);
    if (!existing.ok) throw new Error('test login failed');
    const rename = fs.renameSync;
    const failSessionWrite = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === path.join(dataDir, 'webui-sessions.json')) throw new Error('test session write failure');
      rename(from, to);
    });
    try {
      expect(() => auth.updateSettings({ newPassword: 'replacement-password' })).toThrow('test session write failure');
    } finally {
      failSessionWrite.mockRestore();
    }
    const restarted = new WebuiAuthManager({ dataDir });
    await expect(restarted.isAuthenticated(request({ authorization: `Bearer ${existing.token}` }))).resolves.toBe(true);
    await expect(restarted.login(request(), 'replacement-password')).resolves.toMatchObject({ ok: false });
    await expect(restarted.login(request(), 'existing-password')).resolves.toMatchObject({ ok: true });
  });

  it('only invalidates sessions and in-flight logins when password rotation succeeds', async () => {
    await forallAsync('password rotation matches the durable session state', (rng) => ({
      commits: rng.bool(),
      suffix: rng.string('abcdef0123456789', 1, 16),
      pendingCount: rng.int(1, 3),
    }), async ({ commits, suffix, pendingCount }) => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-auth-rotation-'));
      cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
      const oldPassword = `old-password-${suffix}`;
      const newPassword = `new-password-${suffix}`;
      const auth = new WebuiAuthManager({ dataDir, password: 'fixture-bootstrap-password' });
      auth.updateSettings({ newPassword: oldPassword });
      const original = await auth.login(request(), oldPassword);
      if (!original.ok) throw new Error('test login failed');

      const gate = Promise.withResolvers<boolean>();
      const hook = vi.fn(() => gate.promise);
      const removeHook = auth.registerAuthHook(hook);
      const pending = Array.from({ length: pendingCount }, () => auth.login(request(), oldPassword));
      try {
        expect(hook).toHaveBeenCalledTimes(pendingCount);
        const rotate = () => auth.updateSettings({ newPassword });
        if (commits) rotate();
        else {
          const rename = fs.renameSync;
          const failSessionWrite = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (to === path.join(dataDir, 'webui-sessions.json')) throw new Error('test session write failure');
            rename(from, to);
          });
          try {
            expect(rotate).toThrow('test session write failure');
          } finally {
            failSessionWrite.mockRestore();
          }
        }
      } finally {
        gate.resolve(true);
        removeHook();
      }

      const settled = await Promise.all(pending);
      const restarted = new WebuiAuthManager({ dataDir });
      const authenticated = (token: string) => restarted.isAuthenticated(request({ authorization: `Bearer ${token}` }));
      await expect(authenticated(original.token)).resolves.toBe(!commits);
      for (const login of settled) {
        expect(login).toMatchObject(commits ? { ok: false, status: 401 } : { ok: true });
        if (login.ok) await expect(authenticated(login.token)).resolves.toBe(true);
      }
      await expect(restarted.login(request(), commits ? oldPassword : newPassword)).resolves.toMatchObject({ ok: false, status: 401 });
      await expect(restarted.login(request(), commits ? newPassword : oldPassword)).resolves.toMatchObject({ ok: true });
    }, { runs: 8 });
  });

  it('does not accept an extension path token as an ordinary admin session', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-auth-scope-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const auth = new WebuiAuthManager({ dataDir, password: 'scope-pass-123' });

    const login = await auth.login(request(), 'scope-pass-123');
    expect(login.ok).toBe(true);
    if (!login.ok) return;
    const adminRequest = request({ authorization: `Bearer ${login.token}` });
    const issued = auth.issueExtPathToken(adminRequest, 'demo-ext');

    expect(auth.verifyExtPathToken('demo-ext', issued.token)).toBe(true);
    expect(auth.verifyExtPathToken('other-ext', issued.token)).toBe(false);
    expect(await auth.isAuthenticated(request({ 'x-kenshio-token': issued.token }))).toBe(false);
    expect(
      await auth.isAuthenticated(request({ authorization: `Bearer ${issued.token}` })),
    ).toBe(false);
    expect(
      await auth.isAuthenticated(request({ cookie: `kenshio_session=${issued.token}` })),
    ).toBe(false);

    auth.revokeSession(login.token);
    expect(auth.verifyExtPathToken('demo-ext', issued.token)).toBe(false);
  });
});
