import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from 'better-sqlite3';
import type {
  ApprovalService,
  BuiltinToolOptions,
  MediaAsset,
  MediaMemeQuery,
  MediaVault,
  RecallResult,
  RecallService,
  ScopeKey,
  ToolCallContext,
  UnifiedMessageEvent,
} from '../../src/contracts.ts';
import {
  BUILTIN_TOOL_NAMES,
  createBuiltinToolRegistry,
  pickWeighted,
  turnMemePermitted,
} from '../../src/engine/builtin-tools.ts';
import { createPersonaStore } from '../../src/ledger/personas.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { createWorkingMemoryAssembler } from '../../src/ledger/working-memory.ts';
import { createRecentHistoryService } from '../../src/ledger/recent-history.ts';
import { ToolRegistry } from '../../src/engine/tool-registry.ts';
import { turnPersonaContexts } from '../../src/engine/persona-resolve.ts';
import { createRecallBudgetRunner } from '../../src/engine/recall-budget.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { createCognitiveApi } from '../../src/studio/cognitive-api.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const SCOPE = 'qq:group:100' as ScopeKey;

function event(): UnifiedMessageEvent {
  return {
    platform: 'onebot',
    chatType: 'group',
    sessionId: SCOPE,
    groupId: '100',
    senderId: 'u1',
    senderName: 'U1',
    senderRole: 'member',
    isAtBot: true,
    isReplyToBot: false,
    text: 'hi',
    reply: async () => {},
  };
}

function callContext(): ToolCallContext {
  return { event: event(), signal: new AbortController().signal };
}

function fakeRecall(text: string): RecallService {
  const debug = {
    paths: [],
    aliases: [],
    scopes: [],
    candidates: 0,
    allowed: 0,
    supersededDropped: 0,
    deduped: 0,
    final: 0,
    truncated: false,
    charBudget: 0,
    chars: text.length,
    ms: 0,
  };
  const result: RecallResult = { hits: [], text, debug };
  return { recall: vi.fn(() => result) };
}

function setup(overrides: Partial<BuiltinToolOptions> = {}) {
  const db = openLedgerDb();
  const privacy = createPrivacyWall(db);
  const options: BuiltinToolOptions = {
    db,
    privacy,
    recall: fakeRecall('recall-result'),
    ...overrides,
  };
  const registry = createBuiltinToolRegistry(options);
  return { db, privacy, options, registry };
}

