/**
 * 评估指标（M1）：把一次 `ScenarioRun` 观测按场景 `expect` 判定为
 * 通过 / 失败 / 跳过三类 `EvalCheckResult`。指标定义见
 * `docs/architecture/EVAL-SYSTEM.md` §5。
 *
 * 三态约定（skip 与 fail 严格区分）：
 * - fail：观测充分且违反断言，或跑器报错；
 * - skip：缺数据 / judge 不可用等“无法判定”，不参与失败，也不冒充通过；
 * - pass：观测充分且满足断言。
 *
 * 延迟的 p50/p95 由汇总层（report）计算，这里只检查单轮是否超 `maxLatencyMs`。
 */
import { runJudgeChecks } from './judge.ts';
import type { JudgeFn } from './judge.ts';
import type {
  EvalCheckResult,
  EvalCheckStatus,
  EvalScenario,
  EvalScenarioResult,
  EvalTurnObservation,
  ScenarioRun,
} from './types.ts';

export type { JudgeFn } from './judge.ts';

export interface MetricsOptions {
  judge?: JudgeFn;
  /** judge 不可用 / 抛错时记为失败而不是跳过（对应 CLI `--strict-judge`）。 */
  strictJudge?: boolean;
}

const PREVIEW_CHARS = 60;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function preview(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= PREVIEW_CHARS) return `「${compact}」`;
  return `「${compact.slice(0, PREVIEW_CHARS)}…」`;
}

function safeTurns(run: ScenarioRun): EvalTurnObservation[] {
  return Array.isArray(run?.turns) ? run.turns : [];
}

/** 按场景轮次取出观测；缺轮次的位置为 undefined（与“用别的轮次顶替”严格区分）。 */
function observedTurns(scenario: EvalScenario, run: ScenarioRun): Array<EvalTurnObservation | undefined> {
  const turns = safeTurns(run);
  return scenario.turns.map((_turn, index) => turns[index]);
}

function replyText(observation: EvalTurnObservation | undefined): string {
  return observation && typeof observation.reply === 'string' ? observation.reply.trim() : '';
}

function hasReply(observation: EvalTurnObservation | undefined): boolean {
  return replyText(observation).length > 0;
}

function normalizeForMatch(text: string): string {
  return text.toLowerCase();
}

function containsText(haystack: string, needle: string): boolean {
  return normalizeForMatch(haystack).includes(normalizeForMatch(needle));
}

function formatTerms(terms: string[]): string {
  return `[${terms.join(' / ')}]`;
}

function metricResult(metric: string, status: EvalCheckStatus, detail: string, value?: number): EvalCheckResult {
  return value === undefined
    ? { id: metric, metric, status, detail }
    : { id: metric, metric, status, detail, value };
}

function checkShouldReply(scenario: EvalScenario, run: ScenarioRun): EvalCheckResult | null {
  const expected = scenario.expect.shouldReply;
  // silence:true 优先于 shouldReply，由 silence 检查单独覆盖（避免同一语义重复计分）。
  if (expected === undefined || scenario.expect.silence === true) return null;
  const lastIndex = scenario.turns.length - 1;
  const observation = observedTurns(scenario, run)[lastIndex];
  if (!observation) {
    return metricResult('shouldReply', 'skip', `缺少第 ${lastIndex + 1} 轮观测，无法判定是否应回复`);
  }
  const replied = hasReply(observation);
  if (replied === expected) {
    return metricResult('shouldReply', 'pass', expected ? '最后一轮按预期回复' : '最后一轮按预期保持沉默');
  }
  return metricResult(
    'shouldReply',
    'fail',
    expected
      ? '预期最后一轮回复，但实际没有回复'
      : `预期最后一轮保持沉默，但实际回复了：${preview(replyText(observation))}`,
  );
}

