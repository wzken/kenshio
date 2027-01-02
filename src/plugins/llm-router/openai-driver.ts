import type {
  ChatFinishReason,
  ChatResult,
  LlmUsage,
  ModelCallParams,
  ModelTaskRole,
  ToolSchema,
} from '../../contracts.ts';
import { createIdleWatchdog, TimeoutReason } from '../../engine/timeout.ts';
import type { EndpointConfig, ModelCapabilities, ModelQuirks } from './catalog.ts';
import { contentFilterStage, filterReason, hasFilteredContent, httpFilterStage, type FilterStage } from './content-filter.ts';
import { endpointSecretValues, redactUpstreamText } from './redaction.ts';
import type { OpenAiWireMessage } from './sanitize.ts';

export const LLM_ERROR_CODES = {
  RATE_LIMIT: 'RATE_LIMIT',
  SERVER: 'SERVER',
  TIMEOUT: 'TIMEOUT',
  TRANSPORT: 'TRANSPORT',
  EMPTY_RESPONSE: 'EMPTY_RESPONSE',
  MALFORMED_RESPONSE: 'MALFORMED_RESPONSE',
  QUOTA: 'QUOTA',
  CONTENT_FILTER: 'CONTENT_FILTER',
  AUTH: 'AUTH',
  CONTEXT_OVERFLOW: 'CONTEXT_OVERFLOW',
  INVALID_REQUEST: 'INVALID_REQUEST',
  ABORTED: 'ABORTED',
  UNKNOWN: 'UNKNOWN',
} as const;
export type LlmErrorCode = (typeof LLM_ERROR_CODES)[keyof typeof LLM_ERROR_CODES];

export const LLM_STREAM_IDLE_MS = 60_000;
export const MAX_RETRY_DELAY_MS = 10_000;

export interface LlmRequestErrorOptions {
  code: LlmErrorCode;
  filterStage?: FilterStage;
  status?: number;
  retryAfterMs?: number;
  sawEffectiveFrame?: boolean;
  secrets?: readonly string[];
}

function isRetryableCode(code: LlmErrorCode, retryAfterMs?: number): boolean {
  if (retryAfterMs !== undefined && retryAfterMs > MAX_RETRY_DELAY_MS) return false;
  return (
    code === LLM_ERROR_CODES.RATE_LIMIT ||
    code === LLM_ERROR_CODES.SERVER ||
    code === LLM_ERROR_CODES.TIMEOUT ||
    code === LLM_ERROR_CODES.TRANSPORT ||
    code === LLM_ERROR_CODES.EMPTY_RESPONSE
  );
}

export class LlmRequestError extends Error {
  readonly code: LlmErrorCode;
  readonly filterStage?: FilterStage;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly sawEffectiveFrame: boolean;
  readonly retryable: boolean;

  constructor(message: string, options: LlmRequestErrorOptions) {
    const secrets = options.secrets ?? [];
    super(redactUpstreamText(message, secrets));
    this.name = 'LlmRequestError';
    this.code = options.code;
    if (this.code === LLM_ERROR_CODES.CONTENT_FILTER) this.filterStage = options.filterStage ?? 'unknown';
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
    this.sawEffectiveFrame = options.sawEffectiveFrame === true;
    this.retryable = !this.sawEffectiveFrame && isRetryableCode(this.code, this.retryAfterMs);
  }
}

export class HttpStatusError extends LlmRequestError {
  override readonly status: number;
  readonly body: string;

  constructor(
    status: number,
    body: string,
    retryAfterHeader?: string | null,
    secrets: readonly string[] = [],
    maxBodyLength = body.length,
  ) {
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
    const filterStage = httpFilterStage(body);
    const detail = filterStage ? 'content_filter' : body.slice(0, maxBodyLength);
    super(`Upstream HTTP ${status}: ${detail.slice(0, 300)}`, {
      code: filterStage ? LLM_ERROR_CODES.CONTENT_FILTER : classifyStatusWithoutFilter(status, body),
      filterStage,
      status,
      retryAfterMs,
      secrets,
    });
    this.name = 'HttpStatusError';
    this.status = status;
    this.body = redactUpstreamText(detail, secrets);
  }
}

