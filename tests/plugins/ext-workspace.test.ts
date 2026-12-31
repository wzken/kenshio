import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  Context,
  type ReplyContent,
  type ScopeKey,
  type UnifiedMessageEvent,
  type WebuiService,
} from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import * as extWorkspace from '../../plugins/ext-workspace.ts';
import { workspaceDirOf } from '../../plugins/ext-workspace.ts';

const tempDirs: string[] = [];
function makeDataDir(): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-workspace-'));
  tempDirs.push(base);
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  return dataDir;
}

afterAll(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeEvent(scopeKey: string, text = 'hi'): UnifiedMessageEvent {
  const [network, chatType, ...rest] = scopeKey.split(':');
  return {
    platform: network === 'web' ? 'webchat' : 'onebot',
    chatType: chatType === 'private' ? 'private' : 'group',
    sessionId: `${chatType}:${rest.join(':')}`,
    groupId: chatType === 'group' ? rest.join(':') : undefined,
    scopeKey: scopeKey as ScopeKey,
    senderId: 'u-1',
    senderName: 'Tester',
    isAtBot: true,
    isReplyToBot: false,
    text,
    reply: async () => {},
  } as UnifiedMessageEvent;
}

async function createEnv(config: Record<string, unknown> = {}) {
  const dataDir = makeDataDir();
  const ctx = new Context();
  await ctx.plugin(pipelinePlugin, {});
  await ctx.plugin(
    { name: extWorkspace.name, inject: extWorkspace.inject.required, apply: extWorkspace.apply },
    { ...config, __dataDir: dataDir },
  );
  const pipeline = ctx.get('pipeline') as unknown as {
    listTools(): Array<{ name: string; plugin: string; spec: { resident?: boolean; triggers?: string[] } }>;
    invokeTool(name: string, args: unknown, event?: UnifiedMessageEvent): Promise<string | ReplyContent>;
  };
  return { ctx, dataDir, pipeline };
}

describe('ext-workspace 会话工作区沙箱', () => {
  it('Studio 精确授权、限制预览与下载，拒绝跨会话、链接和超限读取', async () => {
    const dataDir = makeDataDir();
    const scope = 'qq:group:123:abc';
    const root = workspaceDirOf(dataDir, scope);
    const other = workspaceDirOf(dataDir, 'qq:group:123');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'secret.txt'), 'private');
    fs.symlinkSync(other, path.join(root, 'outside'));
    fs.linkSync(path.join(other, 'secret.txt'), path.join(root, 'secret.txt'));
    fs.writeFileSync(path.join(root, 'page.html'), '<script>test</script>');
    fs.writeFileSync(path.join(root, 'big.txt'), 'a'.repeat(66000));
    fs.writeFileSync(path.join(root, 'huge.txt'), 'b'.repeat(80000));
    const ctx = new Context();
    let browse!: Parameters<WebuiService['registerRoute']>[3];
    let disabled = false;
    ctx.provide('webui', {
      isAuthDisabled: () => disabled,
      registerPage(page) { expect(page.view).toBe('workspace'); return () => {}; },
      registerRoute(_owner, method, route, handler) {
        if (method === 'POST' && route === '/browse') browse = handler;
        return () => {};
      },
    } satisfies Partial<WebuiService> as WebuiService);
    await ctx.plugin(pipelinePlugin, {});
    await ctx.plugin(extWorkspace, { __dataDir: dataDir, studioScopes: [scope, 'qq:group:*', 'qq:private:1'], allowAdminPrivate: false, maxFileKb: 70, retentionDays: 14 });
    try {
      const call = (action: string, file?: string, key = scope) => {
        let status = 0;
        let data = '';
        let type: unknown;
        browse({ body: { action, scope: key, path: file } }, {
          writeHead(code, headers) { status = code; type = headers?.['Content-Type']; expect(headers?.['Cache-Control']).toBe('no-store'); },
          end(chunk) { data = String(chunk); },
        });
        return { status, data: type === 'application/octet-stream' ? data : JSON.parse(data) as unknown, type };
      };
      expect(call('scopes').data).toMatchObject({ scopes: [scope], retentionDays: 14 });
      expect(call('list', '', 'qq:group:123').status).toBe(403);
      const list = call('list');
      expect(list.data).toMatchObject({ usage: { files: 4 } });
      expect(JSON.stringify(list)).not.toContain('secret');
      expect(call('preview', 'big.txt').data).toMatchObject({ truncated: true });
      expect(call('preview', 'page.html').data).toMatchObject({ text: '<script>test</script>' });
      expect(call('download', 'page.html')).toMatchObject({ status: 200, type: 'application/octet-stream', data: '<script>test</script>' });
      for (const file of ['../secret.txt', 'outside/secret.txt', 'secret.txt', 'huge.txt', '.private']) expect(call('download', file).status).toBe(404);
      disabled = true;
      expect(call('scopes').status).toBe(403);
    } finally { await ctx.root.fiber.dispose(); }
  });

  it('WORKSPACE-01: 满足插件元数据，且 5 个工具默认非常驻（不进 System Prompt 稳态前缀）', async () => {
    expect(extWorkspace.name).toBe('ext-workspace');
    expect(extWorkspace.inject).toEqual({ required: ['pipeline'], optional: ['storage', 'webui'] });
    expect(extWorkspace.schema.fields.maxFileKb.default).toBe(2048);

    const { ctx, pipeline } = await createEnv();
    const tools = pipeline.listTools().filter((tool) => tool.plugin === 'ext-workspace');
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'present_artifact',
      'workspace_list',
      'workspace_read',
      'workspace_send_file',
      'workspace_write',
    ]);
    for (const tool of tools) {
      expect(tool.spec.resident ?? false).toBe(false);
      expect(tool.spec.triggers?.length ?? 0).toBeGreaterThan(0);
    }
    await ctx.root.fiber.dispose();
  });

  it('WORKSPACE-01: 写入/读取/列表/发送形成闭环，且不同 scopeKey 物理隔离', async () => {
    const { ctx, dataDir, pipeline } = await createEnv();
    const scopeA = 'qq:group:1001';
    const scopeB = 'qq:group:2002';
    const eventA = makeEvent(scopeA);
    const eventB = makeEvent(scopeB);

    const written = await pipeline.invokeTool('workspace_write', { path: 'notes/todo.md', content: '买牛奶' }, eventA);
    expect(String(written)).toContain('notes/todo.md');

    expect(await pipeline.invokeTool('workspace_read', { path: 'notes/todo.md' }, eventA)).toBe('买牛奶');
    expect(String(await pipeline.invokeTool('workspace_list', {}, eventA))).toContain('notes/todo.md');

    // 跨会话隔离：B 读不到 A 的文件，目录哈希也不同。
    expect(String(await pipeline.invokeTool('workspace_read', { path: 'notes/todo.md' }, eventB))).toContain('文件不存在');
    expect(String(await pipeline.invokeTool('workspace_list', {}, eventB))).toContain('为空');
    const dirA = extWorkspace.workspaceDirOf(dataDir, scopeA);
    const dirB = extWorkspace.workspaceDirOf(dataDir, scopeB);
    expect(dirA).not.toBe(dirB);
    expect(fs.existsSync(path.join(dirA, 'notes', 'todo.md'))).toBe(true);
    expect(fs.existsSync(dirB)).toBe(false);

    const sent = await pipeline.invokeTool('workspace_send_file', { path: 'notes/todo.md', name: '待办.md' }, eventA);
    expect(typeof sent).toBe('object');
    const content = sent as ReplyContent & { files?: Array<{ file: string; name?: string }> };
    expect(content.files).toEqual([{ file: path.join(dirA, 'notes', 'todo.md'), name: '待办.md' }]);
    await ctx.root.fiber.dispose();
  });

  it('WORKSPACE-01: 拒绝路径穿越 / 绝对路径 / 隐藏段 / 反斜杠，且不会在根外落盘', async () => {
    const { ctx, dataDir, pipeline } = await createEnv();
    const event = makeEvent('qq:group:3003');
    const outside = path.join(dataDir, 'evil.txt');
    const hostile = [
      '../evil.txt',
      '../../etc/passwd',
      '/etc/passwd',
      'a/../../evil.txt',
      'a\\..\\evil.txt',
      '.hidden/secret.txt',
      '',
    ];
    for (const hostilePath of hostile) {
      const result = await pipeline.invokeTool('workspace_write', { path: hostilePath, content: 'x' }, event);
      expect(String(result), hostilePath).toMatch(/非法文件路径|路径越出/);
    }
    expect(fs.existsSync(outside)).toBe(false);
    await ctx.root.fiber.dispose();
  });

  it('WORKSPACE-01: 拒绝通过符号链接逃逸读/写（链接目标在 workdir 之外）', async () => {
    const { ctx, dataDir, pipeline } = await createEnv();
    const scope = 'qq:group:4004';
    const event = makeEvent(scope);
    const workspaceDir = extWorkspace.workspaceDirOf(dataDir, scope);
    fs.mkdirSync(workspaceDir, { recursive: true });
    const outsideFile = path.join(dataDir, 'outside-secret.txt');
    fs.writeFileSync(outsideFile, 'HOST SECRET', 'utf8');
    fs.symlinkSync(outsideFile, path.join(workspaceDir, 'link.md'));

    const read = await pipeline.invokeTool('workspace_read', { path: 'link.md' }, event);
    expect(String(read)).toMatch(/符号链接/);
    const write = await pipeline.invokeTool('workspace_write', { path: 'link.md', content: 'pwned' }, event);
    expect(String(write)).toMatch(/符号链接/);
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('HOST SECRET');
    await ctx.root.fiber.dispose();
  });

  it('WORKSPACE-01: 配额生效：单文件上限、文件数上限与目录深度上限', async () => {
    const { ctx, pipeline } = await createEnv({ maxFileKb: 1, maxFiles: 2, maxDepth: 2 });
    const event = makeEvent('qq:group:5005');
    const tooBig = 'a'.repeat(2048);
    expect(String(await pipeline.invokeTool('workspace_write', { path: 'big.txt', content: tooBig }, event))).toMatch(/文件过大/);

    expect(String(await pipeline.invokeTool('workspace_write', { path: 'a.txt', content: '1' }, event))).toContain('已写入');
    expect(String(await pipeline.invokeTool('workspace_write', { path: 'b.txt', content: '2' }, event))).toContain('已写入');
    expect(String(await pipeline.invokeTool('workspace_write', { path: 'c.txt', content: '3' }, event))).toMatch(/文件数已达上限/);

    // 覆盖已有文件不占新名额。
    expect(String(await pipeline.invokeTool('workspace_write', { path: 'a.txt', content: '11' }, event))).toContain('已写入');
    // 目录深度 > maxDepth 被拒。
    expect(String(await pipeline.invokeTool('workspace_write', { path: 'x/y/z.txt', content: '3' }, event))).toMatch(/非法文件路径/);
    await ctx.root.fiber.dispose();
  });

  it('WORKSPACE-02: 消息附件安全落到 inbox/，并给模型相对路径提示', async () => {
    const { ctx, dataDir } = await createEnv();
    const scopeKey = 'qq:group:3003';
    const event = makeEvent(scopeKey, '帮我分析一下这个表格');
    event.files = [
      { name: '../../销售明细.csv', mime: 'text/csv', data: new TextEncoder().encode('月份,金额\n1,100\n') },
      { name: 'evil.exe', mime: 'application/octet-stream', data: new Uint8Array([1, 2, 3]) },
    ];

    await ctx.pipeline.runGuards(event);

    const root = workspaceDirOf(dataDir, scopeKey);
    const saved = path.join(root, 'inbox', '销售明细.csv');
    expect(fs.existsSync(saved)).toBe(true);
    expect(fs.readFileSync(saved, 'utf8')).toContain('月份,金额');
    expect(fs.existsSync(path.join(root, 'inbox', 'evil.exe'))).toBe(false);
    expect(event.text).toContain('inbox/销售明细.csv');
    expect(event.text).toContain('workspace_read');
    await ctx.root.fiber.dispose();
  });

  it('WORKSPACE-02: 同名入站附件自动改名且不覆盖，提示写入本轮上下文槽位', async () => {
    const { ctx, dataDir } = await createEnv();
    const scopeKey = 'qq:group:3004';
    const event = makeEvent(scopeKey, '对比两份报告');
    event.files = [
      { name: 'report.csv', data: new TextEncoder().encode('version,one\n') },
      { name: 'report.csv', data: new TextEncoder().encode('version,two\n') },
    ];

    await ctx.pipeline.runGuards(event);
    const slots: Record<string, string> = {};
    ctx.emit('bot/prepare-context', { event, contextSlots: slots } as never);

    const inbox = path.join(workspaceDirOf(dataDir, scopeKey), 'inbox');
    expect(fs.readFileSync(path.join(inbox, 'report.csv'), 'utf8')).toBe('version,one\n');
    expect(fs.readFileSync(path.join(inbox, 'report-1.csv'), 'utf8')).toBe('version,two\n');
    expect(slots['workspace-inbox']).toContain('inbox/report.csv');
    expect(slots['workspace-inbox']).toContain('inbox/report-1.csv');
    await ctx.root.fiber.dispose();
  });

  it('WORKSPACE-03: 入站附件超过单文件 20MB 时跳过，不阻塞消息主链', async () => {
    const { ctx, dataDir } = await createEnv();
    const scopeKey = 'qq:group:4004';
    const event = makeEvent(scopeKey, '看这个大文件');
    event.files = [{ name: 'big.csv', data: new Uint8Array(20 * 1024 * 1024 + 1) }];

    await ctx.pipeline.runGuards(event);
    expect(fs.existsSync(path.join(workspaceDirOf(dataDir, scopeKey), 'inbox', 'big.csv'))).toBe(false);
    expect(event.text).not.toContain('inbox/big.csv');
    await ctx.root.fiber.dispose();
  });
});
