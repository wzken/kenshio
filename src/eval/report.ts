import type {
  EvalBaseline,
  EvalCheckResult,
  EvalReport,
  EvalScenarioResult,
  EvalTier,
  EvalTierSummary,
} from './types.ts';

/** 报告汇总与基线比较（纯函数，CLI 与测试共用；不读文件）。 */

const TIER_ORDER: EvalTier[] = ['smoke', 'memory', 'persona', 'proactive', 'safety', 'tools'];

function percentile(values: number[], pct: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return sorted[index]!;
}

function ratio(passed: number, total: number): number {
  // 0 项可执行检查绝不能算 100%：否则“全跳过”就能维持绿色门禁。
  return total === 0 ? 0 : passed / total;
}

export interface SummarizeOptions {
  judge: EvalReport['judge'];
  durationMs?: number;
  now?: () => number;
}

/** 把逐场景结果汇总成 EvalReport（tier 顺序固定；skip 独立计数、不冒充通过）。 */
export function summarizeReport(results: EvalScenarioResult[], opts: SummarizeOptions): EvalReport {
  const byTier = new Map<EvalTier, EvalScenarioResult[]>();
  for (const result of results) {
    const list = byTier.get(result.tier) ?? [];
    list.push(result);
    byTier.set(result.tier, list);
  }
  const tiers: EvalTierSummary[] = [];
  const allLatencies: number[] = [];
  let checks = 0;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const tier of TIER_ORDER) {
    const list = byTier.get(tier);
    if (!list) continue;
    const tierChecks: EvalCheckResult[] = list.flatMap((result) => result.checks);
    const tierPassed = tierChecks.filter((check) => check.status === 'pass').length;
    const tierFailed = tierChecks.filter((check) => check.status === 'fail').length;
    const tierSkipped = tierChecks.filter((check) => check.status === 'skip').length;
    const latencies = list.flatMap((result) => result.run.turns.map((turn) => turn.latencyMs));
    allLatencies.push(...latencies);
    tiers.push({
      tier,
      scenarios: list.length,
      checks: tierChecks.length,
      passed: tierPassed,
      failed: tierFailed,
      skipped: tierSkipped,
      passRate: ratio(tierPassed, tierPassed + tierFailed),
      latencyP50: percentile(latencies, 50),
      latencyP95: percentile(latencies, 95),
    });
    checks += tierChecks.length;
    passed += tierPassed;
    failed += tierFailed;
    skipped += tierSkipped;
  }
  return {
    version: 1,
    generatedAt: opts.now ? opts.now() : Date.now(),
    scenarios: results,
    tiers,
    total: { scenarios: results.length, checks, passed, failed, skipped, passRate: ratio(passed, passed + failed) },
    durationMs: Math.max(0, Math.round(opts.durationMs ?? 0)),
    judge: opts.judge,
  };
}

export interface BaselineComparison {
  ok: boolean;
  /** 通过率回退的 tier。 */
  tierDrops: Array<{ tier: EvalTier; before: number; after: number }>;
  /** 从通过变失败的检查项（精确回归）。 */
  checkRegressions: string[];
  /** 新增的检查项（提示，不判失败）。 */
  newChecks: string[];
  /** 基线存在但本次消失的检查项（提示，不判失败）。 */
  removedChecks: string[];
  reasons: string[];
}

export interface CompareOptions {
  /** tier 通过率允许的下降幅度（百分点），默认 1。 */
  tolerancePct?: number;
  /**
   * 子集运行（`--tier` / `--scenario`）：只比较本次实际覆盖的 tier 与检查项，
   * 不把“没跑到的 tier/检查”当成回退。
   */
  partial?: boolean;
}

function checkIdOf(tier: EvalTier, result: EvalScenarioResult, check: EvalCheckResult): string {
  return `${tier}/${result.scenarioId}#${check.id}`;
}

/** 检查项状态快照（只有 pass/fail 参与回归，skip 不算通过）。 */
function checkSnapshot(report: EvalReport): Record<string, boolean> {
  const snapshot: Record<string, boolean> = {};
  for (const result of report.scenarios) {
    for (const check of result.checks) {
      if (check.status === 'skip') continue;
      snapshot[checkIdOf(result.tier, result, check)] = check.status === 'pass';
    }
  }
  return snapshot;
}

