import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type PipelineRequest, type ReplyContent, type UnifiedMessageEvent } from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import {
  bindSlashArgs,
  ToolDeniedError,
  ToolRegistry,
  ToolTimeoutError,
  type RegisteredToolEntry,
} from '../../src/engine/tool-registry.ts';
import { runToolPostHooks, runToolPreHooks } from '../../src/engine/tool-interception.ts';
import {
  clampToolResult,
  formatToolResultForLlm,
  HookTimeoutError,
  withTimeout,
} from '../../src/engine/reply-format.ts';
import { installControlTools, trackTurns, TurnControl } from '../../src/engine/pipeline-control.ts';

/**
 * v2.1.11：从 `src/engine/pipeline-compat/**` 扶正到 `src/engine/**` 的活模块回归。
 *
 * 覆盖点：
 * - 工具注册表的冲突改名 / scope / adminOnly / policy / 拦截链语义原样保留；
 * - `tools/pre-execute` / `tools/post-execute` 事件桥（deny / ask / block）；
 * - 超时、工具结果格式化等纯函数；
 * - 显式回合规则（首个写入者锁定 + halt）与 0-token 控制面；
 * - `/stop` 的归属校验（TurnControl + turn/started、turn/completed 桥接）。
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function event(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
  return {
    platform: 'onebot',
    chatType: 'group',
    sessionId: 'group:1',
    groupId: '1',
    senderId: 'u1',
    senderName: 'Alice',
    isAtBot: true,
    isReplyToBot: false,
    text: '你好',
    reply: async () => {},
    ...overrides,
  };
}

function request(overrides: Partial<PipelineRequest> = {}): PipelineRequest {
  return {
    event: event(),
    decision: { decidedBy: {} },
    contextSlots: {},
    tools: [],
    history: [],
    ...overrides,
  };
}

describe('PIPE-V2111 工具注册表（扶正后语义不变）', () => {
  it('PIPE-V2111: 同名/同斜杠冲突改名与 policy 收紧保持一致', () => {
    const registry = new ToolRegistry();
    const first = registry.register('a', {
      name: 'demo',
      slashCommand: 'demo',
      scope: 'all',
      description: '第一个',
      parameters: { type: 'object', properties: {} },
      async execute() { return 'first'; },
    });
    const second = registry.register('b', {
      name: 'demo',
      slashCommand: 'demo',
      scope: 'all',
      description: '第二个',
      parameters: { type: 'object', properties: {} },
      async execute() { return 'second'; },
    });

    expect(first.entry.exposedName).toBe('demo');
    expect(first.entry.defaultSlash).toBe('demo');
    expect(second.entry.exposedName).toBe('b__demo');
    expect(second.entry.defaultSlash).toBe('b.demo');
    expect(registry.findByName('b.demo')).toBeUndefined();
    expect(registry.findBySlash('b.demo')?.entry.exposedName).toBe('b__demo');

    registry.setPolicy('b__demo', { enabled: false });
    expect(registry.findByName('b__demo')?.enabled).toBe(false);
    expect(registry.findBySlash('b.demo')).toBeUndefined();
    expect(registry.listTools().find((tool) => tool.name === 'b__demo')?.policy?.enabled).toBe(false);

    registry.setPolicy('b__demo', null);
    expect(registry.findByName('b__demo')?.enabled).toBe(true);
  });

  it('PIPE-V2111: selectForRequest 保留 scope / adminOnly / triggers / resident / allowedTools 判定', () => {
    const registry = new ToolRegistry();
    registry.register('p', {
      name: 'group_only', triggers: ['关键词'], scope: 'group',
      description: '仅群', parameters: { type: 'object', properties: {} },
      async execute() { return ''; },
    });
    registry.register('p', {
      name: 'private_only', triggers: ['关键词'], scope: 'private',
      description: '仅私聊', parameters: { type: 'object', properties: {} },
      async execute() { return ''; },
    });
    registry.register('p', {
      name: 'admin_tool', triggers: ['关键词'], scope: 'all', adminOnly: true,
      description: '仅管理员', parameters: { type: 'object', properties: {} },
      async execute() { return ''; },
    });
    registry.register('p', {
      name: 'resident_tool', resident: true, scope: 'all',
      description: '常驻', parameters: { type: 'object', properties: {} },
      async execute() { return ''; },
    });

    const groupSelected = registry.selectForRequest(event({ text: '关键词' }), { decidedBy: {} }, false);
    expect(groupSelected.tools.map((tool) => tool.name)).toEqual(['group_only', 'resident_tool']);
    expect(groupSelected.droppedTools).toBe(2);

    const adminPrivate = registry.selectForRequest(
      event({ chatType: 'private', groupId: undefined, text: '关键词' }),
      { decidedBy: {} },
      true,
    );
    expect(adminPrivate.tools.map((tool) => tool.name)).toEqual(['admin_tool', 'private_only', 'resident_tool']);

    const whitelisted = registry.selectForRequest(
      event({ text: '关键词' }),
      { decidedBy: {}, allowedTools: ['admin_tool'] },
      true,
    );
    expect(whitelisted.tools.map((tool) => tool.name)).toEqual(['admin_tool']);
  });

  it('P2.2: resident+adminOnly 工具对同 scope 的管理员/非管理员声明一致，并按 code-unit 排序', () => {
    const registry = new ToolRegistry();
    registry.register('p', {
      name: 'memory_supersede', resident: true, adminOnly: true, scope: 'all',
      description: '更替记忆', parameters: { type: 'object', properties: {} },
      async execute() { return ''; },
    });
    registry.register('p', {
      name: 'load_skill', resident: true, scope: 'all',
      description: '加载技能', parameters: { type: 'object', properties: {} },
      async execute() { return ''; },
    });

    const asMember = registry.selectForRequest(event({ text: '' }), { decidedBy: {} }, false);
    const asAdmin = registry.selectForRequest(event({ text: '' }), { decidedBy: {} }, true);
    expect(asMember.tools.map((tool) => tool.name)).toEqual(['load_skill', 'memory_supersede']);
    expect(asAdmin.tools.map((tool) => tool.name)).toEqual(['load_skill', 'memory_supersede']);
  });

  it('exposes residency from the active policy without mutating the registered tool', () => {
    const registry = new ToolRegistry();
    const tool = {
      name: 'lookup', description: 'Lookup', parameters: { type: 'object' as const, properties: {} },
      resident: true, async execute() { return ''; },
    };
    registry.register('p', tool);
    registry.setPolicy('lookup', { resident: false, triggers: ['lookup'] });
    expect(registry.selectForRequest(event({ text: 'lookup' }), { decidedBy: {} }, false).tools)
      .toMatchObject([{ name: 'lookup', resident: false }]);
    expect(tool.resident).toBe(true);
  });

  it('PIPE-V2111: executeView 的前置 deny / 后置 block 与超时语义保持不变', async () => {
    const denied = new ToolRegistry({
      pre: async (): Promise<{ deny?: string }> => ({ deny: '策略拒绝' }),
    });
    const denyReg = denied.register('p', {
      name: 'blocked', description: '被拦', parameters: { type: 'object', properties: {} },
      async execute() { return 'should-not-run'; },
    });
    const denyView = denied.resolveView(denyReg.entry);
    await expect(denied.executeView(denyView, {})).rejects.toBeInstanceOf(ToolDeniedError);

    const blocked = new ToolRegistry({
      post: async (): Promise<{ block?: string }> => ({ block: '结果被替换' }),
    });
    const blockReg = blocked.register('p', {
      name: 'rewritten', description: '被改写', parameters: { type: 'object', properties: {} },
      async execute() { return '原始结果'; },
    });
    await expect(blocked.executeView(blocked.resolveView(blockReg.entry), {})).resolves.toBe(
      '结果被替换',
    );

    const slow = new ToolRegistry({}, { cleanupGraceMs: 0 });
    const slowReg = slow.register('p', {
      name: 'slow', description: '慢', timeoutMs: 10, parameters: { type: 'object', properties: {} },
      execute: () => new Promise((resolve) => setTimeout(() => resolve('晚到'), 200)),
    });
    await expect(slow.executeView(slow.resolveView(slowReg.entry), {})).rejects.toBeInstanceOf(
      ToolTimeoutError,
    );
  });
});

describe('PIPE-V2111 tools 事件桥（tools/pre-execute、tools/post-execute）', () => {
  function registerGuardedTool(ctx: Context) {
    const execute = vi.fn(async () => 'ok');
    ctx.pipeline.registerTool({
      name: 'guarded',
      description: 'guarded',
      parameters: { type: 'object', properties: {} },
      execute,
    });
    return execute;
  }

  it('Cordis guard 首个 veto 拒绝执行，卸载插件后自动解除', async () => {
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pipelinePlugin, {});
    const execute = registerGuardedTool(ctx);
    ctx.on('tools/guard', () => undefined);
    const policy = ctx.plugin((child: Context) => {
      child.on('tools/guard', () => ({ deny: '已拒绝' }));
    });
    await policy;
    const afterVeto = vi.fn(() => undefined);
    const pre = vi.fn(() => ({ kind: 'allow' as const }));
    ctx.on('tools/guard', afterVeto);
    ctx.on('tools/pre-execute', pre);

    await expect(ctx.pipeline.runTool('guarded', {}, event())).rejects.toThrow('已拒绝');
    expect(afterVeto).not.toHaveBeenCalled();
    expect(pre).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    await policy.dispose();
    await expect(ctx.pipeline.runTool('guarded', {}, event())).resolves.toBe('ok');
    expect(afterVeto).toHaveBeenCalledOnce();
  });

  it('guard 抛错、超时或预取消均在 pre-execute 之前停止', async () => {
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pipelinePlugin, { hookTimeoutMs: 10 });
    const execute = registerGuardedTool(ctx);
    const pre = vi.fn(() => undefined);
    ctx.on('tools/pre-execute', pre);
    const throwingGuard = vi.fn(() => { throw new Error('guard 崩溃'); });
    const off = ctx.on('tools/guard', throwingGuard);

    await expect(ctx.pipeline.runTool('guarded', {}, event(), AbortSignal.abort())).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(throwingGuard).not.toHaveBeenCalled();
    await expect(ctx.pipeline.runTool('guarded', {}, event())).rejects.toThrow('guard 崩溃');
    off();
    ctx.on('tools/guard', () => {
      const until = performance.now() + 12;
      while (performance.now() < until) { /* exercise synchronous guard budget */ }
    });
    await expect(ctx.pipeline.runTool('guarded', {}, event())).rejects.toThrow(/tools\/guard.*10ms/);
    expect(pre).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('pre-execute 的 allow 无法跳过后续拒绝', async () => {
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pipelinePlugin, {});
    const execute = registerGuardedTool(ctx);
    ctx.on('tools/pre-execute', () => ({ kind: 'allow' }));
    ctx.on('tools/pre-execute', () => ({ kind: 'deny', reason: '第二个策略拒绝' }));
    await expect(ctx.pipeline.runTool('guarded', {}, event())).rejects.toThrow('第二个策略拒绝');
    expect(execute).not.toHaveBeenCalled();
  });

  it('PIPE-V2111: pre 钩子把 deny / ask 决策翻译成工具拒绝，post 钩子可替换结果', async () => {
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    const entry: RegisteredToolEntry = {
      id: 1,
      plugin: 'demo',
      exposedName: 'demo_tool',
      spec: {
        name: 'demo_tool',
        description: 'demo',
        parameters: { type: 'object', properties: {} },
        async execute() { return 'ok'; },
      },
    };

    ctx.on('tools/pre-execute', () => ({ kind: 'deny', reason: '禁止' }));
    await expect(runToolPreHooks(ctx, 1000, entry, {})).resolves.toEqual({ deny: '禁止' });

    const approveOnly: Context = new Context();
    cleanups.push(() => approveOnly.root.fiber.dispose());
    approveOnly.on('tools/pre-execute', () => ({ kind: 'ask', reason: '需要确认' }));
    // 无审批通道时 ask 一律 fail-closed；reason 原样回填给模型。
    await expect(runToolPreHooks(approveOnly, 1000, entry, {})).resolves.toEqual({
      deny: '需要确认',
    });

    const postCtx: Context = new Context();
    cleanups.push(() => postCtx.root.fiber.dispose());
    postCtx.on('tools/post-execute', () => ({ kind: 'block', feedback: '敏感内容已拦截' }));
    await expect(runToolPostHooks(postCtx, 1000, entry, {}, '原始输出')).resolves.toEqual({
      block: '敏感内容已拦截',
    });
  });
});

