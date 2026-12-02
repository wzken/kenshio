/**
 * 评估 judge 封装（M1）：把场景里的 `EvalJudgeCheck[]` 映射为 `JudgeQuestion`，
 * 调用注入的 judge 函数（通常是 `ctx.llm.judge()` 或 stub），按阈值判定为
 * `EvalCheckResult`。规范见 `docs/architecture/EVAL-SYSTEM.md` §5。
 *
 * 失败降级原则：judge 不可用 / 抛错 / 超时 / 返回畸形答案一律记为 unjudged
 * （默认 status='skip'，`strict` 时 status='fail'），**绝不让整个场景崩溃**。
 */
import type { JudgeAnswer, JudgeQuestion, JudgeRequest } from '../contracts.ts';
import type { EvalCheckResult, EvalJudgeCheck, EvalScenario } from './types.ts';

/** 评估用 judge 调用签名；与 `LlmService.judge` 结构兼容，便于注入 llm-router 或 stub。 */
export type JudgeFn = (req: JudgeRequest) => Promise<Record<string, JudgeAnswer>>;

export interface JudgeContext {
  scenario: EvalScenario;
  /** 参与判定的回复文本（按文档默认语义取最后一轮）。 */
  reply: string;
}

export interface JudgeOptions {
  /** judge 不可用时记为失败而不是跳过（对应 CLI `--strict-judge`）。 */
  strict?: boolean;
}

/** 默认达标阈值：boolean 用概率、choice 用置信度、score 用原始分（1..N）。 */
export const DEFAULT_JUDGE_THRESHOLD = 0.6;

/**
 * 单个场景的 judge 超时上限；超时按 unjudged 处理，避免 judge 挂起拖死整轮评估
 * （跑器单场景预算 30s，这里留出余量）。
 */
export const JUDGE_TIMEOUT_MS = 10_000;

interface QuestionSpec {
  check: EvalJudgeCheck;
  question: JudgeQuestion;
  threshold: number;
  /** choice 题允许的选项 key（答案必须落在其中）。 */
  allowedChoices: string[];
  /** choice 题的唯一期望选项 key（严格比对，不再“命中任一选项即过”）。 */
  expectedChoice?: string;
  /** score 题的最大分（1..N）。 */
  maxScore?: number;
}

