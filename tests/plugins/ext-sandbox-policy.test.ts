import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Context,
  type LocalSandboxService,
  type ScopeKey,
  type UnifiedMessageEvent,
} from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import * as extSandbox from '../../plugins/ext-sandbox.ts';
import * as extWorkspace from '../../plugins/ext-workspace.ts';

const tempDirs: string[] = [];
const ADMIN_ID = 'admin-1';
const SANDBOX_URL = 'http://sandbox.internal:8080';
const SANDBOX_TOKEN = 'super-secret-token';

function makeDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-policy-'));
  tempDirs.push(dir);
  return dir;
}

function makeEvent(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
  const chatType = overrides.chatType ?? 'private';
  const scopeKey = chatType === 'group' ? 'qq:group:9001' : 'qq:private:u-1';
  return {
    platform: 'onebot',
    chatType,
    sessionId: chatType === 'group' ? 'group:9001' : 'private:u-1',
    groupId: chatType === 'group' ? '9001' : undefined,
    scopeKey: scopeKey as ScopeKey,
    senderId: overrides.senderId ?? (chatType === 'group' ? 'member-1' : 'u-1'),
    senderName: 'Tester',
    isAtBot: true,
    isReplyToBot: false,
    text: 'run',
    reply: async () => {},
    ...overrides,
  };
}

interface RouteRequest {
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
}

async function createSandboxEnv(config: Record<string, unknown> = {}, localSandbox?: LocalSandboxService) {
  const dataDir = makeDataDir();
  const ctx = new Context();
  const routes = new Map<string, (req: RouteRequest, res?: unknown) => unknown>();
  await ctx.plugin(pipelinePlugin, {});
  if (localSandbox) ctx.provide('localSandbox', localSandbox);
  ctx.provide('auth', {
    isAdmin: (event: UnifiedMessageEvent) => event.senderId === ADMIN_ID,
  } as never);
  ctx.provide('webui', {
    registerPage() { return () => {}; },
    registerRoute(
      _plugin: string,
      method: string,
      route: string,
      handler: (req: RouteRequest, res?: unknown) => unknown,
    ) {
      routes.set(`${method} ${route}`, handler);
      return () => {};
    },
    registerAction() { return () => {}; },
    registerAuthHook() { return () => {}; },
  } as never);
  const scope = await ctx.plugin(
    { name: extSandbox.name, inject: extSandbox.inject.required, apply: extSandbox.apply },
    { ...config, __dataDir: dataDir },
  );
  return { ctx, dataDir, routes, scope };
}

async function createWorkspaceEnv(config: Record<string, unknown> = {}) {
  const dataDir = makeDataDir();
  const ctx = new Context();
  const routes = new Map<string, (req: RouteRequest, res?: unknown) => unknown>();
  await ctx.plugin(pipelinePlugin, {});
  ctx.provide('auth', {
    isAdmin: (event: UnifiedMessageEvent) => event.senderId === ADMIN_ID,
  } as never);
  ctx.provide('webui', {
    registerPage() { return () => {}; },
    registerRoute(
      _plugin: string,
      method: string,
      route: string,
      handler: (req: RouteRequest, res?: unknown) => unknown,
    ) {
      routes.set(`${method} ${route}`, handler);
      return () => {};
    },
    registerAction() { return () => {}; },
    registerAuthHook() { return () => {}; },
  } as never);
  const scope = await ctx.plugin(
    { name: extWorkspace.name, inject: extWorkspace.inject.required, apply: extWorkspace.apply },
    { ...config, __dataDir: dataDir },
  );
  return { ctx, dataDir, routes, scope };
}

