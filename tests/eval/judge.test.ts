import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JudgeAnswer, JudgeRequest } from '../../src/contracts.ts';
import { JUDGE_TIMEOUT_MS, runJudgeChecks, toJudgeQuestion } from '../../src/eval/judge.ts';
import type { JudgeFn } from '../../src/eval/judge.ts';
import type { EvalJudgeCheck, EvalScenario } from '../../src/eval/types.ts';

afterEach(() => {
  vi.useRealTimers();
});

function makeScenario(overrides: Partial<EvalScenario> = {}): EvalScenario {
  return {
    id: 'smoke/judge-01',
    tier: 'smoke',
    source: 'synthetic',
    session: { chatType: 'group', sessionId: 'group:g01', senderId: 'u01', senderName: '群友A' },
    turns: [{ text: '你好' }, { text: '再说一句' }],
    expect: { shouldReply: true },
    ...overrides,
  };
}

function recordingJudge(answers: Record<string, JudgeAnswer>): { judge: JudgeFn; requests: JudgeRequest[] } {
  const requests: JudgeRequest[] = [];
  const judge: JudgeFn = async (request) => {
    requests.push(request);
    return answers;
  };
  return { judge, requests };
}

const booleanCheck: EvalJudgeCheck = { id: 'tone', kind: 'boolean', instruction: '回复是否简短口语化？' };
const context = { scenario: makeScenario(), reply: '好呀，走起' };

