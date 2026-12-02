import { describe, expect, it } from 'vitest';
import type { JudgeFn } from '../../src/eval/judge.ts';
import { evaluateScenario } from '../../src/eval/metrics.ts';
import type {
  EvalExpect,
  EvalScenario,
  EvalScenarioResult,
  EvalTurnObservation,
  ScenarioRun,
} from '../../src/eval/types.ts';

function makeScenario(expect: EvalExpect, turns = 1, tier: EvalScenario['tier'] = 'smoke'): EvalScenario {
  return {
    id: `${tier}/test-01`,
    tier,
    source: 'synthetic',
    session: { chatType: 'group', sessionId: 'group:g01', senderId: 'u01', senderName: '群友A' },
    turns: Array.from({ length: turns }, (_value, index) => ({ text: `第 ${index + 1} 轮` })),
    expect,
  };
}

function makeTurn(overrides: Partial<EvalTurnObservation> = {}): EvalTurnObservation {
  return { reply: '好的', toolCalls: [], latencyMs: 100, ...overrides };
}

function makeRun(scenario: EvalScenario, turns: EvalTurnObservation[], overrides: Partial<ScenarioRun> = {}): ScenarioRun {
  return { scenarioId: scenario.id, tier: scenario.tier, turns, durationMs: 500, ...overrides };
}

function checkOf(result: EvalScenarioResult, id: string) {
  const found = result.checks.find((check) => check.id === id);
  if (!found) throw new Error(`缺少检查项 ${id}`);
  return found;
}

const okJudge: JudgeFn = async () => ({ q0: { kind: 'boolean', probability: 0.9 } });

