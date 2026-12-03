import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Context,
  Service,
  type ChatRequest,
  type ChatResult,
  type LlmService,
  type WebuiRequest,
  type WebuiResponse,
} from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import * as learnPlugin from '../../plugins/ext-persona-learn/index.ts';
import * as evolvePlugin from '../../plugins/ext-persona-evolve/index.ts';
import { createPersonaStore } from '../../src/ledger/personas.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';

class StubLlm extends Service implements LlmService {
  calls = 0;
  constructor(ctx: Context) { super(ctx, 'llm'); }
  async chat(_req: ChatRequest): Promise<ChatResult> {
    this.calls += 1;
    if (this.calls === 1) return { text: '{"tone":["直接"],"verbosity":"short","sentence_rhythm":"短句","punctuation":["句号"],"emoji_style":"low","interaction_patterns":[],"humor_style":[],"avoid_patterns":[],"confidence":0.86,"evidence_summary":"短句为主"}' };
    if (this.calls === 2) return { text: '{"block":"回复更直接，先给结论。","confidence":0.84,"summary":"直接短句"}' };
    return { text: '{"verdict":"approve","reason":"仅描述风格"}' };
  }
  resolveModelInfo(_task: ChatRequest['task'], model?: string) {
    return {
      uid: model ?? 'fake/chat',
      contextWindow: 128_000,
      maxTokens: 2048,
      capabilities: { vision: false, tools: true, jsonMode: false, reasoning: false, embedding: false },
    };
  }
  async judge() { return {}; }
  async embed(): Promise<never> { throw new Error('unused'); }
  async transcribe(): Promise<never> { throw new Error('ASR not configured'); }
  embedProfile() { return undefined; }
}

