import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getSandboxStatus, resolveSandboxHealthUrl } from '../src/plugins/webui/sandbox-status.ts';
import { handleConsoleRoutes } from '../src/plugins/webui/console-routes.ts';
import type { ApiContext } from '../src/plugins/webui/api-routes.ts';
import { sandboxSidecarEndpoint, selectSandboxDriver } from '../src/runtime/sandbox-config.ts';

const tempDirs: string[] = [];

function makeDataDir(workspaceNames: string[] = []): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-sandbox-'));
  tempDirs.push(dir);
  const workspaces = path.join(dir, 'workspaces');
  fs.mkdirSync(workspaces, { recursive: true });
  for (const name of workspaceNames) fs.mkdirSync(path.join(workspaces, name), { recursive: true });
  fs.writeFileSync(path.join(workspaces, 'not-a-workspace.txt'), 'x');
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('sandbox status probe', () => {
  it('normalizes the health URL and strips query/hash', () => {
    const url = resolveSandboxHealthUrl({
      KENSHIO_SANDBOX_URL: 'http://sandbox:8080/base/?x=1#top',
      KENSHIO_SANDBOX_TOKEN: 'secret-token',
    });
    expect(url).toBe('http://sandbox:8080/base/health');
    expect(resolveSandboxHealthUrl({ KENSHIO_SANDBOX_URL: 'http://sandbox:8080' })).toBeUndefined();
    expect(
      resolveSandboxHealthUrl({
        KENSHIO_SANDBOX_URL: 'ftp://sandbox:8080',
        KENSHIO_SANDBOX_TOKEN: 't',
      }),
    ).toBeUndefined();
  });

  it('reports configured/reachable/config limits/workspace count without leaking the token', async () => {
    const dataDir = makeDataDir(['a', 'b']);
    const fetched: Array<{ url: string; auth: string | null }> = [];
    const status = await getSandboxStatus({
      dataDir,
      env: {
        KENSHIO_SANDBOX_URL: 'http://sandbox:8080/',
        KENSHIO_SANDBOX_TOKEN: 'super-secret-token',
      },
      config: {
        allowGroupUsers: true,
        allowPrivateUsers: false,
        defaultTimeoutSec: 999,
        maxFileSizeMb: 0,
      },
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        fetched.push({
          url: String(input),
          auth: new Headers(init?.headers).get('authorization'),
        });
        return new Response('{"ok":true}', { status: 200 });
      }) as typeof fetch,
    });

    expect(fetched).toHaveLength(1);
    expect(fetched[0]!.url).toBe('http://sandbox:8080/health');
    expect(fetched[0]!.auth).toBeNull();
    expect(status).toEqual({
      configured: true,
      reachable: true,
      driver: 'sidecar-http',
      isolation: { seccomp: true, landlock: false, bwrap: false },
      allowGroupUsers: true,
      allowPrivateUsers: false,
      timeoutSec: 60,
      maxFileSizeMb: 1,
      workspaceCount: 2,
    });
    expect(JSON.stringify(status)).not.toContain('super-secret-token');
    expect(JSON.stringify(status)).not.toContain('sandbox:8080');
  });

  it('marks an unreachable sidecar offline but still returns saved limits', async () => {
    const status = await getSandboxStatus({
      dataDir: makeDataDir(),
      env: {
        KENSHIO_SANDBOX_URL: 'http://sandbox:8080',
        KENSHIO_SANDBOX_TOKEN: 't',
      },
      config: { allowGroupUsers: false, allowPrivateUsers: true, defaultTimeoutSec: 15, maxFileSizeMb: 5 },
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    expect(status).toMatchObject({
      configured: true,
      reachable: false,
      allowPrivateUsers: true,
      timeoutSec: 15,
      maxFileSizeMb: 5,
      workspaceCount: 0,
    });
  });

  it('does not call the network when URL or token is missing', async () => {
    let called = false;
    const status = await getSandboxStatus({
      dataDir: makeDataDir(),
      env: { KENSHIO_SANDBOX_URL: '', KENSHIO_SANDBOX_TOKEN: '' },
      fetchImpl: (async () => {
        called = true;
        return new Response('{}');
      }) as typeof fetch,
    });
    expect(called).toBe(false);
    expect(status).toMatchObject({
      configured: false,
      reachable: false,
      timeoutSec: 30,
      maxFileSizeMb: 20,
    });
  });

  it('treats non-2xx /health as offline', async () => {
    const status = await getSandboxStatus({
      dataDir: makeDataDir(),
      env: { KENSHIO_SANDBOX_URL: 'http://sandbox:8080', KENSHIO_SANDBOX_TOKEN: 't' },
      fetchImpl: (async () => new Response('nope', { status: 503 })) as typeof fetch,
    });
    expect(status.reachable).toBe(false);
  });

  it('selects local without sidecar credentials, or when explicitly configured', async () => {
    const sidecarEnv = { KENSHIO_SANDBOX_URL: 'http://sandbox:8080', KENSHIO_SANDBOX_TOKEN: 'secret' };
    expect(selectSandboxDriver('auto', { KENSHIO_SANDBOX_URL: sidecarEnv.KENSHIO_SANDBOX_URL })).toBe('local');
    expect(selectSandboxDriver('auto', sidecarEnv)).toBe('sidecar-http');
    expect(selectSandboxDriver('sidecar', {})).toBe('sidecar-http');
    expect(sandboxSidecarEndpoint('exec', { ...sidecarEnv, KENSHIO_SANDBOX_URL: 'http://user:pass@sandbox' })).toBeUndefined();
    for (const [env, config] of [[{}, {}], [sidecarEnv, { driverMode: 'local' }]] as const) {
      const status = await getSandboxStatus({
        dataDir: makeDataDir(), env, config,
        localSandbox: { available: async () => true },
        fetchImpl: async () => { throw new Error('unexpected network request'); },
      });
      expect(status).toMatchObject({
        configured: true, reachable: true, driver: 'local',
        isolation: { seccomp: true, landlock: true, bwrap: false },
      });
    }
  });

  it('reports unavailable isolation and keeps explicit sidecar selection when credentials are missing', async () => {
    const options = {
      dataDir: makeDataDir(),
      env: {},
      localSandbox: {
        available: async () => false,
        unavailableReason: () => '宿主机内核未启用 Landlock（需 Linux 5.13+），或请启用独立 Sidecar 沙盒',
      },
    };
    expect(await getSandboxStatus(options)).toMatchObject({
      configured: true, reachable: false, driver: 'local',
      isolation: { seccomp: false, landlock: false, bwrap: false },
      reason: expect.stringContaining('Landlock'),
    });
    expect(await getSandboxStatus({ ...options, config: { driverMode: 'sidecar' } })).toMatchObject({
      configured: false, reachable: false, driver: 'sidecar-http',
    });
  });
});


