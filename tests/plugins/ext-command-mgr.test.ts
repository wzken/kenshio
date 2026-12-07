import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Context,
  Service,
  type ChatRequest,
  type ChatResult,
  type EmbedRequest,
  type EmbedResult,
  type JudgeRequest,
  type LlmService,
  type ReplyContent,
  type UnifiedMessageEvent,
} from '../../src/contracts.ts';
import * as authPlugin from '../../src/plugins/auth.ts';
import * as lifecyclePlugin from '../../src/plugins/lifecycle.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import * as webuiPlugin from '../../src/plugins/webui/index.ts';
import * as pluginManagerPlugin from '../../src/plugins/webui/plugin-manager.ts';
import * as extCommandMgr from '../../plugins/ext-command-mgr.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * v2.1.10：`authDisabled=true` 下所有写路由统一 403，这些插件行为测试必须
 * 走真实登录态。`apiFetch` 在每次请求上带 WebUI 会话 token。
 */
let authToken = '';
async function apiFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers((init.headers ?? {}) as HeadersInit);
  if (authToken) headers.set('X-Kenshio-Token', authToken);
  return fetch(url, { ...init, headers });
}

class RecordingLlm extends Service implements LlmService {
  readonly requests: ChatRequest[] = [];
  constructor(ctx: Context) { super(ctx, 'llm'); }
  async chat(req: ChatRequest): Promise<ChatResult> {
    this.requests.push(req);
    return { text: 'ok' };
  }
  resolveModelInfo(_task: ChatRequest['task'], model?: string) {
    return {
      uid: model ?? 'fake/chat',
      contextWindow: 128_000,
      maxTokens: 2048,
      capabilities: { vision: false, tools: true, jsonMode: false, reasoning: false, embedding: false },
    };
  }
  async judge(_req: JudgeRequest) { return {}; }
  async embed(_req: EmbedRequest): Promise<EmbedResult> { throw new Error('unused'); }
  async transcribe(): Promise<never> { throw new Error('ASR not configured'); }
  embedProfile() { return undefined; }
}