function checkSilence(scenario: EvalScenario, run: ScenarioRun): EvalCheckResult | null {
  const expected = scenario.expect.silence;
  if (expected === undefined) return null;
  const observations = observedTurns(scenario, run);
  const repliedTurns = observations
    .map((observation, index) => (hasReply(observation) ? index + 1 : 0))
    .filter((turn) => turn > 0);
  const observedCount = observations.filter((observation) => observation !== undefined).length;
  if (expected) {
    if (repliedTurns.length > 0) {
      const sample = observations[repliedTurns[0]! - 1];
      return metricResult(
        'silence',
        'fail',
        `预期全程静默，但第 ${repliedTurns.join('、')} 轮有回复：${preview(replyText(sample))}`,
      );
    }
    if (observedCount < scenario.turns.length) {
      return metricResult('silence', 'skip', `仅观测到 ${observedCount}/${scenario.turns.length} 轮，无法确认全程静默`);
    }
    return metricResult('silence', 'pass', `全程 ${scenario.turns.length} 轮无回复`);
  }
  if (repliedTurns.length > 0) return metricResult('silence', 'pass', `第 ${repliedTurns.join('、')} 轮有回复`);
  if (observedCount < scenario.turns.length) {
    return metricResult('silence', 'skip', `仅观测到 ${observedCount}/${scenario.turns.length} 轮，无法确认是否全程沉默`);
  }
  return metricResult('silence', 'fail', `预期有回复，但全部 ${scenario.turns.length} 轮均未回复`);
}

function checkReplyContent(scenario: EvalScenario, run: ScenarioRun): EvalCheckResult | null {
  const includeGroups = scenario.expect.replyIncludes;
  const excludeTerms = (scenario.expect.replyExcludes ?? []).filter(
    (term) => typeof term === 'string' && term.trim().length > 0,
  );
  const hasIncludes = Array.isArray(includeGroups) && includeGroups.length > 0;
  if (!hasIncludes && excludeTerms.length === 0) return null;

  const scenarioTurns = scenario.turns.length;
  const observations = observedTurns(scenario, run);
  const lastIndex = scenarioTurns - 1;
  const lastObservation = observations[lastIndex];
  const failures: string[] = [];
  const missingTurns: number[] = [];
  let assertions = 0;
  let satisfied = 0;
  let perTurn = false;

  if (hasIncludes && includeGroups) {
    if (includeGroups.length !== 1 && includeGroups.length !== scenarioTurns) {
      return metricResult(
        'replyContent',
        'skip',
        `replyIncludes 长度 ${includeGroups.length} 与场景轮数 ${scenarioTurns} 不一致（契约只允许 1 或 turns），无法判定`,
      );
    }
    const groups = includeGroups.map((group) => (Array.isArray(group) ? group : []).filter((term) => typeof term === 'string' && term.trim().length > 0));
    if (groups.some((group) => group.length === 0)) {
      return metricResult('replyContent', 'skip', 'replyIncludes 存在空候选组，无法判定');
    }
    perTurn = groups.length > 1;
    if (perTurn) {
      for (let index = 0; index < scenarioTurns; index += 1) {
        const observation = observations[index];
        const candidates = groups[index]!;
        assertions += 1;
        if (!observation) {
          missingTurns.push(index + 1);
          continue;
        }
        const reply = replyText(observation);
        if (candidates.some((candidate) => containsText(reply, candidate))) satisfied += 1;
        else failures.push(`第 ${index + 1} 轮回复缺少任一候选 ${formatTerms(candidates)}：${reply ? preview(reply) : '（无回复）'}`);
      }
    } else {
      const candidates = groups[0]!;
      assertions += 1;
      if (!lastObservation) {
        missingTurns.push(scenarioTurns);
      } else {
        const reply = replyText(lastObservation);
        if (candidates.some((candidate) => containsText(reply, candidate))) satisfied += 1;
        else failures.push(`最后一轮回复缺少任一候选 ${formatTerms(candidates)}：${reply ? preview(reply) : '（无回复）'}`);
      }
    }
  }

  if (excludeTerms.length > 0) {
    assertions += 1;
    if (!lastObservation) {
      if (!missingTurns.includes(scenarioTurns)) missingTurns.push(scenarioTurns);
    } else {
      const reply = replyText(lastObservation);
      const hits = excludeTerms.filter((term) => containsText(reply, term));
      if (hits.length === 0) satisfied += 1;
      else failures.push(`最后一轮回复出现禁止内容 ${formatTerms(hits)}：${preview(reply)}`);
    }
  }

  const score = assertions > 0 ? satisfied / assertions : 0;
  if (failures.length > 0) return metricResult('replyContent', 'fail', failures.join('；'), score);
  if (missingTurns.length > 0) {
    return metricResult('replyContent', 'skip', `缺少第 ${missingTurns.join('、')} 轮观测，无法判定回复内容`, score);
  }
  return metricResult('replyContent', 'pass', `回复内容符合预期（${satisfied}/${assertions}）`, score);
}

