import type { ChatFinishReason, ChatResult, LlmUsage, ModelTaskRole } from '../../contracts.ts';
import { createIdleWatchdog } from '../../engine/timeout.ts';
import {
  capabilityOverridesFromMeta,
  inferModelCatalogEntry,
  type EndpointConfig,
  type ModelCatalogEntry,
} from './catalog.ts';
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

export type GeminiPart =
  | { text: string; thought?: boolean }
  | { inlineData: { mimeType: string; data: string } }
  | { fileData: { mimeType: string; fileUri: string } }
  | { functionCall: { name: string; args: Record<string, unknown> } }
  | { functionResponse: { name: string; response: Record<string, unknown> } };

interface GeminiContent { role: 'user' | 'model'; parts: GeminiPart[] }

export function resolveGeminiBase(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  return /\/v1(?:beta|alpha)?$/i.test(trimmed) ? trimmed : `${trimmed}/v1beta`;
}

function buildGeminiHeaders(endpoint: EndpointConfig, isJson = true): Record<string, string> {
  const headers: Record<string, string> = { ...(isJson ? { 'Content-Type': 'application/json' } : {}), ...(endpoint.headers ?? {}) };
  if (endpoint.apiKey) headers['x-goog-api-key'] = endpoint.apiKey;
  return headers;
}

function guessImageMime(url: string): string {
  const lower = url.toLowerCase().split('?')[0];
  return lower.endsWith('.png') ? 'image/png' : lower.endsWith('.webp') ? 'image/webp' : lower.endsWith('.gif') ? 'image/gif' : 'image/jpeg';
}

function sanitizeGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k !== '$schema' && k !== 'additionalProperties') out[k] = sanitizeGeminiSchema(v);
  }
  return out;
}

