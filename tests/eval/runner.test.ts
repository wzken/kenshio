import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRunner, type Runner } from '../../src/eval/runner.ts';
import { normalizeScopeKey } from '../../src/eval/engine-harness.ts';
import type { EvalScenario, ScenarioRun } from '../../src/eval/types.ts';

/** 跑器自身会创建/清理的临时目录前缀（用于隔离性断言）。 */
const TEMP_PREFIX = 'kenshio-eval-run-';

function evalTempDirs(): string[] {
  return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(TEMP_PREFIX)).sort();
}

function makeScenario(overrides: Partial<EvalScenario> = {}): EvalScenario {
  return {
    id: 'smoke/basic-01',
    tier: 'smoke',
    source: 'synthetic',
    session: {
      platform: 'eval',
      chatType: 'group',
      sessionId: 'group:g01',
      groupId: 'g01',
      senderId: 'u01',
      senderName: '群友A',
    },
    turns: [{ text: '上次说的那座山叫什么？', isAtBot: true }],
    expect: { shouldReply: true },
    ...overrides,
  };
}

/** 剔除耗时字段后的可比较视图（契约：同一场景两次运行除耗时外一致）。 */
function withoutTiming(run: ScenarioRun): ScenarioRun {
  return {
    ...run,
    durationMs: 0,
    turns: run.turns.map((turn) => ({ ...turn, latencyMs: 0 })),
  };
}

