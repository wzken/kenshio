import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebuiAuthManager } from '../../src/plugins/webui/auth-session.ts';
import { TotpStateStore, generateTotp } from '../../src/plugins/webui/totp-state.ts';

const roots: string[] = [];

afterEach(() => {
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
    const secret = 'JBSWY3DPEHPK3PXP';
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

  it('treats corrupt persisted state as an enabled lock and refuses replacement', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-totp-corrupt-'));
    roots.push(root);
    const filePath = path.join(root, 'plugin-data', 'ext-maintenance', 'security-totp.json');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{broken');
    const store = new TotpStateStore(filePath);
    expect(store.enabled).toBe(true);
    expect(store.usable).toBe(false);
    expect(store.verifyCodeOrConsumeRecovery('123456')).toBe(false);
    expect(store.save({ secret: 'JBSWY3DPEHPK3PXP', enabled: false })).toBe(false);
    expect(fs.readFileSync(filePath, 'utf8')).toBe('{broken');
  });
});
