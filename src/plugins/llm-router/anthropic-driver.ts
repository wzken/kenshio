import type { ChatFinishReason, ChatResult, LlmUsage, ModelTaskRole } from '../../contracts.ts';
import { createIdleWatchdog } from '../../engine/timeout.ts';
import { inferModelCatalogEntry, type EndpointConfig, type ModelCatalogEntry } from './catalog.ts';
import {
  closeStreamReader,
  fetchUpstream,
  HttpStatusError,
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

type CacheControl = { type: 'ephemeral' };
type AnthropicBlock =
  | { type: 'text'; text: string; cache_control?: CacheControl }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string }; cache_control?: CacheControl }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown>; cache_control?: CacheControl }
  | { type: 'tool_result'; tool_use_id: string; content: string; cache_control?: CacheControl };

interface AnthropicMessage { role: 'user' | 'assistant'; content: AnthropicBlock[] }
interface AnthropicUsageAcc { seen: boolean; input: number; cacheCreate: number; cacheRead: number; output: number }

export function resolveAnthropicBase(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

function buildAnthropicHeaders(endpoint: EndpointConfig, isJson = true): Record<string, string> {
  const headers: Record<string, string> = {
    'anthropic-version': '2023-06-01',
    ...(isJson ? { 'Content-Type': 'application/json' } : {}),
    ...(endpoint.headers ?? {}),
  };
  if (endpoint.apiKey) headers['x-api-key'] = endpoint.apiKey;
  return headers;
}

function extractText(content: OpenAiWireMessage['content']): string {
  return typeof content === 'string'
    ? content
    : content.map((p) => (p.type === 'text' ? p.text : '[图片]')).filter(Boolean).join('\n');
}

function wireContentToBlocks(content: OpenAiWireMessage['content']): AnthropicBlock[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  const blocks: AnthropicBlock[] = [];
  for (const part of content) {
    if (part.type === 'text' && part.text) blocks.push({ type: 'text', text: part.text });
    else if (part.type === 'image_url') {
      const url = part.image_url.url;
      const m = url.match(/^data:([^;]+);base64,(.+)$/i);
      if (m) blocks.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
      else if (/^https?:\/\//i.test(url)) blocks.push({ type: 'image', source: { type: 'url', url } });
      else blocks.push({ type: 'text', text: '[图片]' });
    }
  }
  return blocks;
}

/**
 * Anthropic 思考预算归一化。
 *
 * `reasoningEffort` 在 UI 里是 provider-specific 自由文本（OpenAI 有 none/minimal，
 * 自建网关可能自定义档位），但 Anthropic 只有「开/关 + 预算」两种语义：
 * - 明确关闭档（none/minimal/off/disabled/no）→ 不发送 thinking（否则 UI 填 none
 *   反而会按最低档 1024 开启思考，与用户意图相反）；
 * - low/medium/high → 1024/2048/4096；
 * - 其他未知自定义档 → 按最低档 1024 归一（无法把任意字符串映射成预算，保守取下限）。
 * 空串/纯空白视为未设置。
 */
const ANTHROPIC_THINKING_OFF = new Set(['none', 'minimal', 'off', 'disabled', 'no']);
const ANTHROPIC_THINKING_BUDGETS: Record<string, number> = { low: 1024, medium: 2048, high: 4096 };
const DEFAULT_THINKING_BUDGET = 1024;

function resolveAnthropicThinkingBudget(effort: string | undefined): number | undefined {
  const normalized = effort?.trim().toLowerCase();
  if (!normalized || ANTHROPIC_THINKING_OFF.has(normalized)) return undefined;
  return ANTHROPIC_THINKING_BUDGETS[normalized] ?? DEFAULT_THINKING_BUDGET;
}

function buildAnthropicPayload(opts: OpenAiChatCallOptions): Record<string, unknown> {
  const systemBlocks: Array<{ type: 'text'; text: string; cache_control?: CacheControl }> = [];
  const declaredBlocks = opts.systemBlocks;
  let idx = 0;
  if (declaredBlocks) {
    for (const block of declaredBlocks) {
      if (!block.text.trim()) continue;
      systemBlocks.push({
        type: 'text',
        text: block.text,
        ...(block.cache ? { cache_control: { type: 'ephemeral' as const } } : {}),
      });
    }
    // sanitize 已把 systemBlocks 拼成首条 system 消息；这里改用真实分块，跳过该载体。
    while (idx < opts.messages.length && opts.messages[idx].role === 'system') idx++;
  } else {
    while (idx < opts.messages.length && opts.messages[idx].role === 'system') {
      const text = extractText(opts.messages[idx].content);
      if (text.trim()) systemBlocks.push({ type: 'text', text });
      idx++;
    }
    if (systemBlocks.length > 0) {
      systemBlocks[systemBlocks.length - 1]!.cache_control = { type: 'ephemeral' };
    }
  }

  const hasTools = Boolean(opts.tools && opts.tools.length > 0 && opts.capabilities.tools);
  const conv = opts.messages.slice(idx);
  // S2 是系统块之后的第一条历史消息；有后续消息时在此打第二个断点。
  const s2EndIdx = systemBlocks.length > 0 && conv.length > 1 ? 0 : -1;
  const messages: AnthropicMessage[] = [];
  const emittedToolUseIds = new Set<string>();
  const pushMsg = (role: 'user' | 'assistant', blocks: AnthropicBlock[]) => {
    if (blocks.length === 0) return;
    const prev = messages[messages.length - 1];
    // Cache breakpoints belong to blocks, including when user blocks share a message.
    if (prev?.role === role) prev.content.push(...blocks);
    else messages.push({ role, content: [...blocks] });
  };

  for (let i = 0; i < conv.length; i++) {
    const msg = conv[i];
    const role: 'user' | 'assistant' = msg.role === 'assistant' ? 'assistant' : 'user';
    let blocks: AnthropicBlock[];
    if (msg.role === 'assistant') {
      blocks = wireContentToBlocks(msg.content);
      const nextToolIds = new Set<string>();
      if (hasTools && msg.tool_calls?.length) {
        for (let j = i + 1; j < conv.length && conv[j].role === 'tool'; j++) {
          if (conv[j].tool_call_id) nextToolIds.add(conv[j].tool_call_id!);
        }
      }
      for (const tc of msg.tool_calls ?? []) {
        const fnName = tc.function.name || 'tool';
        if (hasTools && tc.id && nextToolIds.has(tc.id)) {
          emittedToolUseIds.add(tc.id);
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: fnName,
            input: parseToolArguments(tc.function.arguments).args,
          });
        } else blocks.push({ type: 'text', text: `[调用工具 ${fnName}(${tc.function.arguments || '{}'})]` });
      }
      if (blocks.length === 0) blocks = [{ type: 'text', text: ' ' }];
    } else if (msg.role === 'tool') {
      blocks = hasTools && msg.tool_call_id && emittedToolUseIds.has(msg.tool_call_id)
        ? [{ type: 'tool_result', tool_use_id: msg.tool_call_id, content: extractText(msg.content) }]
        : [{ type: 'text', text: `[工具 ${msg.name || 'tool'} 返回]\n${extractText(msg.content)}` }];
    } else if (msg.role === 'system') {
      const text = extractText(msg.content);
      blocks = text.trim() ? [{ type: 'text', text }] : [];
    } else {
      blocks = wireContentToBlocks(msg.content);
      if (blocks.length === 0) blocks = [{ type: 'text', text: ' ' }];
    }
    if (i === s2EndIdx && blocks.length > 0) blocks[blocks.length - 1].cache_control = { type: 'ephemeral' };
    pushMsg(role, blocks);
  }

  if (messages.length === 0) messages.push({ role: 'user', content: [{ type: 'text', text: ' ' }] });
  else if (messages[0].role !== 'user') messages.unshift({ role: 'user', content: [{ type: 'text', text: '(conversation start)' }] });

  const thinkingBudget = opts.capabilities.reasoning && !opts.quirks.dropReasoningEffort
    ? resolveAnthropicThinkingBudget(opts.params.reasoningEffort)
    : undefined;
  let maxTokens = opts.params.maxTokens ?? 2048;
  if (thinkingBudget !== undefined && maxTokens <= thinkingBudget) maxTokens = thinkingBudget + 1024;
  if (
    typeof opts.maxOutputTokens === 'number' &&
    Number.isFinite(opts.maxOutputTokens) &&
    opts.maxOutputTokens > 0
  ) {
    maxTokens = Math.min(maxTokens, Math.floor(opts.maxOutputTokens));
  }
  maxTokens = Math.max(1, maxTokens);

  const body: Record<string, unknown> = { model: opts.modelId, max_tokens: maxTokens, messages };
  if (systemBlocks.length > 0) body.system = systemBlocks;

  if (thinkingBudget !== undefined && maxTokens > thinkingBudget) {
    body.thinking = { type: 'enabled', budget_tokens: thinkingBudget };
  } else {
    if (opts.params.temperature !== undefined && !opts.quirks.dropTemperature) body.temperature = opts.params.temperature;
    if (opts.params.topP !== undefined && !opts.quirks.dropTopP) body.top_p = opts.params.topP;
  }

  if (hasTools) {
    const tools: Array<Record<string, unknown>> = opts.tools!.map((t) => ({
      name: t.name, description: t.description, input_schema: t.parameters,
    }));
    tools[tools.length - 1].cache_control = { type: 'ephemeral' };
    body.tools = tools;
    if (opts.toolChoice) body.tool_choice = { type: opts.toolChoice };
  }
  if (opts.onDelta) body.stream = true;
  return body;
}

