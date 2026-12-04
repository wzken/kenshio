import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebuiAuthManager } from '../src/plugins/webui/auth-session.ts';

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