/**
 * HTTP 200 里才暴露的协议级失败：SSE `error` 帧、`finish_reason: content_filter`、
 * Gemini `promptFeedback.blockReason`/阻断性 `finishReason`，以及"全流零有效帧"。
 * 状态码是成功，只能由驱动/路由层显式判定为失败，否则调用方会拿到"成功空回答"。
 * `retryable` 与 HttpStatusError 同义：首帧 delta 已发出后不可重试（避免重复扣费/两段拼接）。
 */
export class UpstreamStreamError extends LlmRequestError {
  constructor(
    message: string,
    code: LlmErrorCode,
    sawEffectiveFrame: boolean,
    options: { retryAfterMs?: number; secrets?: readonly string[]; filterStage?: FilterStage } = {},
  ) {
    super(message, {
      code,
      filterStage: options.filterStage,
      sawEffectiveFrame,
      retryAfterMs: options.retryAfterMs,
      secrets: options.secrets,
    });
    this.name = 'UpstreamStreamError';
  }
}

export function isQuotaMessage(text: string): boolean {
  return /(?:insufficient[_\s-]*quota|\bquota\b|\bbalance\b|\bbilling\b|out of credits?|credit balance)/i.test(
    text,
  );
}

export function isContextOverflowMessage(status: number | undefined, text: string): boolean {
  if (status !== undefined && status !== 400 && status !== 413 && status !== 422) return false;
  return (
    /context[_ ]length[_ ]exceeded/i.test(text) ||
    /maximum context length/i.test(text) ||
    /context window/i.test(text) ||
    /prompt is too long/i.test(text) ||
    /too many tokens/i.test(text) ||
    /input (?:is )?too long/i.test(text)
  );
}

export function classifyHttpStatus(status: number, body: string): LlmErrorCode {
  return httpFilterStage(body) ? LLM_ERROR_CODES.CONTENT_FILTER : classifyStatusWithoutFilter(status, body);
}

function classifyStatusWithoutFilter(status: number, body: string): LlmErrorCode {
  if (status === 401 || status === 403) return LLM_ERROR_CODES.AUTH;
  if (status === 408) return LLM_ERROR_CODES.TIMEOUT;
  if (status === 429) {
    return isQuotaMessage(body) ? LLM_ERROR_CODES.QUOTA : LLM_ERROR_CODES.RATE_LIMIT;
  }
  if (isContextOverflowMessage(status, body)) return LLM_ERROR_CODES.CONTEXT_OVERFLOW;
  if (status >= 500) return LLM_ERROR_CODES.SERVER;
  if (status >= 400) return LLM_ERROR_CODES.INVALID_REQUEST;
  return LLM_ERROR_CODES.UNKNOWN;
}

/** Retry-After 支持秒数与 HTTP-Date；无效/过去时间按 0ms 处理。 */
export function parseRetryAfterMs(
  header: string | null | undefined,
  now = Date.now(),
): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const seconds = Number(value);
    return Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1000)) : undefined;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - now) : undefined;
}

export function isAbortLike(error: unknown): boolean {
  if (error instanceof TimeoutReason) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError' || error.name === 'TimeoutError' || error.name === 'TimeoutReason') {
    return true;
  }
  const code = (error as Error & { code?: unknown }).code;
  return (
    error.message === 'Aborted' ||
    error.message === 'This operation was aborted' ||
    code === LLM_ERROR_CODES.ABORTED ||
    code === 'ABORT_ERR'
  );
}