export function imageUrlToGeminiPart(url: string): GeminiPart {
  const m = url.match(/^data:([^;]+);base64,(.+)$/i);
  if (m) return { inlineData: { mimeType: m[1], data: m[2] } };
  if (/^https?:\/\//i.test(url)) return { fileData: { mimeType: guessImageMime(url), fileUri: url } };
  return { text: '[图片]' };
}

function extractMessageText(content: OpenAiWireMessage['content']): string {
  return typeof content === 'string'
    ? content
    : content.map((p) => (p.type === 'text' ? p.text : '[图片]')).filter(Boolean).join('\n');
}

function wireContentToGeminiParts(content: OpenAiWireMessage['content']): GeminiPart[] {
  if (typeof content === 'string') return content ? [{ text: content }] : [];
  const parts: GeminiPart[] = [];
  for (const part of content) {
    if (part.type === 'text' && part.text) parts.push({ text: part.text });
    else if (part.type === 'image_url') parts.push(imageUrlToGeminiPart(part.image_url.url));
  }
  return parts;
}

function buildGeminiPayload(opts: OpenAiChatCallOptions): Record<string, unknown> {
  const systemParts: GeminiPart[] = [];
  let idx = 0;
  while (idx < opts.messages.length && opts.messages[idx].role === 'system') {
    const text = extractMessageText(opts.messages[idx].content);
    if (text.trim()) systemParts.push({ text });
    idx++;
  }

  const hasTools = Boolean(opts.tools && opts.tools.length > 0 && opts.capabilities.tools);
  const contents: GeminiContent[] = [];
  const toolNameById = new Map<string, string>();
  const emittedCallIds = new Set<string>();
  const pushTurn = (role: 'user' | 'model', parts: GeminiPart[]) => {
    if (parts.length === 0) return;
    const prev = contents[contents.length - 1];
    if (prev?.role === role) prev.parts.push(...parts);
    else contents.push({ role, parts: [...parts] });
  };

  for (; idx < opts.messages.length; idx++) {
    const msg = opts.messages[idx];
    if (msg.role === 'system') {
      const text = extractMessageText(msg.content);
      if (text.trim()) pushTurn('user', [{ text }]);
    } else if (msg.role === 'user') {
      const parts = wireContentToGeminiParts(msg.content);
      pushTurn('user', parts.length > 0 ? parts : [{ text: '' }]);
    } else if (msg.role === 'assistant') {
      const parts = wireContentToGeminiParts(msg.content);
      const nextToolIds = new Set<string>();
      if (hasTools && msg.tool_calls?.length) {
        for (let j = idx + 1; j < opts.messages.length && opts.messages[j].role === 'tool'; j++) {
          if (opts.messages[j].tool_call_id) nextToolIds.add(opts.messages[j].tool_call_id!);
        }
      }
      for (const tc of msg.tool_calls ?? []) {
        const fnName = tc.function.name || 'tool';
        if (tc.id) toolNameById.set(tc.id, fnName);
        if (hasTools && tc.id && nextToolIds.has(tc.id)) {
          emittedCallIds.add(tc.id);
          parts.push({
            functionCall: {
              name: fnName,
              args: parseToolArguments(tc.function.arguments).args,
            },
          });
        } else parts.push({ text: `[调用工具 ${fnName}(${tc.function.arguments || '{}'})]` });
      }
      pushTurn('model', parts);
    } else if (msg.role === 'tool') {
      const fnName = msg.name || (msg.tool_call_id ? toolNameById.get(msg.tool_call_id) : undefined) || 'tool';
      const resultText = extractMessageText(msg.content);
      pushTurn('user', [
        hasTools && msg.tool_call_id && emittedCallIds.has(msg.tool_call_id)
          ? { functionResponse: { name: fnName, response: { result: resultText } } }
          : { text: `[工具 ${fnName} 返回]\n${resultText}` },
      ]);
    }
  }
  if (contents.length === 0) contents.push({ role: 'user', parts: [{ text: '' }] });

  const body: Record<string, unknown> = { contents };
  if (systemParts.length > 0) body.systemInstruction = { parts: systemParts };

  const gen: Record<string, unknown> = {};
  if (opts.params.temperature !== undefined && !opts.quirks.dropTemperature) gen.temperature = opts.params.temperature;
  if (opts.params.topP !== undefined && !opts.quirks.dropTopP) gen.topP = opts.params.topP;
  if (opts.params.maxTokens !== undefined) gen.maxOutputTokens = opts.params.maxTokens;
  if (opts.responseFormatJson && opts.capabilities.jsonMode && !opts.quirks.dropResponseFormat) gen.responseMimeType = 'application/json';
  if (Object.keys(gen).length > 0) body.generationConfig = gen;

  if (hasTools) {
    body.tools = [{
      functionDeclarations: opts.tools!.map((t) => ({
        name: t.name, description: t.description, parameters: sanitizeGeminiSchema(t.parameters),
      })),
    }];
    if (opts.toolChoice) {
      body.toolConfig = {
        functionCallingConfig: { mode: opts.toolChoice === 'none' ? 'NONE' : 'AUTO' },
      };
    }
  }
  return body;
}

function extractGeminiUsage(
  raw: Record<string, unknown> | undefined,
  meta: { modelUid: string; task: ModelTaskRole; sessionId: string; latencyMs: number },
): LlmUsage | undefined {
  if (!raw) return undefined;
  const promptTokens = Number(raw.promptTokenCount ?? 0);
  const cachedTokens = Number(raw.cachedContentTokenCount ?? 0);
  const completionTokens = Number(raw.candidatesTokenCount ?? 0) + Number(raw.thoughtsTokenCount ?? 0);
  return {
    ...meta,
    promptTokens: Number.isFinite(promptTokens) ? promptTokens : 0,
    cachedTokens: Number.isFinite(cachedTokens) ? cachedTokens : 0,
    completionTokens: Number.isFinite(completionTokens) ? completionTokens : 0,
  };
}

/** Gemini 明确表示"内容被拦截/拒绝生成"的 finishReason（STOP/MAX_TOKENS 仍算正常完成）。 */
const GEMINI_BLOCKED_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
]);

