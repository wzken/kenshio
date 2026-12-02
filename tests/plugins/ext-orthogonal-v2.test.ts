import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Context,
  type ScopeKey,
  type ToolCallContext,
  type ToolSpec,
  type UnifiedMessageEvent,
} from '../../src/contracts.ts';
import * as mcpPlugin from '../../plugins/ext-mcp-skills.ts';
import * as cronPlugin from '../../plugins/ext-cron/index.ts';
import * as qqActionsPlugin from '../../plugins/ext-qq-actions/index.ts';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

function event(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
  return {
    platform: 'onebot',
    chatType: 'group',
    sessionId: 'group:1',
    groupId: '1',
    senderId: '10001',
    senderName: 'admin',
    isAtBot: true,
    isReplyToBot: false,
    text: '/test',
    reply: async () => {},
    ...overrides,
  } as UnifiedMessageEvent;
}

const call = (): ToolCallContext => ({ event: event(), signal: new AbortController().signal });

function fakePipeline(tools: Map<string, ToolSpec>) {
  return {
    registerTool: vi.fn((spec: ToolSpec) => {
      tools.set(spec.name, spec);
      return () => tools.delete(spec.name);
    }),
    registerAdapter: vi.fn(() => () => {}),
    dispatch: vi.fn(async () => {}),
    sendMessage: vi.fn(async () => {}),
    invokeTool: vi.fn(async () => ''),
    callAdapterAction: vi.fn(async () => ({})),
    listTools: () => [...tools.values()].map((spec) => ({ spec })),
  };
}

function fakeWebui() {
  const routes = new Map<string, (req: any, res?: any) => unknown>();
  return {
    routes,
    registerPage: vi.fn(() => () => {}),
    registerRoute: vi.fn((_plugin: string, method: string, sub: string, handler: (req: any, res?: any) => unknown) => {
      routes.set(`${method.toUpperCase()} ${sub}`, handler);
      return () => routes.delete(`${method.toUpperCase()} ${sub}`);
    }),
  };
}

describe('PLUGIN-03 独立业务插件正交接入', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it('PLUGIN-03: MCP skills 仅 load_skill 常驻，远端工具按需挂载', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-m4-mcp-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const ctx = new Context();
    const tools = new Map<string, ToolSpec>();
    ctx.provide('pipeline', fakePipeline(tools) as never);
    ctx.provide('webui', fakeWebui() as never);
    await ctx.plugin({ name: mcpPlugin.name, inject: mcpPlugin.inject.required, apply: mcpPlugin.apply }, { __dataDir: dataDir, __skillsDir: path.join(dataDir, 'skills') });
    cleanups.push(() => ctx.root.fiber.dispose());

    expect(tools.has('load_skill')).toBe(true);
    const resident = [...tools.values()].filter((spec) => spec.resident === true);
    expect(resident.map((spec) => spec.name)).toEqual(['load_skill']);
  });

  it('PLUGIN-03: 知识库源码仅 registerTool，不写 atoms/links/core_blocks', () => {
    const source = fs.readFileSync(path.resolve('plugins/ext-knowledge-base.ts'), 'utf8');
    expect(source).toContain('registerTool');
    expect(source).not.toMatch(/resident\s*:\s*true/);
    expect(source).not.toMatch(/INSERT\s+INTO\s+(atoms|links|core_blocks)/i);
    expect(source).not.toContain('workingMemory');
  });

  it('PLUGIN-03: ext-cron 将到期任务作为标准 Impulse 投入 Actor 队列', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-m4-cron-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const ctx = new Context();
    const tools = new Map<string, ToolSpec>();
    const webui = fakeWebui();
    const submitted: Array<{ impulse: { kind: string; scopeKey: ScopeKey; text: string } }> = [];
    const actor = {
      submit: vi.fn(async (job: { id?: string; impulse: { kind: string; scopeKey: ScopeKey; text: string } }) => {
        submitted.push(job);
        return { ids: [job.id ?? 'job'], status: 'completed' as const, startedAt: NOW, finishedAt: NOW };
      }),
      flush: vi.fn(async () => {}),
      stop: vi.fn(() => 0),
      pending: vi.fn(() => 0),
      running: vi.fn(() => undefined),
    };
    ctx.provide('pipeline', fakePipeline(tools) as never);
    ctx.provide('webui', webui as never);
    ctx.provide('actor', actor as never);
    await ctx.plugin({ name: cronPlugin.name, inject: cronPlugin.inject.required, apply: cronPlugin.apply }, { __dataDir: dataDir, tickIntervalMs: 60_000 });
    cleanups.push(() => ctx.root.fiber.dispose());

    const schedule = tools.get('schedule_task')!;
    const output = String(await schedule.execute({
      payload: '该喝水了',
      name: '喝水提醒',
      runAt: NOW,
      action: 'message',
    }, call()));
    expect(output).toContain('已创建定时任务');

    const list = webui.routes.get('GET /jobs')!({}, {}) as { jobs: Array<{ id: string }> };
    const jobId = list.jobs[0]!.id;
    await webui.routes.get('POST /jobs/:id/run')!({ params: { id: jobId } }, {});

    expect(actor.submit).toHaveBeenCalledTimes(1);
    const impulse = submitted[0]!.impulse;
    expect(impulse.kind).toBe('scheduled');
    expect(impulse.scopeKey).toBe('qq:group:1');
    expect(impulse.text).toBe('该喝水了');
  });

  it('PLUGIN-03: ext-qq-actions 只经 PlatformManager.callRawAction 交互', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-m4-qq-actions-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const ctx = new Context();
    const tools = new Map<string, ToolSpec>();
    const pipeline = fakePipeline(tools);
    const platform = {
      callRawAction: vi.fn(async () => ({ user_id: 10001, nickname: 'Bot' })),
      listAdapters: () => [{ id: 'onebot', network: 'qq' }],
    };
    ctx.provide('pipeline', pipeline as never);
    ctx.provide('platform', platform as never);
    ctx.provide('auth', { isAdmin: () => true } as never);
    ctx.provide('webui', fakeWebui() as never);
    await ctx.plugin({ name: qqActionsPlugin.name, inject: qqActionsPlugin.inject.required, apply: qqActionsPlugin.apply }, { __dataDir: dataDir });
    cleanups.push(() => ctx.root.fiber.dispose());

    const status = tools.get('qq_status');
    expect(status).toBeTruthy();
    const result = await status!.execute({ action: 'get_login_info' }, call());
    expect(String(result)).toContain('10001');
    expect(platform.callRawAction).toHaveBeenCalledWith('onebot', 'get_login_info', expect.anything());
    expect(pipeline.callAdapterAction).not.toHaveBeenCalled();
  });
});
