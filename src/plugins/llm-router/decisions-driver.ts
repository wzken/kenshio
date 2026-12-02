import type { JudgeAnswer, JudgeQuestion, JudgeRequest, LlmUsage } from '../../contracts.ts';
import { createDeadline } from '../../engine/timeout.ts';
import type { EndpointConfig, ModelCapabilities, ModelCatalogEntry } from './catalog.ts';
import { resolveGeminiBase } from './gemini-driver.ts';
import { fetchUpstream, HttpStatusError, LLM_ERROR_CODES, LlmRequestError } from './openai-driver.ts';

/**
 * Gemini Decisions API 驱动（`gemini-decision-1`）。
 *
 * 与 `judge.ts` 的差异：Decisions API 不生成自由文本，而是对「是/否、单选、评分」
 * 三类封闭问题一次前向打分并返回校准概率，所以 judge 命中决策模型时必须走这里，
 * 不能复用 generateContent。接口文档：AI Studio `gemini-decision-1` / Decisions API（v1beta）。
 */

const DECISIONS_PATH = '/decisions';
const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * 决策模型判定：
 * - `gemini-decision*`（Gemini Decisions API）
 * - `typesafe/jev*` / `jev-*` / `*decision-*`（AnyJev / TypeSafe / 自建 Decisions 网关）
 * - 目录或覆盖层显式标记 `capabilities.decision === true`
 */
export function isDecisionModel(
  modelId: string,
  entry?: ModelCatalogEntry | ModelCapabilities | { capabilities?: ModelCapabilities } | null,
): boolean {
  const capabilities =
    entry && typeof entry === 'object' && 'capabilities' in entry
      ? (entry as { capabilities?: ModelCapabilities }).capabilities
      : (entry as ModelCapabilities | undefined);
  if (capabilities?.decision === true) return true;

  const normalized = String(modelId ?? '')
    .replace(/^models\//i, '')
    .trim()
    .toLowerCase();
  if (!normalized) return false;
  return (
    /^gemini-decision/.test(normalized) ||
    /(^|[/:_-])jev($|[/:_-])/.test(normalized) ||
    /(^|[/:_-])decision($|[/:_-])/.test(normalized)
  );
}

interface DecisionsAnswer {
  type?: string;
  noul?: number;
  choice?: string;
  score?: number;
  confidence?: number;
  probabilities?: Record<string, number>;
  legend?: string[];
}

export interface DecisionsCallOptions {
  endpoint: EndpointConfig;
  modelId: string;
  modelUid: string;
  request: JudgeRequest;
  fetchImpl: typeof fetch;
  onUsage?: (usage: LlmUsage) => void;
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function buildQuestions(questions: Record<string, JudgeQuestion>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, question] of Object.entries(questions)) {
    if (question.kind === 'boolean') {
      out[key] = { type: 'noul', instructions: question.instruction };
    } else if (question.kind === 'choice') {
      out[key] = { type: 'choice', instructions: question.instruction, criteria: question.criteria };
    } else {
      out[key] = { type: 'score', instructions: question.instruction, criteria: question.criteria };
    }
  }
  return out;
}

function extractAnswers(data: unknown): Record<string, unknown> | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const raw = data as Record<string, unknown>;
  if (raw.answers && typeof raw.answers === 'object' && !Array.isArray(raw.answers)) {
    return raw.answers as Record<string, unknown>;
  }
  for (const wrapper of ['result', 'output', 'data']) {
    const inner = raw[wrapper];
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      const answers = (inner as Record<string, unknown>).answers;
      if (answers && typeof answers === 'object' && !Array.isArray(answers)) {
        return answers as Record<string, unknown>;
      }
    }
  }
  return undefined;
}

function parseAnswers(
  data: unknown,
  questions: Record<string, JudgeQuestion>,
): Record<string, JudgeAnswer> {
  const answers = extractAnswers(data);
  if (!answers) throw new Error('决策接口返回缺少 answers');
  const out: Record<string, JudgeAnswer> = {};
  for (const [key, question] of Object.entries(questions)) {
    const raw = answers[key] as DecisionsAnswer | undefined;
    if (!raw || typeof raw !== 'object') throw new Error(`决策接口缺少问题 "${key}" 的答案`);
    if (question.kind === 'boolean') {
      out[key] = { kind: 'boolean', probability: clamp(raw.noul, 0, 1, 0.5) };
      continue;
    }
    const confidence = clamp(raw.confidence, 0, 1, 0.8);
    if (question.kind === 'choice') {
      const allowed = Object.keys(question.criteria);
      let choice = typeof raw.choice === 'string' ? raw.choice : '';
      const probabilities: Record<string, number> = {};
      if (raw.probabilities && typeof raw.probabilities === 'object') {
        for (const [option, value] of Object.entries(raw.probabilities)) {
          if (allowed.includes(option)) probabilities[option] = clamp(value, 0, 1, 0);
        }
      }
      if (!allowed.includes(choice)) {
        choice = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
      }
      if (!choice) throw new Error(`决策接口的 "${key}" 选项不在允许集合内`);
      out[key] = { kind: 'choice', choice, confidence, ...(Object.keys(probabilities).length > 0 ? { probabilities } : {}) };
      continue;
    }
    // score：API 的 criteria 从 0 编号，judge 契约是 1..N（低→高）。
    const maxScore = Math.max(2, question.criteria.length);
    let score = Number(raw.score);
    if (!Number.isFinite(score) && raw.probabilities) {
      const entries = Object.entries(raw.probabilities)
        .map(([level, probability]) => [Number(level), Number(probability)] as const)
        .filter(([level, probability]) => Number.isFinite(level) && Number.isFinite(probability));
      const total = entries.reduce((sum, [, probability]) => sum + probability, 0);
      // 用 0 起编号算加权期望，最后统一 +1 映射到契约的 1..N，避免重复加一。
      if (total > 0) score = entries.reduce((sum, [level, probability]) => sum + level * probability, 0) / total;
    }
    out[key] = { kind: 'score', score: clamp(Number.isFinite(score) ? score + 1 : 1, 1, maxScore, 1), confidence };
  }
  return out;
}