function mergeAnthropicUsage(acc: AnthropicUsageAcc, raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const u = raw as Record<string, unknown>;
  acc.seen = true;
  if (typeof u.input_tokens === 'number' && Number.isFinite(u.input_tokens)) acc.input = u.input_tokens;
  if (typeof u.cache_creation_input_tokens === 'number' && Number.isFinite(u.cache_creation_input_tokens)) acc.cacheCreate = u.cache_creation_input_tokens;
  if (typeof u.cache_read_input_tokens === 'number' && Number.isFinite(u.cache_read_input_tokens)) acc.cacheRead = u.cache_read_input_tokens;
  if (typeof u.output_tokens === 'number' && Number.isFinite(u.output_tokens)) acc.output = u.output_tokens;
}

function finalizeUsage(
  acc: AnthropicUsageAcc,
  meta: { modelUid: string; task: ModelTaskRole; sessionId: string; latencyMs: number },
): LlmUsage | undefined {
  return acc.seen
    ? { ...meta, promptTokens: acc.input + acc.cacheCreate + acc.cacheRead, cachedTokens: acc.cacheRead, completionTokens: acc.output }
    : undefined;
}

async function consumeAnthropicSse(
  resp: Response,
  opts: OpenAiChatCallOptions,
  startedAt: number,
): Promise<ChatResult> {
  const secrets = endpointSecretValues(opts.endpoint);
  const reader = resp.body?.getReader();
  if (!reader) throw new Error('Anthropic returned empty streaming body');
  const idle = createIdleWatchdog(opts.signal, LLM_STREAM_IDLE_MS, 'LLM_STREAM_IDLE');
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let reasoning = '';
  let sawEffectiveFrame = false;
  let finishReason: ChatFinishReason | undefined;
  const usage: AnthropicUsageAcc = { seen: false, input: 0, cacheCreate: 0, cacheRead: 0, output: 0 };
  const toolMap = new Map<number, { id: string; name: string; argsJson: string; initialInput?: unknown }>();

  const handleData = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '[DONE]') return;
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(trimmed) as Record<string, unknown>; } catch { return; }

    const type = parsed.type;
    if (type === 'message_start') {
      mergeAnthropicUsage(usage, (parsed.message as Record<string, unknown> | undefined)?.usage);
    } else if (type === 'content_block_start') {
      const idx = typeof parsed.index === 'number' ? parsed.index : toolMap.size;
      const block = parsed.content_block as Record<string, unknown> | undefined;
      if (block?.type === 'tool_use') {
        sawEffectiveFrame = true;
        toolMap.set(idx, {
          id: typeof block.id === 'string' && block.id ? block.id : `toolu_${idx}`,
          name: typeof block.name === 'string' ? block.name : '',
          argsJson: '',
          initialInput: block.input && typeof block.input === 'object' ? block.input : undefined,
        });
      } else if (block?.type === 'text' && typeof block.text === 'string' && block.text) {
        sawEffectiveFrame = true;
        text += block.text;
        opts.onDelta?.({ text: block.text });
      } else if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
        sawEffectiveFrame = true;
        reasoning += block.thinking;
        opts.onDelta?.({ reasoning: block.thinking });
      }
    } else if (type === 'content_block_delta') {
      const idx = typeof parsed.index === 'number' ? parsed.index : 0;
      const delta = parsed.delta as Record<string, unknown> | undefined;
      if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
        sawEffectiveFrame = true;
        text += delta.text;
        opts.onDelta?.({ text: delta.text });
      } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
        sawEffectiveFrame = true;
        reasoning += delta.thinking;
        opts.onDelta?.({ reasoning: delta.thinking });
      } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        if (delta.partial_json) sawEffectiveFrame = true;
        const slot = toolMap.get(idx);
        if (slot) slot.argsJson += delta.partial_json;
      }
    } else if (type === 'message_delta') {
      const delta = parsed.delta as Record<string, unknown> | undefined;
      if (typeof delta?.stop_reason === 'string') finishReason = normalizeFinishReason(delta.stop_reason);
      mergeAnthropicUsage(usage, parsed.usage);
    } else if (type === 'error') {
      const message = `Anthropic stream error: ${String((parsed.error as Record<string, unknown> | undefined)?.message ?? 'unknown')}`;
      throw new UpstreamStreamError(message, streamErrorCode(message), sawEffectiveFrame, { secrets });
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
    while (true) {
      const { done, value } = await readNext();
      if (done) {
        completed = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        idle.pulse();
        if (line.startsWith('data:')) handleData(line.slice(5));
      }
    }
    if (buffer.trim().startsWith('data:')) {
      idle.pulse();
      handleData(buffer.trim().slice(5));
    }
  } catch (error) {
    throw withStreamContext(error, sawEffectiveFrame, LLM_ERROR_CODES.UNKNOWN, secrets);
  } finally {
    await closeStreamReader(reader, completed);
    idle.dispose();
  }

  const toolCalls = toolMap.size > 0
    ? [...toolMap.entries()].sort((a, b) => a[0] - b[0]).map(([, tc]) => {
        const parsed = parseToolArguments(tc.argsJson.trim() ? tc.argsJson : (tc.initialInput ?? {}));
        return {
          id: tc.id,
          name: tc.name,
          args: parsed.args,
          ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
        };
      })
    : undefined;

  if (sawEffectiveFrame && !text && !reasoning && (toolCalls?.length ?? 0) === 0) {
    throw new UpstreamStreamError(
      'Anthropic stream produced no usable content frame',
      LLM_ERROR_CODES.UNKNOWN,
      true,
      { secrets },
    );
  }

  if (finishReason === 'content_filter') {
    throw new UpstreamStreamError(
      'Anthropic response finished with stop_reason=content_filter',
      LLM_ERROR_CODES.CONTENT_FILTER,
      sawEffectiveFrame,
      { secrets },
    );
  }

  return {
    text,
    reasoning: reasoning || undefined,
    toolCalls: finishReason === 'length' ? undefined : toolCalls,
    ...(finishReason ? { finishReason } : {}),
    usage: finalizeUsage(usage, {
      modelUid: opts.modelUid, task: opts.task, sessionId: opts.sessionId, latencyMs: Date.now() - startedAt,
    }),
  };
}

