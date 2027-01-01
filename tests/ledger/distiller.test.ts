import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from 'better-sqlite3';
import type {
  ChatRequest,
  ChatResult,
  DistillerOptions,
  EmbedProfile,
  EmbedRequest,
  EmbedResult,
  JudgeAnswer,
  JudgeRequest,
  LlmService,
  ScopeKey,
} from '../../src/contracts.ts';
import { createDistiller } from '../../src/ledger/distiller.ts';
import { indexAtomFts } from '../../src/ledger/indexes.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import { scopeVisibility } from '../../src/ledger/episode-pruning.ts';
import {
  ftsContentOf,
  insertCoreBlock,
  openLedgerDb,
  seedAtom,
} from './ledger-test-utils.ts';

/**
 * WM-04：单一云端 Distiller。
 *
 * - 绑定 `distill` 角色与持久化 UTC 日预算；超预算 fail-closed；
 * - 一次产出 Claim + RELATES + SUPERSEDES（DERIVED_FROM 证据链），核心块由显式操作管理；
 * - 非合法 JSON 绝不推进游标，写指数退避。
 */
const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const SCOPE = 'qq:group:100';
const PRIVATE_SCOPE = 'qq:private:u1';
const OTHER_SCOPE = 'qq:group:200';

class FakeLlm implements LlmService {
  calls: ChatRequest[] = [];
  response = '{}';
  promptTokens = 40;
  completionTokens = 20;
  gate?: Promise<void>;

  async chat(req: ChatRequest): Promise<ChatResult> {
    this.calls.push(req);
    if (this.gate) await this.gate;
    return {
      text: this.response,
      usage: {
        modelUid: 'cloud-distill',
        task: 'distill',
        sessionId: req.sessionId,
        promptTokens: this.promptTokens,
        cachedTokens: 0,
        completionTokens: this.completionTokens,
        latencyMs: 1,
      },
    };
  }

  resolveModelInfo(_task: ChatRequest['task'], model?: string) {
    return {
      uid: model ?? 'fake/chat',
      contextWindow: 128_000,
      maxTokens: 2048,
      capabilities: { vision: false, tools: true, jsonMode: false, reasoning: false, embedding: false },
    };
  }

  async judge(_req: JudgeRequest): Promise<Record<string, JudgeAnswer>> {
    return {};
  }

  async embed(_req: EmbedRequest): Promise<EmbedResult> {
    throw new Error('embed not used by distiller tests');
  }

  async transcribe(): Promise<never> { throw new Error('ASR not configured'); }
  embedProfile(_modality?: 'text' | 'vision'): EmbedProfile | undefined {
    return undefined;
  }
}

