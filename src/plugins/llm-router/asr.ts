import type {
  LlmTranscribeRequest,
  LlmTranscribeResult,
} from '../../contracts.ts';
import { splitModelUid, type EndpointConfig, type EndpointsFileConfig } from './catalog.ts';
import { HttpStatusError, LlmRequestError, rejectFiltered } from './openai-driver.ts';
import { endpointSecretValues, redactUpstreamText } from './redaction.ts';
import { isAbortError, resolveRoleCandidates, sleepWithSignal } from './routing.ts';

/**
 * ASR（语音转写）路由：OpenAI 兼容 `POST /audio/transcriptions`。
 *
 * 设计取舍：
 * - 只认管理员在 `endpoints.json` 里配置的端点，不接收任意 URL；自托管网关
 *   （127.0.0.1 / 内网域名 / Ollama 旁路）因此可以正常使用，不存在"模型地址 SSRF"；
 * - 音频来自 `MediaVault` 已校验的入站字节，不做二次远端抓取；
 * - 未配置 `roles.asr` 时抛 `AsrNotConfiguredError`，让调用方区分"能力未启用"与"上游故障"。
 */

export const ASR_NOT_CONFIGURED_CODE = 'ERR_LLM_ASR_NOT_CONFIGURED';
export const DEFAULT_ASR_TIMEOUT_MS = 60_000;
export const MAX_ASR_AUDIO_BYTES = 15 * 1024 * 1024;

export class AsrNotConfiguredError extends Error {
  readonly code = ASR_NOT_CONFIGURED_CODE;

  constructor(message = 'ASR 未配置：请在「模型与路由」中为 asr 绑定一个 OpenAI 兼容语音模型') {
    super(message);
    this.name = 'AsrNotConfiguredError';
  }
}

export class AsrTimeoutError extends Error {
  readonly code = 'ERR_LLM_ASR_TIMEOUT';

  constructor(timeoutMs: number) {
    super(`ASR 请求超时（${timeoutMs}ms）`);
    this.name = 'AsrTimeoutError';
  }
}

export class AsrProtocolError extends Error {
  readonly code = 'ERR_LLM_ASR_PROTOCOL';

  constructor(protocol: string) {
    super(`ASR 需要 OpenAI 兼容协议，当前端点协议为 "${protocol}"`);
    this.name = 'AsrProtocolError';
  }
}

function normalizeMime(mimeType: string): string {
  const mime = String(mimeType ?? '').split(';')[0]!.trim().toLowerCase();
  return mime && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime) ? mime : 'application/octet-stream';
}

const EXT_BY_MIME: Record<string, string> = {
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/amr': 'amr',
  'audio/silk': 'silk',
};

function safeFilename(request: LlmTranscribeRequest): string {
  const mime = normalizeMime(request.mimeType);
  const extension = EXT_BY_MIME[mime] ?? 'audio';
  const raw = String(request.filename ?? '').trim();
  const base = (raw.split(/[\\/]/).pop() ?? '').replace(/[^\w.-]+/g, '_').slice(0, 120);
  return base || `audio.${extension}`;
}

export function buildTranscriptionFormData(
  request: LlmTranscribeRequest,
  modelId: string,
): FormData {
  const mime = normalizeMime(request.mimeType);
  const bytes = request.audio instanceof Uint8Array ? request.audio : new Uint8Array(request.audio);
  const form = new FormData();
  const blobBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  form.append('file', new Blob([blobBuffer], { type: mime }), safeFilename(request));
  form.append('model', modelId);
  if (request.language?.trim()) form.append('language', request.language.trim().slice(0, 32));
  if (request.prompt?.trim()) form.append('prompt', request.prompt.trim().slice(0, 2000));
  return form;
}

function describeTranscribeFailure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface OpenAiTranscribeParams {
  endpoint: EndpointConfig;
  modelId: string;
  modelUid: string;
  request: LlmTranscribeRequest;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}