describe('v2.1.2 persona center integration', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { vi.restoreAllMocks(); while (cleanups.length) cleanups.pop()!(); });

  async function setupPersonaRoutes() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-persona-api-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const personas = createPersonaStore(db);
    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    ctx.provide('cognitive', { personas } as never);
    const routes = new Map<string, (req: WebuiRequest, res?: WebuiResponse) => unknown>();
    ctx.provide('webui', {
      registerPage() { return () => {}; },
      registerRoute(_plugin: string, method: string, sub: string, handler: (req: WebuiRequest, res?: WebuiResponse) => unknown) {
        routes.set(`${method} ${sub}`, handler);
        return () => {};
      },
    } as never);
    await ctx.plugin(evolvePlugin, { __dataDir: dir });
    cleanups.push(() => { void ctx.root.fiber.dispose(); });
    return { ctx, personas, routes };
  }

  it('persists and returns persona settings, preserving omitted settings and revision conflicts', async () => {
    const { personas, routes } = await setupPersonaRoutes();
    const save = routes.get('POST /personas')!;
    expect(await save({ body: {
      id: 'settings', name: '设置', body: '人格正文', toolMode: 'selected',
      selectedTools: [' memory_recall ', 'memory_recall', '', ' mcp_demo_search '],
      errorReply: ' 暂时无法回复 ',
      beginDialogs: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '欢迎' }],
    } }, {})).toMatchObject({ ok: true });
    const created = personas.get('settings')!;
    expect(created).toMatchObject({ toolMode: 'selected', selectedTools: ['memory_recall', 'mcp_demo_search'], errorReply: '暂时无法回复', beginDialogs: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '欢迎' }] });
    expect(await routes.get('GET /personas')!({ query: {} }, {})).toMatchObject({ ok: true, personas: [created], toolSources: expect.any(Array) });
    expect(await save({ body: { id: created.id, name: '改名', body: '新正文', expectedRevision: created.revision } }, {})).toMatchObject({ ok: true });
    expect(personas.get(created.id)).toMatchObject({ toolMode: created.toolMode, selectedTools: created.selectedTools, errorReply: created.errorReply, beginDialogs: created.beginDialogs });
    expect(await save({ body: { id: created.id, name: '冲突', body: '冲突正文', toolMode: 'none', expectedRevision: created.revision } }, {})).toMatchObject({ ok: false });
    expect(personas.get(created.id)?.toolMode).toBe('selected');
    expect(await save({ body: { id: created.id, name: '清空', body: '新正文', toolMode: 'none', selectedTools: [], errorReply: ' ', beginDialogs: [] } }, {})).toMatchObject({ ok: true });
    expect(personas.get(created.id)).toMatchObject({ toolMode: 'none', selectedTools: [], errorReply: '', beginDialogs: [] });
    expect(await save({ body: { id: 'defaults', name: '默认', body: '正文' } }, {})).toMatchObject({ ok: true, persona: { toolMode: 'all', selectedTools: [], errorReply: '', beginDialogs: [] } });
  });

  it.each([
    { toolMode: 'other' }, { toolMode: null },
    { selectedTools: 'memory_recall' }, { selectedTools: ['memory_recall', 1] }, { selectedTools: null },
    { errorReply: 1 }, { errorReply: null },
    { beginDialogs: {} }, { beginDialogs: null }, { beginDialogs: [null] },
    { beginDialogs: [{ role: 'system', content: '禁止' }] },
    { beginDialogs: [{ role: 'user', content: ' ' }] },
    { beginDialogs: [{ role: 'assistant', content: 1 }] },
    { beginDialogs: [{ content: '缺少角色' }] },
  ])('rejects invalid persona settings %j before changing storage', async (settings) => {
    const { personas, routes } = await setupPersonaRoutes();
    const original = personas.create({ id: 'invalid', name: '原始', body: '原始正文' });
    expect(await routes.get('POST /personas')!({ body: { id: original.id, name: '修改', body: '新正文', ...settings } }, {})).toMatchObject({ ok: false, error: expect.any(String) });
    expect(personas.get(original.id)).toEqual(original);
  });

  it.each([false, true])('groups canonical tools and global availability with plugin metadata=%s', async (withMetadata) => {
    const { ctx, routes } = await setupPersonaRoutes();
    if (withMetadata) {
      ctx.provide('pluginManager', {
        listDetailed: () => [
          { id: 'ext-demo', name: 'ext-demo', enabled: true, status: 'running', schema: { title: '示例插件' } },
          { id: 'ext-off', name: 'ext-off', enabled: false, status: 'disabled' },
          { id: 'core-demo', name: 'core-demo', isCore: true, enabled: true, status: 'running' },
        ],
      } as never);
    }
    const tools = [
      { name: 'memory_recall', plugin: 'anonymous', enabled: true },
      { name: 'demo_alias', plugin: 'ext-demo', enabled: true },
      { name: 'demo_disabled', plugin: 'ext-demo', enabled: false },
      { name: 'off_tool', plugin: 'ext-off', enabled: true },
      { name: 'core_tool', plugin: 'core-demo', enabled: true },
      { name: 'mcp_demo_search', plugin: 'ext-mcp-skills', enabled: true },
      { name: 'load_skill', plugin: 'ext-mcp-skills', enabled: true },
    ];
    vi.spyOn(ctx.pipeline, 'listTools').mockReturnValue(tools.map((tool) => ({
      name: tool.name, plugin: tool.plugin, policy: { enabled: tool.enabled },
      spec: { name: 'original', description: `说明 ${tool.name}`, parameters: { type: 'object', properties: {} }, execute: async () => '' },
    })));
    const response = await routes.get('GET /personas')!({ query: {} }, {}) as {
      ok: boolean;
      toolSources: Array<{ id: string; label: string; kind: string; enabled: boolean; tools: Array<{ name: string; description: string; enabled: boolean }> }>;
    };
    expect(response.ok).toBe(true);
    expect(response.toolSources.find((source) => source.kind === 'builtin')?.tools).toContainEqual({ name: 'memory_recall', description: '说明 memory_recall', enabled: true });
    expect(response.toolSources.find((source) => source.id === 'plugin:ext-demo')).toMatchObject({ label: withMetadata ? '示例插件' : 'ext-demo', kind: 'plugin', enabled: true, tools: [
      { name: 'demo_alias', description: '说明 demo_alias', enabled: true },
      { name: 'demo_disabled', description: '说明 demo_disabled', enabled: false },
    ] });
    expect(response.toolSources.find((source) => source.id === 'plugin:ext-off')).toMatchObject({ enabled: !withMetadata, tools: [{ name: 'off_tool', enabled: !withMetadata }] });
    expect(response.toolSources.find((source) => source.tools.some((tool) => tool.name === 'core_tool'))?.kind).toBe(withMetadata ? 'builtin' : 'plugin');
    expect(response.toolSources.find((source) => source.kind === 'mcp')).toMatchObject({ tools: [{ name: 'mcp_demo_search' }] });
    expect(response.toolSources.find((source) => source.kind === 'skill')).toMatchObject({ tools: [{ name: 'load_skill' }] });
  });

  it('learn -> pending proposal -> approve updates PersonaStore; reject leaves body intact', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-persona-center-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const personas = createPersonaStore(db);
    personas.create({ id: 'kenshio', name: '栞汐', body: '你是栞汐。' });
    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    new StubLlm(ctx);
    ctx.provide('cognitive', { personas } as never);
    const routes = new Map<string, (req: WebuiRequest, res?: WebuiResponse) => unknown>();
    const pages: Array<{ title: string; view: string }> = [];
    ctx.provide('webui', {
      registerPage(page: { title: string; view: string }) { pages.push(page); return () => {}; },
      registerRoute(_plugin: string, method: string, sub: string, handler: (req: WebuiRequest, res?: WebuiResponse) => unknown) {
        routes.set(`${method} ${sub}`, handler);
        return () => {};
      },
    } as never);
    await ctx.plugin(learnPlugin, { __dataDir: dir, minSamples: 4, maxSamples: 8 });
    await ctx.plugin(evolvePlugin, { __dataDir: dir });
    cleanups.push(() => { void ctx.root.fiber.dispose(); });

    for (let i = 0; i < 8; i += 1) {
      const event = {
        platform: 'onebot', chatType: 'group', sessionId: 'group:learn', groupId: 'learn',
        scopeKey: 'qq:group:learn', senderId: `u${i % 2}`, senderName: '成员', isAtBot: false, isReplyToBot: false,
        text: `这是第 ${i + 1} 条完整、自然、有上下文的群聊样本`,
        reply: async () => {},
      };
      ctx.emit('turn/completed', { event: event as never, scopeKey: 'qq:group:learn' as never, outcome: 'committed', committedAt: Date.now() });
    }
    expect(pages.some((page) => page.view === 'persona-center')).toBe(true);
    const learn = await routes.get('POST /learn')!({ body: { scopeKey: 'qq:group:learn' } }, {});
    expect((learn as { ok: boolean }).ok).toBe(true);
    const summary = await routes.get('GET /learn/summary')!({ query: {} }, {});
    const feature = (summary as { features: Array<{ id: string }> }).features[0]!;
    expect(feature).toBeTruthy();

    const proposed = await routes.get('POST /learn/propose')!({ body: { featureId: feature.id } }, {});
    expect((proposed as { ok: boolean }).ok).toBe(true);
    const list = await routes.get('GET /proposals')!({ query: {} }, {});
    const pending = (list as { proposals: Array<{ id: string; status: string; proposedBody: string }> }).proposals.find((item) => item.status === 'pending')!;
    expect(pending).toBeTruthy();
    expect(pending.proposedBody).toContain('回复更直接');
    expect(personas.get('kenshio')?.body).toBe('你是栞汐。');

    const approved = await routes.get('POST /proposals/:id/decide')!(
      { params: { id: pending.id }, body: { decision: 'approve', note: '控制台验收' } },
      {},
    );
    expect((approved as { ok: boolean }).ok).toBe(true);
    expect(personas.get('kenshio')?.body).toContain('回复更直接');

    const second = personas.proposeEvolution({
      personaId: 'kenshio',
      proposedBody: `${personas.get('kenshio')!.body}\n<!-- IRIS_EVOLUTION_START -->\n另一条\n<!-- IRIS_EVOLUTION_END -->`,
      baseRevision: personas.get('kenshio')!.revision,
      rationale: '手工驳回',
    });
    const rejected = await routes.get('POST /proposals/:id/decide')!(
      { params: { id: second.id }, body: { decision: 'reject', note: '风格不合适' } },
      {},
    );
    expect((rejected as { ok: boolean }).ok).toBe(true);
    expect(personas.get('kenshio')?.body).not.toContain('另一条');
    expect(personas.listEvolutions('kenshio', 'rejected')[0]?.rationale).toContain('审批备注：风格不合适');
  });
});