export async function callAnthropicChat(opts: OpenAiChatCallOptions): Promise<ChatResult> {
  const startedAt = Date.now();
  const secrets = endpointSecretValues(opts.endpoint);
  const base = resolveAnthropicBase(opts.endpoint.baseUrl);
  const resp = await fetchUpstream(opts.fetchImpl, `${base}/messages`, {
    method: 'POST',
    headers: buildAnthropicHeaders(opts.endpoint, true),
    body: JSON.stringify(buildAnthropicPayload(opts)),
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

  if (opts.onDelta && (resp.headers.get('content-type') ?? '').includes('text/event-stream')) {
    return consumeAnthropicSse(resp, opts, startedAt);
  }

  const json = (await resp.json()) as Record<string, unknown>;
  const content = Array.isArray(json.content) ? (json.content as Array<Record<string, unknown>>) : [];
  let text = '';
  let reasoning = '';
  let sawEffectiveFrame = false;
  const toolCalls: Array<{ id: string; name: string; args: unknown; parseError?: string }> = [];

  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      text += block.text;
      if (block.text) sawEffectiveFrame = true;
    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
      reasoning += block.thinking;
      if (block.thinking) sawEffectiveFrame = true;
    }
    else if (block.type === 'tool_use' && typeof block.name === 'string') {
      sawEffectiveFrame = true;
      const parsed = parseToolArguments(block.input);
      toolCalls.push({
        id: typeof block.id === 'string' && block.id ? block.id : `toolu_${toolCalls.length}`,
        name: block.name,
        args: parsed.args,
        ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
      });
    }
  }
  if (opts.onDelta && (text || reasoning)) opts.onDelta({ text: text || undefined, reasoning: reasoning || undefined });

  const usageAcc: AnthropicUsageAcc = { seen: false, input: 0, cacheCreate: 0, cacheRead: 0, output: 0 };
  mergeAnthropicUsage(usageAcc, json.usage);
  const finishReason = normalizeFinishReason(json.stop_reason);
  const finalToolCalls = finishReason === 'length' ? undefined : (toolCalls.length > 0 ? toolCalls : undefined);
  if (sawEffectiveFrame && !text && !reasoning && (finalToolCalls?.length ?? 0) === 0) {
    throw new UpstreamStreamError(
      'Anthropic response produced no usable content after length truncation',
      LLM_ERROR_CODES.UNKNOWN,
      true,
      { secrets },
    );
  }
  if (finishReason === 'content_filter') {
    throw new UpstreamStreamError(
      'Anthropic response finished with stop_reason=content_filter',
      LLM_ERROR_CODES.CONTENT_FILTER,
      Boolean(text || reasoning || toolCalls.length),
      { secrets },
    );
  }
  return {
    text,
    reasoning: reasoning || undefined,
    toolCalls: finalToolCalls,
    ...(finishReason ? { finishReason } : {}),
    usage: finalizeUsage(usageAcc, { modelUid: opts.modelUid, task: opts.task, sessionId: opts.sessionId, latencyMs: Date.now() - startedAt }),
  };
}

export async function discoverAnthropicModels(
  endpoint: EndpointConfig, fetchImpl: typeof fetch, signal?: AbortSignal,
): Promise<ModelCatalogEntry[]> {
  const base = resolveAnthropicBase(endpoint.baseUrl);
  const resp = await fetchDiscoveryResponse(fetchImpl, `${base}/models`, { method: 'GET', headers: buildAnthropicHeaders(endpoint, false), signal });
  if (!resp.ok) throw new Error(`Anthropic model discovery failed (${resp.status}) for endpoint "${endpoint.id}"`);
  const json = await readDiscoveryJson<{ data?: Array<Record<string, unknown>> }>(resp, signal);
  const entries: ModelCatalogEntry[] = [];
  for (const item of Array.isArray(json.data) ? json.data : []) {
    if (typeof item.id !== 'string' || !item.id.trim()) continue;
    const modelId = item.id.trim();
    const baseEntry = inferModelCatalogEntry(endpoint.id, modelId, item);
    entries.push({
      ...baseEntry,
      ...(baseEntry.contextWindow === undefined && /claude/i.test(modelId)
        ? { contextWindow: 200000 }
        : {}),
    });
  }
  return entries;
}
