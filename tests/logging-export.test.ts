import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type WebuiService } from '../src/contracts.ts';
import * as loggingPlugin from '../src/plugins/logging/index.ts';
import * as webuiPlugin from '../src/plugins/webui/index.ts';
import * as pluginManagerPlugin from '../src/plugins/webui/plugin-manager.ts';

describe('operational log export and host diagnostics', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function loginForLogs(baseUrl: string): Promise<string> {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'export-pass' }),
    });
    expect(login.status).toBe(200);
    return ((await login.json()) as { token: string }).token;
  }

  async function start(config: { authDisabled?: boolean } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-log-export-'));
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

    const ctx = new Context();
    await ctx.plugin(loggingPlugin, { dataDir });
    cleanups.push(() => ctx.root.fiber.dispose());
    ctx.logs.forPlugin('ext-demo').warn(
      'Authorization: Bearer file-secret apiKey=sk-export-secret https://example.test/x?token=query-secret',
    );

    let port = 0;
    await ctx.plugin(pluginManagerPlugin, { rootDir: root, dataDir });
    await ctx.plugin(webuiPlugin, {
      rootDir: root,
      dataDir,
      host: '127.0.0.1',
      port: 0,
      ...(config.authDisabled ? { authDisabled: true } : { password: 'export-pass' }),
      onListening: (value) => {
        port = value;
      },
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = config.authDisabled ? '' : await loginForLogs(baseUrl);
    return { ctx, root, dataDir, baseUrl, token };
  }

  it('exports a redacted ZIP with diagnostics and requires authentication', async () => {
    const { baseUrl, token } = await start();
    expect((await fetch(`${baseUrl}/api/logs/export?days=7`)).status).toBe(401);
    const res = await fetch(`${baseUrl}/api/logs/export?days=7`, {
      headers: { 'X-Kenshio-Token': token },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/zip');
    expect(res.headers.get('content-disposition')).toContain('attachment');

    const entries = unzipSync(new Uint8Array(await res.arrayBuffer()));
    expect(Object.keys(entries).sort()).toEqual(['diagnostics.json', 'logs/recent.jsonl']);
    const logText = Buffer.from(entries['logs/recent.jsonl']!).toString('utf8');
    const diagnosticsText = Buffer.from(entries['diagnostics.json']!).toString('utf8');
    for (const secret of ['file-secret', 'sk-export-secret', 'query-secret']) {
      expect(logText).not.toContain(secret);
      expect(diagnosticsText).not.toContain(secret);
    }
    expect(logText).toContain('[plugin:ext-demo]');
    expect(JSON.parse(diagnosticsText)).toMatchObject({
      version: expect.any(String),
      logEntries: expect.any(Number),
      host: {
        dataDir: { relativePath: 'data', available: true },
      },
    });
  });

  it('rejects invalid export windows and protects the route in auth-disabled mode', async () => {
    const normal = await start();
    for (const days of ['0', '15', '1.5', 'nope']) {
      const res = await fetch(`${normal.baseUrl}/api/logs/export?days=${days}`, {
        headers: { 'X-Kenshio-Token': normal.token },
      });
      expect(res.status, days).toBe(400);
    }

    const disabled = await start({ authDisabled: true });
    const res = await fetch(`${disabled.baseUrl}/api/logs/export?days=7`);
    expect(res.status).toBe(403);
  });

  it('returns process/host memory, CPU load, and dataDir disk statistics without absolute paths', async () => {
    const { baseUrl, token, root } = await start();
    const res = await fetch(`${baseUrl}/api/system/host-stats`, {
      headers: { 'X-Kenshio-Token': token },
    });
    expect(res.status).toBe(200);
    const stats = (await res.json()) as {
      process: { pid: number; memory: { rss: number; heapUsed: number }; cpuPercent: number };
      host: { cpuCount: number; memory: { totalBytes: number } };
      dataDir: { relativePath: string; available: boolean; totalBytes?: number };
    };
    expect(stats.process.pid).toBe(process.pid);
    expect(stats.process.memory.rss).toBeGreaterThan(0);
    expect(stats.process.memory.heapUsed).toBeGreaterThan(0);
    expect(stats.process.cpuPercent).toBeGreaterThanOrEqual(0);
    expect(stats.host.cpuCount).toBeGreaterThan(0);
    expect(stats.host.memory.totalBytes).toBeGreaterThan(0);
    expect(stats.dataDir).toMatchObject({ relativePath: 'data', available: true });
    expect(JSON.stringify(stats)).not.toContain(root);
  });

  it('does not expose an absolute path when dataDir disk statistics fail', async () => {
    const { baseUrl, token, dataDir } = await start();
    const statfs = vi.spyOn(fs, 'statfsSync').mockImplementation(() => {
      throw new Error(`ENOENT: cannot inspect ${dataDir}`);
    });
    try {
      const res = await fetch(`${baseUrl}/api/system/host-stats`, {
        headers: { 'X-Kenshio-Token': token },
      });
      expect(res.status).toBe(200);
      const stats = (await res.json()) as {
        dataDir: { relativePath: string; available: boolean; error?: string };
      };
      expect(stats.dataDir).toEqual({
        relativePath: 'data',
        available: false,
        error: 'disk-stats-unavailable',
      });
      expect(JSON.stringify(stats)).not.toContain(dataDir);
    } finally {
      statfs.mockRestore();
    }
  });

  it('preloads persisted logs into WebUI memory immediately after restart', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-log-preload-'));
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

    const first = new Context();
    await first.plugin(loggingPlugin, { dataDir });
    first.logs.forPlugin('ext-before-crash').error('restart evidence');
    await first.root.fiber.dispose();

    const second = new Context();
    await second.plugin(loggingPlugin, { dataDir });
    cleanups.push(() => second.root.fiber.dispose());
    let port = 0;
    await second.plugin(pluginManagerPlugin, { rootDir: root, dataDir });
    await second.plugin(webuiPlugin, {
      rootDir: root,
      dataDir,
      host: '127.0.0.1',
      port: 0,
      password: 'export-pass',
      onListening: (value) => { port = value; },
    });
    const webui = second.get('webui') as WebuiService;
    expect(webui).toBeTruthy();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = await loginForLogs(baseUrl);
    const res = await fetch(`${baseUrl}/api/logs`, { headers: { 'X-Kenshio-Token': token } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { logs: Array<{ message: string; plugin?: string }> };
    expect(body.logs).toContainEqual(expect.objectContaining({
      plugin: 'ext-before-crash',
      message: '[plugin:ext-before-crash] restart evidence',
    }));
  });
});
