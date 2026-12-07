import type { ChatFinishReason, ChatResult } from '../../contracts.ts';
import { createIdleWatchdog } from '../../engine/timeout.ts';
import { inferModelCatalogEntry, type EndpointConfig, type ModelCatalogEntry } from './catalog.ts';
import {
  closeStreamReader,
  describeUpstreamError,
  fetchUpstream,
  HttpStatusError,
  l2Normalize,
  LLM_ERROR_CODES,
  LLM_STREAM_IDLE_MS,
  normalizeFinishReason,
  parseToolArguments,
  streamErrorCode,
  UpstreamStreamError,
  withStreamContext,
  type OpenAiChatCallOptions,
} from './openai-driver.ts';
import { endpointSecretValues } from './redaction.ts';
import { fetchDiscoveryResponse, readDiscoveryJson } from './discovery-http.ts';
import type { OpenAiWireMessage } from './sanitize.ts';

interface OllamaMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  images?: string[];
  tool_calls?: Array<{ function: { name: string; arguments: Record<string, unknown> } }>;
  tool_name?: string;
}

export function resolveOllamaBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/api$/i, '');
}

function buildOllamaHeaders(endpoint: EndpointConfig, isJson = true): Record<string, string> {
  const headers: Record<string, string> = { ...(isJson ? { 'Content-Type': 'application/json' } : {}), ...(endpoint.headers ?? {}) };
  if (endpoint.apiKey) headers.Authorization = `Bearer ${endpoint.apiKey}`;
  return headers;
}

export function stripBase64DataPrefix(raw: string): string | undefined {
  const m = raw.match(/^data:[^;]+;base64,(.+)$/i);
  return m ? m[1] : undefined;
}

function toOllamaMessages(messages: OpenAiWireMessage[]): OllamaMessage[] {
  return messages.map((msg) => {
    let content = '';
    const images: string[] = [];
    if (typeof msg.content === 'string') {
      content = msg.content;
    } else {
      const texts: string[] = [];
      for (const part of msg.content) {
        if (part.type === 'text' && part.text) texts.push(part.text);
        else if (part.type === 'image_url') {
          const b64 = stripBase64DataPrefix(part.image_url.url);
          if (b64) images.push(b64);
          else texts.push('[图片]');
        }
      }
      content = texts.join('\n');
    }
    const item: OllamaMessage = { role: msg.role, content };
    if (images.length > 0) item.images = images;
    if (msg.role === 'assistant' && msg.tool_calls?.length) {
      item.tool_calls = msg.tool_calls.map((tc) => ({
        function: {
          name: tc.function.name || 'tool',
          arguments: parseToolArguments(tc.function.arguments).args,
        },
      }));
    }
    if (msg.role === 'tool' && msg.name) item.tool_name = msg.name;
    return item;
  });
}

