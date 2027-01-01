import * as rerank from '../../src/runtime/rerank.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Context,
  type ChatRequest,
  type ChatResult,
  type EmbedProfile,
  type EmbedRequest,
  type LocalSandboxService,
  type PipelineRequest,
  type ScopeKey,
  type UnifiedMessageEvent,
} from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import { turnPersonaContexts } from '../../src/engine/persona-resolve.ts';
import { runReasonLoop } from '../../src/engine/reason-loop.ts';
import * as storageSqlitePlugin from '../../src/plugins/storage-sqlite/index.ts';
import type { StorageSqliteService } from '../../src/plugins/storage-sqlite/index.ts';
import * as extKb from '../../plugins/ext-knowledge-base.ts';
import * as cron from '../../plugins/ext-cron/index.ts';
import * as research from '../../plugins/ext-research/index.ts';
import * as observability from '../../plugins/ext-observability.ts';
import { mountPackage } from '../../src/sdk.ts';
import { forallAsync } from '../helpers/property.ts';

function toyEmbed(text: string, dim: number): Float32Array {
  const vec = new Float32Array(dim);
  const lower = text.toLowerCase();
  const topics = [
    ['部署', 'docker', '端口', 'nginx', '发布'],
    ['请假', '考勤', '年假', '审批'],
    ['密码', '密钥', '私密', '机密', '账本'],
    ['群规', '水群', '禁言', '公告'],
    ['爬虫', '网页', '指南', '教程', 'graphql'],
  ];
  for (let i = 0; i < topics.length && i < dim; i++) {
    if (topics[i].some((kw) => lower.includes(kw))) vec[i] += 1;
  }
  vec[dim - 1] += 0.05;
  let normSq = 0;
  for (let i = 0; i < dim; i++) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq);
  for (let i = 0; i < dim; i++) vec[i] /= norm;
  return vec;
}

function makeProfile(id: string, hotDim: number): EmbedProfile {
  return {
    id,
    modality: 'text',
    dim: hotDim,
    mrl: false,
    hotDim,
    coldDim: hotDim,
    coldType: 'float',
    queryPrefix: '',
    docPrefix: '',
    maxTokens: 512,
  };
}

function makeEvent(opts: {
  chatType: 'group' | 'private';
  groupId?: string;
  senderId: string;
  text: string;
}): UnifiedMessageEvent {
  return {
    platform: 'onebot',
    chatType: opts.chatType,
    sessionId: opts.chatType === 'group' ? `group:${opts.groupId}` : `private:${opts.senderId}`,
    groupId: opts.chatType === 'group' ? opts.groupId : undefined,
    senderId: opts.senderId,
    senderName: opts.senderId,
    isAtBot: true,
    isReplyToBot: false,
    text: opts.text,
    reply: async () => {},
  };
}

