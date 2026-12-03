import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Context,
  type ReplyContent,
  type ScopeKey,
  type UnifiedMessageEvent,
} from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import * as extSandbox from '../../plugins/ext-sandbox.ts';
import { scopeHashOf, workspaceDirOf } from '../../plugins/ext-workspace.ts';

const tempDirs: string[] = [];
const ADMIN_ID = 'admin-1';
const SANDBOX_URL = 'http://sandbox:8080';
const SANDBOX_TOKEN = 'test-token';

function makeDataDir(): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-sandbox-'));
  tempDirs.push(base);
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  return dataDir;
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

function makeEvent(opts: {
  chatType?: 'group' | 'private';
  platform?: string;
  senderId?: string;
  scopeKey?: string;
} = {}): UnifiedMessageEvent {
  const chatType = opts.chatType ?? 'private';
  const target = chatType === 'group' ? '9001' : 'u-1';
  return {
    platform: opts.platform ?? 'onebot',
    chatType,
    sessionId: `${chatType}:${target}`,
    groupId: chatType === 'group' ? target : undefined,
    scopeKey: (opts.scopeKey ?? `qq:${chatType}:${target}`) as ScopeKey,
    senderId: opts.senderId ?? (chatType === 'group' ? 'member-1' : 'u-1'),
    senderName: 'Tester',
    isAtBot: true,
    isReplyToBot: false,
    text: '帮我画图',
    reply: async () => {},
  } as UnifiedMessageEvent;
}

async function createEnv(config: Record<string, unknown> = {}) {
  const dataDir = makeDataDir();
  const ctx = new Context();
  await ctx.plugin(pipelinePlugin, {});
  ctx.provide('auth', {
    isAdmin: (event: UnifiedMessageEvent) => event.senderId === ADMIN_ID,
  } as never);
  await ctx.plugin(
    { name: extSandbox.name, inject: extSandbox.inject.required, apply: extSandbox.apply },
    { allowPrivateUsers: true, ...config, __dataDir: dataDir },
  );
  const pipeline = ctx.get('pipeline') as unknown as {
    listTools(): Array<{ name: string; plugin: string; spec: { resident?: boolean; triggers?: string[] } }>;
    invokeTool(name: string, args: unknown, event?: UnifiedMessageEvent): Promise<string | ReplyContent>;
    runTool(
      name: string,
      args: unknown,
      event: UnifiedMessageEvent,
      signal?: AbortSignal,
    ): Promise<string | ReplyContent>;
  };
  return { ctx, dataDir, pipeline };
}

function mockFetch(payload: unknown, status = 200): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

const OK_PAYLOAD = {
  ok: true,
  exitCode: 0,
  timedOut: false,
  stdout: '图表已生成',
  stderr: '',
  changedFiles: [{ path: 'chart.png', size: 2048 }],
};

type RichReply = Exclude<ReplyContent, string>;

function expectReply(value: string | ReplyContent): RichReply {
  expect(typeof value).toBe('object');
  return value as RichReply;
}

