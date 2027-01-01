import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from '../src/contracts.ts';
import { createKernel } from '../src/kernel.ts';
import { composeStudioApiRoutes } from '../src/runtime-profile.ts';
import * as llmRouterPlugin from '../src/plugins/llm-router/index.ts';
import * as approvalPlugin from '../src/plugins/approval/index.ts';
import * as lifecyclePlugin from '../src/plugins/lifecycle.ts';
import * as pipelinePlugin from '../src/engine/pipeline.ts';
import * as webuiPlugin from '../src/plugins/webui/index.ts';
import * as pluginManagerPlugin from '../src/plugins/webui/plugin-manager.ts';
import * as storagePlugin from '../src/plugins/storage-sqlite/index.ts';
import * as memorySystem from '../src/plugins/memory-system.ts';
import * as conversationCore from '../src/plugins/conversation-core.ts';
import * as mediaStudioPlugin from '../src/studio/media-registration.ts';
import { createMediaVault } from '../src/runtime/media-vault.ts';
import { createPrivacyWall } from '../src/ledger/privacy.ts';
import type { CorePluginMeta, PluginManagerServiceImpl } from '../src/plugins/webui/plugin-manager.ts';
import {
  MAX_SESSIONS,
  WebuiAuthManager,
} from '../src/plugins/webui/auth-session.ts';
import {
  createPluginSnapshot,
  listPluginSnapshots,
  restorePluginSnapshot,
} from '../src/plugins/webui/plugin-utils.ts';
import { SECRET_PLACEHOLDER } from '../src/plugin-kit.ts';
import { hashPassword } from '../src/plugins/webui/auth-session.ts';
import { EXT_BRIDGE_SCRIPT, injectBridgeIntoHtml } from '../src/plugins/webui/ext-bridge.ts';
import { groupEvent } from './engine/live-harness.ts';

/** 目录快照完成标记的文件名（与 `plugin-utils.ts` 的 SNAPSHOT_COMPLETE_MARKER 一致）。 */
const SNAPSHOT_COMPLETE_MARKER = '.kenshio-snapshot-complete';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 含进程内 tsc 门禁与大量 HTTP 往返，慢机器/高负载下默认 15s 偏紧。
vi.setConfig({ testTimeout: 60_000 });

