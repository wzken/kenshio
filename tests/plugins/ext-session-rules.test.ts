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
  type Decision,
  type EmbedRequest,
  type EmbedResult,
  type JudgeRequest,
  type LlmService,
  type PipelineRequest,
  type ReplyContent,
  type UnifiedMessageEvent,
} from '../../src/contracts.ts';
import * as authPlugin from '../../src/plugins/auth.ts';
import * as governancePlugin from '../../src/plugins/governance/index.ts';
import * as lifecyclePlugin from '../../src/plugins/lifecycle.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import * as webuiPlugin from '../../src/plugins/webui/index.ts';
import * as pluginManagerPlugin from '../../src/plugins/webui/plugin-manager.ts';
import * as extSessionRules from '../../plugins/ext-session-rules.ts';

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

/**
 * v2.1.11 的 LLM 主循环在 turn-runner / reason-loop，不再挂在 `pipeline.dispatch` 上；
 * 本文件只装配 pipeline + governance + webui（不装配 runner），所以 `requests` 不再被
 * 断言。保留真实 `llm` 服务是让插件的可选依赖探测（模型目录等）有确定结果。
 */
class RecordingLlm extends Service implements LlmService {
  readonly requests: ChatRequest[] = [];
  constructor(ctx: Context) { super(ctx, 'llm'); }
  async chat(req: ChatRequest): Promise<ChatResult> {
    this.requests.push(req);
    return { text: `llm:${req.messages.at(-1)?.content ?? ''}` };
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

describe('ext-session-rules plugin', () => {
  it('exposes no obsolete plugin rate-limit settings', () => {
    expect(extSessionRules.schema.fields).toEqual({});
  });

  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup(pluginConfig: Record<string, any> = {}, gateConfig: Record<string, unknown> = {}) {
    const tempData = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-session-rules-'));
    cleanups.push(() => fs.rmSync(tempData, { recursive: true, force: true }));
    fs.writeFileSync(
      path.join(tempData, 'admins.json'),
      JSON.stringify([{ platform: 'onebot', uid: 'bot-admin' }]),
      'utf8',
    );

    const ctx = new Context();
    await ctx.plugin(lifecyclePlugin, {
      dataDir: tempData, safeMode: false, registerSignalHandlers: false,
    });
    await ctx.plugin(authPlugin, { adminsPath: path.join(tempData, 'admins.json') });
    await ctx.plugin(pipelinePlugin, {});
    await ctx.plugin(governancePlugin, {
      dataDir: tempData,
      defaultRateLimitPerMin: Number(pluginConfig.defaultRateLimitPerMin ?? 12),
    });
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

    const fork = ctx.plugin(
      { name: extSessionRules.name, inject: extSessionRules.inject.required, apply: extSessionRules.apply },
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
      sessionId: 'group:10001',
      groupId: '10001',
      groupName: '测试群',
      senderId: 'user-1',
      senderName: '小明',
      senderRole: 'member',
      isAtBot: false,
      isReplyToBot: false,
      text: '大家好',
      async reply(content) { replies.push(content); },
      ...overrides,
    };
    return { event, replies };
  }

  /**
   * 是否被治理守卫放行（v1 `pipeline.dispatch` 已随 v2.1.11 删除）。
   *
   * v2 的入口是 `ingress.submit`：先 `handleControl` 消费 SafetyGate/斜杠，其余事件
   * 由 TurnRunner 在 governance 节点之后调用 `pipeline.runGuards()`；返回 undefined
   * 才表示本轮会被放行（wakeMode / deny / 限流都在这里生效）。
   */
  async function admitted(ctx: Context, ev: UnifiedMessageEvent): Promise<boolean> {
    return (await ctx.pipeline.runGuards(ev)) === undefined;
  }

  it('supports rule CRUD, rules.json persistence, wildcard fallback, and active session tracking', async () => {
    const { ctx, tempData, baseUrl } = await setup();

    // Create wildcard group:* deny rule and exact allow/always rule for group:10001
    const r1 = await apiFetch(`${baseUrl}/api/ext/ext-session-rules/rules`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'group:*', name: '默认群拦截', enabled: true, mode: 'deny' }),
    });
    expect(r1.status).toBe(200);

    const r2 = await apiFetch(`${baseUrl}/api/ext/ext-session-rules/rules`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'group:10001', name: '白名单群', enabled: true, mode: 'allow', wakeMode: 'always' }),
    });
    expect((await r2.json()).ok).toBe(true);

    // 规则现在由核心 governance 持久化到 data/governance.json
    const rulesFile = path.join(tempData, 'governance.json');
    expect(fs.existsSync(rulesFile)).toBe(true);

    // group:10001 hits exact allow/always rule -> admitted even without @Bot
    const m1 = makeEvent({ sessionId: 'group:10001', text: 'hello' });
    expect(await admitted(ctx, m1.event)).toBe(true);

    // group:99999 falls back to group:* deny -> blocked even with @Bot
    const m2 = makeEvent({ sessionId: 'group:99999', isAtBot: true, text: 'hello' });
    expect(await admitted(ctx, m2.event)).toBe(false);
    expect(m2.replies.length).toBe(0);

    // GET /active shows both sessions with matchedRule
    const activeRes = await (await apiFetch(`${baseUrl}/api/ext/ext-session-rules/active`)).json();
    expect(activeRes.sessions.length).toBe(2);
    const s1 = activeRes.sessions.find((s: any) => s.sessionId === 'group:10001');
    const s2 = activeRes.sessions.find((s: any) => s.sessionId === 'group:99999');
    expect(s1.matchedRule).toBe('group:10001');
    expect(s2.matchedRule).toBe('group:*');

    // Delete exact rule -> group:10001 now falls back to group:* deny
    const delRes = await (await apiFetch(`${baseUrl}/api/ext/ext-session-rules/rules/${encodeURIComponent('group:10001')}`, {
      method: 'DELETE',
      // CSRF 防护要求非 GET 请求带同源 Origin（浏览器 same-origin fetch 会自动带）
      headers: { Origin: new URL(baseUrl).origin },
    })).json();
    expect(delRes.deleted).toBe(true);

    const m3 = makeEvent({ sessionId: 'group:10001', isAtBot: true, text: 'after delete' });
    expect(await admitted(ctx, m3.event)).toBe(false);

    // Disabled exact rule (enabled: false) also falls back to wildcard group:* deny
    await apiFetch(`${baseUrl}/api/ext/ext-session-rules/rules`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'group:10001', enabled: false, mode: 'allow', wakeMode: 'always' }),
    });
    const m4 = makeEvent({ sessionId: 'group:10001', isAtBot: true, text: 'disabled exact' });
    expect(await admitted(ctx, m4.event)).toBe(false);
  });

  it('enforces wakeMode overrides: command_only, always, at_only, and inherit', async () => {
    const { ctx, baseUrl } = await setup();

    // command_only on group:cmd
    await apiFetch(`${baseUrl}/api/ext/ext-session-rules/rules`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'group:cmd', enabled: true, mode: 'allow', wakeMode: 'command_only' }),
    });

    const plain = makeEvent({ sessionId: 'group:cmd', isAtBot: true, text: '普通聊天' });
    expect(await admitted(ctx, plain.event)).toBe(false);
    expect(plain.replies.length).toBe(0);

    // 斜杠在 command_only 下照常放行：守卫不拦，0-token 控制面直通（不进模型回合）
    const slash = makeEvent({ sessionId: 'group:cmd', isAtBot: false, text: '/sid' });
    expect(await admitted(ctx, slash.event)).toBe(true);
    expect(await ctx.pipeline.handleControl(slash.event)).toBe(true);
    expect(String(slash.replies[0])).toContain('group:cmd');

    // at_only on group:at
    await apiFetch(`${baseUrl}/api/ext/ext-session-rules/rules`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'group:at', enabled: true, mode: 'allow', wakeMode: 'at_only' }),
    });
    const noAt = makeEvent({ sessionId: 'group:at', isAtBot: false, text: '闲聊' });
    expect(await admitted(ctx, noAt.event)).toBe(false);

    const withReply = makeEvent({ sessionId: 'group:at', isReplyToBot: true, text: '引用回复' });
    expect(await admitted(ctx, withReply.event)).toBe(true);

    // v2.1.11 移除了 v1 waiter（`waitSession` / `hasSessionWaiter`）：不再有「挂起等待」
    // 旁路，at_only 只放行显式 @Bot / 回复 Bot / 斜杠。这里按守卫口径重新表达：
    // 非 @ 的普通消息被拦，回复 Bot 的消息放行。
    const waiterMsg = makeEvent({ sessionId: 'group:at', isAtBot: false, text: '多轮回答' });
    expect(await admitted(ctx, waiterMsg.event)).toBe(false);
    const waiterReply = makeEvent({ sessionId: 'group:at', isReplyToBot: true, text: '多轮回答' });
    expect(await admitted(ctx, waiterReply.event)).toBe(true);

    // inherit delegates to chat-gate (private passes, plain group blocked)
    await apiFetch(`${baseUrl}/api/ext/ext-session-rules/rules`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'private:*', enabled: true, mode: 'allow', wakeMode: 'inherit' }),
    });
    const priv = makeEvent({ chatType: 'private', sessionId: 'private:u9', text: '私聊你好' });
    expect(await admitted(ctx, priv.event)).toBe(true);
  });


  it('enforces sliding-window rateLimitPerMin and sends cooldown notice when exceeded', async () => {
    const { ctx, baseUrl } = await setup({ defaultRateLimitPerMin: 10 });

    await apiFetch(`${baseUrl}/api/ext/ext-session-rules/rules`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'group:rate', enabled: true, mode: 'allow', wakeMode: 'always', rateLimitPerMin: 2 }),
    });

    const m1 = makeEvent({ sessionId: 'group:rate', text: 'msg 1' });
    const m2 = makeEvent({ sessionId: 'group:rate', text: 'msg 2' });
    const m3 = makeEvent({ sessionId: 'group:rate', text: 'msg 3' });
    expect(await admitted(ctx, m1.event)).toBe(true);
    expect(await admitted(ctx, m2.event)).toBe(true);
    expect(await admitted(ctx, m3.event)).toBe(false);

    expect(m3.replies.length).toBe(1);
    expect(String(m3.replies[0])).toContain('秒后再叫我');

    // Blocked messages under command_only must not consume rate limit
    await apiFetch(`${baseUrl}/api/ext/ext-session-rules/rules`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'group:cmdrate', enabled: true, mode: 'allow', wakeMode: 'command_only', rateLimitPerMin: 1 }),
    });
    expect(await admitted(ctx, makeEvent({ sessionId: 'group:cmdrate', text: 'chat 1' }).event)).toBe(false);
    expect(await admitted(ctx, makeEvent({ sessionId: 'group:cmdrate', text: 'chat 2' }).event)).toBe(false);
    const sidAfterChat = makeEvent({ sessionId: 'group:cmdrate', text: '/sid' });
    // 守卫仍放行（上面两条被 command_only 拦下、未占限流名额），随后 0-token 控制面直通
    expect(await admitted(ctx, sidAfterChat.event)).toBe(true);
    expect(await ctx.pipeline.handleControl(sidAfterChat.event)).toBe(true);
    expect(String(sidAfterChat.replies[0])).toContain('sessionId: group:cmdrate');

    // Sliding window expires after 60s and allows new requests
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    try {
      const m4 = makeEvent({ sessionId: 'group:rate', text: 'msg after cooldown' });
      expect(await admitted(ctx, m4.event)).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }

    // rateLimitPerMin: 0 disables rate limiting even when defaultRateLimitPerMin > 0
    await apiFetch(`${baseUrl}/api/ext/ext-session-rules/rules`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'group:unlimited', enabled: true, mode: 'allow', wakeMode: 'always', rateLimitPerMin: 0 }),
    });
    for (let i = 0; i < 4; i++) {
      expect(await admitted(ctx, makeEvent({ sessionId: 'group:unlimited', text: `u${i}` }).event)).toBe(true);
    }
  });

  it('applies modelOverride, personaId, and disabledPlugins via turn rule without later-rule overwrite', async () => {
    const { ctx, baseUrl } = await setup();
    const alphaRuns: string[] = [];
    const betaRuns: string[] = [];

    // Register two resident tools belonging to distinct named plugins
    ctx.plugin({
      name: 'plugin-alpha',
      inject: ['pipeline'],
      apply(c: Context) {
        c.pipeline.registerTool({
          name: 'alpha_tool', slashCommand: 'alpha', resident: true, description: 'alpha',
          parameters: { type: 'object', properties: {} },
          async execute() { alphaRuns.push('alpha'); return 'a'; },
        });
      },
    });
    ctx.plugin({
      name: 'plugin-beta',
      inject: ['pipeline'],
      apply(c: Context) {
        c.pipeline.registerTool({
          name: 'beta_tool', slashCommand: 'beta', resident: true, description: 'beta',
          parameters: { type: 'object', properties: {} },
          async execute() { betaRuns.push('beta'); return 'b'; },
        });
      },
    });
    await new Promise((r) => setTimeout(r, 10));

    // v2 用显式回合规则取代 v1 decide 优先级链：按注册顺序「首个写入者锁定」，
    // 后注册的规则（原 priority 50 的位置）只能观察，不能覆盖已写入字段。
    let seenPersona = '';
    let seenDecidedBy: Record<string, string> = {};
    ctx.pipeline.registerTurnRule({
      id: 'mock-persona',
      resolve(req) {
        seenPersona = req.decision.personaId ?? '';
        seenDecidedBy = { ...req.decision.decidedBy };
        // 尝试覆盖已被 ext-session-rules 锁定的字段：必须被 pipeline 忽略
        return { personaId: 'fallback' };
      },
    });

    await apiFetch(`${baseUrl}/api/ext/ext-session-rules/rules`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'group:vip',
        enabled: true,
        mode: 'allow',
        wakeMode: 'always',
        modelOverride: { uid: 'cheap/fast-model', params: { temperature: 0.3 } },
        personaId: 'vip-persona',
        disabledPlugins: ['plugin-beta'],
      }),
    });

    const vip = makeEvent({ sessionId: 'group:vip', text: '测试决策' });
    // 治理守卫放行（allow/always）才会进入模型回合；v1 的 llm.requests 计数即此判定
    expect(await admitted(ctx, vip.event)).toBe(true);

    // 用真实 `runTurnRules` 跑一遍回合规则，断言最终 decision（等价于 v1 交给 LLM 的请求字段）
    const decision: Decision = { decidedBy: {} };
    const req: PipelineRequest = {
      event: vip.event, decision, contextSlots: {}, tools: [], history: [],
    };
    expect(await ctx.pipeline.runTurnRules(req)).toBeUndefined();

    expect(decision.model).toEqual({ uid: 'cheap/fast-model', params: { temperature: 0.3 } });
    expect(decision.personaId).toBe('vip-persona');
    expect(seenPersona).toBe('vip-persona');
    expect(seenDecidedBy.personaId).toBe('ext-session-rules');
    expect(seenDecidedBy.model).toBe('ext-session-rules');
    expect(seenDecidedBy.allowedTools).toBe('ext-session-rules');
    expect(decision.decidedBy.personaId).toBe('ext-session-rules');

    // disabledPlugins 只裁掉 plugin-beta 的工具；等价于 v1 请求里的 tools 列表
    const toolNames = ctx.pipeline.selectTools(vip.event, decision, false).tools.map((t) => t.name);
    expect(toolNames).toContain('alpha_tool');
    expect(toolNames).not.toContain('beta_tool');
    expect(decision.allowedTools).toContain('alpha_tool');
    expect(decision.allowedTools).not.toContain('beta_tool');

    const blockedSlash = makeEvent({ sessionId: 'group:vip', text: '/beta' });
    expect(await ctx.pipeline.handleControl(blockedSlash.event)).toBe(true);
    expect(String(blockedSlash.replies[0])).toContain('禁用');
    expect(betaRuns).toEqual([]);

    const allowedSlash = makeEvent({ sessionId: 'group:vip', text: '/alpha' });
    expect(await ctx.pipeline.handleControl(allowedSlash.event)).toBe(true);
    expect(alphaRuns).toEqual(['alpha']);
  });

  it('does not expose a fake /reset command without a real working-memory reset path', async () => {
    const { ctx } = await setup();
    const resetSessions: string[] = [];
    ctx.on('bot/session-reset', (sid) => { resetSessions.push(sid); });

    expect(ctx.pipeline.listTools().some((tool) => tool.name === 'session_reset')).toBe(false);
    const attempt = makeEvent({
      sessionId: 'group:sec', senderId: 'bot-admin', senderRole: 'member', text: '/reset',
    });
    // 删除假成功指令后不再消费 /reset，也不会广播一个没有真实效果的“已重置”。
    expect(await ctx.pipeline.handleControl(attempt.event)).toBe(false);
    expect(resetSessions).toEqual([]);
    expect(attempt.replies).toEqual([]);
  });

  it('cleans up filters, tools, and routes on hot unload', async () => {
    const { ctx, fork, baseUrl } = await setup();
    await apiFetch(`${baseUrl}/api/ext/ext-session-rules/rules`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'group:unload', enabled: true, mode: 'deny' }),
    });
    // 另建一条不随卸载删除的治理规则，用于证明回合规则本身会随插件注销
    await apiFetch(`${baseUrl}/api/ext/ext-session-rules/rules`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'group:keep', enabled: true, mode: 'allow', wakeMode: 'always', personaId: 'kept-persona' }),
    });
    expect(await admitted(ctx, makeEvent({ sessionId: 'group:unload', isAtBot: true, text: 'blocked' }).event)).toBe(false);

    // 卸载前回合规则生效
    const beforeDecision: Decision = { decidedBy: {} };
    await ctx.pipeline.runTurnRules({
      event: makeEvent({ sessionId: 'group:keep', text: 'keep' }).event,
      decision: beforeDecision, contextSlots: {}, tools: [], history: [],
    });
    expect(beforeDecision.personaId).toBe('kept-persona');

    await fork.dispose();
    // 治理规则属于核心，不随插件卸载消失；先删规则再验证 @Bot 可放行
    ctx.governance.deleteRule('group:unload');
    expect(await admitted(ctx, makeEvent({ sessionId: 'group:unload', isAtBot: true, text: 'now allowed' }).event)).toBe(true);
    expect(ctx.pipeline.listTools().some((t) => t.name === 'session_sid')).toBe(false);
    expect(ctx.pipeline.listTools().some((t) => t.name === 'session_reset')).toBe(false);
    // 扩展页路由同样随插件卸载注销
    expect((await apiFetch(`${baseUrl}/api/ext/ext-session-rules/rules`)).status).toBe(404);

    // v2.1.11：v1 filter/decide 链已删除，插件的回合规则同样必须随卸载注销——
    // group:keep 规则仍在 governance 中，但不再写入 decision。
    expect(ctx.governance.getRule('group:keep', 'group')?.personaId).toBe('kept-persona');
    const afterDecision: Decision = { decidedBy: {} };
    await ctx.pipeline.runTurnRules({
      event: makeEvent({ sessionId: 'group:keep', text: 'keep' }).event,
      decision: afterDecision, contextSlots: {}, tools: [], history: [],
    });
    expect(afterDecision.personaId).toBeUndefined();
    expect(afterDecision.decidedBy.personaId).toBeUndefined();
  });
});