describe('ENGINE-04 内核常驻工具', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function open(overrides: Partial<BuiltinToolOptions> = {}) {
    const created = setup(overrides);
    cleanups.push(() => created.db.close());
    return created;
  }

  it('ENGINE-04: 所有内置工具常驻，入站文件读取在工具选择时可达', () => {
    const { registry } = open();
    expect(BUILTIN_TOOL_NAMES).toEqual([
      'memory_evidence',
      'memory_recall',
      'memory_save',
      'memory_supersede',
      'read_inbound_file',
      'send_meme',
    ]);
    const tools = new ToolRegistry();
    for (const tool of registry.tools) tools.register('kernel', tool);
    const selected = tools.selectForRequest(event(), { decidedBy: {} }, false).tools;
    expect(selected.map((tool) => tool.name)).toEqual(BUILTIN_TOOL_NAMES);
    expect(selected.every((tool) => tool.resident === true)).toBe(true);
    expect(registry.get('memory_save')?.name).toBe('memory_save');
    expect(registry.get('send_meme')?.scope).toBe('all');
    expect(registry.get('memory_supersede')?.adminOnly).toBe(true);
    expect(registry.get('missing')).toBeUndefined();
  });

  it('ENGINE-04: 常驻工具自动进入 Segment 1 稳态表并按 name 排序', () => {
    const { db, registry } = open();
    createPersonaStore(db).create({ id: 'persona-1', name: '栞汐', body: '你是栞汐' });
    seedAtom(db, { id: 'current', content: '当前', createdAt: NOW });
    const assembler = createWorkingMemoryAssembler(db, { recentHistory: createRecentHistoryService(db) });
    const frame = assembler.assemble({
      personaId: 'persona-1',
      tools: registry.tools,
      scopeKey: SCOPE,
      viewer: { scopeKey: SCOPE, network: 'qq', chatType: 'group', now: NOW },
      current: { text: '当前', atomId: 'current', seq: 1, receivedAt: NOW },
    });
    const segment1 = frame.segment1.text;
    const positions = BUILTIN_TOOL_NAMES.map((name) => segment1.indexOf(name));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('passes an encoded query into explicit memory recall and limits registration to its owner', async () => {
    const recall = fakeRecall('semantic-result');
    const embedding = new Float32Array([1, 0, 0, 0]);
    recall.queryEmbedding = vi.fn(async () => embedding);
    const { db, privacy } = open();
    const registry = createBuiltinToolRegistry({ db, privacy, recall, toolNames: ['memory_recall'] });
    const call = callContext();
    expect(registry.tools.map((tool) => tool.name)).toEqual(['memory_recall']);
    const result = await registry.execute('memory_recall', { query: 'semantic query' }, call);
    expect(result).toMatchObject({ ok: true, content: 'semantic-result' });
    expect(recall.queryEmbedding).toHaveBeenCalledWith('semantic query', call.signal);
    expect(recall.recall).toHaveBeenCalledWith(expect.objectContaining({ text: 'semantic query', embedding }));
  });

  it('counts only rendered regular and persona recall content under the shared result budget', async () => {
    const { db, privacy } = open();
    const personas = createPersonaStore(db);
    personas.create({ id: 'current-persona', name: 'Current', body: 'Current persona' });
    personas.create({ id: 'other-persona', name: 'Other', body: 'Other persona' });
    const older = personas.addSelfMemory('current-persona', { content: '我观察到云层上有光晕' });
    const latest = personas.addSelfMemory('current-persona', { content: '我学习了「写作」与 "摄影"' });
    const hidden = personas.addSelfMemory('other-persona', { content: '我在练习辨认鸟鸣' });
    const call = callContext();
    turnPersonaContexts.set(call.event!, { personaId: 'current-persona', memoryMode: 'shared' });
    const result = fakeRecall('').recall({ scopeKey: SCOPE, text: '', viewer: { scopeKey: SCOPE, chatType: 'group', network: 'qq' } });
    const ordinary = { atomId: 'visible-id', seq: 1, scopeKey: SCOPE, visibility: 'group_shared', score: 1,
      paths: ['fts'], content: '相关普通记忆' } as const;
    const recall = { recall: () => ({ ...result, hits: [ordinary, ordinary] }) };
    const accesses: string[][] = [];
    const registry = createBuiltinToolRegistry({ db, privacy, recall, personas,
      onMemoryAccess: (ids) => accesses.push([...ids]) });
    const budget = createRecallBudgetRunner();
    const firstLine = `[atomId=${ordinary.atomId}] ${ordinary.content}`;
    const prefix = `${firstLine}\n${firstLine}\n\n### 角色自我记忆\n`;
    const oneSelf = JSON.stringify([{ id: latest.id, content: latest.content }]);
    const available = (prefix + oneSelf).length;
    await budget(call.event, call.signal, async () => 'x'.repeat(8000 - available));
    const output = await budget(call.event, call.signal, async (signal, chars) => {
      const result = await registry.execute('memory_recall', { query: '记忆' }, { ...call, signal }, chars);
      expect(result.truncated).toBe(true);
      return String(result.content);
    });
    expect(output).toBe(prefix + oneSelf);
    expect(output).not.toContain(older.id);
    expect(output).not.toContain(hidden.id);
    expect(accesses).toEqual([[ordinary.atomId, latest.id]]);

    const headerLength = `[atomId=${ordinary.atomId}] `.length;
    expect(await registry.execute('memory_recall', { query: '记忆' }, call, headerLength)).toEqual({ ok: true, content: '', truncated: true });
    expect(accesses).toHaveLength(1);
  });

  it('ENGINE-04: pre-execute deny/ask 与 approval 仅 allowed-once 放行', async () => {
    const denied = open({
      preExecute: () => ({ kind: 'deny', reason: 'blocked' }),
    });
    const deniedResult = await denied.registry.execute(
      'memory_save',
      { content: '不应写入' },
      callContext(),
    );
    expect(deniedResult.ok).toBe(false);
    expect(
      denied.db.prepare("SELECT COUNT(*) AS c FROM atoms WHERE content = '不应写入'").get(),
    ).toMatchObject({ c: 0 });

    const approval = {
      request: vi.fn(async () => 'rejected' as const),
    } as unknown as ApprovalService;
    const asked = open({
      preExecute: () => ({ kind: 'ask', reason: 'high-risk' }),
      approval,
    });
    const rejectedResult = await asked.registry.execute(
      'memory_save',
      { content: '需要审批' },
      callContext(),
    );
    expect(rejectedResult.ok).toBe(false);
    expect(
      asked.db.prepare("SELECT COUNT(*) AS c FROM atoms WHERE content = '需要审批'").get(),
    ).toMatchObject({ c: 0 });

    const allowed = {
      request: vi.fn(async () => 'allowed-once' as const),
    } as unknown as ApprovalService;
    const granted = open({
      preExecute: () => ({ kind: 'ask', reason: 'high-risk' }),
      approval: allowed,
    });
    const allowedResult = await granted.registry.execute(
      'memory_save',
      { content: '审批通过' },
      callContext(),
    );
    expect(allowedResult.ok).toBe(true);
    expect(
      granted.db.prepare("SELECT COUNT(*) AS c FROM atoms WHERE content = '审批通过'").get(),
    ).toMatchObject({ c: 1 });
  });

  it('records tool provenance and search anchors when the chat sender is an administrator', async () => {
    const { registry, db } = open({ auth: { isAdmin: () => true } });
    for (const args of [{ content: '日常偏好乌龙茶', subjectKey: 'drink' }, { content: '周末准备出游' }]) {
      expect((await registry.execute('memory_save', args, callContext())).ok).toBe(true);
    }
    const rows = db.prepare(`SELECT kind, anchors, json_extract(meta, '$.origin') AS origin,
      json_extract(meta, '$.sourceTrust') AS trust FROM atoms ORDER BY seq`).all();
    expect(rows).toEqual([
      { kind: 'claim', anchors: expect.stringMatching(/\S/u), origin: 'tool_memory_save', trust: 'model_or_third_party' },
      { kind: 'utterance', anchors: '', origin: 'tool_memory_save', trust: 'model_or_third_party' },
    ]);
  });

  it('ENGINE-04: PrivacyWall/scope/adminOnly 在 preExecute 之前执行且不可绕过', async () => {
    const preExecute = vi.fn(() => ({ kind: 'allow' as const }));
    const { registry } = open({
      preExecute,
      auth: { isAdmin: () => false },
    });

    const adminOnly = await registry.execute(
      'memory_supersede',
      { targetAtomId: 'x', content: '新事实', subjectKey: 'drink' },
      callContext(),
    );
    expect(adminOnly.ok).toBe(false);
    expect(preExecute).not.toHaveBeenCalled();

    // send_meme 现在支持群聊与私聊，scope 不再是拦截点；adminOnly 仍必须先于 preExecute。
    const privateContext: ToolCallContext = {
      event: {
        ...event(),
        chatType: 'private',
        sessionId: 'qq:private:u1',
        groupId: undefined,
      },
      signal: new AbortController().signal,
    };
    const privateMeme = await registry.execute('send_meme', {}, privateContext);
    expect(privateMeme.ok).toBe(false);
    expect(preExecute).toHaveBeenCalledTimes(1);
  });

  it('preserves the expiry of an explicitly targeted temporary memory in a trust review', async () => {
    const { db, registry } = open({ auth: { isAdmin: () => true }, approval: {
      request: async () => 'allowed-once',
    } as unknown as ApprovalService });
    const ledger = createCognitiveLedger(db);
    const api = createCognitiveApi({ db, cognitive: ledger });
    const input = { scopeKey: SCOPE, visibility: 'group_shared', subjectKey: 'user:u1:office',
      content: 'Office closes at noon tomorrow', meta: { sourceTrust: 'inbound_group' }, expiresAt: Date.now() + 60_000 } as const;
    const temporary = ledger.appendClaim(input);
    const otherScope = ledger.appendClaim({ ...input, scopeKey: 'qq:group:200' });
    const args = { subjectKey: temporary.subjectKey!, content: 'Office closes at five tomorrow' };
    expect(await registry.execute('memory_supersede', args, callContext())).toMatchObject({ ok: false });
    expect(await registry.execute('memory_supersede', { ...args, targetAtomId: otherScope.id }, callContext())).toMatchObject({ ok: false });
    expect(await registry.execute('memory_supersede', { ...args, targetAtomId: temporary.id }, callContext()))
      .toMatchObject({ ok: true, content: '记忆内容与高可信事实冲突，已提交人工审核' });
    const resolve = (id: string, action: string) => api.handle({ method: 'POST', path: `/api/cognitive/reviews/${id}/resolve`,
      body: { scopeKey: SCOPE, action } });
    const pending = db.prepare<[], { id: string }>("SELECT id FROM memory_review_queue WHERE status = 'pending'");
    expect(await resolve(pending.get()!.id, 'reject')).toMatchObject({ status: 200 });
    expect(await registry.execute('memory_supersede', { ...args, targetAtomId: temporary.id }, callContext()))
      .toMatchObject({ ok: true, content: '未更替记忆' });
    expect(pending.all()).toEqual([]);
    const approved = { ...args, content: 'Office closes at four tomorrow', targetAtomId: temporary.id };
    expect(await registry.execute('memory_supersede', approved, callContext())).toMatchObject({ ok: true });
    expect(await resolve(pending.get()!.id, 'approve')).toMatchObject({ status: 200 });
    expect(ledger.getAtom(temporary.id)?.isActive).toBe(false);
    expect(ledger.getAtom(otherScope.id)?.isActive).toBe(true);
    expect(db.prepare('SELECT expires_at FROM atoms WHERE content = ?').pluck().get(approved.content)).toBe(input.expiresAt);
  });

  it('ENGINE-04: 工具结果按 maxResultChars 截断保护', async () => {
    const { registry } = open({
      recall: fakeRecall('x'.repeat(200)),
      maxResultChars: 20,
    });
    const result = await registry.execute('memory_recall', { query: '任意' }, callContext());
    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(true);
    expect(typeof result.content).toBe('string');
    expect((result.content as string).length).toBeLessThanOrEqual(20);
  });

  it('ENGINE-04: read_inbound_file 读取 role=file 文本，拒绝越权/二进制', async () => {
    const fileAsset: MediaAsset = {
      sha256: 'f'.repeat(64),
      ext: 'txt',
      mime: 'text/plain',
      kind: 'file',
      bytes: 11,
      role: 'file' as never,
      scopeKey: SCOPE,
      visibility: 'group_shared',
      reviewStatus: 'approved',
      caption: 'notes.txt',
      moodTags: [],
      createdAt: 0,
    };
    const readInboundFile = vi.fn(async ({ assetId }: { assetId: string }) =>
      assetId === fileAsset.sha256
        ? { asset: fileAsset, data: new TextEncoder().encode('hello world') }
        : undefined,
    );
    const { registry } = open({
      media: { readInboundFile } as unknown as MediaVault,
    });
    const ok = await registry.execute(
      'read_inbound_file',
      { assetId: fileAsset.sha256 },
      callContext(),
    );
    expect(ok.ok).toBe(true);
    expect(String(ok.content)).toContain('hello world');
    expect(String(ok.content)).toContain('[文件 #');

    const denied = await registry.execute(
      'read_inbound_file',
      { assetId: 'a'.repeat(64) },
      callContext(),
    );
    expect(denied).toMatchObject({ ok: false, reason: '文件不存在或当前会话无权读取' });
  });
});

// ---------------------------------------------------------------------------
// send_meme：冷却 / 最近 3 次去重 / 加权随机 / 无命中兜底 + 四个常驻工具描述
// ---------------------------------------------------------------------------

function memeEvent(scopeKey: string): UnifiedMessageEvent {
  return { ...event(), sessionId: scopeKey };
}

function memeCall(scopeKey: string): ToolCallContext {
  return { event: memeEvent(scopeKey), signal: new AbortController().signal };
}

function memeAsset(tag: string, moodTags: string[] = ['开心']): MediaAsset {
  return {
    sha256: tag.padEnd(64, tag),
    ext: 'png',
    mime: 'image/png',
    kind: 'image',
    bytes: 16,
    role: 'meme',
    scopeKey: SCOPE,
    visibility: 'group_shared',
    reviewStatus: 'approved',
    moodTags,
    createdAt: 0,
  };
}

function fakeMediaVault(find: (query: MediaMemeQuery) => MediaAsset[]) {
  const queries: MediaMemeQuery[] = [];
  const touched: string[] = [];
  const media = {
    searchMemes(query: MediaMemeQuery): MediaAsset[] {
      queries.push(query);
      return find(query);
    },
    // `send_meme` 现在优先走混合语义检索；测试桩复用同一份命中逻辑即可。
    async searchMemesHybrid(query: MediaMemeQuery): Promise<MediaAsset[]> {
      queries.push(query);
      return find(query).map(row => ({ ...row, scopeKey: query.scopeKey }));
    },
    canSendAsMeme: vi.fn(() => true),
    touch(sha256: string): void {
      touched.push(sha256);
    },
    blobPath(sha256: string, ext: string): string {
      return `/data/media/blobs/${sha256.slice(0, 2)}/${sha256}.${ext}`;
    },
  } as unknown as MediaVault;
  return { media, queries, touched };
}

function memeReply(result: { content?: unknown }): { text?: string; images?: string[] } {
  return result.content as { text?: string; images?: string[] };
}

describe('ENGINE-04 send_meme 检索与节流', () => {
  const cleanups: Array<() => void> = [];
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (cleanups.length) cleanups.pop()!();
  });

  function openWithMedias(find: (query: MediaMemeQuery) => MediaAsset[]) {
    const fake = fakeMediaVault(find);
    const created = setup({ media: fake.media });
    cleanups.push(() => created.db.close());
    return { ...created, ...fake };
  }

  it('ENGINE-04: 60s 冷却内第二次 send_meme 直接返回可读原因且不抛错', async () => {
    const { registry, queries } = openWithMedias(() => [memeAsset('a')]);
    const context = memeCall('qq:group:901');
    const first = await registry.execute('send_meme', { mood: '开心' }, context);
    expect(first.ok).toBe(true);
    const searchesAfterFirst = queries.length;

    // 换一条入站事件 = 新的一轮对话，这样命中的是"冷却"而不是"单轮上限"。
    const second = await registry.execute('send_meme', { mood: '开心' }, memeCall('qq:group:901'));
    expect(second.ok).toBe(false);
    expect(second.reason).toContain('表情包');
    // 冷却命中后不再打检索，避免白跑一次 FTS。
    expect(queries).toHaveLength(searchesAfterFirst);
  });

  it('ENGINE-04: 最近 3 次发过的 sha 不再重复，用满历史后可以回到最早的候选', async () => {
    const candidates = ['a', 'b', 'c', 'd'].map((tag) => memeAsset(tag));
    const { registry, touched } = openWithMedias(() => candidates);
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const seen: string[] = [];
    for (let index = 0; index < 5; index++) {
      // 每轮一条新事件：单轮上限只允许 1 张，跨轮才谈得上"去重历史"。
      const context = memeCall('qq:group:902');
      const result = await registry.execute('send_meme', { mood: '开心' }, context);
      expect(result.ok).toBe(true);
      const image = memeReply(result).images?.[0] ?? '';
      seen.push(image.slice(image.lastIndexOf('/') + 1, image.lastIndexOf('.')));
      vi.advanceTimersByTime(61_000);
    }

    // 权重 1/(rank+1) + Math.random=0 → 每轮都取"过滤后第一条"，即 a b c d，然后 a 重新可用。
    expect(seen).toEqual([
      'a'.padEnd(64, 'a'),
      'b'.padEnd(64, 'b'),
      'c'.padEnd(64, 'c'),
      'd'.padEnd(64, 'd'),
      'a'.padEnd(64, 'a'),
    ]);
    expect(new Set(touched.slice(0, 4)).size).toBe(4);
  });

  it('ENGINE-04: mood 无命中时绝不兜底发一张最新图（相关度门槛）', async () => {
    const fallback = memeAsset('f', ['最近']);
    const { registry, queries, touched } = openWithMedias((query) => (query.text ? [] : [fallback]));
    const context = memeCall('qq:group:903');

    const result = await registry.execute('send_meme', { mood: '不存在的情绪' }, context);
    // 废除了"丢掉查询词改发最新图"的兜底：无命中就明确失败，让模型用文字回复。
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('文字');
    expect(queries).toHaveLength(1);
    expect(queries[0]!.text).toBe('不存在的情绪');
    expect(touched).toEqual([]);
  });

  it('ENGINE-04: 没命中候选时不消耗冷却，下一轮仍可正常发送', async () => {
    const asset = memeAsset('a');
    // 只有查询词完全匹配时才给候选：第一次刻意不命中。
    const { registry, touched } = openWithMedias((query) =>
      query.text === '开心' ? [asset] : [],
    );

    const miss = await registry.execute('send_meme', { mood: '冷淡' }, memeCall('qq:group:905'));
    expect(miss.ok).toBe(false);
    expect(touched).toEqual([]);

    // 失败不得写入冷却：换一轮立刻就能发。
    const hit = await registry.execute('send_meme', { mood: '开心' }, memeCall('qq:group:905'));
    expect(hit.ok).toBe(true);
    expect(touched).toEqual([asset.sha256]);
  });

  it('ENGINE-04: 完全无可用表情包时返回可读原因而不是抛错', async () => {
    const { registry } = openWithMedias(() => []);
    const result = await registry.execute('send_meme', { mood: '开心' }, memeCall('qq:group:904'));
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('文字');
  });

  it('rechecks the selected asset only in its original scope after hybrid lookup and before delivery', async () => {
    const candidate = memeAsset('b');
    const { media, registry, touched } = openWithMedias(() => [candidate]);
    const allow = vi.mocked(media.canSendAsMeme);
    allow.mockReturnValueOnce(false);
    const context = memeCall('qq:group:915');
    expect((await registry.execute('send_meme', { mood: '开心' }, context)).ok).toBe(false);
    expect(touched).toHaveLength(0);
    expect((await registry.execute('send_meme', { mood: '开心' }, context)).ok).toBe(true);
    expect(turnMemePermitted(context.event!, media)).toBe(true);
    expect(allow).toHaveBeenLastCalledWith(candidate.sha256, expect.objectContaining({ scopeKey: 'qq:group:915' }), 'qq:group:915');
    expect(turnMemePermitted(context.event!, undefined)).toBe(false);
    allow.mockImplementation(() => { throw new Error('policy unavailable'); });
    expect(turnMemePermitted(context.event!, media)).toBe(false);
    expect(turnMemePermitted(event(), media)).toBe(true);
  });

  it('ENGINE-04: pickWeighted 按 1/(rank+1) 权重确定性取样', () => {
    const list = ['a', 'b', 'c'];
    // 权重 1 / 0.5 / 0.333…，合计 1.8333…
    expect(pickWeighted(list, () => 0)).toBe('a');
    expect(pickWeighted(list, () => 0.5)).toBe('a');
    expect(pickWeighted(list, () => 0.999)).toBe('c');
    expect(pickWeighted([], () => 0)).toBeUndefined();
    // 边界：随机值刚好落在第二段起点时取第二项而非越界。
    expect(pickWeighted(['a', 'b'], () => 1 / 1.5)).toBe('b');
  });

  it('ENGINE-04: 常驻工具都有可读的中文 description', () => {
    const { registry } = setup();
    const keywords: Record<string, string[]> = {
      memory_evidence: ['atomId', '证据'],
      memory_recall: ['记忆', 'query', 'limit'],
      memory_save: ['记忆', 'subjectKey', '偏好'],
      memory_supersede: ['subjectKey', 'targetAtomId', '取代'],
      read_inbound_file: ['assetId', '隐私墙', '文本'],
      send_meme: ['表情包', 'mood', '文字'],
    };
    for (const tool of registry.tools) {
      expect(tool.description).not.toContain('内核常驻工具');
      expect(tool.description.length).toBeGreaterThan(20);
      const hits = keywords[tool.name] ?? [];
      for (const keyword of hits) expect(tool.description).toContain(keyword);
    }
  });
});
