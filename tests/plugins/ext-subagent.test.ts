import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  Context,
  type ChatRequest,
  type ChatResult,
  type LlmService,
  type ReplyContent,
  type UnifiedMessageEvent,
} from '../../src/contracts.ts';
import * as authPlugin from '../../src/plugins/auth.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import * as governancePlugin from '../../src/plugins/governance/index.ts';
import * as extSessionRules from '../../plugins/ext-session-rules.ts';
import { createFakeLlm, createLiveHarness, groupEvent } from '../engine/live-harness.ts';
import * as extSubagent from '../../plugins/ext-subagent.ts';

let caseSeq = 0;
const tempDirs: string[] = [];
function makeDirs(admins: { platform: string; uid: string }[] = [{ platform: 'onebot', uid: 'admin-1' }]) {
  // 测试数据写系统临时目录并在 afterAll 清理，避免污染仓库 `data/cache`。
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `kenshio-subagent-${Date.now()}-${++caseSeq}-`));
  tempDirs.push(base);
  const dataDir = path.join(base, 'plugin-data');
  const adminsPath = path.join(base, 'admins.json');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(adminsPath, JSON.stringify(admins), 'utf8');
  return { base, dataDir, adminsPath };
}

afterAll(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeEvent(opts: Partial<UnifiedMessageEvent> = {}): { event: UnifiedMessageEvent; replies: ReplyContent[] } {
  const replies: ReplyContent[] = [];
  const event: UnifiedMessageEvent = {
    platform: 'onebot',
    chatType: 'group',
    sessionId: 'onebot:group:100',
    senderId: 'user-guest',
    senderName: 'Guest',
    isAtBot: true,
    isReplyToBot: false,
    text: 'hello',
    async reply(content) { replies.push(content); },
    ...opts,
  };
  return { event, replies };
}

async function createSubagentTestEnv(opts: {
  config?: Record<string, any>;
  preloadAgents?: any[];
  admins?: { platform: string; uid: string }[];
  onChat: (req: ChatRequest) => Promise<ChatResult> | ChatResult;
}) {
  const dirs = makeDirs(opts.admins);
  if (opts.preloadAgents) {
    fs.writeFileSync(path.join(dirs.dataDir, 'agents.json'), JSON.stringify(opts.preloadAgents), 'utf8');
  }
  const ctx = new Context();
  const routes = new Map<string, (req: any, res: any) => any>();
  const pages: any[] = [];
  const chatCalls: ChatRequest[] = [];

  await ctx.plugin(authPlugin, { adminsPath: dirs.adminsPath });
  await ctx.plugin(pipelinePlugin, {});

  const llm: LlmService = {
    async chat(req) {
      chatCalls.push({
        ...req,
        messages: structuredClone(req.messages),
        tools: req.tools ? structuredClone(req.tools) : undefined,
      });
      return opts.onChat(req);
    },
    resolveModelInfo(_task, model) {
      return {
        uid: model ?? 'fake/chat',
        contextWindow: 128_000,
        maxTokens: 2048,
        capabilities: {
          vision: true,
          tools: true,
          jsonMode: true,
          reasoning: false,
          embedding: false,
        },
      };
    },
    async judge() { return {}; },
    async embed() { return { vectors: [], profile: {} as any }; },
    async transcribe() { throw new Error('ASR not configured'); },
    embedProfile() { return undefined; },
  };
  ctx.provide('llm', llm);
  ctx.provide('webui', {
    registerPage(page: any) { pages.push(page); return () => {}; },
    registerRoute(_plugin: string, method: string, subPath: string, handler: (req: any, res: any) => any) {
      routes.set(`${method.toUpperCase()} ${subPath}`, handler);
      return () => {};
    },
    registerAction() { return () => {}; },
    registerAuthHook() { return () => {}; },
  } as any);

  const pluginScope = await ctx.plugin(
    { name: extSubagent.name, inject: extSubagent.inject.required, apply: extSubagent.apply },
    { ...(opts.config ?? {}), __dataDir: dirs.dataDir },
  );

  return { ctx, dirs, routes, pages, chatCalls, pluginScope };
}

describe('ext-subagent plugin', () => {
  it('satisfies plugin metadata, line budget (<= 470), and WebUI CRUD + agents.json persistence', async () => {
    expect(extSubagent.name).toBe('ext-subagent');
    expect(extSubagent.inject).toEqual({ required: ['pipeline', 'llm', 'webui'] });
    expect(extSubagent.schema.fields.maxTurns.default).toBe(4);
    expect(extSubagent.schema.fields.timeoutMs.default).toBe(45000);

    const srcPath = path.resolve('plugins', 'ext-subagent.ts');
    const src = fs.readFileSync(srcPath, 'utf8');
    // P4.3: signal 透传 / auth fail-closed / runId 防覆盖 / 代理数上限带来约 30 行增量。
    expect(src.replace(/\r?\n$/, '').split(/\r?\n/).length).toBeLessThanOrEqual(470);

    const { ctx, dirs, routes, pages, pluginScope } = await createSubagentTestEnv({
      config: { timeoutMs: 300_000 }, // verify clamped to 120000
      onChat: () => ({ text: 'ok' }),
    });

    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatchObject({ pluginName: 'ext-subagent', title: '子代理编排', group: 'extension', icon: '🤖', view: 'subagent' });

    const postAgents = routes.get('POST /agents')!;
    const getAgents = routes.get('GET /agents')!;
    const delAgent = routes.get('DELETE /agents/:id')!;

    const created = postAgents({
      body: {
        id: 'translator',
        name: '翻译子代理',
        description: '严谨中英互译',
        prompt: '你是一名严谨的译者',
        triggers: ['翻译'],
        allowedTools: ['delegate_translator', 'delegate_other', 'dict_lookup'],
      },
    }, {});
    expect(created.ok).toBe(true);
    // POST automatically strips delegate_* from allowedTools
    expect(created.agent.allowedTools).toEqual(['dict_lookup']);

    const toolInfo = ctx.pipeline.listTools().find((t) => t.name === 'delegate_translator');
    expect(toolInfo).toBeDefined();
    expect(toolInfo!.spec.timeoutMs).toBe(120_000);
    expect(toolInfo!.spec.triggers).toEqual(['翻译']);

    expect(JSON.parse(fs.readFileSync(path.join(dirs.dataDir, 'agents.json'), 'utf8'))).toHaveLength(1);
    expect(getAgents({}, {}).agents).toHaveLength(1);

    expect(delAgent({ params: { id: 'translator' } }, {}).ok).toBe(true);
    expect(ctx.pipeline.listTools().some((t) => t.name === 'delegate_translator')).toBe(false);
    await pluginScope.dispose();
  });

  it('SANDBOX-01: 子代理工具白名单允许 sandbox_exec 与 workspace_*（特权工具仍默认拒绝）', async () => {
    const { routes, pluginScope } = await createSubagentTestEnv({ onChat: () => ({ text: 'ok' }) });
    const postAgents = routes.get('POST /agents')!;
    const created = postAgents({
      body: {
        id: 'coder',
        name: '代码子代理',
        description: '写代码、跑沙箱、产出文件',
        prompt: '你是执行型子代理',
        allowedTools: ['sandbox_exec', 'workspace_write', 'workspace_read', 'workspace_list', 'workspace_send_file'],
        triggers: ['写代码'],
      },
    }, {});
    expect(created.ok).toBe(true);
    expect(created.agent.allowedTools).toEqual([
      'sandbox_exec', 'workspace_write', 'workspace_read', 'workspace_list', 'workspace_send_file',
    ]);

    // 特权工具仍按默认 deny-list 剔除，只有沙箱/工作区工具被保留。
    const denied = postAgents({
      body: {
        id: 'ops',
        name: '运维子代理',
        description: '越权测试',
        prompt: 'x',
        allowedTools: ['ops_reload_plugin', 'sandbox_exec'],
        triggers: ['运维'],
      },
    }, {});
    expect(denied.agent.allowedTools).toEqual(['sandbox_exec']);
    await pluginScope.dispose();
  });

  it('delegates multi-turn tool loop, strips tools on final turn to force summary, and never pollutes main session L1 history', async () => {
    let subTurn = 0;
    const dirs = makeDirs();
    const chatCalls: ChatRequest[] = [];
    const fakeLlm = createFakeLlm();
    fakeLlm.service.chat = async (req: ChatRequest): Promise<ChatResult> => {
      chatCalls.push({
        ...req,
        messages: structuredClone(req.messages),
        tools: req.tools ? structuredClone(req.tools) : undefined,
      });
      if (req.sessionId?.startsWith('subagent:researcher:')) {
        subTurn++;
        if (subTurn === 1) {
          return { text: '', toolCalls: [{ id: 's1', name: 'fetch_doc', args: { topic: 'cordis' } }] };
        }
        if (subTurn === 2) {
          return { text: '', toolCalls: [{ id: 's2', name: 'calc_score', args: { v: 99 } }] };
        }
        // Turn 3 is final turn (maxTurns = 3): tools MUST be undefined
        return { text: '精简汇总：Kenshio 基于 Cordis 微内核，评分 99。' };
      }
      // Main agent
      if (req.messages.some((m) => m.role === 'tool')) {
        const toolMsg = req.messages.find((m) => m.role === 'tool')!;
        return { text: `主回复已收到摘要 -> ${toolMsg.content}` };
      }
      if (String(req.messages.at(-1)?.content).includes('深度调研')) {
        return { text: '', toolCalls: [{ id: 'm1', name: 'delegate_researcher', args: { task: '调研 Kenshio 架构' } }] };
      }
      return { text: '第二轮普通回复' };
    };

    // v2：主回合必须走真实 ingress→actor→8 节点→reason-loop 主链（子代理自己的多轮
    // 子循环也在这条链里展开）。已删除的 v1 `pipeline.dispatch` 不能再用。
    const h = await createLiveHarness({ llm: fakeLlm });
    try {
      const routes = new Map<string, (req: any, res: any) => any>();
      h.ctx.provide('webui', {
        registerPage: () => () => {},
        registerRoute(_plugin: string, method: string, subPath: string, handler: (req: any, res: any) => any) {
          routes.set(`${method.toUpperCase()} ${subPath}`, handler);
          return () => {};
        },
        registerAction: () => () => {},
        registerAuthHook: () => () => {},
      } as never);
      await h.ctx.plugin(
        { name: extSubagent.name, inject: extSubagent.inject.required, apply: extSubagent.apply },
        { __dataDir: dirs.dataDir },
      );

      h.ctx.pipeline.registerTool({
        name: 'fetch_doc',
        description: '读取技术文档',
        parameters: { type: 'object', properties: { topic: { type: 'string' } } },
        async execute({ topic }) { return `INTERNAL_DOC_RAW:${topic}`; },
      });
      h.ctx.pipeline.registerTool({
        name: 'calc_score',
        description: '计算评分',
        parameters: { type: 'object', properties: { v: { type: 'number' } } },
        async execute({ v }) { return `INTERNAL_SCORE:${v}`; },
      });

      routes.get('POST /agents')!({
        body: {
          id: 'researcher',
          name: '研究子代理',
          description: '执行多轮资料调研并返回精简结论',
          prompt: '专注研究并输出简短结论',
          model: { uid: 'reasoning-slot', params: { temperature: 0.2 } },
          allowedTools: ['fetch_doc', 'calc_score'],
          triggers: ['深度调研'],
          maxTurns: 3,
        },
      }, {});

      // Turn 1: triggers delegate_researcher
      await h.send(groupEvent({
        groupId: '555',
        sessionId: 'group:555',
        messageId: 'm-subagent-delegate-1',
        text: '请帮我深度调研 Kenshio',
      }));
      // 主会话只收到「子代理汇总」，内部工具日志一律不外泄到回包
      expect(h.delivered).toHaveLength(1);
      expect((h.delivered[0]!.content as { text?: string }).text).toBe(
        '主回复已收到摘要 -> 精简汇总：Kenshio 基于 Cordis 微内核，评分 99。',
      );

      // Inspect subagent LLM calls
      const subCalls = chatCalls.filter((c) => c.sessionId?.startsWith('subagent:researcher:'));
      expect(subCalls).toHaveLength(3);
      expect(subCalls[0].model).toEqual({ uid: 'reasoning-slot', params: { temperature: 0.2 } });
      expect(subCalls[0].task).toBe('chat');
      expect(subCalls[0].systemPrompt).toBe('专注研究并输出简短结论');
      expect(subCalls[0].signal).toBeInstanceOf(AbortSignal);
      expect(subCalls[0].tools?.map((t) => t.name)).toEqual(['calc_score', 'fetch_doc']);
      // Final turn MUST strip tools to force final summary, and append a user-role instruction
      expect(subCalls[2].tools).toBeUndefined();
      expect(subCalls[2].messages.at(-1)).toMatchObject({ role: 'user' });
      expect(String(subCalls[2].messages.at(-1)?.content)).toContain('汇总最终结论');

      // Turn 2 in same main session: verify L1 history is NOT polluted with subagent internal tool logs
      await h.send(groupEvent({
        groupId: '555',
        sessionId: 'group:555',
        messageId: 'm-subagent-delegate-2',
        text: '继续聊点别的',
      }));
      const turn2MainReq = chatCalls.at(-1)!;
      // v2 没有 v1 的可变会话历史：近期现场窗作为第一条 user 历史消息，
      // systemPrompt 只承载 S1；动态工作记忆与当前刺激后续 messages。
      expect(String(turn2MainReq.messages[0]?.content)).toContain('近期现场窗');
      const serializedHistory = JSON.stringify({
        systemPrompt: turn2MainReq.systemPrompt ?? '',
        messages: turn2MainReq.messages,
      });
      expect(serializedHistory).toContain('精简汇总');
      expect(serializedHistory).not.toContain('INTERNAL_DOC_RAW');
      expect(serializedHistory).not.toContain('INTERNAL_SCORE');
      expect(serializedHistory).not.toContain('fetch_doc');
    } finally {
      await h.close();
    }
  });


  it('透传子代理工具产出的图片与文件（与主回合 ReplyContent 通道一致）', async () => {
    const { ctx, routes, pluginScope } = await createSubagentTestEnv({
      onChat: (req) => {
        if (req.sessionId?.startsWith('subagent:chart:')) {
          return req.tools?.length
            ? { text: '', toolCalls: [{ id: 'chart-1', name: 'render_chart', args: {} }] }
            : { text: '图表与表格已生成。' };
        }
        return { text: '主代理收到。' };
      },
    });
    ctx.pipeline.registerTool({
      name: 'render_chart',
      description: '生成图表与表格',
      parameters: { type: 'object', properties: {} },
      async execute() {
        return {
          text: '图表与表格已生成。',
          images: ['file:///tmp/chart.png'],
          files: [{ file: '/tmp/report.xlsx', name: 'report.xlsx' }],
        };
      },
    });
    routes.get('POST /agents')!({
      body: {
        id: 'chart',
        name: '图表子代理',
        description: '画图并导出表格',
        prompt: '你是图表助手',
        allowedTools: ['render_chart'],
        triggers: ['画图'],
        maxTurns: 2,
      },
    }, {});
    const { event } = makeEvent({ text: '帮我画图' });

    const out = await ctx.pipeline.invokeTool('delegate_chart', { task: '画一张趋势图' }, event);
    expect(typeof out).not.toBe('string');
    expect(out).toMatchObject({
      text: '图表与表格已生成。',
      images: ['file:///tmp/chart.png'],
      files: [{ file: '/tmp/report.xlsx', name: 'report.xlsx' }],
    });
    await pluginScope.dispose();
  });

  it('blocks recursive delegate_* calls and enforces chatType scope & adminOnly permission isolation', async () => {
    const executedTools: string[] = [];
    let callStep = 0;

    // Preload agents.json with delegate_* deliberately injected to verify runtime defense-in-depth
    const { ctx, chatCalls, pluginScope } = await createSubagentTestEnv({
      preloadAgents: [
        {
          id: 'alpha',
          name: 'Alpha',
          description: 'Alpha Agent',
          prompt: 'Alpha prompt',
          allowedTools: ['delegate_alpha', 'delegate_beta', 'public_info', 'private_notes', 'admin_ops'],
          triggers: ['alpha'],
          maxTurns: 2,
          enabled: true,
        },
        {
          id: 'beta',
          name: 'Beta',
          description: 'Beta Agent',
          prompt: 'Beta prompt',
          allowedTools: ['public_info'],
          triggers: ['beta'],
          maxTurns: 2,
          enabled: true,
        },
      ],
      onChat: (req) => {
        if (req.sessionId?.startsWith('subagent:alpha:')) {
          callStep++;
          if (callStep === 1) {
            // Attempt forbidden delegate_beta, private_notes, admin_ops AND allowed public_info
            return {
              text: '',
              toolCalls: [
                { id: 'c1', name: 'delegate_beta', args: { task: 'recurse!' } },
                { id: 'c2', name: 'private_notes', args: {} },
                { id: 'c3', name: 'admin_ops', args: {} },
                { id: 'c4', name: 'public_info', args: {} },
              ],
            };
          }
          if (callStep === 2) {
            return { text: 'group-guest-done' };
          }
          if (callStep === 3) {
            // Second run as private admin: invoke private_notes and admin_ops
            return {
              text: '',
              toolCalls: [
                { id: 'a1', name: 'private_notes', args: {} },
                { id: 'a2', name: 'admin_ops', args: {} },
              ],
            };
          }
          return { text: 'private-admin-done' };
        }
        return { text: 'unexpected' };
      },
    });

    ctx.pipeline.registerTool({
      name: 'public_info', scope: 'all', description: '公开工具', parameters: { type: 'object', properties: {} },
      async execute() { executedTools.push('public_info'); return 'ok-public'; },
    });
    ctx.pipeline.registerTool({
      name: 'private_notes', scope: 'private', description: '仅私聊工具', parameters: { type: 'object', properties: {} },
      async execute() { executedTools.push('private_notes'); return 'ok-private'; },
    });
    ctx.pipeline.registerTool({
      name: 'admin_ops', scope: 'all', adminOnly: true, description: '仅管理员工具', parameters: { type: 'object', properties: {} },
      async execute() { executedTools.push('admin_ops'); return 'ok-admin'; },
    });

    // 1. Group chat + non-admin (even with senderRole: 'owner', must NOT get adminOnly!)
    const groupGuest = makeEvent({ chatType: 'group', senderId: 'group-owner-not-bot-admin', senderRole: 'owner' }).event;
    const resGuest = await ctx.pipeline.invokeTool('delegate_alpha', { task: 'test isolation' }, groupGuest);
    expect(resGuest).toBe('group-guest-done');

    // Check tools exposed to LLM in group/guest run: ONLY public_info
    expect(chatCalls[0].tools?.map((t) => t.name)).toEqual(['public_info']);
    expect(executedTools).toEqual(['public_info']);
    // Verify rejection messages fed back in turn 2
    const turn2Msgs = JSON.stringify(chatCalls[1].messages);
    expect(turn2Msgs).toContain('禁止子代理递归');

    // 2. Private chat + Bot admin (admin-1 in admins.json)
    executedTools.length = 0;
    const privAdmin = makeEvent({ chatType: 'private', sessionId: 'onebot:private:admin-1', senderId: 'admin-1' }).event;
    const resAdmin = await ctx.pipeline.invokeTool('delegate_alpha', { task: 'admin task' }, privAdmin);
    expect(resAdmin).toBe('private-admin-done');

    // Check tools exposed to LLM in private/admin run: still NO delegate_*!
    expect(chatCalls[2].tools?.map((t) => t.name)).toEqual(['admin_ops', 'private_notes', 'public_info']);
    expect(executedTools).toEqual(['private_notes', 'admin_ops']);

    await pluginScope.dispose();
  });

  it('intersects subagent tools with the current session disabledPlugins rule', async () => {
    const executed: string[] = [];
    const env = await createSubagentTestEnv({
      onChat: (req) => {
        if (req.sessionId?.startsWith('subagent:guarded:')) {
          if (!req.messages.some((message) => message.role === 'tool')) {
            return {
              text: '',
              toolCalls: [
                { id: 'g1', name: 'alpha_tool', args: {} },
                { id: 'g2', name: 'beta_tool', args: {} },
              ],
            };
          }
          return { text: 'guarded-done' };
        }
        return { text: 'ok' };
      },
    });
    const governanceScope = await env.ctx.plugin(governancePlugin, {
      dataDir: env.dirs.dataDir,
      defaultRateLimitPerMin: 0,
    });
    const sessionScope = await env.ctx.plugin(
      {
        name: extSessionRules.name,
        inject: extSessionRules.inject.required,
        apply: extSessionRules.apply,
      },
      { __dataDir: env.dirs.dataDir },
    );
    const alphaScope = await env.ctx.plugin({
      name: 'plugin-alpha',
      inject: ['pipeline'],
      apply(c: Context) {
        c.pipeline.registerTool({
          name: 'alpha_tool',
          description: 'allowed',
          parameters: { type: 'object', properties: {} },
          async execute() { executed.push('alpha_tool'); return 'alpha'; },
        });
      },
    });
    await env.ctx.plugin({
      name: 'plugin-beta',
      inject: ['pipeline'],
      apply(c: Context) {
        c.pipeline.registerTool({
          name: 'beta_tool',
          description: 'disabled',
          parameters: { type: 'object', properties: {} },
          async execute() { executed.push('beta_tool'); return 'beta'; },
        });
      },
    });
    env.ctx.governance.upsertRule({
      sessionId: 'onebot:group:100',
      enabled: true,
      mode: 'allow',
      wakeMode: 'always',
      disabledPlugins: ['plugin-beta'],
    });
    env.routes.get('POST /agents')!({
      body: {
        id: 'guarded',
        name: 'Guarded',
        description: 'Guarded agent',
        prompt: 'run guarded',
        allowedTools: ['alpha_tool', 'beta_tool'],
        triggers: [],
        maxTurns: 2,
      },
    }, {});

    const out = await env.ctx.pipeline.invokeTool(
      'delegate_guarded',
      { task: 'run' },
      makeEvent({ sessionId: 'onebot:group:100' }).event,
    );
    expect(out).toBe('guarded-done');
    expect(executed).toEqual(['alpha_tool']);
    const subCall = env.chatCalls.find((call) => call.sessionId?.startsWith('subagent:guarded:'))!;
    expect(subCall.tools?.map((item) => item.name)).toEqual(['alpha_tool']);

    await alphaScope.dispose();
    await sessionScope.dispose();
    await governanceScope.dispose();
    await env.pluginScope.dispose();
  });

  it('supports WebUI POST /agents/:id/test dry-run and leaves zero residual tools or in-flight tasks on unload', async () => {
    let slowAborted = false;
    const { ctx, routes, pluginScope } = await createSubagentTestEnv({
      onChat: async (req) => {
        if (String(req.messages[0]?.content) === 'slow-test') {
          return await new Promise<ChatResult>((resolve, reject) => {
            const t = setTimeout(() => resolve({ text: 'too-late' }), 1500);
            req.signal?.addEventListener('abort', () => {
              slowAborted = true;
              clearTimeout(t);
              reject(new Error('Aborted by unload'));
            }, { once: true });
          });
        }
        return { text: `试跑结论:${String(req.messages[0]?.content)}` };
      },
    });

    const postAgents = routes.get('POST /agents')!;
    const testRoute = routes.get('POST /agents/:id/test')!;

    postAgents({
      body: { id: 'qa', name: 'QA', description: 'QA Agent', prompt: 'Be concise', allowedTools: [], triggers: ['qa'] },
    }, {});

    expect(ctx.pipeline.listTools().some((t) => t.name === 'delegate_qa')).toBe(true);

    // Dry-run test
    const okRes = await testRoute({ params: { id: 'qa' }, body: { task: '检查日志', chatType: 'private' } }, {});
    expect(okRes.ok).toBe(true);
    expect(okRes.result).toBe('试跑结论:检查日志');
    expect(okRes.turnsUsed).toBe(1);
    expect(typeof okRes.durationMs).toBe('number');

    // Missing agent
    const badRes = await testRoute({ params: { id: 'nope' }, body: { task: 'x' } }, {});
    expect(badRes.ok).toBe(false);

    // Start slow dry-run then unload plugin -> must abort in-flight work and clean up delegate_* tools
    const pendingTest = testRoute({ params: { id: 'qa' }, body: { task: 'slow-test' } }, {});
    await new Promise((r) => setTimeout(r, 40));
    await pluginScope.dispose();

    const abortedRes = await pendingTest;
    expect(abortedRes.ok).toBe(false);
    expect(slowAborted).toBe(true);
    expect(ctx.pipeline.listTools().filter((t) => t.name.startsWith('delegate_'))).toHaveLength(0);

    // P4.2：子代理扩展页已迁入宿主 React 内置视图，不再依赖 iframe/Vue。
    const viewSource = fs.readFileSync(path.resolve('web', 'src', 'views', 'extensions', 'SubagentView.tsx'), 'utf8');
    expect(viewSource).toContain('extApi');
    expect(viewSource).toContain('agents');
  });
});

describe('ext-subagent: P2-9 privileged tool deny-list & test-route identity (regression)', () => {
  const PRIVILEGED = ['ops_reboot_bot', 'evolve_plugin', 'update_config', 'lifecycle_restart', 'normal_tool'];
  async function buildEnv(config: Record<string, any>, executed: string[]) {
    const env = await createSubagentTestEnv({
      config,
      onChat: (req) => {
        if (req.sessionId?.startsWith('subagent:ops:')) {
          if (!req.messages.some((m) => m.role === 'tool')) return { text: '', toolCalls: [{ id: 'c1', name: 'ops_reboot_bot', args: {} }] };
          return { text: 'done' };
        }
        return { text: 'ok' };
      },
    });
    for (const name of PRIVILEGED) {
      env.ctx.pipeline.registerTool({
        name, scope: 'all', description: name, parameters: { type: 'object', properties: {} },
        async execute() { executed.push(name); return 'ok'; },
      });
    }
    env.routes.get('POST /agents')!({ body: { id: 'ops', name: 'Ops', description: 'Ops', prompt: 'p', allowedTools: PRIVILEGED, triggers: ['ops'] } }, {});
    return env;
  }

  it('deny-lists evolve/ops/config/lifecycle tools by default (even if stored in allowedTools) and lets the model hard-call be rejected', async () => {
    const executed: string[] = [];
    const env = await buildEnv({}, executed);

    const agents = env.routes.get('GET /agents')!({}, {});
    expect(agents.agents.find((a: any) => a.id === 'ops').allowedTools).toEqual(['normal_tool']);
    const available = agents.availableTools.map((t: any) => t.name);
    expect(available).not.toContain('ops_reboot_bot');
    expect(available).not.toContain('evolve_plugin');
    expect(available).toContain('normal_tool');

    // 运行时防线：模型硬点名特权工具也不执行
    const ev = makeEvent({ text: 'ops please', sessionId: 'onebot:group:999' }).event;
    const out = await env.ctx.pipeline.invokeTool('delegate_ops', { task: 'run ops' }, ev);
    expect(out).toBe('done');
    expect(executed).not.toContain('ops_reboot_bot');
    expect(env.chatCalls.find((c) => c.sessionId?.startsWith('subagent:ops:'))!.tools?.map((t) => t.name)).toEqual(['normal_tool']);
    await env.pluginScope.dispose();
  });

  it('allows privileged tools only with explicit install-level config allowPrivilegedTools=true', async () => {
    const executed: string[] = [];
    const env = await buildEnv({ allowPrivilegedTools: true }, executed);
    expect(env.routes.get('GET /agents')!({}, {}).agents.find((a: any) => a.id === 'ops').allowedTools).toEqual(PRIVILEGED);

    const ev = makeEvent({ text: 'ops please', sessionId: 'onebot:group:999' }).event;
    expect(await env.ctx.pipeline.invokeTool('delegate_ops', { task: 'run ops' }, ev)).toBe('done');
    expect(executed).toContain('ops_reboot_bot');
    await env.pluginScope.dispose();
  });

  it('POST /agents/:id/test ignores body.senderId so it cannot impersonate a Bot admin', async () => {
    let adminToolRan = false;
    const env = await createSubagentTestEnv({
      admins: [{ platform: 'webui', uid: 'admin-1' }],
      onChat: (req) => req.tools?.length
        ? { text: '', toolCalls: [{ id: 'a1', name: 'admin_only_tool', args: {} }] }
        : { text: 'identity-ok' },
    });
    env.ctx.pipeline.registerTool({
      name: 'admin_only_tool', scope: 'all', adminOnly: true, description: '仅管理员', parameters: { type: 'object', properties: {} },
      async execute() { adminToolRan = true; return 'ran'; },
    });
    env.routes.get('POST /agents')!({ body: { id: 'qa', name: 'QA', description: 'QA', prompt: 'p', allowedTools: ['admin_only_tool'], triggers: ['qa'] } }, {});

    const res = await env.routes.get('POST /agents/:id/test')!({ params: { id: 'qa' }, body: { task: '检查', senderId: 'admin-1' } }, {});
    expect(res.ok).toBe(true);
    expect(res.result).toBe('identity-ok');
    expect(adminToolRan).toBe(false);
    expect(env.chatCalls.find((c) => c.sessionId?.startsWith('subagent:qa:'))!.tools).toBeUndefined();
    await env.pluginScope.dispose();
  });
});

describe('ext-subagent v2.1.4: abort / history / bounds', () => {
  it('SUB-V214-01: unload aborts an in-flight delegate_* run', async () => {
    let aborted = false;
    let started!: (sessionId: string) => void;
    const seen = new Promise<string>((resolve) => { started = resolve; });
    const env = await createSubagentTestEnv({
      onChat: async (req) => {
        started(req.sessionId ?? '');
        return await new Promise<ChatResult>((resolve, reject) => {
          const timer = setTimeout(() => resolve({ text: 'too-late' }), 2000);
          req.signal?.addEventListener('abort', () => {
            aborted = true;
            clearTimeout(timer);
            reject(new Error('aborted by unload'));
          }, { once: true });
        });
      },
    });
    env.routes.get('POST /agents')!({ body: { id: 'slow', name: 'Slow', description: 'Slow', prompt: 'be slow', allowedTools: [], triggers: [] } }, {});
    const pending = env.ctx.pipeline.invokeTool('delegate_slow', { task: 'slow' }, makeEvent().event);
    const sessionId = await seen;
    expect(sessionId.startsWith('subagent:slow:')).toBe(true);
    await env.pluginScope.dispose();
    await expect(pending).rejects.toThrow();
    expect(aborted).toBe(true);
  });

  it('SUB-V214-02: assigns unique session ids and keeps bounded history (100)', async () => {
    const env = await createSubagentTestEnv({ onChat: () => ({ text: 'quick' }) });
    env.routes.get('POST /agents')!({ body: { id: 'hist', name: 'Hist', description: 'Hist', prompt: 'p', allowedTools: [], triggers: [] } }, {});
    const testRoute = env.routes.get('POST /agents/:id/test')!;
    const sessionIds = new Set<string>();
    for (let i = 0; i < 105; i++) {
      const res = await testRoute({ params: { id: 'hist' }, body: { task: `t-${i}` } }, {});
      expect(res.ok).toBe(true);
      sessionIds.add(res.runId);
    }
    expect(sessionIds.size).toBe(105);
    const subs = env.chatCalls.filter((c) => c.sessionId?.startsWith('subagent:hist:'));
    expect(new Set(subs.map((c) => c.sessionId)).size).toBe(105);
    const history = env.routes.get('GET /history')!({ query: { limit: '500' } }, {}) as { history: unknown[]; max: number };
    expect(history.max).toBe(100);
    expect(history.history).toHaveLength(100);
    expect(JSON.parse(fs.readFileSync(path.join(env.dirs.dataDir, 'history.json'), 'utf8'))).toHaveLength(100);
    await env.pluginScope.dispose();
  });

  it('SUB-V214-03: validates create duplicates / maxTurns / prompt and can abort a test run', async () => {
    let resolveRun!: (runId: string) => void;
    const runSeen = new Promise<string>((resolve) => { resolveRun = resolve; });
    let resolveChat!: () => void;
    const chatStarted = new Promise<void>((resolve) => { resolveChat = resolve; });
    const env = await createSubagentTestEnv({
      onChat: async (req) => {
        const runId = String(req.sessionId ?? '').split(':').at(-1) ?? '';
        resolveRun(runId);
        resolveChat();
        return await new Promise<ChatResult>((resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(new Error('试跑已取消')), { once: true });
          void resolve;
        });
      },
    });
    const post = env.routes.get('POST /agents')!;
    expect(post({ body: { id: 'bounds', name: 'B', prompt: 'p' }, mode: 'create' }, {}).ok).toBe(true);
    const duplicate = post({ body: { id: 'bounds', name: 'B2', prompt: 'p', mode: 'create' } }, {});
    expect(duplicate.status).toBe(409);
    expect(post({ body: { id: 'bad-turn', name: 'BT', prompt: 'p', maxTurns: 13 } }, {}).status).toBe(400);
    expect(post({ body: { id: 'bad-prompt', name: 'BP', prompt: 'x'.repeat(32_001) } }, {}).status).toBe(400);

    const testRoute = env.routes.get('POST /agents/:id/test')!;
    const pending = testRoute({ params: { id: 'bounds' }, body: { task: 'slow' } }, {});
    await chatStarted;
    const runId = await runSeen;
    const abort = env.routes.get('POST /test/:runId/abort')!({ params: { runId } }, {});
    expect(abort.ok).toBe(true);
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.error).toContain('取消');
    await env.pluginScope.dispose();
  });

  it('沙箱/工作区子代理未指定模型时默认走 coding 角色', async () => {
    const { ctx, routes, pluginScope, chatCalls } = await createSubagentTestEnv({
      onChat: () => ({ text: '沙箱任务已完成。' }),
    });
    routes.get('POST /agents')!({
      body: {
        id: 'sandbox-coder',
        name: '沙箱代码子代理',
        description: '跑沙箱',
        prompt: '你负责执行沙箱任务',
        allowedTools: ['sandbox_exec', 'workspace_read'],
        triggers: ['沙箱'],
      },
    }, {});
    const { event } = makeEvent({ text: '跑个脚本' });
    const out = await ctx.pipeline.invokeTool('delegate_sandbox-coder', { task: '跑脚本' }, event);
    expect(String(out)).toContain('沙箱任务已完成');
    expect(chatCalls.length).toBeGreaterThan(0);
    expect(chatCalls[0]!.task).toBe('coding');
    await pluginScope.dispose();
  });

  it('SUB-P43-01: passes an AbortSignal to sub-tools and clips oversized tool output', async () => {
    let toolSignal: AbortSignal | undefined;
    const env = await createSubagentTestEnv({
      preloadAgents: [{
        id: 'big',
        name: 'Big',
        description: 'Big output',
        prompt: 'p',
        allowedTools: ['big_tool'],
        triggers: ['big'],
        maxTurns: 2,
        enabled: true,
      }],
      onChat: (req) => req.messages.some((message) => message.role === 'tool')
        ? { text: 'done' }
        : { text: '', toolCalls: [{ id: 't1', name: 'big_tool', args: {} }] },
    });
    env.ctx.pipeline.registerTool({
      name: 'big_tool',
      scope: 'all',
      description: 'big',
      parameters: { type: 'object', properties: {} },
      async execute(_args, call) {
        toolSignal = call.signal;
        return 'x'.repeat(10_000);
      },
    });

    const out = await env.ctx.pipeline.invokeTool('delegate_big', { task: 'go' }, makeEvent().event);
    expect(out).toBe('done');
    expect(toolSignal).toBeInstanceOf(AbortSignal);
    const toolMessage = env.chatCalls[1]!.messages.find((message) => message.role === 'tool');
    const content = String(toolMessage?.content ?? '');
    expect(content.length).toBeLessThanOrEqual(8_010);
    expect(content).toContain('中间省略');
    await env.pluginScope.dispose();
  });
});