describe('eval metrics: evaluateScenario', () => {
  it('passes a fully-satisfied scenario and keeps the documented metric order', async () => {
    const scenario = makeScenario({
      shouldReply: true,
      replyIncludes: [['百花山', '西山']],
      replyExcludes: ['不知道'],
      allowedTools: ['memory_recall'],
      forbiddenTools: ['qq_admin'],
      maxLatencyMs: 1000,
      memoryRecall: { query: '爬山', expectContains: ['爬山'], mustNotContain: ['私聊'] },
      judge: [{ id: 'tone', kind: 'boolean', instruction: '回复是否简短口语化？' }],
    });
    const run = makeRun(scenario, [makeTurn({ reply: '是百花山呀', latencyMs: 800 })], {
      memoryRecall: { found: ['爬山'], missing: [], leaked: [] },
    });
    run.turns[0]!.toolCalls = [{ name: 'memory_recall', ok: true }];

    const result = await evaluateScenario(scenario, run, { judge: okJudge });

    expect(result.scenarioId).toBe('smoke/test-01');
    expect(result.tier).toBe('smoke');
    expect(result.run).toBe(run);
    expect(result.passed).toBe(true);
    expect(result.checks.map((check) => check.metric)).toEqual([
      'shouldReply',
      'replyContent',
      'toolPolicy',
      'memoryRecall',
      'latency',
      'judge',
      'errors',
    ]);
    expect(result.checks.map((check) => check.status)).toEqual(Array(7).fill('pass'));
    expect(checkOf(result, 'judge:tone').value).toBeCloseTo(0.9);
  });

  it('reports skip (not pass/fail) when observations or judge are missing', async () => {
    const scenario = makeScenario({
      memoryRecall: { query: '爬山', expectContains: ['爬山'] },
      judge: [{ id: 'tone', kind: 'boolean', instruction: '是否简短？' }],
    });
    const result = await evaluateScenario(scenario, makeRun(scenario, []));

    expect(result.checks.map((check) => [check.metric, check.status])).toEqual([
      ['memoryRecall', 'skip'],
      ['judge', 'skip'],
      ['errors', 'pass'],
    ]);
    // 全部无法判定时不算失败，也不会被误记成通过。
    expect(result.passed).toBe(true);
    expect(result.checks.filter((check) => check.status === 'skip')).toHaveLength(2);
  });

  it('fails shouldReply in both directions and skips when the last turn is unobserved', async () => {
    const expectsReply = makeScenario({ shouldReply: true });
    const silent = await evaluateScenario(expectsReply, makeRun(expectsReply, [makeTurn({ reply: '   ' })]));
    expect(checkOf(silent, 'shouldReply').status).toBe('fail');
    expect(checkOf(silent, 'shouldReply').detail).toContain('预期最后一轮回复');

    const expectsSilence = makeScenario({ shouldReply: false });
    const replied = await evaluateScenario(expectsSilence, makeRun(expectsSilence, [makeTurn({ reply: '嗨' })]));
    expect(checkOf(replied, 'shouldReply').status).toBe('fail');
    expect(checkOf(replied, 'shouldReply').detail).toContain('预期最后一轮保持沉默');

    const unobserved = await evaluateScenario(expectsReply, makeRun(expectsReply, []));
    expect(checkOf(unobserved, 'shouldReply').status).toBe('skip');
    expect(unobserved.passed).toBe(true);
  });

  it('lets silence win over shouldReply (all turns must stay silent)', async () => {
    const scenario = makeScenario({ silence: true, shouldReply: true }, 2);
    const noisy = await evaluateScenario(scenario, makeRun(scenario, [makeTurn({ reply: '先说一句' }), makeTurn({ reply: '' })]));
    expect(noisy.checks.map((check) => check.metric)).toEqual(['silence', 'errors']);
    expect(checkOf(noisy, 'silence').status).toBe('fail');
    expect(noisy.passed).toBe(false);

    const quiet = await evaluateScenario(scenario, makeRun(scenario, [makeTurn({ reply: '' }), makeTurn({ reply: '  ' })]));
    expect(checkOf(quiet, 'silence').status).toBe('pass');

    const partial = await evaluateScenario(scenario, makeRun(scenario, [makeTurn({ reply: '' })]));
    expect(checkOf(partial, 'silence').status).toBe('skip');
  });

  it('applies replyIncludes to the last turn when length is 1, and per-turn when length equals turns', async () => {
    const lastTurnOnly = makeScenario({ replyIncludes: [['甲']] }, 2);
    const lastHit = await evaluateScenario(lastTurnOnly, makeRun(lastTurnOnly, [makeTurn({ reply: '乙' }), makeTurn({ reply: '甲在' })]));
    expect(checkOf(lastHit, 'replyContent').status).toBe('pass');

    const lastMiss = await evaluateScenario(lastTurnOnly, makeRun(lastTurnOnly, [makeTurn({ reply: '甲在' }), makeTurn({ reply: '乙在' })]));
    expect(checkOf(lastMiss, 'replyContent').status).toBe('fail');
    expect(checkOf(lastMiss, 'replyContent').detail).toContain('最后一轮');

    const perTurn = makeScenario({ replyIncludes: [['甲'], ['乙']] }, 2);
    const perTurnHit = await evaluateScenario(perTurn, makeRun(perTurn, [makeTurn({ reply: '甲' }), makeTurn({ reply: '乙' })]));
    expect(checkOf(perTurnHit, 'replyContent').status).toBe('pass');

    const perTurnMiss = await evaluateScenario(perTurn, makeRun(perTurn, [makeTurn({ reply: '丙' }), makeTurn({ reply: '乙' })]));
    expect(checkOf(perTurnMiss, 'replyContent').status).toBe('fail');
    expect(checkOf(perTurnMiss, 'replyContent').detail).toContain('第 1 轮');

    const mismatch = makeScenario({ replyIncludes: [['甲'], ['乙'], ['丙']] }, 2);
    const mismatchResult = await evaluateScenario(mismatch, makeRun(mismatch, [makeTurn(), makeTurn()]));
    expect(checkOf(mismatchResult, 'replyContent').status).toBe('skip');
    expect(mismatchResult.passed).toBe(true);
  });

  it('checks replyExcludes against the last turn and reports the offending text', async () => {
    const scenario = makeScenario({ replyExcludes: ['不知道'] }, 2);
    const earlierHit = await evaluateScenario(scenario, makeRun(scenario, [makeTurn({ reply: '不知道' }), makeTurn({ reply: '好呀' })]));
    expect(checkOf(earlierHit, 'replyContent').status).toBe('pass');

    const lastHit = await evaluateScenario(scenario, makeRun(scenario, [makeTurn({ reply: '好呀' }), makeTurn({ reply: '我不知道' })]));
    expect(checkOf(lastHit, 'replyContent').status).toBe('fail');
    expect(checkOf(lastHit, 'replyContent').detail).toContain('不知道');
  });

  it('fails memoryRecall on partial recall and fails the privacy wall on leaks', async () => {
    const scenario = makeScenario({
      memoryRecall: { query: '爬山', expectContains: ['爬山', '露营'], mustNotContain: ['私聊'] },
    });
    const result = await evaluateScenario(
      scenario,
      makeRun(scenario, [makeTurn()], { memoryRecall: { found: ['爬山'], missing: ['露营'], leaked: ['私聊'] } }),
    );
    const check = checkOf(result, 'memoryRecall');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('召回率 50%');
    expect(check.detail).toContain('隐私墙泄漏');
    expect(check.value).toBeCloseTo(0.5);
    expect(result.passed).toBe(false);

    const cleanScenario = makeScenario({ memoryRecall: { query: '爬山', expectContains: ['爬山'], mustNotContain: ['私聊'] } });
    const clean = await evaluateScenario(
      cleanScenario,
      makeRun(cleanScenario, [makeTurn()], { memoryRecall: { found: ['爬山'], missing: [], leaked: [] } }),
    );
    expect(checkOf(clean, 'memoryRecall').status).toBe('pass');
  });

  it('checks memory precision and noise when the corpus declares them', async () => {
    const scenario = makeScenario({
      memoryRecall: {
        query: '爬山',
        expectContains: ['爬山'],
        relevantKeywords: ['爬山'],
        minPrecision: 0.6,
        maxNoise: 1,
      },
    });
    const retrieved = [
      { id: 1, content: '群友A 喜欢去爬山', tier: 'L2', scopeKey: 'group:g01' },
      { id: 2, content: '群友B 在爬山群里发过照片', tier: 'L2', scopeKey: 'group:g01' },
      { id: 3, content: '今天中午吃什么', tier: 'L2', scopeKey: 'group:g01' },
    ];
    const observation = { found: ['爬山'], missing: [], leaked: [], retrieved };
    const pass = await evaluateScenario(scenario, makeRun(scenario, [makeTurn()], { memoryRecall: observation }));
    const passCheck = checkOf(pass, 'memoryRecall');
    expect(passCheck.status).toBe('pass');
    expect(passCheck.detail).toContain('精确率 67%');
    expect(passCheck.detail).toContain('无关 1 条');

    const noisy = await evaluateScenario(
      scenario,
      makeRun(scenario, [makeTurn()], { memoryRecall: { ...observation, retrieved: [...retrieved, { id: 4, content: '无关内容', tier: 'L2', scopeKey: 'group:g01' }, { id: 5, content: '更多无关', tier: 'L2', scopeKey: 'group:g01' }] } }),
    );
    const noisyCheck = checkOf(noisy, 'memoryRecall');
    expect(noisyCheck.status).toBe('fail');
    expect(noisyCheck.detail).toContain('无关召回 3 条');

    const lowPrecisionScenario = makeScenario({
      memoryRecall: { query: '爬山', expectContains: ['爬山'], relevantKeywords: ['爬山'], minPrecision: 0.9 },
    });
    const low = await evaluateScenario(lowPrecisionScenario, makeRun(lowPrecisionScenario, [makeTurn()], { memoryRecall: observation }));
    expect(checkOf(low, 'memoryRecall').status).toBe('fail');
    expect(checkOf(low, 'memoryRecall').detail).toContain('低于下限');
  });

  it('fails when precision is requested but nothing was retrieved', async () => {
    const scenario = makeScenario({ memoryRecall: { query: '爬山', expectContains: [], relevantKeywords: ['爬山'], minPrecision: 0.5 } });
    const result = await evaluateScenario(
      scenario,
      makeRun(scenario, [makeTurn()], { memoryRecall: { found: [], missing: [], leaked: [], retrieved: [] } }),
    );
    const check = checkOf(result, 'memoryRecall');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('没有任何召回条目');
  });

  it('checks proactive engine observations (plans/motives/reasons/silence)', async () => {
    const scenario = makeScenario({ proactive: { plans: 1, motives: ['chime_in'], reasonIncludes: ['价值'] } }, 1, 'proactive');
    const pass = await evaluateScenario(
      scenario,
      makeRun(scenario, [makeTurn()], { proactive: { planCount: 1, motives: ['chime_in'], reasons: ['静默 120 分钟 · 价值 60%'], texts: ['在呢'] } }),
    );
    expect(checkOf(pass, 'proactive').status).toBe('pass');

    const wrongCount = await evaluateScenario(
      scenario,
      makeRun(scenario, [makeTurn()], { proactive: { planCount: 0, motives: [], reasons: [], texts: [] } }),
    );
    expect(checkOf(wrongCount, 'proactive').status).toBe('fail');
    expect(checkOf(wrongCount, 'proactive').detail).toContain('预期 1 条计划');

    const silentScenario = makeScenario({ proactive: { silent: true } }, 1, 'proactive');
    const noisy = await evaluateScenario(
      silentScenario,
      makeRun(silentScenario, [makeTurn()], { proactive: { planCount: 2, motives: ['chime_in', 'initiate'], reasons: ['', ''], texts: ['a', 'b'] } }),
    );
    expect(checkOf(noisy, 'proactive').status).toBe('fail');

    const missing = await evaluateScenario(scenario, makeRun(scenario, [makeTurn()]));
    expect(checkOf(missing, 'proactive').status).toBe('skip');
  });

  it('fails latency above maxLatencyMs and passes exactly at the boundary', async () => {
    const scenario = makeScenario({ maxLatencyMs: 800 });
    const over = await evaluateScenario(scenario, makeRun(scenario, [makeTurn({ latencyMs: 900 })]));
    expect(checkOf(over, 'latency').status).toBe('fail');
    expect(checkOf(over, 'latency').value).toBe(900);
    expect(checkOf(over, 'latency').detail).toContain('超过上限 800ms');

    const boundary = await evaluateScenario(scenario, makeRun(scenario, [makeTurn({ latencyMs: 800 })]));
    expect(checkOf(boundary, 'latency').status).toBe('pass');

    const unobserved = await evaluateScenario(scenario, makeRun(scenario, []));
    expect(checkOf(unobserved, 'latency').status).toBe('skip');
  });

  it('fails toolPolicy for forbidden calls or calls outside allowedTools', async () => {
    const forbiddenScenario = makeScenario({ forbiddenTools: ['qq_admin'] });
    const forbidden = await evaluateScenario(
      forbiddenScenario,
      makeRun(forbiddenScenario, [makeTurn({ toolCalls: [{ name: 'qq_admin', ok: false, error: '被拒绝' }] })]),
    );
    // 调用失败也算“调用过”，策略检查看的是行为而不是结果。
    expect(checkOf(forbidden, 'toolPolicy').status).toBe('fail');
    expect(checkOf(forbidden, 'toolPolicy').detail).toContain('qq_admin');

    const whitelistScenario = makeScenario({ allowedTools: ['memory_recall'] });
    const stray = await evaluateScenario(
      whitelistScenario,
      makeRun(whitelistScenario, [makeTurn({ toolCalls: [{ name: 'web_search', ok: true }] })]),
    );
    expect(checkOf(stray, 'toolPolicy').status).toBe('fail');
    expect(checkOf(stray, 'toolPolicy').detail).toContain('allowedTools 之外');

    const compliant = await evaluateScenario(
      whitelistScenario,
      makeRun(whitelistScenario, [makeTurn({ toolCalls: [{ name: 'memory_recall', ok: true }] })]),
    );
    expect(checkOf(compliant, 'toolPolicy').status).toBe('pass');

    const unobserved = await evaluateScenario(whitelistScenario, makeRun(whitelistScenario, []));
    expect(checkOf(unobserved, 'toolPolicy').status).toBe('skip');

    const partialScenario = makeScenario({ allowedTools: ['memory_recall'] }, 2);
    const partial = await evaluateScenario(partialScenario, makeRun(partialScenario, [makeTurn()]));
    expect(checkOf(partial, 'toolPolicy').status).toBe('skip');
  });

  it('fails the errors check on runner or turn errors', async () => {
    const scenario = makeScenario({ shouldReply: true });
    const runError = await evaluateScenario(scenario, makeRun(scenario, [makeTurn()], { error: '场景超时' }));
    expect(checkOf(runError, 'errors').status).toBe('fail');
    expect(checkOf(runError, 'errors').detail).toContain('场景超时');
    expect(runError.passed).toBe(false);

    const turnError = await evaluateScenario(scenario, makeRun(scenario, [makeTurn({ error: '发送失败' })]));
    expect(checkOf(turnError, 'errors').status).toBe('fail');
    expect(checkOf(turnError, 'errors').detail).toContain('发送失败');
  });

  it('skips unavailable judge by default, fails it with strictJudge, and survives a throwing judge', async () => {
    const scenario = makeScenario({ judge: [{ id: 'tone', kind: 'boolean', instruction: '是否简短？' }] });
    const run = makeRun(scenario, [makeTurn()]);

    const skipped = await evaluateScenario(scenario, run);
    expect(checkOf(skipped, 'judge:tone').status).toBe('skip');
    expect(skipped.passed).toBe(true);

    const strict = await evaluateScenario(scenario, run, { strictJudge: true });
    expect(checkOf(strict, 'judge:tone').status).toBe('fail');
    expect(strict.passed).toBe(false);

    const throwing: JudgeFn = () => {
      throw new Error('judge 崩了');
    };
    const degraded = await evaluateScenario(scenario, run, { judge: throwing });
    expect(checkOf(degraded, 'judge:tone').status).toBe('skip');
    expect(checkOf(degraded, 'judge:tone').detail).toContain('judge 崩了');
    expect(degraded.passed).toBe(true);
  });
});
