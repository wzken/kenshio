import { describe, expect, it } from 'vitest';
import {
  baselineFromReport,
  compareBaseline,
  formatReport,
  summarizeReport,
} from '../../src/eval/report.ts';
import type { EvalCheckResult, EvalScenarioResult, ScenarioRun } from '../../src/eval/types.ts';

function runOf(latencies: number[], error?: string): ScenarioRun {
  return {
    scenarioId: 'x',
    tier: 'smoke',
    turns: latencies.map((latencyMs) => ({ toolCalls: [], latencyMs })),
    durationMs: latencies.reduce((sum, value) => sum + value, 0),
    ...(error ? { error } : {}),
  };
}

function check(id: string, status: EvalCheckResult['status']): EvalCheckResult {
  return { id, metric: id, status };
}

function result(tier: EvalScenarioResult['tier'], id: string, checks: EvalCheckResult[], latencies = [100]): EvalScenarioResult {
  return {
    scenarioId: id,
    tier,
    checks,
    passed: checks.every((item) => item.status !== 'fail'),
    run: { ...runOf(latencies), tier, scenarioId: id },
  };
}

describe('eval report: 汇总', () => {
  it('summarizes tiers, rates and latency percentiles while ignoring skips in the denominator', () => {
    const results = [
      result('smoke', 'smoke/a-01', [check('shouldReply', 'pass'), check('replyContent', 'pass')], [100, 200]),
      result('smoke', 'smoke/a-02', [check('shouldReply', 'fail'), check('replyContent', 'skip')], [300]),
      result('memory', 'memory/b-01', [check('memoryRecall', 'pass')], [400]),
    ];
    const report = summarizeReport(results, { judge: 'off', durationMs: 1234, now: () => 1_700_000_000_000 });
    expect(report.total).toMatchObject({ scenarios: 3, checks: 5, passed: 3, failed: 1, skipped: 1 });
    expect(report.total.passRate).toBeCloseTo(3 / 4, 6);
    const smoke = report.tiers.find((tier) => tier.tier === 'smoke')!;
    expect(smoke.passRate).toBeCloseTo(2 / 3, 6);
    expect(smoke.scenarios).toBe(2);
    expect(smoke.latencyP50).toBe(200);
    expect(smoke.latencyP95).toBe(300);
    expect(report.generatedAt).toBe(1_700_000_000_000);
  });
});

describe('eval report: 基线比较', () => {
  function reportWith(passRate: number, checks: EvalCheckResult[]) {
    const results = [
      result('smoke', 'smoke/a-01', checks),
    ];
    const report = summarizeReport(results, { judge: 'off', now: () => 1 });
    // 用 checks 控制通过率时直接覆盖 total/tier 通过率，模拟不同实现版本的同一语料
    report.tiers = report.tiers.map((tier) => ({ ...tier, passRate }));
    report.total = { ...report.total, passRate };
    return report;
  }

  it('detects tier drops beyond tolerance and exact check regressions', () => {
    const baseline = baselineFromReport(reportWith(1, [check('shouldReply', 'pass'), check('replyContent', 'pass')]));
    const current = reportWith(0.97, [check('shouldReply', 'fail'), check('replyContent', 'pass')]);
    const comparison = compareBaseline(current, baseline);
    expect(comparison.ok).toBe(false);
    expect(comparison.tierDrops[0]).toMatchObject({ tier: 'smoke' });
    expect(comparison.checkRegressions).toContain('smoke/smoke/a-01#shouldReply');
    expect(comparison.reasons.join(' ')).toContain('tier 回退');
  });

  it('treats missing baseline as non-blocking and reports new/removed checks', () => {
    expect(compareBaseline(reportWith(0.5, []), undefined).ok).toBe(true);
    const baseline = baselineFromReport(reportWith(0.5, [check('old', 'pass')]));
    const current = reportWith(0.5, [check('old', 'pass'), check('new', 'pass')]);
    const comparison = compareBaseline(current, baseline);
    expect(comparison.ok).toBe(true);
    expect(comparison.newChecks).toHaveLength(1);
    expect(comparison.reasons.join(' ')).toContain('新增检查项');
  });

  it('partial runs only compare the tiers/checks they actually covered', () => {
    const full = summarizeReport(
      [result('smoke', 'smoke/a-01', [check('shouldReply', 'pass')]), result('memory', 'memory/b-01', [check('memoryRecall', 'pass')])],
      { judge: 'off', now: () => 1 },
    );
    const baseline = baselineFromReport(full);
    const partial = summarizeReport([result('smoke', 'smoke/a-01', [check('shouldReply', 'pass')])], { judge: 'off', now: () => 1 });
    // 全量口径下“memory tier 消失”是回退；子集运行（--tier/--scenario）不应误报。
    expect(compareBaseline(partial, baseline).ok).toBe(false);
    expect(compareBaseline(partial, baseline, { partial: true }).ok).toBe(true);
  });

  it('0 项可执行检查不得算 100%：全 skip 的 tier/总通过率为 0', () => {
    const allSkipped = summarizeReport(
      [result('persona', 'persona/judge-only-01', [check('judge:tone', 'skip'), check('judge:style', 'skip')])],
      { judge: 'off', now: () => 1 },
    );
    expect(allSkipped.total).toMatchObject({ checks: 2, passed: 0, failed: 0, skipped: 2 });
    expect(allSkipped.total.passRate).toBe(0);
    expect(allSkipped.tiers[0]!.passRate).toBe(0);

    // 没有任何检查项（0/0）同样是 0，不是 100%。
    const empty = summarizeReport([result('smoke', 'smoke/empty-01', [])], { judge: 'off', now: () => 1 });
    expect(empty.total.passRate).toBe(0);
  });

  it('fail-closed：基线检查项消失或检查总数缩水都必须判失败', () => {
    const baseline = baselineFromReport(reportWith(1, [check('shouldReply', 'pass'), check('replyContent', 'pass')]));
    const dropped = reportWith(1, [check('shouldReply', 'pass')]);
    dropped.tiers = dropped.tiers.map((tier) => ({ ...tier, checks: 1 }));
    dropped.total = { ...dropped.total, checks: 1 };
    const comparison = compareBaseline(dropped, baseline);
    expect(comparison.ok).toBe(false);
    expect(comparison.removedChecks).toContain('smoke/smoke/a-01#replyContent');
    expect(comparison.reasons.join(' ')).toContain('检查项总数缩水');

    // 子集运行（--tier/--scenario）不把“没跑到”误判为消失。
    const partial = compareBaseline(dropped, baseline, { partial: true });
    expect(partial.ok).toBe(true);
  });

  it('round-trips baseline snapshots and formats a readable report', () => {
    const report = summarizeReport([result('tools', 'tools/t-01', [check('toolPolicy', 'pass')])], { judge: 'used', durationMs: 10, now: () => 1 });
    const baseline = baselineFromReport(report);
    expect(baseline.tiers[0]).toMatchObject({ tier: 'tools', passRate: 1 });
    expect(baseline.checks['tools/tools/t-01#toolPolicy']).toBe(true);
    const lines = formatReport(report, compareBaseline(report, baseline));
    expect(lines.join('\n')).toContain('评估报告');
    expect(lines.join('\n')).toContain('tools');
    expect(lines.join('\n')).toContain('基线对比：通过');
  });
});