function buildOllamaPayload(opts: OpenAiChatCallOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: opts.modelId, messages: toOllamaMessages(opts.messages), stream: Boolean(opts.onDelta),
  };
  const options: Record<string, unknown> = {};
  if (opts.params.temperature !== undefined && !opts.quirks.dropTemperature) options.temperature = opts.params.temperature;
  if (opts.params.topP !== undefined && !opts.quirks.dropTopP) options.top_p = opts.params.topP;
  if (opts.params.maxTokens !== undefined) options.num_predict = opts.params.maxTokens;
  if (Object.keys(options).length > 0) body.options = options;
  if (opts.responseFormatJson && opts.capabilities.jsonMode && !opts.quirks.dropResponseFormat) body.format = 'json';
  if (opts.tools?.length && opts.capabilities.tools) {
    body.tools = opts.tools.map((t) => ({
      type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    if (opts.toolChoice) body.tool_choice = opts.toolChoice;
  }
  return body;
}

interface OllamaParseState {
  text: string;
  reasoning: string;
  toolCalls: Array<{ id: string; name: string; args: unknown; parseError?: string }>;
  finishReason?: ChatFinishReason;
  promptEvalCount?: number;
  evalCount?: number;
  sawEffectiveFrame: boolean;
}

function consumeOllamaChunk(
  chunk: Record<string, unknown>,
  state: OllamaParseState,
  onDelta?: (delta: { text?: string; reasoning?: string }) => void,
  secrets: readonly string[] = [],
): void {
  if (chunk.error !== undefined && chunk.error !== null) {
    const message = `Ollama stream error: ${describeUpstreamError(chunk.error)}`;
    throw new UpstreamStreamError(message, streamErrorCode(message), state.sawEffectiveFrame, { secrets });
  }
  if (typeof chunk.prompt_eval_count === 'number') state.promptEvalCount = chunk.prompt_eval_count;
  if (typeof chunk.eval_count === 'number') state.evalCount = chunk.eval_count;
  if (typeof chunk.done_reason === 'string') state.finishReason = normalizeFinishReason(chunk.done_reason);

  const message = chunk.message as Record<string, unknown> | undefined;
  if (!message) return;
  const deltaText = typeof message.content === 'string' && message.content ? message.content : undefined;
  const deltaReasoning = typeof message.thinking === 'string' && message.thinking ? message.thinking : undefined;
  if (deltaText) state.text += deltaText;
  if (deltaReasoning) state.reasoning += deltaReasoning;
  if (deltaText || deltaReasoning) {
    state.sawEffectiveFrame = true;
    onDelta?.({
      ...(deltaText ? { text: deltaText } : {}),
      ...(deltaReasoning ? { reasoning: deltaReasoning } : {}),
    });
  }

  const rawTools = message.tool_calls as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(rawTools)) {
    for (const tc of rawTools) {
      const fn = tc.function as Record<string, unknown> | undefined;
      if (typeof fn?.name === 'string' && fn.name) {
        state.sawEffectiveFrame = true;
        const id = typeof tc.id === 'string' && tc.id ? tc.id : `ollama_call_${state.toolCalls.length}`;
        const parsed = parseToolArguments(fn.arguments);
        state.toolCalls.push({
          id,
          name: fn.name,
          args: parsed.args,
          ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
        });
      }
    }
  }
}

export async function callOllamaChat(opts: OpenAiChatCallOptions): Promise<ChatResult> {
  const startedAt = Date.now();
  const secrets = endpointSecretValues(opts.endpoint);
  const base = resolveOllamaBase(opts.endpoint.baseUrl);
  const resp = await fetchUpstream(opts.fetchImpl, `${base}/api/chat`, {
    method: 'POST',
    headers: buildOllamaHeaders(opts.endpoint, true),
    body: JSON.stringify(buildOllamaPayload(opts)),
    signal: opts.signal,
  }, secrets);
  if (!resp.ok) {
    throw new HttpStatusError(
      resp.status,
      await resp.text().catch(() => ''),
      resp.headers.get('retry-after'),
      secrets,
    );
  }

  const state: OllamaParseState = { text: '', reasoning: '', toolCalls: [], sawEffectiveFrame: false };
  if (opts.onDelta && resp.body) {
    const reader = resp.body.getReader();
    const idle = createIdleWatchdog(opts.signal, LLM_STREAM_IDLE_MS, 'LLM_STREAM_IDLE');
    const decoder = new TextDecoder();
    let buffer = '';
    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }
      consumeOllamaChunk(parsed, state, opts.onDelta, secrets);
    };
    const readNext = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
      try {
        return await idle.raceNext(reader.read());
      } catch (error) {
        throw withStreamContext(error, state.sawEffectiveFrame, LLM_ERROR_CODES.TRANSPORT, secrets);
      }
    };
    let completed = false;
    try {
      while (true) {
        const { done, value } = await readNext();
        if (done) {
          completed = true;
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
          idle.pulse();
          processLine(buffer.slice(0, nl));
          buffer = buffer.slice(nl + 1);
        }
      }
      if (buffer.trim()) {
        idle.pulse();
        processLine(buffer);
      }
    } catch (error) {
      throw withStreamContext(error, state.sawEffectiveFrame, LLM_ERROR_CODES.UNKNOWN, secrets);
    } finally {
      await closeStreamReader(reader, completed);
      idle.dispose();
    }
  } else {
    consumeOllamaChunk((await resp.json()) as Record<string, unknown>, state, opts.onDelta, secrets);
  }

  const finishReason =
    state.finishReason === undefined || state.finishReason === 'stop'
      ? (state.toolCalls.length > 0 ? 'tool_calls' : (state.finishReason ?? undefined))
      : state.finishReason;
  const toolCalls = finishReason === 'length' ? undefined : (state.toolCalls.length > 0 ? state.toolCalls : undefined);
  if (state.sawEffectiveFrame && !state.text && !state.reasoning && (toolCalls?.length ?? 0) === 0) {
    throw new UpstreamStreamError(
      'Ollama response produced no usable content after length truncation',
      LLM_ERROR_CODES.UNKNOWN,
      true,
      { secrets },
    );
  }
  if (finishReason === 'content_filter') {
    throw new UpstreamStreamError(
      'Ollama response finished with content_filter',
      LLM_ERROR_CODES.CONTENT_FILTER,
      state.sawEffectiveFrame,
      { secrets },
    );
  }
  return {
    text: state.text,
    reasoning: state.reasoning || undefined,
    toolCalls,
    ...(finishReason ? { finishReason } : {}),
    usage:
      state.promptEvalCount !== undefined || state.evalCount !== undefined
        ? {
            modelUid: opts.modelUid, task: opts.task, sessionId: opts.sessionId, latencyMs: Date.now() - startedAt,
            promptTokens: Number.isFinite(state.promptEvalCount) ? (state.promptEvalCount ?? 0) : 0,
            cachedTokens: 0,
            completionTokens: Number.isFinite(state.evalCount) ? (state.evalCount ?? 0) : 0,
          }
        : undefined,
  };
}