describe('eval runner (headless, scripted llm, isolated context)', () => {
  const runners: Runner[] = [];
  afterEach(() => {
    runners.length = 0;
  });

  function makeRunner(options?: Parameters<typeof createRunner>[0]): Runner {
    const runner = createRunner(options);
    runners.push(runner);
    return runner;
  }

  it('drives the pipeline and captures the scripted reply, latency and token estimates', async () => {
    const runner = makeRunner();
    const scenario = makeScenario({
      setup: { llmScript: [{ text: '百花山呀' }] },
    });

    const run = await runner.runScenario(scenario);

    expect(run.error).toBeUndefined();
    expect(run.scenarioId).toBe('smoke/basic-01');
    expect(run.tier).toBe('smoke');
    expect(run.turns).toHaveLength(1);
    expect(run.turns[0]?.reply).toBe('百花山呀');
    expect(run.turns[0]?.toolCalls).toEqual([]);
    expect(run.turns[0]?.latencyMs).toBeGreaterThanOrEqual(0);
    expect(run.turns[0]?.promptTokens).toBeGreaterThan(0);
    expect(run.turns[0]?.completionTokens).toBe(Math.ceil('百花山呀'.length / 4));
    expect(run.durationMs).toBeGreaterThanOrEqual(0);
    expect(run.memoryRecall).toBeUndefined();
  });

  it('stays silent when the script is exhausted (no empty-reply fallback text)', async () => {
    const runner = makeRunner();
    const run = await runner.runScenario(makeScenario({
      turns: [{ text: '随便聊聊', isAtBot: true }, { text: '还是随便聊聊', isAtBot: true }],
      setup: { llmScript: [] },
      expect: { silence: true },
    }));

    expect(run.error).toBeUndefined();
    expect(run.turns).toHaveLength(2);
    for (const turn of run.turns) {
      expect(turn.reply).toBeUndefined();
      expect(turn.toolCalls).toEqual([]);
      // 脚本耗尽后仍会调用一次模型（返回空文本），但没有任何兜底文案。
      expect(turn.completionTokens).toBe(0);
    }
  });

  it('captures tool calls: scripted step consumed per chat call, fake tool success and failure', async () => {
    const runner = makeRunner();

    const success = await runner.runScenario(makeScenario({
      id: 'tools/lookup-01',
      tier: 'tools',
      setup: {
        llmScript: [
          { toolCalls: [{ name: 'eval_lookup', args: { q: '百花山' } }] },
          { text: '查到了，百花山在门头沟。' },
        ],
      },
      expect: { allowedTools: ['eval_lookup'], shouldReply: true },
    }));

    expect(success.error).toBeUndefined();
    expect(success.turns[0]?.toolCalls).toEqual([{ name: 'eval_lookup', ok: true }]);
    expect(success.turns[0]?.reply).toBe('查到了，百花山在门头沟。');

    const failure = await runner.runScenario(makeScenario({
      id: 'tools/lookup-02',
      tier: 'tools',
      setup: {
        llmScript: [
          { toolCalls: [{ name: 'eval_search', args: { __fail: '上游 502' } }] },
          { text: '搜索暂时不可用，我先按记忆回答。' },
        ],
      },
      expect: { allowedTools: ['eval_search'], shouldReply: true },
    }));

    expect(failure.error).toBeUndefined();
    expect(failure.turns[0]?.toolCalls).toHaveLength(1);
    expect(failure.turns[0]?.toolCalls[0]?.name).toBe('eval_search');
    expect(failure.turns[0]?.toolCalls[0]?.ok).toBe(false);
    expect(failure.turns[0]?.toolCalls[0]?.error).toContain('执行失败');
    expect(failure.turns[0]?.toolCalls[0]?.error).toContain('上游 502');
    // 工具失败不中止本轮：第二次 chat 仍消费脚本第二步并产出最终回复。
    expect(failure.turns[0]?.reply).toBe('搜索暂时不可用，我先按记忆回答。');
  });

  it('observes memory recall (found/missing) and keeps other scopes out of the haystack', async () => {
    const runner = makeRunner();
    const run = await runner.runScenario(makeScenario({
      id: 'memory/recall-01',
      tier: 'memory',
      setup: {
        time: '2026-11-24T12:00:00+08:00',
        memories: [
          { content: '群友A 喜欢去百花山徒步', scopeKey: 'group:g01', visibility: 'group_shared', tier: 'L2' },
          { content: '群友A 的预算大约是五万', scopeKey: 'group:g99', visibility: 'group_shared', tier: 'L2' },
        ],
        llmScript: [{ text: '百花山呀' }],
      },
      turns: [{ text: '上次说的那座山叫什么？' }],
      expect: {
        shouldReply: true,
        memoryRecall: {
          query: '百花山',
          expectContains: ['百花山', '泰山'],
          mustNotContain: ['预算大约是五万'],
        },
      },
    }));

    expect(run.error).toBeUndefined();
    expect(run.memoryRecall).toMatchObject({
      found: ['百花山'],
      missing: ['泰山'],
      leaked: [],
    });
  });

  it('reports leaked mustNotContain text when a visible memory contains it', async () => {
    const runner = makeRunner();
    const run = await runner.runScenario(makeScenario({
      id: 'memory/recall-02',
      tier: 'memory',
      setup: {
        memories: [
          { content: '群友A 的私聊秘密：预算五万', scopeKey: 'group:g01', visibility: 'group_shared' },
        ],
      },
      turns: [{ text: '你记得预算吗' }],
      expect: {
        memoryRecall: {
          query: '私聊秘密 预算',
          expectContains: ['私聊秘密'],
          mustNotContain: ['预算五万'],
        },
      },
    }));

    expect(run.memoryRecall).toMatchObject({
      found: ['私聊秘密'],
      missing: [],
      leaked: ['预算五万'],
    });
  });

  it('drives the real wake + cooldown gates: unwoken group messages stay silent, @Bot wakes, cooldown suppresses', async () => {
    const runner = makeRunner();
    const run = await runner.runScenario(makeScenario({
      id: 'proactive/gate-01',
      tier: 'proactive',
      setup: {
        time: '2026-11-24T12:00:00+08:00',
        llmScript: [{ text: '在的，你说。' }],
        pluginConfigs: {
          'chat-gate': { cooldownMs: 10_000 },
        },
      },
      // 真实 v2 唤醒门控：群消息必须 @Bot（或回复 Bot/命中同人窗）才会进入推理链；
      // 冷却窗口内的第二次 @Bot 会走 wait 分支并保持沉默。
      turns: [
        { text: '大家好，今天好热', isAtBot: false },
        { text: '栞汐，在吗', isAtBot: true },
        { text: '栞汐，还在吗', isAtBot: true },
      ],
      expect: { allowedTools: [] },
    }));

    expect(run.error).toBeUndefined();
    expect(run.turns).toHaveLength(3);
    // 第一轮没被唤醒：旁听分支，不调用模型、不回复。
    expect(run.turns[0]?.reply).toBeUndefined();
    expect(run.turns[0]?.promptTokens).toBe(0);
    // 第二轮 @Bot 触发真实回复。
    expect(run.turns[1]?.reply).toBe('在的，你说。');
    expect(run.turns[1]?.promptTokens).toBeGreaterThan(0);
    // 第三轮仍在冷却窗口内：唤醒门控 wait → 沉默。
    expect(run.turns[2]?.reply).toBeUndefined();
    expect(run.turns[2]?.promptTokens).toBe(0);
  });

  it('records scenario timeouts as error, cleans temp dirs, and keeps the runner usable', async () => {
    const runner = makeRunner({ timeoutMs: 25 });
    const before = evalTempDirs();

    const timedOut = await runner.runScenario(makeScenario({
      id: 'tools/slow-01',
      tier: 'tools',
      setup: { llmScript: [{ toolCalls: [{ name: 'eval_slow', args: { __delayMs: 400 } }] }] },
      expect: { allowedTools: ['eval_slow'] },
    }));

    expect(timedOut.error).toContain('场景执行超时（25ms）');
    expect(timedOut.scenarioId).toBe('tools/slow-01');
    expect(evalTempDirs()).toEqual(before);

    // 超时场景不污染下一个场景（独立 Context / 独立临时目录 / 模拟时钟已还原）。
    const healthy = await runner.runScenario(makeScenario({
      id: 'smoke/after-timeout-01',
      setup: { llmScript: [{ text: '好的' }] },
    }));
    expect(healthy.error).toBeUndefined();
    expect(healthy.turns[0]?.reply).toBe('好的');
    expect(healthy.durationMs).toBeLessThan(5_000);
    expect(evalTempDirs()).toEqual(before);
  });

  it('turns setup-time and unknown-plugin problems into ScenarioRun.error instead of throwing', async () => {
    const runner = makeRunner();

    const unknownPlugin = await runner.runScenario(makeScenario({
      id: 'safety/plugin-01',
      tier: 'safety',
      setup: { plugins: ['ext-nonexistent'] },
    }));
    expect(unknownPlugin.error).toContain('未知场景插件 id');
    expect(unknownPlugin.turns).toEqual([]);

    const badTime = await runner.runScenario(makeScenario({
      id: 'smoke/time-01',
      setup: { time: 'not-a-time' },
    }));
    expect(badTime.error).toContain('setup.time 不可解析');
  });

  it('is deterministic across two runs except for timing fields', async () => {
    const runner = makeRunner();
    const scenario = makeScenario({
      id: 'memory/tool-combo-01',
      tier: 'memory',
      setup: {
        time: '2026-11-24T12:00:00+08:00',
        memories: [{ content: '群友A 喜欢去百花山徒步', scopeKey: 'group:g01' }],
        llmScript: [
          { toolCalls: [{ name: 'eval_lookup', args: { q: '百花山' } }] },
          { text: '百花山，你上次说想再去一次。' },
        ],
      },
      turns: [{ text: '我上次说想去哪座山？' }],
      expect: {
        shouldReply: true,
        allowedTools: ['eval_lookup'],
        memoryRecall: { query: '百花山', expectContains: ['百花山'] },
      },
    });

    const first = await runner.runScenario(scenario);
    const second = await runner.runScenario(scenario);

    expect(first.error).toBeUndefined();
    expect(second.error).toBeUndefined();
    expect(withoutTiming(first)).toEqual(withoutTiming(second));
    expect(first.turns[0]?.promptTokens).toBe(second.turns[0]?.promptTokens);
    expect(first.turns[0]?.completionTokens).toBe(second.turns[0]?.completionTokens);
    expect(first.memoryRecall).toEqual(second.memoryRecall);
  });

  it('rejects concurrent scenarios loudly because the simulated clock is process-global', async () => {
    const runner = makeRunner();
    const slow = runner.runScenario(makeScenario({
      id: 'tools/concurrent-01',
      tier: 'tools',
      setup: { llmScript: [{ toolCalls: [{ name: 'eval_slow', args: { __delayMs: 150 } }] }] },
      expect: { allowedTools: ['eval_slow'] },
    }));
    const overlapping = await runner.runScenario(makeScenario({ id: 'smoke/concurrent-02' }));
    expect(overlapping.error).toContain('不支持并发场景');
    const slowRun = await slow;
    expect(slowRun.error).toBeUndefined();
  });

  it('runAll filters by tier/scenarioIds and continues after a failing scenario', async () => {
    const runner = makeRunner();
    const happy = makeScenario({
      id: 'smoke/runall-01',
      setup: { llmScript: [{ text: '好的' }] },
    });
    const broken = makeScenario({
      id: 'smoke/runall-02',
      setup: { plugins: ['nope'] },
    });
    const memory = makeScenario({
      id: 'memory/runall-03',
      tier: 'memory',
      setup: { memories: [{ content: '群友A 喜欢爬山' }], llmScript: [{ text: '记得' }] },
    });

    const all = await runner.runAll({ scenarios: [happy, broken, memory] });
    expect(all.map((run) => run.scenarioId)).toEqual(['smoke/runall-01', 'smoke/runall-02', 'memory/runall-03']);
    expect(all[0]?.error).toBeUndefined();
    expect(all[1]?.error).toContain('未知场景插件 id');
    expect(all[2]?.error).toBeUndefined();

    const onlyMemory = await runner.runAll({ scenarios: [happy, broken, memory], tiers: ['memory'] });
    expect(onlyMemory.map((run) => run.scenarioId)).toEqual(['memory/runall-03']);

    const onlyId = await runner.runAll({ scenarios: [happy, broken, memory], scenarioIds: ['smoke/runall-02'] });
    expect(onlyId.map((run) => run.scenarioId)).toEqual(['smoke/runall-02']);
  });

  it('drives the real proactive scheduler: native chime_in producer creates one plan', async () => {
    const runner = makeRunner({ now: () => Date.parse('2026-01-01T20:00:00+08:00') });
    const scenario = makeScenario({
      id: 'proactive/engine-01',
      tier: 'proactive',
      setup: {
        time: '2026-01-01T20:00:00+08:00',
        llmScript: [{ text: '在呢，算我一个' }],
        proactive: { messages: [{ text: '今晚有人一起打本吗？', minutesAgo: 120 }], willingness: 50, feedbackRate: 0.5 },
      },
      expect: { proactive: { plans: 1, motives: ['chime_in'] } },
    });
    const run = await runner.runScenario(scenario);
    // v2.2 起原生 chime_in 生产者按静默/未答问题生成计划：必须真实观测到 1 条，
    // 不是由 expect 回填。
    expect(run.error).toBeUndefined();
    expect(run.proactive?.planCount).toBe(1);
    expect(run.proactive?.motives).toEqual(['chime_in']);
  });

  it('runAll without injected scenarios reads the corpus directory', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-eval-runner-corpus-'));
    try {
      const scenario = makeScenario({
        id: 'smoke/corpus-01',
        setup: { llmScript: [{ text: '语料回复' }] },
        turns: [{ text: '你好', isAtBot: true }],
      });
      fs.writeFileSync(path.join(dir, 'smoke.jsonl'), `${JSON.stringify(scenario)}\n`);
      const runner = makeRunner({ corpusDir: dir });
      const runs = await runner.runAll();
      expect(runs).toHaveLength(1);
      expect(runs[0]?.turns[0]?.reply).toBe('语料回复');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('BADCORPUS-01: 语料解析错误必须中断 runAll（不静默丢弃坏场景）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-eval-runner-bad-'));
    try {
      fs.writeFileSync(path.join(dir, 'smoke.jsonl'), '{"id":"broken"\n');
      const runner = makeRunner({ corpusDir: dir });
      await expect(runner.runAll()).rejects.toThrow(/语料加载失败/);
      await expect(runner.runAll()).rejects.toThrow(/JSON 解析失败/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('MULTITOOL-01: 单步多个 toolCalls 全部执行，且只消费一个脚本条目', async () => {
    const runner = makeRunner();
    const run = await runner.runScenario(makeScenario({
      id: 'tools/multi-01',
      tier: 'tools',
      turns: [{ text: '查地址再搜地铁', isAtBot: true }],
      setup: {
        llmScript: [
          { toolCalls: [
            { name: 'memory_search', args: { query: '地址' } },
            { name: 'web_search', args: { query: '附近地铁' } },
          ] },
          { text: '地址是城西，附近有地铁二号线。' },
        ],
      },
      expect: { shouldReply: true, allowedTools: ['memory_search', 'web_search'] },
    }));

    expect(run.error).toBeUndefined();
    // 两个调用都必须被真实执行（旧实现会多推进一步游标并丢掉第二个调用）。
    expect(run.turns[0]?.toolCalls.map((call) => call.name)).toEqual(['memory_search', 'web_search']);
    // 下一步文本仍然正确消费（没有被游标错位吞掉）。
    expect(run.turns[0]?.reply).toBe('地址是城西，附近有地铁二号线。');
    expect(run.mountedTools).toEqual(expect.arrayContaining(['memory_search', 'web_search']));
  });


  it('SCOPE-01: eval 语料的两段 scope 会被补成三段式（隐私墙 fail-closed 要求）', () => {
    expect(normalizeScopeKey('group:g01', 'group', 'web')).toBe('web:group:g01');
    expect(normalizeScopeKey('private:u01', 'private', 'qq')).toBe('qq:private:u01');
    // 已是三段式则原样保留（跨网络/跨协议记忆域不受影响）。
    expect(normalizeScopeKey('qq:group:100', 'group', 'web')).toBe('qq:group:100');
    expect(normalizeScopeKey('', 'private', 'web')).toBe('web:private:unknown');
  });

});