interface MeasuredAnswer {
  value: number;
  label?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

function criteriaToArray(criteria: EvalJudgeCheck['criteria']): string[] {
  if (!criteria) return [];
  if (Array.isArray(criteria)) {
    return criteria.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  }
  if (!isRecord(criteria)) return [];
  return Object.values(criteria).filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function scoreCriteria(criteria: EvalJudgeCheck['criteria']): string[] {
  return criteriaToArray(criteria);
}

/** choice 的 criteria 允许 record（key 即选项）或 string[]（按顺序编号 1..N）。 */
function choiceCriteria(criteria: EvalJudgeCheck['criteria']): Record<string, string> {
  if (!criteria) return {};
  if (Array.isArray(criteria)) {
    const record: Record<string, string> = {};
    for (const [index, item] of criteria.entries()) {
      if (typeof item === 'string' && item.trim().length > 0) record[String(index + 1)] = item;
    }
    return record;
  }
  if (!isRecord(criteria)) return {};
  const record: Record<string, string> = {};
  for (const [key, value] of Object.entries(criteria)) {
    if (typeof value === 'string' && value.trim().length > 0) record[key] = value;
  }
  return record;
}

/** 把场景检查项映射为 judge 契约题型；配置不合法时抛错，由调用方按 unjudged 处理。 */
export function toJudgeQuestion(check: EvalJudgeCheck): JudgeQuestion {
  if (check.kind === 'boolean') {
    const lines = criteriaToArray(check.criteria);
    return {
      kind: 'boolean',
      instruction: lines.length > 0 ? `${check.instruction}\n判定标准：${lines.join('；')}` : check.instruction,
    };
  }
  if (check.kind === 'choice') {
    const criteria = choiceCriteria(check.criteria);
    if (Object.keys(criteria).length === 0) throw new Error('choice 型 judge 需要至少一个 criteria 选项');
    return { kind: 'choice', instruction: check.instruction, criteria };
  }
  const criteria = scoreCriteria(check.criteria);
  if (criteria.length === 0) throw new Error('score 型 judge 需要 criteria 分级描述');
  return { kind: 'score', instruction: check.instruction, criteria };
}

/**
 * 阈值语义（与 `EvalJudgeCheck.threshold` 注释一致）：
 * - boolean 比较 probability；
 * - choice 比较 confidence，但**同时必须命中 expectedOption**（只做置信度门会让
 *   “答错但很自信”恒过）；
 * - score 比较 1..N 的原始分。
 */
function thresholdOf(check: EvalJudgeCheck): number {
  const threshold = check.threshold;
  if (typeof threshold !== 'number' || !Number.isFinite(threshold)) return DEFAULT_JUDGE_THRESHOLD;
  const max = check.kind === 'score' && Array.isArray(check.criteria)
    ? Math.max(2, check.criteria.length)
    : 1;
  if (threshold <= 0 || threshold > max) {
    throw new Error(`judge "${check.id}" 的 threshold=${threshold} 超出合法区间 (0, ${max}]`);
  }
  return threshold;
}

/** 把 `expectedOption`（key 或 label）解析成 criteria 的 canonical key。 */
function resolveExpectedChoice(expected: string | undefined, criteria: Record<string, string>): string | undefined {
  const value = String(expected ?? '').trim();
  if (!value) return undefined;
  if (Object.prototype.hasOwnProperty.call(criteria, value)) return value;
  const byLabel = Object.entries(criteria).find(([, label]) => label === value);
  return byLabel?.[0];
}

function buildSpec(check: EvalJudgeCheck): QuestionSpec {
  if (!check || typeof check !== 'object') throw new Error('judge 检查项必须是对象');
  if (typeof check.id !== 'string' || check.id.trim().length === 0) throw new Error('judge 检查项 id 不能为空');
  if (check.kind !== 'boolean' && check.kind !== 'choice' && check.kind !== 'score') {
    throw new Error(`未知 judge 类型：${String(check.kind)}`);
  }
  const question = toJudgeQuestion(check);
  const expectedChoice = question.kind === 'choice'
    ? resolveExpectedChoice(check.expectedOption, question.criteria)
    : undefined;
  if (question.kind === 'choice' && !expectedChoice) {
    throw new Error(`choice 型 judge "${check.id}" 的 expectedOption 不在 criteria 选项内`);
  }
  return {
    check,
    question,
    threshold: thresholdOf(check),
    allowedChoices: question.kind === 'choice' ? Object.keys(question.criteria) : [],
    ...(expectedChoice ? { expectedChoice } : {}),
    maxScore: question.kind === 'score' ? Math.max(2, question.criteria.length) : undefined,
  };
}

/**
 * 构造给 judge 的状态：只放回答所需的对话上下文，**不放 expect**（否则等于把答案告诉 judge，
 * 也会把阈值/隐私候选带进模型请求）。
 */
function buildState(ctx: JudgeContext): Record<string, unknown> {
  const scenario = ctx.scenario;
  return {
    scenarioId: scenario.id,
    tier: scenario.tier,
    chatType: scenario.session.chatType,
    turns: scenario.turns.map((turn) => turn.text),
    reply: ctx.reply,
  };
}

function matchChoice(candidate: string, allowed: string[]): string | undefined {
  if (allowed.includes(candidate)) return candidate;
  const normalized = candidate.trim().toLowerCase();
  return allowed.find((key) => key.toLowerCase() === normalized);
}

function measureBoolean(raw: unknown): number | undefined {
  if (typeof raw === 'boolean') return raw ? 0.95 : 0.05;
  if (typeof raw === 'number') return clamp01(raw);
  if (!isRecord(raw)) return undefined;
  if (typeof raw.probability === 'number') return clamp01(raw.probability);
  if (typeof raw.value === 'boolean') return raw.value ? 0.95 : 0.05;
  return undefined;
}

function measureChoice(raw: unknown, allowed: string[]): MeasuredAnswer | undefined {
  if (typeof raw === 'string') {
    const matched = matchChoice(raw, allowed);
    // 纯字符串答案没有置信度信息，沿用 llm-router judge 的兜底 0.8。
    return matched ? { value: 0.8, label: matched } : undefined;
  }
  if (!isRecord(raw)) return undefined;

  let probabilities: Record<string, number> | undefined;
  if (isRecord(raw.probabilities)) {
    const parsed: Record<string, number> = {};
    for (const [key, value] of Object.entries(raw.probabilities)) {
      const matched = matchChoice(key, allowed);
      if (matched && typeof value === 'number' && Number.isFinite(value)) parsed[matched] = clamp01(value);
    }
    if (Object.keys(parsed).length > 0) probabilities = parsed;
  }

  let chosen: string | undefined;
  if (typeof raw.choice === 'string') {
    chosen = matchChoice(raw.choice, allowed);
    if (!chosen) return undefined;
  } else if (probabilities) {
    chosen = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0]?.[0];
  }
  if (!chosen) return undefined;

  let confidence: number;
  if (typeof raw.confidence === 'number') confidence = clamp01(raw.confidence);
  else if (probabilities && typeof probabilities[chosen] === 'number') confidence = probabilities[chosen];
  else confidence = 0.8;
  return { value: confidence, label: chosen };
}

function measureScore(raw: unknown, maxScore: number): MeasuredAnswer | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return { value: clamp(raw, 1, maxScore) };
  if (!isRecord(raw)) return undefined;
  if (typeof raw.score === 'number' && Number.isFinite(raw.score)) return { value: clamp(raw.score, 1, maxScore) };
  if (Array.isArray(raw.probabilities) && raw.probabilities.length === maxScore) {
    const numbers = raw.probabilities.map((value) => (typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0));
    const total = numbers.reduce((sum, value) => sum + value, 0);
    if (total > 0) {
      const expected = numbers.reduce((sum, probability, index) => sum + (index + 1) * (probability / total), 0);
      return { value: clamp(expected, 1, maxScore) };
    }
  }
  return undefined;
}