describe('PIPE-V2111 纯函数', () => {
  it('PIPE-V2111: withTimeout 抛 HookTimeoutError，工具结果格式化保留富媒体提示', async () => {
    await expect(
      withTimeout('slow', 10, () => new Promise((resolve) => setTimeout(resolve, 100))),
    ).rejects.toBeInstanceOf(HookTimeoutError);

    expect(clampToolResult('abcdef', 3)).toBe('abc…（结果过长已截断）');
    expect(clampToolResult('abc', 0)).toBe('abc');

    expect(formatToolResultForLlm('普通文本')).toEqual({ content: '普通文本', images: [] });
    const rich = formatToolResultForLlm({
      images: ['/a.png'],
      videos: ['/v.mp4'],
      forwardNodes: [{ text: '节点正文', name: 'Ken' }],
    });
    expect(rich.images).toEqual(['/a.png']);
    expect(rich.content).toContain('节点正文');
  });
});

describe('PIPE-V2111 流水线服务（回合规则 / 控制面 / 归属校验）', () => {
  it('取消等待中的斜杠回合规则，不开启工具钩子或发送回复', async () => {
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pipelinePlugin, {});
    let started!: () => void;
    let release!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    ctx.pipeline.registerTurnRule({ id: 'slow-rule', async resolve() {
      started();
      await new Promise<void>((resolve) => { release = resolve; });
    } });
    const execute = vi.fn(async () => 'result');
    const pre = vi.fn();
    const reply = vi.fn(async () => {});
    ctx.on('tools/pre-execute', pre);
    ctx.pipeline.registerTool({ name: 'slow_cmd', slashCommand: 'slow', description: 'test', parameters: {}, execute });
    const controller = new AbortController();
    const pending = ctx.pipeline.handleControl(event({ text: '/slow', reply }), controller.signal);
    await running;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    release();
    expect(pre).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
  });

  it.each([true, false])('工具白名单交集保留空限制（QQ 规则先注册：%s）', async (qqFirst) => {
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pipelinePlugin, {});
    const qq = { id: 'ext-qq-sense', resolve: () => ({ allowedTools: [] }) };
    const session = { id: 'ext-session-rules', resolve: () => ({ allowedTools: ['memory_save', 'memory_recall'] }) };
    for (const rule of qqFirst ? [qq, session] : [session, qq]) {
      ctx.pipeline.registerTurnRule(rule);
    }
    const req = request({ decision: { allowedTools: ['memory_recall'], decidedBy: { allowedTools: 'initial' } } });
    await ctx.pipeline.runTurnRules(req);
    expect(req.decision.allowedTools).toEqual([]);
    expect(req.decision.decidedBy.allowedTools).toBe('initial');
  });

  it('PIPE-V2111: 回合规则首个写入者锁定，halt 终止本轮', async () => {
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pipelinePlugin, {});
    ctx.pipeline.registerTurnRule({
      id: 'first',
      resolve: () => ({ personaId: 'p1', model: { uid: 'm1' }, allowedTools: [] }),
    });
    ctx.pipeline.registerTurnRule({
      id: 'second',
      resolve: () => ({ personaId: 'p2', model: { uid: 'm2' }, systemPrompt: 's2' }),
    });

    const req = request();
    expect(await ctx.pipeline.runTurnRules(req)).toBeUndefined();
    expect(req.decision.personaId).toBe('p1');
    expect(req.decision.model).toEqual({ uid: 'm1' });
    expect(req.decision.allowedTools).toEqual([]);
    expect(req.decision.decidedBy).toMatchObject({ personaId: 'first', allowedTools: 'first' });
    expect(req.decision).not.toHaveProperty('systemPrompt');
    expect(req.decision.decidedBy).not.toHaveProperty('systemPrompt');

    ctx.pipeline.registerTurnRule({ id: 'halter', resolve: () => ({ halt: 'blocked_by_rule' }) });
    const halted = request();
    expect(await ctx.pipeline.runTurnRules(halted)).toBe('blocked_by_rule');
    expect(halted.decision.abort).toBe(true);
    expect(halted.decision.decidedBy.abort).toBe('halter');
  });

  it('PIPE-V2111: 0-token 控制面执行斜杠直通，adminOnly 指令对非管理员拒绝', async () => {
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pipelinePlugin, {});
    const replies: ReplyContent[] = [];
    ctx.pipeline.registerTool({
      name: 'echo_cmd',
      slashCommand: 'echo',
      scope: 'all',
      description: '回显参数',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      async execute(args) { return `echo:${String((args as { text?: string }).text ?? '')}`; },
    });
    ctx.pipeline.registerTool({
      name: 'admin_cmd',
      slashCommand: 'adminonly',
      scope: 'all',
      adminOnly: true,
      description: '仅管理员',
      parameters: { type: 'object', properties: {} },
      async execute() { return 'secret'; },
    });

    const consumed = await ctx.pipeline.handleControl(
      event({ text: '/echo hi', reply: async (content) => { replies.push(content); } }),
    );
    expect(consumed).toBe(true);
    expect(replies).toEqual(['echo:hi']);

    const deniedReplies: ReplyContent[] = [];
    const denied = await ctx.pipeline.handleControl(
      event({ text: '/adminonly', reply: async (content) => { deniedReplies.push(content); } }),
    );
    expect(denied).toBe(true);
    expect(String(deniedReplies[0])).toContain('管理员');
    expect(String(deniedReplies[0])).not.toContain('secret');

    // 非斜杠文本不由控制面消费，交给状态图。
    expect(await ctx.pipeline.handleControl(event({ text: '普通聊天' }))).toBe(false);
    expect(bindSlashArgs({ name: 'echo_cmd' } as never, 'raw')).toEqual({ input: 'raw', _raw: 'raw' });
  });

  it('ignores broadcast commands before chat wake unless explicitly allowed', async () => {
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pipelinePlugin, { blockedWords: ['禁词'] });
    const execute = vi.fn(async () => '已执行');
    const reply = vi.fn();
    ctx.pipeline.registerTool({ name: 'announce_cmd', slashCommand: '公告', scope: 'group', description: '公告', parameters: {}, execute });
    const broadcast = event({ text: '/公告', mentionsAll: true, reply });
    expect(await ctx.pipeline.handleControl(broadcast)).toBe(true);
    expect(await ctx.pipeline.handleControl({ ...broadcast, text: '/公告 禁词' })).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
    ctx.pipeline.updateConfig!({ ignoreAtAll: false });
    expect(await ctx.pipeline.handleControl(broadcast)).toBe(true);
    expect(execute).toHaveBeenCalledOnce();
    expect(reply).toHaveBeenCalledExactlyOnceWith('已执行');
  });

  it('applies live command prefixes and prioritizes registered commands over chat wake', async () => {
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pipelinePlugin, { wakePrefixes: ['!', '!!'], chatWakePrefix: 'chat' });
    const reply = vi.fn();
    ctx.pipeline.registerTool({
      name: 'persona_cmd', slashCommand: '人格', slashOnly: true, scope: 'all',
      description: '选择人格', parameters: { type: 'object', properties: { text: { type: 'string' } } },
      async execute(args) { return `persona:${String((args as { text?: string }).text ?? '')}`; },
    });

    expect(pipelinePlugin.parseSlashCommand('!!人格 测试', ['!', '!!'])).toEqual({ cmd: '人格', args: '测试' });
    expect(ctx.pipeline.isSlashOnlyCommand('!!人格')).toBe(true);
    expect(ctx.pipeline.isSlashOnlyCommand('/人格')).toBe(false);
    await expect(ctx.pipeline.handleControl(event({ text: '/人格 测试', reply }))).resolves.toBe(false);
    await expect(ctx.pipeline.handleControl(event({ text: '!!人格 测试', reply }))).resolves.toBe(true);
    expect(reply).toHaveBeenCalledExactlyOnceWith('persona:测试');
    expect(ctx.pipeline.isSlashOnlyCommand('/人格', 'private')).toBe(false);
    await expect(ctx.pipeline.handleControl(event({ chatType: 'private', text: '/人格 测试', reply }))).resolves.toBe(false);
    await expect(ctx.pipeline.handleControl(event({ text: '人格 测试', reply }))).resolves.toBe(false);
    expect(ctx.pipeline.isSlashOnlyCommand('人格 测试', 'private')).toBe(true);
    await expect(ctx.pipeline.handleControl(event({ chatType: 'private', text: '人格 测试', reply }))).resolves.toBe(true);
    expect(reply).toHaveBeenLastCalledWith('persona:测试');
    await expect(ctx.pipeline.handleControl(event({ text: '!chat 私密参数', reply }))).resolves.toBe(false);

    const execute = vi.fn(async () => 'command');
    ctx.pipeline.registerTool({ name: 'chat_cmd', slashCommand: 'chat', scope: 'private', description: '聊天指令', parameters: {}, execute });
    await expect(ctx.pipeline.handleControl(event({ text: '!chat 私密参数', reply }))).resolves.toBe(true);
    expect(reply).toHaveBeenLastCalledWith('这个指令不能在当前会话中使用。');
    await expect(ctx.pipeline.handleControl(event({ text: '@Bot !chat 私密参数', reply }))).resolves.toBe(true);
    expect(reply).toHaveBeenLastCalledWith('这个指令不能在当前会话中使用。');
    await expect(ctx.pipeline.handleControl(event({ text: '@Bot !chat 私密参数', isAtBot: false, reply }))).resolves.toBe(false);
    expect(execute).not.toHaveBeenCalled();
    await expect(ctx.pipeline.handleControl(event({ chatType: 'private', text: '!chat 私密参数', reply }))).resolves.toBe(true);
    expect(execute).toHaveBeenCalledOnce();
    expect(reply).toHaveBeenLastCalledWith('command');

    ctx.pipeline.updateConfig!({ ...ctx.pipeline.getConfig?.(), privateWakePrefixRequired: true });
    expect(ctx.pipeline.isSlashOnlyCommand('人格', 'private')).toBe(false);
    await expect(ctx.pipeline.handleControl(event({ chatType: 'private', text: '人格 测试', reply }))).resolves.toBe(false);
    await expect(ctx.pipeline.handleControl(event({ chatType: 'private', text: '!人格 测试', reply }))).resolves.toBe(true);
    expect(reply).toHaveBeenLastCalledWith('persona:测试');

    ctx.pipeline.updateConfig!({ wakePrefixes: [], chatWakePrefix: ' ' });
    expect(ctx.pipeline.isSlashOnlyCommand('/人格')).toBe(true);
    expect(ctx.pipeline.isSlashOnlyCommand('!人格')).toBe(false);
    await expect(ctx.pipeline.handleControl(event({ text: '/chat 文本', reply }))).resolves.toBe(true);
    expect(reply).toHaveBeenLastCalledWith('这个指令不能在当前会话中使用。');
  });

  it('PIPE-V2111: /stop 仅触发者本人或管理员可中止，turn 事件驱动在途登记', async () => {
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pipelinePlugin, {});
    let isAdmin = false;
    ctx.provide('auth', { isAdmin: () => isAdmin });
    const control = new TurnControl();
    const replies: ReplyContent[] = [];
    installControlTools(
      ctx,
      control,
      () => false,
      (sessionId) => { replies.push(sessionId); },
    );
    const untrack = trackTurns(ctx, control);
    cleanups.push(untrack);

    const stopAt = async (ev: UnifiedMessageEvent): Promise<string> => {
      const result = await ctx.pipeline.invokeTool('stop_generation', {}, ev);
      return String(result);
    };

    ctx.emit('turn/started', { event: event({ senderId: 'u1' }), scopeKey: 'qq:group:1', platformScopeKey: 'qq:group:1' });
    expect(control.ownerOf('qq:group:1')).toBe('u1');
    expect(await stopAt(event({ senderId: 'u2' }))).toContain('只有触发本次回复的');
    expect(await stopAt(event({ senderId: 'u1' }))).toContain('已停止');

    ctx.emit('turn/completed', {
      event: event({ senderId: 'u1' }),
      scopeKey: 'qq:group:1',
      outcome: 'committed',
      content: '收到',
      committedAt: Date.now(),
    });
    expect(control.ownerOf('qq:group:1')).toBeUndefined();
    expect(await stopAt(event({ senderId: 'u1' }))).toContain('当前没有正在生成的回复');

    // /new 只广播会话重置信号，不再依赖 v1 会话历史。
    const resets: string[] = [];
    ctx.on('bot/session-reset', (sessionId) => { resets.push(sessionId); });
    isAdmin = true;
    await ctx.pipeline.invokeTool('conversation_new', {}, event({ senderId: 'admin' }));
    expect(resets).toEqual(['group:1']);
  });
});