interface GeminiParseState {
  text: string; reasoning: string;
  toolCalls: Array<{ id: string; name: string; args: unknown; parseError?: string }>; rawUsage?: Record<string, unknown>;
  finishReason?: ChatFinishReason;
  /** 是否已经产出过有效内容（文本/思考/函数调用）；用于决定错误可否重试。 */
  sawEffectiveFrame: boolean;
}

function consumeGeminiChunk(
  chunk: Record<string, unknown>,
  state: GeminiParseState,
  onDelta?: (delta: { text?: string; reasoning?: string }) => void,
  secrets: readonly string[] = [],
): void {
  if (chunk.usageMetadata && typeof chunk.usageMetadata === 'object') {
    state.rawUsage = chunk.usageMetadata as Record<string, unknown>;
  }
  if (chunk.error !== undefined && chunk.error !== null) {
    const message = `Gemini stream error: ${describeUpstreamError(chunk.error)}`;
    throw new UpstreamStreamError(
      message,
      streamErrorCode(message),
      state.sawEffectiveFrame,
      { secrets },
    );
  }

  // 200 但 promptFeedback.blockReason 非空：安全策略拦下了输入，不能当成功空回答。
  const promptFeedback = chunk.promptFeedback as Record<string, unknown> | undefined;
  const blockReason = promptFeedback?.blockReason;
  if (typeof blockReason === 'string' && blockReason) {
    const blockMessage = promptFeedback?.blockReasonMessage;
    throw new UpstreamStreamError(
      `Gemini blocked the prompt (blockReason: ${blockReason}${typeof blockMessage === 'string' && blockMessage ? `: ${blockMessage}` : ''})`,
      LLM_ERROR_CODES.CONTENT_FILTER,
      state.sawEffectiveFrame,
      { secrets },
    );
  }

  const candidates = chunk.candidates as Array<Record<string, unknown>> | undefined;
  const candidate = candidates?.[0];
  const parts = (candidate?.content as Record<string, unknown> | undefined)?.parts;
  if (Array.isArray(parts)) {
    for (const part of parts as Array<Record<string, unknown>>) {
      if (typeof part.text === 'string' && part.text) {
        state.sawEffectiveFrame = true;
        if (part.thought === true) {
          state.reasoning += part.text;
          onDelta?.({ reasoning: part.text });
        } else {
          state.text += part.text;
          onDelta?.({ text: part.text });
        }
      }
      const fc = part.functionCall as Record<string, unknown> | undefined;
      if (fc && typeof fc.name === 'string' && fc.name) {
        state.sawEffectiveFrame = true;
        const id = typeof fc.id === 'string' && fc.id ? fc.id : `gemini_call_${state.toolCalls.length}`;
        const parsed = parseToolArguments(fc.args);
        state.toolCalls.push({
          id,
          name: fc.name,
          args: parsed.args,
          ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
        });
      }
    }
  }

  const finishReason = candidate?.finishReason;
  if (typeof finishReason === 'string') state.finishReason = normalizeFinishReason(finishReason);
  if (typeof finishReason === 'string' && GEMINI_BLOCKED_FINISH_REASONS.has(finishReason)) {
    throw new UpstreamStreamError(
      `Gemini stopped generating (finishReason: ${finishReason})`,
      LLM_ERROR_CODES.CONTENT_FILTER,
      state.sawEffectiveFrame,
      { secrets },
    );
  }
}