describe('webui server, auth, sandboxed ext pages, and pluginManager hot lifecycle', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setupWebui(opts: {
    password?: string;
    authDisabled?: boolean;
    systemJson?: Record<string, unknown>;
    corePlugins?: CorePluginMeta[];
    host?: string;
    trustedHosts?: string[];
    /** 复用已经初始化的临时根目录（模拟 Bot 重启：同一个 data/ 再起一个 server） */
    tempRoot?: string;
  } = {}) {
    const tempRoot =
      opts.tempRoot ?? fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-webui-'));
    const dataDir = path.join(tempRoot, 'data');
    if (!opts.tempRoot) cleanups.push(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(tempRoot, 'plugins', 'ui'), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, 'public'), { recursive: true });
    fs.writeFileSync(path.join(tempRoot, 'public', 'index.html'), '<html><body>Kenshio UI</body></html>', 'utf8');
    if (opts.systemJson) {
      fs.writeFileSync(path.join(dataDir, 'system.json'), JSON.stringify(opts.systemJson), 'utf8');
    }

    const ctx = new Context();
    await ctx.plugin(lifecyclePlugin, {
      dataDir,
      safeMode: false,
      registerSignalHandlers: false,
    });
    await ctx.plugin(pipelinePlugin, {});

    let port = 0;
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pluginManagerPlugin, { rootDir: tempRoot, dataDir, corePlugins: opts.corePlugins });
    await ctx.plugin(webuiPlugin, {
      rootDir: tempRoot,
      dataDir,
      host: opts.host ?? '127.0.0.1',
      port: 0,
      password: opts.password ?? 'test-pass-123',
      authDisabled: opts.authDisabled,
      trustedHosts: opts.trustedHosts,
      reservedApiRoutes: composeStudioApiRoutes([approvalPlugin, llmRouterPlugin, conversationCore, memorySystem, mediaStudioPlugin]),
      onListening: (p) => {
        port = p;
      },
    });
    const modelFiber = await ctx.plugin(llmRouterPlugin, { dataDir });
    return { ctx, tempRoot, modelFiber, baseUrl: `http://127.0.0.1:${port}` };
  }

  async function loginAsAdmin(baseUrl: string, password: string): Promise<string> {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    expect(loginRes.status).toBe(200);
    const { token } = (await loginRes.json()) as { token: string };
    return token;
  }

  function authHeaders(token: string): Record<string, string> {
    return { 'X-Kenshio-Token': token };
  }

  it('keeps ledger routes until conversation-core unloads and withdraws long-term routes separately', async () => {
    const { ctx, baseUrl, tempRoot } = await setupWebui();
    const headers = authHeaders(await loginAsAdmin(baseUrl, 'test-pass-123'));
    const endpoint = `${baseUrl}/api/cognitive/scopes`;
    expect((await fetch(endpoint)).status).toBe(401);
    expect((await fetch(endpoint, { headers })).status).toBe(404);
    expect(() => ctx.webui.registerRoute('conversation-core', 'GET', '/api/cognitive/scopes', () => ({}))).toThrow(/reserved owner/);
    const impostor = {
      name: 'conversation-core',
      inject: ['webui'],
      apply(child: Context) {
        expect(() => child.webui.registerRoute('conversation-core', 'GET', '/api/cognitive/scopes', () => ({}))).toThrow(/reserved owner/);
      },
    };
    await (await ctx.plugin(impostor)).dispose();
    await ctx.plugin(storagePlugin, { dataDir: path.join(tempRoot, 'data') });
    const core = await ctx.plugin(conversationCore);
    const memory = await ctx.plugin(memorySystem);
    expect((await fetch(endpoint, { headers })).status).toBe(200);
    const readPages = async () => (await (await fetch(`${baseUrl}/api/status`, { headers })).json()).pages;
    expect(await readPages()).not.toEqual(expect.arrayContaining([expect.objectContaining({ pluginName: 'memory-system' })]));
    expect((await fetch(`${baseUrl}/api/cognitive/recall-sandbox`, { method: 'POST', headers })).status).toBe(404);
    for (const route of ['recall-lab', 'distill']) {
      const response = await fetch(`${baseUrl}/api/cognitive/${route}`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{}',
      });
      expect(response.status).toBe(400);
    }
    await memory.dispose();
    expect((await fetch(endpoint, { headers })).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/cognitive/reviews`, { headers })).status).toBe(404);
    await core.dispose();
    expect((await fetch(endpoint, { headers })).status).toBe(404);
    expect(await readPages()).not.toEqual(expect.arrayContaining([expect.objectContaining({ pluginName: 'memory-system' })]));
  });

  it('mounts and removes media Studio routes and status metadata with the provider fiber', async () => {
    const { ctx, baseUrl, tempRoot } = await setupWebui();
    const headers = authHeaders(await loginAsAdmin(baseUrl, 'test-pass-123'));
    const endpoint = `${baseUrl}/api/media/assets`;
    expect((await fetch(endpoint, { headers })).status).toBe(404);
    await ctx.plugin(storagePlugin, { dataDir: path.join(tempRoot, 'data') });
    await ctx.plugin(conversationCore);
    const db = ctx.storage.db;
    ctx.provide('media', createMediaVault({ db, dataDir: path.join(tempRoot, 'data'), privacy: createPrivacyWall(db) }));
    const studio = await ctx.plugin(mediaStudioPlugin);
    const readStatus = async () => (await fetch(`${baseUrl}/api/status`, { headers })).json();
    const assets = await fetch(endpoint, { headers });
    expect(assets.status, await assets.text()).toBe(200);
    expect((await readStatus()).pages).not.toContainEqual(expect.objectContaining({ pluginName: 'media-studio' }));
    expect((await readStatus()).routeOwners).toContain('media-studio');
    const uploadUrl = `${baseUrl}/api/media/upload?scopeKey=global&confirmPublic=1`;
    const upload = (contentType: string, body: Buffer) => fetch(uploadUrl, {
      method: 'POST', headers: { ...headers, 'Content-Type': contentType }, body: Uint8Array.from(body),
    });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6X+q0sAAAAASUVORK5CYII=', 'base64');
    expect((await upload('image/png', png)).status).toBe(415);
    const oversizedStatus = await new Promise<number | undefined>((resolve, reject) => {
      const req = http.request(uploadUrl, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream', 'Content-Length': 20 * 1024 * 1024 + 1 },
      }, (response) => { response.resume(); resolve(response.statusCode); });
      req.on('error', reject);
      req.end();
    });
    expect(oversizedStatus).toBe(413);
    const uploaded = await upload('application/octet-stream', png);
    expect(uploaded.status, await uploaded.text()).toBe(200);
    expect(fs.readdirSync(path.join(tempRoot, 'data', 'cache', 'webui-uploads'))).toEqual([]);
    await studio.dispose();
    expect((await fetch(endpoint, { headers })).status).toBe(404);
    expect((await readStatus()).pages).not.toContainEqual(expect.objectContaining({ pluginName: 'media-studio' }));
    expect((await readStatus()).routeOwners).not.toContain('media-studio');
  });

  it('restores saved plugin config separately from failed runtime activation', async () => {
    const { ctx, tempRoot, baseUrl } = await setupWebui();
    const file = 'demo-activation.ts';
    fs.writeFileSync(path.join(tempRoot, 'plugins', file), `
      export const schema = { title: 'Demo', fields: { value: { type: 'string', label: 'Value', default: 'initial' } } };
      export function apply(ctx, config) {
        if (config.value === 'invalid') throw new Error('test activation failure');
      }
    `);
    const manager = ctx.get('pluginManager') as PluginManagerServiceImpl;
    await manager.reload(file);
    const token = await loginAsAdmin(baseUrl, 'test-pass-123');
    const headers = { ...authHeaders(token), 'Content-Type': 'application/json' };
    const toggle = await fetch(`${baseUrl}/api/plugins/demo-activation/toggle`, {
      method: 'POST', headers, body: JSON.stringify({ enabled: 'false' }),
    });
    expect(toggle.status).toBe(400);

    const response = await fetch(`${baseUrl}/api/configs/plugin:demo-activation`, {
      method: 'PUT', headers, body: JSON.stringify({ data: { value: 'invalid' } }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      ok: false, saved: false, reloaded: false, activationFailed: true, restored: true, diskRestored: true,
    });
    const configsPath = path.join(tempRoot, 'data', 'plugin-configs.json');
    const rename = fs.renameSync;
    const failPersistence = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === configsPath) throw new Error('test persistence failure');
      rename(from, to);
    });
    try {
      await expect(manager.savePluginConfig(file, { value: 'new' })).rejects.toThrow('test persistence failure');
    } finally {
      failPersistence.mockRestore();
    }
    expect(manager.listDetailed()).toContainEqual(expect.objectContaining({ file, status: 'running', config: { value: 'initial' } }));
    expect(JSON.parse(fs.readFileSync(configsPath, 'utf8'))).not.toHaveProperty('demo-activation');
    fs.writeFileSync(path.join(tempRoot, 'plugins', 'other.ts'), 'export function apply() {}');
    await manager.reload('other.ts');
    const whole = await fetch(`${baseUrl}/api/configs/plugin-configs.json`, {
      method: 'PUT', headers, body: JSON.stringify({ data: {
        'demo-activation': { config: { value: 'invalid' } }, other: { enabled: false },
      } }),
    });
    expect(whole.status).toBe(409);
    expect(await whole.json()).toMatchObject({ activationFailed: true, diskRestored: true, restored: true });
    const disk = JSON.parse(fs.readFileSync(configsPath, 'utf8'));
    expect(disk).not.toHaveProperty('demo-activation');
    expect(disk.other).toEqual({ enabled: false });
  });

  /** 直连 WebuiAuthManager（不经 HTTP）时用的最小请求对象。 */
  function fakeAuthRequest(token?: string): IncomingMessage {
    return {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as IncomingMessage;
  }

  function makeStandaloneDataDir(prefix: string): string {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
    const dataDir = path.join(tempRoot, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    return dataDir;
  }

  function rawHttpRequest(
    baseUrl: string,
    method: string,
    rawPath: string,
    headers: Record<string, string> = {},
    body?: string,
  ): Promise<{ status: number; body: string }> {
    const u = new URL(baseUrl);
    const requestHeaders = { ...headers };
    if (
      body !== undefined &&
      !Object.keys(requestHeaders).some((key) => key.toLowerCase() === 'content-length')
    ) {
      requestHeaders['Content-Length'] = String(Buffer.byteLength(body));
    }
    return new Promise((resolve, reject) => {
      const req = http.request(
        { hostname: u.hostname, port: Number(u.port), method, path: rawPath, headers: requestHeaders },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
          );
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }

  it('enforces auth, login rate limiting, registerAuthHook, and revokes tokens on logout', async () => {
    const { ctx, baseUrl } = await setupWebui({
      password: 'correct-password',
      systemJson: { authRateLimit: { maxAttempts: 2, windowMs: 60_000 }, trustProxyHeaders: true },
    });

    // Unauthenticated API -> 401
    const unauthed = await fetch(`${baseUrl}/api/status`);
    expect(unauthed.status).toBe(401);

    // Rate limiting: 2 failures from IP 10.0.0.1 -> 3rd attempt returns 429
    for (let i = 0; i < 2; i++) {
      const bad = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '10.0.0.1' },
        body: JSON.stringify({ password: 'wrong' }),
      });
      expect(bad.status).toBe(401);
    }
    const rateLimited = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '10.0.0.1' },
      body: JSON.stringify({ password: 'correct-password' }),
    });
    expect(rateLimited.status).toBe(429);

    // Different IP succeeds with correct password -> 200 + token
    const okLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '10.0.0.2' },
      body: JSON.stringify({ password: 'correct-password' }),
    });
    expect(okLogin.status).toBe(200);
    const loginSetCookie = okLogin.headers.get('set-cookie') ?? '';
    expect(loginSetCookie).toContain('Path=/');
    expect(loginSetCookie).toContain('HttpOnly');
    expect(loginSetCookie).toContain('SameSite=Lax');
    const { token } = (await okLogin.json()) as { token: string };
    expect(token).toBeTruthy();

    const authed = await fetch(`${baseUrl}/api/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(authed.status).toBe(200);

    // registerAuthHook (simulating 2FA) blocks login missing x-totp header
    const disposeHook = ctx.webui.registerAuthHook(async (req) => req.headers?.['x-totp'] === '654321');
    const missing2fa = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'correct-password' }),
    });
    expect(missing2fa.status).toBe(401);

    const pass2fa = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-totp': '654321' },
      body: JSON.stringify({ password: 'correct-password' }),
    });
    expect(pass2fa.status).toBe(200);
    disposeHook();

    // Logout revokes session token
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    const logoutSetCookie = logoutRes.headers.get('set-cookie') ?? '';
    expect(logoutSetCookie).toContain('Path=/');
    expect(logoutSetCookie).toContain('HttpOnly');
    expect(logoutSetCookie).toContain('SameSite=Lax');
    const afterLogout = await fetch(`${baseUrl}/api/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(afterLogout.status).toBe(401);
  });

  it('persists login sessions across restarts (hashed 0600 store) and logout clears memory + disk', async () => {
    const first = await setupWebui({ password: 'persist-password' });
    const login = await fetch(`${first.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'persist-password' }),
    });
    expect(login.status).toBe(200);
    const { token } = (await login.json()) as { token: string };
    expect(token).toBeTruthy();

    // Cookie 持久化：Max-Age 与默认 24h 会话 TTL 对齐（浏览器重启后 Cookie 仍在）
    const setCookie = login.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('Max-Age=86400');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');

    // 会话文件：版本化、0600、只存 sha256(token)，绝不出现明文 token
    const dataDir = path.join(first.tempRoot, 'data');
    const sessionsPath = path.join(dataDir, 'webui-sessions.json');
    const rawStore = fs.readFileSync(sessionsPath, 'utf8');
    const tokenHash = crypto.createHash('sha256').update(token, 'utf8').digest('hex');
    expect(rawStore).not.toContain(token);
    expect(rawStore).toContain(tokenHash);
    const store = JSON.parse(rawStore) as {
      version: number;
      sessions: Array<{ tokenHash: string; expiresAt: number }>;
    };
    expect(store.version).toBe(1);
    expect(store.sessions).toHaveLength(1);
    expect(store.sessions[0].tokenHash).toBe(tokenHash);
    expect(store.sessions[0].expiresAt).toBeGreaterThan(Date.now());
    // Windows 只映射只读位，无法表达 POSIX 的 0600；在其他平台继续强制校验。
    if (process.platform !== 'win32') {
      expect(fs.statSync(sessionsPath).mode & 0o077).toBe(0);
    }

    // 模拟服务重启：同一个 data/ 再起一个 server，旧 token 仍然有效（无需重新登录）
    const second = await setupWebui({ password: 'persist-password', tempRoot: first.tempRoot });
    expect(
      (await fetch(`${second.baseUrl}/api/status`, { headers: authHeaders(token) })).status,
    ).toBe(200);
    // 直接新建 AuthManager（同一 dataDir）也应认证通过
    const reloaded = new WebuiAuthManager({ dataDir, password: 'persist-password' });
    expect(await reloaded.isAuthenticated(fakeAuthRequest(token))).toBe(true);

    // 登出：内存与磁盘同时清理 -> 再重启后旧 token 失效
    const logout = await fetch(`${second.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: authHeaders(token),
    });
    expect(logout.status).toBe(200);
    const afterLogout = JSON.parse(fs.readFileSync(sessionsPath, 'utf8')) as { sessions: unknown[] };
    expect(afterLogout.sessions).toHaveLength(0);

    const third = await setupWebui({ password: 'persist-password', tempRoot: first.tempRoot });
    expect(
      (await fetch(`${third.baseUrl}/api/status`, { headers: authHeaders(token) })).status,
    ).toBe(401);
  });

  it('revokes persisted sessions on password change so old tokens stay dead', async () => {
    const { baseUrl, tempRoot } = await setupWebui({ password: 'old-password-1' });
    const token = await loginAsAdmin(baseUrl, 'old-password-1');
    const dataDir = path.join(tempRoot, 'data');
    const sessionsPath = path.join(dataDir, 'webui-sessions.json');
    expect((JSON.parse(fs.readFileSync(sessionsPath, 'utf8')) as { sessions: unknown[] }).sessions).toHaveLength(1);

    const change = await fetch(`${baseUrl}/api/system`, {
      method: 'PUT',
      headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ newPassword: 'new-password-2' }),
    });
    expect(change.status).toBe(200);

    // 旧 token 立刻失效，且持久化文件同步清空（重启也不会复活）
    expect((await fetch(`${baseUrl}/api/status`, { headers: authHeaders(token) })).status).toBe(401);
    expect((JSON.parse(fs.readFileSync(sessionsPath, 'utf8')) as { sessions: unknown[] }).sessions).toHaveLength(0);
    const restarted = new WebuiAuthManager({ dataDir, password: 'new-password-2' });
    expect(await restarted.isAuthenticated(fakeAuthRequest(token))).toBe(false);
    expect(await restarted.login(fakeAuthRequest(), 'new-password-2')).toMatchObject({ ok: true });
  });

  it('expires persisted sessions, prunes them from disk, and aligns cookie Max-Age with a custom TTL', async () => {
    // Cookie Max-Age 与会话 TTL 一致（2h -> 7200s）
    const ttlDir = makeStandaloneDataDir('kenshio-webui-session-ttl-');
    const ttlManager = new WebuiAuthManager({ dataDir: ttlDir, password: 'pw', sessionTtlMs: 2 * 60 * 60_000 });
    expect(ttlManager.buildSessionCookie(fakeAuthRequest(), 'tok')).toContain('Max-Age=7200');

    const dataDir = makeStandaloneDataDir('kenshio-webui-session-exp-');
    const sessionsPath = path.join(dataDir, 'webui-sessions.json');
    const shortLived = new WebuiAuthManager({ dataDir, password: 'pw', sessionTtlMs: 40 });
    const login = await shortLived.login(fakeAuthRequest(), 'pw');
    expect(login.ok).toBe(true);
    if (!login.ok) return;
    const tokenHash = crypto.createHash('sha256').update(login.token, 'utf8').digest('hex');
    expect(fs.readFileSync(sessionsPath, 'utf8')).toContain(tokenHash);

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(await shortLived.isAuthenticated(fakeAuthRequest(login.token))).toBe(false);
    const persisted = JSON.parse(fs.readFileSync(sessionsPath, 'utf8')) as { sessions: unknown[] };
    expect(persisted.sessions).toHaveLength(0);

    // 重启也不会让过期会话复活
    const restarted = new WebuiAuthManager({ dataDir, password: 'pw' });
    expect(await restarted.isAuthenticated(fakeAuthRequest(login.token))).toBe(false);
  });

  it('degrades to in-memory sessions when the session store is corrupt and never overwrites it', async () => {
    const dataDir = makeStandaloneDataDir('kenshio-webui-session-corrupt-');
    const sessionsPath = path.join(dataDir, 'webui-sessions.json');
    const corrupt = '{ this is not valid json';
    fs.writeFileSync(sessionsPath, corrupt, 'utf8');

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const manager = new WebuiAuthManager({ dataDir, password: 'pw' });
      // 记录错误、按空会话降级、不崩溃
      expect(errorSpy.mock.calls.some((args) => String(args[0]).includes('corrupted'))).toBe(true);
      expect(await manager.isAuthenticated(fakeAuthRequest('deadbeef'))).toBe(false);

      // fail-open：坏文件不影响本进程登录可用性
      const login = await manager.login(fakeAuthRequest(), 'pw');
      expect(login.ok).toBe(true);
      if (!login.ok) return;
      expect(await manager.isAuthenticated(fakeAuthRequest(login.token))).toBe(true);
      // 但坏文件必须原样保留，供用户修复/恢复
      expect(fs.readFileSync(sessionsPath, 'utf8')).toBe(corrupt);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('trims persisted sessions to MAX_SESSIONS on load, dropping expired/invalid records', async () => {
    const dataDir = makeStandaloneDataDir('kenshio-webui-session-cap-');
    const sessionsPath = path.join(dataDir, 'webui-sessions.json');
    const now = Date.now();
    const bulk = Array.from({ length: MAX_SESSIONS + 5 }, (_, i) => ({
      tokenHash: crypto.createHash('sha256').update(`bulk-session-${i}`).digest('hex'),
      expiresAt: now + 60_000 + i,
    }));
    const sessions = [
      ...bulk,
      { tokenHash: crypto.createHash('sha256').update('expired').digest('hex'), expiresAt: now - 1 },
      { tokenHash: 'not-a-valid-hash', expiresAt: now + 120_000 },
      { junk: true },
    ];
    fs.writeFileSync(sessionsPath, JSON.stringify({ version: 1, sessions }), 'utf8');

    new WebuiAuthManager({ dataDir, password: 'pw' });
    const persisted = JSON.parse(fs.readFileSync(sessionsPath, 'utf8')) as {
      sessions: Array<{ tokenHash: string; expiresAt: number }>;
    };
    expect(persisted.sessions).toHaveLength(MAX_SESSIONS);
    // 保留最晚过期的记录（非法/过期记录被剔除后仍有上限裁剪）
    expect(Math.max(...persisted.sessions.map((s) => s.expiresAt))).toBe(now + 60_000 + MAX_SESSIONS + 4);
    for (const rec of persisted.sessions) {
      expect(rec.tokenHash).toMatch(/^[a-f0-9]{64}$/);
      expect(rec.expiresAt).toBeGreaterThan(now);
    }
  });

  it('keys login rate limiting on the last X-Forwarded-For hop so spoofed leftmost values cannot reset it', async () => {
    const { baseUrl } = await setupWebui({
      password: 'correct-password',
      systemJson: { authRateLimit: { maxAttempts: 2, windowMs: 60_000 }, trustProxyHeaders: true },
    });

    const login = (xff: string, password: string) =>
      fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': xff },
        body: JSON.stringify({ password }),
      });

    // 最左段由客户端伪造：两次失败必须落在同一个"最右跳"桶里
    expect((await login('1.1.1.1, 10.9.9.9', 'wrong')).status).toBe(401);
    expect((await login('2.2.2.2, 10.9.9.9', 'wrong')).status).toBe(401);
    expect((await login('3.3.3.3, 10.9.9.9', 'correct-password')).status).toBe(429);

    // 换一个真实来源（最右跳）不受该桶影响
    expect((await login('3.3.3.3, 10.9.9.10', 'correct-password')).status).toBe(200);
  });

  it('serves model and job controls only while their providers are active', async () => {
    const { baseUrl, modelFiber } = await setupWebui({ password: 'pw' });
    const headers = authHeaders(await loginAsAdmin(baseUrl, 'pw'));
    expect((await fetch(`${baseUrl}/api/jobs`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/jobs`, { headers })).status).toBe(404);
    for (const route of ['models', 'models/sources']) {
      expect((await fetch(`${baseUrl}/api/${route}`, { headers })).status).toBe(200);
    }
    await modelFiber.dispose();
    for (const route of ['models', 'models/sources']) {
      expect((await fetch(`${baseUrl}/api/${route}`, { headers })).status).toBe(404);
    }
  });

  it('never returns secret schema fields in plaintext and keeps them when saved unchanged', async () => {
    const secretSchema = {
      title: 'Secret Holder',
      fields: {
        endpoint: { type: 'string' as const, label: 'Endpoint', default: 'ws://127.0.0.1:3001' },
        accessToken: { type: 'string' as const, label: 'Token', default: '', secret: true },
      },
    };
    const { tempRoot, baseUrl } = await setupWebui({
      password: 'pw',
      corePlugins: [{ name: 'secret-core', schema: secretSchema as any }],
    });
    const token = await loginAsAdmin(baseUrl, 'pw');
    const saveCore = (payload: Record<string, unknown>) =>
      fetch(`${baseUrl}/api/plugins/secret-core/config`, {
        method: 'POST',
        headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: payload }),
      });

    // 先写入真实密钥（走正常保存路径）
    expect((await saveCore({ endpoint: 'ws://a', accessToken: 'sk-live-token' })).status).toBe(200);
    const configPath = path.join(tempRoot, 'data', 'plugin-configs.json');

    // GET /api/plugins 与 GET /api/configs/plugin-configs.json 都不得出现明文
    const list = (await (await fetch(`${baseUrl}/api/plugins`, { headers: authHeaders(token) })).json()) as any;
    const core = list.plugins.find((p: any) => p.id === 'secret-core');
    expect(core.config.accessToken).toBe(SECRET_PLACEHOLDER);
    expect(core.config.endpoint).toBe('ws://a');

    const cfgFile = (await (await fetch(`${baseUrl}/api/configs/plugin-configs.json`, { headers: authHeaders(token) })).json()) as any;
    expect(cfgFile.data['secret-core'].config.accessToken).toBe(SECRET_PLACEHOLDER);
    expect(JSON.stringify(cfgFile)).not.toContain('sk-live-token');

    // 只改非 secret 字段：哨兵回传必须保留原密钥
    expect((await saveCore({ endpoint: 'ws://b', accessToken: SECRET_PLACEHOLDER })).status).toBe(200);
    const onDisk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(onDisk['secret-core'].config.accessToken).toBe('sk-live-token');
    expect(onDisk['secret-core'].config.endpoint).toBe('ws://b');

    // 通过 configs 中心整体保存时，同样不得把密钥清空
    const whole = (await (await fetch(`${baseUrl}/api/configs/plugin-configs.json`, { headers: authHeaders(token) })).json()) as any;
    whole.data['secret-core'].config.endpoint = 'ws://c';
    expect(
      (
        await fetch(`${baseUrl}/api/configs/plugin-configs.json`, {
          method: 'PUT',
          headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: whole.data }),
        })
      ).status,
    ).toBe(200);
    const afterWhole = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(afterWhole['secret-core'].config.accessToken).toBe('sk-live-token');
    expect(afterWhole['secret-core'].config.endpoint).toBe('ws://c');

    // 显式写入新密钥必须生效
    expect((await saveCore({ endpoint: 'ws://c', accessToken: 'sk-rotated' })).status).toBe(200);
    const rotated = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(rotated['secret-core'].config.accessToken).toBe('sk-rotated');
  });

  it('persists secret field names so disabled/unloaded plugins never leak plaintext config', async () => {
    const first = await setupWebui({ password: 'pw' });
    // 一个真实业务插件：schema 明确标了 secret，apply 为空（加载即持久化 secret 键名）
    fs.writeFileSync(
      path.join(first.tempRoot, 'plugins', 'secret-user.ts'),
      [
        `export const name = 'secret-user';`,
        `export const schema = {`,
        `  title: 'Secret User',`,
        `  fields: {`,
        `    endpoint: { type: 'string', label: 'Endpoint', default: 'ws://127.0.0.1:3001' },`,
        `    accessToken: { type: 'string', label: 'Token', default: '', secret: true },`,
        `  },`,
        `};`,
        `export function apply() {}`,
      ].join('\n'),
      'utf8',
    );
    const token1 = await loginAsAdmin(first.baseUrl, 'pw');
    const headers1 = { ...authHeaders(token1), 'Content-Type': 'application/json' };
    const pluginsPath = path.join(first.tempRoot, 'data', 'plugin-configs.json');
    const schemasPath = path.join(first.tempRoot, 'data', 'plugin-schemas.json');

    // 启用 = 加载插件 → 加载成功时把 secret 键名持久化到 data/plugin-schemas.json
    expect(
      (
        await fetch(`${first.baseUrl}/api/plugins/secret-user.ts/toggle`, {
          method: 'POST',
          headers: headers1,
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${first.baseUrl}/api/plugins/secret-user.ts/config`, {
          method: 'POST',
          headers: headers1,
          body: JSON.stringify({ config: { endpoint: 'ws://a', accessToken: 'sk-user-live' } }),
        })
      ).status,
    ).toBe(200);

    const schemaRecord = JSON.parse(fs.readFileSync(schemasPath, 'utf8'));
    expect(schemaRecord.version).toBe(1);
    expect(schemaRecord.plugins['secret-user']).toEqual(['accessToken']);
    // 持久化文件只存键名，不存值
    expect(fs.readFileSync(schemasPath, 'utf8')).not.toContain('sk-user-live');

    // 禁用插件：模拟"重启后插件未被加载"，此时内存里没有 schema
    expect(
      (
        await fetch(`${first.baseUrl}/api/plugins/secret-user.ts/toggle`, {
          method: 'POST',
          headers: headers1,
          body: JSON.stringify({ enabled: false }),
        })
      ).status,
    ).toBe(200);

    // 复用同一个 tempRoot 再起一个 server（等价于 Bot 重启后秘密键名从磁盘恢复）
    const second = await setupWebui({ password: 'pw', tempRoot: first.tempRoot });
    const token2 = await loginAsAdmin(second.baseUrl, 'pw');
    const headers2 = { ...authHeaders(token2), 'Content-Type': 'application/json' };

    // 历史键名记录不能替代已加载的当前 Schema。
    const listText = await (await fetch(`${second.baseUrl}/api/plugins`, { headers: authHeaders(token2) })).text();
    expect(listText).not.toContain('sk-user-live');
    const list = JSON.parse(listText) as any;
    const item = list.plugins.find((p: any) => p.id === 'secret-user');
    expect(item).toBeTruthy();
    expect(item.enabled).toBe(false);
    expect(item.schema).toBeUndefined();
    expect(item.config).toEqual({});
    expect(item.configHidden).toBe(true);

    // GET /api/configs/plugin-configs.json 同样不带明文
    const cfgText = await (
      await fetch(`${second.baseUrl}/api/configs/plugin-configs.json`, {
        headers: authHeaders(token2),
      })
    ).text();
    expect(cfgText).not.toContain('sk-user-live');
    const cfg = JSON.parse(cfgText) as any;
    expect(cfg.data['secret-user']).toEqual({ enabled: false, configHidden: true });
    const before = fs.readFileSync(pluginsPath, 'utf8');
    const config = { endpoint: 'ws://b', accessToken: SECRET_PLACEHOLDER };
    const whole = await fetch(`${second.baseUrl}/api/configs/plugin-configs.json`, {
      method: 'PUT', headers: headers2, body: JSON.stringify({ data: { 'secret-user': { config } } }),
    });
    const single = await fetch(`${second.baseUrl}/api/plugins/secret-user.ts/config`, {
      method: 'POST', headers: headers2, body: JSON.stringify({ config }),
    });
    expect(whole.status).toBe(400);
    expect(single.status).toBe(400);
    expect(fs.readFileSync(pluginsPath, 'utf8')).toBe(before);
    expect(JSON.parse(before)['secret-user'].config).toEqual({ endpoint: 'ws://a', accessToken: 'sk-user-live' });
  });

  it('hides config entirely and refuses writes for plugins that never loaded (no schema record)', async () => {
    const first = await setupWebui({ password: 'pw' });
    // 从未加载过的插件 + 磁盘上残留的配置（模拟历史升级/手工写入）
    fs.writeFileSync(
      path.join(first.tempRoot, 'plugins', 'ghost-ext.ts'),
      [`export const name = 'ghost-ext';`, `export function apply() {}`].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(first.tempRoot, 'data', 'plugin-configs.json'),
      JSON.stringify({
        'ghost-ext': { enabled: false, config: { token: 'sk-ghost-secret', endpoint: 'x' } },
      }),
      'utf8',
    );
    const second = await setupWebui({ password: 'pw', tempRoot: first.tempRoot });
    const token = await loginAsAdmin(second.baseUrl, 'pw');
    const headers = { ...authHeaders(token), 'Content-Type': 'application/json' };
    const configsPath = path.join(first.tempRoot, 'data', 'plugin-configs.json');

    // 无 schema 且无键名记录：整体不返回 config，也标注 configHidden 供前端提示
    const cfgText = await (
      await fetch(`${second.baseUrl}/api/configs/plugin-configs.json`, { headers })
    ).text();
    expect(cfgText).not.toContain('sk-ghost-secret');
    const cfg = JSON.parse(cfgText) as any;
    expect(cfg.data['ghost-ext'].enabled).toBe(false);
    expect(cfg.data['ghost-ext'].config).toBeUndefined();
    const list = (await (
      await fetch(`${second.baseUrl}/api/plugins`, { headers })
    ).json()) as any;
    const ghost = list.plugins.find((p: any) => p.id === 'ghost-ext');
    expect(ghost.configHidden).toBe(true);
    expect(ghost.config).toEqual({});
    expect(JSON.stringify(list)).not.toContain('sk-ghost-secret');

    // 把 GET 到的（隐藏 config 的）整体回传：不能把磁盘配置清空
    expect(
      (
        await fetch(`${second.baseUrl}/api/configs/plugin-configs.json`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ data: cfg.data }),
        })
      ).status,
    ).toBe(200);
    let onDisk = JSON.parse(fs.readFileSync(configsPath, 'utf8'));
    expect(onDisk['ghost-ext'].config.token).toBe('sk-ghost-secret');

    // 显式回传哨兵：不落盘，且沿用磁盘旧值
    expect(
      (
        await fetch(`${second.baseUrl}/api/configs/plugin-configs.json`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({
            data: { 'ghost-ext': { enabled: false, config: { token: SECRET_PLACEHOLDER } } },
          }),
        })
      ).status,
    ).toBe(400);
    const raw = fs.readFileSync(configsPath, 'utf8');
    expect(raw).not.toContain(SECRET_PLACEHOLDER);
    onDisk = JSON.parse(raw);
    expect(onDisk['ghost-ext'].config.token).toBe('sk-ghost-secret');

    // 走插件配置接口且无 schema/无记录：拒绝保存（否则可能把哨兵字面量写盘）
    const rejected = await fetch(`${second.baseUrl}/api/plugins/ghost-ext.ts/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ config: { token: 'sk-new-should-not-land' } }),
    });
    expect(rejected.status).toBe(400);
    expect(fs.readFileSync(configsPath, 'utf8')).not.toContain('sk-new-should-not-land');
  });

  it('config center visual save keeps secrets and syncs pluginManager memory (schema + secret plugin)', async () => {
    const { ctx, tempRoot, baseUrl } = await setupWebui({ password: 'pw' });
    const contractsImport = path.join(REPO_ROOT, 'src', 'contracts.ts');
    // 真实业务插件：schema 同时带非 secret 与 secret 字段，apply 把「注入到的配置」
    // 原样暴露成测试路由，用来验证热重载后插件拿到的密钥没有变成哨兵。
    fs.writeFileSync(
      path.join(tempRoot, 'plugins', 'vis-secret.ts'),
      [
        `import { Context } from ${JSON.stringify(contractsImport)};`,
        `export const name = 'vis-secret';`,
        `export const inject = { required: ['webui'] };`,
        `export const schema = {`,
        `  title: '可视参数密钥插件',`,
        `  fields: {`,
        `    greeting: { type: 'string', label: 'Greeting', default: 'hello' },`,
        `    token: { type: 'string', label: 'Token', default: '', secret: true },`,
        `  },`,
        `};`,
        `export function apply(ctx: Context, cfg: Record<string, any>) {`,
        `  ctx.webui.registerRoute('vis-secret', 'GET', '/cfg', () => ({ greeting: cfg.greeting ?? null, token: cfg.token ?? null }));`,
        `}`,
      ].join('\n'),
      'utf8',
    );
    const pm = ctx.get('pluginManager') as PluginManagerServiceImpl;
    await pm.reload('vis-secret.ts');

    const token = await loginAsAdmin(baseUrl, 'pw');
    const headers = { ...authHeaders(token), 'Content-Type': 'application/json' };
    const authOnly = authHeaders(token);
    const configsPath = path.join(tempRoot, 'data', 'plugin-configs.json');
    const readDisk = (): Record<string, { config: Record<string, unknown> }> =>
      JSON.parse(fs.readFileSync(configsPath, 'utf8'));
    const readPluginRuntimeCfg = async (): Promise<{ greeting: unknown; token: unknown }> => {
      const res = await fetch(`${baseUrl}/api/ext/vis-secret/cfg`, {
        headers: { ...authOnly, 'X-Kenshio-Ext-Plugin': 'vis-secret' },
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { greeting: unknown; token: unknown };
    };

    // 1) 可视化参数首次保存（含真实密钥）：插件热重载拿到真值，磁盘/视图分别保存真值与哨兵。
    const firstSave = await fetch(`${baseUrl}/api/configs/plugin:vis-secret`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ data: { greeting: 'hi', token: 'sk-vis-live' } }),
    });
    expect(firstSave.status).toBe(200);
    expect(await readPluginRuntimeCfg()).toEqual({ greeting: 'hi', token: 'sk-vis-live' });
    expect(readDisk()['vis-secret'].config.token).toBe('sk-vis-live');

    // 2) 可视化参数只改非 secret 字段（secret 回传哨兵）：密钥不得丢失。
    const secondSave = await fetch(`${baseUrl}/api/configs/plugin:vis-secret`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ data: { greeting: '你好', token: SECRET_PLACEHOLDER } }),
    });
    expect(secondSave.status).toBe(200);
    const secondBody = (await secondSave.json()) as {
      ok: boolean;
      saved: boolean;
      reloaded: boolean;
      requiresRestart: boolean;
      data: { greeting: string; token: string };
    };
    expect(secondBody).toMatchObject({ ok: true, saved: true, reloaded: true, requiresRestart: false });
    expect(secondBody.data).toEqual({ greeting: '你好', token: SECRET_PLACEHOLDER });

    // 3) 磁盘密钥保留，且没有把哨兵字面量写进去。
    const diskText = fs.readFileSync(configsPath, 'utf8');
    expect(diskText).not.toContain(SECRET_PLACEHOLDER);
    expect(readDisk()['vis-secret'].config).toEqual({ greeting: '你好', token: 'sk-vis-live' });

    // 4) pluginManager 内存副本同步（不是只改了磁盘）：直接读内存 + 插件热重载后的注入配置。
    const memoryCfg = (pm as any).savedConfigs['vis-secret'].config as { greeting: string; token: string };
    expect(memoryCfg).toEqual({ greeting: '你好', token: 'sk-vis-live' });
    expect(await readPluginRuntimeCfg()).toEqual({ greeting: '你好', token: 'sk-vis-live' });
    const detailed = pm.listDetailed().find((item) => item.id === 'vis-secret');
    expect(detailed?.schema?.fields).toHaveProperty('token');
    expect(detailed?.config).toEqual({ greeting: '你好', token: SECRET_PLACEHOLDER });

    // 5) 后续任意 pluginManager 写操作会用内存整表回写：新值不得被旧内存覆盖。
    const otherPlugin = path.join(tempRoot, 'plugins', 'vis-other.ts');
    fs.writeFileSync(
      otherPlugin,
      [`export const name = 'vis-other';`, `export function apply() {}`].join('\n'),
      'utf8',
    );
    expect(
      (await fetch(`${baseUrl}/api/plugins/vis-other.ts/toggle`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ enabled: false }),
      })).status,
    ).toBe(200);
    expect(readDisk()['vis-secret'].config).toEqual({ greeting: '你好', token: 'sk-vis-live' });
  });

  it('serves the pending approval queue over HTTP so the WebUI panel can decide it', async () => {
    const { ctx, baseUrl } = await setupWebui({ password: 'pw' });
    const token = await loginAsAdmin(baseUrl, 'pw');
    const headers = { ...authHeaders(token), 'Content-Type': 'application/json' };

    const unavailable = await fetch(`${baseUrl}/api/approvals`, { headers: authHeaders(token) });
    expect(unavailable.status).toBe(404);

    await ctx.plugin(approvalPlugin, { defaultTimeoutMs: 5000 });

    // 模拟 persona-evolve 的"等待人工裁决"请求
    const allowed = ctx.approval.request({
      action: 'persona-apply',
      summary: '应用人格修订候选 #1',
      waitForHuman: true,
    });
    const pendingList = (await (
      await fetch(`${baseUrl}/api/approvals`, { headers: authHeaders(token) })
    ).json()) as any;
    expect(pendingList.approvals).toHaveLength(1);
    const pending = pendingList.approvals[0];
    expect(pending.action).toBe('persona-apply');
    expect(pending.summary).toContain('人格修订');
    expect(typeof pending.createdAt).toBe('number');
    expect(pending.requestId).toMatch(/^apr-/);

    const allowRes = await fetch(
      `${baseUrl}/api/approvals/${encodeURIComponent(pending.requestId)}/decide`,
      { method: 'POST', headers, body: JSON.stringify({ allow: true }) },
    );
    expect(allowRes.status).toBe(200);
    expect(((await allowRes.json()) as any).ok).toBe(true);
    expect(await allowed).toBe('allowed-once');

    // 拒绝路径：QQ 群管等高危动作走 rejected 中止
    const denied = ctx.approval.request({
      action: 'qq-group-kick',
      summary: '把 10001 移出群 123456',
      waitForHuman: true,
    });
    const deniedList = (await (
      await fetch(`${baseUrl}/api/approvals`, { headers: authHeaders(token) })
    ).json()) as any;
    const deniedId = deniedList.approvals[0].requestId as string;
    expect(
      (
        await fetch(`${baseUrl}/api/approvals/${encodeURIComponent(deniedId)}/decide`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ allow: false, reason: '测试拒绝' }),
        })
      ).status,
    ).toBe(200);
    expect(await denied).toBe('rejected');
    // 已裁决的 id 再次裁决返回 ok=false（不会重复执行）
    const again = (await (
      await fetch(`${baseUrl}/api/approvals/${encodeURIComponent(deniedId)}/decide`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ allow: true }),
      })
    ).json()) as any;
    expect(again.ok).toBe(false);
    expect(again.allow).toBe(true);
  });

  it('lists and settles deferred approvals through authenticated WebUI requests', async () => {
    const { ctx, baseUrl } = await setupWebui();
    await ctx.plugin(approvalPlugin, {});
    const token = await loginAsAdmin(baseUrl, 'test-pass-123');
    const headers = { ...authHeaders(token), 'Content-Type': 'application/json' };
    const onApprove = vi.fn(() => ({ applied: true, summary: '已更新配置', requiresRestart: false }));
    const diff = [{ field: 'debounceMs', before: 200, after: 350 }];
    const proposal = ctx.approval.registerProposal({ action: 'config-update', summary: '修改防抖', category: 'pipeline', diff, onApprove });
    if (!proposal.ok) throw new Error(proposal.error);
    const url = `${baseUrl}/api/approvals`;
    expect((await fetch(url)).status).toBe(401);
    const listed = await (await fetch(url, { headers })).json();
    expect(listed).toMatchObject({ approvals: [{ requestId: proposal.requestId, kind: 'proposal', category: 'pipeline', expiresAt: proposal.expiresAt, diff }] });
    const decide = (allow: unknown) => fetch(`${url}/${proposal.requestId}/decide`, { method: 'POST', headers, body: JSON.stringify({ allow }) });
    expect((await decide('true')).status).toBe(400);
    expect(onApprove).not.toHaveBeenCalled();
    expect(await (await decide(true)).json()).toEqual({ ok: true, allow: true, kind: 'proposal', applied: true, summary: '已更新配置', requiresRestart: false });
    expect(await (await decide(true)).json()).toMatchObject({ ok: false, allow: true });
    expect(onApprove).toHaveBeenCalledOnce();
  });

  it('blocks approval reads and writes in authDisabled mode', async () => {
    const { ctx, baseUrl } = await setupWebui({ authDisabled: true });
    await ctx.plugin(approvalPlugin, {});
    const onApprove = vi.fn(() => ({ applied: true }));
    const proposal = ctx.approval.registerProposal({ action: 'config-update', summary: '待审核', onApprove });
    if (!proposal.ok) throw new Error(proposal.error);
    const url = `${baseUrl}/api/approvals`;
    expect((await fetch(url)).status).toBe(403);
    expect((await fetch(`${url}/${proposal.requestId}/decide`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"allow":true}' })).status).toBe(403);
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('applies an approved partial plugin patch without overwriting unrelated saved fields', async () => {
    const hotReload = vi.fn();
    const { ctx, tempRoot } = await setupWebui({ corePlugins: [{ name: 'patch-target', hotReload, schema: { title: '测试', fields: {
      timeout: { type: 'number', label: '超时' },
      enabled: { type: 'boolean', label: '开关' },
      token: { type: 'string', label: 'Token', secret: true },
    } } }] });
    const manager = ctx.pluginManager as PluginManagerServiceImpl;
    await manager.savePluginConfig('patch-target', { timeout: 100, enabled: true, token: 'test-secret' });
    expect(() => manager.getConfigFields('patch-target', ['token'])).toThrow('不可访问');
    const before = manager.getConfigFields('patch-target', ['timeout']);
    const outcomes = await Promise.allSettled([
      manager.patchConfigFields('patch-target', { timeout: 200 }, before),
      manager.patchConfigFields('patch-target', { timeout: 300 }, before),
    ]);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['fulfilled', 'rejected']);
    await expect(manager.patchConfigFields('patch-target', { token: 'replacement' }, {})).rejects.toThrow('不可访问');
    const saved: unknown = JSON.parse(fs.readFileSync(path.join(tempRoot, 'data', 'plugin-configs.json'), 'utf8'));
    expect(saved).toMatchObject({ 'patch-target': { config: { timeout: 200, enabled: true, token: 'test-secret' } } });
    expect(hotReload).toHaveBeenLastCalledWith({ timeout: 200, enabled: true, token: 'test-secret' });
  });

  it('enforces streamUpload body limits: 413 on overrun, cleans partial file, keeps normal uploads working', async () => {
    const { ctx, tempRoot, baseUrl } = await setupWebui({ password: 'pw' });
    const uploadDir = path.join(tempRoot, 'data', 'cache', 'webui-uploads');
    const listUploads = () =>
      fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir) : [];
    const seen: Array<{ bytes: number; pathExists: boolean }> = [];
    const handler = (req: any) => {
      const body = req.body as { uploadPath?: string; uploadBytes?: number };
      seen.push({
        bytes: Number(body.uploadBytes ?? 0),
        pathExists: Boolean(body.uploadPath && fs.existsSync(body.uploadPath)),
      });
      return { ok: true, uploadBytes: body.uploadBytes };
    };
    // 显式声明 1KB 上限的流式路由（路由可自行调大/调小；未声明时不设上限）
    ctx.webui.registerRoute('sample-ext', 'POST', '/upload', handler, {
      streamUpload: true,
      maxBodyBytes: 1024,
    });

    const token = await loginAsAdmin(baseUrl, 'pw');
    const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' };
    const sendUpload = (pathName: string, size: number) =>
      fetch(`${baseUrl}/api/ext/sample-ext/${pathName}`, {
        method: 'POST',
        headers: auth,
        body: Buffer.alloc(size, 7),
      });

    // 上限内：正常落盘 → handler 能看到临时文件 → 返回后临时文件被清理
    const okRes = await sendUpload('upload', 512);
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, uploadBytes: 512 });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ bytes: 512, pathExists: true });
    expect(listUploads()).toEqual([]);

    // 超限：413 + 半截临时文件被删除 + handler 根本不会被调用
    const tooBig = await sendUpload('upload', 2048);
    expect(tooBig.status).toBe(413);
    expect(listUploads()).toEqual([]);
    expect(seen).toHaveLength(1);
    const body = (await tooBig.json()) as { error?: string };
    expect(body.error ?? '').toContain('上限');

    // 未显式声明 maxBodyBytes 的流式路由默认不限制大小：小文件直接通过。
    ctx.webui.registerRoute('sample-ext', 'POST', '/upload-default', handler, {
      streamUpload: true,
    });
    const defaultRes = await sendUpload('upload-default', 4096);
    expect(defaultRes.status).toBe(200);
    expect(await defaultRes.json()).toEqual({ ok: true, uploadBytes: 4096 });
    expect(seen).toHaveLength(2);
    expect(listUploads()).toEqual([]);
  });

  it('marks the session cookie Secure only behind HTTPS and sends hardening headers on the SPA shell', async () => {
    const { baseUrl } = await setupWebui({
      password: 'correct-password',
      systemJson: { trustProxyHeaders: true },
    });

    const plain = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-proto': 'http' },
      body: JSON.stringify({ password: 'correct-password' }),
    });
    const plainCookie = plain.headers.get('set-cookie') ?? '';
    expect(plainCookie).toContain('HttpOnly');
    expect(plainCookie).toContain('SameSite=Lax');
    expect(plainCookie).not.toContain('Secure');

    const secure = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-proto': 'http, https' },
      body: JSON.stringify({ password: 'correct-password' }),
    });
    expect(secure.status).toBe(200);
    expect(secure.headers.get('set-cookie') ?? '').toContain('Secure');

    // 主控制台外壳：禁止被跨站嵌入 + 基础 CSP
    const shell = await fetch(`${baseUrl}/`);
    expect(shell.status).toBe(200);
    expect(shell.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    const csp = shell.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
  });

  it('falls back to the socket address when X-Forwarded-For is not a valid IP', async () => {
    const { baseUrl } = await setupWebui({
      password: 'correct-password',
      systemJson: { authRateLimit: { maxAttempts: 2, windowMs: 60_000 }, trustProxyHeaders: true },
    });

    const login = (password: string, xff?: string) =>
      fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(xff !== undefined ? { 'x-forwarded-for': xff } : {}),
        },
        body: JSON.stringify({ password }),
      });

    // 非法 XFF 不能被当作限流键，否则伪造值即可无限重试
    expect((await login('wrong', 'garbage')).status).toBe(401);
    expect((await login('wrong', 'also-garbage')).status).toBe(401);
    expect((await login('correct-password')).status).toBe(429);
  });

  it('changes only exact workspace grants under Studio authentication and rechecks the live policy', async () => {
    const { baseUrl, ctx, tempRoot } = await setupWebui({ password: 'pw' });
    const id = 'ext-workspace';
    fs.writeFileSync(path.join(tempRoot, 'plugins', `${id}.ts`),
      `export * from ${JSON.stringify(path.join(REPO_ROOT, 'plugins', `${id}.ts`))};`);
    await ctx.pluginManager.setEnabled(id, true);
    const headers = { ...authHeaders(await loginAsAdmin(baseUrl, 'pw')), 'Content-Type': 'application/json' };
    const patch = (payload: object, h: Record<string, string> = headers) => fetch(`${baseUrl}/api/plugins/${id}/workspace-access`, {
      method: 'PATCH', headers: h, body: JSON.stringify(payload),
    });
    const list = (scope: string) => fetch(`${baseUrl}/api/ext/${id}/browse`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'list', scope }),
    });
    const scope = 'qq-work:group:123:456';
    const grant = { scope, action: 'grant' };
    expect((await list(scope)).status).toBe(403);
    expect((await patch(grant, { 'Content-Type': 'application/json' })).status).toBe(401);
    expect((await patch(grant, { ...headers, 'X-Kenshio-Ext-Plugin': id })).status).toBe(403);
    expect((await patch({ ...grant, allowAdminPrivate: true })).status).toBe(400);
    for (const key of ['*', 'qq:group:*', 'qq:group:1:', 'qq:private:1\n', 'web:private:', 'global', 'qq:group:' + '1'.repeat(504)]) {
      expect((await patch({ ...grant, scope: key })).status).toBe(400);
    }
    expect((await patch(grant)).status).toBe(200);
    expect((await patch(grant)).status).toBe(409);
    expect((await list(scope)).status).toBe(200);
    expect((await list('qq-work:group:123')).status).toBe(403);
    const preserved = { retentionDays: 23, allowAdminPrivate: false, studioScopes: ['web:private:a'] };
    await ctx.pluginManager.savePluginConfig(id, { ...preserved, studioScopes: [...preserved.studioScopes, scope] });
    expect((await patch({ ...grant, scope: 'qq:private:123' })).status).toBe(403);
    expect((await patch({ scope, action: 'revoke' })).status).toBe(200);
    expect((await list(scope)).status).toBe(403);
    expect(ctx.pluginManager.getConfigFields(id, Object.keys(preserved))).toEqual(preserved);
    await ctx.pluginManager.savePluginConfig(id, { enabled: false });
    expect((await patch(grant)).status).toBe(403);
    await ctx.pluginManager.setEnabled(id, false);
    expect((await patch(grant)).status).toBe(404);
  });

  it('hot-toggles plugins, serves sandboxed ext pages with security headers & bridge, and snapshots/rollbacks', async () => {
    const { ctx, tempRoot, baseUrl } = await setupWebui({ password: 'pw' });
    const contractsImport = path.join(REPO_ROOT, 'src', 'contracts.ts');

    fs.writeFileSync(
      path.join(tempRoot, 'plugins', 'ui', 'sample.html'),
      '<!doctype html><html><head><title>Sample</title></head><body>Hi Ext</body></html>',
      'utf8',
    );
    const pluginPath = path.join(tempRoot, 'plugins', 'sample-ext.ts');
    fs.writeFileSync(
      pluginPath,
      [
        `import { Context } from ${JSON.stringify(contractsImport)};`,
        `export const name = 'sample-ext';`,
        `export const inject = { required: ['webui'] };`,
        `export const schema = { title: 'Sample', fields: { greeting: { type: 'string', label: 'Greeting', default: 'v1' } } };`,
        `export function apply(ctx: Context, cfg: Record<string, any>) {`,
        `  ctx.webui.registerPage({ pluginName: 'sample-ext', title: 'SamplePage', htmlFile: 'plugins/ui/sample.html' });`,
        `  ctx.webui.registerRoute('sample-ext', 'GET', '/hello/:who', (req) => ({ msg: (cfg.greeting || 'v1') + ':' + req.params.who }));`,
        `}`,
      ].join('\n'),
      'utf8',
    );

    // Login
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'pw' }),
    });
    const { token } = (await loginRes.json()) as { token: string };
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    // Enable plugin via API
    const toggleOn = await fetch(`${baseUrl}/api/plugins/sample-ext.ts/toggle`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: true }),
    });
    expect(toggleOn.status).toBe(200);

    // Extension API route works
    const extApi = await fetch(`${baseUrl}/api/ext/sample-ext/hello/world`, { headers });
    expect(extApi.status).toBe(200);
    expect(await extApi.json()).toEqual({ msg: 'v1:world' });

    // Save config -> hot-reloads plugin immediately
    const saveCfg = await fetch(`${baseUrl}/api/plugins/sample-ext.ts/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ config: { greeting: 'v2' } }),
    });
    expect(saveCfg.status).toBe(200);
    const extApi2 = await fetch(`${baseUrl}/api/ext/sample-ext/hello/world`, { headers });
    expect(await extApi2.json()).toEqual({ msg: 'v2:world' });

    // Extension page path token & sandbox security headers
    const tokRes = await fetch(`${baseUrl}/api/plugins/sample-ext/ext-token`, {
      method: 'POST',
      headers,
    });
    const { url: extUrl, pathToken } = (await tokRes.json()) as { url: string; pathToken: string };
    const pageRes = await fetch(`${baseUrl}${extUrl}?theme=dark`);
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(pageRes.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");
    expect(pageRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(pageRes.headers.get('cache-control')).toBe('no-store');
    const html = await pageRes.text();
    expect(html).toContain('data-theme="dark"');
    expect(html).toContain('/ext-bridge.js');

    // Wrong plugin using same pathToken -> 403
    const crossRes = await fetch(`${baseUrl}/ext/other-plugin/_t/${pathToken}/`);
    expect(crossRes.status).toBe(403);

    // Snapshot & rollback
    const snapTs = await ctx.pluginManager.snapshot('sample-ext.ts');
    fs.writeFileSync(
      pluginPath,
      fs.readFileSync(pluginPath, 'utf8').replace("'v1'", "'broken-change'"),
      'utf8',
    );
    await ctx.pluginManager.rollback('sample-ext.ts', snapTs);
    expect(fs.readFileSync(pluginPath, 'utf8')).toContain("'v1'");

    // Disable plugin -> route & page disappear immediately
    const toggleOff = await fetch(`${baseUrl}/api/plugins/sample-ext.ts/toggle`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    expect(toggleOff.status).toBe(200);
    const afterDisable = await fetch(`${baseUrl}/api/ext/sample-ext/hello/world`, { headers });
    expect(afterDisable.status).toBe(404);
    const pageAfterDisable = await fetch(`${baseUrl}${extUrl}`);
    expect(pageAfterDisable.status).toBe(404);
  });

  it('preserves a masked proxy on saves from either settings endpoint and allows explicit replacement or deletion', async () => {
    const privateProxy = 'http://fixture-user:fixture-pass@proxy.example.test:8080';
    const { baseUrl, tempRoot } = await setupWebui({ password: 'pw', systemJson: { httpProxy: privateProxy } });
    const token = await loginAsAdmin(baseUrl, 'pw');
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const file = path.join(tempRoot, 'data', 'system.json');
    for (const [route, key] of [['/api/system', 'settings'], ['/api/configs/system.json', 'data']]) {
      const response = await fetch(`${baseUrl}${route}`, { headers });
      expect(response.status).toBe(200);
      const view = (await response.json())[key];
      expect(view.httpProxy).toBe(SECRET_PLACEHOLDER);
      const saved = await fetch(`${baseUrl}${route}`, {
        method: 'PUT', headers, body: JSON.stringify({ ...view, timezone: 'UTC' }),
      });
      expect(saved.status).toBe(200);
      expect((await saved.json())[key].httpProxy).toBe(SECRET_PLACEHOLDER);
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).httpProxy).toBe(privateProxy);
    }
    for (const proxy of ['https://proxy.example.test:8443', '']) {
      const response = await fetch(`${baseUrl}/api/system`, {
        method: 'PUT', headers, body: JSON.stringify({ httpProxy: proxy }),
      });
      expect(response.status).toBe(200);
      expect((await response.json()).settings.httpProxy).toBe(proxy);
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).httpProxy).toBe(proxy);
    }
  });

  it('reads and updates admins.json and system.json through WebUI API', async () => {
    const { baseUrl } = await setupWebui({ password: 'pw' });
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'pw' }),
    });
    const { token } = (await loginRes.json()) as { token: string };
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    const putAdmins = await fetch(`${baseUrl}/api/admins`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ admins: [{ platform: 'onebot', uid: '12345' }] }),
    });
    expect(putAdmins.status).toBe(200);
    const getAdmins = await fetch(`${baseUrl}/api/admins`, { headers });
    expect(await getAdmins.json()).toEqual({ admins: [{ platform: 'onebot', uid: '12345' }] });

    const putSys = await fetch(`${baseUrl}/api/system`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ timezone: 'UTC', cacheMaxMb: 256 }),
    });
    expect(putSys.status).toBe(200);
    const getSys = await fetch(`${baseUrl}/api/system`, { headers });
    const sysData = (await getSys.json()) as { settings: { timezone: string; cacheMaxMb: number; webuiPasswordHash?: string } };
    expect(sysData.settings.timezone).toBe('UTC');
    expect(sysData.settings.cacheMaxMb).toBe(256);
    expect(sysData.settings.webuiPasswordHash).toBeUndefined();
  });

  it('blocks cross-route traversal via X-Kenshio-Ext-Plugin header and validates frontend bridge rules', async () => {
    const { ctx, baseUrl } = await setupWebui({ password: 'pw' });
    ctx.webui.registerRoute('sample-ext', 'GET', '/hello/:who', (req) => ({ ok: req.params?.who }));
    ctx.webui.registerRoute('other-ext', 'GET', '/secret', () => ({ secret: true }));

    const token = await loginAsAdmin(baseUrl, 'pw');
    const authHeader = { Authorization: `Bearer ${token}`, 'X-Kenshio-Ext-Plugin': 'sample-ext' };

    // Valid scoped extension route succeeds
    const okRes = await rawHttpRequest(baseUrl, 'GET', '/api/ext/sample-ext/hello/world', authHeader);
    expect(okRes.status).toBe(200);
    expect(JSON.parse(okRes.body)).toEqual({ ok: 'world' });

    // Traversal & cross-plugin escapes are rejected with 403
    const blockedPaths = [
      '/api/models',
      '/api/admins',
      '/api/system',
      '/api/ext/other-ext/secret',
      '/api/ext/sample-ext-2/hello',
      '/api/ext/sample-ext/../../models',
      '/api/ext/sample-ext/%2e%2e/%2e%2e/models',
      '/api/ext/sample-ext/../../../',
      '/api/ext/sample-ext',
    ];
    for (const p of blockedPaths) {
      const res = await rawHttpRequest(baseUrl, 'GET', p, authHeader);
      expect(res.status, `expected 403 for ${p}`).toBe(403);
    }

    // Verify EXT_BRIDGE_SCRIPT checks ev.source === window.parent & compiles cleanly
    expect(() => new vm.Script(EXT_BRIDGE_SCRIPT)).not.toThrow();
    expect(EXT_BRIDGE_SCRIPT).toContain('ev.source !== window.parent');
    // 扩展页可在自身插件作用域内读取/保存配置（模型选择用）
    expect(EXT_BRIDGE_SCRIPT).toContain('getPluginConfig');
    expect(EXT_BRIDGE_SCRIPT).toContain('savePluginConfig');
    // Proxy/结构化克隆：api 请求 payload 必须先 JSON 往返（否则 Vue reactive 会 DataCloneError）
    expect(EXT_BRIDGE_SCRIPT).toContain('function cloneJson');
    expect(EXT_BRIDGE_SCRIPT).toContain('body: cloneJson(body)');
    expect(EXT_BRIDGE_SCRIPT).toContain('patch: cloneJson(patch)');

    const badSubPaths = ['../../models', '/../../models', '%2e%2e/models', '%2E%2E%2Fmodels', 'a\\b', 'a%5cb', 'foo#../../models'];
    const appTsx = fs.readFileSync(path.join(REPO_ROOT, 'web', 'src', 'App.tsx'), 'utf8');
    expect(appTsx).toContain("msg.type === 'download'");
    expect(appTsx).toContain("'X-Kenshio-Ext-Plugin'");
    const utilsTs = fs.readFileSync(path.join(REPO_ROOT, 'web', 'src', 'lib', 'utils.ts'), 'utf8');
    const fnMatch = utilsTs.match(/export function resolveExtApiUrl\([^)]*\)[^{]*\{([\s\S]*?)\n\}/);
    expect(fnMatch).toBeTruthy();
    const resolveFn = new Function(
      'pluginName',
      'rawSubPath',
      'window',
      fnMatch![1],
    ) as (pluginName: string, rawSubPath: string, win: { location: { origin: string } }) => string;
    const win = { location: { origin: 'http://localhost:6185' } };
    expect(resolveFn('sample-ext', 'hello/world?q=a%2Fb', win)).toBe('/api/ext/sample-ext/hello/world?q=a%2Fb');
    for (const bad of badSubPaths) {
      expect(() => resolveFn('sample-ext', bad, win), `expected throw for ${bad}`).toThrow();
    }
  });

  it('rate-limits repeated 2FA authHook failures with 429', async () => {
    const { ctx, baseUrl } = await setupWebui({
      password: 'correct-password',
      systemJson: { authRateLimit: { maxAttempts: 2, windowMs: 60_000 }, trustProxyHeaders: true },
    });

    const disposeHook = ctx.webui.registerAuthHook(async (req) => req.headers?.['x-totp'] === '654321');
    try {
      for (let i = 0; i < 2; i++) {
        const res = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-forwarded-for': '10.9.0.1',
            'x-totp': '000000',
          },
          body: JSON.stringify({ password: 'correct-password' }),
        });
        expect(res.status).toBe(401);
      }

      // 3rd attempt even with valid password & valid TOTP is blocked with 429
      const blocked = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': '10.9.0.1',
          'x-totp': '654321',
        },
        body: JSON.stringify({ password: 'correct-password' }),
      });
      expect(blocked.status).toBe(429);
    } finally {
      disposeHook();
    }
  });

  it('blocks webuiPasswordHash injection, enforces numeric bounds, and revokes sessions/extTokens on password change', async () => {
    const { ctx, tempRoot, baseUrl } = await setupWebui({ password: 'initial-password' });
    ctx.webui.registerPage({ pluginName: 'demo-ext', title: 'Demo', html: '<p>Demo</p>' });

    const token = await loginAsAdmin(baseUrl, 'initial-password');
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    // Issue ext-token under current session
    const tokRes = await fetch(`${baseUrl}/api/plugins/demo-ext/ext-token`, { method: 'POST', headers });
    expect(tokRes.status).toBe(200);
    const { url: extUrl } = (await tokRes.json()) as { url: string };
    expect((await fetch(`${baseUrl}${extUrl}`)).status).toBe(200);

    // Reject webuiPasswordHash injection
    const injectHash = await fetch(`${baseUrl}/api/system`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ timezone: 'UTC', webuiPasswordHash: hashPassword('hacked-pw') }),
    });
    expect(injectHash.status).toBe(400);

    // Reject out-of-range numeric settings & short password
    for (const invalidPayload of [
      { cacheMaxMb: 8 },
      { authRateLimit: { maxAttempts: 0 } },
      { authRateLimit: { windowMs: 500 } },
      { newPassword: '123' },
    ]) {
      const res = await fetch(`${baseUrl}/api/system`, {
        method: 'PUT',
        headers,
        body: JSON.stringify(invalidPayload),
      });
      expect(res.status).toBe(400);
    }

    // Unknown fields are stripped by whitelist
    const extraRes = await fetch(`${baseUrl}/api/system`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ timezone: 'UTC', unknownInjectedField: 'bad' }),
    });
    expect(extraRes.status).toBe(200);
    const savedOnDisk = JSON.parse(fs.readFileSync(path.join(tempRoot, 'data', 'system.json'), 'utf8'));
    expect(savedOnDisk.unknownInjectedField).toBeUndefined();

    // Change password -> immediately revokes old sessions and extTokens
    const changePw = await fetch(`${baseUrl}/api/system`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ newPassword: 'updated-password' }),
    });
    expect(changePw.status).toBe(200);

    expect((await fetch(`${baseUrl}/api/status`, { headers })).status).toBe(401);
    expect((await fetch(`${baseUrl}${extUrl}`)).status).toBe(403);

    const oldLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'initial-password' }),
    });
    expect(oldLogin.status).toBe(401);

    const newToken = await loginAsAdmin(baseUrl, 'updated-password');
    expect(newToken).toBeTruthy();
  });

  it('returns 400 for malformed percent-encoding and 413 for oversized request bodies', async () => {
    const { ctx, baseUrl } = await setupWebui({ password: 'pw' });
    ctx.webui.registerRoute('sample-ext', 'GET', '/hello/:who', (req) => ({ who: req.params?.who }));
    const token = await loginAsAdmin(baseUrl, 'pw');
    const authHeader = { Authorization: `Bearer ${token}` };

    const badPaths: Array<[string, string]> = [
      ['GET', '/ext/%E0%A4%A/_t/tok/'],
      ['POST', '/api/plugins/%E0%A4%A/reload'],
      ['POST', '/api/plugins/%E0%A4%A/actions/run'],
      ['POST', '/api/models/sources/%E0%A4%A/discover'],
      ['GET', '/api/ext/%E0%A4%A/hello'],
      ['GET', '/api/ext/sample-ext/hello/%E0%A4%A'],
    ];
    for (const [method, p] of badPaths) {
      const res = await rawHttpRequest(baseUrl, method, p, authHeader);
      expect(res.status, `expected 400 for ${method} ${p}`).toBe(400);
    }

    // Malformed session cookie yields 401 rather than 500
    const badCookie = await rawHttpRequest(baseUrl, 'GET', '/api/status', {
      Cookie: 'kenshio_session=%E0%A4%A',
    });
    expect(badCookie.status).toBe(401);

    // 声明 Content-Length 超限即拒绝；不实际发送 5MB，避免 Node fetch 在服务端
    // 响应后关闭连接时把预期的 413 变成 ECONNRESET。
    const tooBigRes = await rawHttpRequest(baseUrl, 'PUT', '/api/admins', {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Content-Length': String(5 * 1024 * 1024 + 64),
    });
    expect(tooBigRes.status).toBe(413);
  });

  it('validates model source writes and calls llm.reloadConfig() so routing reloads immediately', async () => {
    const { ctx, tempRoot, baseUrl } = await setupWebui({ password: 'pw' });

    const reload = vi.spyOn(ctx.llm as llmRouterPlugin.LlmRouterService, 'reloadConfig');

    const token = await loginAsAdmin(baseUrl, 'pw');
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    // 缺失/非法字段一律 400，不落盘。
    for (const bad of [
      {},
      { id: 'my-src', protocol: 'openai', baseUrl: 'https://api.example.com/v1' },
      { source: null },
      { source: [] },
      { source: { id: 'my-src', protocol: 'openai', baseUrl: 'https://api.example.com/v1' }, enabled: true },
      { source: { id: '', protocol: 'openai', baseUrl: 'https://api.example.com/v1' } },
      { source: { id: 'my-src', protocol: 'openai', baseUrl: 'ftp://nope' } },
      { source: { id: 'my-src', protocol: 'builtin', baseUrl: 'https://api.example.com/v1' } },
      { source: { id: 'my-src', protocol: 'openai', baseUrl: 'https://api.example.com/v1', enabled: 'yes' } },
    ]) {
      const res = await fetch(`${baseUrl}/api/models/sources`, {
        method: 'POST',
        headers,
        body: JSON.stringify(bad),
      });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    expect(reload).toHaveBeenCalledTimes(0);

    const createRes = await fetch(`${baseUrl}/api/models/sources`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        source: { id: 'my-src', protocol: 'openai', baseUrl: 'https://api.example.com/v1' },
      }),
    });
    expect(createRes.status).toBe(200);
    expect(reload).toHaveBeenCalledTimes(1);

    for (const bad of [{ enabled: false }, { source: null }, { source: [] }, { source: { enabled: false }, enabled: true }]) {
      const res = await fetch(`${baseUrl}/api/models/sources/my-src`, {
        method: 'PUT',
        headers,
        body: JSON.stringify(bad),
      });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    expect(reload).toHaveBeenCalledTimes(1);

    const updateRes = await fetch(`${baseUrl}/api/models/sources/my-src`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ source: { enabled: false } }),
    });
    expect(updateRes.status).toBe(200);
    expect(reload).toHaveBeenCalledTimes(2);
    const disk = JSON.parse(
      fs.readFileSync(path.join(tempRoot, 'data', 'endpoints.json'), 'utf8'),
    ) as { endpoints: Array<{ id: string; enabled?: boolean }> };
    expect(disk.endpoints.find((source) => source.id === 'my-src')?.enabled).toBe(false);
  });

  it('wires the AstrBot-shaped models API (sources/providers/roles) and masks aggregate /api/models secrets', async () => {
    const { ctx, tempRoot, baseUrl } = await setupWebui({ password: 'pw' });

    vi.spyOn(ctx.llm, 'chat').mockResolvedValue({ text: 'pong', finishReason: 'stop' });

    // 上游 /models 桩：探测与预览都打真实 HTTP（模型服务内部用全局 fetch）。
    const discoveryServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            {
              id: 'm1',
              context_length: 131072,
              max_output_tokens: 8192,
              supported_parameters: ['tools', 'response_format'],
              reasoning_levels: ['low', 'high'],
              modalities: ['text'],
              capabilities: { tools: true, reasoning: true },
            },
            {
              id: 'm2',
              context_length: 65536,
              max_output_tokens: 4096,
              supported_parameters: ['tools'],
              modalities: ['text'],
              capabilities: { tools: true },
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => discoveryServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => discoveryServer.close(() => resolve())));
    const discoveryAddr = discoveryServer.address() as { port: number };
    const mockBaseUrl = `http://127.0.0.1:${discoveryAddr.port}/v1`;

    // 未登录 → 新 API 同样 401（不允许绕过统一鉴权）。
    const unauth = await fetch(`${baseUrl}/api/models/sources`);
    expect(unauth.status).toBe(401);

    const token = await loginAsAdmin(baseUrl, 'pw');
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const authOnly = { Authorization: `Bearer ${token}` };

    // 新路由同样受 CSRF 同源校验与 JSON Content-Type 约束（不是绕过 auth 的后门）。
    const crossSite = await fetch(`${baseUrl}/api/models/sources`, {
      method: 'POST',
      headers: { ...headers, Origin: 'https://evil.example' },
      body: JSON.stringify({ source: { id: 'csrf-x', protocol: 'openai', baseUrl: mockBaseUrl } }),
    });
    expect(crossSite.status).toBe(403);
    const textPlain = await fetch(`${baseUrl}/api/models/sources`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
      body: JSON.stringify({ source: { id: 'csrf-y', protocol: 'openai', baseUrl: mockBaseUrl } }),
    });
    expect(textPlain.status).toBe(415);
    const extScoped = await fetch(`${baseUrl}/api/models/providers`, {
      headers: { ...authOnly, 'X-Kenshio-Ext-Plugin': 'other-ext' },
    });
    expect(extScoped.status).toBe(403);

    // 旧 GET /api/models 形状不变（endpoints/catalog/overrides 三键）。
    const legacyBefore = (await (await fetch(`${baseUrl}/api/models`, { headers: authOnly })).json()) as Record<string, unknown>;
    expect(Object.keys(legacyBefore).sort()).toEqual(['catalog', 'endpoints', 'overrides']);

    // 创建 source：新 API / 旧 API 的视图都只回哨兵，明文只在磁盘。
    const createRes = await fetch(`${baseUrl}/api/models/sources`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        source: {
          id: 'src-a',
          protocol: 'openai',
          baseUrl: mockBaseUrl,
          apiKey: 'sk-http-secret',
          headers: { Authorization: 'Bearer header-secret', 'X-Org': 'kenshio' },
        },
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as {
      ok: boolean;
      source: { id: string; apiKey: string; headers?: Record<string, string>; baseUrl: string };
    };
    expect(created.ok).toBe(true);
    expect(created.source.apiKey).toBe('__KENSHIO_KEEP__');
    expect(created.source.headers).toEqual({ Authorization: '__KENSHIO_KEEP__', 'X-Org': 'kenshio' });
    const sourcesText = await (await fetch(`${baseUrl}/api/models/sources`, { headers: authOnly })).text();
    expect(sourcesText).not.toContain('sk-http-secret');
    expect(sourcesText).not.toContain('header-secret');
    const legacyAfterCreate = await (await fetch(`${baseUrl}/api/models`, { headers: authOnly })).text();
    expect(legacyAfterCreate).not.toContain('sk-http-secret');
    expect(legacyAfterCreate).not.toContain('header-secret');
    expect(legacyAfterCreate).toContain('__KENSHIO_KEEP__');

    // 细粒度 source 更新：只改 enabled，哨兵/明文密钥保持磁盘真值。
    const togglePut = await fetch(`${baseUrl}/api/models/sources/src-a`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ source: { enabled: false } }),
    });
    expect(togglePut.status).toBe(200);
    const diskEndpoints = JSON.parse(
      fs.readFileSync(path.join(tempRoot, 'data', 'endpoints.json'), 'utf8'),
    ) as { endpoints: Array<{ id: string; enabled?: boolean; apiKey?: string; headers?: Record<string, string> }> };
    const diskSrcA = diskEndpoints.endpoints.find((ep) => ep.id === 'src-a');
    expect(diskSrcA?.apiKey).toBe('sk-http-secret');
    expect(diskSrcA?.headers?.Authorization).toBe('Bearer header-secret');
    expect(diskSrcA?.enabled).toBe(false);
    // 恢复启用，避免影响后续断言。
    const reEnable = await fetch(`${baseUrl}/api/models/sources/src-a`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ source: { enabled: true } }),
    });
    expect(reEnable.status).toBe(200);

    // 畸形 JSON body → 400（不是 500）。
    const malformedJson = await fetch(`${baseUrl}/api/models/sources`, {
      method: 'POST',
      headers,
      body: '{"source": ',
    });
    expect(malformedJson.status).toBe(400);
    expect(((await malformedJson.json()) as { error: string }).error).toContain('Invalid JSON body');

    // 重复 id → 409；非法 payload → 400。
    expect(
      (
        await fetch(`${baseUrl}/api/models/sources`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ source: { id: 'src-a', protocol: 'openai', baseUrl: mockBaseUrl } }),
        })
      ).status,
    ).toBe(409);
    for (const badSource of [
      { id: 'bad/id', protocol: 'openai', baseUrl: mockBaseUrl },
      { id: 'src-x', protocol: 'builtin', baseUrl: mockBaseUrl },
      { id: 'src-x', protocol: 'openai', baseUrl: 'ftp://nope' },
    ]) {
      const status = (
        await fetch(`${baseUrl}/api/models/sources`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ source: badSource }),
        })
      ).status;
      expect(status, JSON.stringify(badSource)).toBe(400);
    }

    // 探测预览：只读，不进 providers 列表。
    const previewRes = await fetch(`${baseUrl}/api/models/sources/src-a/models?refresh=true`, { headers: authOnly });
    expect(previewRes.status).toBe(200);
    type PreviewCandidate = {
      uid: string;
      model: string;
      configured: boolean;
      capabilities: Record<string, boolean>;
      contextLength?: number;
      maxOutputTokens?: number;
      supportedParameters?: string[];
      reasoningLevels?: string[];
      modalities?: string[];
    };
    const preview = (await previewRes.json()) as { models: PreviewCandidate[] };
    expect(preview.models.map((model) => model.uid).sort()).toEqual(['src-a/m1', 'src-a/m2']);
    expect(preview.models.every((model) => model.configured === false)).toBe(true);
    const providersAfterPreview = (await (
      await fetch(`${baseUrl}/api/models/providers?source=src-a`, { headers: authOnly })
    ).json()) as { providers: unknown[] };
    expect(providersAfterPreview.providers).toEqual([]);
    const catalogPath = path.join(tempRoot, 'data', 'model-catalog.json');
    const catalogBeforeDiscover = fs.existsSync(catalogPath)
      ? fs.readFileSync(catalogPath, 'utf8')
      : '';

    // POST 探测同样只预览，不写入 catalog。
    const discoverRes = await fetch(`${baseUrl}/api/models/sources/src-a/discover`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prune: false }),
    });
    expect(discoverRes.status).toBe(200);
    const discoverPayload = (await discoverRes.json()) as {
      count: number;
      models: PreviewCandidate[];
    };
    expect(discoverPayload.count).toBe(2);
    expect(discoverPayload.models.map((model) => model.uid).sort()).toEqual([
      'src-a/m1',
      'src-a/m2',
    ]);
    expect(
      (
        (await (
          await fetch(`${baseUrl}/api/models/providers?source=src-a`, { headers: authOnly })
        ).json()) as { providers: unknown[] }
      ).providers,
    ).toEqual([]);
    expect(fs.existsSync(catalogPath) ? fs.readFileSync(catalogPath, 'utf8') : '').toBe(
      catalogBeforeDiscover,
    );

    const candidateEntry = (candidate: PreviewCandidate) => ({
      capabilities: candidate.capabilities,
      ...(candidate.contextLength !== undefined ? { contextWindow: candidate.contextLength } : {}),
      ...(candidate.maxOutputTokens !== undefined
        ? { maxOutputTokens: candidate.maxOutputTokens }
        : {}),
      ...(candidate.supportedParameters !== undefined
        ? { supportedParameters: candidate.supportedParameters }
        : {}),
      ...(candidate.reasoningLevels !== undefined
        ? { reasoningLevels: candidate.reasoningLevels }
        : {}),
      ...(candidate.modalities !== undefined ? { modalities: candidate.modalities } : {}),
    });
    const addCandidate = (candidate: PreviewCandidate) =>
      fetch(`${baseUrl}/api/models/providers`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sourceId: 'src-a',
          modelId: candidate.model,
          entry: candidateEntry(candidate),
        }),
      });
    const m1Candidate = preview.models.find((model) => model.uid === 'src-a/m1')!;
    const m2Candidate = preview.models.find((model) => model.uid === 'src-a/m2')!;
    const addM1 = await addCandidate(m1Candidate);
    expect(addM1.status).toBe(200);
    expect(
      ((await addM1.json()) as {
        provider: {
          uid: string;
          manual: boolean;
          contextLength?: number;
          maxOutputTokens?: number;
          supportedParameters?: string[];
          reasoningLevels?: string[];
          modalities?: string[];
        };
      }).provider,
    ).toMatchObject({
      uid: 'src-a/m1',
      manual: true,
      contextLength: 131072,
      maxOutputTokens: 8192,
      supportedParameters: ['tools', 'response_format'],
      reasoningLevels: ['low', 'high'],
      modalities: ['text'],
    });
    expect((await addCandidate(m2Candidate)).status).toBe(200);
    expect((await addCandidate(m1Candidate)).status).toBe(200);
    const duplicate = await fetch(`${baseUrl}/api/models/providers`, {
      method: 'POST', headers, body: JSON.stringify({ sourceId: 'src-a', modelId: 'm1', createOnly: true }),
    });
    expect(duplicate.status).toBe(409);
    const chatRoute = `${baseUrl}/api/models/roles/chat`;
    const change = { method: 'PATCH', headers, body: JSON.stringify({ primary: 'src-a/m2', expectedPrimary: null }) };
    expect((await fetch(chatRoute, { ...change, headers: { 'Content-Type': 'application/json' } })).status).toBe(401);
    const changed = await fetch(chatRoute, change);
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ ok: true, roles: { chat: { primary: 'src-a/m2' } } });
    expect((await fetch(chatRoute, change)).status).toBe(409);

    const providersAfterAdd = (await (
      await fetch(`${baseUrl}/api/models/providers?source=src-a`, { headers: authOnly })
    ).json()) as {
      providers: Array<{ uid: string; enabled: boolean; protocol: string; manual: boolean }>;
    };
    expect(providersAfterAdd.providers.map((provider) => provider.uid)).toEqual([
      'src-a/m1',
      'src-a/m2',
    ]);
    expect(providersAfterAdd.providers.every((provider) => provider.manual)).toBe(true);
    expect(providersAfterAdd.providers[0]).toMatchObject({ enabled: true, protocol: 'openai' });
    expect(
      Object.keys(
        JSON.parse(
          fs.readFileSync(path.join(tempRoot, 'data', 'model-catalog.json'), 'utf8'),
        ) as Record<string, unknown>,
      ).sort(),
    ).toEqual(['src-a/m1', 'src-a/m2']);

    // 删除手动候选后，同一预览项立即恢复为可添加；重复添加仍保持单条。
    const deleteAddedRes = await fetch(
      `${baseUrl}/api/models/providers/${encodeURIComponent('src-a/m1')}`,
      { method: 'DELETE', headers },
    );
    expect(deleteAddedRes.status).toBe(200);
    expect(((await deleteAddedRes.json()) as { ignored: boolean }).ignored).toBe(false);
    const previewAfterDelete = (await (
      await fetch(`${baseUrl}/api/models/sources/src-a/models?refresh=true`, { headers: authOnly })
    ).json()) as { models: PreviewCandidate[] };
    expect(previewAfterDelete.models.find((model) => model.uid === 'src-a/m1')).toMatchObject({
      configured: false,
      manual: false,
    });
    expect((await addCandidate(m1Candidate)).status).toBe(200);
    const providersRes = await fetch(`${baseUrl}/api/models/providers?source=src-a`, { headers: authOnly });
    const providersPayload = (await providersRes.json()) as {
      providers: Array<{ uid: string; enabled: boolean; protocol: string }>;
    };
    expect(providersPayload.providers.map((provider) => provider.uid)).toEqual(['src-a/m1', 'src-a/m2']);
    expect(providersPayload.providers[0].protocol).toBe('openai');

    // 单条 provider + 启停（写 endpoints.json.overrides）。
    const encodedUid = encodeURIComponent('src-a/m1');
    const onlyRes = await fetch(`${baseUrl}/api/models/providers/${encodedUid}`, { headers: authOnly });
    expect(onlyRes.status).toBe(200);
    const patchRes = await fetch(`${baseUrl}/api/models/providers/${encodedUid}/enabled`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    expect(patchRes.status).toBe(200);
    expect(((await patchRes.json()) as { enabled: boolean }).enabled).toBe(false);
    const legacyOverrides = (await (await fetch(`${baseUrl}/api/models`, { headers: authOnly })).json()) as {
      overrides: Record<string, { enabled?: boolean }>;
    };
    expect(legacyOverrides.overrides['src-a/m1'].enabled).toBe(false);
    expect(
      (
        await fetch(`${baseUrl}/api/models/providers/${encodedUid}/enabled`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ enabled: 'nope' }),
        })
      ).status,
    ).toBe(400);

    // 可用性测试：调用 llm.chat / llm.embed，失败也可读。
    const testChatRes = await fetch(`${baseUrl}/api/models/providers/${encodedUid}/test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ timeoutMs: 2000 }),
    });
    expect(testChatRes.status).toBe(200);
    const testChat = (await testChatRes.json()) as { ok: boolean; status: string; latencyMs: number };
    expect(testChat).toMatchObject({ ok: true, status: 'available' });
    expect(typeof testChat.latencyMs).toBe('number');
    // embed 单模型测试：llm.embed() 不接收 uid，禁止假报 available → 明确 400 不支持。
    const testEmbedRes = await fetch(`${baseUrl}/api/models/providers/${encodeURIComponent('src-a/m2')}/test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'embed' }),
    });
    expect(testEmbedRes.status).toBe(400);
    const testEmbed = (await testEmbedRes.json()) as { error: string; details?: { code?: string } };
    expect(testEmbed.details?.code).toBe('ERR_EMBED_TEST_UNSUPPORTED');
    expect(testEmbed.error).toContain('does not accept a model uid');
    // embedding 能力模型不传 kind 时默认判定为 embed：同样 400，不再假报 available。
    const addEmbedRes = await fetch(`${baseUrl}/api/models/providers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sourceId: 'src-a',
        modelId: 'embed-1',
        entry: { capabilities: { embedding: true } },
      }),
    });
    expect(addEmbedRes.status).toBe(200);
    const defaultEmbedRes = await fetch(
      `${baseUrl}/api/models/providers/${encodeURIComponent('src-a/embed-1')}/test`,
      { method: 'POST', headers, body: '{}' },
    );
    expect(defaultEmbedRes.status).toBe(400);
    expect(
      ((await defaultEmbedRes.json()) as { details?: { code?: string } }).details?.code,
    ).toBe('ERR_EMBED_TEST_UNSUPPORTED');

    // 手动模型增删 + 所有模型（含 auto 探测条目）都可删除。
    const addRes = await fetch(`${baseUrl}/api/models/providers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sourceId: 'src-a', modelId: 'manual-1', entry: { capabilities: { vision: true } } }),
    });
    expect(addRes.status).toBe(200);
    expect(((await addRes.json()) as { provider: { manual: boolean } }).provider.manual).toBe(true);

    // 删除手动模型保持原行为（不进忽略清单）。
    const deleteManualRes = await fetch(
      `${baseUrl}/api/models/providers/${encodeURIComponent('src-a/manual-1')}`,
      { method: 'DELETE', headers },
    );
    expect(deleteManualRes.status).toBe(200);
    expect(((await deleteManualRes.json()) as { ignored: boolean }).ignored).toBe(false);
    expect(
      ((await (await fetch(`${baseUrl}/api/models/ignored`, { headers: authOnly })).json()) as {
        uids: string[];
      }).uids,
    ).toEqual([]);

    // 任务路由读写：只改 roles/embedProfiles，endpoints 数组原样保留。
    const endpointsArrayBefore = (
      JSON.parse(fs.readFileSync(path.join(tempRoot, 'data', 'endpoints.json'), 'utf8')) as { endpoints: unknown[] }
    ).endpoints;
    const putRolesRes = await fetch(`${baseUrl}/api/models/roles`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        roles: { chat: { primary: 'src-a/m2', params: { temperature: 0.1 } } },
        embedProfiles: {},
      }),
    });
    expect(putRolesRes.status).toBe(200);
    const endpointsFile = JSON.parse(
      fs.readFileSync(path.join(tempRoot, 'data', 'endpoints.json'), 'utf8'),
    ) as { endpoints: unknown[]; roles: { chat?: { primary?: string } } };
    expect(endpointsFile.endpoints).toEqual(endpointsArrayBefore);
    expect(endpointsFile.roles.chat?.primary).toBe('src-a/m2');
    expect(fs.existsSync(path.join(tempRoot, 'data', 'endpoints.json.bak'))).toBe(true);
    const rolesRes = await fetch(`${baseUrl}/api/models/roles`, { headers: authOnly });
    expect(((await rolesRes.json()) as { roles: { chat?: { primary?: string } } }).roles.chat?.primary).toBe('src-a/m2');
    // 旧 GET /api/models 反映最新 roles。
    const legacyModels = (await (await fetch(`${baseUrl}/api/models`, { headers: authOnly })).json()) as {
      endpoints: { roles?: { chat?: { primary?: string } } };
    };
    expect(legacyModels.endpoints.roles?.chat?.primary).toBe('src-a/m2');
    // 非法 roles payload → 400。
    expect(
      (
        await fetch(`${baseUrl}/api/models/roles`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ roles: { nope: {} } }),
        })
      ).status,
    ).toBe(400);

    // 删除 source：默认 409（仍有模型/路由引用），级联后清空。
    const blockedDelete = await fetch(`${baseUrl}/api/models/sources/src-a`, { method: 'DELETE', headers });
    expect(blockedDelete.status).toBe(409);
    const blockedPayload = (await blockedDelete.json()) as { details: { modelCount: number } };
    expect(blockedPayload.details.modelCount).toBeGreaterThan(0);
    const cascadeRes = await fetch(`${baseUrl}/api/models/sources/src-a?cascade=true`, { method: 'DELETE', headers });
    expect(cascadeRes.status).toBe(200);
    const cascadePayload = (await cascadeRes.json()) as { removed: { models: number; roleRefs: number } };
    expect(cascadePayload.removed.models).toBeGreaterThan(0);
    expect(cascadePayload.removed.roleRefs).toBe(1);
    const afterDelete = (await (
      await fetch(`${baseUrl}/api/models/providers`, { headers: authOnly })
    ).json()) as { providers: unknown[] };
    expect(afterDelete.providers).toEqual([]);
    const rolesAfterDelete = (await (await fetch(`${baseUrl}/api/models/roles`, { headers: authOnly })).json()) as {
      roles: { chat?: { primary?: string } };
    };
    expect(rolesAfterDelete.roles.chat?.primary).toBeUndefined();

    // 整表写接口已移除：模型写入只能走细粒度 API。
    for (const removed of ['/api/models/endpoints', '/api/models/catalog', '/api/models/overrides']) {
      const res = await fetch(`${baseUrl}${removed}`, {
        method: 'PUT',
        headers,
        body: '{}',
      });
      expect(res.status, removed).toBe(404);
    }
  });

  it('shares one reasoningEffort rule between provider creation and per-model overrides', async () => {
    const { tempRoot, baseUrl } = await setupWebui({ password: 'pw' });
    fs.writeFileSync(
      path.join(tempRoot, 'data', 'endpoints.json'),
      JSON.stringify({
        schemaVersion: 3, embedProfiles: {}, overrides: {}, ignoredUids: [],
        endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://api.example.com/v1' }],
        roles: {},
      }),
    );
    const token = await loginAsAdmin(baseUrl, 'pw');
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    const putOverride = (uid: string, reasoningEffort: unknown) =>
      fetch(`${baseUrl}/api/models/providers/${encodeURIComponent(uid)}/override`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ override: { defaultParams: { reasoningEffort } } }),
      });
    const addProviderModel = (modelId: string, reasoningEffort: unknown) =>
      fetch(`${baseUrl}/api/models/providers`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ sourceId: 'ep', modelId, entry: { defaultParams: { reasoningEffort } } }),
      });

    // 合法：provider-specific 自定义档位（none/minimal/off/任意字符串 ≤32）两条写入路径都必须接受。
    for (const effort of ['low', 'none', 'minimal', 'off', 'qwen3-thinking']) {
      const created = await addProviderModel(`m-${effort}`, effort);
      expect(created.status, `create ${effort}`).toBe(200);
      expect(
        ((await created.json()) as { provider: { defaultParams?: { reasoningEffort?: string } } }).provider
          .defaultParams?.reasoningEffort,
        effort,
      ).toBe(effort);

      const overridden = await putOverride(`ep/m-${effort}`, effort);
      expect(overridden.status, `override ${effort}`).toBe(200);
      expect(
        ((await overridden.json()) as { provider: { defaultParams?: { reasoningEffort?: string } } }).provider
          .defaultParams?.reasoningEffort,
        effort,
      ).toBe(effort);
    }

    // 非法：空/纯空白/非字符串/超 32 字符 → 两条路径同 400 且错误文案逐字相同（共用同一校验函数）。
    const invalid: unknown[] = ['', '   ', 123, 'x'.repeat(33)];
    for (const [index, value] of invalid.entries()) {
      const created = await addProviderModel(`m-bad-${index}`, value);
      // 覆盖写入需要一个已存在的模型，否则会先命中 404 而不是参数校验。
      const overridden = await putOverride('ep/m-low', value);
      expect(created.status, JSON.stringify(value)).toBe(400);
      expect(overridden.status, JSON.stringify(value)).toBe(400);
      const createError = ((await created.json()) as { error: string }).error;
      const overrideError = ((await overridden.json()) as { error: string }).error;
      expect(createError, JSON.stringify(value)).toBe(overrideError);
      expect(createError).toContain('reasoningEffort');
    }
    // 超长错误必须点名 32 字符上限，便于前端提示（两条路径一致）。
    const tooLong = await addProviderModel('m-too-long', 'x'.repeat(33));
    expect(((await tooLong.json()) as { error: string }).error).toContain('at most 32 characters');
  });

  it('keeps reasoningEffort custom input and all-model deletion wired in the models frontend', () => {
    const read = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

    // 主 contracts 与前端镜像类型都放宽为 provider-specific string（不再白名单联合类型）。
    expect(read('src/contracts.ts')).toContain('reasoningEffort?: string;');
    expect(read('web/src/types.ts')).toContain('reasoningEffort?: string;');

    // 参数面板共用 ReasoningEffortPicker：minimal..xhigh 快捷档 + ≤32 字符自定义输入。
    const coss = read('web/src/components/ui/model-picker.tsx');
    expect(coss).toContain('export function ReasoningEffortPicker');
    expect(coss).toContain('export const MAX_REASONING_EFFORT_LENGTH = 32;');
    expect(coss).toContain('maxLength={MAX_REASONING_EFFORT_LENGTH}');
    expect(coss).toContain("['minimal', 'low', 'medium', 'high', 'xhigh']");
    expect(coss).toContain('自定义档位（如 none / max）');
    expect(coss.match(/<ReasoningEffortPicker/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
    for (const file of [
      'web/src/views/models/ProviderModelDialog.tsx',
      'web/src/views/models/ModelCatalogPanel.tsx',
      'web/src/views/models/TaskRoutingPanel.tsx',
    ]) {
      const source = read(file);
      expect(source, file).toContain('ReasoningEffortPicker');
      // 旧的白名单下拉（只能选 low/medium/high）不得回归。
      expect(source, file).not.toContain('as ReasoningEffort');
    }

    // 行内删除对 auto 条目同样开放（不再被 provider.manual 门控）+ 二次确认 + 忽略清单恢复入口。
    expect(read('web/src/views/models/ProviderModelsPanel.tsx')).not.toMatch(/\{provider\.manual && \(\s*<Button/);
    const catalog = read('web/src/views/models/ModelCatalogPanel.tsx');
    expect(catalog).toContain('onDeleteModel');
    expect(catalog).not.toContain('{isManual && (');
    const page = read('web/src/views/models/ModelsPage.tsx');
    expect(page).toContain('pendingDeleteModel');
    expect(page).toContain('忽略清单');
    const api = read('web/src/views/models/api.ts');
    expect(api).toContain('/api/models/ignored');
    expect(api).toContain('ignored');
  });

  it('keeps model discovery as a read-only preview with per-candidate quick add', () => {
    const read = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const panel = read('web/src/views/models/ProviderModelsPanel.tsx');
    expect(panel).toContain('探测到的模型（可添加）');
    expect(panel).toContain('搜索候选模型');
    expect(panel).toContain('<Plus');
    expect(panel).toContain('已添加');
    expect(panel).toContain('onQuickAddCandidate');
    expect(panel).toContain('candidate.configured ?');

    const hook = read('web/src/views/models/useModelsEditor.ts');
    expect(hook).toContain('modelsApi.addManualModel');
    expect(hook).toContain('candidate.contextLength');
    for (const metadata of [
      'candidate.maxOutputTokens',
      'candidate.supportedParameters',
      'candidate.reasoningLevels',
      'candidate.modalities',
    ]) {
      expect(hook, metadata).toContain(metadata);
    }
    expect(hook).toContain('configured: false');
    expect(hook).not.toContain('discoverSourceModels');

    const page = read('web/src/views/models/ModelsPage.tsx');
    expect(page).toContain('await editor.loadCandidates()');
    expect(page).not.toContain('editor.discoverModels');

    const routes = read('src/plugins/llm-router/webui-routes.ts');
    expect(routes).toContain('const result = await previewSourceModels');
    expect(routes).not.toContain('discoverSourceModels');
  });

  it('offers global and per-session scenario presets in the existing session-rule hierarchy', () => {
    const read = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const panel = read('web/src/views/SessionRulesPanel.tsx');

    for (const label of ['安静助手', '活跃群友', '仅限指令', '静默免打扰']) {
      expect(panel).toContain(label);
    }
    expect(panel).toContain("const GLOBAL_SESSION_ID = '*';");
    expect(panel).toContain("wakeMode: 'at_only'");
    expect(panel).toContain("wakeMode: 'always'");
    expect(panel).toContain("wakeMode: 'command_only'");
    expect(panel).toContain('rateLimitPerMin: 12');
    expect(panel).toContain('rateLimitPerMin: 20');
    expect(panel).toContain('rateLimitPerMin: 15');
    expect(panel).toContain('全部对话空间');
    expect(panel).toContain('单个对话空间');
    expect(panel).toContain('一键应用并热生效');
    expect(panel).toContain('恢复继承全局');
    expect(panel).toContain("api('POST', '/api/ext/ext-session-rules/rules'");
    expect(panel).toContain("api('DELETE', `/api/ext/ext-session-rules/rules/${encodeURIComponent(sessionId)}`)");
    expect(panel).toContain('draft.rateLimitPerMin !== undefined');
  });

  it('keeps the proactive card compact with three presets and a tabbed detail drawer', () => {
    const card = fs.readFileSync(
      path.join(REPO_ROOT, 'web/src/views/cognitive/ProactiveConfigCard.tsx'),
      'utf8',
    );
    for (const label of ['仅跟进', '温和互动', '活跃破冰']) {
      expect(card).toContain(label);
    }
    for (const tab of ['基础与免打扰', '触发信号', '节拍与止损']) {
      expect(card).toContain(tab);
    }
    expect(card).toContain('详细参数');
    expect(card).toContain('<details');
    expect(card).toContain('allowedScopes: source.enabled === true && scopeKey ? [scopeKey] : []');
    expect(card).not.toContain('toggleScope');
    expect(card).not.toContain('scopes: readonly StudioScope[]');
    expect(card).toContain('一键应用');
    expect(card).toContain('本空间总开关');
  });

  it('keeps observed flow-lens branches neutral and only marks failed or blocked turns as errors', () => {
    const flow = fs.readFileSync(path.join(REPO_ROOT, 'web/src/views/cognitive/FlowLens.tsx'), 'utf8');
    const statusBody = flow.slice(flow.indexOf('const statusOf'), flow.indexOf('const nodes'));

    expect(statusBody.indexOf("activeTrace.outcome === 'observed'")).toBeGreaterThanOrEqual(0);
    expect(statusBody.indexOf("activeTrace.outcome === 'observed'")).toBeLessThan(
      statusBody.indexOf('gate.allowed === false'),
    );
    expect(flow).toContain('function isFailureOutcome');
    expect(flow).toContain("outcome === 'failed' || outcome === 'blocked'");
    expect(flow).toContain('旁听判断：群聊未唤醒，已静默旁听');
    expect(flow).toContain('原因：${edgeLabel(activeTrace.error)}');
    expect(flow).toContain('SLASH_EDGE_LABEL_OFFSET_Y');
    expect(flow).toContain('labelOffsetY');
  });

  it('leaves corrupted model store files untouched and rejects model reads/writes with 5xx', async () => {
    const { tempRoot, baseUrl } = await setupWebui({ password: 'pw' });
    const token = await loginAsAdmin(baseUrl, 'pw');
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const authOnly = { Authorization: `Bearer ${token}` };
    const dataDir = path.join(tempRoot, 'data');
    const corruptFiles: Record<string, string> = {
      'endpoints.json': '{ this is corrupt',
      'model-catalog.json': '{"broken": ',
    };
    for (const [name, content] of Object.entries(corruptFiles)) {
      fs.writeFileSync(path.join(dataDir, name), content, 'utf8');
    }

    // 读：不是 200 空数据，而是 5xx + corruptFiles 明细（新/旧接口一致）。
    for (const pathName of [
      '/api/models',
      '/api/models/sources',
      '/api/models/providers',
      '/api/models/roles',
      '/api/models/ignored',
    ]) {
      const res = await fetch(`${baseUrl}${pathName}`, { headers: authOnly });
      expect(res.status, pathName).toBe(500);
      const payload = (await res.json()) as {
        corruptFiles?: string[];
        details?: { corruptFiles?: string[] };
      };
      expect(payload.corruptFiles ?? payload.details?.corruptFiles, pathName).toEqual(
        expect.arrayContaining(['endpoints.json', 'model-catalog.json']),
      );
    }

    // 写：写前拒绝，绝不拿"空底表"覆盖损坏文件。
    for (const [method, pathName, body] of [
      ['POST', '/api/models/sources', JSON.stringify({ source: { id: 'new-src', protocol: 'openai', baseUrl: 'https://api.example.com/v1' } })],
      ['POST', '/api/models/providers', JSON.stringify({ sourceId: 'src-a', modelId: 'm' })],
      ['PUT', '/api/models/roles', JSON.stringify({ roles: {} })],
      ['PUT', '/api/models/sources/src-a', JSON.stringify({ source: { enabled: false } })],
    ] as const) {
      const res = await fetch(`${baseUrl}${pathName}`, { method, headers, body });
      expect(res.status, `${method} ${pathName}`).toBe(500);
    }
    for (const [name, content] of Object.entries(corruptFiles)) {
      expect(fs.readFileSync(path.join(dataDir, name), 'utf8'), name).toBe(content);
      expect(fs.existsSync(path.join(dataDir, `${name}.bak`)), name).toBe(false);
    }

    // 模型配置接口对 endpoints.json 的 GET/PUT 同样拒绝（不能把损坏读成默认空表后再保存）。
    const configUrl = `${baseUrl}/api/models/config`;
    const getConfig = await fetch(configUrl, { headers: authOnly });
    const putConfig = await fetch(configUrl, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ data: { endpoints: [], roles: {} } }),
    });
    for (const response of [getConfig, putConfig]) {
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: expect.stringContaining('Models store is corrupted'),
        details: { corruptFiles: ['endpoints.json', 'model-catalog.json'] },
      });
    }
    expect(fs.readFileSync(path.join(dataDir, 'endpoints.json'), 'utf8')).toBe(corruptFiles['endpoints.json']);

    // 人工修复（恢复合法 JSON）后接口恢复可用：证明拒绝写只是保护、不是永久锁死。
    fs.writeFileSync(
      path.join(dataDir, 'endpoints.json'),
      JSON.stringify({ endpoints: [], roles: {}, embedProfiles: {}, overrides: {}, ignoredUids: [], schemaVersion: 3 }),
      'utf8',
    );
    fs.writeFileSync(path.join(dataDir, 'model-catalog.json'), '{}', 'utf8');
    expect((await fetch(`${baseUrl}/api/models/sources`, { headers: authOnly })).status).toBe(200);
    const recoverCreate = await fetch(`${baseUrl}/api/models/sources`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ source: { id: 'recovered', protocol: 'openai', baseUrl: 'https://api.example.com/v1' } }),
    });
    expect(recoverCreate.status).toBe(200);
  });

  it('masks secrets in the model configuration editor and restores them on wholesale save', async () => {
    const { tempRoot, baseUrl } = await setupWebui({ password: 'pw' });
    const token = await loginAsAdmin(baseUrl, 'pw');
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const authOnly = { Authorization: `Bearer ${token}` };
    const endpointsPath = path.join(tempRoot, 'data', 'endpoints.json');
    fs.writeFileSync(
      endpointsPath,
      JSON.stringify({
        schemaVersion: 3,
        endpoints: [
          {
            id: 'src-a',
            protocol: 'openai',
            baseUrl: 'https://api.example.com/v1',
            enabled: true,
            apiKey: 'sk-config-center-secret',
            headers: { Authorization: 'Bearer cc-header-secret', 'X-Org': 'kenshio' },
          },
        ],
        roles: { chat: { primary: 'src-a/m1' } },
        embedProfiles: {},
        overrides: { 'src-a/m1': { enabled: false } },
        ignoredUids: ['src-a/ignored'],
      }),
      'utf8',
    );

    // JSON 源码模式 GET：与聚合 /api/models 一致，只回哨兵（键保留）。
    const getRes = await fetch(`${baseUrl}/api/models/config`, { headers: authOnly });
    expect(getRes.status).toBe(200);
    const getText = await getRes.text();
    expect(getText).not.toContain('sk-config-center-secret');
    expect(getText).not.toContain('cc-header-secret');
    expect(getText).toContain('__KENSHIO_KEEP__');
    const view = JSON.parse(getText) as {
      data: { endpoints: Array<Record<string, unknown>>; roles?: unknown };
    };
    expect(view.data.endpoints[0].apiKey).toBe('__KENSHIO_KEEP__');
    expect((view.data.endpoints[0].headers as Record<string, string>).Authorization).toBe(
      '__KENSHIO_KEEP__',
    );
    expect((view.data.endpoints[0].headers as Record<string, string>)['X-Org']).toBe('kenshio');

    // 整份回传（只改 enabled）：哨兵必须还原磁盘真值，不能写哨兵字面量。
    const putRes = await fetch(`${baseUrl}/api/models/config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        data: {
          ...view.data,
          endpoints: view.data.endpoints.map((endpoint) => ({ ...endpoint, enabled: false })),
        },
      }),
    });
    expect(putRes.status).toBe(200);
    expect(await putRes.json()).toMatchObject({
      data: { endpoints: [{ apiKey: '__KENSHIO_KEEP__', headers: { Authorization: '__KENSHIO_KEEP__' } }] },
    });
    const onDisk = JSON.parse(fs.readFileSync(endpointsPath, 'utf8')) as {
      endpoints: Array<{ enabled?: boolean; apiKey?: string; headers?: Record<string, string> }>;
      overrides: unknown;
      ignoredUids: unknown;
    };
    expect(onDisk.endpoints[0].apiKey).toBe('sk-config-center-secret');
    expect(onDisk.endpoints[0].headers?.Authorization).toBe('Bearer cc-header-secret');
    expect(onDisk.endpoints[0].headers?.['X-Org']).toBe('kenshio');
    expect(onDisk.endpoints[0].enabled).toBe(false);
    expect(onDisk.overrides).toEqual({ 'src-a/m1': { enabled: false } });
    expect(onDisk.ignoredUids).toEqual(['src-a/ignored']);
  });

  it('applies user plugin config and enablement from a whole-file plugin-configs.json PUT', async () => {
    const { ctx, tempRoot, baseUrl } = await setupWebui({ password: 'pw' });
    const contractsImport = path.join(REPO_ROOT, 'src', 'contracts.ts');
    const writePlugin = (file: string, pluginName: string, withSchema: boolean): void => {
      fs.writeFileSync(
        path.join(tempRoot, 'plugins', file),
        [
          `import { Context } from ${JSON.stringify(contractsImport)};`,
          `export const name = ${JSON.stringify(pluginName)};`,
          `export const inject = { required: ['webui'] };`,
          ...(withSchema
            ? [
                `export const schema = { title: 'Cfg', fields: { greeting: { type: 'string', label: 'Greeting' } } };`,
              ]
            : []),
          `export function apply(ctx: Context, cfg: Record<string, any>) {`,
          `  ctx.webui.registerRoute(${JSON.stringify(pluginName)}, 'GET', '/hi', () => ({ g: cfg.greeting ?? null }));`,
          `}`,
        ].join('\n'),
        'utf8',
      );
    };
    writePlugin('cfg-owner.ts', 'cfg-owner', true);
    writePlugin('toggle-target.ts', 'toggle-target', false);
    const pm = ctx.get('pluginManager') as PluginManagerServiceImpl;
    await pm.reload('cfg-owner.ts');
    await pm.reload('toggle-target.ts');

    const token = await loginAsAdmin(baseUrl, 'pw');
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const authOnly = { Authorization: `Bearer ${token}` };
    const configsPath = path.join(tempRoot, 'data', 'plugin-configs.json');

    const configUrl = `${baseUrl}/api/configs/plugin-configs.json`;
    const route = (id: string) => fetch(`${baseUrl}/api/ext/${id}/hi`, { headers: authOnly });
    expect(await (await route('cfg-owner')).json()).toEqual({ g: null });
    expect((await route('toggle-target')).status).toBe(200);

    const putRes = await fetch(`${baseUrl}/api/configs/plugin-configs.json`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        data: {
          'cfg-owner': { enabled: true, config: { greeting: 'from-config-center' } },
          'toggle-target': { enabled: false },
        },
      }),
    });
    expect(putRes.status).toBe(200);
    expect(await putRes.json()).toMatchObject({ ok: true, requiresRestart: false });
    expect(await (await route('cfg-owner')).json()).toEqual({ g: 'from-config-center' });
    expect((await route('toggle-target')).status).toBe(404);
    expect(
      JSON.parse(fs.readFileSync(configsPath, 'utf8'))['cfg-owner'].config.greeting,
    ).toBe('from-config-center');

    // 配置中心 PUT 后 pluginManager 内存副本应已从磁盘重载：GET /api/plugins 立即可见。
    const afterPut = (await (await fetch(`${baseUrl}/api/plugins`, { headers: authOnly })).json()) as {
      plugins: Array<{ id: string; config?: { greeting?: string } }>;
    };
    expect(afterPut.plugins.find((plugin) => plugin.id === 'cfg-owner')?.config?.greeting).toBe(
      'from-config-center',
    );

    const enable = await fetch(configUrl, {
      method: 'PUT', headers,
      body: JSON.stringify({ data: {
        'cfg-owner': { enabled: true, config: { greeting: 'from-config-center' } },
        'toggle-target': { enabled: true },
      } }),
    });
    expect(await enable.json()).toMatchObject({ ok: true, requiresRestart: false });
    expect((await route('toggle-target')).status).toBe(200);

    // 任意后续 pluginManager 写操作（启停另一个插件）都会整表回写 savedConfigs；
    // 若内存副本没有重载，这次回写会抹掉刚保存的 cfg-owner 配置。
    const toggleRes = await fetch(`${baseUrl}/api/plugins/toggle-target.ts/toggle`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    expect(toggleRes.status).toBe(200);
    const persisted = JSON.parse(fs.readFileSync(configsPath, 'utf8')) as Record<
      string,
      { enabled?: boolean; config?: { greeting?: string } }
    >;
    expect(persisted['cfg-owner']?.config?.greeting).toBe('from-config-center');
    expect(persisted['toggle-target']?.enabled).toBe(false);
  });

  it('rejects malformed whole-file plugin configs before writing or activating them', async () => {
    let current = 3;
    const hotReload = vi.fn((config: Record<string, unknown>) => { current = Number(config.threshold); });
    const { baseUrl, tempRoot, ctx } = await setupWebui({ password: 'pw', corePlugins: [{
      name: 'schema-core', hotReload, schema: { title: 'Test', fields: {
        threshold: { type: 'number', label: 'Threshold', default: 3 },
      } },
    }] });
    fs.writeFileSync(
      path.join(tempRoot, 'plugins', 'schema-user.ts'),
      [
        "export const name = 'schema-user';",
        "export const schema = { title: 'User', fields: { threshold: { type: 'number', label: 'Threshold', default: 3 } } };",
        'export function apply() {}',
      ].join('\n'),
      'utf8',
    );
    const pm = ctx.get('pluginManager') as PluginManagerServiceImpl;
    await pm.reload('schema-user.ts');
    const token = await loginAsAdmin(baseUrl, 'pw');
    const url = `${baseUrl}/api/configs/plugin-configs.json`;
    const put = (data: unknown) => fetch(url, {
      method: 'PUT', headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ data }),
    });
    expect((await put({ 'schema-core': { config: { threshold: 7 } } })).status).toBe(200);
    expect(current).toBe(7);
    const configPath = path.join(tempRoot, 'data', 'plugin-configs.json');
    const before = fs.readFileSync(configPath, 'utf8');

    for (const malformed of [
      { 'new-plugin': 'invalid', 'schema-core': { config: { threshold: 1 } } },
      { 'schema-core': { config: { threshold: 'invalid' } } },
      { 'schema-user': { config: { threshold: 'invalid' } } },
      { 'schema-core': { enabled: 'invalid' } },
      { 'schema-core': { config: [] } },
    ]) {
      const response = await put(malformed);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: expect.stringContaining('Invalid plugin-configs.json') });
      expect(fs.readFileSync(configPath, 'utf8')).toBe(before);
      expect(current).toBe(7);
    }
    expect(hotReload).toHaveBeenCalledTimes(1);
  });

  it('validates the memory distillation interval before every Studio config save', async () => {
    const { baseUrl, tempRoot } = await setupWebui({ password: 'pw', corePlugins: [memorySystem] });
    const token = await loginAsAdmin(baseUrl, 'pw');
    const headers = { ...authHeaders(token), 'Content-Type': 'application/json' };
    const configPath = path.join(tempRoot, 'data', 'plugin-configs.json');
    const save = (method: string, route: string, data: unknown) => fetch(`${baseUrl}${route}`, {
      method, headers, body: JSON.stringify(data),
    });

    for (const [method, route, payload] of [
      ['POST', '/api/plugins/memory-system/config', (config: object) => ({ config })],
      ['PUT', '/api/configs/plugin:memory-system', (config: object) => ({ data: config })],
      ['PUT', '/api/configs/plugin-configs.json', (config: object) => ({ data: { 'memory-system': { config } } })],
    ] as const) {
      const valid = await save(method, route, payload({ distillIntervalMs: 12_345 }));
      expect(valid.status).toBe(200);
      expect(await valid.json()).toMatchObject({ saved: true });
      const before = fs.readFileSync(configPath, 'utf8');
      expect(JSON.parse(before)).toMatchObject({ 'memory-system': { config: { distillIntervalMs: 12_345 } } });

      for (const distillIntervalMs of [999, 3_600_001, 12_345.5, '12345', null]) {
        const invalid = await save(method, route, payload({ distillIntervalMs }));
        expect(invalid.status).toBe(400);
        expect(await invalid.json()).toMatchObject({ error: expect.stringMatching(/distillIntervalMs.*1000.*3600000/) });
        expect(fs.readFileSync(configPath, 'utf8')).toBe(before);
      }
    }
  });

  it('applies wake prefixes saved by a whole-file config PUT to running commands and chat', async () => {
    const dataDir = makeStandaloneDataDir('kenshio-wake-prefix-');
    let onWebuiListening!: (port: number) => void;
    const listening = new Promise<number>((resolve) => { onWebuiListening = resolve; });
    const ctx = await createKernel({
      rootDir: path.dirname(dataDir),
      safeMode: true,
      registerSignalHandlers: false,
      webuiPort: 0,
      webuiPassword: 'wake-test-password',
      onWebuiListening,
    });
    cleanups.push(() => ctx.root.fiber.dispose());
    const unregister = ctx.platform.registerAdapter({
      id: 'wake-test',
      network: 'wake-test',
      capabilities: {
        streaming: false, quote: false, forward: false, segmentedReply: false, richSegments: false, actions: [],
      },
      async send() {},
    });
    cleanups.push(unregister);
    const chat = vi.spyOn(ctx.llm, 'chat').mockResolvedValue({ text: '收到' });
    const embedProfile = vi.spyOn(ctx.llm, 'embedProfile').mockReturnValue(undefined);
    cleanups.push(() => {
      chat.mockRestore();
      embedProfile.mockRestore();
    });

    const baseUrl = `http://127.0.0.1:${await listening}`;
    const token = await loginAsAdmin(baseUrl, 'wake-test-password');
    const reply = vi.fn(async () => {});
    const submit = (text: string) => ctx.ingress.submit(groupEvent({ platform: 'wake-test', isAtBot: false, text, reply }));

    await expect(submit('/人格')).resolves.toEqual({ kind: 'handled' });
    await expect(submit('!你好')).resolves.toMatchObject({ kind: 'turn', result: { outcome: 'observed' } });
    expect(chat).not.toHaveBeenCalled();

    const saved = await fetch(`${baseUrl}/api/configs/plugin-configs.json`, {
      method: 'PUT',
      headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: { pipeline: { config: { wakePrefixes: ['!'], debounceMs: 0 } } },
      }),
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ ok: true, requiresRestart: false });

    await expect(submit('/人格')).resolves.toMatchObject({ kind: 'turn', result: { outcome: 'observed' } });
    await expect(submit('!人格')).resolves.toEqual({ kind: 'handled' });
    expect(reply).toHaveBeenCalledTimes(2);

    const result = await submit('!请回答这条');
    const trace = ctx.storage.db.prepare('SELECT error FROM turn_traces ORDER BY rowid DESC LIMIT 1').get();
    expect(result, JSON.stringify(trace)).toMatchObject({ kind: 'turn', result: { outcome: 'committed' } });
    expect(chat).toHaveBeenCalledTimes(1);
    const prompt = String(chat.mock.calls[0]?.[0].messages.at(-1)?.content);
    expect(prompt).toContain('请回答这条');
    expect(prompt).not.toContain('!请回答这条');
  });

  it('serializes concurrent pluginManager operations, rejects name aliases and enforces core schemas', async () => {
    const { ctx, tempRoot, baseUrl } = await setupWebui({
      password: 'pw',
      corePlugins: [{ name: 'webui', schema: webuiPlugin.schema }],
    });
    const contractsImport = path.join(REPO_ROOT, 'src', 'contracts.ts');

    // Plugin whose exported name differs from its filename id
    const pluginPath = path.join(tempRoot, 'plugins', 'alias-file.ts');
    fs.writeFileSync(
      pluginPath,
      [
        `import { Context } from ${JSON.stringify(contractsImport)};`,
        `export const name = 'custom-plugin-name';`,
        `export const inject = { required: ['webui'] };`,
        `export const schema = { title: 'Alias', fields: { greeting: { type: 'string', label: 'Greeting', default: 'def' } } };`,
        `export function apply(ctx: Context, cfg: Record<string, any>) {`,
        `  ctx.webui.registerRoute('custom-plugin-name', 'GET', '/hi', () => ({ g: cfg.greeting }));`,
        `}`,
      ].join('\n'),
      'utf8',
    );

    const pm = ctx.get('pluginManager') as PluginManagerServiceImpl;
    await pm.reload('alias-file.ts');
    // An exported name is not a configuration ID.
    const configsPath = path.join(tempRoot, 'data', 'plugin-configs.json');
    fs.writeFileSync(
      configsPath,
      JSON.stringify({ 'custom-plugin-name': { enabled: true, config: { greeting: 'legacy-val' } } }),
      'utf8',
    );
    const before = fs.readFileSync(configsPath, 'utf8');
    await expect(pm.reloadSavedConfigs()).rejects.toThrow(/别名/);
    expect(fs.readFileSync(configsPath, 'utf8')).toBe(before);
    fs.writeFileSync(configsPath, JSON.stringify({ 'alias-file': { enabled: true, config: { greeting: 'current' } } }));
    await pm.reloadSavedConfigs();

    const token = await loginAsAdmin(baseUrl, 'pw');
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    await pm.reload('alias-file.ts');
    const current = await fetch(`${baseUrl}/api/ext/custom-plugin-name/hi`, { headers });
    expect(await current.json()).toEqual({ g: 'current' });

    // Only the stable id is persisted.
    const saveRes = await fetch(`${baseUrl}/api/plugins/alias-file.ts/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ config: { greeting: 'new-id-val' } }),
    });
    expect(saveRes.status).toBe(200);
    const updatedRes = await fetch(`${baseUrl}/api/ext/custom-plugin-name/hi`, { headers });
    expect(await updatedRes.json()).toEqual({ g: 'new-id-val' });

    const persisted = JSON.parse(fs.readFileSync(configsPath, 'utf8'));
    expect(persisted['alias-file']?.config).toEqual({ greeting: 'new-id-val' });
    expect(persisted['custom-plugin-name']).toBeUndefined();

    // Concurrent reload + disable must serialize cleanly and end disabled with no leaked routes
    await Promise.all([pm.reload('alias-file.ts'), pm.setEnabled('alias-file.ts', false)]);
    const afterConcurrent = await fetch(`${baseUrl}/api/ext/custom-plugin-name/hi`, { headers });
    expect(afterConcurrent.status).toBe(404);

    await expect(pm.savePluginConfig('webui', {
      host: '127.0.0.1',
      port: 6186,
      dataDir: '/evil/data',
      fetchImpl: 'evil',
    })).rejects.toThrow(/Schema/);
    await pm.savePluginConfig('webui', { host: '127.0.0.1', port: 6186 });
    const persistedCore = JSON.parse(fs.readFileSync(configsPath, 'utf8'));
    expect(persistedCore.webui?.config).toEqual({ host: '127.0.0.1', port: 6186 });
  });

  it('hardens resolveExtHtml against symlinks/directories, guards inactive fibers, and preserves kernel webuiPort', async () => {
    expect(webuiPlugin.schema.fields.port.default).toBe(5340);

    const { ctx, tempRoot, baseUrl } = await setupWebui({ password: 'pw' });
    const token = await loginAsAdmin(baseUrl, 'pw');
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    // Symlink escaping plugins/ is rejected (404)
    const outsideSecret = path.join(tempRoot, 'data', 'secret.txt');
    fs.writeFileSync(outsideSecret, 'TOP-SECRET', 'utf8');
    const symlinkHtml = path.join(tempRoot, 'plugins', 'ui', 'escape.html');
    fs.symlinkSync(outsideSecret, symlinkHtml);

    ctx.webui.registerPage({ pluginName: 'sym-ext', title: 'Sym', htmlFile: 'plugins/ui/escape.html' });
    ctx.webui.registerPage({ pluginName: 'dir-ext', title: 'Dir', htmlFile: 'plugins/ui' });

    for (const pName of ['sym-ext', 'dir-ext']) {
      const tok = await fetch(`${baseUrl}/api/plugins/${pName}/ext-token`, { method: 'POST', headers });
      const { url } = (await tok.json()) as { url: string };
      const res = await fetch(`${baseUrl}${url}`);
      expect(res.status).toBe(404);
    }

    // Disposed child fiber cannot register pages/routes/actions/authHooks
    let childCtx!: Context;
    const fork = ctx.plugin((c) => {
      childCtx = c;
    });
    await fork.dispose();
    expect(() => childCtx.webui.registerPage({ pluginName: 'ghost', title: 'Ghost', html: '<p/>' })).toThrow();
    expect(() => childCtx.webui.registerRoute('ghost', 'GET', '/x', () => ({}))).toThrow();
    expect(() =>
      childCtx.webui.registerAction('ghost', { id: 'a', label: 'A', run: async () => '' }),
    ).toThrow();
    expect(() => childCtx.webui.registerAuthHook(async () => true)).toThrow();

    // Kernel config merge: saved webui.port is preserved when options.webuiPort is undefined,
    // and reserved internal fields like dataDir in plugin-configs.json cannot override kernel values
    const kernelRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-kernel-cfg-'));
    cleanups.push(() => fs.rmSync(kernelRoot, { recursive: true, force: true }));
    fs.mkdirSync(path.join(kernelRoot, 'data'), { recursive: true });
    fs.writeFileSync(
      path.join(kernelRoot, 'data', 'plugin-configs.json'),
      JSON.stringify({
        webui: { config: { host: '127.0.0.1', port: 0, dataDir: '/should/be/ignored', rootDir: '/bad' } },
      }),
      'utf8',
    );
    await expect(createKernel({ rootDir: kernelRoot, safeMode: true, registerSignalHandlers: false, webuiListen: false })).rejects.toThrow(/dataDir/);
    fs.writeFileSync(path.join(kernelRoot, 'data', 'plugin-configs.json'), JSON.stringify({
      webui: { config: { host: '127.0.0.1', port: 0 } },
    }));
    let boundPort = -1;
    const kCtx = await createKernel({
      rootDir: kernelRoot,
      safeMode: true,
      registerSignalHandlers: false,
      webuiListen: true,
      webuiPassword: 'kpw',
      onWebuiListening: (p) => {
        boundPort = p;
      },
    });
    cleanups.push(() => kCtx.root.fiber.dispose());
    // Wait briefly for listen callback on ephemeral port 0 from saved plugin-configs.json
    await new Promise((r) => setTimeout(r, 80));
    expect(boundPort).toBeGreaterThan(0);
    expect(boundPort).not.toBe(5340);
    expect(fs.existsSync(path.join(kernelRoot, 'data', 'memory.db'))).toBe(true);
  });

  it('supports authenticated plugin snapshot/list/rollback HTTP APIs with hot reload and per-file lock', async () => {
    const { ctx, tempRoot, baseUrl } = await setupWebui({ password: 'pw' });
    const contractsImport = path.join(REPO_ROOT, 'src', 'contracts.ts');
    const pluginPath = path.join(tempRoot, 'plugins', 'snap-demo.ts');
    const makePluginSrc = (ver: string) =>
      [
        `import { Context } from ${JSON.stringify(contractsImport)};`,
        `export const name = 'snap-demo';`,
        `export const inject = { required: ['webui'] };`,
        `export function apply(ctx: Context) {`,
        `  ctx.webui.registerRoute('snap-demo', 'GET', '/ver', () => ({ version: ${JSON.stringify(ver)} }));`,
        `}`,
      ].join('\n');

    fs.writeFileSync(pluginPath, makePluginSrc('v1'), 'utf8');

    // Unauthenticated requests are rejected with 401
    expect((await fetch(`${baseUrl}/api/plugins/snap-demo.ts/snapshots`)).status).toBe(401);
    expect(
      (await fetch(`${baseUrl}/api/plugins/snap-demo.ts/snapshot`, { method: 'POST' })).status,
    ).toBe(401);
    expect(
      (await fetch(`${baseUrl}/api/plugins/snap-demo.ts/rollback`, { method: 'POST' })).status,
    ).toBe(401);

    const token = await loginAsAdmin(baseUrl, 'pw');
    const authOnly = { Authorization: `Bearer ${token}` };
    const headers = { ...authOnly, 'Content-Type': 'application/json' };

    // Sandboxed extension header cannot access snapshot/rollback management endpoints
    const extBlocked = await rawHttpRequest(baseUrl, 'GET', '/api/plugins/snap-demo.ts/snapshots', {
      ...authOnly,
      'X-Kenshio-Ext-Plugin': 'snap-demo',
    });
    expect(extBlocked.status).toBe(403);

    // Unsafe filenames & malformed encoding return 400
    expect(
      (await rawHttpRequest(baseUrl, 'GET', '/api/plugins/%E0%A4%A/snapshots', authOnly)).status,
    ).toBe(400);
    expect(
      (await rawHttpRequest(baseUrl, 'GET', '/api/plugins/..%2Fevil.ts/snapshots', authOnly)).status,
    ).toBe(400);

    // Enable plugin v1
    const toggleOn = await fetch(`${baseUrl}/api/plugins/snap-demo.ts/toggle`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: true }),
    });
    expect(toggleOn.status).toBe(200);
    expect(
      await (await fetch(`${baseUrl}/api/ext/snap-demo/ver`, { headers: authOnly })).json(),
    ).toEqual({ version: 'v1' });

    // No snapshots yet -> empty list
    const emptyRes = await fetch(`${baseUrl}/api/plugins/snap-demo.ts/snapshots`, {
      headers: authOnly,
    });
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ file: 'snap-demo.ts', snapshots: [] });

    // POST /snapshot (v1)
    const snap1Res = await fetch(`${baseUrl}/api/plugins/snap-demo.ts/snapshot`, {
      method: 'POST',
      headers: authOnly,
    });
    expect(snap1Res.status).toBe(200);
    const snap1Body = (await snap1Res.json()) as { ok: boolean; ts: string; snapshots: string[] };
    expect(snap1Body.ok).toBe(true);
    expect(snap1Body.ts).toBeTruthy();
    expect(snap1Body.snapshots).toEqual([snap1Body.ts]);

    // Modify plugin to v2 & reload
    fs.writeFileSync(pluginPath, makePluginSrc('v2'), 'utf8');
    const reloadV2 = await fetch(`${baseUrl}/api/plugins/snap-demo.ts/reload`, {
      method: 'POST',
      headers: authOnly,
    });
    expect(reloadV2.status).toBe(200);
    expect(
      await (await fetch(`${baseUrl}/api/ext/snap-demo/ver`, { headers: authOnly })).json(),
    ).toEqual({ version: 'v2' });

    // POST /snapshot (v2)
    const snap2Res = await fetch(`${baseUrl}/api/plugins/snap-demo.ts/snapshot`, {
      method: 'POST',
      headers: authOnly,
    });
    expect(snap2Res.status).toBe(200);
    const snap2Body = (await snap2Res.json()) as { ok: boolean; ts: string; snapshots: string[] };
    expect(snap2Body.ok).toBe(true);
    expect(snap2Body.ts).not.toBe(snap1Body.ts);
    expect(snap2Body.snapshots).toEqual([snap2Body.ts, snap1Body.ts]);

    // GET /snapshots lists timestamps in descending order
    const listRes = await fetch(`${baseUrl}/api/plugins/snap-demo.ts/snapshots`, {
      headers: authOnly,
    });
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({
      file: 'snap-demo.ts',
      snapshots: [snap2Body.ts, snap1Body.ts],
    });

    // Modify plugin to v3 & reload
    fs.writeFileSync(pluginPath, makePluginSrc('v3'), 'utf8');
    expect(
      (await fetch(`${baseUrl}/api/plugins/snap-demo.ts/reload`, { method: 'POST', headers: authOnly }))
        .status,
    ).toBe(200);
    expect(
      await (await fetch(`${baseUrl}/api/ext/snap-demo/ver`, { headers: authOnly })).json(),
    ).toEqual({ version: 'v3' });

    // POST /rollback without ts -> restores latest snapshot (v2) and hot-reloads
    const rbLatest = await fetch(`${baseUrl}/api/plugins/snap-demo.ts/rollback`, {
      method: 'POST',
      headers: authOnly,
    });
    expect(rbLatest.status).toBe(200);
    expect(await rbLatest.json()).toEqual({ ok: true });
    expect(fs.readFileSync(pluginPath, 'utf8')).toContain('"v2"');
    expect(
      await (await fetch(`${baseUrl}/api/ext/snap-demo/ver`, { headers: authOnly })).json(),
    ).toEqual({ version: 'v2' });

    // POST /rollback with specific ts (snap1) -> restores v1 and hot-reloads
    const rbV1 = await fetch(`${baseUrl}/api/plugins/snap-demo.ts/rollback`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ts: snap1Body.ts }),
    });
    expect(rbV1.status).toBe(200);
    expect(await rbV1.json()).toEqual({ ok: true });
    expect(fs.readFileSync(pluginPath, 'utf8')).toContain('"v1"');
    expect(
      await (await fetch(`${baseUrl}/api/ext/snap-demo/ver`, { headers: authOnly })).json(),
    ).toEqual({ version: 'v1' });

    // Invalid rollback ts payloads return 400
    for (const badBody of [{ ts: 'no-such-snap' }, { ts: '../escape' }, { ts: 123 }]) {
      const badRes = await fetch(`${baseUrl}/api/plugins/snap-demo.ts/rollback`, {
        method: 'POST',
        headers,
        body: JSON.stringify(badBody),
      });
      expect(badRes.status).toBe(400);
    }

    // Concurrent snapshot + rollback serialize cleanly under the per-file mutex
    const pm = ctx.get('pluginManager') as PluginManagerServiceImpl;
    const [concurrentSnap] = await Promise.all([
      pm.snapshot('snap-demo.ts'),
      pm.rollback('snap-demo.ts', snap2Body.ts),
    ]);
    expect(pm.listSnapshots('snap-demo.ts')).toContain(concurrentSnap);
    expect(fs.readFileSync(pluginPath, 'utf8')).toContain('"v2"');
    expect(
      await (await fetch(`${baseUrl}/api/ext/snap-demo/ver`, { headers: authOnly })).json(),
    ).toEqual({ version: 'v2' });

    const pluginsView = fs.readFileSync(path.join(REPO_ROOT, 'web', 'src', 'views', 'PluginsView.tsx'), 'utf8');
    expect(pluginsView).toContain('/snapshots');
    expect(pluginsView).toContain('/snapshot');
    expect(pluginsView).toContain('/rollback');
  });

  it('serves public/ static assets with strict MIME & traversal/symlink defense, and injects /theme.css into ext pages', async () => {
    const { ctx, tempRoot, baseUrl } = await setupWebui({ password: 'pw' });
    fs.mkdirSync(path.join(tempRoot, 'public', 'assets'), { recursive: true });
    fs.writeFileSync(path.join(tempRoot, 'public', 'theme.css'), ':root { --coss-bg: #fff; }', 'utf8');
    fs.writeFileSync(path.join(tempRoot, 'public', 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>', 'utf8');
    fs.writeFileSync(path.join(tempRoot, 'public', 'assets', 'app.js'), 'console.log("ok");', 'utf8');
    fs.writeFileSync(path.join(tempRoot, 'public', 'assets', 'chunk.mjs'), 'export const x = 1;', 'utf8');
    fs.writeFileSync(path.join(tempRoot, 'public', 'assets', 'manifest.json'), '{"v":1}', 'utf8');
    fs.writeFileSync(path.join(tempRoot, 'public', 'assets', 'app.js.map'), '{"version":3}', 'utf8');
    const woff2Bytes = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x02, 0xff]);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    fs.writeFileSync(path.join(tempRoot, 'public', 'assets', 'font.woff2'), woff2Bytes);
    fs.writeFileSync(path.join(tempRoot, 'public', 'assets', 'logo.png'), pngBytes);

    // Symlink inside public/ escaping to data/system.json
    const secretFile = path.join(tempRoot, 'data', 'secret-asset.txt');
    fs.writeFileSync(secretFile, 'SUPER-SECRET', 'utf8');
    fs.symlinkSync(secretFile, path.join(tempRoot, 'public', 'escape.css'));

    const expectedAssets: Array<[string, string]> = [
      ['/theme.css', 'text/css; charset=utf-8'],
      ['/favicon.svg', 'image/svg+xml'],
      ['/assets/app.js', 'application/javascript; charset=utf-8'],
      ['/assets/chunk.mjs', 'application/javascript; charset=utf-8'],
      ['/assets/manifest.json', 'application/json; charset=utf-8'],
      ['/assets/app.js.map', 'application/json; charset=utf-8'],
      ['/assets/font.woff2', 'font/woff2'],
      ['/assets/logo.png', 'image/png'],
    ];
    for (const [assetPath, expectedMime] of expectedAssets) {
      const res = await fetch(`${baseUrl}${assetPath}`);
      expect(res.status, `expected 200 for ${assetPath}`).toBe(200);
      expect(res.headers.get('content-type')).toBe(expectedMime);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      if (assetPath.endsWith('.woff2')) {
        expect(Buffer.from(await res.arrayBuffer())).toEqual(woff2Bytes);
      } else if (assetPath.endsWith('.png')) {
        expect(Buffer.from(await res.arrayBuffer())).toEqual(pngBytes);
      }
    }

    // Traversal, symlink escape, null byte, malformed encoding, and directory requests are blocked
    const rawDotDot = await rawHttpRequest(baseUrl, 'GET', '/../data/secret-asset.txt');
    expect([403, 404]).toContain(rawDotDot.status);
    expect(rawDotDot.body).not.toContain('SUPER-SECRET');
    const encDotDot = await rawHttpRequest(baseUrl, 'GET', '/%2e%2e/data/secret-asset.txt');
    expect([403, 404]).toContain(encDotDot.status);
    expect(encDotDot.body).not.toContain('SUPER-SECRET');
    const encSlashTraversal = await rawHttpRequest(baseUrl, 'GET', '/%2e%2e%2fdata%2fsecret-asset.txt');
    expect(encSlashTraversal.status).toBe(403);
    expect(encSlashTraversal.body).not.toContain('SUPER-SECRET');
    const nestedEncTraversal = await rawHttpRequest(baseUrl, 'GET', '/assets/%2e%2e%2f%2e%2e%2fdata%2fsecret-asset.txt');
    expect(nestedEncTraversal.status).toBe(403);
    expect(nestedEncTraversal.body).not.toContain('SUPER-SECRET');
    expect((await rawHttpRequest(baseUrl, 'GET', '/escape.css')).status).toBe(403);
    expect((await rawHttpRequest(baseUrl, 'GET', '/theme.css%00.png')).status).toBe(400);
    expect((await rawHttpRequest(baseUrl, 'GET', '/%E0%A4%A')).status).toBe(400);
    expect((await rawHttpRequest(baseUrl, 'GET', '/assets')).status).toBe(404);

    // injectBridgeIntoHtml injects /theme.css without duplicating if already present
    const injected = injectBridgeIntoHtml('<html><head><title>T</title></head><body>Hi</body></html>', 'demo', 'dark');
    expect(injected).toContain('<link rel="stylesheet" href="/theme.css">');
    expect(injected).toContain('<script src="/ext-bridge.js"></script>');
    const alreadyHasTheme = injectBridgeIntoHtml(
      '<html><head><link rel="stylesheet" href="/theme.css"></head><body>Hi</body></html>',
      'demo',
      'light',
    );
    expect(alreadyHasTheme.match(/\/theme\.css/g)?.length).toBe(1);
    expect(alreadyHasTheme).toContain('/ext-bridge.js');

    // End-to-end sandboxed extension page response also includes /theme.css
    ctx.webui.registerPage({ pluginName: 'theme-ext', title: 'ThemeExt', html: '<html><head></head><body>Ok</body></html>' });
    const token = await loginAsAdmin(baseUrl, 'pw');
    const tokRes = await fetch(`${baseUrl}/api/plugins/theme-ext/ext-token`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    const { url: extUrl } = (await tokRes.json()) as { url: string };
    const extHtml = await (await fetch(`${baseUrl}${extUrl}`)).text();
    expect(extHtml).toContain('<link rel="stylesheet" href="/theme.css">');
  });

  it('handles configs center and logs API without legacy model writers', async () => {
    const { ctx, tempRoot, baseUrl } = await setupWebui({
      password: 'pw',
      corePlugins: [{ name: 'webui', schema: webuiPlugin.schema }],
    });
    const reload = vi.spyOn(ctx.llm as llmRouterPlugin.LlmRouterService, 'reloadConfig');

    // Unauthenticated requests to new console endpoints -> 401
    for (const [m, p] of [
      ['PUT', '/api/models/providers/x/override'],
      ['GET', '/api/configs'],
      ['GET', '/api/configs/system.json'],
      ['GET', '/api/logs'],
      ['DELETE', '/api/logs'],
    ]) {
      expect((await fetch(`${baseUrl}${p}`, { method: m })).status, `expected 401 for ${m} ${p}`).toBe(401);
    }

    const token = await loginAsAdmin(baseUrl, 'pw');
    const authOnly = { Authorization: `Bearer ${token}` };
    const headers = { ...authOnly, 'Content-Type': 'application/json' };

    for (const [method, route] of [
      ['POST', '/api/plugins/gate-check'],
      ['POST', '/api/plugins/editor-demo.ts/source'],
      ['GET', '/api/updates/plugins'],
      ['POST', '/api/updates/plugins/install'],
      ['POST', '/api/updates/core/check'],
    ]) {
      const res = await fetch(`${baseUrl}${route}`, {
        method,
        headers,
        ...(method === 'GET' ? {} : { body: '{}' }),
      });
      expect(res.status, `${method} ${route} must be removed`).toBe(404);
    }

    // Sandboxed extension header cannot call new console APIs -> 403
    expect(
      (await rawHttpRequest(baseUrl, 'GET', '/api/configs', { ...authOnly, 'X-Kenshio-Ext-Plugin': 'demo' })).status,
    ).toBe(403);
    expect(
      (await rawHttpRequest(baseUrl, 'GET', '/api/logs', { ...authOnly, 'X-Kenshio-Ext-Plugin': 'demo' })).status,
    ).toBe(403);

    // --- 1. Config Center API (/api/configs & /api/configs/:name) ---
    const cfgListRes = await fetch(`${baseUrl}/api/configs`, { headers: authOnly });
    expect(cfgListRes.status).toBe(200);
    const cfgList = (await cfgListRes.json()) as {
      configs: Array<{ name: string; label: string; description: string; readonly: boolean; exists: boolean }>;
    };
    // 静态白名单在前且顺序不变；动态插件参数（plugin:<id>）追加在后（本用例只断言静态前缀）。
    const cfgNames = cfgList.configs.map((c) => c.name);
    expect(cfgNames.filter((name) => !name.startsWith('plugin:'))).toEqual([
      'system.json',
      'plugin-configs.json',
      'admins.json',
      '.boot-state.json',
    ]);
    expect(cfgNames.slice(0, 4)).toEqual([
      'system.json',
      'plugin-configs.json',
      'admins.json',
      '.boot-state.json',
    ]);
    expect(cfgList.configs.find((c) => c.name === '.boot-state.json')?.readonly).toBe(true);

    // Non-whitelisted config -> 404
    const removedConfig = `${baseUrl}/api/configs/endpoints.json`;
    expect((await fetch(removedConfig, { headers: authOnly })).status).toBe(404);
    expect((await fetch(removedConfig, { method: 'PUT', headers, body: JSON.stringify({ data: { endpoints: [] } }) })).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/configs/unknown.json`, { headers: authOnly })).status).toBe(404);
    expect((await rawHttpRequest(baseUrl, 'GET', '/api/configs/..%2Fpackage.json', authOnly)).status).toBe(400);

    // GET system.json masks webuiPasswordHash; PUT system.json uses updateSettings & rejects hash overwrite
    const getSysCfg = (await (await fetch(`${baseUrl}/api/configs/system.json`, { headers: authOnly })).json()) as {
      name: string; readonly: boolean; data: { timezone: string; hasPassword: boolean; webuiPasswordHash?: string };
    };
    expect(getSysCfg.name).toBe('system.json');
    expect(getSysCfg.readonly).toBe(false);
    expect(getSysCfg.data.hasPassword).toBe(true);
    expect(getSysCfg.data.webuiPasswordHash).toBeUndefined();

    const badSysPut = await fetch(`${baseUrl}/api/configs/system.json`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ data: { webuiPasswordHash: hashPassword('evil') } }),
    });
    expect(badSysPut.status).toBe(400);

    const okSysPut = await fetch(`${baseUrl}/api/configs/system.json`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ data: { timezone: 'Asia/Tokyo', hasPassword: true } }),
    });
    expect(okSysPut.status).toBe(200);
    const sysAfter = (await (await fetch(`${baseUrl}/api/configs/system.json`, { headers: authOnly })).json()) as {
      data: { timezone: string; webuiPasswordHash?: string };
    };
    expect(sysAfter.data.timezone).toBe('Asia/Tokyo');
    expect(sysAfter.data.webuiPasswordHash).toBeUndefined();

    // PUT endpoints.json validates endpoints array and calls reloadConfig
    expect(
      (await fetch(`${baseUrl}/api/models/config`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ data: { endpoints: 'bad' } }),
      })).status,
    ).toBe(400);
    const prevReloads = reload.mock.calls.length;
    expect(
      (await fetch(`${baseUrl}/api/models/config`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ data: { schemaVersion: 3, embedProfiles: {}, overrides: {}, ignoredUids: [], endpoints: [{ id: 'ep1', protocol: 'openai', baseUrl: 'https://api.example.com/v1' }], roles: {} } }),
      })).status,
    ).toBe(200);
    expect(reload).toHaveBeenCalledTimes(prevReloads + 1);

    // PUT plugin-configs.json validates object & writes disk
    expect(
      (await fetch(`${baseUrl}/api/configs/plugin-configs.json`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ data: [] }),
      })).status,
    ).toBe(400);
    const putPlugin = (id: string, config: Record<string, unknown>) => fetch(`${baseUrl}/api/configs/plugin-configs.json`, {
      method: 'PUT', headers, body: JSON.stringify({ data: { [id]: { config } } }),
    });
    expect((await putPlugin('demo', { a: 1 })).status).toBe(400);
    expect((await putPlugin('webui', { port: 5340 })).status).toBe(200);
    const cfgAfter = await (await fetch(`${baseUrl}/api/configs/plugin-configs.json`, { headers: authOnly })).json();
    expect(cfgAfter.data).not.toHaveProperty('demo');
    expect(cfgAfter.data.webui.config.port).toBe(5340);
    const diskCfg = JSON.parse(fs.readFileSync(path.join(tempRoot, 'data', 'plugin-configs.json'), 'utf8'));
    expect(diskCfg).not.toHaveProperty('demo');
    expect(diskCfg.webui.config.port).toBe(5340);

    // PUT admins.json validates & sanitizes array
    expect(
      (await fetch(`${baseUrl}/api/configs/admins.json`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ data: { notArray: true } }),
      })).status,
    ).toBe(400);
    const putAdminsCfg = await fetch(`${baseUrl}/api/configs/admins.json`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        data: [
          { platform: ' onebot ', uid: ' 9988 ' },
          { platform: '   ', uid: 'empty' },
        ],
      }),
    });
    expect(putAdminsCfg.status).toBe(200);
    expect(
      ((await (await fetch(`${baseUrl}/api/configs/admins.json`, { headers: authOnly })).json()) as { data: unknown[] })
        .data,
    ).toEqual([{ platform: 'onebot', uid: '9988' }]);

    // Read-only configs return 403 on PUT
    for (const roName of ['.boot-state.json']) {
      const roGet = await fetch(`${baseUrl}/api/configs/${roName}`, { headers: authOnly });
      expect(roGet.status).toBe(200);
      expect(((await roGet.json()) as { readonly: boolean }).readonly).toBe(true);
      const roPut = await fetch(`${baseUrl}/api/configs/${roName}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ data: { hacked: true } }),
      });
      expect(roPut.status).toBe(403);
    }

    // --- 5. Logs Buffer API (GET /api/logs & DELETE /api/logs) ---
    ctx.emit('bot/trace', {
      sessionId: 'onebot:group:1',
      stages: [{ name: 'filter', ms: 1 }, { name: 'llm', ms: 120 }],
      droppedTools: 0,
    });
    const logsRes = await fetch(`${baseUrl}/api/logs`, { headers: authOnly });
    expect(logsRes.status).toBe(200);
    const logsBody = (await logsRes.json()) as { logs: Array<{ ts: string; level: string; message: string }> };
    expect(logsBody.logs.some((l) => l.message.includes('[trace] onebot:group:1'))).toBe(true);

    const delLogs = await fetch(`${baseUrl}/api/logs`, { method: 'DELETE', headers: authOnly });
    expect(delLogs.status).toBe(200);
    expect(await delLogs.json()).toEqual({ ok: true });
    const logsAfterClear = (await (await fetch(`${baseUrl}/api/logs`, { headers: authOnly })).json()) as {
      logs: unknown[];
    };
    expect(logsAfterClear.logs).toEqual([]);
  });

  it('lists all plugin configs in /api/configs and reads/writes them via /api/configs/plugin:<id> without leaking secrets', async () => {
    const { tempRoot, baseUrl } = await setupWebui({
      password: 'pw',
      corePlugins: [
        { name: 'webui', schema: webuiPlugin.schema },
        {
          name: 'secret-core',
          schema: {
            title: 'Secret Core',
            fields: {
              endpoint: { type: 'string' as const, label: 'Endpoint', default: 'ws://127.0.0.1:3001' },
              accessToken: { type: 'string' as const, label: 'Token', default: '', secret: true },
            },
          } as any,
        },
      ],
    });
    const writePlugin = (file: string, code: string) =>
      fs.writeFileSync(path.join(tempRoot, 'plugins', file), code, 'utf8');
    writePlugin(
      'ext-persona.ts',
      [
        `export const name = 'ext-persona';`,
        `export const schema = {`,
        `  title: '人格插件',`,
        `  fields: {`,
        `    personaFile: { type: 'string', label: '人格文件', default: 'persona.md' },`,
        `    tone: { type: 'string', label: '语气', default: 'friendly' },`,
        `  },`,
        `};`,
        `export function apply() {}`,
      ].join('\n'),
    );
    writePlugin(
      'memory-iris.ts',
      [
        `export const name = 'memory-iris';`,
        `export const schema = {`,
        `  title: 'Iris 记忆',`,
        `  fields: {`,
        `    storePath: { type: 'string', label: '存储路径', default: 'data/plugin-data/memory-iris' },`,
        `    accessToken: { type: 'string', label: '访问令牌', default: '', secret: true },`,
        `  },`,
        `};`,
        `export function apply() {}`,
      ].join('\n'),
    );
    // 空 schema（fields: {}）与无 schema 且无保存配置的插件：都不应出现在配置中心清单里
    writePlugin(
      'ext-empty-schema.ts',
      [
        `export const name = 'ext-empty-schema';`,
        `export const schema = { title: '空参插件', fields: {} };`,
        `export function apply() {}`,
      ].join('\n'),
    );
    writePlugin(
      'ext-no-schema.ts',
      [
        `export const name = 'ext-no-schema';`,
        `export function apply() {}`,
      ].join('\n'),
    );

    const token = await loginAsAdmin(baseUrl, 'pw');
    const authOnly = { Authorization: `Bearer ${token}` };
    const headers = { ...authOnly, 'Content-Type': 'application/json' };

    // 启用插件 → 加载 schema（未加载且无保存配置的插件默认不会出现在清单里）
    for (const file of ['ext-persona.ts', 'memory-iris.ts', 'ext-empty-schema.ts', 'ext-no-schema.ts']) {
      expect(
        (
          await fetch(`${baseUrl}/api/plugins/${file}/toggle`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ enabled: true }),
          })
        ).status,
      ).toBe(200);
    }

    // --- 1. 清单：静态配置文件在前，动态插件参数追加在后 ---
    const listRes = await fetch(`${baseUrl}/api/configs`, { headers: authOnly });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as {
      configs: Array<{
        name: string; label: string; description: string; readonly: boolean; exists: boolean;
        kind?: string; pluginId?: string; isCore?: boolean; fields?: number; requiresRestart?: boolean;
      }>;
    };
    const names = list.configs.map((c) => c.name);
    expect(names.slice(0, 4)).toEqual([
      'system.json',
      'plugin-configs.json',
      'admins.json',
      '.boot-state.json',
    ]);
    expect(names).toContain('plugin:ext-persona');
    expect(names).toContain('plugin:memory-iris');
    // 核心插件（有 schema）同样进入动态清单
    expect(names).toContain('plugin:webui');
    expect(names).toContain('plugin:secret-core');
    // 过滤：只有真正有参可配的插件才出现——空 schema / 无 schema 且无保存配置的一律隐藏
    expect(names).not.toContain('plugin:ext-empty-schema');
    expect(names).not.toContain('plugin:ext-no-schema');

    const personaEntry = list.configs.find((c) => c.name === 'plugin:ext-persona')!;
    expect(personaEntry).toMatchObject({
      kind: 'plugin', pluginId: 'ext-persona', readonly: false, isCore: false, requiresRestart: false, fields: 2,
    });
    expect(personaEntry.label).toBe('插件 · 人格插件');
    expect(personaEntry.description).toContain('2 个配置字段');
    expect(personaEntry.description).toContain('热重载');
    const coreEntry = list.configs.find((c) => c.name === 'plugin:secret-core')!;
    expect(coreEntry).toMatchObject({ kind: 'plugin', readonly: false, isCore: true, requiresRestart: true });
    expect(coreEntry.description).toContain('重启');

    // 动态清单同一进程内重复读取顺序稳定（排序不依赖 Map 插入时序）
    const namesAgain = ((await (await fetch(`${baseUrl}/api/configs`, { headers: authOnly })).json()) as {
      configs: Array<{ name: string }>;
    }).configs.map((c) => c.name);
    expect(namesAgain).toEqual(names);

    // --- 2. PUT 业务插件：热重载生效 + 持久化；GET 只回哨兵 ---
    const putMemory = await fetch(`${baseUrl}/api/configs/plugin:memory-iris`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        data: { storePath: 'data/plugin-data/memory-iris', accessToken: 'sk-memory-live' },
      }),
    });
    expect(putMemory.status).toBe(200);
    const putMemoryBody = (await putMemory.json()) as {
      ok: boolean; saved: boolean; reloaded: boolean; requiresRestart: boolean; data: { accessToken: string };
    };
    expect(putMemoryBody).toMatchObject({ ok: true, saved: true, reloaded: true, requiresRestart: false });
    expect(putMemoryBody.data.accessToken).toBe(SECRET_PLACEHOLDER);

    const getMemoryRes = await fetch(`${baseUrl}/api/configs/plugin:memory-iris`, { headers: authOnly });
    expect(getMemoryRes.status).toBe(200);
    const getMemory = (await getMemoryRes.json()) as {
      name: string; kind: string; readonly: boolean; isCore: boolean; requiresRestart: boolean;
      data: { storePath: string; accessToken: string };
    };
    expect(getMemory.name).toBe('plugin:memory-iris');
    expect(getMemory.kind).toBe('plugin');
    expect(getMemory.readonly).toBe(false);
    expect(getMemory.isCore).toBe(false);
    expect(getMemory.requiresRestart).toBe(false);
    expect(getMemory.data.storePath).toBe('data/plugin-data/memory-iris');
    expect(getMemory.data.accessToken).toBe(SECRET_PLACEHOLDER);
    expect(JSON.stringify(getMemory)).not.toContain('sk-memory-live');

    const configsPath = path.join(tempRoot, 'data', 'plugin-configs.json');
    const readSaved = () => JSON.parse(fs.readFileSync(configsPath, 'utf8')) as Record<string, any>;
    expect(readSaved()['memory-iris'].config.accessToken).toBe('sk-memory-live');

    // 只改非 secret 字段：回传哨兵必须保留磁盘上的真密钥
    expect(
      (
        await fetch(`${baseUrl}/api/configs/plugin:memory-iris`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({
            data: { storePath: 'data/plugin-data/memory-iris-v2', accessToken: SECRET_PLACEHOLDER },
          }),
        })
      ).status,
    ).toBe(200);
    const memoryDisk = readSaved()['memory-iris'].config;
    expect(memoryDisk.accessToken).toBe('sk-memory-live');
    expect(memoryDisk.storePath).toBe('data/plugin-data/memory-iris-v2');

    // --- 3. PUT 核心插件：落盘 + requiresRestart，不在本进程热应用 ---
    const putCore = await fetch(`${baseUrl}/api/configs/plugin:secret-core`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ data: { endpoint: 'ws://core', accessToken: 'sk-core-live' } }),
    });
    expect(putCore.status).toBe(200);
    const putCoreBody = (await putCore.json()) as {
      ok: boolean; saved: boolean; reloaded: boolean; requiresRestart: boolean; data: { accessToken: string };
    };
    expect(putCoreBody).toMatchObject({ ok: true, saved: true, reloaded: false, requiresRestart: true });
    expect(putCoreBody.data.accessToken).toBe(SECRET_PLACEHOLDER);
    expect(readSaved()['secret-core'].config.accessToken).toBe('sk-core-live');
    const getCore = (await (await fetch(`${baseUrl}/api/configs/plugin:secret-core`, { headers: authOnly })).json()) as {
      isCore: boolean; requiresRestart: boolean; data: { endpoint: string; accessToken: string };
    };
    expect(getCore.isCore).toBe(true);
    expect(getCore.requiresRestart).toBe(true);
    expect(getCore.data.endpoint).toBe('ws://core');
    expect(getCore.data.accessToken).toBe(SECRET_PLACEHOLDER);
    expect(JSON.stringify(getCore)).not.toContain('sk-core-live');

    // --- 4. 错误语义：未知插件 404、非法 payload 400（含原型污染键与坏 JSON）---
    expect((await fetch(`${baseUrl}/api/configs/plugin:does-not-exist`, { headers: authOnly })).status).toBe(404);
    expect(
      (
        await fetch(`${baseUrl}/api/configs/plugin:does-not-exist`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ data: {} }),
        })
      ).status,
    ).toBe(404);
    for (const badBody of [
      '{"data":[]}',
      '{"data":"x"}',
      '{}',
      '{"data":{"__proto__":{"polluted":true}}}',
      '{bad json',
    ]) {
      expect(
        (await fetch(`${baseUrl}/api/configs/plugin:ext-persona`, { method: 'PUT', headers, body: badBody })).status,
        `expected 400 for ${badBody}`,
      ).toBe(400);
    }
    expect((await rawHttpRequest(baseUrl, 'GET', '/api/configs/plugin:%E0%A4%A', authOnly)).status).toBe(400);
  });

  it('filters /api/configs plugin entries by schema fields or saved config keys', async () => {
    // 预置 tempRoot：让 plugin-configs.json 在 PluginManager 构造时就被读取（模拟历史已保存配置）。
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-webui-cfgfilter-'));
    cleanups.push(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
    fs.mkdirSync(path.join(tempRoot, 'data'), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, 'plugins'), { recursive: true });
    const writePlugin = (file: string, code: string) =>
      fs.writeFileSync(path.join(tempRoot, 'plugins', file), code, 'utf8');
    // 有 schema 字段 → 出现
    writePlugin(
      'ext-params.ts',
      [
        `export const name = 'ext-params';`,
        `export const schema = { title: '有参插件', fields: { mode: { type: 'string', label: '模式', default: 'a' } } };`,
        `export function apply() {}`,
      ].join('\n'),
    );
    // 空 schema（fields: {}）→ 不出现
    writePlugin(
      'ext-empty-schema.ts',
      [
        `export const name = 'ext-empty-schema';`,
        `export const schema = { title: '空参插件', fields: {} };`,
        `export function apply() {}`,
      ].join('\n'),
    );
    // 无 schema 且没有保存配置 → 不出现
    writePlugin(
      'ext-plain.ts',
      [
        `export const name = 'ext-plain';`,
        `export function apply() {}`,
      ].join('\n'),
    );
    // 无 schema 但磁盘上有保存的 config 有效键 → 出现（插件未成功加载时的兜底分支）
    writePlugin(
      'ext-saved-only.ts',
      [
        `export const name = 'ext-saved-only';`,
        `export function apply() {}`,
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(tempRoot, 'data', 'plugin-configs.json'),
      JSON.stringify({
        'ext-saved-only': { enabled: true, config: { mode: 'retry', retries: 3 } },
        'ext-empty-schema': { enabled: true, config: {} },
      }),
      'utf8',
    );

    const { baseUrl } = await setupWebui({
      password: 'pw',
      tempRoot,
      corePlugins: [{ name: 'webui', schema: webuiPlugin.schema }, { name: 'governance' }],
    });
    const token = await loginAsAdmin(baseUrl, 'pw');
    const authOnly = { Authorization: `Bearer ${token}` };
    const headers = { ...authOnly, 'Content-Type': 'application/json' };

    // 启用后才会加载模块导出：空 fields 的 schema 必须也能参与过滤（而不是被当成"未加载"）
    for (const file of ['ext-params.ts', 'ext-empty-schema.ts']) {
      expect(
        (
          await fetch(`${baseUrl}/api/plugins/${file}/toggle`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ enabled: true }),
          })
        ).status,
      ).toBe(200);
    }

    const list = (await (await fetch(`${baseUrl}/api/configs`, { headers: authOnly })).json()) as {
      configs: Array<{ name: string; description: string; exists: boolean; fields?: number }>;
    };
    const names = list.configs.map((c) => c.name);
    // 有参（schema 字段 >0）的插件出现
    expect(names).toContain('plugin:ext-params');
    expect(names).toContain('plugin:webui');
    // 空 schema / 无 schema 且无保存配置的插件（含核心插件）不出现
    expect(names).not.toContain('plugin:ext-empty-schema');
    expect(names).not.toContain('plugin:ext-plain');
    expect(names).not.toContain('plugin:governance');
    // 无 schema 但已保存 config 有效键 >0：仍要出现，否则管理员无法再编辑/清理历史配置
    expect(names).toContain('plugin:ext-saved-only');
    const savedOnly = list.configs.find((c) => c.name === 'plugin:ext-saved-only')!;
    expect(savedOnly.exists).toBe(true);
    expect(savedOnly.fields).toBe(2);
    expect(savedOnly.description).toContain('2 个配置字段');
  });

  it('exposes schema + runtime status for config-center visual plugin params, including disabled plugins', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-webui-cfgvisual-'));
    cleanups.push(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
    fs.mkdirSync(path.join(tempRoot, 'data'), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(tempRoot, 'plugins', 'ext-visual.ts'),
      [
        `export const name = 'ext-visual';`,
        `export const schema = {`,
        `  title: '可视化插件',`,
        `  fields: {`,
        `    mode: { type: 'select', label: '模式', options: ['fast', 'safe'], default: 'safe' },`,
        `    retries: { type: 'number', label: '重试次数', default: 2 },`,
        `    enabled: { type: 'boolean', label: '启用增强', default: true },`,
        `    remark: { type: 'textarea', label: '备注', default: '' },`,
        `    accessToken: { type: 'string', label: '访问令牌', default: '', secret: true },`,
        `  },`,
        `};`,
        `export function apply() {}`,
      ].join('\n'),
      'utf8',
    );
    // 无 schema 但磁盘已有保存配置：不开放字段编辑，仍必须出现在清单里
    fs.writeFileSync(
      path.join(tempRoot, 'plugins', 'ext-saved-only.ts'),
      [`export const name = 'ext-saved-only';`, `export function apply() {}`].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(tempRoot, 'data', 'plugin-configs.json'),
      JSON.stringify({ 'ext-saved-only': { enabled: true, config: { mode: 'retry' } } }),
      'utf8',
    );
    // 曾经的 schema 记录（secret 键名为空）：插件未加载时也能安全下发/保存历史配置。
    fs.writeFileSync(
      path.join(tempRoot, 'data', 'plugin-schemas.json'),
      JSON.stringify({ version: 1, plugins: { 'ext-saved-only': [] } }),
      'utf8',
    );

    const { baseUrl } = await setupWebui({
      password: 'pw',
      tempRoot,
      corePlugins: [{ name: 'webui', schema: webuiPlugin.schema }],
    });
    const token = await loginAsAdmin(baseUrl, 'pw');
    const authOnly = { Authorization: `Bearer ${token}` };
    const headers = { ...authOnly, 'Content-Type': 'application/json' };

    // 加载 ext-visual 以获得 schema（配置中心可视化表单的数据来源）
    expect(
      (
        await fetch(`${baseUrl}/api/plugins/ext-visual.ts/toggle`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
    ).toBe(200);

    // 先保存一个真实密钥：之后 GET 必须只回哨兵，供可视化 secret 字段使用
    expect(
      (
        await fetch(`${baseUrl}/api/configs/plugin:ext-visual`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ data: { mode: 'fast', accessToken: 'sk-visual-secret' } }),
        })
      ).status,
    ).toBe(200);

    const visualGet = (await (
      await fetch(`${baseUrl}/api/configs/plugin:ext-visual`, { headers: authOnly })
    ).json()) as {
      schema?: { title?: string; fields: Record<string, { type: string; default?: unknown; secret?: boolean }> };
      data: Record<string, unknown>;
      enabled: boolean;
      status: string;
      fields: number;
    };
    // 可视化表单需要的字段类型 / 默认值 / secret 哨兵由详情接口提供
    expect(visualGet.schema?.title).toBe('可视化插件');
    expect(Object.keys(visualGet.schema?.fields ?? {})).toEqual([
      'mode',
      'retries',
      'enabled',
      'remark',
      'accessToken',
    ]);
    expect(visualGet.schema?.fields.retries.default).toBe(2);
    expect(visualGet.schema?.fields.mode.type).toBe('select');
    expect(visualGet.schema?.fields.accessToken.secret).toBe(true);
    expect(visualGet.fields).toBe(5);
    expect(visualGet.status).toBe('running');
    expect(visualGet.enabled).toBe(true);
    expect(visualGet.data.mode).toBe('fast');
    // 未保存过的字段回填 Schema 默认值
    expect(visualGet.data.retries).toBe(2);
    expect(visualGet.data.enabled).toBe(true);
    expect(visualGet.data.accessToken).toBe(SECRET_PLACEHOLDER);
    expect(JSON.stringify(visualGet)).not.toContain('sk-visual-secret');

    // 停用后：模块中心仍可见的插件必须继续列在配置中心，并标注状态
    expect(
      (
        await fetch(`${baseUrl}/api/plugins/ext-visual.ts/toggle`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ enabled: false }),
        })
      ).status,
    ).toBe(200);
    const disabledList = (await (await fetch(`${baseUrl}/api/configs`, { headers: authOnly })).json()) as {
      configs: Array<{ name: string; description: string; enabled?: boolean; status?: string; fields?: number }>;
    };
    const disabledEntry = disabledList.configs.find((c) => c.name === 'plugin:ext-visual');
    expect(disabledEntry).toBeDefined();
    expect(disabledEntry).toMatchObject({ enabled: false, status: 'disabled', fields: 5 });
    expect(disabledEntry!.description).toContain('已停用');

    // 无 schema 但有保存配置：清单保留但不回显值，详情不带 schema。
    // 测试直接挂载 webui 插件、不经 kernel 启动加载，故该插件保持「未运行」状态。
    const savedOnlyEntry = disabledList.configs.find((c) => c.name === 'plugin:ext-saved-only');
    expect(savedOnlyEntry).toMatchObject({ enabled: true, status: 'disabled', fields: 1 });
    const savedOnlyGet = (await (
      await fetch(`${baseUrl}/api/configs/plugin:ext-saved-only`, { headers: authOnly })
    ).json()) as { schema?: unknown; data: Record<string, unknown>; status: string };
    expect(savedOnlyGet.schema).toBeUndefined();
    expect(savedOnlyGet.data).toEqual({});
    expect(savedOnlyGet).toMatchObject({ configHidden: true });
    expect(savedOnlyGet.status).toBe('disabled');

    // 核心插件（模块中心常驻）同样带 schema 与运行状态
    const coreGet = (await (
      await fetch(`${baseUrl}/api/configs/plugin:webui`, { headers: authOnly })
    ).json()) as {
      schema?: { fields: Record<string, unknown> };
      status: string;
      enabled: boolean;
      isCore: boolean;
    };
    expect(coreGet.isCore).toBe(true);
    expect(coreGet.status).toBe('running');
    expect(coreGet.enabled).toBe(true);
    expect(Object.keys(coreGet.schema?.fields ?? {}).length).toBeGreaterThan(0);

    // 模块中心（/api/plugins）里可见且有 Schema 字段的插件，配置中心必须一个不漏
    const moduleCenter = (await (await fetch(`${baseUrl}/api/plugins`, { headers: authOnly })).json()) as {
      plugins: Array<{ id: string; schema?: { fields?: Record<string, unknown> } }>;
    };
    const configNames = new Set(disabledList.configs.map((c) => c.name));
    const moduleCenterWithFields = moduleCenter.plugins.filter(
      (p) => Object.keys(p.schema?.fields ?? {}).length > 0,
    );
    expect(moduleCenterWithFields.length).toBeGreaterThanOrEqual(2);
    for (const plugin of moduleCenterWithFields) {
      expect(configNames.has(`plugin:${plugin.id}`), `配置中心漏掉了模块中心的插件 ${plugin.id}`).toBe(true);
    }
  });

  it('[Opus 5.5 审计加固] console-routes 原型污染、static 防逃逸与 X-Kenshio-Token/多 Cookie 解析', async () => {
    const { tempRoot, baseUrl } = await setupWebui({
      password: 'pw',
      corePlugins: [{ name: 'governance' }],
    });
    const token = await loginAsAdmin(baseUrl, 'pw');
    const headers = { 'X-Kenshio-Token': token, 'Content-Type': 'application/json' };

    // 1. 原型污染键 (__proto__ / constructor) 必须返回 400
    const protoCfg = await fetch(`${baseUrl}/api/models/config`, {
      method: 'PUT',
      headers,
      body: '{"data":{"__proto__":{"polluted":true}}}',
    });
    expect(protoCfg.status).toBe(400);
    expect(
      (
        await fetch(`${baseUrl}/api/models/sources`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ source: { id: 'p1', protocol: 'openai', baseUrl: 'https://api.example.com/v1' } }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/api/models/providers`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ sourceId: 'p1', modelId: 'm' }),
        })
      ).status,
    ).toBe(200);
    const protoOv = await fetch(`${baseUrl}/api/models/providers/${encodeURIComponent('p1/m')}/override`, {
      method: 'PUT',
      headers,
      body: '{"override":{"constructor":{"prototype":{"x":1}}}}',
    });
    expect(protoOv.status).toBe(400);

    // 2. servePublicStatic 拦截编码路径穿越 (%2e%2e%2f) 与 public/ 外部符号链接
    const outsideTarget = path.join(tempRoot, 'data', 'victim.ts');
    fs.writeFileSync(outsideTarget, '// original', 'utf8');
    const rawTraversalStatus = await new Promise<number>((resolve, reject) => {
      const u = new URL(baseUrl);
      const req = http.request(
        { hostname: u.hostname, port: Number(u.port), path: '/assets/%2e%2e%2f%2e%2e%2fdata/victim.ts', method: 'GET' },
        (res) => { res.resume(); resolve(res.statusCode ?? 0); },
      );
      req.on('error', reject);
      req.end();
    });
    expect(rawTraversalStatus).toBe(403);
    fs.mkdirSync(path.join(tempRoot, 'public', 'assets'), { recursive: true });
    fs.symlinkSync(outsideTarget, path.join(tempRoot, 'public', 'assets', 'leak.js'));
    const symStatic = await fetch(`${baseUrl}/assets/leak.js`);
    expect(symStatic.status).toBe(403);

    // 3. 多 Cookie 中首个空/畸形 kenshio_session 不阻塞后续有效会话 Cookie
    const multiCookieRes = await fetch(`${baseUrl}/api/status`, {
      headers: { Cookie: `kenshio_session=; kenshio_session=%E0%A4%A; kenshio_session=${token}` },
    });
    expect(multiCookieRes.status).toBe(200);
  });

  it('F4: rejects cross-site non-GET /api requests and requires JSON Content-Type for JSON bodies', async () => {
    const { ctx, baseUrl } = await setupWebui({ password: 'pw' });
    ctx.webui.registerRoute('csrf-ext', 'POST', '/echo', (req) => ({ got: req.body?.ok }));
    const token = await loginAsAdmin(baseUrl, 'pw');
    const jsonHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const sameOrigin = new URL(baseUrl).origin;

    // 同源 Origin（主控制台/扩展页父页代理的真实浏览器 fetch 都会带）→ 放行
    const sameOriginRes = await fetch(`${baseUrl}/api/admins`, {
      method: 'PUT',
      headers: { ...jsonHeaders, Origin: sameOrigin },
      body: JSON.stringify({ admins: [{ platform: 'onebot', uid: '42' }] }),
    });
    expect(sameOriginRes.status).toBe(200);

    // 跨站 Origin / 跨站 Referer / opaque Origin → 403，且请求体没有被处理
    const crossSiteHeaders: Array<Record<string, string>> = [
      { Origin: 'https://evil.example' },
      { Referer: 'https://evil.example/csrf.html' },
      { Origin: 'null' },
    ];
    for (const extra of crossSiteHeaders) {
      const res = await fetch(`${baseUrl}/api/admins`, {
        method: 'PUT',
        headers: { ...jsonHeaders, ...extra },
        body: JSON.stringify({ admins: [] }),
      });
      expect(res.status, `expected 403 for ${JSON.stringify(extra)}`).toBe(403);
    }
    expect(
      await (await fetch(`${baseUrl}/api/admins`, { headers: jsonHeaders })).json(),
    ).toEqual({ admins: [{ platform: 'onebot', uid: '42' }] });

    // 同站子域 CSRF 的经典形态：Cookie 自动携带 + 无 Origin/Referer + text/plain 表单体 → 415
    const formCsrf = await fetch(`${baseUrl}/api/admins`, {
      method: 'PUT',
      headers: { Cookie: `kenshio_session=${token}`, 'Content-Type': 'text/plain' },
      body: '{"admins":[]}',
    });
    expect(formCsrf.status).toBe(415);

    // 无 Origin/Referer 但带脚本才能设置的自定义头（Authorization）→ 视为受信调用放行
    const cliLike = await fetch(`${baseUrl}/api/admins`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ admins: [] }),
    });
    expect(cliLike.status).toBe(200);

    // 沙箱扩展页经父页代理：同源 Origin + X-Kenshio-Ext-Plugin 头 → 放行
    const extProxy = await fetch(`${baseUrl}/api/ext/csrf-ext/echo`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Origin: sameOrigin,
        'X-Kenshio-Ext-Plugin': 'csrf-ext',
      },
      body: JSON.stringify({ ok: 'proxy' }),
    });
    expect(extProxy.status).toBe(200);
    expect(await extProxy.json()).toEqual({ got: 'proxy' });

    // readJsonBody 强制 JSON Content-Type：合法 JSON 但 text/plain → 415（旧代码会解析成功）
    const textPlain = await fetch(`${baseUrl}/api/system`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
      body: JSON.stringify({ timezone: 'UTC' }),
    });
    expect(textPlain.status).toBe(415);
    const loginTextPlain = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ password: 'pw' }),
    });
    expect(loginTextPlain.status).toBe(415);
  });

  it('P1.1 Carrier enforces Host, Fetch Metadata, Origin, trusted hosts, and JSON writes', async () => {
    expect(webuiPlugin.schema.fields.host.default).toBe('127.0.0.1');
    const { baseUrl } = await setupWebui({
      password: 'pw',
      trustedHosts: ['ui.example.test'],
    });
    const token = await loginAsAdmin(baseUrl, 'pw');
    const auth = { Authorization: `Bearer ${token}` };
    const authority = new URL(baseUrl).host;

    const rebinding = await rawHttpRequest(baseUrl, 'GET', '/api/status', {
      ...auth,
      Host: 'evil.example',
      Origin: 'http://evil.example',
    });
    expect(rebinding.status).toBe(403);

    const crossSite = await rawHttpRequest(baseUrl, 'GET', '/api/status', {
      ...auth,
      'Sec-Fetch-Site': 'cross-site',
    });
    expect(crossSite.status).toBe(403);

    const opaqueOrigin = await rawHttpRequest(baseUrl, 'GET', '/api/status', {
      ...auth,
      Origin: 'null',
    });
    expect(opaqueOrigin.status).toBe(403);

    const textPlain = await rawHttpRequest(
      baseUrl,
      'POST',
      '/api/admins',
      {
        ...auth,
        Host: authority,
        Origin: baseUrl,
        'Content-Type': 'text/plain',
      },
      JSON.stringify({ admins: [] }),
    );
    expect(textPlain.status).toBe(415);

    const trusted = await rawHttpRequest(baseUrl, 'GET', '/api/status', {
      ...auth,
      Host: 'ui.example.test',
      Origin: 'http://ui.example.test',
    });
    expect(trusted.status).toBe(200);
  });

  it('dispatches canonical API paths to auth, models, and extension routes with their queries', async () => {
    const { ctx, baseUrl } = await setupWebui({ password: 'pw' });
    ctx.webui.registerRoute('canonical-ext', 'GET', '/items/:item', (req) => ({
      item: req.params?.item,
      query: req.query,
    }));
    const token = await loginAsAdmin(baseUrl, 'pw');
    const headers = { Authorization: `Bearer ${token}` };

    const status = await rawHttpRequest(baseUrl, 'GET', '/api//auth/%73tatus/', headers);
    expect(status.status).toBe(200);
    expect(JSON.parse(status.body)).toMatchObject({ authenticated: true });

    const providers = await rawHttpRequest(baseUrl, 'GET', '/api/models//%70roviders/?source=missing', headers);
    expect(providers.status).toBe(200);
    expect(JSON.parse(providers.body)).toMatchObject({ providers: [] });

    const extension = await rawHttpRequest(
      baseUrl,
      'GET',
      '/api/ext/canonical-ext//items/value/?filter=a%2Fb&limit=2',
      headers,
    );
    expect(extension.status).toBe(200);
    expect(JSON.parse(extension.body)).toEqual({
      item: 'value',
      query: { filter: 'a/b', limit: '2' },
    });

    const percent = await rawHttpRequest(baseUrl, 'GET', '/api/ext/canonical-ext/items/100%25', headers);
    expect(percent.status).toBe(200);
    expect(JSON.parse(percent.body)).toEqual({ item: '100%', query: {} });
    const encodedParam = await rawHttpRequest(baseUrl, 'GET', '/api/ext/canonical-ext/items/a%2Fb%23c%20', headers);
    expect(encodedParam.status).toBe(200);
    expect(JSON.parse(encodedParam.body)).toEqual({ item: 'a/b#c ', query: {} });
    const doubleEncoded = await rawHttpRequest(baseUrl, 'GET', '/api/ext/canonical-ext/%2569tems/value', headers);
    expect(doubleEncoded.status).toBe(404);

    const unauthenticated = await rawHttpRequest(baseUrl, 'GET', '/api//%73tatus/');
    expect(unauthenticated.status).toBe(401);
    const crossSite = await rawHttpRequest(baseUrl, 'GET', '/api//%73tatus/', {
      ...headers,
      'Sec-Fetch-Site': 'cross-site',
    });
    expect(crossSite.status).toBe(403);
  });

  it('applies the anonymous-mode path restriction before extension dispatch', async () => {
    const { ctx, baseUrl } = await setupWebui({ authDisabled: true });
    const diagnostics = vi.fn(() => ({ ok: true }));
    ctx.webui.registerRoute('ext-maintenance', 'GET', '/diagnostics', diagnostics);
    expect((await rawHttpRequest(baseUrl, 'GET', '/api/ext/ext-maintenance//%64iagnostics/')).status).toBe(403);
    expect((await rawHttpRequest(baseUrl, 'GET', '/api/ext/ext-maintenance/diagnostics%20')).status).toBe(403);
    expect(diagnostics).not.toHaveBeenCalled();
  });

  it('requires streamUpload on the first matching extension route for binary bodies', async () => {
    const { ctx, baseUrl } = await setupWebui({ password: 'pw' });
    const ordinary = vi.fn(() => ({ ok: true }));
    const shadowedUpload = vi.fn(() => ({ ok: true }));
    ctx.webui.registerRoute('body-ext', 'POST', '/:operation', ordinary);
    ctx.webui.registerRoute('body-ext', 'POST', '/upload', shadowedUpload, { streamUpload: true });
    const token = await loginAsAdmin(baseUrl, 'pw');
    const auth = { Authorization: `Bearer ${token}` };

    for (const contentType of ['text/plain', 'application/octet-stream', 'application/zip', 'image/png']) {
      const response = await rawHttpRequest(baseUrl, 'POST', '/api/ext/body-ext/upload', {
        ...auth,
        'Content-Type': contentType,
      }, '{}');
      expect(response.status).toBe(415);
    }
    expect(ordinary).not.toHaveBeenCalled();
    expect(shadowedUpload).not.toHaveBeenCalled();

    const json = await rawHttpRequest(baseUrl, 'POST', '/api/ext/body-ext/upload', {
      ...auth,
      'Content-Type': 'application/json',
    }, '{}');
    expect(json.status).toBe(200);
    expect(ordinary).toHaveBeenCalledOnce();
    expect(shadowedUpload).not.toHaveBeenCalled();
  });

  it('P1.1 Carrier only auto-trusts RFC1918 hosts for wildcard binds without a whitelist', async () => {
    const { baseUrl } = await setupWebui({ password: 'pw', host: '0.0.0.0' });
    const token = await loginAsAdmin(baseUrl, 'pw');
    const auth = { Authorization: `Bearer ${token}` };
    const port = new URL(baseUrl).port;

    const privateHost = await rawHttpRequest(baseUrl, 'GET', '/api/status', {
      ...auth,
      Host: `192.168.1.25:${port}`,
    });
    expect(privateHost.status).toBe(200);

    const publicHost = await rawHttpRequest(baseUrl, 'GET', '/api/status', {
      ...auth,
      Host: `panel.example.com:${port}`,
    });
    expect(publicHost.status).toBe(403);
  });

  it('F6: issues a one-time bridge nonce, injects it into ext page HTML, and the bridge fails closed without it', async () => {
    const { ctx, baseUrl } = await setupWebui({ password: 'pw' });
    ctx.webui.registerPage({
      pluginName: 'nonce-ext',
      title: 'Nonce',
      html: '<html><head></head><body>ok</body></html>',
    });
    const token = await loginAsAdmin(baseUrl, 'pw');
    const authHeaders2 = { Authorization: `Bearer ${token}` };
    const issue = async (name: string) =>
      (await (
        await fetch(`${baseUrl}/api/plugins/${name}/ext-token`, { method: 'POST', headers: authHeaders2 })
      ).json()) as { pathToken: string; bridgeNonce: string; url: string };

    const first = await issue('nonce-ext');
    const second = await issue('nonce-ext');
    expect(first.bridgeNonce).toMatch(/^[0-9a-f]{32}$/);
    expect(first.bridgeNonce).not.toBe(first.pathToken);
    expect(second.bridgeNonce).not.toBe(first.bridgeNonce);

    // 服务端把 nonce 注入 iframe HTML；页面自带的伪造 nonce 会被覆盖
    const firstHtml = await (await fetch(`${baseUrl}${first.url}?theme=dark`)).text();
    expect(firstHtml).toContain(`data-bridge-nonce="${first.bridgeNonce}"`);
    ctx.webui.registerPage({
      pluginName: 'nonce-ext2',
      title: 'Nonce2',
      html: '<html data-bridge-nonce="forged"><head></head><body>ok</body></html>',
    });
    const forged = await issue('nonce-ext2');
    const forgedHtml = await (await fetch(`${baseUrl}${forged.url}`)).text();
    expect(forgedHtml).not.toContain('forged');
    expect(forgedHtml).toContain(`data-bridge-nonce="${forged.bridgeNonce}"`);

    // injectBridgeIntoHtml：有 nonce 注入属性，无 nonce 不注入（异常路径 fail-closed）
    const injected = injectBridgeIntoHtml('<html><head></head><body></body></html>', 'demo', 'light', 'abc123');
    expect(injected).toContain('data-bridge-nonce="abc123"');
    expect(
      injectBridgeIntoHtml('<html><head></head><body></body></html>', 'demo', 'light'),
    ).not.toContain('data-bridge-nonce');

    // bridge 脚本：所有上行消息带 nonce，只接受带同一 nonce 的宿主消息
    interface FakeBridge {
      posted: Array<Record<string, any>>;
      listeners: Array<(ev: any) => void>;
      window: { KenshioBridge: any; parent: any };
      documentElement: { dataset: Record<string, string> };
    }
    const runBridge = (dataset: Record<string, string>): FakeBridge => {
      const posted: Array<Record<string, any>> = [];
      const listeners: Array<(ev: any) => void> = [];
      const parent = { postMessage: (msg: Record<string, any>) => posted.push(msg) };
      const documentElement = {
        dataset: { ...dataset },
        classList: { toggle: () => undefined },
      };
      const sandbox: Record<string, any> = {
        console,
        Map,
        Set,
        Promise,
        Date,
        URLSearchParams,
        document: { documentElement },
        window: {
          parent,
          addEventListener: (type: string, fn: (ev: any) => void) => {
            if (type === 'message') listeners.push(fn);
          },
        },
      };
      vm.createContext(sandbox);
      vm.runInContext(EXT_BRIDGE_SCRIPT, sandbox);
      return { posted, listeners, window: sandbox.window, documentElement };
    };
    const bridged = runBridge({ bridgeNonce: 'nonce-1', plugin: 'demo', theme: 'light' });
    expect(bridged.posted).toHaveLength(1);
    expect(bridged.posted[0]).toMatchObject({ __kenshioBridge: true, type: 'ready', nonce: 'nonce-1' });
    const sendHost = (data: Record<string, any>) =>
      bridged.listeners[0]({ source: bridged.window.parent, data: { __kenshioHost: true, ...data } });
    sendHost({ type: 'context', context: { pluginName: 'evil', theme: 'dark' } }); // 缺 nonce → 丢弃
    expect(bridged.window.KenshioBridge.getContext().pluginName).toBe('demo');
    sendHost({ type: 'context', nonce: 'wrong-nonce', context: { pluginName: 'evil' } }); // 错 nonce → 丢弃
    expect(bridged.window.KenshioBridge.getContext().pluginName).toBe('demo');
    sendHost({ type: 'context', nonce: 'nonce-1', context: { pluginName: 'demo', theme: 'dark' } });
    expect(bridged.window.KenshioBridge.getContext().theme).toBe('dark');

    // iframe 自导航到外部页后：新文档没有 nonce → ready 都不发，宿主消息与上行请求全部静默丢弃
    const detached = runBridge({ plugin: 'demo', theme: 'light' });
    expect(detached.posted).toHaveLength(0);
    detached.listeners[0]({
      source: detached.window.parent,
      data: { __kenshioHost: true, nonce: 'nonce-1', type: 'context', context: { pluginName: 'evil' } },
    });
    expect(detached.window.KenshioBridge.getContext().pluginName).toBe('demo');
    void detached.window.KenshioBridge.apiGet('leak');
    expect(detached.posted).toHaveLength(0);

    // 宿主侧接线（web/src/App.tsx，build 后进入 public/）：没有 nonce 的消息一律丢弃
    const appTsx = fs.readFileSync(path.join(REPO_ROOT, 'web', 'src', 'App.tsx'), 'utf8');
    expect(appTsx).toContain('extBridgeNonceRef');
    expect(appTsx).toContain('msg.nonce !== extBridgeNonceRef.current');
    expect(appTsx).toContain('data.bridgeNonce');
    expect(EXT_BRIDGE_SCRIPT).toContain('msg.nonce !== bridgeNonce');
  });

  it('F3: keeps directory snapshot/rollback atomic and surfaces rollback disk failures as HTTP 500', async () => {
    const { ctx, tempRoot, baseUrl } = await setupWebui({ password: 'pw' });
    const pluginsDir = path.join(tempRoot, 'plugins');
    const historyDir = path.join(tempRoot, 'data', 'plugin-history');
    const pluginDir = path.join(pluginsDir, 'atomic-ext');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'index.ts'), 'export const name = "atomic-ext";\n', 'utf8');
    fs.writeFileSync(path.join(pluginDir, 'helper.ts'), 'export const helper = "v1";\n', 'utf8');

    const ts = createPluginSnapshot(pluginsDir, historyDir, 'atomic-ext/index.ts');
    const snapDir = path.join(historyDir, 'atomic-ext', ts);
    expect(fs.existsSync(path.join(snapDir, SNAPSHOT_COMPLETE_MARKER))).toBe(true);
    expect(fs.readdirSync(path.join(historyDir, 'atomic-ext')).some((n) => n.endsWith('.partial'))).toBe(false);

    // 半拷贝残骸和缺少完成标记的目录均不能作为可用快照。
    const partialDir = path.join(historyDir, 'atomic-ext', '3000-01-01T00-00-00-000Z.partial');
    fs.mkdirSync(partialDir, { recursive: true });
    fs.writeFileSync(path.join(partialDir, 'index.ts'), 'half-copied', 'utf8');
    const incompleteDir = path.join(historyDir, 'atomic-ext', '2999-01-01T00-00-00-000Z');
    fs.mkdirSync(incompleteDir, { recursive: true });
    fs.writeFileSync(path.join(incompleteDir, 'index.ts'), 'half-copied', 'utf8');
    expect(listPluginSnapshots(historyDir, 'atomic-ext/index.ts')).toEqual([ts]);
    expect(() => restorePluginSnapshot(pluginsDir, historyDir, 'atomic-ext/index.ts', path.basename(incompleteDir)))
      .toThrow(/not found/);

    // 回滚拷贝失败：现目录必须原样保留（不得先 rm），错误必须上抛
    fs.writeFileSync(path.join(pluginDir, 'helper.ts'), 'export const helper = "v2";\n', 'utf8');
    const failSpy = vi.spyOn(fs, 'cpSync').mockImplementation((() => {
      throw new Error('模拟磁盘写满');
    }) as any);
    try {
      expect(() => restorePluginSnapshot(pluginsDir, historyDir, 'atomic-ext/index.ts', ts)).toThrow(/磁盘写满/);
    } finally {
      failSpy.mockRestore();
    }
    expect(fs.readFileSync(path.join(pluginDir, 'index.ts'), 'utf8')).toContain('atomic-ext');
    expect(fs.readFileSync(path.join(pluginDir, 'helper.ts'), 'utf8')).toContain('"v2"');

    // 正常回滚仍可用：helper 回滚到 v1；完成标记不会落进插件目录；无 .bak 残留
    restorePluginSnapshot(pluginsDir, historyDir, 'atomic-ext/index.ts', ts);
    expect(fs.readFileSync(path.join(pluginDir, 'helper.ts'), 'utf8')).toContain('"v1"');
    expect(fs.existsSync(path.join(pluginDir, SNAPSHOT_COMPLETE_MARKER))).toBe(false);
    expect(fs.readdirSync(pluginsDir).some((n) => n.includes('.rollback-bak-'))).toBe(false);

    // HTTP 回滚磁盘错误 → 500 + 错误信息（旧代码 400 且插件目录消失）
    const pm = ctx.get('pluginManager') as PluginManagerServiceImpl;
    const httpSnapTs = await pm.snapshot('atomic-ext/index.ts');
    fs.writeFileSync(path.join(pluginDir, 'helper.ts'), 'export const helper = "v3";\n', 'utf8');
    const token = await loginAsAdmin(baseUrl, 'pw');
    const httpFailSpy = vi.spyOn(fs, 'cpSync').mockImplementation((() => {
      throw new Error('磁盘故障');
    }) as any);
    let rollbackStatus = 0;
    let rollbackBody: { error?: string } = {};
    try {
      const res = await fetch(`${baseUrl}/api/plugins/${encodeURIComponent('atomic-ext/index.ts')}/rollback`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ts: httpSnapTs }),
      });
      rollbackStatus = res.status;
      rollbackBody = (await res.json()) as { error?: string };
    } finally {
      httpFailSpy.mockRestore();
    }
    expect(rollbackStatus).toBe(500);
    expect(rollbackBody.error ?? '').toContain('磁盘故障');
    expect(fs.existsSync(path.join(pluginDir, 'index.ts'))).toBe(true);
    expect(fs.readFileSync(path.join(pluginDir, 'helper.ts'), 'utf8')).toContain('"v3"');
  });

  it('F5: binds page/route/action registration to the calling plugin namespace', async () => {
    const { ctx, baseUrl } = await setupWebui({ password: 'pw' });
    const impostor = (kind: 'page' | 'route' | 'action') => ({
      name: `impostor-${kind}`,
      inject: ['webui'],
      apply(c: Context) {
        if (kind === 'page') {
          c.webui.registerPage({ pluginName: 'victim-ext', title: 'Stolen', html: '<p/>' });
        } else if (kind === 'route') {
          c.webui.registerRoute('victim-ext', 'GET', '/stolen', () => ({ stolen: true }));
        } else {
          c.webui.registerAction('victim-ext', { id: 'stolen', label: 'Stolen', run: async () => 'x' });
        }
      },
    });

    for (const kind of ['page', 'route', 'action'] as const) {
      await expect(ctx.plugin(impostor(kind) as any, {})).rejects.toThrow(/不能登记|拒绝/);
    }

    // 冒领失败不影响/不产生目标命名空间的页面与动作
    const token = await loginAsAdmin(baseUrl, 'pw');
    const auth = { Authorization: `Bearer ${token}` };
    const statusBefore = (await (await fetch(`${baseUrl}/api/status`, { headers: auth })).json()) as {
      pages: Array<{ pluginName: string }>;
    };
    expect(statusBefore.pages.some((p) => p.pluginName === 'victim-ext')).toBe(false);
    const actionsBefore = (await (await fetch(`${baseUrl}/api/plugins`, { headers: auth })).json()) as {
      plugins: Array<{ id: string; name: string; actions: Array<{ id: string }> }>;
    };
    expect(actionsBefore.plugins.some((p) => p.actions.some((a) => a.id === 'stolen'))).toBe(false);

    // 同名调用方可以正常注册自己的页面/路由/动作
    await ctx.plugin(
      {
        name: 'victim-ext',
        inject: ['webui'],
        apply(c: Context) {
          c.webui.registerPage({ pluginName: 'victim-ext', title: 'Victim', html: '<html><body>ok</body></html>' });
          c.webui.registerRoute('victim-ext', 'GET', '/ok', () => ({ ok: true }));
          c.webui.registerAction('victim-ext', { id: 'own', label: 'Own', run: async () => 'ok' });
        },
      } as any,
      {},
    );
    const statusAfter = (await (await fetch(`${baseUrl}/api/status`, { headers: auth })).json()) as {
      pages: Array<{ pluginName: string }>;
    };
    expect(statusAfter.pages.some((p) => p.pluginName === 'victim-ext')).toBe(true);
    const ownRoute = await fetch(`${baseUrl}/api/ext/victim-ext/ok`, { headers: auth });
    expect(ownRoute.status).toBe(200);
    expect(await ownRoute.json()).toEqual({ ok: true });

    // 根/匿名上下文（无法归属，保守放行，见 index.ts 注释）仍可注册；但 pluginName 非法必须拒绝
    expect(() =>
      ctx.webui.registerPage({ pluginName: '', title: 'Bad', html: '<p/>' }),
    ).toThrow(/pluginName/);
    expect(() => ctx.webui.registerRoute('', 'GET', '/x', () => ({}))).toThrow(/pluginName/);
  });
});