/**
 * Ollama `/api/embed` 的 input 支持三种形态：字符串、字符串数组，以及
 * `{text?, image?, audio?}` 映射（image/audio 为裸 base64，多模态模型专用）。
 * 每条输入自带图片，批量下标才不会错位——这也是官方文档给出的多模态混批格式。
 */
export type OllamaEmbedInput = string | { text?: string; image?: string; audio?: string };

export async function callOllamaEmbed(params: {
  endpoint: EndpointConfig; modelId: string; inputs: OllamaEmbedInput[];
  targetDim?: number; mrl?: boolean; dimensions?: number;
  signal?: AbortSignal; fetchImpl: typeof fetch;
}): Promise<Float32Array[]> {
  if (params.inputs.length === 0) return [];
  const secrets = endpointSecretValues(params.endpoint);
  const base = resolveOllamaBase(params.endpoint.baseUrl);
  const dims = params.dimensions ?? (params.mrl && params.targetDim && params.targetDim > 0 ? params.targetDim : undefined);
  const body: Record<string, unknown> = {
    model: params.modelId,
    input: params.inputs,
    ...(dims ? { dimensions: dims } : {}),
  };

  const resp = await fetchUpstream(params.fetchImpl, `${base}/api/embed`, {
    method: 'POST',
    headers: buildOllamaHeaders(params.endpoint, true),
    body: JSON.stringify(body),
    signal: params.signal,
  }, secrets);
  if (!resp.ok) {
    throw new HttpStatusError(
      resp.status,
      await resp.text().catch(() => ''),
      undefined,
      secrets,
    );
  }

  const json = (await resp.json()) as { embeddings?: number[][]; embedding?: number[] };
  const rawVectors = Array.isArray(json.embeddings) ? json.embeddings : Array.isArray(json.embedding) ? [json.embedding] : [];
  return rawVectors.map((raw) => {
    const len = params.mrl && params.targetDim && params.targetDim < raw.length ? params.targetDim : raw.length;
    const vec = new Float32Array(len);
    for (let i = 0; i < len; i++) vec[i] = raw[i];
    return l2Normalize(vec);
  });
}

function extractOllamaContextLength(show: Record<string, unknown>): number | undefined {
  const modelInfo = show.model_info as Record<string, unknown> | undefined;
  if (modelInfo && typeof modelInfo === 'object') {
    for (const [k, v] of Object.entries(modelInfo)) {
      if ((k === 'context_length' || k.endsWith('.context_length')) && typeof v === 'number' && v > 0) return v;
    }
  }
  if (typeof show.parameters === 'string') {
    const m = show.parameters.match(/\bnum_ctx\s+(\d+)/i);
    if (m) return Number(m[1]);
  }
  return undefined;
}