describe('ext-knowledge-base plugin', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setupEnv(opts: {
    pluginConfig?: Record<string, unknown>;
    profile?: EmbedProfile | undefined;
    failEmbed?: boolean;
    embedDelayMs?: number;
    disableVec?: boolean;
    onChat?: (req: ChatRequest) => Promise<ChatResult>;
    onEmbed?: (req: EmbedRequest, profile: EmbedProfile) => Promise<void | EmbedProfile>;
    localSandbox?: LocalSandboxService;
  } = {}) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-kb-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const ctx = new Context();
    await ctx.plugin(storageSqlitePlugin, { dataDir, dbPath: path.join(dataDir, 'memory.db') });
    if (opts.localSandbox) ctx.provide('localSandbox', opts.localSandbox);
    if (opts.disableVec) {
      Object.defineProperty(ctx.storage, 'vecAvailable', { value: false, configurable: true });
    }
    await ctx.plugin(pipelinePlugin, {});

    const routes = new Map<string, (req: any, res: any) => any>();
    const pages: any[] = [];
    ctx.provide('webui', {
      registerPage(page: any) {
        pages.push(page);
        return () => {
          const idx = pages.indexOf(page);
          if (idx >= 0) pages.splice(idx, 1);
        };
      },
      registerRoute(_plugin: string, method: string, subPath: string, handler: (req: any, res: any) => any) {
        const key = `${method.toUpperCase()} ${subPath}`;
        routes.set(key, handler);
        return () => {
          if (routes.get(key) === handler) routes.delete(key);
        };
      },
      registerAction: () => () => {},
      registerAuthHook: () => () => {},
    } as any);

    let activeProfile: EmbedProfile | undefined =
      'profile' in opts ? opts.profile : makeProfile('test-embed-16', 16);
    let shouldFailEmbed = Boolean(opts.failEmbed);
    let delayMs = opts.embedDelayMs ?? 0;
    const embedCalls: EmbedRequest[] = [];
    const chatCalls: ChatRequest[] = [];

    ctx.provide('llm', {
      async chat(req: ChatRequest): Promise<ChatResult> {
        chatCalls.push(req);
        if (opts.onChat) return opts.onChat(req);
        return { text: '好的，明白了。' };
      },
      async judge() {
        return {};
      },
      embedProfile(modality?: 'text' | 'vision') {
        return modality === 'vision' ? undefined : activeProfile;
      },
      async embed(req: EmbedRequest) {
        embedCalls.push(req);
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        if (shouldFailEmbed || !activeProfile) throw new Error('mock embed failure');
        const configured = activeProfile;
        const p = await opts.onEmbed?.(req, configured) ?? configured;
        return {
          vectors: req.texts.map((t) => toyEmbed(t, p.hotDim)),
          profile: p,
        };
      },
    } as any);

    // 默认注入公网 DNS 解析，避免单测依赖真实 DNS；具体用例可覆盖 lookupImpl。
    const pluginConfig = { lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }], ...(opts.pluginConfig ?? {}) };
    const fiber = ctx.plugin(
      { name: extKb.name, inject: extKb.inject.required, apply: extKb.apply },
      pluginConfig,
    );
    await fiber;
    cleanups.push(() => ctx.root.fiber.dispose());

    return {
      ctx,
      fiber,
      storage: ctx.storage as StorageSqliteService,
      routes,
      pages,
      embedCalls,
      chatCalls,
      setProfile(p: EmbedProfile | undefined) {
        activeProfile = p;
      },
      setFailEmbed(v: boolean) {
        shouldFailEmbed = v;
      },
      setEmbedDelay(ms: number) {
        delayMs = ms;
      },
    };
  }


  it('pre-filters KNN by scope and requested base before top K; unrelated questions do not get citations', async () => {
    const { routes, storage } = await setupEnv({ pluginConfig: { chunkSize: 20, chunkOverlap: 0 } });
    if (!storage.vecAvailable) return;
    const create = routes.get('POST /bases')!;
    const upload = routes.get('POST /upload')!;
    const search = routes.get('POST /search')!;
    const big = await create({ body: { name: '其他实例', visibility: 'group_shared', scopeKey: 'qq:group:55' } }, {});
    const largeDoc = await upload({ body: { baseId: big.id,
      content: Array.from({ length: 128 }, (_, n) => `部署专用${String(n).padStart(4, '0')}版本记录资料。`).join('\n') } }, {});
    expect(largeDoc.embeddedCount).toBeGreaterThan(64);
    const small = await create({ body: { name: '小库', visibility: 'public' } }, {});
    const manual = await upload({ body: { baseId: small.id, content: 'Nginx 审批' } }, {});
    // 128 条更近的向量无论是无权访问，还是有权但在选择之外，都不能挤掉零词面交集的答案。
    for (const filter of [{ scopeKey: 'qq-work:group:55' }, { scopeKey: 'qq:group:55', baseId: small.id }]) {
      const result = await search({ body: { query: '端口', topK: 1, ...filter } }, {});
      expect(result.usedVector).toBe(true);
      expect(result.hits).toMatchObject([{ docId: manual.docId, chunkIndex: 1 }]);
    }
    expect((await search({ body: { query: '密码', scopeKey: 'global' } }, {})).hits).toEqual([]);
  });

  it('intersects bot, trusted turn persona, persona selection and privacy for both tool and auto slot', async () => {
    const { ctx, routes, embedCalls } = await setupEnv({ pluginConfig: { injectMode: 'auto_slot' } });
    let ids: number[] | undefined;
    const persona = () => ({ id: 'ops', name: 'Ops', preferences: { knowledgeBaseIds: ids } });
    ctx.provide('cognitive', { personas: { list: () => [persona()], get: (id: string) => id === 'ops' ? persona() : undefined } } as never);
    const create = routes.get('POST /bases')!;
    const scopeKey = 'qq-work:group:101';
    const bound = await create({ body: { name: '工作', scopeKey, visibility: 'group_shared', botId: 'onebot-work', personaId: 'ops' } }, {});
    const shared = await create({ body: { name: '公共', visibility: 'public' } }, {});
    const other = await create({ body: { name: '不同机器人', visibility: 'public', botId: 'onebot' } }, {});
    for (const base of [bound, shared, other]) {
      await routes.get('POST /upload')!({ body: { baseId: base.id, content: `${base.base.name} 专属部署指南` } }, {});
    }
    const event: UnifiedMessageEvent = { ...makeEvent({ chatType: 'group', groupId: '101', senderId: 'bob', text: '部署指南' }),
      platform: 'onebot-work', scopeKey, sessionId: scopeKey };
    const run = () => ctx.pipeline.invokeTool('search_knowledge_base', { query: event.text, personaId: 'ops', botId: 'onebot' }, event);
    expect(String(await run())).not.toContain('工作');
    turnPersonaContexts.set(event, { personaId: 'ops', memoryMode: 'shared' });
    expect(String(await run())).toContain('公共');
    expect(String(await run())).not.toContain('不同机器人');
    ids = [bound.id];
    const list = await routes.get('GET /docs')!({ query: { baseId: String(bound.id) } }, {});
    const preview = (personaId: string) => routes.get('GET /docs/:id/chunks')!({
      params: { id: String(list.docs[0].id) }, query: { scopeKey, personaId },
    }, {});
    await expect(preview('')).rejects.toThrow(/无权/);
    expect((await preview('ops')).chunks).toHaveLength(1);
    const req: PipelineRequest = { event, decision: { decidedBy: {} }, contextSlots: {}, tools: [], history: [] };
    const inject = async () => {
      req.contextSlots = {};
      await Promise.all(ctx.events.dispatch('parallel', ['bot/prepare-context', req]).map(fn => fn(req)));
      return req.contextSlots['ext-knowledge-base'];
    };
    for (const result of [String(await run()), await inject()]) {
      expect(result).toContain('工作 专属部署指南');
      expect(result).not.toContain('公共');
    }
    event.scopeKey = 'qq-work:group:102';
    expect(await inject()).toBeUndefined();
    event.scopeKey = scopeKey;
    ids = [];
    embedCalls.length = 0;
    await expect(preview('ops')).rejects.toThrow(/无权/);
    expect(await inject()).toBeUndefined();
    expect(String(await run())).toContain('未找到');
    expect(embedCalls).toHaveLength(0);
    await expect(create({ body: { name: '错误绑定', scopeKey, visibility: 'group_shared', botId: 'onebot' } }, {})).rejects.toThrow(/实例/);
  });

  it('工具和自动注入都只标注本地时间；过期、未知、无依据不会变成已核实的最新资料', async () => {
    const { ctx, routes, storage } = await setupEnv({ disableVec: true, pluginConfig: { injectMode: 'auto_slot' } });
    const fetch = vi.fn(async () => new Response('不应访问'));
    vi.stubGlobal('fetch', fetch);
    const { id: baseId } = await routes.get('POST /bases')!({ body: { name: '资料' } }, {});
    const sourceUrl = 'https://docs.example.org/manual';
    const upload = routes.get('POST /upload')!;
    const { docId } = await upload({ body: { baseId, sourceUrl, title: '手册', content: '旧版部署规则：端口 9090' } }, {});
    const created = Date.UTC(2019, 0, 1);
    storage.db.prepare('UPDATE kb_docs SET created_at=? WHERE id=?').run(created, docId);
    const event = makeEvent({ chatType: 'private', senderId: 'x', text: '知识库最新部署规则' });
    const req: PipelineRequest = { event, decision: { decidedBy: {} }, contextSlots: {}, tools: [], history: [] };
    const read = async () => {
      await Promise.all(ctx.events.dispatch('parallel', ['bot/prepare-context', req]).map(fn => fn(req)));
      const text = await ctx.pipeline.invokeTool('search_knowledge_base', { query: event.text, refresh: true, url: sourceUrl }, event);
      return [String(text), req.contextSlots[extKb.name]];
    };
    for (const text of await read()) {
      expect(text).toContain('本地入库 2019-01-01T00:00:00.000Z');
      expect(text).toContain('不是来源发布时间');
      expect(text).toContain('不能据此声称是最新');
      expect(text).toContain('明确授权');
      expect(text).toContain(sourceUrl);
      expect(text).toContain('9090');
    }
    await upload({ body: { baseId, sourceUrl, docId, expectedRevision: 1, title: '手册', content: '部署规则：端口 8080' } }, {});
    const updated = Date.UTC(2021, 1, 1);
    storage.db.prepare('UPDATE kb_docs SET updated_at=? WHERE id=?').run(updated, docId);
    const search = await routes.get('POST /search')!({ body: { scopeKey: 'global', query: event.text } }, {});
    expect(search.hits).toMatchObject([{ docId, revision: 2, localRecordedAt: updated, localRecordKind: 'revision' }]);
    for (const text of await read()) {
      expect(text).toContain('本地修订 2021-02-01T00:00:00.000Z');
      expect(text).toContain('8080');
      expect(text).not.toContain('9090');
    }
    const docs = async () => (await routes.get('GET /docs')!({ query: { baseId: String(baseId) } }, {})).docs;
    expect(await docs()).toMatchObject([{ id: docId, revision: 2, localRecordedAt: updated, localRecordKind: 'revision' }]);
    for (const invalid of [Date.now() + 60_000, created - 1, null]) {
      storage.db.prepare('UPDATE kb_docs SET updated_at=? WHERE id=?').run(invalid, docId);
      expect(await docs()).toMatchObject([{ id: docId, localRecordedAt: null, localRecordKind: 'revision' }]);
      for (const text of await read()) expect(text).toContain('本地修订 时间未知');
    }
    event.text = '知识库 xenonmissing';
    for (const text of await read()) {
      expect(text).toContain('未找到');
      expect(text).toContain('不要编造');
      expect(text).not.toContain(sourceUrl);
      expect(text).not.toContain('8080');
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('自动检索无命中时，工具入选或引用中出现查库请求不代表本人要查库', async () => {
    const { ctx } = await setupEnv({ disableVec: true, pluginConfig: { injectMode: 'auto_slot' } });
    const prepare = async (text: string, quote?: string) => {
      const event = makeEvent({ chatType: 'private', senderId: 'x', text });
      if (quote) event.quoted = { text: quote };
      const decision = { decidedBy: {} };
      const { tools } = ctx.pipeline.selectTools(event, decision, false);
      expect(tools.some(tool => tool.name === 'search_knowledge_base')).toBe(true);
      const req: PipelineRequest = { event, decision, tools, contextSlots: { [extKb.name]: '上一次的内容' }, history: [] };
      await Promise.all(ctx.events.dispatch('parallel', ['bot/prepare-context', req]).map(fn => fn(req)));
      return req.contextSlots[extKb.name];
    };
    for (const text of ['帮我写一份文档', '帮我检查文档格式', '我们定个规则吧', '不用查资料，直接润色', '帮我设计一个知识库', '知识库里的配色很好看']) {
      expect(await prepare(text)).toBeUndefined();
    }
    expect(await prepare('改成口语', '查一下知识库的发布规则')).toBeUndefined();
    for (const text of ['查资料，周五能发版吗', '帮我查一下手册', '知识库里有没有发版规则？', '知识库 发版']) {
      expect(await prepare(text)).toContain('没有可引用依据');
    }
  });

  it('同回合复用查询计算而非命中正文，换会话、修订和撤权均重新验权', async () => {
    const { ctx, routes, embedCalls, storage } = await setupEnv({ pluginConfig: { injectMode: 'auto_slot',
      rerankBaseUrl: 'https://rank.example.org/rerank', rerankApiKey: 'test' } });
    const fetch = vi.fn(async () => Response.json({ results: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.8 }] }));
    vi.stubGlobal('fetch', fetch);
    const upload = routes.get('POST /upload')!;
    const create = routes.get('POST /bases')!;
    const { id: baseId } = await create({ body: { name: 'A', visibility: 'private', scopeKey: 'qq:private:a' } }, {});
    const { id: other } = await create({ body: { name: 'B', visibility: 'private', scopeKey: 'qq:private:b' } }, {});
    const { docId } = await upload({ body: { baseId, title: 'A 私文', content: '部署规则 1' } }, {});
    await upload({ body: { baseId, title: 'A 补充', content: '部署规则 2' } }, {});
    await upload({ body: { baseId: other, title: 'B 私文', content: '部署规则 1' } }, {});
    embedCalls.length = 0;
    const event = makeEvent({ chatType: 'private', senderId: 'a', text: '部署规则' });
    const req: PipelineRequest = { event, decision: { decidedBy: {} }, contextSlots: {}, tools: [], history: [] };
    await Promise.all(ctx.events.dispatch('parallel', ['bot/prepare-context', req]).map(fn => fn(req)));
    expect(req.contextSlots[extKb.name]).toContain('A 私文');
    const run = async (actor = event) => String(await ctx.pipeline.invokeTool('search_knowledge_base', { query: `  ${actor.text} ` }, actor));
    for (let i = 0; i < 2; i++) expect(await run()).toContain('A 私文');
    expect(fetch).toHaveBeenCalledOnce();
    if (storage.vecAvailable) expect(embedCalls.filter(call => call.kind === 'query')).toHaveLength(1);
    const second = await run(makeEvent({ chatType: 'private', senderId: 'b', text: event.text }));
    expect(second).toContain('B 私文');
    expect(second).not.toContain('A 私文');
    if (storage.vecAvailable) expect(embedCalls.filter(call => call.kind === 'query')).toHaveLength(2);
    await upload({ body: { baseId, docId, expectedRevision: 1, title: '修订版', content: '部署规则 1' } }, {});
    expect(await run()).toContain('修订版');
    expect(fetch).toHaveBeenCalledTimes(2);
    storage.db.prepare('UPDATE kb_bases SET bot_id=? WHERE id=?').run('telegram', baseId);
    expect(await run()).toContain('未找到');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not return a result after revocation during remote reranking', async () => {
    const { routes, storage } = await setupEnv({ pluginConfig: { rerankBaseUrl: 'https://rank.example.com/v1/rerank', rerankApiKey: 'test' } });
    const base = await routes.get('POST /bases')!({ body: { name: '缩权测试' } }, {});
    await routes.get('POST /upload')!({ body: { baseId: base.id, content: '部署规则' } }, {});
    await routes.get('POST /upload')!({ body: { baseId: base.id, content: '部署规则 2' } }, {});
    const fetch = vi.fn(async () => {
      storage.db.prepare('UPDATE kb_bases SET bot_id=? WHERE id=?').run('telegram-work', base.id);
      return Response.json({ results: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.7 }] });
    });
    vi.stubGlobal('fetch', fetch);
    const result = await routes.get('POST /search')!({ body: { query: '部署规则', scopeKey: 'qq:group:101' } }, {});
    expect(fetch).toHaveBeenCalledOnce();
    expect(result.hits).toEqual([]);
  });

  it('reopens a shared database with current package schemas and keeps the indexed knowledge document', async () => {
    const { ctx, fiber, routes, storage, embedCalls } = await setupEnv();
    const { id: baseId } = await routes.get('POST /bases')!({ body: { name: '共享资料' } }, {});
    const { docId } = await routes.get('POST /upload')!({ body: { baseId, content: '共享部署规则' } }, {});
    const { dataDir } = storage;
    await fiber.dispose();
    embedCalls.length = 0;
    for (const members of [[extKb], [cron, research], [observability]]) {
      await ctx.plugin({ name: `suite-${members[0]!.packageId}`, apply: child => mountPackage(child, members, { __dataDir: dataDir }) });
    }
    expect(embedCalls).toHaveLength(0);
    const snapshot = (db: typeof storage.db) => ({
      tables: db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all(),
      chunks: db.prepare('SELECT * FROM kb_chunks WHERE doc_id=?').all(docId),
      fts: db.prepare('SELECT rowid, content_seg FROM fts_kb').all(),
    });
    const before = snapshot(storage.db);
    expect(before.chunks).toHaveLength(1);
    expect(before.fts).toHaveLength(1);
    await ctx.root.fiber.dispose();
    const next = new Context();
    cleanups.push(() => next.root.fiber.dispose());
    await next.plugin(storageSqlitePlugin, { dataDir, dbPath: path.join(dataDir, 'memory.db') });
    expect(snapshot(next.storage.db)).toEqual(before);
    expect([extKb, cron, observability].map(mod => next.storage.getMeta(`schema_ver:${mod.name}`))).toEqual(['4', '2', '7']);
  });

  it('rejects a v3 database without changing its schema, chunk IDs, scope, content or embeddings', async () => {
    const { ctx, fiber, routes, storage, embedCalls } = await setupEnv();
    const scopeKey = 'telegram-work:group:101';
    const { id: baseId } = await routes.get('POST /bases')!({ body: { name: '旧库', scopeKey, visibility: 'group_shared' } }, {});
    const { docId } = await routes.get('POST /upload')!({ body: { baseId, content: '旧文档部署规则' } }, {});
    const old = storage.db.prepare('SELECT id FROM kb_chunks WHERE doc_id=?').get(docId) as {id: number};
    expect(storage.getMeta(`schema_ver:${extKb.name}`)).toBe('4');
    const search = routes.get('POST /search')!;
    const result = await search({ body: { scopeKey, query: '部署规则' } }, {});
    expect(result.hits).toMatchObject([{ id: old.id, scopeKey, docId, revision: 1, chunkIndex: 1, page: undefined }]);
    expect((await search({ body: { scopeKey: 'telegram:group:101', query: '部署规则' } }, {})).hits).toEqual([]);
    await fiber.dispose();
    storage.db.exec(`DROP INDEX idx_kb_chunks_doc; DROP INDEX idx_kb_chunks_base; DROP INDEX idx_kb_docs_hash;
      ALTER TABLE kb_chunks DROP COLUMN chunk_index; ALTER TABLE kb_chunks DROP COLUMN page_number;
      ALTER TABLE kb_docs DROP COLUMN revision; ALTER TABLE kb_docs DROP COLUMN updated_at;
      ALTER TABLE kb_bases DROP COLUMN bot_id; ALTER TABLE kb_bases DROP COLUMN persona_id;`);
    storage.setMeta(`schema_ver:${extKb.name}`, '3');
    const snapshot = () => ({
      schema: storage.db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all(),
      bases: storage.db.prepare('SELECT * FROM kb_bases').all(),
      docs: storage.db.prepare('SELECT * FROM kb_docs').all(),
      chunks: storage.db.prepare('SELECT * FROM kb_chunks').all(),
      fts: storage.db.prepare('SELECT rowid, content_seg FROM fts_kb').all(),
    });
    const before = snapshot();
    embedCalls.length = 0;
    await expect(ctx.plugin({ name: extKb.name, inject: extKb.inject.required, apply: extKb.apply }, {})).rejects.toThrow(/ext-knowledge-base/);
    expect(storage.getMeta(`schema_ver:${extKb.name}`)).toBe('3');
    expect(snapshot()).toEqual(before);
    expect(embedCalls).toHaveLength(0);
  });

  it('updates a specific revision atomically, reuses moved chunks, removes stale FTS/vector rows and rejects stale writers', async () => {
    const { routes, embedCalls, storage } = await setupEnv({ pluginConfig: { chunkSize: 16, chunkOverlap: 0 } });
    const base = await routes.get('POST /bases')!({ body: { name: '资料' } }, {});
    const upload = routes.get('POST /upload')!;
    const old = await upload({ body: { baseId: base.id, content: 'Alpha1234567\nBravo1234567\nCharlie12345' } }, {});
    const read = async () => (await routes.get('GET /docs/:id/chunks')!({ params: { id: String(old.docId) }, query: { scopeKey: 'global' } }, {})).chunks as
      Array<{ id: number; content: string }>;
    const before = await read();
    embedCalls.length = 0;
    const body = { baseId: base.id, docId: old.docId, expectedRevision: old.revision, content: 'Charlie12345\nDelta1234567\nAlpha1234567' };
    const updated = await upload({ body }, {});
    expect(updated).toMatchObject({ docId: old.docId, revision: 2, reusedCount: 2, removedCount: 1, chunkCount: 3 });
    const after = await read();
    expect(after.map(chunk => chunk.id)).toEqual([before[2].id, expect.any(Number), before[0].id]);
    if (storage.vecAvailable) {
      expect(embedCalls.flatMap(call => call.texts)).toEqual(['Delta1234567']);
      expect(storage.db.prepare('SELECT rowid FROM vec_kb WHERE rowid=CAST(? AS INTEGER)').get(before[1].id)).toBeUndefined();
    }
    expect(storage.db.prepare('SELECT rowid FROM fts_kb WHERE rowid=?').get(before[1].id)).toBeUndefined();
    await expect(upload({ body }, {})).rejects.toThrow(/已变更/);
    embedCalls.length = 0;
    expect(await upload({ body: { ...body, expectedRevision: 2 } }, {})).toMatchObject({ revision: 2, reusedCount: 3 });
    expect(embedCalls).toHaveLength(0);
    await upload({ body: { baseId: base.id, content: 'duplicate' } }, {});
    await expect(upload({ body: { ...body, content: 'duplicate', expectedRevision: 2 } }, {})).rejects.toThrow(/完全相同/);
    expect(await read()).toEqual(after);
    expect(storage.db.prepare('SELECT revision FROM kb_docs WHERE id=?').get(old.docId)).toEqual({ revision: 2 });
  });

  it('records real PDF pages including empty pages, keeps research provenance, and never trusts client page numbers', async () => {
    vi.stubEnv('KENSHIO_SANDBOX_URL', undefined);
    vi.stubEnv('KENSHIO_SANDBOX_TOKEN', undefined);
    const execute = vi.fn<LocalSandboxService['execute']>().mockResolvedValue({ ok: true, exitCode: 0, timedOut: false,
      stdout: 'KB_PAGES:["目录","","部署指南"]', stderr: '', changedFiles: [] });
    const { routes } = await setupEnv({ disableVec: true, localSandbox: { available: async () => true, execute } });
    const { id: baseId } = await routes.get('POST /bases')!({ body: { name: '参考资料' } }, {});
    const upload = routes.get('POST /upload')!;
    await upload({ body: { baseId, filename: '说明.pdf', dataBase64: Buffer.from('%PDF example').toString('base64') } }, {});
    const sourceUrl = 'https://example.org/manual';
    await upload({ body: { baseId, sourceUrl, filename: 'research.md', content: '部署指南：补充示例', page: 99 } }, {});
    const { hits } = await routes.get('POST /search')!({ body: { scopeKey: 'global', query: '部署指南' } }, {});
    expect(hits).toEqual(expect.arrayContaining([expect.objectContaining({ source: '说明.pdf', page: 3, chunkIndex: 2 }),
      expect.objectContaining({ source: sourceUrl, page: undefined, chunkIndex: 1 })]));
    await expect(upload({ body: { baseId, sourceUrl: 'file:///local', content: '错误来源' } }, {})).rejects.toThrow(/来源/);
  });

  it('sanitizes internal route failures while keeping validation errors explicit', async () => {
    const { routes, storage } = await setupEnv();
    const originalPrepare = storage.db.prepare.bind(storage.db);
    let status = 0;
    let body = '';
    (storage.db as any).prepare = () => { throw new Error('SECRET_SQLITE_INTERNAL_DETAIL'); };
    try {
      await routes.get('GET /bases')!({}, { writeHead(code: number) { status = code; }, end(data: string) { body = data; } });
    } finally {
      (storage.db as any).prepare = originalPrepare;
    }
    expect(status).toBe(500);
    expect(body).not.toContain('SECRET_SQLITE_INTERNAL_DETAIL');
    expect(JSON.parse(body).error).toContain('知识库操作失败');
  });
  it('satisfies metadata and unloads with zero residuals (no line cap)', async () => {
    expect(extKb.name).toBe('ext-knowledge-base');
    expect(extKb.inject).toEqual({ required: ['pipeline', 'webui', 'llm', 'storage'], optional: ['localSandbox', 'cognitive'] });
    expect(Object.keys(extKb.schema.fields)).toEqual([
      'chunkSize',
      'chunkOverlap',
      'topK',
      'rerankBaseUrl',
      'rerankApiKey',
      'rerankModel',
      'injectMode',
    ]);
    expect(extKb.schema.fields.injectMode.default).toBe('tool_only');

    const { ctx, fiber, routes, pages } = await setupEnv({ pluginConfig: { injectMode: 'auto_slot' } });

    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatchObject({
      pluginName: 'ext-knowledge-base',
      title: '知识库',
      group: 'extension',
      icon: '📚',
      view: 'knowledge-base',
    });
    expect([...routes.keys()].sort()).toEqual([
      'DELETE /bases/:id',
      'DELETE /docs/:id',
      'DELETE /kbs/:id/chunks/:chunkId',
      'GET /bases',
      'GET /docs',
      'GET /docs/:id/chunks',
      'PATCH /kbs/:id',
      'POST /bases',
      'POST /docs/:id/reindex',
      'POST /import-url',
      'POST /search',
      'POST /test-search',
      'POST /upload',
    ]);
    expect(ctx.pipeline.listTools().some((t) => t.name === 'search_knowledge_base')).toBe(true);

    // Unload plugin cleanly
    await fiber.dispose();
    expect(ctx.pipeline.listTools().some((t) => t.name === 'search_knowledge_base')).toBe(false);
    expect(pages).toHaveLength(0);
    expect(routes.size).toBe(0);

    // Ensure auto_slot listener was also cleaned up
    const req: PipelineRequest = {
      event: makeEvent({ chatType: 'group', groupId: '100', senderId: 'u1', text: '测试' }),
      decision: { decidedBy: {} },
      contextSlots: {},
      tools: [],
      history: [],
    };
    await Promise.all(ctx.events.dispatch('parallel', ['bot/prepare-context', req]).map((fn) => fn(req)));
    expect(req.contextSlots['ext-knowledge-base']).toBeUndefined();
  });

  it('chunks uploaded Markdown/JSON, performs FTS5 + sqlite-vec RRF hybrid recall, and cascades deletes', async () => {
    const { storage, routes, embedCalls } = await setupEnv({
      pluginConfig: { chunkSize: 80, chunkOverlap: 20, topK: 3 },
    });

    const createBase = routes.get('POST /bases')!;
    const listBases = routes.get('GET /bases')!;
    const upload = routes.get('POST /upload')!;
    const testSearch = routes.get('POST /test-search')!;
    const delBase = routes.get('DELETE /bases/:id')!;

    const created = await createBase({ body: { name: '工程手册库', visibility: 'public' } }, {});
    expect(created.ok).toBe(true);
    const baseId = created.id;

    const mdContent = [
      '# 服务部署手册',
      '生产环境统一使用 Docker Compose 启动服务，核心监听端口为 8080，由 Nginx 反向代理转发 TLS 流量。',
      '每次发布前必须先执行数据库热备份，并在预发环境跑通全部自动化集成测试，确认零告警后方可灰度上线。',
      '## 考勤与请假规范',
      '正式员工每年享有 10 天带薪年假，请假超过 3 天需提前一周在 OA 系统提交主管审批。',
    ].join('\n\n');

    const upRes = await upload(
      { body: { baseId, title: '部署与考勤手册.md', filename: 'manual.md', content: mdContent } },
      {},
    );
    expect(upRes.ok).toBe(true);
    expect(upRes.chunkCount).toBeGreaterThanOrEqual(2);
    expect(upRes.embeddedCount).toBe(upRes.chunkCount);
    expect(upRes.pendingCount).toBe(0);
    expect(embedCalls.some((c) => c.kind === 'document')).toBe(true);

    // JSON upload works; unsupported file extension is rejected
    const jsonRes = await upload(
      { body: { baseId, filename: 'ports.json', content: '{"gatewayPort": 8080, "healthPath": "/healthz"}' } },
      {},
    );
    expect(jsonRes.ok).toBe(true);
    await expect(
      upload({ body: { baseId, filename: 'virus.exe', content: 'binary' } }, {}),
    ).rejects.toThrow(/\.md \/ \.txt \/ \.json/);

    // Hybrid RRF recall
    const searchRes = await testSearch(
      { body: { query: 'Docker 部署监听端口和 Nginx 配置', scopeKey: 'qq:group:999' } },
      {},
    );
    expect(searchRes.usedVector).toBe(storage.vecAvailable);
    expect(searchRes.hits.length).toBeGreaterThan(0);
    expect(searchRes.hits[0].docTitle).toBe('部署与考勤手册.md');
    expect(searchRes.hits[0].content).toContain('8080');
    expect(searchRes.hits[0].score).toBeGreaterThan(0);
    expect(embedCalls.some((c) => c.kind === 'query')).toBe(true);

    // Pure vector semantic recall (zero FTS keyword overlap: '年假/审批' vs query '考勤')
    if (storage.vecAvailable) {
      const vecOnlyDoc = await upload(
        { body: { baseId, title: '休假制度.md', content: '所有员工申请年假前需通过主管审批。' } },
        {},
      );
      expect(vecOnlyDoc.embeddedCount).toBe(1);
      const semanticRes = await testSearch(
        { body: { query: '考勤', scopeKey: 'qq:group:999', topK: 5 } },
        {},
      );
      expect(semanticRes.usedVector).toBe(true);
      expect(semanticRes.hits.some((h: any) => h.docTitle === '休假制度.md')).toBe(true);
    }

    // Listing reflects doc & chunk counts
    const listed = await listBases({}, {});
    expect(listed.bases[0].docCount).toBe(storage.vecAvailable ? 3 : 2);
    const expectedChunks = upRes.chunkCount + jsonRes.chunkCount + (storage.vecAvailable ? 1 : 0);
    expect(listed.bases[0].chunkCount).toBe(expectedChunks);

    // Cascade delete cleans kb_bases, kb_docs, kb_chunks, fts_kb, vec_kb
    const delRes = await delBase({ params: { id: String(baseId) } }, {});
    expect(delRes.ok).toBe(true);
    expect(delRes.deleted).toBe(true);
    expect(delRes.deletedChunks).toBe(expectedChunks);

    expect((storage.db.prepare('SELECT COUNT(*) AS c FROM kb_bases').get() as any).c).toBe(0);
    expect((storage.db.prepare('SELECT COUNT(*) AS c FROM kb_docs').get() as any).c).toBe(0);
    expect((storage.db.prepare('SELECT COUNT(*) AS c FROM kb_chunks').get() as any).c).toBe(0);
    expect((storage.db.prepare('SELECT COUNT(*) AS c FROM fts_kb').get() as any).c).toBe(0);
    if (storage.vecAvailable) {
      expect((storage.db.prepare('SELECT COUNT(*) AS c FROM vec_kb').get() as any).c).toBe(0);
    }
  });

  it('updates base metadata and applies persisted chunk and retrieval parameters', async () => {
    const { routes, storage } = await setupEnv();
    const created = await routes.get('POST /bases')!({ body: { name: 'Original', visibility: 'public' } }, {});
    const untouched = await routes.get('POST /bases')!({ body: { name: 'Untouched', visibility: 'public' } }, {});
    const params = { chunkSize: 100, chunkOverlap: 0, topK: 1 };
    const updated = await routes.get('PATCH /kbs/:id')!({
      params: { id: String(created.id) }, body: { name: ' Updated ', description: 'Manual', params },
    }, {});
    expect(updated.base).toMatchObject({ name: 'Updated', description: 'Manual', params });
    const listed = await routes.get('GET /bases')!({}, {});
    expect(listed.bases.find((base: { id: number }) => base.id === created.id)).toMatchObject(updated.base);
    expect(listed.bases.find((base: { id: number }) => base.id === untouched.id)).toMatchObject({
      name: 'Untouched', description: '', params: { chunkSize: 500, chunkOverlap: 80, topK: 4 },
    });
    const uploaded = await routes.get('POST /upload')!({
      body: { baseId: created.id, filename: 'manual.txt', content: 'deployment manual '.repeat(40) },
    }, {});
    expect(uploaded.chunkCount).toBeGreaterThan(1);
    const chunks = storage.db.prepare('SELECT content FROM kb_chunks WHERE base_id=?').all(created.id) as Array<{ content: string }>;
    expect(chunks.every((chunk) => chunk.content.length <= 100)).toBe(true);
    const result = await routes.get('POST /search')!({ body: { baseId: created.id, scopeKey: 'global', query: 'deployment' } }, {});
    expect(result.hits).toHaveLength(1);
  });

  it('rejects invalid edits atomically and hides bases outside the requested scope', async () => {
    const { routes, storage } = await setupEnv();
    const created = await routes.get('POST /bases')!({ body: { name: 'Private', visibility: 'private', scopeKey: 'qq:private:alice' } }, {});
    const edit = routes.get('PATCH /kbs/:id')!;
    const requestParams = { id: String(created.id) };
    const original = storage.db.prepare('SELECT * FROM kb_bases WHERE id=?').get(created.id);
    for (const params of [
      { chunkSize: 99 }, { chunkSize: 2001 }, { chunkSize: 100.5 }, { chunkSize: '100' },
      { chunkOverlap: -1 }, { chunkOverlap: 401 }, { chunkOverlap: 1.5 },
      { chunkSize: 100, chunkOverlap: 100 }, { topK: 0 }, { topK: 13 }, { topK: 1.5 }, { topK: null },
      { unknown: 1 }, null, [],
    ]) {
      await expect(edit({ params: requestParams, body: { name: 'Changed', params } }, {})).rejects.toThrow();
      expect(storage.db.prepare('SELECT * FROM kb_bases WHERE id=?').get(created.id)).toEqual(original);
    }
    for (const scopeKey of ['qq:private:bob', 'qq:group:123', 'global', 'invalid', '']) {
      let status = 0;
      await edit({ params: requestParams, body: { name: 'Leaked', scopeKey } }, {
        writeHead(code: number) { status = code; }, end() {},
      });
      expect(status).toBe(404);
    }
    expect(storage.db.prepare('SELECT * FROM kb_bases WHERE id=?').get(created.id)).toEqual(original);
    expect((await edit({ params: requestParams, body: { name: 'Allowed', scopeKey: 'qq:private:alice' } }, {})).base.name).toBe('Allowed');
    await expect(edit({ params: { id: '99999' }, body: { name: 'Missing' } }, {})).rejects.toThrow(/not found/);
  });

  it.each([false, true])('deletes precisely one chunk and its indexes (disableVec=%s)', async (disableVec) => {
    const { routes, storage } = await setupEnv({ disableVec });
    const created = await routes.get('POST /bases')!({ body: { name: 'Base', visibility: 'public' } }, {});
    const other = await routes.get('POST /bases')!({ body: { name: 'Other', visibility: 'public' } }, {});
    await routes.get('POST /upload')!({ body: { baseId: created.id, filename: 'first.txt', content: 'deployment first' } }, {});
    await routes.get('POST /upload')!({ body: { baseId: created.id, filename: 'second.txt', content: 'deployment second' } }, {});
    const chunks = storage.db.prepare('SELECT id FROM kb_chunks WHERE base_id=? ORDER BY id').all(created.id) as Array<{ id: number }>;
    const chunkId = chunks[0]!.id;
    const remove = routes.get('DELETE /kbs/:id/chunks/:chunkId')!;
    for (const id of [other.id, 99999]) {
      let status = 0;
      await remove({ params: { id: String(id), chunkId: String(chunkId) } }, { writeHead(code: number) { status = code; }, end() {} });
      expect(status).toBe(404);
    }
    const result = await remove({ params: { id: String(created.id), chunkId: String(chunkId) } }, {});
    expect(result).toMatchObject({ ok: true, deleted: true, chunkId });
    for (const table of ['kb_chunks', 'fts_kb', ...(storage.vecAvailable ? ['vec_kb'] : [])]) {
      expect(storage.db.prepare(`SELECT rowid FROM ${table} WHERE rowid=?`).get(chunkId)).toBeUndefined();
      expect(storage.db.prepare(`SELECT rowid FROM ${table} WHERE rowid=?`).get(chunks[1]!.id)).toBeDefined();
    }
    let status = 0;
    await remove({ params: { id: String(created.id), chunkId: String(chunkId) } }, { writeHead(code: number) { status = code; }, end() {} });
    expect(status).toBe(404);
    await expect(remove({ params: { id: String(created.id), chunkId: '1.5' } }, {})).rejects.toThrow(/Invalid chunk/);
  });

  it('rolls back both indexes when chunk deletion fails', async () => {
    const { routes, storage } = await setupEnv();
    const created = await routes.get('POST /bases')!({ body: { name: 'Base', visibility: 'public' } }, {});
    await routes.get('POST /upload')!({ body: { baseId: created.id, filename: 'manual.txt', content: 'deployment manual' } }, {});
    const chunk = storage.db.prepare('SELECT id FROM kb_chunks WHERE base_id=?').get(created.id) as { id: number };
    storage.db.exec("CREATE TRIGGER prevent_chunk_delete BEFORE DELETE ON kb_chunks BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    await expect(routes.get('DELETE /kbs/:id/chunks/:chunkId')!({ params: { id: String(created.id), chunkId: String(chunk.id) } }, {})).rejects.toThrow();
    for (const table of ['kb_chunks', 'fts_kb', ...(storage.vecAvailable ? ['vec_kb'] : [])]) {
      expect(storage.db.prepare(`SELECT rowid FROM ${table} WHERE rowid=?`).get(chunk.id)).toBeDefined();
    }
  });

  it('does not trigger retrieval on casual chat in tool_only mode, mounts tool on trigger words, and only writes contextSlots in auto_slot mode', async () => {
    const { ctx, routes, embedCalls, chatCalls } = await setupEnv({
      pluginConfig: { injectMode: 'tool_only' },
    });

    const base = await routes.get('POST /bases')!({ body: { name: '规则库', visibility: 'public' } }, {});
    await routes.get('POST /upload')!(
      { body: { baseId: base.id, title: '部署规则.md', content: '上线规则：周五禁止生产环境直接发版。' } },
      {},
    );
    embedCalls.length = 0;

    // v2 没有 pipeline.dispatch：工具暴露由 selectTools 决定（turn-runner 的同一入口），
    // 再把选中的工具交给真实 reason-loop 跑一次 LLM 调用 —— chatCalls 依旧是
    // 「模型实际收到的工具清单」，只是驱动者从 v1 dispatch 换成 v2 主链组件。
    const runTurn = async (event: UnifiedMessageEvent): Promise<void> => {
      const selected = ctx.pipeline.selectTools(event, { decidedBy: {} }, false);
      await runReasonLoop({
        llm: ctx.llm,
        pipeline: ctx.pipeline,
        event,
        systemPrompt: '',
        userText: event.text,
        tools: selected.tools,
      });
    };

    // 1. Casual chat without trigger words -> 0 KB retrieval, search_knowledge_base NOT mounted
    const casualEvent = makeEvent({ chatType: 'group', groupId: '100', senderId: 'u1', text: '今天午饭吃拉面还是盖浇饭？' });
    expect(
      ctx.pipeline.selectTools(casualEvent, { decidedBy: {} }, false).tools.map((t) => t.name),
    ).not.toContain('search_knowledge_base');
    await runTurn(casualEvent);
    expect(embedCalls).toHaveLength(0);
    expect(chatCalls).toHaveLength(1);
    expect(chatCalls[0].tools?.some((t) => t.name === 'search_knowledge_base')).toBeFalsy();

    // 2. Query with trigger word ('规则' / '查资料') -> search_knowledge_base IS mounted
    const triggeredEvent = makeEvent({ chatType: 'group', groupId: '100', senderId: 'u1', text: '帮我查资料，周五发版有什么规则？' });
    expect(
      ctx.pipeline.selectTools(triggeredEvent, { decidedBy: {} }, false).tools.map((t) => t.name),
    ).toContain('search_knowledge_base');
    await runTurn(triggeredEvent);
    expect(chatCalls).toHaveLength(2);
    expect(chatCalls[1].tools?.some((t) => t.name === 'search_knowledge_base')).toBe(true);

    // Invoking tool returns formatted snippets with document title and RRF score
    const toolOut = await ctx.pipeline.invokeTool(
      'search_knowledge_base',
      { query: '周五发版规则' },
      makeEvent({ chatType: 'group', groupId: '100', senderId: 'u1', text: '查规则' }),
    );
    expect(typeof toolOut).toBe('string');
    expect(String(toolOut)).toContain('部署规则.md');
    expect(String(toolOut)).toContain('周五禁止生产环境直接发版');
    expect(String(toolOut)).toContain('score=');

    // 3. auto_slot mode writes ONLY to req.contextSlots['ext-knowledge-base'] and NEVER mutates req.history
    const autoEnv = await setupEnv({ pluginConfig: { injectMode: 'auto_slot' } });
    const b2 = await autoEnv.routes.get('POST /bases')!({ body: { name: '公共手册', visibility: 'public' } }, {});
    await autoEnv.routes.get('POST /upload')!(
      { body: { baseId: b2.id, title: '端口说明.md', content: 'API 网关固定监听 9090 端口。' } },
      {},
    );
    const req: PipelineRequest = {
      event: makeEvent({ chatType: 'group', groupId: '100', senderId: 'u1', text: 'API 网关监听哪个端口' }),
      decision: { decidedBy: {} },
      contextSlots: {},
      tools: [],
      history: [{ role: 'user', content: '原始历史消息' }],
    };
    const origHistory = [...req.history];
    await Promise.all(autoEnv.ctx.events.dispatch('parallel', ['bot/prepare-context', req]).map((fn) => fn(req)));
    expect(req.contextSlots['ext-knowledge-base']).toContain('端口说明.md');
    expect(req.contextSlots['ext-knowledge-base']).toContain('9090');
    expect(req.history).toEqual(origHistory);
  });

  it('enforces strict dual privacy wall across private, group A, group B, and public knowledge bases', async () => {
    const { ctx, routes } = await setupEnv();
    const createBase = routes.get('POST /bases')!;
    const upload = routes.get('POST /upload')!;
    const testSearch = routes.get('POST /test-search')!;

    const pubBase = await createBase({ body: { name: '公共库', visibility: 'public' } }, {});
    const groupABase = await createBase({ body: { name: 'A群库', visibility: 'group_shared', scopeKey: 'qq:group:1001' } }, {});
    const groupBBase = await createBase({ body: { name: 'B群库', visibility: 'group_shared', scopeKey: 'qq:group:2002' } }, {});
    const alicePrivBase = await createBase({ body: { name: 'Alice私密库', visibility: 'private', scopeKey: 'qq:private:alice' } }, {});

    await upload({ body: { baseId: pubBase.id, title: '公共公告.md', content: '机密代号指南：PUBLIC_TOKEN_000 全部可见。' } }, {});
    await upload({ body: { baseId: groupABase.id, title: 'A群机密.md', content: '机密代号指南：GROUP_A_TOKEN_111 仅A群内部可见。' } }, {});
    await upload({ body: { baseId: groupBBase.id, title: 'B群机密.md', content: '机密代号指南：GROUP_B_TOKEN_222 仅B群内部可见。' } }, {});
    await upload({ body: { baseId: alicePrivBase.id, title: 'Alice日记.md', content: '机密代号指南：ALICE_PRIVATE_999 仅Alice私聊可见。' } }, {});

    // Group A sees Public + Group A, NEVER Group B or Alice's Private
    const groupARes = await testSearch(
      { body: { query: '机密代号指南', scopeKey: 'qq:group:1001', topK: 10 } },
      {},
    );
    const groupAText = groupARes.hits.map((h: any) => h.content).join('\n');
    expect(groupAText).toContain('PUBLIC_TOKEN_000');
    expect(groupAText).toContain('GROUP_A_TOKEN_111');
    expect(groupAText).not.toContain('GROUP_B_TOKEN_222');
    expect(groupAText).not.toContain('ALICE_PRIVATE_999');

    // Even Alice herself inside Group B CANNOT leak her private KB or Group A's KB
    const aliceInGroupB = await ctx.pipeline.invokeTool(
      'search_knowledge_base',
      { query: '机密代号指南', topK: 10 },
      makeEvent({ chatType: 'group', groupId: '2002', senderId: 'alice', text: '查知识库' }),
    );
    expect(String(aliceInGroupB)).toContain('PUBLIC_TOKEN_000');
    expect(String(aliceInGroupB)).toContain('GROUP_B_TOKEN_222');
    expect(String(aliceInGroupB)).not.toContain('GROUP_A_TOKEN_111');
    expect(String(aliceInGroupB)).not.toContain('ALICE_PRIVATE_999');

    // Passing private baseId explicitly from group chat MUST STILL be blocked by privacyClause
    const bypassAttempt = await testSearch(
      { body: { query: 'ALICE_PRIVATE_999 机密代号指南', scopeKey: 'qq:group:1001', baseId: alicePrivBase.id } },
      {},
    );
    expect(bypassAttempt.hits).toHaveLength(0);

    // Alice in private chat sees Public + Alice's Private, NOT Group A / Group B (no member_aliases)
    const alicePrivRes = await testSearch(
      { body: { query: '机密代号指南', scopeKey: 'qq:private:alice', topK: 10 } },
      {},
    );
    const alicePrivText = alicePrivRes.hits.map((h: any) => h.content).join('\n');
    expect(alicePrivText).toContain('PUBLIC_TOKEN_000');
    expect(alicePrivText).toContain('ALICE_PRIVATE_999');
    expect(alicePrivText).not.toContain('GROUP_A_TOKEN_111');
    expect(alicePrivText).not.toContain('GROUP_B_TOKEN_222');

    // Bob in private chat sees ONLY Public, NEVER Alice's Private
    const bobPrivRes = await testSearch(
      { body: { query: '机密代号指南', scopeKey: 'qq:private:bob', topK: 10 } },
      {},
    );
    const bobPrivText = bobPrivRes.hits.map((h: any) => h.content).join('\n');
    expect(bobPrivText).toContain('PUBLIC_TOKEN_000');
    expect(bobPrivText).not.toContain('ALICE_PRIVATE_999');
  });

  it('blocks SSRF targets & 3xx internal redirects in import-url while stripping HTML cleanly for public URLs', async () => {
    const { routes } = await setupEnv();
    const base = await routes.get('POST /bases')!({ body: { name: '网页资料库', visibility: 'public' } }, {});
    const importUrl = routes.get('POST /import-url')!;
    const testSearch = routes.get('POST /test-search')!;

    const fetchSpy = vi.fn(async (input: any) => {
      const u = String(input);
      if (u === 'https://docs.example.com/redir-loopback') {
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8080/admin' } });
      }
      if (u === 'https://docs.example.com/redir-metadata') {
        return new Response(null, { status: 301, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
      }
      if (u === 'https://docs.example.com/redir-ipv6') {
        return new Response(null, { status: 307, headers: { location: 'http://[::1]/secret' } });
      }
      if (u === 'https://docs.example.com/redir-proto-rel') {
        return new Response(null, { status: 302, headers: { location: '//127.0.0.1/admin' } });
      }
      if (u === 'https://docs.example.com/old') {
        return new Response(null, { status: 302, headers: { location: '/guide.html' } });
      }
      if (u === 'https://docs.example.com/guide.html') {
        return new Response(
          `<!doctype html><html><head><title>GraphQL 爬虫指南</title><style>.hide{display:none}</style></head>
           <body><script>alert("xss")</script><h1>GraphQL 教程</h1><p>使用分页游标 &amp; 限流策略安全抓取公开接口。</p></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const blockedUrls = [
      'http://localhost/admin',
      'http://sub.localhost:3000/api',
      'http://printer.local/status',
      'http://127.0.0.1/secret',
      'http://127.10.20.30/',
      'http://0.0.0.0/',
      'http://2130706433/',
      'http://0x7f000001/',
      'http://10.0.0.5/internal',
      'http://172.16.0.1/panel',
      'http://172.31.255.254/panel',
      'http://192.168.1.1/router',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/admin',
      'http://[fc00::1]/ula',
      'http://[fd12:3456::1]/ula',
      'http://[fe80::1]/link-local',
      'http://[::ffff:127.0.0.1]/mapped',
      'http://[::ffff:169.254.169.254]/mapped-meta',
      'file:///etc/passwd',
      'ftp://example.com/doc.txt',
      'http://user:pass@example.com/doc',
    ];
    for (const url of blockedUrls) {
      await expect(importUrl({ body: { baseId: base.id, url } }, {})).rejects.toThrow();
    }
    // Direct SSRF attempts must never reach fetch()
    expect(fetchSpy).toHaveBeenCalledTimes(0);

    // 3xx redirects to internal targets must be blocked before fetching the redirect target
    await expect(
      importUrl({ body: { baseId: base.id, url: 'https://docs.example.com/redir-loopback' } }, {}),
    ).rejects.toThrow(/IPv4|内网/);
    await expect(
      importUrl({ body: { baseId: base.id, url: 'https://docs.example.com/redir-metadata' } }, {}),
    ).rejects.toThrow(/IPv4|内网/);
    await expect(
      importUrl({ body: { baseId: base.id, url: 'https://docs.example.com/redir-ipv6' } }, {}),
    ).rejects.toThrow(/IPv6|内网/);
    await expect(
      importUrl({ body: { baseId: base.id, url: 'https://docs.example.com/redir-proto-rel' } }, {}),
    ).rejects.toThrow(/IPv4|内网/);
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(fetchSpy.mock.calls.every(([url]) => String(url).startsWith('https://docs.example.com/'))).toBe(true);

    // HTTP-style response returns 400 JSON on SSRF block
    let statusCode = 0;
    let bodyJson = '';
    await importUrl(
      { body: { baseId: base.id, url: 'http://169.254.169.254/latest/meta-data/' } },
      {
        writeHead(code: number) { statusCode = code; },
        end(data: string) { bodyJson = data; },
      },
    );
    expect(statusCode).toBe(400);
    expect(JSON.parse(bodyJson).ok).toBe(false);

    // Public 302 redirect -> public HTML page strips <script>/<style>/tags and ingests cleanly
    const okRes = await importUrl({ body: { baseId: base.id, url: 'https://docs.example.com/old' } }, {});
    expect(okRes.ok).toBe(true);
    expect(okRes.title).toBe('GraphQL 爬虫指南');
    expect(okRes.url).toBe('https://docs.example.com/guide.html');

    const hitRes = await testSearch({ body: { query: 'GraphQL 分页游标限流', scopeKey: 'qq:group:1' } }, {});
    expect(hitRes.hits).toHaveLength(1);
    expect(hitRes.hits[0].content).toContain('使用分页游标 & 限流策略安全抓取公开接口');
    expect(hitRes.hits[0].content).not.toContain('<script>');
    expect(hitRes.hits[0].content).not.toContain('alert("xss")');
    expect(hitRes.hits[0].content).not.toContain('.hide');
  });

  it('同源先预览后确认，不重抓；只索引变更块，重复内容不改修订时间', async () => {
    const { routes, storage, embedCalls } = await setupEnv({ pluginConfig: { chunkSize: 16, chunkOverlap: 0 } });
    const { id: baseId } = await routes.get('POST /bases')!({ body: { name: '手册' } }, {});
    const url = 'https://docs.example.org/manual?lang=zh';
    const original = 'Alpha1234567\nBravo1234567\nCharlie12345';
    const replacement = 'Charlie12345\nDelta1234567\nAlpha1234567';
    let html = original;
    const fetch = vi.fn(async () => new Response(html));
    vi.stubGlobal('fetch', fetch);
    const link = routes.get('POST /import-url')!;
    const body = { baseId, url, title: '手册', scopeKey: 'global' };
    const { docId } = await link({ body: { ...body, url: `${url}#intro` } }, {});
    const version = { ...body, docId, expectedRevision: 1 };
    const snapshot = () => storage.db.prepare('SELECT revision,updated_at,source FROM kb_docs WHERE id=?').get(docId);
    const initial = snapshot();
    embedCalls.length = 0;
    await expect(link({ body }, {})).rejects.toThrow(/已有该来源/);
    await expect(routes.get('POST /upload')!({ body: { baseId, sourceUrl: url, content: '另一份摘录' } }, {})).rejects.toThrow(/已有该来源/);
    expect(fetch).toHaveBeenCalledOnce();
    expect(await link({ body: { ...version, preview: true } }, {})).toMatchObject({ sameContent: true, preview: true });
    html = replacement;
    const preview = await link({ body: { ...version, preview: true } }, {});
    expect(preview).toMatchObject({ url, sameContent: false, content: replacement });
    expect(snapshot()).toEqual(initial);
    expect(embedCalls).toHaveLength(0);
    html = '预览后的新内容，不应替换已经确认的正文';
    const commit = () => routes.get('POST /upload')!({ body: { ...version, sourceUrl: preview.url, content: preview.content, format: 'txt' } }, {});
    expect(await commit()).toMatchObject({ docId, revision: 2, reusedCount: 2, removedCount: 1 });
    await expect(commit()).rejects.toThrow(/已变更/);
    expect(fetch).toHaveBeenCalledTimes(3);
    if (storage.vecAvailable) expect(embedCalls.flatMap(call => call.texts)).toEqual(['Delta1234567']);
    const after = snapshot();
    expect(after).toMatchObject({ revision: 2, source: url, updated_at: expect.any(Number) });
    html = replacement;
    expect(await link({ body: { ...version, expectedRevision: 2 } }, {})).toMatchObject({ docId, revision: 2, reusedCount: 3 });
    expect(snapshot()).toEqual(after);
  });

  it('只有标题、脚本或隐藏模板的网页不能预览或覆盖旧正文，正常页面继续沿用原哈希', async () => {
    const { routes, storage, embedCalls } = await setupEnv({ disableVec: true });
    const { id: baseId } = await routes.get('POST /bases')!({ body: { name: '手册' } }, {});
    const url = 'https://docs.example.org/manual';
    const original = '<html><head><title>手册</title></head><body><p>端口是 9090</p></body></html>';
    let html = original;
    vi.stubGlobal('fetch', async () => new Response(html));
    const link = routes.get('POST /import-url')!;
    const { docId } = await link({ body: { baseId, url } }, {});
    const version = { baseId, url, docId, expectedRevision: 1 };
    const snapshot = () => storage.db.prepare(`SELECT d.content_hash,d.revision,d.updated_at,c.id,c.content
      FROM kb_docs d JOIN kb_chunks c ON c.doc_id=d.id WHERE d.id=? ORDER BY c.id`).all(docId);
    const before = snapshot();
    expect(before).toMatchObject([{ revision: 1, content: extKb.stripHtml(original) }]);
    for (html of ['<head><title>手册</title></head><body><script>start()</script></body>',
      '<TITLE>手册</TITLE><div id="app">&nbsp;</div>', '<head><title>手册</title></head><body><template>加载</template><!--app--></body>']) {
      await expect(link({ body: { ...version, preview: true } }, {})).rejects.toThrow(/没有可入库的正文/);
      await expect(link({ body: version }, {})).rejects.toThrow(/没有可入库的正文/);
      expect(snapshot()).toEqual(before);
    }
    html = original;
    expect(await link({ body: { ...version, preview: true } }, {})).toMatchObject({ sameContent: true });
    expect(await link({ body: version }, {})).toMatchObject({ revision: 1, removedCount: 0 });
    expect(snapshot()).toEqual(before);
    expect(embedCalls).toHaveLength(0);
  });

  it('换库、换源、过期版本先于网络拒绝；重定向、部分响应和抓取中换版不能覆盖原文', async () => {
    const { routes, storage } = await setupEnv({ disableVec: true });
    const scopeKey = 'qq:private:alice';
    const { id: baseId } = await routes.get('POST /bases')!({ body: { name: '私有', visibility: 'private', scopeKey } }, {});
    const { id: other } = await routes.get('POST /bases')!({ body: { name: '其他' } }, {});
    const url = 'https://docs.example.org/manual';
    const upload = routes.get('POST /upload')!;
    const { docId } = await upload({ body: { baseId, sourceUrl: url, content: '原文' } }, {});
    const body = { baseId, docId, scopeKey, url, expectedRevision: 1 };
    const link = (patch: Record<string, unknown> = {}) => routes.get('POST /import-url')!({ body: { ...body, ...patch } }, {});
    const fetch = vi.fn(async () => new Response('不应到达'));
    vi.stubGlobal('fetch', fetch);
    for (const patch of [{ baseId: other }, { scopeKey: 'qq:private:bob' }, { expectedRevision: 2 }, { expectedRevision: undefined },
      { url: `${url}?x` }, { docId: [docId] }, { expectedRevision: true }, { baseId: [baseId] }]) {
      await expect(link(patch)).rejects.toThrow();
    }
    await expect(routes.get('POST /import-url')!({ query: { scopeKey }, body: { ...body, scopeKey: 'qq:private:bob' } }, {})).rejects.toThrow(/作用域/);
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/other' } }));
    await expect(link()).rejects.toThrow(/来源/);
    expect(fetch).toHaveBeenCalledOnce();
    fetch.mockResolvedValueOnce(new Response('部分', { status: 206 }));
    await expect(link()).rejects.toThrow(/不完整/);
    fetch.mockImplementationOnce(async () => {
      await upload({ body: { ...body, sourceUrl: url, content: '另一位编辑已写入' } }, {});
      return new Response('旧预览');
    });
    await expect(link({ preview: true })).rejects.toThrow(/已变更/);
    expect(storage.db.prepare('SELECT content FROM kb_chunks WHERE doc_id=?').all(docId)).toEqual([{ content: '另一位编辑已写入' }]);
  });

  it('degrades smoothly to pure FTS5 when vecAvailable is false, embed fails, or embedding dimension changes', async () => {
    // 1. vecAvailable === false
    const noVecEnv = await setupEnv({ disableVec: true });
    const b1 = await noVecEnv.routes.get('POST /bases')!({ body: { name: '纯FTS库', visibility: 'public' } }, {});
    const up1 = await noVecEnv.routes.get('POST /upload')!(
      { body: { baseId: b1.id, title: '降级文档.md', content: '当向量扩展不可用时，依然支持中文分词检索。' } },
      {},
    );
    expect(up1.ok).toBe(true);
    expect(up1.pendingCount).toBe(up1.chunkCount);
    const s1 = await noVecEnv.routes.get('POST /test-search')!(
      { body: { query: '中文分词检索', scopeKey: 'qq:group:1' } },
      {},
    );
    expect(s1.usedVector).toBe(false);
    expect(s1.hits).toHaveLength(1);

    // 2. Embed failure leaves pending without blocking FTS
    const failEnv = await setupEnv({ failEmbed: true });
    const b2 = await failEnv.routes.get('POST /bases')!({ body: { name: '异常回退库', visibility: 'public' } }, {});
    const up2 = await failEnv.routes.get('POST /upload')!(
      { body: { baseId: b2.id, title: '容错说明.md', content: '嵌入接口超时也不影响全文关键词命中。' } },
      {},
    );
    expect(up2.ok).toBe(true);
    expect(up2.embeddedCount).toBe(0);
    expect(up2.pendingCount).toBe(1);
    const s2 = await failEnv.routes.get('POST /test-search')!(
      { body: { query: '关键词命中', scopeKey: 'qq:group:1' } },
      {},
    );
    expect(s2.usedVector).toBe(false);
    expect(s2.hits).toHaveLength(1);

    // 3. Profile dimension change (16d -> 8d) degrades to FTS5 during rebuild, then resumes vector recall
    const switchEnv = await setupEnv({ profile: makeProfile('prof-16', 16) });
    if (switchEnv.storage.vecAvailable) {
      const b3 = await switchEnv.routes.get('POST /bases')!({ body: { name: '维度切换库', visibility: 'public' } }, {});
      await switchEnv.routes.get('POST /upload')!(
        { body: { baseId: b3.id, title: '架构文档.md', content: '使用 Docker 容器部署微服务并开放 8080 端口。' } },
        {},
      );
      switchEnv.setEmbedDelay(60);
      switchEnv.setProfile(makeProfile('prof-8', 8));

      // Search triggered right after dimension change degrades to FTS5 while rebuilding
      const duringRebuild = await switchEnv.routes.get('POST /test-search')!(
        { body: { query: 'Docker 微服务端口', scopeKey: 'qq:group:1' } },
        {},
      );
      expect(duringRebuild.usedVector).toBe(false);
      expect(duringRebuild.hits).toHaveLength(1);

      // Wait for background rebuild to finish
      await new Promise((r) => setTimeout(r, 150));
      switchEnv.setEmbedDelay(0);
      const afterRebuild = await switchEnv.routes.get('POST /test-search')!(
        { body: { query: 'Docker 微服务端口', scopeKey: 'qq:group:1' } },
        {},
      );
      expect(afterRebuild.usedVector).toBe(true);
      expect(afterRebuild.hits).toHaveLength(1);
      const vecDdl = (
        switchEnv.storage.db
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'vec_kb'")
          .get() as { sql: string }
      ).sql;
      expect(vecDdl).toContain('float[8]');
    }
  });
  it('discards embeddings returned after their document was deleted', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const env = await setupEnv({ onEmbed: () => pending });
    if (!env.storage.vecAvailable) return;
    const base = await env.routes.get('POST /bases')!({ body: { name: 'Test', visibility: 'public' } }, {});
    const upload = env.routes.get('POST /upload')!({ body: { baseId: base.id, content: 'Document to remove' } }, {});
    try {
      await expect.poll(() => env.embedCalls.length).toBe(1);
      const doc = env.storage.db.prepare('SELECT id FROM kb_docs WHERE base_id=?').get(base.id) as { id: number };
      expect(await env.routes.get('DELETE /docs/:id')!({ params: { id: String(doc.id) } }, {}))
        .toMatchObject({ ok: true, deletedChunks: 1 });
    } finally {
      release();
    }
    expect(await upload).toMatchObject({ embeddedCount: 0 });
    expect(env.storage.db.prepare('SELECT COUNT(*) AS count FROM vec_kb').get()).toEqual({ count: 0 });
  });

  it('only indexes surviving documents when concurrent uploads finish after deletion', async () => {
    await forallAsync('late embeddings never recreate deleted chunks', (rng) => {
      const count = rng.int(2, 6);
      const firstDeleted = rng.int(0, count - 2);
      return Array.from({ length: count }, (_, index) => ({
        title: `Document ${index}`,
        deleted: index === firstDeleted || (index !== count - 1 && rng.bool()),
        releaseOrder: rng.nextU32(),
      }));
    }, async (documents) => {
      const gates = documents.map(() => Promise.withResolvers<void>());
      let nextGate = 0;
      const env = await setupEnv({ onEmbed: () => gates[nextGate++]!.promise });
      if (!env.storage.vecAvailable) return;
      const base = await env.routes.get('POST /bases')!({ body: { name: 'Test', visibility: 'public' } }, {});
      const uploads = [];
      try {
        for (const { title } of documents) {
          uploads.push(env.routes.get('POST /upload')!({ body: { baseId: base.id, title, content: `Indexed text for ${title}` } }, {}));
        }
        expect(nextGate).toBe(documents.length);
        for (const { title, deleted } of documents) {
          if (!deleted) continue;
          const doc = env.storage.db.prepare('SELECT id FROM kb_docs WHERE base_id=? AND title=?').get(base.id, title) as { id: number };
          expect(await env.routes.get('DELETE /docs/:id')!({ params: { id: String(doc.id) } }, {}))
            .toMatchObject({ ok: true, deletedChunks: 1 });
        }
        const order = documents.map((_, index) => index).sort((a, b) => documents[a]!.releaseOrder - documents[b]!.releaseOrder);
        for (const index of order) {
          gates[index]!.resolve();
          expect(await uploads[index]).toMatchObject({ embeddedCount: documents[index]!.deleted ? 0 : 1 });
        }
        const rows = env.storage.db.prepare(`
          SELECT d.title FROM vec_kb v
          LEFT JOIN kb_chunks c ON c.id=v.rowid
          LEFT JOIN kb_docs d ON d.id=c.doc_id
          ORDER BY v.rowid
        `).all();
        expect(rows).toEqual(documents.filter(({ deleted }) => !deleted).map(({ title }) => ({ title })));
      } finally {
        for (const gate of gates) gate.resolve();
        await Promise.allSettled(uploads);
      }
    }, { runs: 10 });
  });

  it('restarts an in-progress backfill when the embedding model changes again', async () => {
    const baseProfile = makeProfile('same-profile', 16);
    const profile = (modelUid: string) => ({ ...baseProfile, modelUid });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const env = await setupEnv({
      profile: profile('test/first'),
      async onEmbed(req, active) {
        if (req.kind === 'document' && active.modelUid === 'test/second') await pending;
      },
    });
    if (!env.storage.vecAvailable) return;
    const base = await env.routes.get('POST /bases')!({ body: { name: 'Test', visibility: 'public' } }, {});
    await env.routes.get('POST /upload')!({ body: { baseId: base.id, content: 'An indexed document survives the switch' } }, {});
    const search = () => env.routes.get('POST /test-search')!({ body: { query: 'indexed document', scopeKey: 'qq:group:1' } }, {});
    try {
      env.setProfile(profile('test/second'));
      expect(await search()).toMatchObject({ usedVector: false });
      const stale = env.embedCalls.at(-1);
      expect(stale?.kind).toBe('document');
      env.setProfile(profile('test/third'));
      await search();
      expect(stale?.signal?.aborted).toBe(true);
      expect(env.embedCalls.filter((call) => call.kind === 'document')).toHaveLength(3);
      await expect.poll(async () => (await search()).usedVector).toBe(true);
    } finally {
      release();
    }
  });

  it('keeps fallback model vectors out of the configured model index and queries', async () => {
    const profile = { ...makeProfile('test', 16), modelUid: 'first/test' };
    let useFallback = true;
    const env = await setupEnv({
      profile,
      async onEmbed() {
        if (useFallback) return { ...profile, modelUid: 'second/test' };
      },
    });
    if (!env.storage.vecAvailable) return;
    const base = await env.routes.get('POST /bases')!({ body: { name: 'Test', visibility: 'public' } }, {});
    const upload = (content: string) => env.routes.get('POST /upload')!({ body: { baseId: base.id, content } }, {});
    const search = () => env.routes.get('POST /test-search')!({ body: { query: 'indexed document', scopeKey: 'qq:group:1' } }, {});

    expect(await upload('An indexed document using the fallback model')).toMatchObject({ embeddedCount: 0 });
    expect(env.storage.db.prepare('SELECT COUNT(*) AS count FROM vec_kb').get()).toEqual({ count: 0 });

    useFallback = false;
    expect(await upload('An indexed document using the primary model')).toMatchObject({ embeddedCount: 1 });
    expect(await search()).toMatchObject({ usedVector: true });

    useFallback = true;
    const result = await search();
    expect(result.usedVector).toBe(false);
    expect(result.hits).toHaveLength(2);
  });

  it('POST /search enforces scope privacy and GET /docs/:id/chunks returns 404 for cross-scope access', async () => {
    const { routes } = await setupEnv({ pluginConfig: { chunkSize: 80, chunkOverlap: 10, topK: 4 } });
    const createBase = routes.get('POST /bases')!;
    const upload = routes.get('POST /upload')!;
    const search = routes.get('POST /search')!;
    const chunksRoute = routes.get('GET /docs/:id/chunks')!;

    const publicBase = await createBase({ body: { name: '公开手册', visibility: 'public' } }, {});
    const privateBase = await createBase({ body: { name: '私密手册', visibility: 'private', scopeKey: 'qq:private:u1' } }, {});
    const publicDoc = await upload(
      { body: { baseId: publicBase.id, title: '公开部署.md', content: '公开部署端口是 8080，Nginx 负责反向代理。' } },
      {},
    );
    const privateDoc = await upload(
      { body: { baseId: privateBase.id, title: '私密年假.md', content: '私密年假制度：每年十天，需要主管审批。' } },
      {},
    );

    const groupSearch = await search({ body: { scopeKey: 'qq:group:999', query: '部署端口 Nginx' } }, {});
    expect(groupSearch.ok).toBe(true);
    expect(groupSearch.hits.some((hit: any) => hit.docTitle === '公开部署.md')).toBe(true);
    expect(groupSearch.hits.some((hit: any) => hit.docTitle === '私密年假.md')).toBe(false);

    const privateSearch = await search({ body: { scopeKey: 'qq:private:u1', query: '年假 审批' } }, {});
    expect(privateSearch.hits.some((hit: any) => hit.docTitle === '私密年假.md')).toBe(true);

    let status = 200;
    let body = '';
    const res = { writeHead(code: number) { status = code; }, end(data: string) { body = data; } };
    await chunksRoute({ params: { id: String(privateDoc.docId) }, query: { scopeKey: 'qq:group:999' } }, res);
    expect(status).toBe(404);
    expect(body).toContain('文档不存在');

    const own = await chunksRoute({ params: { id: String(privateDoc.docId) }, query: { scopeKey: 'qq:private:u1' } }, {});
    expect(own.ok).toBe(true);
    expect(own.chunks.length).toBeGreaterThan(0);

    let missingStatus = 200;
    let missingBody = '';
    await chunksRoute(
      { params: { id: '999999' }, query: {} },
      { writeHead(code: number) { missingStatus = code; }, end(data: string) { missingBody = data; } },
    );
    expect(missingStatus).toBe(404);
    expect(missingBody).toContain('文档不存在');
  });

  it('保留完整 v2 scope，且 global 允许公共库分块', async () => {
    const { routes } = await setupEnv({ pluginConfig: { chunkSize: 80, chunkOverlap: 10, topK: 4 } });
    const created = await routes.get('POST /bases')!({
      body: { name: '群规', visibility: 'group_shared', scopeKey: 'qq:group:123' },
    }, {});
    expect((created as { base: { scope_key: string } }).base.scope_key).toBe('qq:group:123');

    const publicBase = await routes.get('POST /bases')!({ body: { name: '公共', visibility: 'public' } }, {});
    const doc = await routes.get('POST /upload')!({
      body: { baseId: (publicBase as { id: number }).id, title: '公共.md', content: '公共知识：部署端口 8080。' },
    }, {});
    const chunks = await routes.get('GET /docs/:id/chunks')!({
      params: { id: String((doc as { docId: number }).docId) }, query: { scopeKey: 'global' },
    }, {});
    expect((chunks as { ok: boolean }).ok).toBe(true);
    expect((chunks as { chunks: unknown[] }).chunks.length).toBeGreaterThan(0);

    let status = 200;
    await routes.get('GET /docs/:id/chunks')!(
      { params: { id: String((doc as { docId: number }).docId) }, query: {} },
      { writeHead(code: number) { status = code; }, end() {} },
    );
    expect(status).toBe(400);
  });

  it('rejects v1 and malformed scopes at both KB creation and preview APIs', async () => {
    const { routes } = await setupEnv({ disableVec: true });
    const create = routes.get('POST /bases')!;
    for (const scopeKey of ['group:123', '123', 'qq:group:', 'qq:group:bad value', 'qq:private:123']) {
      await expect(create({ body: { name: 'Invalid', visibility: 'group_shared', scopeKey } }, {})).rejects.toThrow(/scopeKey/);
    }
    await expect(create({ body: { name: 'Legacy', visibility: 'group_shared', groupId: '123' } }, {})).rejects.toThrow(/scopeKey/);
    await expect(create({ body: { name: 'Invalid public', visibility: 'public', scopeKey: 'group:123' } }, {})).rejects.toThrow(/global/);
    for (const endpoint of ['POST /search', 'POST /test-search']) {
      for (const scopeKey of ['group:123', 'private:alice', 'qq:group:bad value', '']) {
        await expect(routes.get(endpoint)!({ body: { scopeKey, query: '知识库' } }, {})).rejects.toThrow(/scopeKey/);
      }
    }
  });

  it('isolates matching QQ/web targets and authorizes memberships using the event actor', async () => {
    const { ctx, routes, storage } = await setupEnv({ disableVec: true });
    const create = routes.get('POST /bases')!;
    for (const scopeKey of ['qq:group:100', 'web:group:100', 'qq:private:session', 'web:private:session']) {
      const base = await create({ body: { name: scopeKey, visibility: scopeKey.includes(':group:') ? 'group_shared' : 'private', scopeKey } }, {});
      await routes.get('POST /upload')!({ body: { baseId: base.id, title: scopeKey, content: `作用域隔离知识库 ${scopeKey}` } }, {});
    }
    storage.db.exec(`CREATE TABLE IF NOT EXISTS member_aliases (
      uid TEXT, scope_key TEXT, alias TEXT, visibility TEXT, first_seen INTEGER, last_seen INTEGER
    )`);
    storage.db.prepare("INSERT INTO member_aliases VALUES (?, ?, ?, 'group_shared', ?, ?)")
      .run('actor', 'qq:group:100', 'member', Date.now(), Date.now());
    const event = {
      ...makeEvent({ chatType: 'private', senderId: 'actor', text: '知识库' }),
      platform: 'webchat',
      sessionId: 'private:unrelated',
      scopeKey: 'qq:private:session' as ScopeKey,
    };
    const result = String(await ctx.pipeline.invokeTool('search_knowledge_base', { query: '作用域隔离知识库', topK: 10 }, event));
    expect(result).toContain('qq:private:session');
    expect(result).toContain('qq:group:100');
    expect(result).not.toContain('web:private:session');
    expect(result).not.toContain('web:group:100');
    storage.db.prepare('DELETE FROM member_aliases WHERE uid=?').run('actor');
    const revoked = String(await ctx.pipeline.invokeTool('search_knowledge_base', { query: '作用域隔离知识库', topK: 10 }, event));
    expect(revoked).not.toContain('qq:group:100');
    const web = await routes.get('POST /test-search')!({ body: { scopeKey: 'web:group:100', query: '作用域隔离知识库', topK: 10 } }, {});
    expect(web.hits.map((hit: { scopeKey: string }) => hit.scopeKey)).toEqual(['web:group:100']);
  });

  it('keeps legacy and inconsistent public data inert in searches and chunk previews', async () => {
    const { ctx, routes, storage } = await setupEnv();
    const create = routes.get('POST /bases')!;
    const upload = routes.get('POST /upload')!;
    const legacy = await create({ body: { name: 'Legacy', visibility: 'public' } }, {});
    const legacyDoc = await upload({ body: { baseId: legacy.id, title: 'Legacy', content: '旧库机密检索 SHOULD_STAY_HIDDEN' } }, {});
    storage.db.prepare('UPDATE kb_bases SET scope_key=? WHERE id=?').run('group:100', legacy.id);
    storage.db.prepare('UPDATE kb_chunks SET scope_key=? WHERE base_id=?').run('group:100', legacy.id);
    const invalidChunkBase = await create({ body: { name: 'Invalid chunk', visibility: 'public' } }, {});
    const invalidDoc = await upload({ body: { baseId: invalidChunkBase.id, title: 'Invalid chunk', content: '旧库机密检索 CHUNK_STAYS_HIDDEN' } }, {});
    storage.db.prepare('UPDATE kb_chunks SET scope_key=? WHERE base_id=?').run('private:alice', invalidChunkBase.id);
    const search = routes.get('POST /search')!;
    for (const scopeKey of ['global', 'qq:group:100', 'web:private:alice']) {
      const result = await search({ body: { scopeKey, query: '旧库机密检索', topK: 10 } }, {});
      expect(result.hits).toEqual([]);
    }
    const tool = String(await ctx.pipeline.invokeTool('search_knowledge_base', { query: '旧库机密检索' }, {
      ...makeEvent({ chatType: 'group', groupId: '100', senderId: 'alice', text: '知识库' }),
      scopeKey: 'group:100' as ScopeKey,
    }));
    expect(tool).not.toContain('SHOULD_STAY_HIDDEN');
    expect(tool).not.toContain('CHUNK_STAYS_HIDDEN');
    await expect(upload({ body: { baseId: legacy.id, title: 'Rejected', content: '新内容' } }, {})).rejects.toThrow(/作用域无效/);
    await expect(routes.get('GET /docs/:id/chunks')!({ params: { id: String(legacyDoc.docId) }, query: { scopeKey: 'global' } }, {})).rejects.toThrow();
    const chunks = await routes.get('GET /docs/:id/chunks')!({ params: { id: String(invalidDoc.docId) }, query: { scopeKey: 'global' } }, {});
    expect(chunks.chunks).toEqual([]);
    expect(storage.db.prepare('SELECT scope_key FROM kb_bases WHERE id=?').get(legacy.id)).toEqual({ scope_key: 'group:100' });
  });

  it('v2.1.6: 单文档 2MB 上限、同库完全相同内容去重、DELETE /docs/:id 级联', async () => {
    const { routes } = await setupEnv({ pluginConfig: { chunkSize: 80, chunkOverlap: 10, topK: 4 } });
    const base = await routes.get('POST /bases')!({ body: { name: '测试库', visibility: 'public' } }, {});
    const baseId = (base as { id: number }).id;
    let status = 200;
    let body = '';
    await routes.get('POST /upload')!(
      { body: { baseId, title: 'big.md', content: 'x'.repeat(2 * 1024 * 1024 + 1) } },
      { writeHead(code: number) { status = code; }, end(data: string) { body = data; } },
    );
    expect(status).toBe(400);
    expect(body).toContain('2MB');

    const first = await routes.get('POST /upload')!({ body: { baseId, title: 'a.md', content: '相同内容' } }, {});
    const dupStatus = { status: 200, body: '' };
    await routes.get('POST /upload')!(
      { body: { baseId, title: 'b.md', content: '相同内容' } },
      { writeHead(code: number) { dupStatus.status = code; }, end(data: string) { dupStatus.body = data; } },
    );
    expect(dupStatus.status).toBe(400);
    expect(dupStatus.body).toContain('完全相同');

    const deleted = await routes.get('DELETE /docs/:id')!({
      params: { id: String((first as { docId: number }).docId) },
    }, {});
    expect((deleted as { ok: boolean; deletedChunks: number }).ok).toBe(true);
    expect((deleted as { deletedChunks: number }).deletedChunks).toBeGreaterThan(0);
  });

  it('中文优先递归分块：句末标点粘在前段、块长不超限且支持 overlap', () => {
    const source = [
      '第一条规则要求发布前完成回归测试。第二条规则要求数据库先做热备份。',
      '第三条规则要求灰度观察十分钟，确认没有告警后再扩大流量！',
      '第四条规则要求回滚脚本随发布单一起归档，值班人员必须提前演练？',
    ].join('\n\n');
    const chunks = extKb.chunkText(source, 40, 8);

    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.every((chunk) => chunk.length <= 40)).toBe(true);
    expect(chunks.some((chunk) => /[。！？]$/.test(chunk))).toBe(true);
    expect(extKb.chunkText(source, 40, 0).every((chunk) => chunk.length <= 40)).toBe(true);
    expect(extKb.chunkText('', 40, 8)).toEqual([]);
  });

  it('多库 BM25 分数按库校准，并保留跨库可比的相关度', () => {
    const calibrated = extKb.calibratePerBase([
      { id: 1, baseId: 10, score: 1 },
      { id: 2, baseId: 10, score: 5 },
      { id: 3, baseId: 20, score: 100 },
      { id: 4, baseId: 20, score: 101 },
    ]);
    const byId = new Map(calibrated.map((item) => [item.id, item.score]));

    expect(byId.get(1)).toBe(0);
    expect(byId.get(2)).toBe(1);
    expect(byId.get(3)).toBe(0);
    expect(byId.get(4)).toBe(1);
  });

  it('内容哈希去重、Rerank 响应解析与日志脱敏', () => {
    expect(
      extKb.dedupeByContent([
        { id: 1, content: '同一 段 内容' },
        { id: 2, content: '同一  段\n内容' },
        { id: 3, content: '不同内容' },
      ]).map((item) => item.id),
    ).toEqual([1, 3]);
    expect(rerank.parseRerankScores({ results: [{ index: 0, relevance_score: 0.9 }, { index: 2, score: 0.3 }] }, 3)).toEqual(
      new Map([[0, 0.9], [2, 0.3]]),
    );
    expect(rerank.parseRerankScores({ data: [{ index: 1, score: 0.5 }, { index: 9, score: 1 }] }, 2)).toEqual(
      new Map([[1, 0.5]]),
    );
    expect(rerank.redactUrlForLog('https://user:pass@rerank.example.com/v1/rerank?token=secret#frag')).toBe(
      'https://rerank.example.com/v1/rerank',
    );
    const redacted = rerank.redactRerankError(
      new Error('failed https://rerank.example.com/v1?token=secret key-sk-123'),
      'key-sk-123',
    );
    expect(redacted).not.toContain('secret');
    expect(redacted).not.toContain('key-sk-123');
  });

  it('Rerank 熔断按指纹隔离并在 Key/端点变化后立即重置', () => {
    const breaker = new rerank.RerankCircuitBreaker();

    breaker.recordFailure('fingerprint-a', 1_000);
    expect(breaker.isOpen('fingerprint-a', 1_000 + 299_999)).toBe(true);
    expect(breaker.isOpen('fingerprint-a', 1_000 + 300_000)).toBe(false);

    expect(breaker.isOpen('fingerprint-b', 1_001)).toBe(false);
    breaker.recordFailure('fingerprint-a', 1_002);
    expect(breaker.snapshot('fingerprint-a', 1_003)).toMatchObject({ open: true, failures: 1 });

    for (let index = 0; index < 4; index += 1) breaker.recordFailure('fingerprint-c', 2_000);
    expect(breaker.snapshot('fingerprint-c', 2_000).retryAt).toBe(2_000 + 1_800_000);
    breaker.recordSuccess('fingerprint-c');
    expect(breaker.snapshot('fingerprint-c', 2_000)).toEqual({ open: false, failures: 0, retryAt: 0 });
  });

  it('跨库相同正文只返回一次 RRF 命中', async () => {
    const { routes } = await setupEnv({
      disableVec: true,
      pluginConfig: { chunkSize: 100, chunkOverlap: 0, topK: 6 },
    });
    const baseA = await routes.get('POST /bases')!({ body: { name: 'A库', visibility: 'public' } }, {});
    const baseB = await routes.get('POST /bases')!({ body: { name: 'B库', visibility: 'public' } }, {});
    const duplicate = '知识库去重验证：跨库相同正文只能返回一次。';
    await routes.get('POST /upload')!({ body: { baseId: baseA.id, title: 'A.md', content: duplicate } }, {});
    await routes.get('POST /upload')!({ body: { baseId: baseB.id, title: 'B.md', content: duplicate } }, {});

    const result = await routes.get('POST /test-search')!(
      { body: { query: '跨库相同正文去重', scopeKey: 'qq:group:1', topK: 6 } },
      {},
    );
    expect(result.hits.filter((hit: { content: string }) => hit.content === duplicate)).toHaveLength(1);
  });

  it('可选 Rerank 使用隔离网络校验并按重排分数返回', async () => {
    const { routes } = await setupEnv({
      pluginConfig: {
        chunkSize: 120,
        chunkOverlap: 0,
        topK: 4,
        rerankBaseUrl: 'https://rerank.example.com/v1/rerank?token=query-secret',
        rerankApiKey: 'rerank-key-secret',
        rerankModel: 'bge-reranker',
      },
    });
    const base = await routes.get('POST /bases')!({ body: { name: 'Rerank库', visibility: 'public' } }, {});
    await routes.get('POST /upload')!(
      { body: { baseId: base.id, title: 'alpha.md', content: '部署流程 Alpha 使用端口 8080。' } },
      {},
    );
    await routes.get('POST /upload')!(
      { body: { baseId: base.id, title: 'beta.md', content: '部署流程 Beta 使用端口 9090。' } },
      {},
    );

    const fetchSpy = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { documents: string[]; model?: string };
      const results = request.documents.map((document, index) => ({
        index,
        relevance_score: document.includes('9090') ? 0.99 : 0.05,
      }));
      return new Response(JSON.stringify({ results }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const result = await routes.get('POST /test-search')!(
      { body: { query: '部署流程端口', scopeKey: 'qq:group:1', topK: 4 } },
      {},
    );
    expect(result.reranked).toBe(true);
    expect(result.hits[0].content).toContain('9090');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [endpoint, init] = fetchSpy.mock.calls[0]!;
    expect(String(endpoint)).toBe('https://rerank.example.com/v1/rerank?token=query-secret');
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'bge-reranker', query: '部署流程端口' });
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer rerank-key-secret');
  });

  it('Rerank 401/402/403 指数熔断期间不重复请求，且日志不带 Key/query', async () => {
    const { routes } = await setupEnv({
      pluginConfig: {
        topK: 4,
        rerankBaseUrl: 'https://rerank.example.com/v1/rerank?token=query-secret',
        rerankApiKey: 'rerank-key-secret',
        rerankModel: 'bge-reranker',
      },
    });
    const base = await routes.get('POST /bases')!({ body: { name: '熔断库', visibility: 'public' } }, {});
    await routes.get('POST /upload')!(
      { body: { baseId: base.id, title: 'one.md', content: '熔断测试第一条：网关监听 8080。' } },
      {},
    );
    await routes.get('POST /upload')!(
      { body: { baseId: base.id, title: 'two.md', content: '熔断测试第二条：网关监听 9090。' } },
      {},
    );

    const fetchSpy = vi.fn(async () => new Response('forbidden', { status: 403 }));
    vi.stubGlobal('fetch', fetchSpy);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const first = await routes.get('POST /test-search')!(
      { body: { query: '熔断测试网关', scopeKey: 'qq:group:1' } },
      {},
    );
    const second = await routes.get('POST /test-search')!(
      { body: { query: '熔断测试网关', scopeKey: 'qq:group:1' } },
      {},
    );

    expect(first.reranked).toBe(false);
    expect(first.rerankCircuitOpen).toBe(true);
    expect(second.rerankCircuitOpen).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const logged = warnSpy.mock.calls.flat().join(' ');
    expect(logged).not.toContain('rerank-key-secret');
    expect(logged).not.toContain('token=query-secret');
  });

  it('extracts a binary upload with the local service and clears the staged document', async () => {
    vi.stubEnv('KENSHIO_SANDBOX_URL', undefined);
    vi.stubEnv('KENSHIO_SANDBOX_TOKEN', undefined);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const uploadedBytes = Buffer.from('%PDF example');
    const scopeKey = 'qq:private:alice';
    const execute = vi.fn<LocalSandboxService['execute']>();
    const { routes, storage } = await setupEnv({ disableVec: true, localSandbox: { available: async () => true, execute } });
    const scopeHash = crypto.createHash('sha256').update(scopeKey).digest('hex').slice(0, 16);
    let clearedPath = '';
    let replacementPath = '';
    execute.mockImplementationOnce(async (request) => {
      expect(request).toMatchObject({ scopeHash, language: 'python', timeoutSec: 30 });
      expect(request.signal).toBeInstanceOf(AbortSignal);
      const relativePath = /PdfReader\("(inbox\/kb-import-[a-f0-9-]+\.pdf)"\)/.exec(request.code)?.[1];
      expect(relativePath).toBeDefined();
      replacementPath = path.join(storage.dataDir, 'workspaces', scopeHash, relativePath!);
      expect(fs.readFileSync(replacementPath)).toEqual(uploadedBytes);
      // Simulate the inbox entry changing while the parser holds the staged document.
      clearedPath = `${replacementPath}.previous`;
      fs.renameSync(replacementPath, clearedPath);
      fs.writeFileSync(replacementPath, 'unrelated file');
      return { ok: true, exitCode: 0, timedOut: false, stdout: 'PDF 提取正文', stderr: '', changedFiles: [] };
    });
    const base = await routes.get('POST /bases')!({ body: { name: '文档库', visibility: 'private', scopeKey } }, {});
    const result = await routes.get('POST /upload')!(
      { body: { baseId: base.id, filename: '文档.pdf', dataBase64: uploadedBytes.toString('base64') } }, {},
    );
    expect(result.ok).toBe(true);
    expect(storage.db.prepare('SELECT content FROM kb_chunks WHERE doc_id=?').get(result.docId)).toEqual({ content: 'PDF 提取正文' });
    expect(execute).toHaveBeenCalledOnce();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(fs.statSync(clearedPath).size).toBe(0);
    expect(fs.readFileSync(replacementPath, 'utf8')).toBe('unrelated file');
  });

  it('rejects document staging when the inbox resolves outside the workspace', async () => {
    vi.stubEnv('KENSHIO_SANDBOX_URL', undefined);
    vi.stubEnv('KENSHIO_SANDBOX_TOKEN', undefined);
    const execute = vi.fn<LocalSandboxService['execute']>();
    const { routes, storage } = await setupEnv({ disableVec: true, localSandbox: { available: async () => true, execute } });
    const base = await routes.get('POST /bases')!({ body: { name: '文档库', visibility: 'public' } }, {});
    const scopeHash = crypto.createHash('sha256').update('global').digest('hex').slice(0, 16);
    const inbox = path.join(fs.realpathSync(storage.dataDir), 'workspaces', scopeHash, 'inbox');
    const otherDir = path.join(storage.dataDir, 'other');
    fs.mkdirSync(inbox, { recursive: true });
    fs.mkdirSync(otherDir);
    const realpath = fs.realpathSync;
    vi.spyOn(fs, 'realpathSync').mockImplementation((target, options) =>
      target === inbox ? otherDir : realpath(target, options),
    );
    await expect(routes.get('POST /upload')!(
      { body: { baseId: base.id, filename: '文档.pdf', dataBase64: Buffer.from('%PDF example').toString('base64') } }, {},
    )).rejects.toThrow(/工作区路径无效/);
    expect(execute).not.toHaveBeenCalled();
    expect(fs.readdirSync(inbox)).toEqual([]);
    expect(fs.readdirSync(otherDir)).toEqual([]);
  });

  it('uses the authenticated Sidecar for DOCX/XLSX/EPUB when both credentials are supplied', async () => {
    vi.stubEnv('KENSHIO_SANDBOX_URL', 'http://sandbox:8080');
    vi.stubEnv('KENSHIO_SANDBOX_TOKEN', 'sandbox-token');
    const execute = vi.fn<LocalSandboxService['execute']>();
    const { routes } = await setupEnv({ disableVec: true, localSandbox: { available: async () => true, execute } });
    const base = await routes.get('POST /bases')!({ body: { name: '办公文档库', visibility: 'public' } }, {});

    const calls: Array<{ code: string; timeoutSec: number }> = [];
    const fetchSpy = vi.fn(async (url: unknown, init?: RequestInit) => {
      expect(url).toBe('http://sandbox:8080/exec');
      expect(init).toMatchObject({ headers: { Authorization: 'Bearer sandbox-token' }, redirect: 'error' });
      const request = JSON.parse(String(init?.body)) as { code: string; timeoutSec: number };
      calls.push(request);
      return Response.json({ ok: true, stdout: `提取正文 ${calls.length}` });
    });
    vi.stubGlobal('fetch', fetchSpy);
    const zipData = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]).toString('base64');
    for (const [filename, marker] of [
      ['手册.docx', 'from docx import Document'],
      ['表格.xlsx', 'from openpyxl import load_workbook'],
      ['电子书.epub', 'from ebooklib import epub'],
    ] as const) {
      const uploaded = await routes.get('POST /upload')!(
        { body: { baseId: base.id, filename, dataBase64: zipData } }, {},
      );
      expect(uploaded.ok).toBe(true);
      expect(calls.at(-1)?.code).toContain(marker);
      expect(calls.at(-1)?.code).toContain('"inbox/kb-import-');
    }
    expect(calls).toHaveLength(3);
    expect(calls.every((call) => call.timeoutSec === 30)).toBe(true);

    const upload = routes.get('POST /upload')!;
    await expect(upload(
      { body: { baseId: base.id, filename: '伪文档.docx', dataBase64: Buffer.from('not-a-zip').toString('base64') } }, {},
    )).rejects.toThrow(/ZIP|OOXML/);

    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(upload({ body: { baseId: base.id, filename: '手册.docx', dataBase64: zipData } }, {}))
      .rejects.toThrow(/解析失败/);

    fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, stdout: 'x'.repeat(2 * 1024 * 1024) }));
    await expect(upload({ body: { baseId: base.id, filename: '手册.docx', dataBase64: zipData } }, {}))
      .rejects.toThrow(/超过 2MB 上限/);
    expect(execute).not.toHaveBeenCalled();
  });

});