describe('ext-session-rules v2.1.4: catalogs / simulate / variables', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  async function setup() {
    const tempData = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-session-rules-v214-'));
    cleanups.push(() => fs.rmSync(tempData, { recursive: true, force: true }));
    fs.writeFileSync(path.join(tempData, 'admins.json'), JSON.stringify([{ platform: 'onebot', uid: 'bot-admin' }]), 'utf8');
    fs.writeFileSync(path.join(tempData, 'model-catalog.json'), JSON.stringify({
      'openai/gpt-4o-mini': { manual: true },
      'deepseek-chat': { manual: true },
    }), 'utf8');
    const ctx = new Context();
    await ctx.plugin(lifecyclePlugin, { dataDir: tempData, safeMode: false, registerSignalHandlers: false });
    await ctx.plugin(authPlugin, { adminsPath: path.join(tempData, 'admins.json') });
    await ctx.plugin(pipelinePlugin, {});
    await ctx.plugin(governancePlugin, { dataDir: tempData, defaultRateLimitPerMin: 12 });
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
    ctx.provide('storage', { dataDir: tempData } as never);
    ctx.provide('cognitive', {
      personas: {
        list: () => [
          { id: 'kenshio', name: '栞汐' },
          { id: 'coder', name: 'Coder' },
        ],
      },
    });
    const fork = ctx.plugin(
      { name: extSessionRules.name, inject: extSessionRules.inject.required, apply: extSessionRules.apply },
      { __dataDir: tempData },
    );
    await new Promise((r) => setTimeout(r, 20));
    return { ctx, fork, baseUrl: `http://127.0.0.1:${port}` };
  }

  it('SESS-V214-01: collects model/persona catalogs safely and degrades to empty arrays', async () => {
    const { baseUrl } = await setup();
    const res = await (await apiFetch(`${baseUrl}/api/ext/ext-session-rules/rules`)).json();
    expect(res.models).toEqual(['deepseek-chat', 'openai/gpt-4o-mini']);
    expect(res.personas).toEqual(['coder', 'kenshio']);
    expect(res.personaLabels).toEqual({ coder: 'Coder', kenshio: '栞汐' });
  });

  it('SESS-V214-02: persists variables and full modelOverride.params, and /simulate explains the effective decision', async () => {
    const { baseUrl } = await setup();
    const save = await (await apiFetch(`${baseUrl}/api/ext/ext-session-rules/rules`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'group:20002', name: '预演群', enabled: true, mode: 'allow', wakeMode: 'at_only',
        rateLimitPerMin: 5, personaId: 'coder',
        modelOverride: { uid: 'deepseek-chat', params: { temperature: 0.4, maxTokens: 512, topP: 0.9 } },
        disabledPlugins: ['plugin-demo'],
        variables: { topic: 'release', owner: 'alice' },
      }),
    })).json();
    expect(save.ok).toBe(true);
    expect(save.rule.variables).toEqual({ topic: 'release', owner: 'alice' });
    expect(save.rule.modelOverride.params).toEqual({ temperature: 0.4, maxTokens: 512, topP: 0.9 });

    const sim = await (await apiFetch(`${baseUrl}/api/ext/ext-session-rules/simulate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'group:20002', chatType: 'group' }),
    })).json();
    expect(sim.ok).toBe(true);
    expect(sim.matchedRule).toBe('group:20002');
    expect(sim.effective.mode).toBe('allow');
    expect(sim.effective.wakeMode).toBe('at_only');
    expect(sim.effective.rateLimitPerMin).toBe(5);
    expect(sim.effective.modelUid).toBe('deepseek-chat');
    expect(sim.effective.personaId).toBe('coder');
    expect(sim.effective.disabledPlugins).toEqual(['plugin-demo']);
    expect(sim.effective.allowedTools).not.toContain('command_help');

    const missing = await (await apiFetch(`${baseUrl}/api/ext/ext-session-rules/simulate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: '' }),
    })).json();
    expect(missing.ok).toBe(false);
  });
});