function extractOllamaMaxOutputTokens(show: Record<string, unknown>): number | undefined {
  if (typeof show.parameters === 'string') {
    const match = show.parameters.match(/\bnum_predict\s+(\d+)/i);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
  }
  const modelInfo = show.model_info as Record<string, unknown> | undefined;
  if (modelInfo && typeof modelInfo === 'object') {
    for (const [key, value] of Object.entries(modelInfo)) {
      if (
        (key === 'max_output_tokens' || key.endsWith('.max_output_tokens')) &&
        typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value > 0
      ) {
        return value;
      }
    }
  }
  return undefined;
}

export async function discoverOllamaModels(
  endpoint: EndpointConfig, fetchImpl: typeof fetch, signal?: AbortSignal,
): Promise<ModelCatalogEntry[]> {
  const base = resolveOllamaBase(endpoint.baseUrl);
  const resp = await fetchDiscoveryResponse(fetchImpl, `${base}/api/tags`, { method: 'GET', headers: buildOllamaHeaders(endpoint, false), signal });
  if (!resp.ok) throw new Error(`Ollama model discovery failed (${resp.status}) for endpoint "${endpoint.id}"`);
  const json = await readDiscoveryJson<{ models?: Array<Record<string, unknown>> }>(resp, signal);
  const entries: ModelCatalogEntry[] = [];

  for (const item of Array.isArray(json.models) ? json.models : []) {
    const modelId = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : typeof item.model === 'string' ? item.model.trim() : '';
    if (!modelId) continue;

    let show: Record<string, unknown> | undefined;
    try {
      const showResp = await fetchDiscoveryResponse(fetchImpl, `${base}/api/show`, {
        method: 'POST', headers: buildOllamaHeaders(endpoint, true), body: JSON.stringify({ model: modelId }), signal,
      });
      if (showResp.ok) show = await readDiscoveryJson<Record<string, unknown>>(showResp, signal);
    } catch {
      signal?.throwIfAborted();
      // Fall back to inferred metadata when the optional details are unavailable.
    }

    const contextLength = show ? extractOllamaContextLength(show) : undefined;
    const maxOutputTokens = show ? extractOllamaMaxOutputTokens(show) : undefined;
    const baseEntry = inferModelCatalogEntry(endpoint.id, modelId, {
      ...item,
      ...(contextLength ? { context_length: contextLength } : {}),
      ...(maxOutputTokens ? { max_output_tokens: maxOutputTokens } : {}),
    });
    const caps = Array.isArray(show?.capabilities)
      ? (show.capabilities as unknown[]).filter((c): c is string => typeof c === 'string').map((c) => c.toLowerCase())
      : undefined;
    const infoKeys = show?.model_info && typeof show.model_info === 'object' ? Object.keys(show.model_info as Record<string, unknown>) : [];
    const families = Array.isArray((show?.details as Record<string, unknown> | undefined)?.families)
      ? ((show?.details as Record<string, unknown>).families as unknown[]).map((f) => String(f).toLowerCase())
      : [];
    const hasVisionMeta = infoKeys.some((k) => /(^|\.)(vision|clip|projector)\b/i.test(k)) || families.some((f) => /(clip|mllama|vl|vision)/i.test(f));
    const isEmbedOnly = caps ? caps.includes('embedding') && !caps.includes('completion') : baseEntry.capabilities.embedding;
    const vision = caps ? caps.includes('vision') || hasVisionMeta : baseEntry.capabilities.vision || hasVisionMeta;

    entries.push({
      ...baseEntry,
      contextWindow: contextLength ?? baseEntry.contextWindow,
      ...(vision ? { modalities: ['text', 'image'] } : {}),
      capabilities: {
        vision,
        tools: isEmbedOnly ? false : caps ? caps.includes('tools') : baseEntry.capabilities.tools,
        jsonMode: !isEmbedOnly,
        reasoning: caps ? caps.includes('thinking') || baseEntry.capabilities.reasoning : baseEntry.capabilities.reasoning,
        embedding: caps ? caps.includes('embedding') || baseEntry.capabilities.embedding : baseEntry.capabilities.embedding,
        decision: baseEntry.capabilities.decision === true,
      },
    });
  }
  return entries;
}