function measureAnswer(spec: QuestionSpec, raw: unknown): MeasuredAnswer | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (spec.question.kind === 'boolean') {
    const value = measureBoolean(raw);
    return value === undefined ? undefined : { value };
  }
  if (spec.question.kind === 'choice') return measureChoice(raw, spec.allowedChoices);
  return measureScore(raw, spec.maxScore ?? 2);
}

function describeMeasured(spec: QuestionSpec, measured: MeasuredAnswer): string {
  const value = Number(measured.value.toFixed(3));
  if (spec.check.kind === 'score') return `score ${value}/${spec.maxScore ?? '?'}`;
  if (spec.check.kind === 'choice') {
    return `confidence ${value}（choice=${measured.label ?? '?'}，期望 ${spec.expectedChoice ?? '?'}）`;
  }
  return `probability ${value}`;
}

function unjudged(check: EvalJudgeCheck, reason: string, strict: boolean): EvalCheckResult {
  return {
    id: `judge:${check.id}`,
    metric: 'judge',
    status: strict ? 'fail' : 'skip',
    detail: strict ? `judge 失败（strict）：${reason}` : `judge 不可用：${reason}（unjudged）`,
  };
}

function withTimeout(
  promise: Promise<Record<string, JudgeAnswer>>,
  timeoutMs: number,
  controller: AbortController,
): Promise<Record<string, JudgeAnswer>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`judge 超时（${timeoutMs}ms）`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * 执行一个场景的全部 judge 检查。所有检查合并成一次 `JudgeRequest`（省 Token），
 * 答案按题号一一对应；单题答案缺失/畸形只影响该题（unjudged），不影响其他题。
 */
export async function runJudgeChecks(
  checks: EvalJudgeCheck[],
  ctx: JudgeContext,
  judge?: JudgeFn,
  opts: JudgeOptions = {},
): Promise<EvalCheckResult[]> {
  const list = Array.isArray(checks) ? checks : [];
  const strict = opts.strict === true;
  if (list.length === 0) return [];

  const slots: Array<EvalCheckResult | null> = list.map(() => null);
  const specs: Array<{ index: number; spec: QuestionSpec }> = [];
  for (const [index, check] of list.entries()) {
    try {
      specs.push({ index, spec: buildSpec(check) });
    } catch (err) {
      slots[index] = unjudged(check, `judge 配置无效：${messageOf(err)}`, strict);
    }
  }
  if (slots.every((slot) => slot !== null)) return slots as EvalCheckResult[];

  if (!judge) {
    for (const { index } of specs) {
      slots[index] = unjudged(list[index]!, '未注入 judge（judge 不可用）', strict);
    }
    return slots as EvalCheckResult[];
  }

  const questions: Record<string, JudgeQuestion> = {};
  for (const [position, entry] of specs.entries()) questions[`q${position}`] = entry.spec.question;

  let answers: Record<string, JudgeAnswer> | undefined;
  let failure: string | undefined;
  try {
    const controller = new AbortController();
    const request: JudgeRequest = { questions, state: buildState(ctx), signal: controller.signal };
    const result = await withTimeout(judge(request), JUDGE_TIMEOUT_MS, controller);
    if (!isRecord(result)) failure = 'judge 返回了非对象结果';
    else answers = result as Record<string, JudgeAnswer>;
  } catch (err) {
    failure = messageOf(err);
  }

  for (const [position, entry] of specs.entries()) {
    const { index, spec } = entry;
    const check = list[index]!;
    if (failure !== undefined || !answers) {
      slots[index] = unjudged(check, failure ?? 'judge 返回空结果', strict);
      continue;
    }
    const raw = (answers as Record<string, unknown>)[`q${position}`];
    const measured = measureAnswer(spec, raw);
    if (!measured) {
      slots[index] = unjudged(check, `judge 未返回有效的 ${check.kind} 答案（题号 q${position}）`, strict);
      continue;
    }
    // choice：必须严格命中期望选项，置信度只作为“够不够确定”的门槛。
    const choiceMatched = spec.expectedChoice === undefined || measured.label === spec.expectedChoice;
    const passed = choiceMatched && measured.value >= spec.threshold;
    slots[index] = {
      id: `judge:${check.id}`,
      metric: 'judge',
      status: passed ? 'pass' : 'fail',
      detail: `${describeMeasured(spec, measured)} ${passed ? '>=' : '<'} 阈值 ${spec.threshold}${choiceMatched ? '' : '（选项不匹配）'}`,
      value: measured.value,
    };
  }

  return slots.map((slot, index) => slot ?? unjudged(list[index]!, 'judge 结果缺失', strict));
}
