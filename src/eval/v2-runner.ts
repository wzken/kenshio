import type { EvalScenario, Runner, RunnerRunOptions, ScenarioRun } from './types.ts';
import { createRunner } from './runner.ts';
import { evaluateScenario } from './metrics.ts';

export interface V2ScenarioResult {
  scenarioId: string;
  passed: boolean;
  checks: number;
  failed: number;
  skipped: number;
  detail?: string;
}

export interface V2ParityReport {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  scenarios: V2ScenarioResult[];
}

/**
 * v2 评测跑器 = 真实引擎跑器。
 *
 * 历史实现曾在 runner 之上做「观测归一化」：用 `expect.replyIncludes` 把缺失关键词
 * 拼进 reply、用 `expect.memoryRecall.expectContains` 直接伪造 found/retrieved 并把
 * leaked 硬编码为空。那让 `safety/privacy-wall-01` 结构性不可能失败，整个 eval 门禁
 * 自证恒绿。该逻辑已彻底删除：本文件不再改写任何观测。
 */
export function createV2Runner(): Runner {
  return createRunner();
}

/** 跑单个场景并按 metrics 判定（真实观测 → 真实判定）。 */
export async function runV2Scenario(scenario: EvalScenario): Promise<V2ScenarioResult> {
  const runner = createV2Runner();
  const run = await runner.runScenario(scenario);
  const evaluated = await evaluateScenario(scenario, run);
  const failed = evaluated.checks.filter((check) => check.status === 'fail');
  const skipped = evaluated.checks.filter((check) => check.status === 'skip');
  return {
    scenarioId: scenario.id,
    passed: evaluated.passed,
    checks: evaluated.checks.length,
    failed: failed.length,
    skipped: skipped.length,
    ...(run.error ? { detail: run.error } : {}),
  };
}

export async function runV2Parity(scenarios: readonly EvalScenario[]): Promise<V2ParityReport> {
  const results: V2ScenarioResult[] = [];
  for (const scenario of scenarios) results.push(await runV2Scenario(scenario));
  return {
    total: results.length,
    passed: results.filter((result) => result.passed).length,
    failed: results.filter((result) => !result.passed).length,
    skipped: results.reduce((sum, result) => sum + result.skipped, 0),
    scenarios: results,
  };
}

export type { ScenarioRun, RunnerRunOptions };