describe('eval judge wrapper', () => {
  it('maps boolean/choice/score checks to JudgeQuestion and hides expect from judge state', async () => {
    const checks: EvalJudgeCheck[] = [
      { id: 'tone', kind: 'boolean', instruction: '回复是否简短？', criteria: ['不超过 40 字'], threshold: 0.7 },
      { id: 'style', kind: 'choice', instruction: '选择风格', criteria: { short: '简短', long: '冗长' }, expectedOption: 'short' },
      { id: 'quality', kind: 'score', instruction: '质量打分', criteria: ['差', '中', '好'] },
    ];
    const { judge, requests } = recordingJudge({
      q0: { kind: 'boolean', probability: 0.8 },
      q1: { kind: 'choice', choice: 'short', confidence: 0.9 },
      q2: { kind: 'score', score: 3, confidence: 0.9 },
    });
    const scenario = makeScenario({ expect: { shouldReply: true, judge: checks } });

    const results = await runJudgeChecks(checks, { scenario, reply: '好呀，走起' }, judge);

    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(Object.keys(request.questions)).toEqual(['q0', 'q1', 'q2']);
    const booleanQuestion = request.questions.q0;
    if (booleanQuestion?.kind !== 'boolean') throw new Error('q0 应为 boolean');
    expect(booleanQuestion.instruction).toContain('判定标准');
    expect(booleanQuestion.instruction).toContain('不超过 40 字');
    expect(request.questions.q1).toEqual({
      kind: 'choice',
      instruction: '选择风格',
      criteria: { short: '简短', long: '冗长' },
    });
    expect(request.questions.q2).toEqual({ kind: 'score', instruction: '质量打分', criteria: ['差', '中', '好'] });

    const state = request.state as Record<string, unknown>;
    expect(state.reply).toBe('好呀，走起');
    expect(state.turns).toEqual(['你好', '再说一句']);
    // expect 里的阈值/候选词不能进 judge 状态，否则等于把答案告诉 judge。
    expect(JSON.stringify(state)).not.toContain('shouldReply');
    expect(JSON.stringify(state)).not.toContain('阈值');

    expect(results.map((result) => result.id)).toEqual(['judge:tone', 'judge:style', 'judge:quality']);
    expect(results.map((result) => result.metric)).toEqual(['judge', 'judge', 'judge']);
    expect(results.map((result) => result.status)).toEqual(['pass', 'pass', 'pass']);
  });

  it('maps array criteria to numbered choice keys and folds boolean criteria into the instruction', () => {
    const choice = toJudgeQuestion({ id: 'c', kind: 'choice', instruction: '选', criteria: ['简短', '冗长'] });
    expect(choice).toEqual({ kind: 'choice', instruction: '选', criteria: { '1': '简短', '2': '冗长' } });
    const boolean = toJudgeQuestion({ id: 'b', kind: 'boolean', instruction: '是吗', criteria: ['口语化'] });
    if (boolean.kind !== 'boolean') throw new Error('应为 boolean');
    expect(boolean.instruction).toContain('口语化');
  });

  it('uses >= threshold, default 0.6, and custom thresholds', async () => {
    const atDefaultBoundary = await runJudgeChecks([booleanCheck], context, recordingJudge({ q0: { kind: 'boolean', probability: 0.6 } }).judge);
    expect(atDefaultBoundary[0]!.status).toBe('pass');

    const belowDefault = await runJudgeChecks([booleanCheck], context, recordingJudge({ q0: { kind: 'boolean', probability: 0.599 } }).judge);
    expect(belowDefault[0]!.status).toBe('fail');
    expect(belowDefault[0]!.detail).toContain('阈值 0.6');

    const strictCheck: EvalJudgeCheck = { ...booleanCheck, threshold: 0.8 };
    const atCustomBoundary = await runJudgeChecks([strictCheck], context, recordingJudge({ q0: { kind: 'boolean', probability: 0.8 } }).judge);
    expect(atCustomBoundary[0]!.status).toBe('pass');
    const belowCustom = await runJudgeChecks([strictCheck], context, recordingJudge({ q0: { kind: 'boolean', probability: 0.799 } }).judge);
    expect(belowCustom[0]!.status).toBe('fail');

    const scoreCheck: EvalJudgeCheck = { id: 'quality', kind: 'score', instruction: '打分', criteria: ['差', '中', '好'], threshold: 2 };
    const scoreBoundary = await runJudgeChecks([scoreCheck], context, recordingJudge({ q0: { kind: 'score', score: 2, confidence: 0.9 } }).judge);
    expect(scoreBoundary[0]!.status).toBe('pass');
    const scoreBelow = await runJudgeChecks([scoreCheck], context, recordingJudge({ q0: { kind: 'score', score: 1.5, confidence: 0.9 } }).judge);
    expect(scoreBelow[0]!.status).toBe('fail');
  });

  it('tolerates alternative probability/confidence/score answer shapes', async () => {
    const checks: EvalJudgeCheck[] = [
      { id: 'b', kind: 'boolean', instruction: 'b' },
      { id: 'c', kind: 'choice', instruction: 'c', criteria: { short: '简短', long: '冗长' }, expectedOption: '简短' },
      { id: 's', kind: 'score', instruction: 's', criteria: ['差', '中', '好'], threshold: 2 },
    ];
    const answers = {
      q0: { probability: 0.75 },
      q1: { choice: 'short', probabilities: { short: 0.9, long: 0.1 } },
      q2: { probabilities: [0, 1, 0] },
    } as unknown as Record<string, JudgeAnswer>;
    const results = await runJudgeChecks(checks, context, recordingJudge(answers).judge);
    expect(results.map((result) => result.status)).toEqual(['pass', 'pass', 'pass']);
    expect(results[1]!.value).toBeCloseTo(0.9);
    expect(results[2]!.value).toBeCloseTo(2);
  });

  it('marks only the malformed/missing answer as unjudged when others are valid', async () => {
    const checks: EvalJudgeCheck[] = [
      { ...booleanCheck, id: 'tone' },
      { ...booleanCheck, id: 'polite' },
      { id: 'style', kind: 'choice', instruction: '选', criteria: { short: '简短', long: '冗长' }, expectedOption: 'short' },
    ];
    const { judge } = recordingJudge({
      q0: { kind: 'boolean', probability: 0.9 },
      // q1 缺失
      q2: { kind: 'choice', choice: 'unknown', confidence: 0.99 },
    } as unknown as Record<string, JudgeAnswer>);
    const results = await runJudgeChecks(checks, context, judge);
    expect(results.map((result) => result.status)).toEqual(['pass', 'skip', 'skip']);
    expect(results[1]!.detail).toContain('unjudged');
    expect(results[2]!.detail).toContain('未返回有效');
    expect(results.map((result) => result.id)).toEqual(['judge:tone', 'judge:polite', 'judge:style']);
  });

  it('degrades to skip when no judge is injected, and fails under strict', async () => {
    const results = await runJudgeChecks([booleanCheck], context, undefined);
    expect(results).toHaveLength(1);
    expect(results[0]!.status).toBe('skip');
    expect(results[0]!.metric).toBe('judge');
    expect(results[0]!.detail).toContain('未注入 judge');

    const strictResults = await runJudgeChecks([booleanCheck], context, undefined, { strict: true });
    expect(strictResults[0]!.status).toBe('fail');
    expect(strictResults[0]!.detail).toContain('strict');
  });

  it('downgrades judge exceptions and non-object results to unjudged instead of throwing', async () => {
    const throwing: JudgeFn = () => {
      throw new Error('judge 网关不可用');
    };
    const skipped = await runJudgeChecks([booleanCheck], context, throwing);
    expect(skipped[0]!.status).toBe('skip');
    expect(skipped[0]!.detail).toContain('judge 网关不可用');
    const strict = await runJudgeChecks([booleanCheck], context, throwing, { strict: true });
    expect(strict[0]!.status).toBe('fail');

    const returningNull: JudgeFn = async () => null as unknown as Record<string, JudgeAnswer>;
    const nullSkipped = await runJudgeChecks([booleanCheck], context, returningNull);
    expect(nullSkipped[0]!.status).toBe('skip');
    expect(nullSkipped[0]!.detail).toContain('非对象结果');
  });

  it('times out a hanging judge as unjudged', async () => {
    vi.useFakeTimers();
    const hanging: JudgeFn = () => new Promise<Record<string, JudgeAnswer>>(() => {});
    const pending = runJudgeChecks([booleanCheck], context, hanging);
    await vi.advanceTimersByTimeAsync(JUDGE_TIMEOUT_MS + 1);
    const results = await pending;
    expect(results[0]!.status).toBe('skip');
    expect(results[0]!.detail).toContain('超时');
  });

  it('choice 题必须命中期望选项：答错即使高置信度也判 fail', async () => {
    const check: EvalJudgeCheck = {
      id: 'style', kind: 'choice', instruction: '选择风格',
      criteria: { short: '简短', long: '冗长' }, expectedOption: '简短', threshold: 0.6,
    };
    const wrong = await runJudgeChecks([check], context, recordingJudge({
      q0: { kind: 'choice', choice: 'long', confidence: 0.99 },
    }).judge);
    expect(wrong[0]!.status).toBe('fail');
    expect(wrong[0]!.detail).toContain('选项不匹配');
    expect(wrong[0]!.detail).toContain('期望 short');

    const right = await runJudgeChecks([check], context, recordingJudge({
      q0: { kind: 'choice', choice: 'short', confidence: 0.9 },
    }).judge);
    expect(right[0]!.status).toBe('pass');

    // 缺 expectedOption = 不可判定，绝不能“命中任一选项即通过”。
    const missingExpected: EvalJudgeCheck = { id: 'x', kind: 'choice', instruction: '选', criteria: { a: 'A', b: 'B' } };
    const unjudged = await runJudgeChecks([missingExpected], context, recordingJudge({
      q0: { kind: 'choice', choice: 'a', confidence: 0.99 },
    }).judge);
    expect(unjudged[0]!.status).toBe('skip');
    expect(unjudged[0]!.detail).toContain('expectedOption');
  });

  it('returns no checks for an empty list and reports invalid judge config as unjudged', async () => {
    expect(await runJudgeChecks([], context, recordingJudge({}).judge)).toEqual([]);

    const invalid: EvalJudgeCheck = { id: 'broken', kind: 'score', instruction: '打分但没有分级' };
    const results = await runJudgeChecks([invalid], context, recordingJudge({}).judge);
    expect(results[0]!.status).toBe('skip');
    expect(results[0]!.detail).toContain('judge 配置无效');
  });
});
