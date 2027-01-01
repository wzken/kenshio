import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Context, type ToolPolicy, type ToolSpec } from '../../src/contracts.ts';
import * as storageSqlite from '../../src/plugins/storage-sqlite/index.ts';
import { openCompatDatabase } from '../../src/plugins/storage-sqlite/sqlite-driver.ts';
import * as extObservability from '../../plugins/ext-observability.ts';

async function createTestEnv(
  config: Record<string, any> = {},
  dbPath?: string,
) {
  const ctx = new Context();
  await ctx.plugin(storageSqlite, { dataDir: dbPath ? path.dirname(dbPath) : '', dbPath: dbPath ?? ':memory:' });
  const { db } = ctx.storage;
  const tools = new Map<string, { spec: ToolSpec; policy?: ToolPolicy }>();
  const routes = new Map<string, (req: any, res: any) => any>();
  const pages: any[] = [];

  ctx.provide('pipeline', {
    registerTool(spec: ToolSpec) {
      tools.set(spec.name, { spec });
      return () => tools.delete(spec.name);
    },
    listTools() {
      return Array.from(tools.values()).map((t) => ({
        name: t.spec.name,
        plugin: 'test',
        spec: t.spec,
        policy: t.policy,
      }));
    },
    setToolPolicy(name: string, policy: ToolPolicy | null) {
      const entry = tools.get(name);
      if (entry) entry.policy = policy ?? undefined;
    },
  } as any);

  ctx.provide('webui', {
    registerPage(page: any) {
      pages.push(page);
      return () => {};
    },
    registerRoute(_plugin: string, method: string, subPath: string, handler: (req: any, res: any) => any) {
      routes.set(`${method.toUpperCase()} ${subPath}`, handler);
      return () => {};
    },
  } as any);

  try {
    await ctx.plugin(
      {
        name: extObservability.name,
        inject: extObservability.inject.required,
        apply: extObservability.apply,
      },
      config,
    );
  } catch (error) {
    await ctx.root.fiber.dispose();
    throw error;
  }

  return { ctx, db, tools, routes, pages };
}