describe('WM-04 单一云端 Distiller', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup(overrides: Partial<DistillerOptions> = {}) {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const llm = new FakeLlm();
    let now = NOW;
    const distiller = createDistiller({
      db,
      llm,
      now: () => now,
      dailyTokenBudget: 100,
      batchSize: 10,
      model: { uid: 'cloud-distill' },
      backoffBaseMs: 1000,
      ...overrides,
    });
    return {
      db,
      llm,
      distiller,
      advance: (ms: number) => {
        now += ms;
      },
      setNow: (value: number) => {
        now = value;
      },
    };
  }

  function seedUtterance(
    db: Database,
    id: string,
    content: string,
    at = NOW,
    scopeKey = SCOPE,
    visibility: 'public' | 'group_shared' | 'private' = 'group_shared',
    authorId: string | null = 'u-test',
  ): number {
    return seedAtom(db, {
      id,
      kind: 'utterance',
      content,
      scopeKey,
      visibility,
      createdAt: at,
      authorId,
      authorName: authorId ? '测试用户' : null,
      meta: authorId ? { origin: 'inbound' } : {},
    });
  }

  it('WM-04: 合法 JSON 一次性产出 Claim + DERIVED_FROM 并推进游标', async () => {
    const { db, llm, distiller } = setup();
    const first = seedUtterance(db, 'u-1', '用户说喜欢拿铁');
    const second = seedUtterance(db, 'u-2', '用户又说每天都喝拿铁');
    llm.response = JSON.stringify({
      claims: [
        {
          ref: 'new:1', content: '用户喜欢拿铁',
          subjectKey: 'user:u1:drink',
          category: 'preference',
          confidence: 0.95,
          anchors: ['拿铁'],
          sourceSeqs: [first, second],
        },
      ],
    });

    const result = await distiller.distill(SCOPE as ScopeKey);
    expect(result.ok).toBe(true);
    expect(result.processed).toBe(2);
    expect(result.claims).toBe(1);
    expect(result.cursor).toBe(second);
    expect(llm.calls[0]?.task).toBe('distill');
    expect(llm.calls[0]?.model?.uid).toBe('cloud-distill');

    const claim = db
      .prepare("SELECT id, kind, scope_key, visibility FROM atoms WHERE kind = 'claim' AND content = ?")
      .get('用户喜欢拿铁') as { id: string; kind: string; scope_key: string; visibility: string };
    expect(claim.kind).toBe('claim');
    expect(claim.scope_key).toBe(SCOPE);
    expect(claim.visibility).toBe('group_shared');
    const evidence = db
      .prepare("SELECT dst_id FROM links WHERE src_id = ? AND relation = 'DERIVED_FROM' ORDER BY dst_id")
      .all(claim.id) as Array<{ dst_id: string }>;
    expect(evidence.map((row) => row.dst_id)).toEqual(['u-1', 'u-2']);

    expect(result.tokensUsed).toBe(60);
    expect(result.budget.spent).toBe(60);
    expect(result.budget.remaining).toBe(40);
    expect(
      (db.prepare('SELECT last_seq FROM distill_cursor WHERE scope_key = ?').get(SCOPE) as {
        last_seq: number;
      }).last_seq,
    ).toBe(second);
  });

  it('WM-04: 纯寒暄与测试词在本地过滤，不调用云端且推进游标', async () => {
    const { db, llm, distiller } = setup({ dailyTokenBudget: 10_000 });
    seedUtterance(db, 'u-noise-1', '1');
    seedUtterance(db, 'u-noise-2', '你好');
    const lastSeq = seedUtterance(db, 'u-noise-3', '连接确认');

    const result = await distiller.distill(SCOPE as ScopeKey);

    expect(result).toMatchObject({
      ok: true,
      skipped: 'empty',
      processed: 3,
      cursor: lastSeq,
      claims: 0,
      tokensUsed: 0,
    });
    expect(result.budget.spent).toBe(0);
    expect(llm.calls).toHaveLength(0);
    expect(
      (db.prepare('SELECT last_seq FROM distill_cursor WHERE scope_key = ?').get(SCOPE) as {
        last_seq: number;
      }).last_seq,
    ).toBe(lastSeq);
  });

  it('WM-04: Prompt 使用四类白名单与弃权约定，噪声不进入模型输入', async () => {
    const { db, llm, distiller } = setup({ dailyTokenBudget: 10_000 });
    seedUtterance(db, 'u-noise', '你好');
    const valuable = seedUtterance(db, 'u-valuable', '用户长期偏好喝无糖拿铁');
    seedUtterance(db, 'u-test', '1');
    llm.response = JSON.stringify({
      claims: [{
        ref: 'new:2', content: '用户长期偏好无糖拿铁',
        subjectKey: 'user:u1:drink',
        category: 'preference',
        confidence: 0.92,
      }],
    });

    const result = await distiller.distill(SCOPE as ScopeKey);

    expect(result).toMatchObject({ ok: true, processed: 3, claims: 1 });
    expect(llm.calls).toHaveLength(1);
    const system = String(llm.calls[0]!.messages[0]!.content);
    for (const category of ['preference', 'identity', 'project_fact', 'correction']) {
      expect(system).toContain(category);
    }
    expect(system).toContain('你好');
    expect(system).toContain('连接确认');
    expect(system).toContain('claims 必须返回空数组 []');
    const userPrompt = String(llm.calls[0]!.messages[1]!.content);
    expect(userPrompt).toContain(`[${valuable}] [时间锚定：2026-01-01] [用户] [uid:u-test 昵称:测试用户] 用户长期偏好喝无糖拿铁`);
    expect(userPrompt).not.toContain('你好');
    expect(userPrompt).not.toContain('[1] 1');
  });

  it('WM-04: Prompt 明确标注用户/Bot 角色并把相对时间锚定到消息日期', async () => {
    const { db, llm, distiller } = setup({ dailyTokenBudget: 10_000 });
    const userSeq = seedUtterance(
      db,
      'u-role',
      '昨天开始跟进 Kenshio 记忆迁移',
      Date.UTC(2026, 0, 2, 9, 30, 0),
    );
    const botSeq = seedUtterance(
      db,
      'b-role',
      '好的，我会继续跟进这个项目',
      Date.UTC(2026, 0, 3, 8, 0, 0),
      SCOPE,
      'group_shared',
      null,
    );
    llm.response = JSON.stringify({ claims: [] });

    await distiller.distill(SCOPE as ScopeKey);

    const system = String(llm.calls[0]!.messages[0]!.content);
    expect(system).toContain('绝不从 [Bot] 自身的主动搭话、客套回复或自问自答中提取用户事实');
    expect(system).toContain('必须按该条消息的时间锚定成 YYYY-MM-DD 绝对日期');
    const prompt = String(llm.calls[0]!.messages[1]!.content);
    expect(prompt).toContain(`[${userSeq}] [时间锚定：2026-01-02] [用户] [uid:u-test 昵称:测试用户] 昨天开始跟进 Kenshio 记忆迁移`);
    expect(prompt).toContain(`[${botSeq}] [时间锚定：2026-01-03] [Bot] 好的，我会继续跟进这个项目`);
  });

  it('anchors Chinese relative time in the message timezone and keeps only unexpired temporary facts', async () => {
    const { db, llm, distiller, setNow } = setup({ timezone: 'Asia/Shanghai', dailyTokenBudget: 10_000 });
    const timestamp = Date.UTC(2026, 0, 4, 17, 0);
    const expiresAt = Date.UTC(2026, 0, 6, 16, 0);
    setNow(timestamp);
    const source = seedUtterance(db, 'u-local', '明天在上海出差，下周回来', timestamp);
    const draft = { ref: 'new:1', content: '明天在上海出差', subjectKey: 'trip', category: 'temporary', confidence: 0.9, sourceSeqs: [source], expiresAt };
    llm.response = JSON.stringify({ claims: [draft, { ...draft, ref: 'new:2', subjectKey: 'expired', expiresAt: timestamp }, { ...draft, ref: 'new:3', subjectKey: 'no-expiry', expiresAt: undefined }] });
    const result = await distiller.distill(SCOPE as ScopeKey);
    expect(result.claims).toBe(1);
    const prompt = String(llm.calls[0]!.messages[1]!.content);
    expect(prompt).toContain('[时间锚定：2026-01-05] [用户]');
    expect(prompt).toContain('2026-01-06在上海出差，2026-01-12至2026-01-18回来');
    expect(db.prepare("SELECT content, expires_at, is_active FROM atoms WHERE kind = 'claim'").all()).toEqual([{ content: '2026-01-06在上海出差', expires_at: expiresAt, is_active: 1 }]);
    setNow(expiresAt);
    const later = seedUtterance(db, 'u-later', '在上海出差安排', expiresAt);
    llm.response = JSON.stringify({ claims: [{ ...draft, sourceSeqs: [later], expiresAt: expiresAt + DAY, content: '明天在上海出差' }] });
    expect((await distiller.distill(SCOPE as ScopeKey)).claims).toBe(1);
    expect(String(llm.calls[1]!.messages[1]!.content)).not.toContain('已有相关活跃事实');
    expect(db.prepare("SELECT content FROM atoms WHERE kind = 'claim' ORDER BY seq").all()).toEqual([{ content: '2026-01-06在上海出差' }, { content: '2026-01-08在上海出差' }]);
  });

  it('uses the evidence day for numeric offsets and weekdays and rejects ambiguous relative drafts', async () => {
    const { db, llm, distiller } = setup({ timezone: 'UTC', dailyTokenBudget: 10_000 });
    const first = seedUtterance(db, 'u-offset', '3天前整理了资料，2天后提交报告，下周五开会', Date.UTC(2026, 0, 2));
    const next = seedUtterance(db, 'u-next', '报告需要补一份附件', Date.UTC(2026, 0, 3));
    const draft = { ref: 'new:1', content: '3天前整理了资料，2天后提交报告，下周五开会', subjectKey: 'report', category: 'project_fact', confidence: 0.95, sourceSeqs: [first] };
    llm.response = JSON.stringify({ claims: [draft,
      { ...draft, ref: 'new:2', content: '2天后提交附件', subjectKey: 'attachment', sourceSeqs: [first, next] },
    ] });
    expect((await distiller.distill(SCOPE)).claims).toBe(1);
    expect(llm.calls[0]!.messages[1]!.content).toContain('[时间锚定：2026-01-03]');
    expect(db.prepare("SELECT content FROM atoms WHERE kind = 'claim'").pluck().all())
      .toEqual(['2025-12-30整理了资料，2026-01-04提交报告，2026-01-09开会']);
  });

  it('WM-04: 低置信与规范化重复 claim 跳过写入，高价值事实正常落库', async () => {
    const { db, llm, distiller } = setup({ dailyTokenBudget: 10_000 });
    seedUtterance(db, 'u-fact', '用户长期偏好喝无糖拿铁');
    llm.response = JSON.stringify({
      claims: [
        {
          ref: 'new:3', content: '用户长期偏好无糖拿铁',
          subjectKey: 'user:u1:drink',
          category: 'preference',
          confidence: 0.95,
        },
        {
          ref: 'new:4', content: '  用户长期偏好无糖拿铁  ',
          subjectKey: 'user:u1:drink',
          category: 'preference',
          confidence: 0.99,
        },
        {
          ref: 'new:5', content: '这条只是临时情绪',
          subjectKey: 'mood',
          category: 'preference',
          confidence: 0.4,
        },
        {
          ref: 'new:6', content: '你好',
          subjectKey: 'greeting',
          category: 'preference',
          confidence: 0.99,
        },
      ],
    });

    const result = await distiller.distill(SCOPE as ScopeKey);

    expect(result).toMatchObject({ ok: true, claims: 1 });
    expect(
      db.prepare("SELECT content, meta FROM atoms WHERE kind = 'claim'").all(),
    ).toEqual([{
      content: '用户长期偏好无糖拿铁',
      meta: JSON.stringify({ distilled: true, category: 'preference', confidence: 0.95, sourceTrust: 'model_or_third_party' }),
    }]);
  });

  it('WM-04: 产出 RELATES 图谱并忽略模型提供的 core_blocks', async () => {
    const { db, llm, distiller } = setup();
    seedUtterance(db, 'u-a', '群里在聊咖啡');
    seedUtterance(db, 'u-b', '群里又聊到拿铁');
    llm.response = JSON.stringify({
      claims: [
        { ref: 'new:1', content: '用户长期喝咖啡', subjectKey: 'coffee', category: 'preference', confidence: 0.9 },
        { ref: 'new:2', content: '用户长期喝拿铁', subjectKey: 'latte', category: 'preference', confidence: 0.9 },
      ],
      relations: [{ srcRef: 'new:1', dstRef: 'new:2', evidence: '同群话题' }],
      coreBlocks: [{ key: 'group:100:summary', label: '群概况', content: '最近在聊咖啡' }],
    });

    const result = await distiller.distill(SCOPE as ScopeKey);
    expect(result.ok).toBe(true);
    expect(result.relations).toBe(1);
    expect(result).not.toHaveProperty('coreBlocks');
    expect(
      db
        .prepare("SELECT 1 AS hit FROM links l JOIN atoms a ON a.id = l.src_id JOIN atoms b ON b.id = l.dst_id WHERE l.relation = 'RELATES' AND a.subject_key = 'coffee' AND b.subject_key = 'latte'")
        .get(),
    ).toBeTruthy();
    expect(
      db.prepare('SELECT content FROM core_blocks WHERE scope_key = ? AND key = ?').get(
        SCOPE,
        'group:100:summary',
      ),
    ).toBeUndefined();
  });

  it('WM-04: SUPERSEDES 产出复用确定性更替并保留证据链', async () => {
    const { db, llm, distiller } = setup();
    seedAtom(db, {
      id: 'old-claim',
      kind: 'claim',
      content: '用户喜欢拿铁',
      subjectKey: 'drink',
      anchors: ['拿铁'],
    });
    indexAtomFts(db, { seq: 1, content: '用户喜欢拿铁' });
    const source = seedUtterance(db, 'u-evidence', '用户说不喜欢拿铁了，现在改喝美式了');
    llm.response = JSON.stringify({
      claims: [{ ref: 'new:1', content: '用户现在喜欢美式', subjectKey: 'drink', category: 'correction', confidence: 0.95,
        anchors: ['拿铁', '美式'], sourceSeqs: [source] }],
      supersedes: [{ srcRef: 'new:1', targetAtomId: 'old-claim' }],
    });

    const result = await distiller.distill(SCOPE as ScopeKey);
    expect(result.ok).toBe(true);
    expect(result.supersedes).toBe(1);
    expect(
      (db.prepare('SELECT is_active FROM atoms WHERE id = ?').get('old-claim') as { is_active: number })
        .is_active,
    ).toBe(0);
    const edge = db
      .prepare("SELECT src_id FROM links WHERE relation = 'SUPERSEDES' AND dst_id = 'old-claim'")
      .get() as { src_id: string };
    expect(edge.src_id).toBeTruthy();
    expect(
      db
        .prepare("SELECT 1 AS hit FROM links WHERE relation = 'DERIVED_FROM' AND src_id = ? AND dst_id = 'u-evidence'")
        .get(edge.src_id),
    ).toBeTruthy();
  });

  it('WM-04: 非合法 JSON 绝不推进游标，并按指数退避重试', async () => {
    const { db, llm, distiller, advance, setNow } = setup({ dailyTokenBudget: 10_000 });
    seedUtterance(db, 'u-1', '待蒸馏消息');
    llm.response = '{ this is not json';

    const first = await distiller.distill(SCOPE as ScopeKey);
    expect(first.ok).toBe(false);
    expect(first.processed).toBe(0);
    expect(first.cursor ?? 0).toBe(0);
    expect(first.retryAt).toBe(NOW + 1000);
    expect(first.budget.spent).toBe(60);
    expect(
      (db.prepare('SELECT last_seq FROM distill_cursor WHERE scope_key = ?').get(SCOPE) as
        | { last_seq: number }
        | undefined)?.last_seq ?? 0,
    ).toBe(0);

    const callsBefore = llm.calls.length;
    const second = await distiller.distill(SCOPE as ScopeKey);
    expect(second.skipped).toBe('backoff');
    expect(llm.calls).toHaveLength(callsBefore);

    advance(1000);
    llm.response = 'still not json';
    const third = await distiller.distill(SCOPE as ScopeKey);
    expect(third.ok).toBe(false);
    expect(third.retryAt).toBe(NOW + 1000 + 2000);
    expect(llm.calls).toHaveLength(callsBefore + 1);
    expect(third.cursor ?? 0).toBe(0);

    // JSON 合法但结构非法同样不得推进游标
    setNow(NOW + 10_000);
    llm.response = JSON.stringify({ claims: 'not-an-array' });
    const fourth = await distiller.distill(SCOPE as ScopeKey);
    expect(fourth.ok).toBe(false);
    expect(fourth.error).toBeTruthy();
    expect(fourth.cursor ?? 0).toBe(0);
  });

  it('WM-04: 每日 Token 预算持久化，耗尽后 fail-closed 停止调用，UTC 自然日重置', async () => {
    const { db, llm, distiller, advance } = setup();
    llm.promptTokens = 70;
    llm.completionTokens = 50; // 120 tokens，超过 100 预算
    seedUtterance(db, 'u-1', '第一条长期偏好记录');
    llm.response = JSON.stringify({ claims: [] });
    const first = await distiller.distill(SCOPE as ScopeKey);
    expect(first.ok).toBe(true);
    expect(first.budget.spent).toBe(120);
    expect(first.budget.remaining).toBe(0);

    seedUtterance(db, 'u-2', '第二条长期偏好记录');
    const callsBefore = llm.calls.length;
    const blocked = await distiller.distill(SCOPE as ScopeKey);
    expect(blocked.skipped).toBe('budget');
    expect(llm.calls).toHaveLength(callsBefore);
    expect(distiller.budget().spent).toBe(120);

    // 跨 UTC 自然日后重置
    advance(DAY);
    const nextDay = distiller.budget();
    expect(nextDay.day).not.toBe(first.budget.day);
    expect(nextDay.spent).toBe(0);
    expect(nextDay.remaining).toBe(100);

    seedUtterance(db, 'u-3', '第三条长期偏好记录');
    const allowed = await distiller.distill(SCOPE as ScopeKey);
    expect(allowed.ok).toBe(true);
    expect(llm.calls.length).toBe(callsBefore + 1);
  });

  it('WM-04: 预算与游标跨实例持久化', async () => {
    const { db, llm, distiller } = setup();
    seedUtterance(db, 'u-1', '持久化消息');
    llm.response = JSON.stringify({ claims: [] });
    await distiller.distill(SCOPE as ScopeKey);

    const second = createDistiller({
      db,
      llm,
      now: () => NOW,
      dailyTokenBudget: 100,
      batchSize: 10,
      model: { uid: 'cloud-distill' },
    });
    expect(second.budget().spent).toBe(60);
    const callsBefore = llm.calls.length;
    const empty = await second.distill(SCOPE as ScopeKey);
    expect(empty.skipped).toBe('empty');
    expect(llm.calls).toHaveLength(callsBefore);
  });

  it('WM-04: 没有待蒸馏 Utterance 时不调用模型', async () => {
    const { llm, distiller } = setup();
    const result = await distiller.distill(SCOPE as ScopeKey);
    expect(result.ok).toBe(true);
    expect(result.skipped).toBe('empty');
    expect(result.processed).toBe(0);
    expect(llm.calls).toHaveLength(0);
  });

  it.each(['valid', 'invalid', 'failure'])('cancels a non-cooperative LLM and discards late %s results without any ledger write', async (outcome) => {
    const controller = new AbortController();
    const { db, llm, distiller } = setup({ signal: controller.signal });
    seedUtterance(db, 'cancel-source', '用户长期喜欢喝拿铁');
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    llm.gate = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
    llm.response = outcome === 'invalid' ? 'broken JSON' : JSON.stringify({
      claims: [{ ref: 'new:8', content: '喜欢拿铁', subjectKey: 'drink', category: 'preference', confidence: 0.9 }],
    });
    const pending = distiller.distill(SCOPE as ScopeKey);
    expect(llm.calls[0]?.signal).toBe(controller.signal);
    controller.abort(new Error('plugin unloaded'));
    await expect(pending).rejects.toThrow('plugin unloaded');
    const snapshot = () => JSON.stringify({
      atoms: db.prepare('SELECT * FROM atoms').all(),
      cursor: db.prepare('SELECT * FROM distill_cursor').all(),
      budget: db.prepare('SELECT * FROM distill_budget').all(),
      backoff: db.prepare('SELECT * FROM distill_backoff').all(),
    });
    const before = snapshot();
    if (outcome === 'failure') reject(new Error('late upstream failure'));
    else resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(snapshot()).toBe(before);
    await expect(distiller.distill(SCOPE as ScopeKey)).rejects.toThrow('plugin unloaded');
  });

  it('WM-04: 蒸馏保留显式管理的核心块和 revision', async () => {
    const { db, llm, distiller } = setup({ dailyTokenBudget: 10_000 });
    insertCoreBlock(db, { scopeKey: SCOPE, key: 'summary', label: '概况', content: '手动设定' });
    seedUtterance(db, 'u-1', '第一轮长期项目记录');
    llm.response = JSON.stringify({ coreBlocks: [{ key: 'summary', label: '概况', content: '自动覆盖' }] });
    await distiller.distill(SCOPE as ScopeKey);
    expect(db.prepare('SELECT content, revision FROM core_blocks WHERE key = ?').get('summary'))
      .toMatchObject({ content: '手动设定', revision: 1 });
    expect(db.prepare("SELECT key FROM ledger_meta WHERE key LIKE 'distill:core-refresh:%'").all()).toEqual([]);
  });

  it('WM-04: 非法 scopeKey fail-closed（拒绝写入，绝不落成 public）', async () => {
    const { db, llm, distiller } = setup();
    seedUtterance(db, 'u-bad-scope', '用户说喜欢拿铁');
    llm.response = JSON.stringify({
      claims: [{ ref: 'new:9', content: '用户喜欢拿铁', subjectKey: 'drink' }],
      relations: [],
      supersedes: [],
      coreBlocks: [],
    });

    const before = Number((db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c);
    const result = await distiller.distill('global' as ScopeKey);

    expect(result.ok).toBe(false);
    expect(result.error).toContain('invalid scopeKey');
    // 一次 LLM 调用都不该发生：入口校验必须先于任何云端开销。
    expect(llm.calls).toHaveLength(0);
    const after = Number((db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c);
    expect(after).toBe(before);
    const publicRows = Number(
      (db.prepare("SELECT COUNT(*) AS c FROM atoms WHERE visibility = 'public'").get() as { c: number }).c,
    );
    expect(publicRows).toBe(0);
  });

  it('WM-04: LLM 注入的 coreBlocks 不产生持久写入', async () => {
    const { db, llm, distiller } = setup({ dailyTokenBudget: 10_000 });
    seedUtterance(db, 'u-private', '私聊秘密', NOW, PRIVATE_SCOPE, 'private');
    llm.response = JSON.stringify({
      coreBlocks: [
        {
          key: 'private-profile',
          label: '私聊画像',
          content: '只允许本人看到',
          visibility: 'public',
        },
      ],
    });

    const result = await distiller.distill(PRIVATE_SCOPE as ScopeKey);
    expect(result.ok).toBe(true);
    expect(
      db
        .prepare('SELECT visibility FROM core_blocks WHERE scope_key = ? AND key = ?')
        .get(PRIVATE_SCOPE, 'private-profile'),
    ).toBeUndefined();
  });

  it('accepts only prompt-visible active claims and batch evidence in exact write partition', async () => {
    const { db, llm, distiller } = setup({ dailyTokenBudget: 10_000, batchSize: 1 });
    const ownSource = seedUtterance(db, 'u-own', '用户咖啡喜好改喝美式');
    const later = seedUtterance(db, 'u-later', '咖啡话题后续');
    const foreignSource = seedUtterance(db, 'u-foreign', '咖啡', NOW, OTHER_SCOPE);
    for (const [id, scopeKey, visibility, personaId, content] of [
      ['old-own', SCOPE, 'group_shared', undefined, '咖啡喜好拿铁'],
      ['other-own', SCOPE, 'group_shared', undefined, '咖啡饮用习惯'],
      ['unseen-own', SCOPE, 'group_shared', undefined, '编程语言'],
      ['old-foreign', OTHER_SCOPE, 'group_shared', undefined, '咖啡喜好拿铁'],
      ['private', SCOPE, 'private', undefined, '咖啡机型号'],
      ['public', SCOPE, 'public', undefined, '咖啡机型号'],
      ['persona', SCOPE, 'group_shared', 'b', '咖啡机型号'],
    ] as const) {
      const seq = seedAtom(db, { id, scopeKey, visibility, ...(personaId ? { personaId } : {}), kind: 'claim', content, subjectKey: 'drink' });
      indexAtomFts(db, { seq, content });
    }
    const foreignVisibility = seedUtterance(db, 'u-secret', '咖啡隐私内容', NOW, SCOPE, 'private');
    llm.response = JSON.stringify({
      claims: [
        { ref: 'new:1', content: '用户现在喜欢美式', subjectKey: 'drink', category: 'correction', confidence: 0.9,
          sourceSeqs: [ownSource, later, foreignSource, foreignVisibility] },
        { ref: 'new:2', content: '错误更替', subjectKey: 'drink', category: 'correction', confidence: 0.9 },
      ],
      relations: [
        { srcRef: 'new:1', dstRef: 'other-own' },
        { srcRef: 'new:1', dstRef: 'old-foreign' },
        { srcRef: 'new:1', dstRef: 'unseen-own' },
        { srcRef: 'new:1', dstRef: 'old-own' },
        { srcRef: 'new:2', dstRef: 'other-own' },
      ],
      supersedes: [
        { srcRef: 'new:1', targetAtomId: 'old-own' },
        { srcRef: 'new:2', targetAtomId: 'unseen-own' },
      ],
    });
    const result = await distiller.distill(SCOPE as ScopeKey);
    expect(result).toMatchObject({ ok: true, cursor: ownSource, claims: 1, relations: 1, supersedes: 1 });
    const prompt = String(llm.calls[0]?.messages[1]?.content);
    expect(prompt).toContain('old-own');
    expect(prompt).toContain('other-own');
    for (const id of ['unseen-own', 'old-foreign', 'private', 'public', 'persona', '咖啡隐私内容']) expect(prompt).not.toContain(id);
    const claim = db.prepare("SELECT id, meta FROM atoms WHERE content = '用户现在喜欢美式'").get() as { id: string; meta: string };
    expect(JSON.parse(claim.meta)).toMatchObject({ distilled: true, category: 'correction', confidence: 0.9 });
    expect(db.prepare("SELECT dst_id FROM links WHERE src_id = ? AND relation = 'DERIVED_FROM'").all(claim.id)).toEqual([{ dst_id: 'u-own' }]);
    expect(db.prepare("SELECT dst_id FROM links WHERE src_id = ? AND relation = 'RELATES'").all(claim.id)).toEqual([{ dst_id: 'other-own' }]);
    expect(db.prepare("SELECT is_active FROM atoms WHERE id = 'old-own'").get()).toEqual({ is_active: 0 });
    expect(db.prepare("SELECT is_active FROM atoms WHERE id = 'unseen-own'").get()).toEqual({ is_active: 1 });
    expect(db.prepare("SELECT id FROM atoms WHERE content = '错误更替'").get()).toBeUndefined();
  });

  it('allows a historical fact to become active again via a new superseding claim', async () => {
    const { db, llm, distiller } = setup({ dailyTokenBudget: 10_000 });
    const first = seedAtom(db, { id: 'historical', kind: 'claim', content: '咖啡喜好拿铁', subjectKey: 'drink' });
    indexAtomFts(db, { seq: first, content: '咖啡喜好拿铁' });
    const source = seedUtterance(db, 'u-change', '咖啡喜好从拿铁改成美式');
    llm.response = JSON.stringify({
      claims: [{ ref: 'new:1', content: '咖啡喜好美式', subjectKey: 'drink', category: 'correction', confidence: 0.9, sourceSeqs: [source] }],
      supersedes: [{ srcRef: 'new:1', targetAtomId: 'historical' }],
    });
    expect(await distiller.distill(SCOPE)).toMatchObject({ ok: true, claims: 1, supersedes: 1 });
    const current = db.prepare("SELECT id FROM atoms WHERE content = '咖啡喜好美式'").get() as { id: string };
    const later = seedUtterance(db, 'u-revert', '咖啡喜好从美式改回拿铁');
    llm.response = JSON.stringify({
      claims: [{ ref: 'new:1', content: '咖啡喜好拿铁', subjectKey: 'drink', category: 'correction', confidence: 0.9, sourceSeqs: [later] }],
      supersedes: [{ srcRef: 'new:1', targetAtomId: current.id }],
    });
    expect(await distiller.distill(SCOPE)).toMatchObject({ ok: true, claims: 1, supersedes: 1 });
    expect(db.prepare("SELECT content, is_active FROM atoms WHERE kind = 'claim' ORDER BY seq").all()).toEqual([
      { content: '咖啡喜好拿铁', is_active: 0 },
      { content: '咖啡喜好美式', is_active: 0 },
      { content: '咖啡喜好拿铁', is_active: 1 },
    ]);
  });

  it('discards a stale replacement after the model was given an active target', async () => {
    const { db, llm, distiller } = setup({ dailyTokenBudget: 10_000 });
    const seq = seedAtom(db, { id: 'stale', kind: 'claim', content: '咖啡喜好拿铁', subjectKey: 'drink' });
    indexAtomFts(db, { seq, content: '咖啡喜好拿铁' });
    seedUtterance(db, 'u-new', '咖啡喜好改成美式');
    let release!: () => void;
    llm.gate = new Promise<void>((resolve) => { release = resolve; });
    llm.response = JSON.stringify({
      claims: [{ ref: 'new:1', content: '咖啡喜好美式', subjectKey: 'drink', category: 'correction', confidence: 0.9 }],
      supersedes: [{ srcRef: 'new:1', targetAtomId: 'stale' }],
    });
    const pending = distiller.distill(SCOPE);
    expect(llm.calls[0]?.messages[1]?.content).toContain('stale');
    db.prepare('UPDATE atoms SET is_active = 0 WHERE id = ?').run('stale');
    release();
    expect(await pending).toMatchObject({ ok: false, error: 'distill evidence changed during generation', claims: 0, supersedes: 0 });
    expect(db.prepare("SELECT id FROM atoms WHERE kind = 'claim'").all()).toEqual([{ id: 'stale' }]);
  });

  it('limits prompt candidates and rejects ids outside the retrieved set', async () => {
    const { db, llm, distiller } = setup({ dailyTokenBudget: 10_000 });
    for (let i = 0; i < 25; i += 1) {
      const id = `candidate-${i}`;
      const content = 'coffee preference';
      const seq = seedAtom(db, { id, content, kind: 'claim', subjectKey: 'drink' });
      indexAtomFts(db, { seq, content });
    }
    seedUtterance(db, 'u-coffee', 'coffee preference changed');
    llm.response = JSON.stringify({
      claims: [{ ref: 'new:1', content: 'coffee changed', subjectKey: 'drink', category: 'correction', confidence: 0.9 }],
      supersedes: [{ srcRef: 'new:1', targetAtomId: 'candidate-0' }],
    });
    expect(await distiller.distill(SCOPE)).toMatchObject({ ok: true, claims: 0, supersedes: 0 });
    const prompt = String(llm.calls[0]?.messages[1]?.content);
    expect(prompt.match(/"id":"candidate-/g)).toHaveLength(20);
    expect(prompt).not.toContain('candidate-0');
  });

  it('WM-04: 同 scope 并发蒸馏只允许一个在途任务', async () => {
    const { db, llm, distiller } = setup({ dailyTokenBudget: 10_000 });
    seedUtterance(db, 'u-lock', '并发测试');
    let release!: () => void;
    llm.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    llm.response = JSON.stringify({ claims: [] });

    const first = distiller.distill(SCOPE as ScopeKey);
    const second = await distiller.distill(SCOPE as ScopeKey);
    expect(second.ok).toBe(false);
    expect(second.error).toContain('already in flight');
    expect(llm.calls).toHaveLength(1);

    release();
    await expect(first).resolves.toMatchObject({ ok: true, processed: 1 });
  });

  it('WM-04: 指数退避封顶 24 小时', async () => {
    const { db, llm, distiller, advance } = setup({
      dailyTokenBudget: 10_000,
      backoffBaseMs: 60 * 60 * 1000,
    });
    seedUtterance(db, 'u-backoff', '退避封顶');
    llm.response = 'invalid';
    let current = NOW;
    let last: Awaited<ReturnType<typeof distiller.distill>> | undefined;
    let lastDelay = 0;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      last = await distiller.distill(SCOPE as ScopeKey);
      lastDelay = last.retryAt! - current;
      advance(lastDelay + 1);
      current += lastDelay + 1;
    }
    expect(last).toBeDefined();
    expect(lastDelay).toBe(24 * 60 * 60 * 1000);
  });

  it('WM-04: NaN/Infinity usage 清洗为零，高置信被 clamp，低置信不落库', async () => {
    const { db, llm, distiller } = setup({ dailyTokenBudget: 10_000 });
    seedUtterance(db, 'u-usage', '置信度和用量清洗');
    llm.promptTokens = Number.NaN;
    llm.completionTokens = Number.POSITIVE_INFINITY;
    llm.response = JSON.stringify({
      claims: [
        { ref: 'new:13', content: '低置信', subjectKey: 'confidence-low', category: 'preference', confidence: -2 },
        { ref: 'new:14', content: '高置信', subjectKey: 'confidence-high', category: 'preference', confidence: 7 },
      ],
    });

    const result = await distiller.distill(SCOPE as ScopeKey);
    expect(result.ok).toBe(true);
    expect(result.claims).toBe(1);
    expect(result.tokensUsed).toBe(0);
    expect(result.budget.spent).toBe(0);
    const rows = db
      .prepare("SELECT content, meta FROM atoms WHERE scope_key = ? AND kind = 'claim' ORDER BY seq")
      .all(SCOPE) as Array<{ content: string; meta: string }>;
    expect(rows.map((row) => row.content)).toEqual(['高置信']);
    expect(JSON.parse(rows[0]!.meta)).toMatchObject({ category: 'preference', confidence: 1 });
  });

  it('distills every brain separately and isolates cursors, links and supersede targets', async () => {
    const { db, llm, distiller } = setup({ dailyTokenBudget: 10_000 });
    const shared = seedAtom(db, {
      id: 'shared-source',
      content: '共享发言',
      authorId: 'u-shared',
      createdAt: NOW,
    });
    const own = seedAtom(db, {
      id: 'a-source',
      content: '角色甲发言',
      personaId: 'a',
      authorId: 'u-a',
      createdAt: NOW,
    });
    const foreign = seedAtom(db, {
      id: 'b-source',
      content: '角色乙发言',
      personaId: 'b',
      authorId: 'u-b',
      createdAt: NOW,
    });
    seedAtom(db, { id: 'b-claim', kind: 'claim', subjectKey: 'drink', anchors: ['咖啡'], personaId: 'b' });
    llm.response = JSON.stringify({
      claims: [{
        ref: 'new:15', content: '蒸馏结果',
        subjectKey: 'summary',
        category: 'project_fact',
        confidence: 0.9,
        sourceSeqs: [shared, own, foreign],
      }],
      coreBlocks: [{ key: 'summary', label: '概况', content: '当前角色概况' }],
      relations: [{ srcRef: 'a-source', dstRef: 'b-source' }],
    });
    const result = await distiller.distill(SCOPE);
    expect(result).toMatchObject({ ok: true, processed: 3, claims: 3, relations: 0, supersedes: 0 });
    expect(llm.calls.map((call) => call.messages[1]?.content)).toEqual([
      `[${shared}] [时间锚定：2026-01-01] [非入站证据] 共享发言`,
      `[${own}] [时间锚定：2026-01-01] [非入站证据] 角色甲发言`,
      `[${foreign}] [时间锚定：2026-01-01] [非入站证据] 角色乙发言`,
    ]);
    const claims = db.prepare("SELECT id, persona_id FROM atoms WHERE content = '蒸馏结果' ORDER BY seq").all() as Array<{ id: string; persona_id: string | null }>;
    expect(claims.map((claim) => claim.persona_id)).toEqual([null, 'a', 'b']);
    for (const claim of claims) {
      const source = claim.persona_id === null ? 'shared-source' : `${claim.persona_id}-source`;
      expect(db.prepare("SELECT dst_id FROM links WHERE src_id = ? AND relation = 'DERIVED_FROM'").all(claim.id))
        .toEqual([{ dst_id: source }]);
    }
    expect(db.prepare('SELECT persona_id, revision FROM core_blocks ORDER BY persona_id').all())
      .toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM distill_cursor').get()).toEqual({ n: 3 });
    expect((await distiller.distill(SCOPE)).skipped).toBe('empty');
    expect(llm.calls).toHaveLength(3);
  });

  it('an isolated failure backs off only that brain and an explicit context selects one partition', async () => {
    const { db, llm, distiller } = setup({ dailyTokenBudget: 10_000 });
    seedAtom(db, { id: 'a-source', content: '角色甲发言', personaId: 'a' });
    seedAtom(db, { id: 'b-source', content: '角色乙发言', personaId: 'b' });
    llm.response = 'invalid';
    const a = { personaId: 'a', memoryMode: 'persona' } as const;
    const b = { personaId: 'b', memoryMode: 'persona' } as const;
    expect((await distiller.distill(SCOPE, a)).retryAt).toBe(NOW + 1000);
    llm.response = '{}';
    expect(await distiller.distill(SCOPE, b)).toMatchObject({ ok: true, processed: 1 });
    expect(await distiller.distill(SCOPE, a)).toMatchObject({ ok: false, skipped: 'backoff' });
    expect(await distiller.distill(SCOPE, { personaId: 'a', memoryMode: 'shared' })).toMatchObject({ ok: true, skipped: 'empty' });
    expect(llm.calls).toHaveLength(2);
  });

  it('applies the transcript count limit independently to each persona and shared memory', async () => {
    const { db, distiller } = setup();
    const seed = (id: string, personaId?: string) => seedAtom(db, {
      scopeKey: SCOPE, id, createdAt: NOW, ...(personaId ? { personaId } : {}),
    });
    const shared = seed('shared');
    const quiet = seed('quiet', 'quiet');
    seed('busy-oldest', 'busy');
    seed('busy-middle', 'busy');
    const busyLast = seed('busy-last', 'busy');
    const cursor = db.prepare('INSERT INTO distill_cursor (scope_key, last_seq, updated_at) VALUES (?, ?, ?)');
    cursor.run(SCOPE, shared, NOW);
    cursor.run(JSON.stringify([SCOPE, 'quiet']), quiet, NOW);
    cursor.run(JSON.stringify([SCOPE, 'busy']), busyLast, NOW);

    expect(await distiller.pruneWithEpisodes({ now: NOW, recentLimit: 2 })).toBe(1);
    expect(db.prepare('SELECT id FROM atoms WHERE is_active = 1 ORDER BY seq').pluck().all())
      .toEqual(['shared', 'quiet', 'busy-middle', 'busy-last']);
  });

  function seedEpisode(db: Database, count: number, at: number,
    content: string | ((index: number) => string) = '旅行途中观察到了鸟群', interval = 60_000) {
    const utterances = Array.from({ length: count }, (_, index) => ({
      id: `episode-line-${index + 100}`,
      content: `[evidence-${index + 100}] ${typeof content === 'function' ? content(index) : content}`,
    }));
    let lastSeq = 0;
    for (const [index, utterance] of utterances.entries()) {
      lastSeq = seedAtom(db, { ...utterance, scopeKey: SCOPE, authorId: 'u-test', createdAt: at + index * interval,
        meta: { origin: 'inbound' } });
    }
    db.prepare('INSERT INTO distill_cursor (scope_key, last_seq, updated_at) VALUES (?, ?, ?)').run(SCOPE, lastSeq, NOW);
    return utterances;
  }

  function quarantineEpisodeLine(db: Database, id: string) {
    enqueueMemoryReview(db, { kind: 'trust_conflict', scopeKey: SCOPE, visibility: 'group_shared',
      dedupeKey: id, payload: { proposedSourceIds: [id] } }, NOW);
  }

  it('rejects malformed global and scoped maintenance cursors before touching any evidence', async () => {
    const { db, distiller, llm } = setup();
    seedEpisode(db, 4, NOW - 8 * DAY);
    expect(scopeVisibility(SCOPE)).toBe('group_shared');
    db.pragma('ignore_check_constraints=ON');
    for (const sharedScope of [undefined, SCOPE] as const) {
      db.prepare("INSERT INTO maintenance_cursors(stage,scope_key,last_seq,updated_at) VALUES('episodes',?,'NaN',?)").run(sharedScope ?? '', NOW);
      await expect(distiller.pruneWithEpisodes({ sharedScope })).rejects.toThrow(/cursor/);
      expect(db.prepare("SELECT last_seq FROM maintenance_cursors WHERE stage='episodes' AND scope_key=?").pluck().get(sharedScope ?? '')).toBe('NaN');
    }
    expect(llm.calls).toHaveLength(0);
    expect(db.prepare("SELECT COUNT(*) FROM atoms WHERE kind = 'utterance' AND is_active = 1").pluck().get()).toBe(4);
  });

  it('does not commit the episode or reset a cursor corrupted while waiting for its summary', async () => {
    const { db, distiller, llm } = setup();
    seedEpisode(db, 4, NOW - 8 * DAY);
    llm.response = '旅行途中观察到了鸟群。';
    const task = distiller.pruneWithEpisodes();
    expect(llm.calls).toHaveLength(1);
    db.pragma('ignore_check_constraints=ON');
    db.prepare("INSERT INTO maintenance_cursors(stage,last_seq,updated_at) VALUES('episodes','broken',?)").run(NOW);
    await expect(task).rejects.toThrow(/cursor/);
    expect(db.prepare("SELECT last_seq FROM maintenance_cursors WHERE stage='episodes'").pluck().get()).toBe('broken');
    expect(db.prepare("SELECT COUNT(*) FROM atoms WHERE kind = 'claim'").pluck().get()).toBe(0);
    expect(db.prepare("SELECT COUNT(*) FROM atoms WHERE kind = 'utterance' AND is_active = 1").pluck().get()).toBe(4);
    expect(distiller.budget().spent).toBe(60);
  });

  it('marks a fifth episode chunk as deferred and resumes it on the next pass', async () => {
    const { db, llm } = setup();
    const events: string[] = [];
    const distiller = createDistiller({ db, llm, now: () => NOW, progress: name => events.push(name) });
    seedEpisode(db, 5, NOW - 8 * DAY, '资料'.repeat(3200));
    llm.response = '整理了一批资料。';
    expect(await distiller.pruneWithEpisodes()).toBe(4);
    expect(llm.calls).toHaveLength(4);
    expect(events.filter(name => name === 'deferred')).toHaveLength(1);
    events.length = 0;
    expect(await distiller.pruneWithEpisodes()).toBe(1);
    expect(events).not.toContain('deferred');
    expect(llm.calls).toHaveLength(5);
  });

  it('keeps an episode together across both the age cutoff and the prune batch limit', async () => {
    const { db, distiller, llm } = setup();
    seedEpisode(db, 4, NOW - 7 * DAY - 2.5 * 60_000);
    llm.response = '旅行途中观察到了鸟群。';

    expect(await distiller.pruneWithEpisodes({ limit: 2 })).toBe(0);
    expect(llm.calls).toHaveLength(0);
    expect(db.prepare("SELECT COUNT(*) FROM atoms WHERE kind = 'utterance' AND is_active = 1").pluck().get()).toBe(4);

    expect(await distiller.pruneWithEpisodes({ now: NOW + 60_000, limit: 2 })).toBe(4);
    expect(llm.calls).toHaveLength(1);
    expect(db.prepare("SELECT COUNT(*) FROM links WHERE relation = 'DERIVED_FROM'").pluck().get()).toBe(4);
  });

  it('splits long episodes so every pruned source was included in its summary prompt', async () => {
    const { db, distiller, llm } = setup({ dailyTokenBudget: 500 });
    const utterances = seedEpisode(db, 4, NOW - 8 * DAY,
      (index) => `${'旅行途中观察到了鸟群。'.repeat(380)}[unique-suffix-episode-line-${index + 100}]`);
    llm.response = '旅行途中观察到了鸟群。';

    expect(await distiller.pruneWithEpisodes()).toBe(4);
    expect(llm.calls).toHaveLength(2);
    const episodes = db.prepare(`SELECT id FROM atoms WHERE json_extract(meta, '$.category') = 'episode' ORDER BY seq`)
      .pluck().all();
    const promptIds = llm.calls.map((call) => {
      const prompt = String(call.messages.at(-1)?.content);
      expect(prompt.length).toBeLessThanOrEqual(12_000);
      const ids = [...prompt.matchAll(/\[evidence-(\d+)\]/g)].map((marker) => `episode-line-${marker[1]}`);
      for (const id of ids) expect(prompt).toContain(`[unique-suffix-${id}]`);
      return ids;
    });
    expect(promptIds.flat()).toEqual(utterances.map(({ id }) => id));
    expect(episodes).toHaveLength(2);
    episodes.forEach((id, index) => {
      expect(db.prepare('SELECT dst_id FROM links WHERE src_id = ? ORDER BY seq').pluck().all(id))
        .toEqual(promptIds[index]);
    });
  });

  it('keeps a failed episode and its later chunks intact until the retry succeeds', async () => {
    const { db, distiller, llm, advance } = setup({ dailyTokenBudget: 500 });
    seedEpisode(db, 35, NOW - 8 * DAY, '旅行途中观察到了鸟群。'.repeat(42));
    llm.response = '';

    expect(await distiller.pruneWithEpisodes()).toBe(0);
    expect(await distiller.pruneWithEpisodes()).toBe(0);
    expect(llm.calls).toHaveLength(1);
    expect(db.prepare("SELECT COUNT(*) FROM atoms WHERE kind = 'utterance' AND is_active = 1").pluck().get()).toBe(35);

    advance(1000);
    llm.response = '旅行途中观察到了鸟群。';
    expect(await distiller.pruneWithEpisodes()).toBe(35);
    expect(llm.calls).toHaveLength(3);
  });

  it('keeps an individual oversized episode source active and indexed across maintenance rounds', async () => {
    const { db, distiller, llm } = setup();
    const content = '旅行途中观察到了鸟群。'.repeat(1300) + '独有超长证据后缀';
    const utterances = seedEpisode(db, 4, NOW - 8 * DAY, (index) => index ? '旅行途中观察到了鸟群' : content);
    const sourceId = utterances[0]!.id;
    const seq = db.prepare('SELECT seq FROM atoms WHERE id = ?').pluck().get(sourceId) as number;
    indexAtomFts(db, { seq, content });
    llm.response = '旅行途中观察到了鸟群。';

    expect(await distiller.pruneWithEpisodes()).toBe(3);
    expect(await distiller.pruneWithEpisodes()).toBe(0);
    expect(llm.calls[0]?.messages.at(-1)?.content).not.toContain('[evidence-100]');
    expect(ftsContentOf(db, seq)).toBeDefined();
    expect(db.prepare('SELECT is_active FROM atoms WHERE seq = ?').pluck().get(seq)).toBe(1);
  });

  it('excludes quarantined utterances from episode prompts and evidence links', async () => {
    const { db, distiller, llm } = setup();
    const utterances = seedEpisode(db, 5, NOW - 8 * DAY);
    quarantineEpisodeLine(db, utterances[0]!.id);
    llm.response = '旅行途中观察到了鸟群。';

    expect(await distiller.pruneWithEpisodes()).toBe(5);
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]?.messages.at(-1)?.content).not.toContain('[evidence-100]');
    expect(db.prepare('SELECT dst_id FROM links ORDER BY seq').pluck().all()).toEqual(utterances.slice(1).map(({ id }) => id));
  });

  it('excludes a previously saved episode from ordinary distillation once any source is quarantined', async () => {
    const { db, distiller, llm } = setup({ dailyTokenBudget: 500 });
    const utterances = seedEpisode(db, 4, NOW - 8 * DAY);
    llm.response = '旅行途中观察到了剧毒暗号咖啡。';
    expect(await distiller.pruneWithEpisodes()).toBe(4);
    const episodeId = db.prepare("SELECT id FROM atoms WHERE kind = 'claim'").pluck().get();

    llm.response = '{}';
    seedUtterance(db, 'first-recall-query', '剧毒暗号咖啡');
    expect((await distiller.distill(SCOPE)).ok).toBe(true);
    expect(llm.calls.at(-1)?.messages.at(-1)?.content).toContain(`"id":"${episodeId}"`);

    quarantineEpisodeLine(db, utterances[0]!.id);
    seedUtterance(db, 'second-recall-query', '剧毒暗号咖啡');
    expect((await distiller.distill(SCOPE)).ok).toBe(true);
    expect(llm.calls.at(-1)?.messages.at(-1)?.content).not.toContain(`"id":"${episodeId}"`);
  });

  it.each(['episode candidate', 'raw source'])('retries ordinary distillation when a %s is quarantined in flight', async (kind) => {
    const { db, distiller, llm, advance } = setup({ dailyTokenBudget: 500 });
    const marker = '剧毒暗号咖啡';
    const utterances = seedEpisode(db, 4, NOW - 8 * DAY);
    llm.response = `有人声称偏好${marker}。`;
    expect(await distiller.pruneWithEpisodes()).toBe(4);
    const episodeId = db.prepare("SELECT id FROM atoms WHERE kind = 'claim'").pluck().get();
    const originalCursor = db.prepare('SELECT last_seq FROM distill_cursor WHERE scope_key = ?').pluck().get(SCOPE);
    const sourceId = 'new-distill-source';
    const seq = seedUtterance(db, sourceId, `我们聊到了${marker}`);
    llm.response = JSON.stringify({ claims: [{ ref: 'new:1', subjectKey: 'coffee', category: 'preference',
      content: `我偏好${marker}`, confidence: 0.95, sourceSeqs: [seq] }] });
    const provider = Promise.withResolvers<void>();
    llm.gate = provider.promise;

    const distilling = distiller.distill(SCOPE);
    expect(llm.calls.at(-1)?.messages.at(-1)?.content).toContain(`"id":"${episodeId}"`);
    quarantineEpisodeLine(db, kind === 'episode candidate' ? utterances[0]!.id : sourceId);
    provider.resolve();
    expect(await distilling).toMatchObject({ ok: false, error: 'distill evidence changed during generation', claims: 0 });
    expect(db.prepare('SELECT last_seq FROM distill_cursor WHERE scope_key = ?').pluck().get(SCOPE)).toBe(originalCursor);
    expect(db.prepare("SELECT COUNT(*) FROM atoms WHERE kind = 'claim'").pluck().get()).toBe(1);

    advance(1000);
    llm.response = '{}';
    expect(await distiller.distill(SCOPE)).toMatchObject({ ok: true, cursor: seq });
    expect(llm.calls).toHaveLength(kind === 'episode candidate' ? 3 : 2);
    if (kind === 'episode candidate') expect(llm.calls.at(-1)?.messages.at(-1)?.content).not.toContain(`"id":"${episodeId}"`);
  });

  it('advances past a full backed-off pruning page so another scope can make progress', async () => {
    const { db, distiller, llm, advance } = setup({ dailyTokenBudget: 500 });
    seedEpisode(db, 1001, NOW - 8 * DAY, undefined, 1000);
    let lastSeq = 0;
    for (let index = 0; index < 4; index++) {
      lastSeq = seedAtom(db, { id: `other-${index}`, scopeKey: OTHER_SCOPE, authorId: 'u-test',
        createdAt: NOW - 8 * DAY + index, meta: { origin: 'inbound' }, content: '步道上看到野花' });
    }
    db.prepare('INSERT INTO distill_cursor (scope_key, last_seq, updated_at) VALUES (?, ?, ?)').run(OTHER_SCOPE, lastSeq, NOW);
    db.prepare('INSERT INTO distill_backoff (scope_key, attempts, next_at, last_error, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('episode:episode-line-100', 10, NOW + DAY, 'provider unavailable', NOW);
    llm.response = '步道上看到野花。';

    expect(await distiller.pruneWithEpisodes()).toBe(0);
    expect(llm.calls).toHaveLength(0);
    advance(6 * 60 * 60_000);
    expect(await distiller.pruneWithEpisodes()).toBe(4);
    expect(llm.calls.map(({ sessionId }) => sessionId)).toEqual([`episode:${OTHER_SCOPE}`]);
  });

  it('reaches a separate same-day window beyond the bounded page of a backed-off window', async () => {
    const { db, distiller, llm } = setup();
    const morning = Date.UTC(2026, 0, 1, 1) - 8 * DAY;
    seedEpisode(db, 140, morning, undefined, 1000);
    let lastSeq = 0;
    for (let index = 0; index < 4; index++) {
      lastSeq = seedAtom(db, { id: `evening-${index}`, scopeKey: SCOPE, authorId: 'u-test',
        createdAt: morning + 10 * 60 * 60_000 + index, meta: { origin: 'inbound' }, content: '傍晚沿河观察萤火虫' });
    }
    db.prepare('UPDATE distill_cursor SET last_seq = ? WHERE scope_key = ?').run(lastSeq, SCOPE);
    db.prepare('INSERT INTO distill_backoff (scope_key, attempts, next_at, last_error, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('episode:episode-line-100', 10, NOW + DAY, 'provider unavailable', NOW);
    llm.response = '傍晚沿河观察萤火虫。';

    expect(await distiller.pruneWithEpisodes()).toBe(4);
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]?.messages.at(-1)?.content).toContain('傍晚沿河观察萤火虫');
    expect(db.prepare("SELECT COUNT(*) FROM atoms WHERE kind = 'utterance' AND is_active = 1").pluck().get()).toBe(140);
  });

  it('rotates to unsampled days when a short prune page starts with eight backed-off days', async () => {
    const { db, distiller, llm } = setup();
    const backoff = db.prepare('INSERT INTO distill_backoff (scope_key, attempts, next_at, last_error, updated_at) VALUES (?, ?, ?, ?, ?)');
    let lastSeq = 0;
    for (let day = 0; day < 9; day++) {
      for (let index = 0; index < 4; index++) {
        lastSeq = seedAtom(db, { id: `day-${day}-${index}`, scopeKey: SCOPE, authorId: 'u-test',
          createdAt: NOW - (20 - day) * DAY + index, meta: { origin: 'inbound' }, content: `旅行记录，第${day + 1}日` });
      }
      if (day < 8) backoff.run(`episode:day-${day}-0`, 10, NOW + DAY, 'provider unavailable', NOW);
    }
    db.prepare('INSERT INTO distill_cursor (scope_key, last_seq, updated_at) VALUES (?, ?, ?)').run(SCOPE, lastSeq, NOW);
    llm.response = '旅行记录，第9日。';

    expect(await distiller.pruneWithEpisodes()).toBe(0);
    expect(llm.calls).toHaveLength(0);
    expect(await distiller.pruneWithEpisodes()).toBe(4);
    expect(llm.calls[0]?.messages.at(-1)?.content).toContain('第9日');
  });

  it('discards an episode response when a source is quarantined during generation', async () => {
    const { db, distiller, llm } = setup({ dailyTokenBudget: 500 });
    const utterances = seedEpisode(db, 5, NOW - 8 * DAY);
    const provider = Promise.withResolvers<void>();
    llm.gate = provider.promise;
    llm.response = '旅行途中观察到了鸟群。';

    const pruning = distiller.pruneWithEpisodes();
    expect(llm.calls[0]?.messages.at(-1)?.content).toContain('[evidence-100]');
    quarantineEpisodeLine(db, utterances[0]!.id);
    provider.resolve();
    expect(await pruning).toBe(0);
    expect(db.prepare("SELECT COUNT(*) FROM atoms WHERE kind = 'claim'").pluck().get()).toBe(0);
    expect(db.prepare("SELECT COUNT(*) FROM atoms WHERE kind = 'utterance' AND is_active = 1").pluck().get()).toBe(5);

    expect(await distiller.pruneWithEpisodes()).toBe(5);
    expect(llm.calls[1]?.messages.at(-1)?.content).not.toContain('[evidence-100]');
  });

  it('仅软清理已蒸馏且超过近期窗口的 utterance，claim 与 core_blocks 保留', async () => {
    const { db, distiller } = setup();
    const oldSeq = seedUtterance(
      db,
      'old-utterance',
      '很久以前的普通闲聊',
      NOW - 8 * DAY,
    );
    db.prepare('UPDATE atoms SET enriched_text = ?, media_sha256 = ? WHERE seq = ?')
      .run('可重建的富化文本', 'media-sha', oldSeq);
    indexAtomFts(db, { seq: oldSeq, content: '很久以前的普通闲聊' });
    const afterCursorSeq = seedUtterance(
      db,
      'recent-utterance',
      '蒸馏游标之后的新消息',
      NOW - 8 * DAY,
    );
    db.prepare(
      `INSERT INTO distill_cursor (scope_key, last_seq, updated_at) VALUES (?, ?, ?)`,
    ).run(SCOPE, oldSeq, NOW);
    const claimSeq = seedAtom(db, {
      id: 'keep-claim',
      kind: 'claim',
      scopeKey: SCOPE,
      content: '长期保留的事实',
      subjectKey: 'profile',
      createdAt: NOW - 30 * DAY,
    });
    insertCoreBlock(db, {
      scopeKey: SCOPE,
      key: 'profile',
      label: '长期概况',
      content: '长期保留的核心块',
      updatedAt: NOW - 30 * DAY,
    });
    const beforeCount = Number((db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c);

    expect(await distiller.pruneWithEpisodes({ now: NOW })).toBe(1);

    const old = db.prepare(
      'SELECT is_active, enriched_text, media_sha256, meta FROM atoms WHERE seq = ?',
    ).get(oldSeq) as {
      is_active: number;
      enriched_text: string | null;
      media_sha256: string | null;
      meta: string;
    };
    expect(old).toMatchObject({
      is_active: 0,
      enriched_text: null,
      media_sha256: null,
    });
    expect(JSON.parse(old.meta)).toMatchObject({ pruned: 1, prunedAt: NOW });
    expect(ftsContentOf(db, oldSeq)).toBeUndefined();
    expect(
      (db.prepare('SELECT is_active FROM atoms WHERE seq = ?').get(afterCursorSeq) as { is_active: number }).is_active,
    ).toBe(1);
    expect(
      (db.prepare('SELECT is_active FROM atoms WHERE seq = ?').get(claimSeq) as { is_active: number }).is_active,
    ).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS c FROM core_blocks WHERE scope_key = ?").get(SCOPE))
      .toEqual({ c: 1 });
    expect(Number((db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c)).toBe(beforeCount);
  });

});