describe('ext-sandbox 隔离沙箱插件', () => {
  it('SANDBOX-01: 元数据/配置项正确，sandbox_exec 非常驻且 triggers 完整', async () => {
    expect(extSandbox.name).toBe('ext-sandbox');
    expect(extSandbox.inject).toEqual({ required: ['pipeline'], optional: ['webui', 'localSandbox'] });
    expect(extSandbox.schema.fields.enabled.default).toBe(true);
    expect(extSandbox.schema.fields.driverMode.default).toBe('auto');
    expect(extSandbox.schema.fields.allowGroupUsers.default).toBe(false);
    expect(extSandbox.schema.fields.allowPrivateUsers.default).toBe(false);
    expect(extSandbox.schema.fields.defaultTimeoutSec.default).toBe(30);
    expect(extSandbox.schema.fields.maxFileSizeMb.default).toBe(20);

    const { ctx, pipeline } = await createEnv();
    const tools = pipeline.listTools().filter((tool) => tool.plugin === 'ext-sandbox');
    expect(tools.map((tool) => tool.name)).toEqual(['sandbox_exec']);
    expect(tools[0]!.spec.resident).toBe(false);
    expect(tools[0]!.spec.triggers).toEqual([
      '画图', '图表', 'python', '运行代码', '分析表格', '生成pdf', '生成excel', '沙箱', '脚本',
    ]);
    await ctx.root.fiber.dispose();
  });

  it('SANDBOX-01: 群聊普通成员默认被拒、管理员放行、allowGroupUsers 可放开', async () => {
    const { ctx, pipeline } = await createEnv();
    const fetchMock = mockFetch(OK_PAYLOAD);
    const denied = String(await pipeline.invokeTool('sandbox_exec', { language: 'python', code: 'print(1)' }, makeEvent({ chatType: 'group' })));
    expect(denied).toContain('群聊普通成员默认不能执行沙箱代码');
    expect(fetchMock).not.toHaveBeenCalled();
    await ctx.root.fiber.dispose();

    const adminEnv = await createEnv();
    mockFetch(OK_PAYLOAD);
    const admin = String(await adminEnv.pipeline.invokeTool(
      'sandbox_exec',
      { language: 'python', code: 'print(1)' },
      makeEvent({ chatType: 'group', senderId: ADMIN_ID }),
    ));
    expect(admin).toContain('沙箱执行完成');
    await adminEnv.ctx.root.fiber.dispose();

    const openEnv = await createEnv({ allowGroupUsers: true });
    mockFetch(OK_PAYLOAD);
    const allowed = String(await openEnv.pipeline.invokeTool(
      'sandbox_exec',
      { language: 'python', code: 'print(1)' },
      makeEvent({ chatType: 'group', senderId: 'member-1' }),
    ));
    expect(allowed).toContain('沙箱执行完成');
    await openEnv.ctx.root.fiber.dispose();
  });

  it('SANDBOX-01: 非管理员私聊默认被拒、allowPrivateUsers 开启后放行', async () => {
    const closed = await createEnv({ allowPrivateUsers: false });
    const fetchMock = mockFetch(OK_PAYLOAD);
    const denied = String(await closed.pipeline.invokeTool(
      'sandbox_exec',
      { language: 'python', code: 'print(1)' },
      makeEvent({ chatType: 'private', senderId: 'stranger' }),
    ));
    expect(denied).toContain('非管理员私聊默认不能执行沙箱代码');
    expect(denied).toContain('允许非管理员私聊调用');
    expect(fetchMock).not.toHaveBeenCalled();
    await closed.ctx.root.fiber.dispose();

    const opened = await createEnv({ allowPrivateUsers: true });
    mockFetch(OK_PAYLOAD);
    const allowed = String(await opened.pipeline.invokeTool(
      'sandbox_exec',
      { language: 'python', code: 'print(1)' },
      makeEvent({ chatType: 'private', senderId: 'stranger' }),
    ));
    expect(allowed).toContain('沙箱执行完成');
    await opened.ctx.root.fiber.dispose();
  });

  it('SANDBOX-01: 沙箱 URL/TOKEN 未配置或网络失败时优雅降级不崩溃', async () => {
    vi.stubEnv('KENSHIO_SANDBOX_URL', '');
    const { ctx, pipeline } = await createEnv();
    const fetchMock = mockFetch(OK_PAYLOAD);
    const missing = String(await pipeline.invokeTool('sandbox_exec', { language: 'python', code: 'print(1)' }, makeEvent()));
    expect(missing).toContain('内置沙箱不可用');
    expect(fetchMock).not.toHaveBeenCalled();
    await ctx.root.fiber.dispose();

    vi.stubEnv('KENSHIO_SANDBOX_URL', SANDBOX_URL);
    const offlineEnv = await createEnv();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
    const offline = String(await offlineEnv.pipeline.invokeTool('sandbox_exec', { language: 'python', code: 'print(1)' }, makeEvent()));
    expect(offline).toContain('独立沙箱暂时无法连接');
    await offlineEnv.ctx.root.fiber.dispose();
  });

  it('SANDBOX-01: 正常执行返回 stdout、changedFiles 与鉴权/scopeHash', async () => {
    const { ctx, pipeline } = await createEnv();
    const fetchMock = mockFetch({ ...OK_PAYLOAD, stdout: `图表已生成\n${'x'.repeat(10_000)}` });
    const text = String(await pipeline.invokeTool(
      'sandbox_exec',
      { language: 'python', code: 'print(1)', timeoutSec: 999 },
      makeEvent(),
    ));
    expect(text).toContain('沙箱执行完成');
    expect(text).toContain('图表已生成');
    expect(text).toContain('chart.png');
    expect(text).toContain('输出已截断');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://sandbox:8080/exec');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-token');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.scopeHash).toBe(scopeHashOf('qq:private:u-1'));
    expect(body.timeoutSec).toBe(60);
    await ctx.root.fiber.dispose();
  });

  it('SANDBOX-01: sendFiles 的 ../ 穿越被拦截，合法文件触发文件/图片投递', async () => {
    const { ctx, dataDir, pipeline } = await createEnv();
    const scopeKey = 'qq:private:u-1';
    const workspaceDir = workspaceDirOf(dataDir, scopeKey);
    fs.mkdirSync(path.join(workspaceDir, 'out'), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'out', 'chart.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    fs.writeFileSync(path.join(workspaceDir, 'out', 'report.xlsx'), 'xlsx');
    fs.writeFileSync(path.join(dataDir, 'secret.txt'), 'HOST SECRET');
    fs.symlinkSync(path.join(dataDir, 'secret.txt'), path.join(workspaceDir, 'out', 'link.png'));

    mockFetch(OK_PAYLOAD);
    const result = expectReply(await pipeline.invokeTool(
      'sandbox_exec',
      {
        language: 'python',
        code: 'print(1)',
        sendFiles: ['../secret.txt', 'out/link.png', 'out/chart.png', 'out/report.xlsx', 'out/missing.pdf'],
      },
      makeEvent({ chatType: 'private', senderId: 'u-1' }),
    ));
    expect(result.images).toEqual([path.join(workspaceDir, 'out', 'chart.png')]);
    expect(result.files).toEqual([{ file: path.join(workspaceDir, 'out', 'report.xlsx'), name: 'report.xlsx' }]);
    const text = String(result.text);
    expect(text).toContain('已跳过 ../secret.txt');
    expect(text).toContain('已跳过 out/link.png');
    expect(text).toContain('已跳过 out/missing.pdf');
    expect(text).toContain('已发送文件：chart.png、report.xlsx');
    await ctx.root.fiber.dispose();
  });

  it('SANDBOX-01: 超过 maxFileSizeMb 的产物不投递', async () => {
    const { ctx, dataDir, pipeline } = await createEnv({ maxFileSizeMb: 1 });
    const scopeKey = 'qq:private:u-1';
    const workspaceDir = workspaceDirOf(dataDir, scopeKey);
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'big.bin'), Buffer.alloc(2 * 1024 * 1024, 1));

    mockFetch(OK_PAYLOAD);
    const text = String(await pipeline.invokeTool(
      'sandbox_exec',
      { language: 'python', code: 'print(1)', sendFiles: ['big.bin'] },
      makeEvent({ chatType: 'private', senderId: 'u-1' }),
    ));
    expect(text).toContain('超过单文件上限');
    expect(text).toContain('已发送文件：（无）');
    await ctx.root.fiber.dispose();
  });

  it('SANDBOX-02: 调用方 signal 会透传到在途 fetch 并中止请求', async () => {
    const { ctx, pipeline } = await createEnv();
    let requestSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      requestSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        requestSignal?.addEventListener(
          'abort',
          () => reject(requestSignal?.reason instanceof Error ? requestSignal.reason : new Error('aborted')),
          { once: true },
        );
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    const pending = pipeline.runTool(
      'sandbox_exec',
      { language: 'python', code: 'print(1)' },
      makeEvent(),
      controller.signal,
    );
    await vi.waitFor(() => expect(requestSignal).toBeDefined());
    controller.abort(new Error('user stopped'));

    await expect(pending).rejects.toThrow(/取消|abort|stopped/i);
    expect(requestSignal?.aborted).toBe(true);
    await ctx.root.fiber.dispose();
  });

  it('SANDBOX-02: WebChat 的 webp 图片使用 image/webp 内联', async () => {
    const { ctx, dataDir, pipeline } = await createEnv();
    const scopeKey = 'qq:private:u-1';
    const workspaceDir = workspaceDirOf(dataDir, scopeKey);
    const bytes = Buffer.from('524946460400000057454250', 'hex');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'reaction.webp'), bytes);

    mockFetch(OK_PAYLOAD);
    const result = expectReply(await pipeline.invokeTool(
      'sandbox_exec',
      { language: 'python', code: 'print(1)', sendFiles: ['reaction.webp'] },
      makeEvent({ platform: 'webchat' }),
    ));
    expect(result.images).toEqual([`data:image/webp;base64,${bytes.toString('base64')}`]);
    await ctx.root.fiber.dispose();
  });

  it('SANDBOX-02: collectOutboundFiles 使用插件配置的 maxDepth', async () => {
    const { ctx, dataDir, pipeline } = await createEnv({ maxDepth: 1 });
    const scopeKey = 'qq:private:u-1';
    const workspaceDir = workspaceDirOf(dataDir, scopeKey);
    fs.mkdirSync(path.join(workspaceDir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'nested', 'chart.png'), Buffer.from('89504e470d0a1a0a', 'hex'));

    mockFetch(OK_PAYLOAD);
    const result = String(await pipeline.invokeTool(
      'sandbox_exec',
      { language: 'python', code: 'print(1)', sendFiles: ['nested/chart.png'] },
      makeEvent(),
    ));
    expect(result).toContain('已跳过 nested/chart.png');
    expect(result).toContain('已发送文件：（无）');
    await ctx.root.fiber.dispose();
  });

  it('SANDBOX-03: 内置沙盒错误区分并发繁忙、内存超限、工作区限额与不可用原因', async () => {
    vi.stubEnv('KENSHIO_SANDBOX_URL', '');
    vi.stubEnv('KENSHIO_SANDBOX_TOKEN', '');
    const cases: Array<{ err: Error; reason?: string; expected: string }> = [
      { err: new Error('local sandbox busy'), expected: '内置沙箱正忙' },
      { err: new Error('local sandbox process group exceeded its memory budget'), expected: '内存上限' },
      { err: new Error('workspace byte limit exceeded'), expected: '工作区超出容量' },
      { err: new Error('isolated local sandbox unavailable'), reason: '宿主机内核未启用 Landlock', expected: 'Landlock' },
    ];
    for (const item of cases) {
      const dataDir = makeDataDir();
      const ctx = new Context();
      await ctx.plugin(pipelinePlugin, {});
      ctx.provide('auth', { isAdmin: () => true } as never);
      ctx.provide('localSandbox', {
        available: async () => false,
        unavailableReason: () => item.reason,
        execute: async () => { throw item.err; },
      });
      await ctx.plugin(
        { name: extSandbox.name, inject: extSandbox.inject.required, apply: extSandbox.apply },
        { allowPrivateUsers: true, __dataDir: dataDir },
      );
      const pipeline = ctx.get('pipeline') as unknown as {
        invokeTool(name: string, args: unknown, event?: UnifiedMessageEvent): Promise<string | ReplyContent>;
      };
      const out = String(await pipeline.invokeTool('sandbox_exec', { language: 'python', code: 'print(1)' }, makeEvent({ senderId: ADMIN_ID })));
      expect(out).toContain(item.expected);
      await ctx.root.fiber.dispose();
    }
  });
});