describe('ext-observability plugin', () => {
  it('uses the same bounded rows for rankings, weighted cache hits and the selected trend', async () => {
    const { ctx, db, routes } = await createTestEnv();
    const hour = 3_600_000;
    const now = Date.parse('2026-12-06T11:20:00.000Z');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const insert = db.prepare(`INSERT INTO usage_metrics (hour_bucket, model_uid, session_id, prompt_tokens, cached_tokens, calls)
        VALUES (?, ?, ?, ?, ?, 1)`);
      for (const [age, prompt, cached] of [[-1, 120, 0], [0, 90, 30], [1, 10, 10], [71, 100, 0], [72, 800, 0]] as const) {
        insert.run((Math.floor(now / hour) - age) * hour, `model-${age}`, 'session', prompt, cached);
      }
      const summary = (range: string) => routes.get('GET /summary')!({ query: { range } }, {});
      const data = summary('3d');
      expect(data).toMatchObject({ range: '3d', totalTokens: 200, cacheHitRate: 0.2, bySession: [expect.objectContaining({ cacheHitRate: 0.2 })] });
      expect(data.trend).toHaveLength(24);
      expect(data.trend[0]).toMatchObject({ totalTokens: 100, cacheHitRate: 0 });
      expect(data.trend[1]).toMatchObject({ totalTokens: 0, cacheHitRate: null });
      expect(data.trend[23]).toMatchObject({ totalTokens: 100, cacheHitRate: 0.4 });
      for (const [range, tokens, size] of [['24h', 100, 24], ['7d', 1000, 28], ['30d', 1000, 30]] as const) {
        const result = summary(range);
        expect(result.totalTokens).toBe(tokens);
        expect(result.trend).toHaveLength(size);
        expect(result.trend.reduce((sum: number, row: { totalTokens: number }) => sum + row.totalTokens, 0)).toBe(tokens);
      }
    } finally {
      clock.mockRestore();
      await ctx.root.fiber.dispose();
    }
  });

  it('keeps real attempts separate from usage and does not infer a bot from the session', async () => {
    const { ctx, routes } = await createTestEnv({
      modelPrices: { 'ep:chat': { input: 2, cached: 0.5, output: 8 } },
    });
    const base = { modelUid: 'ep:chat', sessionId: 'onebot-a:group:1', callerId: 'chat' };
    const usage = { ...base, task: 'chat' as const, promptTokens: 100, cachedTokens: 40, completionTokens: 10, latencyMs: 45 };
    try {
      ctx.emit('llm/attempt', { ...base, botId: 'onebot-a', success: false, latencyMs: 95 });
      ctx.emit('llm/attempt', { ...base, botId: 'onebot-a', success: true, latencyMs: 45, ttftMs: 0 });
      ctx.emit('llm/usage', { ...usage, botId: 'onebot-a' });
      ctx.emit('llm/attempt', { ...base, botId: 'onebot-b', success: true, latencyMs: 10, ttftMs: 8 });
      ctx.emit('llm/usage', { ...usage, botId: 'onebot-b', promptTokens: 50 });
      ctx.emit('llm/usage', usage);
      ctx.emit('llm/attempt', { modelUid: 'failed-only', success: false, latencyMs: 50 });
      ctx.emit('bot/trace', { sessionId: base.sessionId, stages: [{ name: 'llm', note: 'timeout', ms: 12 }], droppedTools: 0 });
      for (const range of ['1h', '24h', '7d', '30d']) {
        const data = routes.get('GET /summary')!({ query: { range } }, {});
        expect(data).toMatchObject({
          totalCalls: 3, totalTokens: 280, attempts: 4, failures: 2, failureRate: 0.5, degradedRequests: 1,
          avgAttemptLatencyMs: 50, avgAttemptTtftMs: 4, firstSamples: 2, timedAttempts: 4, pricedCalls: 3,
        });
        expect(data.estimatedCost).toBeCloseTo(0.00056, 10);
        expect(data.byBot).toHaveLength(3);
        expect(data.byBot).toEqual(expect.arrayContaining([
          expect.objectContaining({ botId: 'onebot-a', calls: 1, attempts: 2, failures: 1, avgAttemptTtftMs: 0, avgAttemptLatencyMs: 70, estimatedCost: 0.00022 }),
          expect.objectContaining({ botId: 'onebot-b', totalTokens: 60, attempts: 1, failureRate: 0 }),
          expect.objectContaining({ botId: null, totalTokens: 110, attempts: 1, failureRate: 1, avgAttemptTtftMs: null }),
        ]));
        expect(data.byModel[1]).toMatchObject({ modelUid: 'failed-only', calls: 0, attempts: 1, estimatedCost: null });
        expect(data.hourly.reduce((sum: number, row: { failures: number }) => sum + row.failures, 0)).toBe(2);
      }
    } finally {
      await ctx.root.fiber.dispose();
    }
  });

  it('distinguishes free, partially priced and unknown charges and excludes missing timing samples', async () => {
    const { ctx, routes } = await createTestEnv({ modelPrices: {
      free: { input: 0, cached: 0, output: 0 }, partial: { input: 1, output: 2 },
      negative: { input: 2, cached: -1, output: 1 }, invalid: { input: '2', cached: 1, output: 1 },
    } });
    try {
      for (const modelUid of ['free', 'partial', 'negative', 'invalid', 'missing']) {
        ctx.emit('llm/usage', { modelUid, task: 'chat', sessionId: 's', promptTokens: 50, cachedTokens: 10, completionTokens: 5, latencyMs: 10 });
      }
      ctx.emit('llm/attempt', { modelUid: 'free', success: true, latencyMs: NaN, ttftMs: -1 });
      const data = routes.get('GET /summary')!({}, {});
      expect(data).toMatchObject({ estimatedCost: 0, pricedCalls: 1, unpricedCalls: 4, avgAttemptLatencyMs: null, avgAttemptTtftMs: null });
      expect(data.byModel.slice(1)).toEqual(Array.from({ length: 4 }, () => expect.objectContaining({ estimatedCost: null, price: null, failureRate: null })));
    } finally {
      await ctx.root.fiber.dispose();
    }
  });

  it('supports 30d and safely falls back for invalid range keys', async () => {
    const { ctx, db, routes } = await createTestEnv({ retentionDays: 30 });
    try {
      const currentBucket = Math.floor(Date.now() / 3_600_000) * 3_600_000;
      const insertUsage = db.prepare(
        `INSERT INTO usage_metrics (hour_bucket, model_uid, session_id, prompt_tokens, completion_tokens, calls)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      insertUsage.run(currentBucket, 'm-current', 's-current', 120, 30, 1);
      insertUsage.run(currentBucket - 14 * 86_400_000, 'm-old', 's-old', 900, 100, 2);

      const getSummary = routes.get('GET /summary')!;
      expect(getSummary({ query: { range: '7d' } }, {}).totalTokens).toBe(150);

      const summary = getSummary({ query: { range: '30d' } }, {});
      expect(summary).toMatchObject({ range: '30d', totalCalls: 3, totalTokens: 1150 });
      expect(summary.byModel.map((row: { modelUid: string }) => row.modelUid)).toEqual(['m-old', 'm-current']);

      for (const range of ['invalid', 'toString']) {
        const invalidRange = getSummary({ query: { range } }, {});
        expect(invalidRange).toMatchObject({ range: '24h', totalCalls: 1 });
      }
    } finally {
      await ctx.root.fiber.dispose();
    }
  });

  it('counts an exact rolling hour across an hour boundary without backfilling from hourly buckets', async () => {
    const { ctx, routes } = await createTestEnv({ enableTrace: false });
    const now = Date.parse('2026-12-06T11:20:00.000Z');
    const cutoff = now - 3_600_000;
    const clock = vi.spyOn(Date, 'now');
    try {
      const emit = (time: number, modelUid: string, promptTokens: number, degraded = false) => {
        clock.mockReturnValue(time);
        ctx.emit('llm/usage', {
          modelUid, task: 'chat', sessionId: modelUid, callerId: 'chat',
          promptTokens, cachedTokens: 5, completionTokens: 10, latencyMs: 200, ttftMs: 50,
        });
        ctx.emit('bot/trace', {
          sessionId: modelUid,
          stages: [{ name: 'llm', ms: 200, ...(degraded ? { note: 'upstream timeout' } : {}) }],
          droppedTools: 0,
        });
      };
      // Simulate a clock correction after a future-dated event was recorded.
      emit(now + 1, 'future', 600);
      emit(cutoff - 1, 'expired', 500, true);
      emit(cutoff, 'model-a', 20, true);
      emit(now, 'model-b', 40);
      ctx.emit('bot/trace', {
        sessionId: 'blocked', stages: [{ name: 'filter', ms: 1, note: 'blocked' }], droppedTools: 0,
      });
      clock.mockReturnValue(now);

      const getSummary = routes.get('GET /summary')!;
      const summary = getSummary({ query: { range: '1h' } }, {});
      expect(summary).toMatchObject({
        range: '1h', totalCalls: 2, totalRequests: 3, interceptedRequests: 1, degradedRequests: 1,
        zeroTokenRate: 0.3333, degradedRate: 0.3333, avgLatencyMs: 200, avgTtftMs: 50,
        promptTokens: 60, cachedTokens: 10, completionTokens: 20, totalTokens: 80,
        byModel: [
          expect.objectContaining({ modelUid: 'model-b', totalTokens: 50 }),
          expect.objectContaining({ modelUid: 'model-a', totalTokens: 30 }),
        ],
        byCaller: [expect.objectContaining({ callerId: 'chat', totalTokens: 80 })],
      });
      expect(summary.hourly).toHaveLength(24);
      expect(summary.trend).toHaveLength(12);
      expect(summary.trend[0]).toMatchObject({ start: cutoff, promptTokens: 20, cacheHitRate: 0.25 });
      expect(summary.trend[11]).toMatchObject({ promptTokens: 40, cacheHitRate: 0.125 });
      expect(getSummary({ query: { range: '24h' } }, {}).totalCalls).toBe(4);
      clock.mockReturnValue(now + 2);
      expect(getSummary({ query: { range: '1h' } }, {}).totalTokens).toBe(660);
    } finally {
      clock.mockRestore();
      await ctx.root.fiber.dispose();
    }
  });

  it('throws a safe summary error when the usage query fails', async () => {
    const { ctx, db, routes } = await createTestEnv();
    try {
      db.exec('DROP TABLE usage_metrics');
      expect(() => routes.get('GET /summary')!({ query: { range: '24h' } }, {}))
        .toThrow('统计数据读取失败，请查看服务端日志。');
    } finally {
      await ctx.root.fiber.dispose();
    }
  });

  it('exports standard plugin metadata and aggregates llm/usage into usage_metrics with range & retention', async () => {
    expect(extObservability.name).toBe('ext-observability');
    expect(extObservability.inject).toEqual({ required: ['pipeline', 'webui', 'storage'] });
    expect(extObservability.schema.fields.retentionDays?.default).toBe(7);

    const { ctx, db, routes } = await createTestEnv({ enableTrace: false, retentionDays: 7 });

    // Insert an expired row (10 days ago) and a 3-day-old row directly to test range & retention pruning
    const now = Date.now();
    const tenDaysAgoBucket = Math.floor((now - 10 * 86_400_000) / 3_600_000) * 3_600_000;
    const threeDaysAgoBucket = Math.floor((now - 3 * 86_400_000) / 3_600_000) * 3_600_000;
    const insertUsage = db.prepare(
      `INSERT INTO usage_metrics (hour_bucket, model_uid, session_id, prompt_tokens, cached_tokens, completion_tokens, latency_ms, calls)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertUsage.run(tenDaysAgoBucket, 'old:model', 'old:sess', 9999, 0, 999, 100, 1);
    insertUsage.run(threeDaysAgoBucket, 'ep1:deepseek-chat', 'onebot:group:1001', 400, 200, 100, 150, 1);

    ctx.emit('llm/usage', {
      modelUid: 'ep1:deepseek-chat',
      task: 'chat',
      sessionId: 'onebot:group:1001',
      callerId: 'chat',
      promptTokens: 1000,
      cachedTokens: 800,
      completionTokens: 200,
      latencyMs: 400,
      ttftMs: 80,
    });
    ctx.emit('llm/usage', {
      modelUid: 'ep1:deepseek-chat',
      task: 'chat',
      sessionId: 'onebot:group:1002',
      callerId: 'chat',
      promptTokens: 500,
      cachedTokens: 400,
      completionTokens: 100,
      latencyMs: 200,
      ttftMs: 120,
    });
    ctx.emit('llm/usage', {
      modelUid: 'ep2:gpt-4o-mini',
      task: 'judge',
      sessionId: 'onebot:group:1003',
      callerId: 'proactive',
      promptTokens: 200,
      cachedTokens: 0,
      completionTokens: 50,
      latencyMs: 120,
      ttftMs: 300,
    });

    // 2 gate-blocked 0-token traces and 3 llm traces
    ctx.emit('bot/trace', {
      sessionId: 'onebot:group:1001',
      stages: [{ name: 'observe', ms: 1 }, { name: 'filter', ms: 1, note: 'blocked:chat-gate' }],
      droppedTools: 4,
    });
    ctx.emit('bot/trace', {
      sessionId: 'onebot:group:1002',
      stages: [{ name: 'observe', ms: 1 }, { name: 'slash', ms: 2, note: 'sid' }],
      droppedTools: 4,
    });
    ctx.emit('bot/trace', {
      sessionId: 'onebot:group:1001',
      stages: [{ name: 'observe', ms: 1 }, { name: 'llm', ms: 400, note: 'toolTurns=0' }],
      droppedTools: 2,
    });

    const getSummary = routes.get('GET /summary')!;
    const summary = getSummary({ query: { range: '24h' } }, {});

    expect(summary.totalCalls).toBe(3);
    expect(summary.promptTokens).toBe(1700);
    expect(summary.cachedTokens).toBe(1200);
    expect(summary.completionTokens).toBe(350);
    expect(summary.totalTokens).toBe(2050);
    expect(summary.interceptedRequests).toBe(2);
    expect(summary.totalRequests).toBe(5);
    expect(summary.zeroTokenRate).toBeCloseTo(0.4, 4);
    expect(summary.cacheHitRate).toBeCloseTo(1200 / 1700, 3);
    expect(summary.byModel[0].modelUid).toBe('ep1:deepseek-chat');
    expect(summary.byModel[0]).toMatchObject({
      calls: 2,
      promptTokens: 1500,
      cachedTokens: 1200,
      completionTokens: 300,
      totalTokens: 1800,
    });
    expect(summary.bySession[0].sessionId).toBe('onebot:group:1001');
    const chatCaller = summary.byCaller.find((item: { callerId?: string }) => item.callerId === 'chat');
    expect(chatCaller).toMatchObject({ calls: 2, promptTokens: 1500, avgTtftMs: 100 });
    const proactiveCaller = summary.byCaller.find((item: { callerId?: string }) => item.callerId === 'proactive');
    expect(proactiveCaller).toMatchObject({ calls: 1, promptTokens: 200, avgTtftMs: 300 });
    expect(summary.avgTtftMs).toBe(167);

    // 7d summary includes the 3-day-old row (1700 + 400 = 2100 promptTokens), while 10-day-old row was pruned
    const summary7d = getSummary({ query: { range: '7d' } }, {});
    expect(summary7d.promptTokens).toBe(2100);
    expect(summary7d.totalCalls).toBe(4);
    const summary30d = getSummary({ query: { range: '30d' } }, {});
    expect(summary30d.promptTokens).toBe(2100);
  });

  it('registers adminOnly 0-Token /stats tool and outputs Top3 sessions & metrics', async () => {
    const { ctx, tools } = await createTestEnv();

    const statsTool = tools.get('obs_stats')?.spec;
    expect(statsTool).toBeDefined();
    expect(statsTool!.slashCommand).toBe('stats');
    expect(statsTool!.adminOnly).toBe(true);
    expect(statsTool!.slashOnly).toBe(true);

    for (const [sid, pTok, cTok] of [
      ['group:s1', 1000, 200],
      ['group:s2', 3000, 500],
      ['group:s3', 2000, 300],
      ['group:s4', 100, 20],
    ] as const) {
      ctx.emit('llm/usage', {
        modelUid: 'm1',
        task: 'chat',
        sessionId: sid,
        promptTokens: pTok,
        cachedTokens: pTok / 2,
        completionTokens: cTok,
        latencyMs: 100,
      });
    }

    const signal = new AbortController().signal;
    const event = { platform: 'onebot', chatType: 'group' as const, sessionId: 'group:s1', senderId: 'a', senderName: 'A',
      isAtBot: true, isReplyToBot: false, text: '/stats', reply: vi.fn() };
    expect(await statsTool!.execute({}, { signal, event })).toContain('仅限机器人管理员');
    const auth = vi.fn(() => true);
    ctx.provide('auth', { isAdmin: auth });
    expect(await statsTool!.execute({}, { signal })).toContain('仅限机器人管理员');
    auth.mockImplementationOnce(() => { throw new Error('auth unavailable'); });
    expect(await statsTool!.execute({}, { signal, event })).toContain('仅限机器人管理员');
    const out = await statsTool!.execute({}, { signal, event });
    expect(typeof out).toBe('string');
    expect(out).toContain('拦截率:');
    expect(out).toContain('总Token: 7120');
    expect(out).toContain('缓存节省比: 50.0%');
    expect(out).toContain('1. group:s2 (3500 tokens)');
    expect(out).toContain('2. group:s3 (2300 tokens)');
    expect(out).toContain('3. group:s1 (1200 tokens)');
    expect(out).not.toContain('group:s4');
    expect(out).not.toContain('运行提示');
    await ctx.root.fiber.dispose();
  });

  it('maintains 100-item ring buffer when enableTrace is toggled and generates resident tool recommendations', async () => {
    const { ctx, tools, routes } = await createTestEnv({ enableTrace: false });

    const dynamicTool: ToolSpec = {
      name: 'weather_query',
      triggers: ['天气'],
      resident: false,
      description: '查天气',
      parameters: { type: 'object', properties: {} },
      execute: vi.fn(async () => '晴'),
    };
    ctx.pipeline.registerTool(dynamicTool);

    // While trace is disabled, buffer stays empty
    ctx.emit('bot/trace', {
      sessionId: 's0',
      stages: [{ name: 'observe', ms: 1 }],
      droppedTools: 0,
    });
    const getTraces = routes.get('GET /traces')!;
    expect(getTraces({}, {}).traces).toHaveLength(0);

    // Enable trace via POST /trace-toggle
    const toggleTrace = routes.get('POST /trace-toggle')!;
    const toggleRes = toggleTrace({ body: { enabled: true } }, {});
    expect(toggleRes.enableTrace).toBe(true);

    // Emit 105 traces; first 4 mount dynamicTool via bot/prepare-context
    for (let i = 1; i <= 105; i++) {
      const sid = `sess_${i}`;
      if (i <= 4) {
        ctx.emit('bot/prepare-context', {
          event: { sessionId: sid } as any,
          decision: { decidedBy: { model: 'rule-1' } },
          contextSlots: { iris: `memory_${i}` },
          tools: [dynamicTool],
          history: [],
        });
      }
      ctx.emit('bot/trace', {
        sessionId: sid,
        stages: [{ name: 'observe', ms: 1 }, { name: 'llm', ms: 50 }],
        droppedTools: 1,
        usage: {
          modelUid: 'm1',
          task: 'chat',
          sessionId: sid,
          promptTokens: 600,
          cachedTokens: 200,
          completionTokens: 50,
          latencyMs: 50,
        },
      });
    }

    const traceData = getTraces({}, {});
    expect(traceData.traces).toHaveLength(100);
    expect(traceData.traces[0].sessionId).toBe('sess_105');
    expect(traceData.traces[99].sessionId).toBe('sess_6');

    // Verify tool mounting suggestion (mounted 4 times, uncached 4 * 400 = 1600)
    const sug = traceData.toolSuggestions.find((t: any) => t.name === 'weather_query');
    expect(sug).toBeDefined();
    expect(sug.mountCount).toBe(4);
    expect(sug.uncachedTokens).toBe(1600);
    expect(sug.recommendResident).toBe(true);

    // One-click apply resident policy
    toggleTrace({ body: { applyResident: 'weather_query' } }, {});
    expect(tools.get('weather_query')?.policy?.resident).toBe(true);
  });
});

describe('ext-observability persistence', () => {
  it('rejects v6 without changing its version, hourly rows, recent rows or schema', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-obs-v6-'));
    const dbPath = path.join(dir, 'obs.db');
    try {
      const ctx = new Context();
      await ctx.plugin(storageSqlite, { dataDir: dir, dbPath });
      const { db } = ctx.storage;
      const old = `model_uid TEXT, session_id TEXT, caller_id TEXT, prompt_tokens INTEGER,
        cached_tokens INTEGER, completion_tokens INTEGER, latency_ms INTEGER, ttft_ms INTEGER, ttft_calls INTEGER`;
      db.exec(`CREATE TABLE usage_metrics (hour_bucket INTEGER, ${old}, calls INTEGER,
        PRIMARY KEY(hour_bucket, model_uid, session_id, caller_id)); CREATE TABLE obs_recent_usage (ts INTEGER, ${old})`);
      const values = "'m', 'onebot-a:group:1', 'chat', 100, 0, 0, 60, 0, 0";
      db.prepare(`INSERT INTO usage_metrics VALUES (?, ${values}, 1)`).run(Math.floor(Date.now() / 3_600_000) * 3_600_000);
      db.prepare(`INSERT INTO obs_recent_usage VALUES (?, ${values})`).run(Date.now());
      ctx.storage.setMeta('schema_ver:ext-observability', '6');
      const snapshot = (connection: typeof db) => ({
        version: connection.prepare("SELECT value FROM meta WHERE key='schema_ver:ext-observability'").get(),
        schema: connection.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all(),
        hourly: connection.prepare('SELECT * FROM usage_metrics').all(),
        recent: connection.prepare('SELECT * FROM obs_recent_usage').all(),
      });
      await ctx.root.fiber.dispose();
      // 存储服务正常关闭时会 optimize；关闭造库连接之后才是待验证的旧库。
      const original = openCompatDatabase(dbPath);
      const before = snapshot(original.db);
      original.db.close();
      const bytes = fs.readFileSync(dbPath);
      await expect(createTestEnv({}, dbPath)).rejects.toThrow(/ext-observability/);
      expect(fs.readFileSync(dbPath).equals(bytes)).toBe(true);
      const reopened = openCompatDatabase(dbPath);
      try {
        expect(snapshot(reopened.db)).toEqual(before);
      } finally {
        reopened.db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reopens v7 without inventing past observations or freezing old prices', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-obs-v7-'));
    const dbPath = path.join(dir, 'obs.db');
    try {
      const seed = await createTestEnv({}, dbPath);
      try {
        expect(seed.ctx.storage.getMeta('schema_ver:ext-observability')).toBe('7');
        seed.ctx.emit('llm/usage', { task: 'chat', modelUid: 'm', sessionId: 'onebot-a:group:1', callerId: 'chat',
          promptTokens: 100, cachedTokens: 0, completionTokens: 0, latencyMs: 60 });
      } finally {
        await seed.ctx.root.fiber.dispose();
      }
      for (const input of [1, 2]) {
        const env = await createTestEnv({ modelPrices: { m: { input, cached: 0, output: 0 } } }, dbPath);
        try {
          for (const range of ['1h', '24h']) {
            const data = env.routes.get('GET /summary')!({ query: { range } }, {});
            expect(data).toMatchObject({ totalCalls: 1, totalTokens: 100, estimatedCost: input / 10000,
              byBot: [{ botId: null, attempts: 0, failureRate: null, avgAttemptLatencyMs: null, avgAttemptTtftMs: null }] });
          }
        } finally {
          await env.ctx.root.fiber.dispose();
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reduces the actual SQLite DB + WAL footprint at startup, not just payload length', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-obs-footprint-'));
    const dbPath = path.join(dir, 'obs.db');
    const seed = await createTestEnv({ enableTrace: false }, dbPath);
    try {
      seed.db.exec('PRAGMA journal_mode=WAL');
      seed.db.exec('PRAGMA wal_autocheckpoint=0');
      const insert = seed.db.prepare('INSERT INTO obs_traces (seq, ts, payload) VALUES (?, ?, ?)');
      for (let seq = 1; seq <= 4; seq += 1) {
        insert.run(seq, Date.now() + seq, JSON.stringify({
          id: seq,
          sessionId: `session-${seq}`,
          padding: 'x'.repeat(400 * 1024),
        }));
      }
      seed.db.prepare(
        `INSERT INTO usage_metrics
          (hour_bucket, model_uid, session_id, prompt_tokens, cached_tokens, completion_tokens, latency_ms, calls)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(Date.now(), 'kept-model', 'kept-session', 10, 0, 2, 1, 1);

      const size = (): number => {
        let total = 0;
        for (const suffix of ['', '-wal']) {
          try { total += fs.statSync(`${dbPath}${suffix}`).size; } catch { /* absent */ }
        }
        return total;
      };
      const before = size();
      expect(before).toBeGreaterThan(1024 * 1024);

      const env = await createTestEnv({ enableTrace: false, traceDbMaxMb: 1 }, dbPath);
      try {
        const after = size();
        expect(after).toBeLessThan(before);
        expect(after).toBeLessThanOrEqual(1024 * 1024);
        const seqs = (env.db.prepare('SELECT seq FROM obs_traces ORDER BY seq').all() as Array<{ seq: number }>)
          .map((row) => row.seq);
        expect(seqs).toContain(4);
        expect(seqs.length).toBeLessThan(4);
        const usage = env.db.prepare('SELECT COUNT(*) AS count FROM usage_metrics').get() as { count: number };
        expect(usage.count).toBe(1);
      } finally {
        await env.ctx.root.fiber.dispose();
      }
    } finally {
      await seed.ctx.root.fiber.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prunes usage metrics at startup with the default 7-day retention', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-obs-retention-'));
    const dbPath = path.join(dir, 'obs.db');
    const seed = await createTestEnv({ enableTrace: false }, dbPath);
    try {
      const now = Date.now();
      const bucket = (daysAgo: number): number =>
        Math.floor((now - daysAgo * 86_400_000) / 3_600_000) * 3_600_000;
      const insert = seed.db.prepare(
        `INSERT INTO usage_metrics
          (hour_bucket, model_uid, session_id, prompt_tokens, cached_tokens, completion_tokens, latency_ms, calls)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insert.run(bucket(8), 'expired', 'expired', 100, 0, 10, 1, 1);
      insert.run(bucket(6), 'kept', 'kept', 100, 0, 10, 1, 1);
    } finally {
      await seed.ctx.root.fiber.dispose();
    }
    try {
      const env = await createTestEnv({ enableTrace: false }, dbPath);
      try {
        const models = (env.db.prepare('SELECT model_uid FROM usage_metrics ORDER BY model_uid').all() as Array<{ model_uid: string }>)
          .map((row) => row.model_uid);
        expect(models).toContain('kept');
        expect(models).not.toContain('expired');
      } finally {
        await env.ctx.root.fiber.dispose();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('trims the oldest obs_traces payloads at startup to honor traceDbMaxMb', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-obs-max-'));
    const dbPath = path.join(dir, 'obs.db');
    try {
      const seed = await createTestEnv({ enableTrace: false }, dbPath);
      const insert = seed.db.prepare('INSERT INTO obs_traces (seq, ts, payload) VALUES (?, ?, ?)');
      for (let seq = 1; seq <= 4; seq += 1) {
        insert.run(seq, Date.now() + seq, JSON.stringify({
          id: seq,
          sessionId: `session-${seq}`,
          padding: 'x'.repeat(400 * 1024),
        }));
      }
      seed.db.prepare(
        `INSERT INTO usage_metrics
          (hour_bucket, model_uid, session_id, prompt_tokens, cached_tokens, completion_tokens, latency_ms, calls)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(Math.floor(Date.now() / 3_600_000) * 3_600_000, 'model', 'session', 1, 0, 1, 1, 1);
      await seed.ctx.root.fiber.dispose();

      const env = await createTestEnv({ enableTrace: false, traceDbMaxMb: 1 }, dbPath);
      try {
        const seqs = (env.db.prepare('SELECT seq FROM obs_traces ORDER BY seq').all() as Array<{ seq: number }>)
          .map((row) => row.seq);
        expect(seqs).toContain(4);
        expect(seqs).not.toContain(1);
        expect(seqs.length).toBeLessThan(4);
        const usage = env.db.prepare('SELECT COUNT(*) AS count FROM usage_metrics').get() as { count: number };
        expect(usage.count).toBe(1);
      } finally {
        await env.ctx.root.fiber.dispose();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates the current caller and TTFT usage schema', async () => {
    const env = await createTestEnv({ enableTrace: false });
    const columns = env.db.prepare('PRAGMA table_info(usage_metrics)').all();
    expect(columns).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'caller_id', pk: 4 }),
      expect.objectContaining({ name: 'bot_id', pk: 5 }),
      expect.objectContaining({ name: 'attempts', dflt_value: '0' }),
      expect.objectContaining({ name: 'first_samples', dflt_value: '0' }),
      expect.objectContaining({ name: 'ttft_ms', dflt_value: '0' }),
      expect.objectContaining({ name: 'ttft_calls', dflt_value: '0' }),
    ]));
    await env.ctx.root.fiber.dispose();
  });

  it('keeps interception counters and the trace ring across a restart (no rate cliff)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-obs-'));
    const dbPath = path.join(dir, 'obs.db');
    try {
      const env1 = await createTestEnv({ enableTrace: true, retentionDays: 30 }, dbPath);
      for (let i = 0; i < 3; i++) {
        env1.ctx.emit('bot/trace', {
          sessionId: `gated-${i}`,
          stages: [{ name: 'observe', ms: 1 }, { name: 'filter', ms: 1, note: 'blocked:chat-gate' }],
          droppedTools: 1,
        });
      }
      env1.ctx.emit('bot/trace', {
        sessionId: 'llm-1',
        stages: [{ name: 'observe', ms: 1 }, { name: 'llm', ms: 30 }],
        droppedTools: 1,
      });
      env1.ctx.emit('llm/usage', {
        modelUid: 'restart-model', task: 'chat', sessionId: 'llm-1',
        promptTokens: 100, cachedTokens: 40, completionTokens: 20, latencyMs: 30,
      });
      const sum1 = env1.routes.get('GET /summary')!({ query: { range: '24h' } }, {});
      expect(sum1.interceptedRequests).toBe(3);
      expect(sum1.totalRequests).toBe(4);
      expect(sum1.zeroTokenRate).toBeCloseTo(0.75, 4);
      expect(env1.routes.get('GET /traces')!({}, {}).traces).toHaveLength(4);
      await env1.ctx.root.fiber.dispose();

      // 重启：新进程/新插件实例，共享同一 SQLite 文件
      const env2 = await createTestEnv({ enableTrace: true, retentionDays: 30 }, dbPath);
      try {
        const sum2 = env2.routes.get('GET /summary')!({ query: { range: '24h' } }, {});
        expect(sum2.interceptedRequests).toBe(3);
        expect(sum2.totalRequests).toBe(4);
        expect(sum2.zeroTokenRate).toBeCloseTo(0.75, 4);
        const recent = env2.routes.get('GET /summary')!({ query: { range: '1h' } }, {});
        expect(recent).toMatchObject({ range: '1h', interceptedRequests: 3, totalRequests: 4, totalTokens: 120 });
        const traces = env2.routes.get('GET /traces')!({}, {}).traces;
        expect(traces).toHaveLength(4);
        expect(traces[0].sessionId).toBe('llm-1'); // GET /traces 按最新在前
        expect(traces[0].zeroToken).toBe(false);
        expect(traces[3].sessionId).toBe('gated-0');
      } finally {
        await env2.ctx.root.fiber.dispose();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists toolStats/toolSuggestions across a restart (mount counts do not reset)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-obs-tools-'));
    const dbPath = path.join(dir, 'obs.db');
    const dynamicTool: ToolSpec = {
      name: 'weather_query',
      triggers: ['天气'],
      resident: false,
      description: '查天气',
      parameters: { type: 'object', properties: {} },
      execute: vi.fn(async () => '晴'),
    };
    try {
      const env1 = await createTestEnv({ enableTrace: false, retentionDays: 30 }, dbPath);
      env1.ctx.pipeline.registerTool(dynamicTool);
      env1.ctx.emit('bot/prepare-context', {
        event: { sessionId: 's1' } as any,
        decision: { decidedBy: {} },
        contextSlots: {},
        tools: [dynamicTool],
        history: [],
      });
      env1.ctx.emit('bot/trace', {
        sessionId: 's1',
        stages: [{ name: 'llm', ms: 20 }],
        droppedTools: 0,
        usage: { modelUid: 'm1', task: 'chat', sessionId: 's1', promptTokens: 600, cachedTokens: 200, completionTokens: 20, latencyMs: 20 },
      });
      const sug1 = env1.routes.get('GET /traces')!({}, {}).toolSuggestions.find((t: any) => t.name === 'weather_query');
      expect(sug1).toMatchObject({ mountCount: 1, uncachedTokens: 400 });
      await env1.ctx.root.fiber.dispose();

      // 重启：toolStats 从 obs_tool_stats 回灌，不能归零（否则"建议常驻"要重新攒 3 次）
      const env2 = await createTestEnv({ enableTrace: false, retentionDays: 30 }, dbPath);
      try {
        const sug2 = env2.routes.get('GET /traces')!({}, {}).toolSuggestions.find((t: any) => t.name === 'weather_query');
        expect(sug2).toMatchObject({ mountCount: 1, uncachedTokens: 400, recommendResident: false });
        expect(env2.routes.get('GET /traces')!({}, {}).traces).toHaveLength(0); // trace 开关关闭时不回放轨迹
      } finally {
        await env2.ctx.root.fiber.dispose();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('returns 24 hourly buckets and a divide-by-zero-safe degraded rate', async () => {
    const { ctx, routes } = await createTestEnv({ enableTrace: false });
    const summaryRoute = routes.get('GET /summary')!;
    const empty = summaryRoute({ query: { range: '24h' } }, {});
    expect(empty.hourly).toHaveLength(24);
    expect(empty.hourly.every((row: any) => row.calls === 0 && row.promptTokens === 0)).toBe(true);
    expect(empty.degradedRate).toBe(0);
    expect(Number.isFinite(empty.degradedRate)).toBe(true);

    ctx.emit('llm/usage', {
      modelUid: 'm-hourly', task: 'chat', sessionId: 's-hourly',
      promptTokens: 100, cachedTokens: 40, completionTokens: 20, latencyMs: 10,
    });
    ctx.emit('bot/trace', {
      sessionId: 's-hourly',
      stages: [{ name: 'llm', ms: 10, note: 'upstream timeout' }],
      droppedTools: 0,
    });
    const summary = summaryRoute({ query: { range: '24h' } }, {});
    expect(summary.hourly).toHaveLength(24);
    expect(summary.hourly.reduce((sum: number, row: any) => sum + row.calls, 0)).toBe(1);
    expect(summary.degradedRate).toBeGreaterThan(0);
    expect(summary.degradedRequests).toBe(1);
  });

});

describe('ext-observability v2.1.6 脱敏、口径与筛选', () => {
  it('trace 关闭时不做大块 contextSlots 采集；开启后仍只落脱敏/截断结果', async () => {
    const { ctx, routes } = await createTestEnv({ enableTrace: false });
    const spec: ToolSpec = {
      name: 'lookup_weather', triggers: ['天气'], resident: false, scope: 'all',
      description: '天气', parameters: { type: 'object', properties: {} }, execute: async () => '晴',
    };
    ctx.pipeline.registerTool(spec);
    ctx.emit('bot/prepare-context', {
      event: { sessionId: 's1' } as any,
      decision: { decidedBy: {} },
      contextSlots: { token: 'super-secret', prompt: 'x'.repeat(500), normal: 'ok' },
      tools: [spec],
      history: [],
    } as any);
    // 开启后再发 trace：关闭时捕获的 slots 必须为空，不能回填原文。
    routes.get('POST /trace-toggle')!({ body: { enabled: true } }, {});
    ctx.emit('bot/trace', {
      sessionId: 's1', stages: [{ name: 'llm', ms: 10 }], droppedTools: 0,
      usage: { modelUid: 'm1', task: 'chat', sessionId: 's1', promptTokens: 100, cachedTokens: 20, completionTokens: 5, latencyMs: 10 },
    });
    const result = routes.get('GET /traces')!({ query: {} }, {}) as any;
    expect(result.traces[0].contextSlots).toEqual({});
  });

  it('contextSlots 敏感键脱敏、单槽截断 300 字；多工具 token 均摊', async () => {
    const { ctx, routes } = await createTestEnv({ enableTrace: true });
    const a: ToolSpec = { name: 'tool_a', triggers: ['甲'], resident: false, scope: 'all', description: 'a', parameters: { type: 'object', properties: {} }, execute: async () => 'a' };
    const b: ToolSpec = { name: 'tool_b', triggers: ['乙'], resident: false, scope: 'all', description: 'b', parameters: { type: 'object', properties: {} }, execute: async () => 'b' };
    ctx.pipeline.registerTool(a);
    ctx.pipeline.registerTool(b);
    ctx.emit('bot/prepare-context', {
      event: { sessionId: 's2' } as any,
      decision: { decidedBy: {} },
      contextSlots: { authorization: 'Bearer secret', prompt: 'y'.repeat(500), normal: 'ok' },
      tools: [a, b],
      history: [],
    } as any);
    ctx.emit('bot/trace', {
      sessionId: 's2', stages: [{ name: 'llm', ms: 10 }], droppedTools: 0,
      usage: { modelUid: 'm1', task: 'chat', sessionId: 's2', promptTokens: 600, cachedTokens: 200, completionTokens: 5, latencyMs: 10 },
    });
    const result = routes.get('GET /traces')!({ query: {} }, {}) as any;
    expect(result.traces[0].contextSlots.authorization).toBe('[REDACTED]');
    expect(String(result.traces[0].contextSlots.prompt)).toHaveLength(301);
    const suggestions = result.toolSuggestions.filter((item: any) => ['tool_a', 'tool_b'].includes(item.name));
    expect(suggestions).toHaveLength(2);
    expect(suggestions.every((item: any) => item.uncachedTokens === 200)).toBe(true);
  });

  it('GET /traces 按 sessionId/model 过滤', async () => {
    const { ctx, routes } = await createTestEnv({ enableTrace: true });
    for (const [session, model] of [['s-a', 'm-a'], ['s-b', 'm-b']] as const) {
      ctx.emit('bot/trace', {
        sessionId: session, stages: [{ name: 'llm', ms: 5 }], droppedTools: 0,
        usage: { modelUid: model, task: 'chat', sessionId: session, promptTokens: 10, cachedTokens: 0, completionTokens: 1, latencyMs: 5 },
      });
    }
    const bySession = routes.get('GET /traces')!({ query: { sessionId: 's-a' } }, {}) as any;
    expect(bySession.traces).toHaveLength(1);
    expect(bySession.traces[0].sessionId).toBe('s-a');
    const byModel = routes.get('GET /traces')!({ query: { model: 'm-b' } }, {}) as any;
    expect(byModel.traces).toHaveLength(1);
    expect(byModel.traces[0].usage.modelUid).toBe('m-b');
  });
});

describe('ext-observability 状态持久化', () => {
  it('rejects unreadable or malformed state without creating tables or replacing the file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-obs-invalid-'));
    const dbPath = path.join(dir, 'obs.db');
    const state = path.join(dir, 'plugin-data', 'ext-observability', 'state.json');
    try {
      fs.mkdirSync(path.dirname(state), { recursive: true });
      for (const raw of ['{', 'null', '{}', '{"enableTrace":"true"}', '{"enableTrace":true,"extra":1}']) {
        fs.writeFileSync(state, raw);
        await expect(createTestEnv({ enableTrace: true }, dbPath)).rejects.toThrow(/state\.json/);
        expect(fs.readFileSync(state, 'utf8')).toBe(raw);
      }
      const { db } = openCompatDatabase(dbPath);
      try {
        expect(db.prepare("SELECT name FROM sqlite_master WHERE name='usage_metrics' OR name GLOB 'obs_*'").all()).toEqual([]);
        expect(db.prepare("SELECT value FROM meta WHERE key='schema_ver:ext-observability'").get()).toBeUndefined();
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('traceEnabled 切换后写入 state.json，重启保持', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-obs-state-'));
    try {
      const first = await createTestEnv({ enableTrace: false, __dataDir: dir });
      first.routes.get('POST /trace-toggle')!({ body: { enabled: true } }, {});
      expect(fs.existsSync(path.join(dir, 'plugin-data', 'ext-observability', 'state.json'))).toBe(true);
      await first.ctx.root.fiber.dispose();

      const second = await createTestEnv({ enableTrace: false, __dataDir: dir });
      const listed = second.routes.get('GET /traces')!({ query: {} }, {}) as any;
      expect(listed.enableTrace).toBe(true);
      await second.ctx.root.fiber.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