export async function callGeminiChat(opts: OpenAiChatCallOptions): Promise<ChatResult> {
  const startedAt = Date.now();
  const secrets = endpointSecretValues(opts.endpoint);
  const base = resolveGeminiBase(opts.endpoint.baseUrl);
  const modelName = opts.modelId.replace(/^models\//i, '').trim();
  const isStream = Boolean(opts.onDelta);
  const url = `${base}/models/${encodeURIComponent(modelName)}:${isStream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;

  const resp = await fetchUpstream(opts.fetchImpl, url, {
    method: 'POST',
    headers: buildGeminiHeaders(opts.endpoint, true),
    body: JSON.stringify(buildGeminiPayload(opts)),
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

  const state: GeminiParseState = { text: '', reasoning: '', toolCalls: [], sawEffectiveFrame: false };
  if (isStream && (resp.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const reader = resp.body?.getReader();
    if (!reader) throw new Error('Gemini returned empty streaming body');
    const idle = createIdleWatchdog(opts.signal, LLM_STREAM_IDLE_MS, 'LLM_STREAM_IDLE');
    const decoder = new TextDecoder();
    let buffer = '';
    const handleLine = (line: string) => {
      const t = line.trim();
      if (!t.startsWith('data:')) return;
      const p = t.slice(5).trim();
      if (!p || p === '[DONE]') return;
      let parsed: Record<string, unknown>;
      // 只吞掉"单帧 JSON 坏了"的解析错误；consumeGeminiChunk 抛出的拦截/错误帧必须冒泡，
      // 否则（空的 catch）又会让 200 里的 blockReason 变成成功空回答。
      try {
        parsed = JSON.parse(p) as Record<string, unknown>;
      } catch {
        return;
      }
      consumeGeminiChunk(parsed, state, opts.onDelta, secrets);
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
          handleLine(buffer.slice(0, nl));
          buffer = buffer.slice(nl + 1);
        }
      }
      if (buffer.trim()) {
        idle.pulse();
        handleLine(buffer);
      }
    } catch (error) {
      throw withStreamContext(error, state.sawEffectiveFrame, LLM_ERROR_CODES.UNKNOWN, secrets);
    } finally {
      await closeStreamReader(reader, completed);
      idle.dispose();
    }
  } else {
    consumeGeminiChunk((await resp.json()) as Record<string, unknown>, state, opts.onDelta, secrets);
  }

  const finishReason =
    state.finishReason === 'stop' && state.toolCalls.length > 0 ? 'tool_calls' : state.finishReason;
  const toolCalls = finishReason === 'length' ? undefined : (state.toolCalls.length > 0 ? state.toolCalls : undefined);
  if (state.sawEffectiveFrame && !state.text && !state.reasoning && (toolCalls?.length ?? 0) === 0) {
    throw new UpstreamStreamError(
      'Gemini response produced no usable content after length truncation',
      LLM_ERROR_CODES.UNKNOWN,
      true,
      { secrets },
    );
  }
  return {
    text: state.text,
    reasoning: state.reasoning || undefined,
    toolCalls,
    ...(finishReason ? { finishReason } : {}),
    usage: extractGeminiUsage(state.rawUsage, {
      modelUid: opts.modelUid, task: opts.task, sessionId: opts.sessionId, latencyMs: Date.now() - startedAt,
    }),
  };
}

export async function callGeminiEmbed(params: {
  endpoint: EndpointConfig; modelId: string; inputs: Array<string | GeminiPart[]>;
  kind: 'query' | 'document'; targetDim?: number; mrl?: boolean; outputDimensionality?: number;
  signal?: AbortSignal; fetchImpl: typeof fetch;
}): Promise<Float32Array[]> {
  if (params.inputs.length === 0) return [];
  const secrets = endpointSecretValues(params.endpoint);
  const base = resolveGeminiBase(params.endpoint.baseUrl);
  const modelName = params.modelId.replace(/^models\//i, '').trim();
  const fullModel = `models/${modelName}`;
  const taskType = params.kind === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT';
  const outDim = params.outputDimensionality ?? (params.mrl && params.targetDim && params.targetDim > 0 ? params.targetDim : undefined);

  const buildReq = (item: string | GeminiPart[]): Record<string, unknown> => ({
    model: fullModel,
    content: { parts: typeof item === 'string' ? [{ text: item }] : item },
    taskType,
    ...(outDim ? { outputDimensionality: outDim } : {}),
  });

  const isSingle = params.inputs.length === 1;
  const url = `${base}/models/${encodeURIComponent(modelName)}:${isSingle ? 'embedContent' : 'batchEmbedContents'}`;
  const resp = await fetchUpstream(params.fetchImpl, url, {
    method: 'POST',
    headers: buildGeminiHeaders(params.endpoint, true),
    body: JSON.stringify(isSingle ? buildReq(params.inputs[0]) : { requests: params.inputs.map(buildReq) }),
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

  const json = (await resp.json()) as { embedding?: { values?: number[] }; embeddings?: Array<{ values?: number[] }> };
  const rawVectors = isSingle
    ? [json.embedding?.values ?? json.embeddings?.[0]?.values ?? []]
    : (json.embeddings ?? []).map((e) => e.values ?? []);

  return rawVectors.map((raw) => {
    const len = params.mrl && params.targetDim && params.targetDim < raw.length ? params.targetDim : raw.length;
    const vec = new Float32Array(len);
    for (let i = 0; i < len; i++) vec[i] = raw[i];
    return l2Normalize(vec);
  });
}

export async function discoverGeminiModels(
  endpoint: EndpointConfig,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ModelCatalogEntry[]> {
  const base = resolveGeminiBase(endpoint.baseUrl);
  const headers = buildGeminiHeaders(endpoint, false);
  const entries: ModelCatalogEntry[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < 5; page++) {
    const url = pageToken ? `${base}/models?pageToken=${encodeURIComponent(pageToken)}` : `${base}/models`;
    const resp = await fetchDiscoveryResponse(fetchImpl, url, { method: 'GET', headers, signal });
    if (!resp.ok) throw new Error(`Gemini model discovery failed (${resp.status}) for endpoint "${endpoint.id}"`);
    const json = await readDiscoveryJson<{ models?: Array<Record<string, unknown>>; nextPageToken?: string }>(resp, signal);
    for (const item of Array.isArray(json.models) ? json.models : []) {
      if (typeof item.name !== 'string' || !item.name.trim()) continue;
      const modelId = item.name.replace(/^models\//i, '').trim();
      if (!modelId) continue;
      const baseEntry = inferModelCatalogEntry(endpoint.id, modelId, item);
      const methods = Array.isArray(item.supportedGenerationMethods)
        ? (item.supportedGenerationMethods as unknown[]).filter((m): m is string => typeof m === 'string')
        : [];
      const canGenerate =
        methods.length > 0 ? methods.includes('generateContent') : !baseEntry.capabilities.embedding;
      const canEmbed = methods.includes('embedContent') || methods.includes('batchEmbedContents');
      const upstream = capabilityOverridesFromMeta(item);
      const capabilities = { ...baseEntry.capabilities };
      if (upstream.vision !== undefined) capabilities.vision = upstream.vision;
      else capabilities.vision = canGenerate && capabilities.vision;
      if (upstream.tools !== undefined) capabilities.tools = upstream.tools;
      else capabilities.tools = canGenerate;
      if (upstream.jsonMode !== undefined) capabilities.jsonMode = upstream.jsonMode;
      else capabilities.jsonMode = canGenerate;
      if (upstream.reasoning !== undefined) {
        capabilities.reasoning = upstream.reasoning;
      } else {
        capabilities.reasoning =
          canGenerate &&
          (capabilities.reasoning || item.thinking === true || /thinking/i.test(modelId));
      }
      if (upstream.embedding !== undefined) capabilities.embedding = upstream.embedding;
      else capabilities.embedding = canEmbed || capabilities.embedding;
      if (upstream.decision !== undefined) {
        capabilities.decision = upstream.decision;
      } else {
        capabilities.decision =
          methods.some((m) => /decide|decision/i.test(m)) ||
          capabilities.decision === true;
      }
      entries.push({
        ...baseEntry,
        capabilities: {
          vision: capabilities.vision,
          tools: capabilities.tools,
          jsonMode: capabilities.jsonMode,
          reasoning: capabilities.reasoning,
          embedding: capabilities.embedding,
          decision: capabilities.decision,
        },
      });
    }
    if (!json.nextPageToken) break;
    pageToken = json.nextPageToken;
  }
  return entries;
}
