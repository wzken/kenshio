import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebuiAuthManager } from '../../src/plugins/webui/auth-session.ts';
import { TotpStateStore, base32Encode, generateTotp } from '../../src/plugins/webui/totp-state.ts';

const roots: string[] = [];
const secret = base32Encode(Buffer.from('fixed test secret'));

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function createAuth(dataDir: string): WebuiAuthManager {
  return new WebuiAuthManager({ dataDir, password: 'password' });
}

describe('core WebUI TOTP state', () => {
  it('keeps login enforcement after maintenance auth hooks are removed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-totp-'));
    roots.push(root);
    const dataDir = path.join(root, 'data');
    const auth = createAuth(dataDir);
    expect(auth.totpState.save({ secret, enabled: true, recoveryHashes: [] })).toBe(true);

    const hookDisposer = auth.registerAuthHook(async () => true);
    hookDisposer();
    expect(await auth.login({
      headers: {}, socket: { remoteAddress: '127.0.0.1' }, body: {},
    } as never, 'password')).toMatchObject({ ok: false, status: 401 });
    expect(await auth.login({
      headers: {}, socket: { remoteAddress: '127.0.0.1' }, body: { code: generateTotp(secret) },
    } as never, 'password')).toMatchObject({ ok: true });
  });

  it.each(['{broken', '{"enabled":true,"secret":"  "}', '{"enabled":true,"secret":""}'])(
    'treats invalid persisted state as an enabled lock and refuses replacement (%s)', async (contents) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-totp-corrupt-'));
      roots.push(root);
      const filePath = path.join(root, 'plugin-data', 'ext-maintenance', 'security-totp.json');
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, contents);
      const auth = createAuth(root);
      const store = auth.totpState;
      expect(store.enabled).toBe(true);
      expect(store.usable).toBe(false);
      expect(store.verifyCodeOrConsumeRecovery('123456')).toBe(false);
      expect(store.save({ secret, enabled: false })).toBe(false);
      expect(await auth.login({ headers: {}, socket: { remoteAddress: '127.0.0.1' } } as never, 'password'))
        .toMatchObject({ ok: false, status: 401 });
      expect(fs.readFileSync(filePath, 'utf8')).toBe(contents);
    });

  it('durably consumes each accepted step and fails closed on a persistence error', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-totp-step-'));
    roots.push(root);
    const filePath = path.join(root, 'security-totp.json');
    const store = new TotpStateStore(filePath);
    const start = 1_800_000_000_000;
    const time = vi.spyOn(Date, 'now').mockReturnValue(start);
    const code = generateTotp(secret, start);
    expect(store.save({ secret, enabled: true })).toBe(true);

    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('write denied'); });
    expect(store.verifyCodeOrConsumeRecovery(code)).toBe(false);
    rename.mockRestore();
    expect(store.verifyCodeOrConsumeRecovery(code)).toBe(true);
    const step = start / 30_000;
    expect(store.snapshot.lastUsedStep).toBe(step);

    const restarted = new TotpStateStore(filePath);
    expect(restarted.save({ secret, enabled: true })).toBe(true);
    expect(restarted.snapshot.lastUsedStep).toBe(step);
    expect(restarted.verifyCodeOrConsumeRecovery(code)).toBe(false);
    expect(restarted.verifyCodeOrConsumeRecovery(generateTotp(secret, start - 30_000))).toBe(false);
    time.mockReturnValue(start + 30_000);
    expect(restarted.verifyCodeOrConsumeRecovery(generateTotp(secret))).toBe(true);
  });
});