describe('ext-knowledge-base: import-url DNS SSRF guard', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setupEnv(opts: { lookupImpl?: (host: string, o: { all: true }) => Promise<Array<{ address: string; family: number }>> } = {}) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-kb-dns-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const ctx = new Context();
    await ctx.plugin(storageSqlitePlugin, { dataDir, dbPath: path.join(dataDir, 'memory.db') });
    await ctx.plugin(pipelinePlugin, {});
    const routes = new Map<string, (req: any, res: any) => any>();
    ctx.provide('webui', {
      registerPage: () => () => {},
      registerRoute(_plugin: string, method: string, subPath: string, handler: (req: any, res: any) => any) {
        const key = `${method.toUpperCase()} ${subPath}`;
        routes.set(key, handler);
        return () => { if (routes.get(key) === handler) routes.delete(key); };
      },
      registerAction: () => () => {},
      registerAuthHook: () => () => {},
    } as any);
    ctx.provide('llm', {
      async chat() { return { text: 'ok' }; },
      async judge() { return {}; },
      embedProfile() { return undefined; },
      async embed() { throw new Error('embed unused'); },
    } as any);
    await ctx.plugin(
      { name: extKb.name, inject: extKb.inject.required, apply: extKb.apply },
      { lookupImpl: opts.lookupImpl ?? (async () => [{ address: '93.184.216.34', family: 4 }]) },
    );
    cleanups.push(() => ctx.root.fiber.dispose());
    return { ctx, routes };
  }

  it('rejects hosts whose resolved addresses are private/mixed/link-local, and re-checks each redirect hop', async () => {
    const { routes } = await setupEnv({
      lookupImpl: async (host: string) => {
        if (host === 'internal.example.net') return [{ address: '127.0.0.1', family: 4 }];
        if (host === 'mixed.example.net') return [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }];
        if (host === 'v6.example.net') return [{ address: 'fe80::1', family: 6 }];
        return [{ address: '93.184.216.34', family: 4 }];
      },
    });
    const base = await routes.get('POST /bases')!({ body: { name: 'DNS 库', visibility: 'public' } }, {});
    const importUrl = routes.get('POST /import-url')!;

    const directFetch = vi.fn(async () =>
      new Response('<html><head><title>safe</title></head><body>safe page</body></html>', { status: 200, headers: { 'content-type': 'text/html' } }));
    vi.stubGlobal('fetch', directFetch);
    for (const url of ['https://internal.example.net/a', 'https://mixed.example.net/a', 'https://v6.example.net/a']) {
      await expect(importUrl({ body: { baseId: base.id, url } }, {})).rejects.toThrow(/内网|IPv4|IPv6/);
    }
    // 若没有 DNS 解析，这三个公网格式域名会直接进入 fetch（旧实现的绕过点）
    expect(directFetch).toHaveBeenCalledTimes(0);

    // 公网解析结果放行
    const ok = await importUrl({ body: { baseId: base.id, url: 'https://public.example.net/doc' } }, {});
    expect(ok.ok).toBe(true);
    expect(directFetch).toHaveBeenCalledTimes(1);

    // 重定向第二跳解析为内网：逐跳复核后必须在第二次 fetch 前拒绝
    const redirectFetch = vi.fn(async (input: any) =>
      String(input).includes('public.example.net')
        ? new Response(null, { status: 302, headers: { location: 'https://internal.example.net/secret' } })
        : new Response('should not fetch', { status: 200 }));
    vi.stubGlobal('fetch', redirectFetch);
    await expect(importUrl({ body: { baseId: base.id, url: 'https://public.example.net/start' } }, {})).rejects.toThrow(/内网|IPv4/);
    expect(redirectFetch).toHaveBeenCalledTimes(1);
  });

  it('fails fast with a DNS timeout instead of hanging on an unresponsive resolver', async () => {
    const { routes } = await setupEnv({
      lookupImpl: async () => {
        await new Promise((r) => setTimeout(r, 5000));
        return [{ address: '93.184.216.34', family: 4 }];
      },
    });
    vi.stubGlobal('fetch', async () => new Response('<html><head><title>slow</title></head><body>ok</body></html>', { status: 200, headers: { 'content-type': 'text/html' } }));
    const base = await routes.get('POST /bases')!({ body: { name: '慢 DNS 库', visibility: 'public' } }, {});
    const started = Date.now();
    await expect(routes.get('POST /import-url')!({ body: { baseId: base.id, url: 'https://slow.example.net/a' } }, {})).rejects.toThrow(/超时/);
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('v2.1.6: import-url 流式读取 1MB 硬上限并中止 reader', async () => {
    const { routes } = await setupEnv();
    const base = await routes.get('POST /bases')!({ body: { name: '网页库', visibility: 'public' } }, {});
    const chunk = new Uint8Array(1024 * 1024 + 32);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      new ReadableStream({ start(controller) { controller.enqueue(chunk); controller.close(); } }),
      { status: 200, headers: { 'content-type': 'text/html' } },
    )));
    let status = 200;
    let body = '';
    await routes.get('POST /import-url')!(
      { body: { baseId: (base as { id: number }).id, url: 'https://example.com/huge' } },
      { writeHead(code: number) { status = code; }, end(data: string) { body = data; } },
    );
    expect(status).toBe(400);
    expect(body).toContain('1MB');
  });


  it('V220: upload 支持 CSV / HTML 清洗抽文本，PDF 未配置沙箱时给出明确提示', async () => {
    const { routes } = await setupEnv();
    const createBase = routes.get('POST /bases')!;
    const upload = routes.get('POST /upload')!;
    const created = await createBase({ body: { name: '格式扩展库', visibility: 'public' } }, {});
    const baseId = created.id;

    const csv = await upload({
      body: { baseId, filename: '销售.csv', content: '\uFEFF月份,金额\n1,100\n' },
    }, {});
    expect(csv.ok).toBe(true);
    expect(csv.chunkCount).toBeGreaterThan(0);

    const html = await upload({
      body: { baseId, filename: '公告.html', content: '<style>.x{}</style><script>alert(1)</script><p>本周维护公告</p>' },
    }, {});
    expect(html.ok).toBe(true);

    const previousUrl = process.env.KENSHIO_SANDBOX_URL;
    const previousToken = process.env.KENSHIO_SANDBOX_TOKEN;
    delete process.env.KENSHIO_SANDBOX_URL;
    delete process.env.KENSHIO_SANDBOX_TOKEN;
    try {
      await expect(upload({
        body: { baseId, filename: '扫描件.pdf', format: 'pdf', dataBase64: Buffer.from('%PDF-1.4 fake').toString('base64') },
      }, {})).rejects.toThrow(/隔离沙箱/);
    } finally {
      if (previousUrl !== undefined) process.env.KENSHIO_SANDBOX_URL = previousUrl;
      else delete process.env.KENSHIO_SANDBOX_URL;
      if (previousToken !== undefined) process.env.KENSHIO_SANDBOX_TOKEN = previousToken;
      else delete process.env.KENSHIO_SANDBOX_TOKEN;
    }
  });
});