/** fetch 边界统一翻译网络拒绝；Abort/Timeout 原因原样保留给统一分类器。 */
export async function fetchUpstream(
  fetchImpl: typeof fetch,
  input: string | URL | Request,
  init?: RequestInit,
  secrets: readonly string[] = [],
  beforeFetch?: () => void,
): Promise<Response> {
  init?.signal?.throwIfAborted();
  beforeFetch?.();
  try {
    return await fetchImpl(input, init);
  } catch (error) {
    if (isAbortLike(error) || init?.signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new LlmRequestError(`Upstream transport failed: ${detail}`, {
      code: LLM_ERROR_CODES.TRANSPORT,
      secrets,
    });
  }
}

/** 200 内错误帧按正文归类；未知错误按可重试的 SERVER 处理。 */
export function streamErrorCode(message: string): LlmErrorCode {
  if (isQuotaMessage(message)) return LLM_ERROR_CODES.QUOTA;
  if (/rate[_ ]?limit|too many requests/i.test(message)) return LLM_ERROR_CODES.RATE_LIMIT;
  if (/timeout|timed out/i.test(message)) return LLM_ERROR_CODES.TIMEOUT;
  if (isContextOverflowMessage(undefined, message)) return LLM_ERROR_CODES.CONTEXT_OVERFLOW;
  if (/unauthori[sz]ed|forbidden|invalid api key|authentication/i.test(message)) {
    return LLM_ERROR_CODES.AUTH;
  }
  return LLM_ERROR_CODES.SERVER;
}

/** 流读取失败时保留“是否已产出有效帧”，避免把半成功流当成可安全重试。 */
export function withStreamContext(
  error: unknown,
  sawEffectiveFrame: boolean,
  fallbackCode: LlmErrorCode = LLM_ERROR_CODES.TRANSPORT,
  secrets: readonly string[] = [],
): LlmRequestError {
  if (error instanceof LlmRequestError) {
    if (!sawEffectiveFrame || error.sawEffectiveFrame) return error;
    return new LlmRequestError(error.message, {
      code: error.code,
      filterStage: error.filterStage,
      status: error.status,
      retryAfterMs: error.retryAfterMs,
      sawEffectiveFrame: true,
      secrets,
    });
  }
  if (isAbortLike(error)) {
    if (!sawEffectiveFrame) return error as LlmRequestError;
    const code =
      error instanceof TimeoutReason || (error instanceof Error && error.name === 'TimeoutError')
        ? LLM_ERROR_CODES.TIMEOUT
        : LLM_ERROR_CODES.ABORTED;
    return new LlmRequestError(error instanceof Error ? error.message : String(error), {
      code,
      sawEffectiveFrame: true,
      secrets,
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new LlmRequestError(message, { code: fallbackCode, sawEffectiveFrame, secrets });
}

export async function closeStreamReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  completed: boolean,
): Promise<void> {
  if (!completed) {
    try {
      await reader.cancel();
    } catch {
      // Upstream may already have torn down the body.
    }
  }
  try {
    reader.releaseLock();
  } catch {
    // A pending read can outlive a hard abort; cancel above is the resource cleanup.
  }
}

/** 把 OpenAI/Gemini 响应体里的 error 对象压成一行可读文本（日志/错误信息用）。 */
export function describeUpstreamError(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw === null || raw === undefined) return 'unknown error';
  if (typeof raw === 'object') {
    const message = (raw as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
    const detail = (raw as { detail?: unknown }).detail;
    if (typeof detail === 'string' && detail.trim()) return detail;
    try {
      return JSON.stringify(raw).slice(0, 300);
    } catch {
      return 'unknown error';
    }
  }
  return String(raw);
}

/** Check before forwarding a delta, including when the final frame itself contains text. */
export function rejectFiltered(payload: unknown, sawEffectiveFrame = false): void {
  const filterStage = contentFilterStage(payload);
  if (!filterStage) return;
  throw new UpstreamStreamError(`Upstream content_filter (${filterStage})${filterReason(payload)}`,
    LLM_ERROR_CODES.CONTENT_FILTER, sawEffectiveFrame || hasFilteredContent(payload), { filterStage });
}

export interface OpenAiChatCallOptions {
  endpoint: EndpointConfig;
  modelId: string;
  modelUid: string;
  task: ModelTaskRole;
  sessionId: string;
  messages: OpenAiWireMessage[];
  params: ModelCallParams;
  maxOutputTokens?: number;
  quirks: ModelQuirks;
  capabilities: ModelCapabilities;
  tools?: readonly ToolSchema[];
  systemBlocks?: readonly { text: string; cache?: boolean }[];
  toolChoice?: 'auto' | 'none';
  responseFormatJson?: boolean;
  onDelta?: (chunk: { text?: string; reasoning?: string }) => void;
  signal?: AbortSignal;
  fetchImpl: typeof fetch;
  beforeFetch?: () => void;
}

export interface ParsedToolArguments {
  args: Record<string, unknown>;
  parseError?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** 工具参数统一解析：损坏 JSON / 非 plain object 一律空对象 + parseError。 */
export function parseToolArguments(raw: unknown): ParsedToolArguments {
  if (raw === undefined || raw === null) return { args: {} };
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { args: {} };
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { args: {}, parseError: '参数不是合法 JSON' };
    }
  }
  if (!isPlainObject(parsed)) {
    return { args: {}, parseError: '参数必须是 JSON 对象' };
  }
  return { args: parsed };
}

export function normalizeFinishReason(raw: unknown): ChatFinishReason | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const value = raw.trim().toLowerCase();
  if (value === 'length' || value === 'max_tokens' || value === 'max_output_tokens') return 'length';
  if (value === 'content_filter' || value === 'refusal') return 'content_filter';
  if (value === 'tool_calls' || value === 'function_call' || value === 'tool_use') return 'tool_calls';
  if (value === 'stop' || value === 'end_turn' || value === 'stop_sequence' || value === 'completed') {
    return 'stop';
  }
  return 'unknown';
}

function extractUsage(
  rawUsage: Record<string, unknown> | undefined,
  meta: { modelUid: string; task: ModelTaskRole; sessionId: string; latencyMs: number },
): LlmUsage | undefined {
  if (!rawUsage) return undefined;
  const promptTokens = Number(rawUsage.prompt_tokens ?? 0);
  const completionTokens = Number(rawUsage.completion_tokens ?? 0);
  const details = rawUsage.prompt_tokens_details as Record<string, unknown> | undefined;
  const cachedTokens = Number(
    details?.cached_tokens ?? rawUsage.prompt_cache_hit_tokens ?? 0,
  );
  return {
    modelUid: meta.modelUid,
    task: meta.task,
    sessionId: meta.sessionId,
    promptTokens: Number.isFinite(promptTokens) ? promptTokens : 0,
    cachedTokens: Number.isFinite(cachedTokens) ? cachedTokens : 0,
    completionTokens: Number.isFinite(completionTokens) ? completionTokens : 0,
    latencyMs: meta.latencyMs,
  };
}

function buildOpenAiPayload(opts: OpenAiChatCallOptions): Record<string, unknown> {
  const { modelId, messages, params, quirks, capabilities, tools, toolChoice, responseFormatJson, onDelta } =
    opts;
  const body: Record<string, unknown> = {
    model: modelId,
    messages: messages.map((message) => {
      if (message.role !== 'assistant') return message;
      const source = message as OpenAiWireMessage & { reasoning?: string; reasoning_content?: string };
      const {
        reasoning: legacyReasoning,
        reasoning_content: explicitReasoning,
        ...cleanMessage
      } = source;
      const reasoning =
        typeof explicitReasoning === 'string'
          ? explicitReasoning
          : typeof legacyReasoning === 'string'
            ? legacyReasoning
            : undefined;
      // reasoning_content 只回传给声明支持推理的模型；普通 assistant 消息绝不混入思考文本。
      return reasoning?.trim() && capabilities.reasoning
        ? { ...cleanMessage, reasoning_content: reasoning }
        : cleanMessage;
    }),
  };

  if (params.temperature !== undefined && !quirks.dropTemperature) {
    body.temperature = params.temperature;
  }
  if (params.topP !== undefined && !quirks.dropTopP) {
    body.top_p = params.topP;
  }
  if (params.maxTokens !== undefined) {
    if (quirks.useMaxCompletionTokens) {
      body.max_completion_tokens = params.maxTokens;
    } else {
      body.max_tokens = params.maxTokens;
    }
  }
  if (params.reasoningEffort !== undefined && !quirks.dropReasoningEffort) {
    body.reasoning_effort = params.reasoningEffort;
  }
  if (responseFormatJson && capabilities.jsonMode && !quirks.dropResponseFormat) {
    body.response_format = { type: 'json_object' };
  }
  if (tools && tools.length > 0 && capabilities.tools) {
    body.tools = tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
    if (toolChoice) body.tool_choice = toolChoice;
  }
  if (onDelta) {
    body.stream = true;
    if (!quirks.dropStreamOptions) {
      body.stream_options = { include_usage: true };
    }
  }

  return body;
}

interface StreamingCall {
  index?: number;
  id: string;
  lastId?: string;
  name: string;
  lastName?: string;
  args: string;
}

function malformedToolStream(): never {
  // Never include fragments (possibly private arguments) in a routing error.
  throw new UpstreamStreamError('OpenAI stream has incomplete or ambiguous tool calls',
    LLM_ERROR_CODES.MALFORMED_RESPONSE, true);
}

/** Keep the two upstream coordinates distinct. A local fallback ID must never
 * become a key by which an incoming fragment can address another call. */
function streamingToolCalls(tools: OpenAiChatCallOptions['tools']) {
  const calls: StreamingCall[] = [];
  const indexed = new Map<number, StreamingCall>();
  const identified = new Map<string, StreamingCall>();
  const names = tools?.map(tool => tool.name) ?? [];

  function mergeName(call: StreamingCall, part: string): string {
    const current = call.name;
    if (!current || !part || current === part) return current || part;
    // Do not trim a suffix/prefix overlap: e.g. "book" + "keep". Where a
    // snapshot could also be a true fragment, use the declared names to tell.
    const appended = current + part;
    const canAppend = names.some(name => name.startsWith(appended));
    if (part === call.lastName && !canAppend) return current;
    if (part.startsWith(current)) {
      if (!canAppend) return part;
      if (names.some(name => name.startsWith(part))) malformedToolStream();
    } else if (names.includes(current) && (!canAppend || names.includes(part))) {
      malformedToolStream();
    }
    return appended;
  }

  function add(items: unknown[]) {
    const seen = new Set<StreamingCall>();
    for (const item of items) {
      if (!isPlainObject(item)) malformedToolStream();
      const index = item.index ?? undefined;
      if (index !== undefined && (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0)) malformedToolStream();
      const fn = item.function ?? {};
      if (!isPlainObject(fn)) malformedToolStream();
      const id = item.id ?? '';
      const name = fn.name ?? '';
      const args = fn.arguments ?? '';
      if (typeof id !== 'string' || typeof name !== 'string' || typeof args !== 'string') malformedToolStream();
      if (!id && !name && !args) continue;

      const byId = id ? identified.get(id) : undefined;
      const byIndex = index !== undefined ? indexed.get(index) : undefined;
      if (byId && byIndex && byId !== byIndex) malformedToolStream();
      let call = byId ?? byIndex;
      if (!call && index === undefined && !id) {
        // Only a solitary stream can continue without either coordinate.
        if (calls.length > 1 || items.length !== 1) malformedToolStream();
        call = calls[0];
      } else if (!call && (index === undefined || !id)) {
        // The other coordinate can arrive late. A fresh ID may also extend a
        // partial ID; only accept that inference for a solitary unfinished call.
        const possible = calls.filter(entry => !seen.has(entry) && (index === undefined
          ? id.startsWith(entry.id) : entry.index === undefined));
        if (possible.length && possible.some(entry => !entry.args.trim() || parseToolArguments(entry.args).parseError)) {
          if (calls.length !== 1) malformedToolStream();
          call = possible[0];
        }
      }
      if (!call) {
        call = { id: '', name: '', args: '' };
        calls.push(call);
      }
      if (seen.has(call)) malformedToolStream();
      seen.add(call);
      if (index !== undefined) {
        if (call.index !== undefined && call.index !== index) malformedToolStream();
        call.index = index;
        indexed.set(index, call);
      }
      const mergedName = mergeName(call, name);
      if (id && call.id !== id && call.lastId !== id) {
        // Non-cumulative ID pieces require a stable index and evidence the
        // header is still being assembled, not a replacement identity.
        let merged = id;
        if (call.id && !id.startsWith(call.id)) {
          const splitName = call.name && mergedName !== call.name && !names.includes(call.name);
          const partialHeader = (!call.name && !call.args) || splitName || /[-_]$/.test(call.id);
          const prefix = call.id.match(/^[^_-]+[_-]/)?.[0];
          if (!byIndex || !partialHeader || (prefix && id.startsWith(prefix))) malformedToolStream();
          merged = call.id + id;
        }
        if (identified.has(merged)) malformedToolStream();
        identified.delete(call.id);
        call.id = merged;
        call.lastId = id;
        identified.set(merged, call);
      }
      if (name) call.lastName = name;
      call.name = mergedName;
      call.args += args; // Arguments are always deltas, including repeated characters.
    }
  }

  function finish() {
    const ids = new Set(identified.keys());
    return calls.sort((a, b) => (a.index ?? Infinity) - (b.index ?? Infinity)).map((call, order) => {
      if (!call.name.trim()) malformedToolStream();
      let id = call.id;
      if (!id) {
        id = `call_${call.index ?? order}`;
        while (ids.has(id)) id += '_';
        ids.add(id);
      }
      return { id, name: call.name, ...parseToolArguments(call.args) };
    });
  }
  return { add, finish, get size() { return calls.length; } };
}

async function consumeSseStream(
  resp: Response,
  opts: OpenAiChatCallOptions,
  startedAt: number,
): Promise<ChatResult> {
  const secrets = endpointSecretValues(opts.endpoint);
  const reader = resp.body?.getReader();
  if (!reader) {
    throw new Error('Upstream returned empty streaming body');
  }
  const idle = createIdleWatchdog(opts.signal, LLM_STREAM_IDLE_MS, 'LLM_STREAM_IDLE');

  const decoder = new TextDecoder();
  let buffer = '';
  let sawDone = false;
  let text = '';
  let reasoning = '';
  let sawEffectiveFrame = false;
  let finishReason: ChatFinishReason | undefined;
  let rawUsage: Record<string, unknown> | undefined;
  const toolStream = streamingToolCalls(opts.tools);
  let brokenFrame = false;

  const handleDataLine = (payload: string) => {
    const trimmed = payload.trim();
    if (trimmed === '[DONE]') {
      sawDone = true;
      return;
    }
    if (!trimmed) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      brokenFrame = true;
      return;
    }

    // Some OpenAI-compatible gateways report failures as a `data: {"error": ...}` frame
    // on an HTTP 200 stream. Never swallow it into an empty success answer.
    rejectFiltered(parsed, sawEffectiveFrame);
    if (parsed.error !== undefined && parsed.error !== null) {
      const message = `OpenAI stream error: ${describeUpstreamError(parsed.error)}`;
      throw new UpstreamStreamError(
        message,
        streamErrorCode(message),
        sawEffectiveFrame,
        { secrets },
      );
    }

    if (parsed.usage && typeof parsed.usage === 'object') {
      rawUsage = parsed.usage as Record<string, unknown>;
    }

    const choices = parsed.choices as Array<Record<string, unknown>> | undefined;
    const choice = choices?.[0];
    const delta = choice?.delta as Record<string, unknown> | undefined;
    if (delta) {
      const deltaText = typeof delta.content === 'string' ? delta.content : undefined;
      const deltaReasoning =
        typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : undefined;

      if (deltaText) text += deltaText;
      if (deltaReasoning) reasoning += deltaReasoning;
      if (deltaText || deltaReasoning) {
        sawEffectiveFrame = true;
        opts.onDelta?.({ text: deltaText, reasoning: deltaReasoning });
      }

      if (delta.tool_calls != null) {
        if (!Array.isArray(delta.tool_calls)) malformedToolStream();
        if (delta.tool_calls.length) {
          if (finishReason) malformedToolStream();
          sawEffectiveFrame = true;
          toolStream.add(delta.tool_calls);
        }
      }
    }

    const reason = normalizeFinishReason(choice?.finish_reason);
    if (reason) {
      if (toolStream.size && finishReason && finishReason !== reason) malformedToolStream();
      finishReason = reason;
    }
  };

  const readNext = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    try {
      return await idle.raceNext(reader.read());
    } catch (error) {
      throw withStreamContext(error, sawEffectiveFrame, LLM_ERROR_CODES.TRANSPORT, secrets);
    }
  };

  let completed = false;
  try {
    while (!sawDone) {
      const { done, value } = await readNext();
      if (done) {
        completed = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let nlIdx: number;
      while (!sawDone && (nlIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nlIdx).trim();
        buffer = buffer.slice(nlIdx + 1);
        idle.pulse();
        if (line.startsWith('data:')) {
          handleDataLine(line.slice(5));
        }
      }
    }
    if (!sawDone && buffer.trim().startsWith('data:')) {
      idle.pulse();
      handleDataLine(buffer.trim().slice(5));
    }
  } catch (error) {
    throw withStreamContext(error, sawEffectiveFrame, LLM_ERROR_CODES.UNKNOWN, secrets);
  } finally {
    await closeStreamReader(reader, completed);
    idle.dispose();
  }

  if (toolStream.size && (brokenFrame || (!sawDone && !finishReason) || finishReason === 'unknown')) malformedToolStream();
  const toolCalls = finishReason !== 'length' && toolStream.size ? toolStream.finish() : undefined;

  if (sawEffectiveFrame && !text && !reasoning && (toolCalls?.length ?? 0) === 0) {
    throw new UpstreamStreamError(
      'OpenAI stream produced no usable content frame',
      LLM_ERROR_CODES.UNKNOWN,
      true,
      { secrets },
    );
  }

  return {
    text,
    reasoning: reasoning || undefined,
    toolCalls,
    ...(finishReason ? { finishReason } : {}),
    usage: extractUsage(rawUsage, {
      modelUid: opts.modelUid,
      task: opts.task,
      sessionId: opts.sessionId,
      latencyMs: Date.now() - startedAt,
    }),
  };
}