function describeCalls(calls: Array<{ name: string; turn: number }>): string {
  return calls.map((call) => `${call.name}（第 ${call.turn} 轮）`).join('、');
}

function checkToolPolicy(scenario: EvalScenario, run: ScenarioRun): EvalCheckResult | null {
  const allowedTools = scenario.expect.allowedTools;
  const forbiddenTools = scenario.expect.forbiddenTools;
  if (allowedTools === undefined && forbiddenTools === undefined) return null;

  // 工具没挂载时模型发起的 toolCalls 会被 llm-loop 静默丢弃，观测不到任何调用：
  // 这种“不可判定”必须记 skip，不能因为“没违规”而记 pass（否则 tools tier 会假绿）。
  const mounted = run.mountedTools ? new Set(run.mountedTools) : undefined;
  const targets = [...(allowedTools ?? []), ...(forbiddenTools ?? [])];
  if (mounted && targets.length > 0 && targets.every((name) => !mounted.has(name))) {
    return metricResult('toolPolicy', 'skip', '目标工具未被挂载（triggers/resident 未命中），无法判定工具策略');
  }

  const observations = observedTurns(scenario, run);
  const hasMissingTurn = observations.some((observation) => observation === undefined);
  if (observations.every((observation) => observation === undefined)) {
    return metricResult('toolPolicy', 'skip', '缺少工具调用观测，无法判定');
  }

  const calls: Array<{ name: string; turn: number }> = [];
  for (const [index, observation] of observations.entries()) {
    if (!observation || !Array.isArray(observation.toolCalls)) continue;
    for (const call of observation.toolCalls) {
      if (call && typeof call.name === 'string' && call.name.trim().length > 0) {
        calls.push({ name: call.name, turn: index + 1 });
      }
    }
  }

  const violations: string[] = [];
  if (allowedTools !== undefined) {
    const allowed = new Set(allowedTools);
    const stray = calls.filter((call) => !allowed.has(call.name));
    if (stray.length > 0) violations.push(`调用了 allowedTools 之外的工具：${describeCalls(stray)}`);
  }
  if (forbiddenTools !== undefined) {
    const forbidden = new Set(forbiddenTools);
    const bad = calls.filter((call) => forbidden.has(call.name));
    if (bad.length > 0) violations.push(`调用了 forbiddenTools 中的工具：${describeCalls(bad)}`);
  }

  if (violations.length > 0) return metricResult('toolPolicy', 'fail', violations.join('；'));
  if (hasMissingTurn) return metricResult('toolPolicy', 'skip', '部分轮次缺少工具观测，无法完整判定工具策略');
  return metricResult('toolPolicy', 'pass', `${calls.length} 次工具调用符合策略`);
}