describe('GET /api/system/sandbox-status route', () => {
  it('returns only the status fields and never the sandbox URL/token', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const previousUrl = process.env.KENSHIO_SANDBOX_URL;
    const previousToken = process.env.KENSHIO_SANDBOX_TOKEN;
    process.env.KENSHIO_SANDBOX_URL = `http://127.0.0.1:${port}`;
    process.env.KENSHIO_SANDBOX_TOKEN = 'route-secret-token';

    const dataDir = makeDataDir(['one', 'two', 'three']);
    const api = {
      dataDir,
      pluginManager: {
        listDetailed: () => [
          {
            id: 'ext-sandbox',
            name: 'ext-sandbox',
            config: { allowGroupUsers: true, defaultTimeoutSec: 45, maxFileSizeMb: 12 },
          },
        ],
      },
    } as unknown as ApiContext;

    let status = 0;
    let body = '';
    const res = {
      statusCode: 0,
      setHeader() {},
      writeHead(code: number) {
        status = code;
      },
      end(chunk?: string) {
        body += chunk ?? '';
      },
    };
    const req = { url: '/api/system/sandbox-status', method: 'GET', headers: {} };

    try {
      const handled = await handleConsoleRoutes(
        api,
        req as unknown as http.IncomingMessage,
        res as unknown as http.ServerResponse,
        '/api/system/sandbox-status',
        'GET',
      );
      expect(handled).toBe(true);
      expect(status).toBe(200);
      const payload = JSON.parse(body) as Record<string, unknown>;
      expect(payload).toEqual({
        configured: true,
        reachable: true,
        driver: 'sidecar-http',
        isolation: { seccomp: true, landlock: false, bwrap: false },
        allowGroupUsers: true,
        allowPrivateUsers: false,
        timeoutSec: 45,
        maxFileSizeMb: 12,
        workspaceCount: 3,
      });
      expect(body).not.toContain('route-secret-token');
      expect(body).not.toContain(String(port));
    } finally {
      if (previousUrl === undefined) delete process.env.KENSHIO_SANDBOX_URL;
      else process.env.KENSHIO_SANDBOX_URL = previousUrl;
      if (previousToken === undefined) delete process.env.KENSHIO_SANDBOX_TOKEN;
      else process.env.KENSHIO_SANDBOX_TOKEN = previousToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