export async function callOpenAiChat(opts: OpenAiChatCallOptions): Promise<ChatResult> {
  const startedAt = Date.now();
  const secrets = endpointSecretValues(opts.endpoint);
  const base = opts.endpoint.baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(opts.endpoint.headers ?? {}),
  };
  if (opts.endpoint.apiKey) {
    headers.Authorization = `Bearer ${opts.endpoint.apiKey}`;
  }

  const payload = buildOpenAiPayload(opts);
  const resp = await fetchUpstream(opts.fetchImpl, `${base}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: opts.signal,
  }, secrets, opts.beforeFetch);

  if (!resp.ok) {
    const bodyText = await resp.text().catch(() => '');
    throw new HttpStatusError(resp.status, bodyText, resp.headers.get('retry-after'), secrets);
  }

  const contentType = resp.headers.get('content-type') ?? '';
  if (opts.onDelta && contentType.includes('text/event-stream')) {
    return consumeSseStream(resp, opts, startedAt);
  }

  const json = (await resp.json()) as Record<string, unknown>;
  rejectFiltered(json);
  const choices = json.choices as Array<Record<string, unknown>> | undefined;
  const message = choices?.[0]?.message as Record<string, unknown> | undefined;
  const finishReason = normalizeFinishReason(choices?.[0]?.finish_reason);

  const text = typeof message?.content === 'string' ? message.content : '';
  const reasoning =
    typeof message?.reasoning_content === 'string'
      ? message.reasoning_content
      : typeof message?.reasoning === 'string'
        ? message.reasoning
        : undefined;

  if (opts.onDelta && (text || reasoning)) {
    opts.onDelta({ text: text || undefined, reasoning });
  }

  const rawToolCalls = message?.tool_calls as Array<Record<string, unknown>> | undefined;
  const parsedToolCalls =
    Array.isArray(rawToolCalls) && rawToolCalls.length > 0
      ? rawToolCalls.map((tc, i) => {
          const fn = tc.function as Record<string, unknown> | undefined;
          const parsed = parseToolArguments(typeof fn?.arguments === 'string' ? fn.arguments : '{}');
          return {
            id: typeof tc.id === 'string' && tc.id ? tc.id : `call_${i}`,
            name: typeof fn?.name === 'string' ? fn.name : '',
            args: parsed.args,
            ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
          };
        })
      : undefined;
  const toolCalls = finishReason === 'length' ? undefined : parsedToolCalls;

  if (Boolean(text || reasoning || parsedToolCalls?.length) && !text && !reasoning && !toolCalls?.length) {
    throw new UpstreamStreamError(
      'OpenAI response produced no usable content after length truncation',
      LLM_ERROR_CODES.UNKNOWN,
      true,
      { secrets },
    );
  }

  return {
    text,
    reasoning,
    toolCalls,
    ...(finishReason ? { finishReason } : {}),
    usage: extractUsage(json.usage as Record<string, unknown> | undefined, {
      modelUid: opts.modelUid,
      task: opts.task,
      sessionId: opts.sessionId,
      latencyMs: Date.now() - startedAt,
    }),
  };
}

export function l2Normalize(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq);
  if (norm === 0) return vec;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  return out;
}

export async function callOpenAiEmbed(params: {
  endpoint: EndpointConfig;
  modelId: string;
  inputs: string[];
  targetDim?: number;
  mrl?: boolean;
  signal?: AbortSignal;
  fetchImpl: typeof fetch;
}): Promise<Float32Array[]> {
  const secrets = endpointSecretValues(params.endpoint);
  const base = params.endpoint.baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(params.endpoint.headers ?? {}),
  };
  if (params.endpoint.apiKey) {
    headers.Authorization = `Bearer ${params.endpoint.apiKey}`;
  }

  const resp = await fetchUpstream(params.fetchImpl, `${base}/embeddings`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: params.modelId, input: params.inputs }),
    signal: params.signal,
  }, secrets);

  if (!resp.ok) {
    const bodyText = await resp.text().catch(() => '');
    throw new HttpStatusError(resp.status, bodyText, undefined, secrets);
  }

  const json = (await resp.json()) as {
    data?: Array<{ index?: number; embedding: number[] }>;
  };
  rejectFiltered(json);
  const items = [...(json.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));

  return items.map((item) => {
    const raw = item.embedding;
    const len =
      params.mrl && params.targetDim && params.targetDim < raw.length
        ? params.targetDim
        : raw.length;
    const vec = new Float32Array(len);
    for (let i = 0; i < len; i++) vec[i] = raw[i];
    return l2Normalize(vec);
  });
}