export interface DecisionCallOptions extends DecisionsCallOptions {
  /** 缺省按 endpoint.protocol 推断；显式传入可用于单测。 */
  protocol?: 'gemini' | 'openai';
}

function decisionAuthHeaders(endpoint: EndpointConfig, protocol: 'gemini' | 'openai'): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(endpoint.headers ?? {}),
  };
  if (!endpoint.apiKey) return headers;
  if (protocol === 'gemini') headers['x-goog-api-key'] = endpoint.apiKey;
  else headers.Authorization = `Bearer ${endpoint.apiKey}`;
  return headers;
}

function decisionEndpoint(endpoint: EndpointConfig, protocol: 'gemini' | 'openai'): string {
  if (protocol === 'gemini') return `${resolveGeminiBase(endpoint.baseUrl)}${DECISIONS_PATH}`;
  return `${endpoint.baseUrl.replace(/\/+$/, '')}${DECISIONS_PATH}`;
}

/**
 * 通用 Decisions 调用：
 * - Gemini：`x-goog-api-key` + `{base}/decisions`
 * - OpenAI 兼容（OpenRouter / TypeSafe / AnyJev / 自建网关）：`Authorization: Bearer` + `POST {base}/decisions`
 *
 * 两者共用 `{ model, input, questions } → { answers }` 的 Noul / Choice / Score 结构。
 */
export async function callDecisionModel(opts: DecisionCallOptions): Promise<Record<string, JudgeAnswer>> {
  const startedAt = Date.now();
  const protocol = opts.protocol ?? (opts.endpoint.protocol === 'gemini' ? 'gemini' : 'openai');
  if (protocol !== 'gemini' && protocol !== 'openai') {
    throw new Error(`协议 "${opts.endpoint.protocol}" 不支持 Decisions 接口`);
  }
  const modelName = opts.modelId.replace(/^models\//i, '').trim();
  const payload = {
    model: modelName,
    input: typeof opts.request.state === 'string' ? opts.request.state : JSON.stringify(opts.request.state ?? null),
    questions: buildQuestions(opts.request.questions),
  };
  const deadline = createDeadline(opts.request.signal, DEFAULT_TIMEOUT_MS, 'DECISIONS_TIMEOUT');
  try {
    const resp = await fetchUpstream(opts.fetchImpl, decisionEndpoint(opts.endpoint, protocol), {
      method: 'POST',
      headers: decisionAuthHeaders(opts.endpoint, protocol),
      body: JSON.stringify(payload),
      signal: deadline.signal,
    });
    if (!resp.ok) {
      throw new HttpStatusError(
        resp.status,
        await resp.text().catch(() => ''),
        resp.headers.get('retry-after'),
      );
    }
    const data = await resp.json().catch((error: unknown) => {
      if (!(error instanceof SyntaxError)) throw error;
      throw new LlmRequestError('Decisions endpoint returned invalid JSON', { code: LLM_ERROR_CODES.MALFORMED_RESPONSE });
    }) as Record<string, unknown>;
    let answers: Record<string, JudgeAnswer>;
    try {
      answers = parseAnswers(data, opts.request.questions);
    } catch {
      throw new LlmRequestError('Decisions endpoint returned an invalid answer', { code: LLM_ERROR_CODES.MALFORMED_RESPONSE });
    }
    const usage = (data.usage && typeof data.usage === 'object' ? data.usage : {}) as Record<string, unknown>;
    const promptTokens =
      Number(usage.total_input_tokens ?? usage.prompt_tokens ?? usage.promptTokenCount ?? usage.input_tokens ?? 0) || 0;
    const completionTokens =
      Number(usage.total_output_tokens ?? usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
    opts.onUsage?.({
      modelUid: opts.modelUid,
      task: 'judge',
      sessionId: 'sys:judge',
      promptTokens,
      cachedTokens: 0,
      completionTokens,
      latencyMs: Date.now() - startedAt,
    });
    return answers;
  } finally {
    deadline.dispose();
  }
}

/** 兼容旧名称：Gemini 专用入口（现在按 endpoint.protocol 自动选择协议）。 */
export function callGeminiDecisions(opts: DecisionsCallOptions): Promise<Record<string, JudgeAnswer>> {
  return callDecisionModel({ ...opts, protocol: 'gemini' });
}