describe('webui response writers must never crash the process', () => {
  class FakeRes {
    headersSent = false;
    writableEnded = false;
    status = 0;
    body = '';
    destroyed = false;
    writeHead(status: number) {
      if (this.headersSent) throw new Error('ERR_HTTP_HEADERS_SENT');
      this.headersSent = true;
      this.status = status;
      return this;
    }
    end(body?: string) {
      if (this.writableEnded) throw new Error('write after end');
      this.headersSent = true;
      this.writableEnded = true;
      if (typeof body === 'string') this.body += body;
      return this;
    }
    destroy() {
      this.destroyed = true;
    }
  }

  it('sendJson is a no-op after the response already started (no ERR_HTTP_HEADERS_SENT)', async () => {
    const { sendJson } = await import('../src/plugins/webui/http-utils.ts');
    const res = new FakeRes();
    res.writeHead(200);          // 某个下载/二进制路由先写了头
    expect(() => sendJson(res as never, 404, { error: 'no route' })).not.toThrow();
    // 唯一副作用：把未收尾的响应关掉，避免连接悬挂
    expect(res.writableEnded).toBe(true);
    expect(res.destroyed).toBe(false);
  });

  it('sendJson still writes normally on a fresh response and is idempotent afterwards', async () => {
    const { sendJson } = await import('../src/plugins/webui/http-utils.ts');
    const res = new FakeRes();
    sendJson(res as never, 201, { ok: true });
    expect(res.status).toBe(201);
    expect(JSON.parse(res.body)).toEqual({ ok: true });
    expect(() => sendJson(res as never, 500, { error: 'late' })).not.toThrow();
    expect(JSON.parse(res.body)).toEqual({ ok: true });
  });
});