export function compareBaseline(report: EvalReport, baseline: EvalBaseline | undefined, opts: CompareOptions = {}): BaselineComparison {
  const tolerancePct = Math.max(0, opts.tolerancePct ?? 1);
  const comparison: BaselineComparison = { ok: true, tierDrops: [], checkRegressions: [], newChecks: [], removedChecks: [], reasons: [] };
  const partial = opts.partial === true;
  if (!baseline) {
    comparison.reasons.push('没有基线：本次结果可作为初始基线（--update-baseline）');
    return comparison;
  }
  for (const before of baseline.tiers) {
    const after = report.tiers.find((item) => item.tier === before.tier);
    if (!after) {
      // 子集运行本来就不会包含其他 tier；只有全量运行里 tier 消失才算回退。
      if (!partial) {
        comparison.ok = false;
        comparison.reasons.push(`tier 消失：${before.tier}`);
      }
      continue;
    }
    const dropPct = (before.passRate - after.passRate) * 100;
    if (dropPct > tolerancePct + 1e-9) {
      comparison.ok = false;
      comparison.tierDrops.push({ tier: before.tier, before: before.passRate, after: after.passRate });
      comparison.reasons.push(`tier 回退：${before.tier} ${(before.passRate * 100).toFixed(1)}% → ${(after.passRate * 100).toFixed(1)}%`);
    }
  }
  const current = checkSnapshot(report);
  const beforeChecks = baseline.checks ?? {};
  for (const [id, passedBefore] of Object.entries(beforeChecks)) {
    if (!(id in current)) {
      // 子集运行：本次没覆盖的检查项直接忽略，不报“消失”。
      if (!partial) comparison.removedChecks.push(id);
      continue;
    }
    if (passedBefore && current[id] === false) comparison.checkRegressions.push(id);
  }
  for (const id of Object.keys(current)) {
    if (!(id in beforeChecks)) comparison.newChecks.push(id);
  }
  // fail-closed：全量运行里基线检查项消失，等价于“悄悄少测了一批”，必须报错。
  if (!partial && comparison.removedChecks.length > 0) {
    comparison.ok = false;
    comparison.reasons.push(
      `基线检查项消失 ${comparison.removedChecks.length} 个（${comparison.removedChecks.slice(0, 5).join('，')}${comparison.removedChecks.length > 5 ? ' 等' : ''}）`,
    );
  }
  if (!partial && baseline.total && report.total.checks < baseline.total.checks) {
    comparison.ok = false;
    comparison.reasons.push(
      `检查项总数缩水：基线 ${baseline.total.checks} → 本次 ${report.total.checks}（必须显式重建基线）`,
    );
  }
  if (comparison.checkRegressions.length > 0) {
    comparison.ok = false;
    comparison.reasons.push(`检查项回归：${comparison.checkRegressions.slice(0, 5).join('，')}${comparison.checkRegressions.length > 5 ? ` 等 ${comparison.checkRegressions.length} 项` : ''}`);
  }
  if (comparison.newChecks.length > 0) comparison.reasons.push(`新增检查项 ${comparison.newChecks.length} 个（不判失败，可用 --update-baseline 收录）`);
  return comparison;
}

export function baselineFromReport(report: EvalReport): EvalBaseline {
  return {
    version: 1,
    updatedAt: report.generatedAt,
    tiers: report.tiers.map((tier) => ({ tier: tier.tier, passRate: tier.passRate, checks: tier.checks })),
    total: { passRate: report.total.passRate, checks: report.total.checks },
    checks: checkSnapshot(report),
  };
}

/** 终端可读摘要（CLI 使用）。 */
export function formatReport(report: EvalReport, comparison?: BaselineComparison): string[] {
  const lines: string[] = [];
  const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
  lines.push(`评估报告 ${new Date(report.generatedAt).toISOString()} · 场景 ${report.total.scenarios} · 检查 ${report.total.checks} · 通过 ${pct(report.total.passRate)} · judge=${report.judge}`);
  lines.push('tier        场景  检查  通过  失败  跳过   通过率   p50    p95');
  for (const tier of report.tiers) {
    lines.push(
      `${tier.tier.padEnd(10)} ${String(tier.scenarios).padStart(4)}  ${String(tier.checks).padStart(4)}  ${String(tier.passed).padStart(4)}  ${String(tier.failed).padStart(4)}  ${String(tier.skipped).padStart(4)}  ${pct(tier.passRate).padStart(7)}  ${String(tier.latencyP50).padStart(4)}ms ${String(tier.latencyP95).padStart(4)}ms`,
    );
  }
  if (comparison) {
    lines.push(comparison.ok ? '基线对比：通过' : '基线对比：失败');
    for (const reason of comparison.reasons) lines.push(`  - ${reason}`);
  }
  return lines;
}
