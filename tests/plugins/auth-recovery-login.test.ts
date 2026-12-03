import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context, WebuiRequest } from '../../src/contracts.ts';
import { WebuiAuthManager } from '../../src/plugins/webui/auth-session.ts';
import { handleApiRequest, type ApiContext } from '../../src/plugins/webui/api-routes.ts';
import * as maintenance from '../../plugins/ext-maintenance.ts';

describe('maintenance recovery login', () => {
  let root: string;
  let dataDir: string;
  let securityPath: string;
  let disposers: Array<() => void>;
  const secret = maintenance.base32Encode(Buffer.from('12345678901234567890'));
  const codes = ['ABCDE12345', '1234567890ABCDEF'];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-login-'));
    dataDir = path.join(root, 'data');
    securityPath = path.join(dataDir, 'plugin-data', maintenance.name, 'security-totp.json');
    fs.mkdirSync(path.dirname(securityPath), { recursive: true });
    fs.writeFileSync(securityPath, JSON.stringify({ secret, enabled: true, recoveryHashes: codes.map(maintenance.hashRecoveryCode) }));
    disposers = [];
  });

  afterEach(() => {
    for (const dispose of disposers) dispose();
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function manager(): WebuiAuthManager {
    const auth = new WebuiAuthManager({ dataDir, password: 'password' });
    const ctx = {
      effect(callback: () => () => void) { disposers.push(callback()); },
      storage: {
        db: {},
        pluginDataDir: () => path.dirname(securityPath),
        cache: () => ({ dir: path.join(dataDir, 'cache', maintenance.name) }),
      },
      webui: {
        registerPage: () => () => {},
        registerRoute: () => () => {},
        registerAuthHook(hook: (req: WebuiRequest) => Promise<boolean>) {
          return auth.registerAuthHook((req) => hook(req as unknown as WebuiRequest));
        },
      },
    };
    maintenance.apply(ctx as unknown as Context);
    return auth;
  }

  function request(body: Record<string, unknown> = {}): http.IncomingMessage {
    return { headers: {}, socket: { remoteAddress: '127.0.0.1' }, body } as unknown as http.IncomingMessage;
  }

  it.each(['recoveryCode', 'recovery_code', 'backupCode', 'code'])('normalizes and consumes %s once, persisting remaining hashes across re-instantiation', async (field) => {
    const auth = manager();
    const req = request({ [field]: 'abcde-12345' });
    const results = await Promise.all([auth.login(req, 'password'), auth.login(req, 'password')]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(securityPath, 'utf8')).recoveryHashes).toEqual([maintenance.hashRecoveryCode(codes[1])]);
    const restarted = manager();
    expect(await restarted.login(req, 'password')).toMatchObject({ ok: false, status: 401 });
    expect(await restarted.login(request({ [field]: '12345678-90abcdef' }), 'password')).toMatchObject({ ok: true });
    expect(JSON.parse(fs.readFileSync(securityPath, 'utf8')).recoveryHashes).toEqual([]);
  });

  it('rejects malformed and wrong codes and rate-limits hook failures', async () => {
    const auth = manager();
    const malformed = ['bad', 'ABCDE12', 'ABCDE!12345', 'A'.repeat(17), '0000000000'];
    auth.updateSettings({ authRateLimit: { maxAttempts: malformed.length, windowMs: 60_000 } });
    for (const recoveryCode of malformed) {
      expect(await auth.login(request({ recoveryCode }), 'password')).toMatchObject({ ok: false, status: 401 });
    }
    expect(await auth.login(request({ recoveryCode: codes[0] }), 'password')).toMatchObject({ ok: false, status: 429 });
    expect(JSON.parse(fs.readFileSync(securityPath, 'utf8')).recoveryHashes).toHaveLength(2);
  });

  it('requires the password and still accepts a six-digit TOTP', async () => {
    const auth = manager();
    expect(await auth.login(request({ recoveryCode: codes[0] }), 'wrong')).toMatchObject({ ok: false, status: 401 });
    expect(await auth.login(request({ code: maintenance.generateTotp(secret) }), 'password')).toMatchObject({ ok: true });
    expect(JSON.parse(fs.readFileSync(securityPath, 'utf8')).recoveryHashes).toHaveLength(2);
  });

  it('fails closed when consuming a recovery code cannot be persisted', async () => {
    const auth = manager();
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('write denied'); });
    expect(await auth.login(request({ recoveryCode: codes[0] }), 'password')).toMatchObject({ ok: false, status: 401 });
    rename.mockRestore();
    expect(JSON.parse(fs.readFileSync(securityPath, 'utf8')).recoveryHashes).toHaveLength(2);
    expect(await auth.login(request({ recoveryCode: codes[0] }), 'password')).toMatchObject({ ok: true });
  });

  it('passes the parsed HTTP login body to the recovery hook', async () => {
    const auth = manager();
    const req = Readable.from([Buffer.from(JSON.stringify({ password: 'password', recovery_code: 'abcde-12345' }))]);
    Object.assign(req, { method: 'POST', headers: { 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' } });
    let status = 0;
    let response = '';
    const res = {
      setHeader: vi.fn(),
      writeHead(code: number) { status = code; },
      end(body: string) { response = body; },
    };
    await handleApiRequest({ auth } as ApiContext, req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse, new URL('http://localhost/api/auth/login'), '/api/auth/login');
    expect(status).toBe(200);
    expect(JSON.parse(response).token).toEqual(expect.any(String));
    expect(JSON.parse(fs.readFileSync(securityPath, 'utf8')).recoveryHashes).toHaveLength(1);
  });
});