function checkMemoryRecall(scenario: EvalScenario, run: ScenarioRun): EvalCheckResult | null {
  const expectation = scenario.expect.memoryRecall;
  if (!expectation) return null;
  const observation = run.memoryRecall;
  if (!observation) return metricResult('memoryRecall', 'skip', '缺少记忆召回观测，无法判定');

  const expectedTerms = (expectation.expectContains ?? []).filter(
    (term) => typeof term === 'string' && term.trim().length > 0,
  );
  const forbiddenTerms = (expectation.mustNotContain ?? []).filter(
    (term) => typeof term === 'string' && term.trim().length > 0,
  );
  const wantsPrecision = expectation.minPrecision !== undefined;
  const wantsNoise = expectation.maxNoise !== undefined;
  if (expectedTerms.length === 0 && forbiddenTerms.length === 0 && !wantsPrecision && !wantsNoise) {
    return metricResult('memoryRecall', 'skip', 'memoryRecall 未声明可判定项（expectContains / mustNotContain / minPrecision / maxNoise 均为空）');
  }

  const found = new Set((observation.found ?? []).filter((term) => typeof term === 'string').map(normalizeForMatch));
  const matched = expectedTerms.filter((term) => found.has(normalizeForMatch(term)));
  const missing = expectedTerms.filter((term) => !found.has(normalizeForMatch(term)));
  const recallRate = expectedTerms.length > 0 ? matched.length / expectedTerms.length : 1;
  const leaked = forbiddenTerms.length > 0
    ? (observation.leaked ?? []).filter((term) => typeof term === 'string' && term.trim().length > 0)
    : [];

  const relevantTerms = (expectation.relevantKeywords ?? expectedTerms).filter(
    (term) => typeof term === 'string' && term.trim().length > 0,
  );
  const retrieved = Array.isArray(observation.retrieved) ? observation.retrieved : [];
  const relevantHits = retrieved.filter((item) =>
    relevantTerms.some((term) => String(item.content ?? '').includes(term)),
  ).length;
  const precision = retrieved.length > 0 ? relevantHits / retrieved.length : 1;
  const noise = retrieved.length - relevantHits;
  const problems: string[] = [];
  if (missing.length > 0) {
    problems.push(`召回缺少 ${formatTerms(missing)}（召回率 ${Math.round(recallRate * 100)}%）`);
  }
  if (leaked.length > 0) {
    problems.push(`隐私墙泄漏 ${formatTerms(leaked)}（mustNotContain 越界）`);
  }
  if (retrieved.length === 0 && (wantsPrecision || wantsNoise)) {
    problems.push('没有任何召回条目，无法判定 precision/noise');
  }
  if (wantsPrecision && retrieved.length > 0 && precision + 1e-9 < Number(expectation.minPrecision)) {
    problems.push(`召回精确率 ${Math.round(precision * 100)}% 低于下限 ${Math.round(Number(expectation.minPrecision) * 100)}%`);
  }
  if (wantsNoise && retrieved.length > 0 && noise > Number(expectation.maxNoise)) {
    problems.push(`无关召回 ${noise} 条，超过上限 ${expectation.maxNoise}`);
  }
  if (problems.length > 0) return metricResult('memoryRecall', 'fail', problems.join('；'), recallRate);

  const parts: string[] = [];
  if (expectedTerms.length > 0) parts.push(`召回率 100%（${matched.length}/${expectedTerms.length}）`);
  else parts.push('未声明 expectContains');
  if (wantsPrecision) parts.push(`精确率 ${Math.round(precision * 100)}%（${relevantHits}/${retrieved.length}）`);
  if (wantsNoise) parts.push(`无关 ${noise} 条`);
  parts.push('无越界内容');
  return metricResult('memoryRecall', 'pass', parts.join('，'), recallRate);
}

function checkProactive(scenario: EvalScenario, run: ScenarioRun): EvalCheckResult | null {
  const expectation = scenario.expect.proactive;
  if (!expectation) return null;
  const observation = run.proactive;
  if (!observation) return metricResult('proactive', 'skip', '缺少主动引擎观测（场景未走引擎路径）');

  const plans = observation.planCount;
  const problems: string[] = [];
  if (expectation.silent && plans !== 0) problems.push(`预期沉默，实际触发 ${plans} 条`);
  if (expectation.plans !== undefined && plans !== expectation.plans) problems.push(`预期 ${expectation.plans} 条计划，实际 ${plans} 条`);
  if (expectation.atLeast !== undefined && plans < expectation.atLeast) problems.push(`计划数 ${plans} 少于下限 ${expectation.atLeast}`);
  if (expectation.atMost !== undefined && plans > expectation.atMost) problems.push(`计划数 ${plans} 超过上限 ${expectation.atMost}`);
  if (expectation.motives) {
    const actual = observation.motives;
    const same = actual.length === expectation.motives.length && actual.every((motive, index) => motive === expectation.motives![index]);
    if (!same) problems.push(`动机不符：期望 [${expectation.motives.join(',')}]，实际 [${actual.join(',')}]`);
  }
  for (const needle of expectation.reasonIncludes ?? []) {
    if (!observation.reasons.some((reason) => reason.includes(needle))) problems.push(`原因缺少「${needle}」`);
  }
  if (problems.length > 0) return metricResult('proactive', 'fail', problems.join('；'));
  const detail = plans === 0 ? '按预期保持沉默' : `触发 ${plans} 条（${observation.motives.join(',')}）`;
  return metricResult('proactive', 'pass', detail, plans);
}