/** 真正发 multipart 请求；错误语义与聊天驱动保持一致（HttpStatusError 可重试判定）。 */
export async function callOpenAiTranscribe(params: OpenAiTranscribeParams): Promise<LlmTranscribeResult> {
  const { endpoint, modelId, modelUid, request, fetchImpl, timeoutMs } = params;
  const secrets = endpointSecretValues(endpoint);
  const audioBytes = request.audio instanceof Uint8Array ? request.audio : new Uint8Array(request.audio);
  if (audioBytes.byteLength === 0) throw new Error('ASR 音频为空');
  if (audioBytes.byteLength > MAX_ASR_AUDIO_BYTES) {
    throw new Error(`ASR 音频超过上限（${MAX_ASR_AUDIO_BYTES} bytes）`);
  }

  const base = endpoint.baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(endpoint.headers ?? {})) {
    // multipart 的 boundary 必须由 fetch 生成，配置里的 Content-Type 一律忽略。
    if (key.toLowerCase() !== 'content-type') headers[key] = value;
  }
  if (endpoint.apiKey) headers.Authorization = `Bearer ${endpoint.apiKey}`;

  const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  const signal = request.signal
    ? timeoutSignal
      ? AbortSignal.any([request.signal, timeoutSignal])
      : request.signal
    : timeoutSignal;

  let response: Response;
  try {
    response = await fetchImpl(`${base}/audio/transcriptions`, {
      method: 'POST',
      headers,
      body: buildTranscriptionFormData(request, modelId),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (timeoutSignal?.aborted) throw new AsrTimeoutError(timeoutMs);
    if (isAbortError(error) && request.signal?.aborted) throw error;
    throw new Error(redactUpstreamText(`ASR 请求失败：${describeTranscribeFailure(error)}`, secrets));
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new HttpStatusError(response.status, body, undefined, secrets, 2048);
  }

  let json: Record<string, unknown>;
  try {
    json = (await response.json()) as Record<string, unknown>;
  } catch {
    throw new Error('ASR 返回了非 JSON 响应');
  }

  rejectFiltered(json);
  const text = typeof json.text === 'string' ? json.text.trim() : '';
  if (!text) throw new Error('ASR 返回空转写');

  const language = typeof json.language === 'string' && json.language.trim() ? json.language.trim() : undefined;
  const rawDuration = json.duration ?? json.duration_sec ?? json.durationSec;
  const duration = Number(rawDuration);
  const durationSec = Number.isFinite(duration) && duration >= 0 ? duration : undefined;

  return {
    text,
    ...(language ? { language } : {}),
    ...(durationSec !== undefined ? { durationSec } : {}),
    model: modelUid,
  };
}

export interface AsrFallbackOptions {
  request: LlmTranscribeRequest;
  endpointsConfig: EndpointsFileConfig;
  findEndpoint: (endpointId: string) => EndpointConfig | undefined;
  fetchImpl: typeof fetch;
  retryCount: number;
  retryBaseDelayMs: number;
  defaultTimeoutMs: number;
}

/** 按 `roles.asr`（或显式 model）依次尝试主/备模型；全部失败后抛出最后一个可读错误。 */
export async function transcribeWithFallback(options: AsrFallbackOptions): Promise<LlmTranscribeResult> {
  const { request, endpointsConfig, findEndpoint, fetchImpl } = options;
  const { uids } = resolveRoleCandidates(endpointsConfig, 'asr', request.model);
  if (uids.length === 0) throw new AsrNotConfiguredError();

  const timeoutMs = Math.max(
    1000,
    Math.min(300_000, Math.floor(request.timeoutMs ?? options.defaultTimeoutMs)),
  );

  let lastError: unknown = new AsrNotConfiguredError();
  let retries = options.retryCount;
  for (const uid of uids) {
    request.signal?.throwIfAborted();
    if (endpointsConfig.overrides?.[uid]?.enabled === false) continue;
    const parts = splitModelUid(uid);
    if (!parts) {
      lastError = new Error(`ASR 模型 uid 非法：${uid}`);
      continue;
    }
    const endpoint = findEndpoint(parts.endpointId);
    if (!endpoint) {
      lastError = new Error(`ASR 端点不存在或已禁用：${parts.endpointId}`);
      continue;
    }
    if (endpoint.protocol !== 'openai') {
      lastError = new AsrProtocolError(endpoint.protocol);
      continue;
    }

    for (let attempt = 0; attempt <= Math.max(0, options.retryCount); attempt++) {
      try {
        return await callOpenAiTranscribe({
          endpoint,
          modelId: parts.modelId,
          modelUid: uid,
          request,
          fetchImpl,
          timeoutMs,
        });
      } catch (error) {
        lastError = error;
        if (request.signal?.aborted || isAbortError(error)) throw error;
        if (error instanceof LlmRequestError && error.code === 'CONTENT_FILTER') throw error;
        const retryable =
          error instanceof HttpStatusError
            ? error.retryable
            : !(error instanceof AsrTimeoutError) && !(error instanceof AsrProtocolError);
        if (!retryable || retries <= 0) break;
        retries--;
        await sleepWithSignal(options.retryBaseDelayMs * Math.pow(2, attempt), request.signal);
      }
    }
  }

  throw lastError;
}