beforeEach(() => {
  vi.stubEnv('KENSHIO_SANDBOX_URL', SANDBOX_URL);
  vi.stubEnv('KENSHIO_SANDBOX_TOKEN', SANDBOX_TOKEN);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const SANDBOX_OK = {
  ok: true,
  exitCode: 0,
  timedOut: false,
  stdout: 'ok',
  stderr: '',
  changedFiles: [],
};

describe('ext-sandbox permission matrix and driver boundary', () => {
  it('exposes an effective admin/member matrix and only configured:true for sidecar status', async () => {
    const env = await createSandboxEnv({ allowPrivateUsers: true });
    const policy = env.routes.get('GET /policy')!({}) as Record<string, unknown>;
    expect(policy).toMatchObject({
      ok: true,
      enabled: true,
      policy: {
        admin: { group: true, private: true },
        member: { group: false, private: true },
      },
      sidecar: { configured: true },
      driver: 'sidecar-http',
      hostExecution: false,
    });
    const serialized = JSON.stringify(policy);
    expect(serialized).not.toContain(SANDBOX_URL);
    expect(serialized).not.toContain(SANDBOX_TOKEN);
    expect(serialized).not.toContain('sandbox.internal');
    await env.scope.dispose();
  });

  it('lets explicit structured member policy override legacy booleans and can deny admins', async () => {
    const env = await createSandboxEnv({
      allowPrivateUsers: true,
      allowMemberPrivate: false,
      allowAdminPrivate: false,
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const member = String(await env.ctx.pipeline.invokeTool(
      'sandbox_exec',
      { language: 'python', code: 'print(1)' },
      makeEvent({ chatType: 'private', senderId: 'member' }),
    ));
    expect(member).toContain('非管理员私聊默认不能执行');
    const admin = String(await env.ctx.pipeline.invokeTool(
      'sandbox_exec',
      { language: 'python', code: 'print(1)' },
      makeEvent({ chatType: 'private', senderId: ADMIN_ID }),
    ));
    expect(admin).toContain('权限矩阵关闭');
    expect(fetchMock).not.toHaveBeenCalled();
    await env.scope.dispose();
  });

  it('routes execution through an injectable SandboxDriver without falling back to host execution', async () => {
    const calls: extSandbox.SandboxDriverRequest[] = [];
    const driver: extSandbox.SandboxDriver = {
      id: 'remote-test-driver',
      async execute(request) {
        calls.push(request);
        return { ok: true, status: 200, payload: SANDBOX_OK };
      },
    };
    const env = await createSandboxEnv({ allowPrivateUsers: true, driver });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const output = String(await env.ctx.pipeline.invokeTool(
      'sandbox_exec',
      { language: 'bash', code: 'echo ok', timeoutSec: 12 },
      makeEvent({ chatType: 'private', senderId: 'u-1' }),
    ));
    expect(output).toContain('沙箱执行完成');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ language: 'bash', code: 'echo ok', timeoutSec: 12 });
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((env.routes.get('GET /policy')!({}) as {
      driver: string;
    }).driver).toBe('remote-test-driver');
    await env.scope.dispose();
  });

  it('routes auto mode to the injected local service and checks permissions first', async () => {
    vi.stubEnv('KENSHIO_SANDBOX_URL', '');
    vi.stubEnv('KENSHIO_SANDBOX_TOKEN', '');
    const execute = vi.fn<LocalSandboxService['execute']>().mockResolvedValue(SANDBOX_OK);
    const env = await createSandboxEnv({}, { available: async () => true, execute });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const args = { language: 'python', code: 'print("ok")' };
    const member = await env.ctx.pipeline.invokeTool('sandbox_exec', args, makeEvent());
    expect(member).toContain('非管理员私聊默认不能执行');
    expect(execute).not.toHaveBeenCalled();
    const admin = await env.ctx.pipeline.invokeTool('sandbox_exec', args, makeEvent({ senderId: ADMIN_ID }));
    expect(admin).toContain('沙箱执行完成');
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ...args, scopeHash: expect.stringMatching(/^[a-f0-9]+$/), signal: expect.any(AbortSignal),
    }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(env.routes.get('GET /policy')!({})).toMatchObject({ driver: 'local', hostExecution: false });
    await env.scope.dispose();
  });
});

describe('ext-workspace identity policy read API', () => {
  it('reports limits and policy without exposing dataDir, and enforces member denial', async () => {
    const env = await createWorkspaceEnv({
      allowMemberPrivate: false,
      maxFileKb: 123,
    });
    const policy = env.routes.get('GET /policy')!({}) as Record<string, unknown>;
    expect(policy).toMatchObject({
      ok: true,
      enabled: true,
      isolation: 'scopeKey',
      policy: {
        admin: { group: true, private: true },
        member: { group: true, private: false },
      },
      limits: { maxFileBytes: 123 * 1024 },
    });
    expect(JSON.stringify(policy)).not.toContain(env.dataDir);

    const member = String(await env.ctx.pipeline.invokeTool(
      'workspace_write',
      { path: 'note.md', content: 'secret' },
      makeEvent({ chatType: 'private', senderId: 'member' }),
    ));
    expect(member).toContain('普通成员的私聊工作区访问已被权限矩阵关闭');
    const admin = String(await env.ctx.pipeline.invokeTool(
      'workspace_write',
      { path: 'note.md', content: 'ok' },
      makeEvent({ chatType: 'private', senderId: ADMIN_ID }),
    ));
    expect(admin).toContain('已写入工作区');
    await env.scope.dispose();
  });
});