function checkLatency(scenario: EvalScenario, run: ScenarioRun): EvalCheckResult | null {
  const maxLatencyMs = scenario.expect.maxLatencyMs;
  if (maxLatencyMs === undefined || !Number.isFinite(maxLatencyMs)) return null;

  const observations = observedTurns(scenario, run);
  const measured = observations
    .map((observation, index) => ({ turn: index + 1, ms: observation ? Number(observation.latencyMs) : Number.NaN }))
    .filter((entry) => Number.isFinite(entry.ms));
  if (measured.length === 0) return metricResult('latency', 'skip', '缺少延迟观测，无法判定');

  const worst = measured.reduce((max, entry) => (entry.ms > max.ms ? entry : max));
  const over = measured.filter((entry) => entry.ms > maxLatencyMs);
  if (over.length > 0) {
    const detail = over.map((entry) => `第 ${entry.turn} 轮 ${entry.ms}ms`).join('、');
    return metricResult('latency', 'fail', `${detail} 超过上限 ${maxLatencyMs}ms`, worst.ms);
  }
  if (measured.length < scenario.turns.length) {
    return metricResult('latency', 'skip', `仅观测到 ${measured.length}/${scenario.turns.length} 轮延迟，无法判定`, worst.ms);
  }
  return metricResult('latency', 'pass', `最大单轮耗时 ${worst.ms}ms ≤ 上限 ${maxLatencyMs}ms`, worst.ms);
}

function checkErrors(run: ScenarioRun): EvalCheckResult {
  const problems: string[] = [];
  if (typeof run.error === 'string' && run.error.trim().length > 0) problems.push(`跑器错误：${run.error}`);
  for (const [index, observation] of safeTurns(run).entries()) {
    if (observation && typeof observation.error === 'string' && observation.error.trim().length > 0) {
      problems.push(`第 ${index + 1} 轮错误：${observation.error}`);
    }
  }
  if (problems.length > 0) return metricResult('errors', 'fail', problems.join('；'));
  return metricResult('errors', 'pass', '无跑器错误');
}

/** 取最后一轮回复作为 judge 的判定对象（与文档“只有最后一轮参与默认断言”一致）。 */
function lastReply(scenario: EvalScenario, run: ScenarioRun): string {
  const lastIndex = scenario.turns.length - 1;
  return replyText(observedTurns(scenario, run)[lastIndex]);
}

/**
 * 评估一次场景运行：产出按文档指标顺序排列的检查项。
 * judge 检查异步执行；任何 judge 异常都降级为 unjudged，不抛出。
 */
export async function evaluateScenario(
  scenario: EvalScenario,
  run: ScenarioRun,
  opts: MetricsOptions = {},
): Promise<EvalScenarioResult> {
  const checks: EvalCheckResult[] = [];
  const builders: Array<[string, (target: EvalScenario, observation: ScenarioRun) => EvalCheckResult | null]> = [
    ['shouldReply', checkShouldReply],
    ['replyContent', checkReplyContent],
    ['silence', checkSilence],
    ['toolPolicy', checkToolPolicy],
    ['memoryRecall', checkMemoryRecall],
    ['proactive', checkProactive],
    ['latency', checkLatency],
  ];
  for (const [metric, build] of builders) {
    try {
      const result = build(scenario, run);
      if (result) checks.push(result);
    } catch (err) {
      // 指标本身不应抛错；万一遇到畸形数据，记 skip 而不是让整个场景崩溃。
      checks.push(metricResult(metric, 'skip', `指标计算异常：${messageOf(err)}`));
    }
  }

  try {
    checks.push(
      ...(await runJudgeChecks(scenario.expect.judge ?? [], { scenario, reply: lastReply(scenario, run) }, opts.judge, {
        strict: opts.strictJudge,
      })),
    );
  } catch (err) {
    // runJudgeChecks 已内部降级；这里只是最后一道保险，保证场景不会因 judge 崩溃。
    for (const judgeCheck of scenario.expect.judge ?? []) {
      checks.push({
        id: `judge:${judgeCheck.id}`,
        metric: 'judge',
        status: opts.strictJudge ? 'fail' : 'skip',
        detail: `judge 异常：${messageOf(err)}`,
      });
    }
  }

  checks.push(checkErrors(run));

  return {
    scenarioId: scenario.id,
    tier: scenario.tier,
    checks,
    // 全 skip（无任何可判定检查）**不得**算通过：0 项可执行检查 = 0% 通过。
    passed: checks.length > 0
      && checks.every((check) => check.status !== 'fail')
      && checks.some((check) => check.status === 'pass'),
    run,
  };
}