describe('ext-command-mgr plugin', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup(pluginConfig: Record<string, any> = {}, prePolicies?: Record<string, any>) {
    const tempData = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-cmd-mgr-'));
    cleanups.push(() => fs.rmSync(tempData, { recursive: true, force: true }));
    fs.writeFileSync(
      path.join(tempData, 'admins.json'),
      JSON.stringify([{ platform: 'onebot', uid: 'bot-admin' }]),
      'utf8',
    );
    if (prePolicies) {
      const pDir = path.join(tempData, 'plugin-data', 'ext-command-mgr');
      fs.mkdirSync(pDir, { recursive: true });
      fs.writeFileSync(path.join(pDir, 'policies.json'), JSON.stringify(prePolicies, null, 2), 'utf8');
    }

    const ctx = new Context();
    await ctx.plugin(lifecyclePlugin, {
      dataDir: tempData, safeMode: false, registerSignalHandlers: false,
    });
    await ctx.plugin(authPlugin, { adminsPath: path.join(tempData, 'admins.json') });
    await ctx.plugin(pipelinePlugin, {});
    const llm = new RecordingLlm(ctx);

    let port = 0;
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pluginManagerPlugin, { rootDir: REPO_ROOT, dataDir: tempData });
    await ctx.plugin(webuiPlugin, {
      rootDir: REPO_ROOT, dataDir: tempData, host: '127.0.0.1', port: 0, password: 'test-pass-123',
      onListening: (p) => { port = p; },
    });
    const login = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'test-pass-123' }),
    });
    authToken = ((await login.json()) as { token: string }).token;

    // Register sample tools across scopes & permissions
    ctx.plugin({
      name: 'plugin-demo',
      inject: ['pipeline'],
      apply(c: Context) {
        c.pipeline.registerTool({
          name: 'demo_search', slashCommand: 'search', triggers: ['旧触发词'], scope: 'all',
          description: '搜索演示工具', parameters: { type: 'object', properties: {} },
          async execute() { return 'SEARCH_RESULT'; },
        });
        c.pipeline.registerTool({
          name: 'demo_group_only', slashCommand: 'gcmd', scope: 'group',
          description: '仅群聊指令', parameters: { type: 'object', properties: {} },
          async execute() { return 'GROUP_OK'; },
        });
        c.pipeline.registerTool({
          name: 'demo_private_only', slashCommand: 'pcmd', scope: 'private',
          description: '仅私聊指令', parameters: { type: 'object', properties: {} },
          async execute() { return 'PRIVATE_OK'; },
        });
        c.pipeline.registerTool({
          name: 'demo_admin_cmd', slashCommand: 'acmd', scope: 'all', adminOnly: true,
          description: '仅管理员指令', parameters: { type: 'object', properties: {} },
          async execute() { return 'ADMIN_OK'; },
        });
      },
    });

    const fork = ctx.plugin(
      { name: extCommandMgr.name, inject: extCommandMgr.inject.required, apply: extCommandMgr.apply },
      { __dataDir: tempData, ...pluginConfig },
    );
    await new Promise((r) => setTimeout(r, 20));
    return { ctx, llm, tempData, fork, baseUrl: `http://127.0.0.1:${port}` };
  }

  function makeEvent(overrides: Partial<UnifiedMessageEvent> = {}) {
    const replies: ReplyContent[] = [];
    const event: UnifiedMessageEvent = {
      platform: 'onebot',
      chatType: 'group',
      sessionId: 'group:100',
      groupId: '100',
      senderId: 'normal-user',
      senderName: '路人',
      senderRole: 'member',
      isAtBot: true,
      isReplyToBot: false,
      text: '/commands',
      async reply(content) { replies.push(content); },
      ...overrides,
    };
    return { event, replies };
  }

  /**
   * v2：turn-runner 暴露给模型的工具集合就是 `pipeline.selectTools(...)`。
   * “工具是否进入模型 Schema”统一从这里断言，不再依赖 v1 `dispatch` 的 `llm.requests`。
   */
  function exposedToolNames(ctx: Context, event: UnifiedMessageEvent, isAdmin = false): string[] {
    return ctx.pipeline.selectTools(event, { decidedBy: {} }, isAdmin).tools.map((tool) => tool.name);
  }

  it('lists tools, disables tools from slash & LLM schema, updates triggers/alias, and resets to default', async () => {
    const { ctx, llm, tempData, baseUrl } = await setup();

    // GET /tools exposes registered tools
    const listRes = await (await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/tools`)).json();
    const searchInfo = listRes.tools.find((t: any) => t.name === 'demo_search');
    expect(searchInfo).toBeTruthy();
    expect(searchInfo.plugin).toBe('plugin-demo');
    expect(searchInfo.effective.enabled).toBe(true);

    // Disable demo_search via POST /policy
    const disableRes = await (await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/policy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'demo_search', policy: { enabled: false } }),
    })).json();
    expect(disableRes.ok).toBe(true);
    expect(fs.existsSync(path.join(tempData, 'plugin-data', 'ext-command-mgr', 'policies.json'))).toBe(true);

    // Disabled tool slash command does NOT execute demo_search and is NOT injected into LLM schema
    const slashDisabled = makeEvent({ chatType: 'private', sessionId: 'private:u1', text: '/search' });
    // 已禁用的工具不再被 0-Token 控制面认领，事件继续走状态图。
    expect(await ctx.pipeline.handleControl(slashDisabled.event)).toBe(false);
    expect(slashDisabled.replies.some((r) => String(r).includes('SEARCH_RESULT'))).toBe(false);
    expect(exposedToolNames(ctx, slashDisabled.event)).not.toContain('demo_search');

    llm.requests.length = 0;
    const disabledTrigger = makeEvent({ chatType: 'private', sessionId: 'private:u1', text: '包含旧触发词的请求' });
    expect(await ctx.pipeline.handleControl(disabledTrigger.event)).toBe(false);
    expect(exposedToolNames(ctx, disabledTrigger.event)).not.toContain('demo_search');

    // Re-enable with new triggers & slashAlias
    await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/policy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        toolName: 'demo_search',
        policy: { enabled: true, slashAlias: 'find', triggers: ['新暗号'] },
      }),
    });

    // Old trigger no longer wakes tool; new trigger wakes tool
    llm.requests.length = 0;
    const oldTrigger = makeEvent({ chatType: 'private', sessionId: 'private:u1', text: '包含旧触发词' });
    expect(await ctx.pipeline.handleControl(oldTrigger.event)).toBe(false);
    expect(exposedToolNames(ctx, oldTrigger.event)).not.toContain('demo_search');

    const newTrigger = makeEvent({ chatType: 'private', sessionId: 'private:u1', text: '包含新暗号' });
    expect(await ctx.pipeline.handleControl(newTrigger.event)).toBe(false);
    expect(exposedToolNames(ctx, newTrigger.event)).toContain('demo_search');

    // New slashAlias /find executes tool with 0 LLM tokens
    const aliasEv = makeEvent({ text: '/find' });
    expect(await ctx.pipeline.handleControl(aliasEv.event)).toBe(true);
    expect(String(aliasEv.replies[0])).toBe('SEARCH_RESULT');
    // 控制面 + selectTools 全程不打模型：0-Token 直通语义不变。
    expect(llm.requests.length).toBe(0);

    // POST /reset/:toolName restores original spec
    const resetRes = await (await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/reset/demo_search`, {
      method: 'POST',
      // CSRF 防护要求非 GET 请求带同源 Origin（浏览器 same-origin fetch 会自动带）
      headers: { Origin: new URL(baseUrl).origin },
    })).json();
    expect(resetRes.ok).toBe(true);
    const restored = resetRes.tools.find((t: any) => t.name === 'demo_search');
    expect(restored.policy).toBeNull();
    expect(restored.effective.triggers).toEqual(['旧触发词']);

    const origSlash = makeEvent({ text: '/search' });
    expect(await ctx.pipeline.handleControl(origSlash.event)).toBe(true);
    expect(String(origSlash.replies[0])).toBe('SEARCH_RESULT');
  });

  it('auto-applies policies.json on startup and re-applies on plugin/reloaded', async () => {
    const { ctx } = await setup({}, {
      demo_search: { enabled: true, triggers: ['持久化触发词'], slashAlias: 'persisted' },
    });

    // Startup already applied policy from policies.json
    const startupCmd = makeEvent({ text: '/persisted' });
    expect(await ctx.pipeline.handleControl(startupCmd.event)).toBe(true);
    expect(String(startupCmd.replies[0])).toBe('SEARCH_RESULT');

    // Simulate another plugin reloading and resetting its policy state, then plugin/reloaded fires
    ctx.pipeline.setToolPolicy('demo_search', null);
    ctx.emit('plugin/reloaded', 'plugin-demo.ts');

    const persistedTrigger = makeEvent({ chatType: 'private', sessionId: 'private:u2', text: '试试持久化触发词' });
    expect(await ctx.pipeline.handleControl(persistedTrigger.event)).toBe(false);
    expect(exposedToolNames(ctx, persistedTrigger.event)).toContain('demo_search');

    // Also verify policy applied BEFORE a late plugin registers still takes effect
    const lateSetup = await setup({}, { late_tool: { enabled: true, resident: true, slashAlias: 'latealias' } });
    lateSetup.ctx.plugin({
      name: 'plugin-late',
      inject: ['pipeline'],
      apply(c: Context) {
        c.pipeline.registerTool({
          name: 'late_tool', slashCommand: 'lateorig', triggers: ['never'], scope: 'all',
          description: '后加载工具', parameters: { type: 'object', properties: {} },
          async execute() { return 'LATE_OK'; },
        });
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    const lateCmd = makeEvent({ text: '/latealias' });
    expect(await lateSetup.ctx.pipeline.handleControl(lateCmd.event)).toBe(true);
    expect(String(lateCmd.replies[0])).toBe('LATE_OK');
    const lateTrigger = makeEvent({ chatType: 'private', sessionId: 'private:late', text: '不命中触发词' });
    expect(await lateSetup.ctx.pipeline.handleControl(lateTrigger.event)).toBe(false);
    expect(exposedToolNames(lateSetup.ctx, lateTrigger.event)).toContain('late_tool');
  });

  it.each([false, true])('keeps tools closed after a failed managed load (previous fiber: %s)', async (warm) => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-policy-load-'));
    cleanups.push(() => fs.rmSync(rootDir, { recursive: true, force: true }));
    const dataDir = path.join(rootDir, 'data');
    const policies = path.join(dataDir, 'plugin-data', 'ext-command-mgr', 'policies.json');
    fs.mkdirSync(path.dirname(policies), { recursive: true });
    fs.mkdirSync(path.join(rootDir, 'plugins'));
    const file = 'ext-policy-fixture.ts';
    const fixtureUrl = new URL('../../plugins/ext-command-mgr.ts', import.meta.url).href;
    fs.writeFileSync(path.join(rootDir, 'plugins', file), `export { name, inject, apply } from ${JSON.stringify(fixtureUrl)};`);
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pipelinePlugin, {});
    ctx.provide('webui', { registerRoute() {} });
    await ctx.plugin(pluginManagerPlugin, { rootDir, dataDir });
    ctx.pipeline.registerTool({ name: 'sensitive_action', slashCommand: 'action', resident: true,
      description: 'policy test', parameters: { type: 'object' }, async execute() { return 'executed'; } });
    const locked = async () => {
      const { event } = makeEvent({ text: '/action' });
      expect(await ctx.pipeline.handleControl(event)).toBe(false);
      expect(exposedToolNames(ctx, event)).not.toContain('sensitive_action');
      await expect(ctx.pipeline.invokeTool('sensitive_action', {})).rejects.toThrow(/disabled/);
    };
    if (warm) {
      fs.writeFileSync(policies, JSON.stringify({ sensitive_action: { enabled: false } }));
      await ctx.pluginManager.reload(file);
      await locked();
    }
    const corrupt = '{"sensitive_action":{"enabled":"false"}}';
    fs.writeFileSync(policies, corrupt);
    const exposedDuringDisposal: boolean[] = [];
    const setToolPolicy = ctx.pipeline.setToolPolicy.bind(ctx.pipeline);
    vi.spyOn(ctx.pipeline, 'setToolPolicy').mockImplementation((tool, policy) => {
      setToolPolicy(tool, policy);
      if (tool === 'sensitive_action' && policy === null) {
        exposedDuringDisposal.push(exposedToolNames(ctx, makeEvent({ text: '/action' }).event).includes(tool));
      }
    });
    await expect(ctx.pluginManager.reload(file)).rejects.toThrow(/policies\.json/);
    expect(exposedDuringDisposal).toEqual(warm ? [false] : []);
    await locked();
    expect(fs.readFileSync(policies, 'utf8')).toBe(corrupt);
    if (warm) {
      fs.unlinkSync(policies);
      await expect(ctx.pluginManager.reload(file)).rejects.toThrow(/policies\.json/);
      await locked();
      expect(fs.existsSync(policies)).toBe(false);
      fs.writeFileSync(policies, '{}');
      await ctx.pluginManager.reload(file);
      await expect(ctx.pipeline.invokeTool('sensitive_action', {})).resolves.toBe('executed');
    } else {
      await ctx.pluginManager.setEnabled(file, false);
      await ctx.pluginManager.reload(file);
      expect(ctx.pluginManager.list()).toContainEqual({ file, enabled: false, status: 'disabled' });
      await expect(ctx.pipeline.invokeTool('sensitive_action', {})).resolves.toBe('executed');
    }
  });

  it('generates 0-Token /commands dynamically by chatType, Bot admin permission, and hideDisabledInHelp', async () => {
    const { ctx, llm, baseUrl } = await setup({ hideDisabledInHelp: true });

    // Disable demo_search
    await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/policy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'demo_search', policy: { enabled: false } }),
    });

    // Group + non-Bot-admin (even with senderRole: 'owner')
    const groupUser = makeEvent({ chatType: 'group', senderId: 'group-owner', senderRole: 'owner', text: '/commands' });
    expect(await ctx.pipeline.handleControl(groupUser.event)).toBe(true);
    const groupText = String(groupUser.replies[0]);
    expect(groupText).toContain('/commands');
    expect(groupText).toContain('/gcmd');
    expect(groupText).not.toContain('/pcmd');
    expect(groupText).not.toContain('/acmd');
    expect(groupText).not.toContain('/search');
    expect(llm.requests.length).toBe(0);

    // Private + Bot admin sees private + all + adminOnly, hides group-only and disabled
    const privAdmin = makeEvent({
      chatType: 'private', sessionId: 'private:bot-admin', senderId: 'bot-admin', text: '/commands',
    });
    expect(await ctx.pipeline.handleControl(privAdmin.event)).toBe(true);
    const privText = String(privAdmin.replies[0]);
    expect(privText).toContain('/pcmd');
    expect(privText).toContain('/acmd');
    expect(privText).not.toContain('/gcmd');
    expect(privText).not.toContain('/search');
    expect(llm.requests.length).toBe(0);

    // With hideDisabledInHelp: false, disabled commands are shown with [已禁用]
    const s2 = await setup({ hideDisabledInHelp: false }, { demo_search: { enabled: false } });
    const helpShow = makeEvent({ text: '/commands' });
    expect(await s2.ctx.pipeline.handleControl(helpShow.event)).toBe(true);
    expect(String(helpShow.replies[0])).toContain('/search [已禁用]');
  });

  it('cleans up applied tool policies and /commands on hot unload', async () => {
    const { ctx, fork, baseUrl } = await setup();
    await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/policy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'demo_search', policy: { enabled: false } }),
    });
    expect(ctx.pipeline.listTools().find((t) => t.name === 'demo_search')?.policy?.enabled).toBe(false);

    await fork.dispose();
    expect(ctx.pipeline.listTools().find((t) => t.name === 'demo_search')?.policy).toBeUndefined();
    expect(ctx.pipeline.listTools().some((t) => t.name === 'command_help')).toBe(false);
  });

  it('surfaces slash command conflicts in GET /tools and enforces scope/adminOnly policy overrides', async () => {
    const { ctx, baseUrl } = await setup();

    ctx.plugin({
      name: 'plugin-conflict',
      inject: ['pipeline'],
      apply(c: Context) {
        c.pipeline.registerTool({
          name: 'dup_search', slashCommand: 'search', scope: 'all',
          description: '冲突指令', parameters: { type: 'object', properties: {} },
          async execute() { return 'DUP_OK'; },
        });
      },
    });
    await new Promise((r) => setTimeout(r, 15));

    const toolsRes = await (await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/tools`)).json();
    const dup = toolsRes.tools.find((t: any) => t.name === 'dup_search');
    expect(dup.hasConflict).toBe(true);

    // Override demo_search to adminOnly + private scope
    await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/policy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'demo_search', policy: { scope: 'private', adminOnly: true } }),
    });
    const helpGroup = makeEvent({ chatType: 'group', senderId: 'bot-admin', text: '/commands' });
    expect(await ctx.pipeline.handleControl(helpGroup.event)).toBe(true);
    expect(String(helpGroup.replies[0])).not.toContain('/search');

    const helpPrivUser = makeEvent({ chatType: 'private', sessionId: 'private:u9', senderId: 'normal-user', text: '/commands' });
    expect(await ctx.pipeline.handleControl(helpPrivUser.event)).toBe(true);
    expect(String(helpPrivUser.replies[0])).not.toContain('/search');

    const helpPrivAdmin = makeEvent({ chatType: 'private', sessionId: 'private:a9', senderId: 'bot-admin', text: '/commands' });
    expect(await ctx.pipeline.handleControl(helpPrivAdmin.event)).toBe(true);
    expect(String(helpPrivAdmin.replies[0])).toContain('/search [管理员]');
  });
});

describe('ext-command-mgr v2.1.4: validation / patch / stats / reset-plugin', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  async function setup() {
    const tempData = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-cmd-mgr-v214-'));
    cleanups.push(() => fs.rmSync(tempData, { recursive: true, force: true }));
    fs.writeFileSync(path.join(tempData, 'admins.json'), JSON.stringify([{ platform: 'onebot', uid: 'bot-admin' }]), 'utf8');
    const ctx = new Context();
    await ctx.plugin(lifecyclePlugin, { dataDir: tempData, safeMode: false, registerSignalHandlers: false });
    await ctx.plugin(authPlugin, { adminsPath: path.join(tempData, 'admins.json') });
    await ctx.plugin(pipelinePlugin, {});
    let port = 0;
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pluginManagerPlugin, { rootDir: REPO_ROOT, dataDir: tempData });
    await ctx.plugin(webuiPlugin, {
      rootDir: REPO_ROOT, dataDir: tempData, host: '127.0.0.1', port: 0, password: 'test-pass-123',
      onListening: (p) => { port = p; },
    });
    const login = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'test-pass-123' }),
    });
    authToken = ((await login.json()) as { token: string }).token;
    ctx.plugin({
      name: 'plugin-demo',
      inject: ['pipeline'],
      apply(c: Context) {
        c.pipeline.registerTool({
          name: 'demo_alpha', slashCommand: 'alpha', scope: 'all',
          description: 'Alpha', parameters: { type: 'object', properties: { q: { type: 'string' } } },
          async execute(args) {
            if (args.q === 'throw') throw new Error('failed');
            return args.q === 'error-text' ? '错误示例，仅供参考' : 'ALPHA';
          },
        });
        c.pipeline.registerTool({
          name: 'demo_beta', slashCommand: 'beta', scope: 'all',
          description: 'Beta', parameters: { type: 'object', properties: {} },
          async execute() { return 'BETA'; },
        });
      },
    });
    const fork = ctx.plugin(
      { name: extCommandMgr.name, inject: extCommandMgr.inject.required, apply: extCommandMgr.apply },
      { __dataDir: tempData },
    );
    await new Promise((r) => setTimeout(r, 20));
    return { ctx, fork, baseUrl: `http://127.0.0.1:${port}` };
  }

  function event(text: string) {
    const replies: ReplyContent[] = [];
    const ev: UnifiedMessageEvent = {
      platform: 'onebot', chatType: 'private', sessionId: 'private:u1', senderId: 'u1', senderName: 'U',
      isAtBot: true, isReplyToBot: false, text, async reply(content) { replies.push(content); },
    };
    return { ev, replies };
  }

  it('CMD-V214-01: rejects unknown tools and invalid timeout with HTTP 400', async () => {
    const { baseUrl } = await setup();
    const unknown = await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/policy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'no_such_tool', policy: { enabled: false } }),
    });
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).error).toContain('未知工具');

    const badTimeout = await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/policy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'demo_alpha', policy: { timeoutMs: 10 } }),
    });
    expect(badTimeout.status).toBe(400);
    expect((await badTimeout.json()).error).toContain('timeoutMs');
  });

  it('CMD-V214-02: partial patch keeps unrelated fields and merges concurrent edits', async () => {
    const { ctx, baseUrl } = await setup();
    await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/policy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'demo_alpha', policy: { slashAlias: 'find', triggers: ['暗号'], timeoutMs: 5000 } }),
    });
    const disabled = await (await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/policy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'demo_alpha', patch: { enabled: false } }),
    })).json();
    const policy = disabled.tools.find((t: any) => t.name === 'demo_alpha').policy;
    expect(policy).toMatchObject({ enabled: false, slashAlias: 'find', triggers: ['暗号'], timeoutMs: 5000 });

    const cleared = await (await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/policy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'demo_alpha', patch: { slashAlias: null, enabled: true } }),
    })).json();
    expect(cleared.tools.find((t: any) => t.name === 'demo_alpha').policy.slashAlias).toBeUndefined();
    expect(ctx.pipeline.listTools().find((t) => t.name === 'demo_alpha')?.policy?.slashAlias).toBeUndefined();
  });

  it('CMD-V214-03: duplicate slashAlias returns 409 unless explicitly confirmed', async () => {
    const { baseUrl } = await setup();
    const conflict = await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/policy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'demo_alpha', policy: { slashAlias: 'beta' } }),
    });
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).error).toContain('/beta');
    const confirmed = await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/policy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'demo_alpha', policy: { slashAlias: 'beta' }, confirmConflict: true }),
    });
    expect(confirmed.status).toBe(200);
  });

  it('CMD-V214-04: exposes parameters/stats/conflictOwner and resets a whole plugin', async () => {
    const { ctx, baseUrl } = await setup();
    await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/policy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'demo_alpha', policy: { slashAlias: 'beta' } , confirmConflict: true }),
    });
    const ev = event('/alpha');
    await ctx.pipeline.invokeTool('demo_alpha', {}, ev.ev);
    const listed = await (await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/tools`)).json();
    const alpha = listed.tools.find((t: any) => t.name === 'demo_alpha');
    expect(alpha.spec.parameters.properties.q.type).toBe('string');
    expect(alpha.stats.calls).toBeGreaterThanOrEqual(1);
    expect(alpha.stats.lastUsedAt).toBeTypeOf('number');
    expect(alpha.conflictOwner).toMatchObject({ name: 'demo_beta', plugin: 'plugin-demo' });

    const reset = await (await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/reset-plugin/plugin-demo`, {
      method: 'POST', headers: { Origin: new URL(baseUrl).origin },
    })).json();
    expect(reset.ok).toBe(true);
    expect(reset.tools.find((t: any) => t.name === 'demo_alpha').policy).toBeNull();
    expect(ctx.pipeline.listTools().find((t) => t.name === 'demo_alpha')?.policy).toBeUndefined();
  });

  it('CMD-P43-01: counts denied and failed calls at settlement and rejects empty toolName with 400', async () => {
    const { ctx, baseUrl } = await setup();
    const ev = event('/alpha').ev;
    ctx.on('tools/guard', (exec) => {
      if ((exec.args as { q?: string }).q === 'deny') return { deny: 'policy' };
    });
    ctx.on('tools/post-execute', (exec) => {
      if ((exec.args as { q?: string }).q === 'block') return { kind: 'block', feedback: 'blocked' };
    });
    const run = (q: string) => ctx.pipeline.invokeTool('demo_alpha', { q }, ev);
    await Promise.all([
      expect(run('deny')).rejects.toThrow('policy'),
      expect(run('throw')).rejects.toThrow('failed'),
      expect(run('block')).resolves.toBe('blocked'),
      expect(run('error-text')).resolves.toBe('错误示例，仅供参考'),
    ]);

    const listed = await (await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/tools`)).json();
    const alpha = listed.tools.find((tool: { name: string }) => tool.name === 'demo_alpha');
    expect(alpha.stats.calls).toBe(4);
    expect(alpha.stats.errors).toBe(3);

    const empty = await apiFetch(`${baseUrl}/api/ext/ext-command-mgr/reset/%20`, {
      method: 'POST',
      headers: { Origin: new URL(baseUrl).origin },
    });
    expect(empty.status).toBe(400);
    expect((await empty.json()).error).toContain('toolName');
  });
});

describe('ext-command-mgr v2.1.4: applyAll stale keys + UI guard', () => {
  it('CMD-V214-05: removes registry policies that disappeared from policies.json on reload', async () => {
    const tempData = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-cmd-stale-'));
    const dataDir = path.join(tempData, 'plugin-data', 'ext-command-mgr');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(tempData, 'admins.json'), JSON.stringify([{ platform: 'onebot', uid: 'admin' }]), 'utf8');
    fs.writeFileSync(path.join(dataDir, 'policies.json'), JSON.stringify({
      demo_alpha: { enabled: false },
      demo_beta: { enabled: false },
    }), 'utf8');
    const ctx = new Context();
    await ctx.plugin(lifecyclePlugin, { dataDir: tempData, safeMode: false, registerSignalHandlers: false });
    await ctx.plugin(pipelinePlugin, {});
    for (const name of ['demo_alpha', 'demo_beta']) {
      ctx.pipeline.registerTool({
        name, slashCommand: name, scope: 'all', description: name,
        parameters: { type: 'object', properties: {} }, async execute() { return name; },
      });
    }
    ctx.provide('webui', {
      registerPage() { return () => {}; },
      registerRoute() { return () => {}; },
      registerAction() { return () => {}; },
      registerAuthHook() { return () => {}; },
    } as never);
    const fork = ctx.plugin(
      { name: extCommandMgr.name, inject: extCommandMgr.inject.required, apply: extCommandMgr.apply },
      { __dataDir: tempData },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ctx.pipeline.listTools().map((tool) => tool.name)).toContain('demo_alpha');
    ctx.emit('plugin/reloaded', 'plugin-demo.ts');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ctx.pipeline.listTools().find((tool) => tool.name === 'demo_beta')?.policy?.enabled).toBe(false);

    fs.writeFileSync(path.join(dataDir, 'policies.json'), JSON.stringify({ demo_alpha: { enabled: false } }), 'utf8');
    expect(ctx.pipeline.listTools().map((tool) => tool.name)).toContain('demo_alpha');
    ctx.emit('plugin/reloaded', 'plugin-demo.ts');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ctx.pipeline.listTools().find((tool) => tool.name === 'demo_beta')?.policy).toBeUndefined();
    expect(ctx.pipeline.listTools().find((tool) => tool.name === 'demo_alpha')?.policy?.enabled).toBe(false);
    await fork.dispose();
    await ctx.root.fiber.dispose();
    fs.rmSync(tempData, { recursive: true, force: true });
  });


});
