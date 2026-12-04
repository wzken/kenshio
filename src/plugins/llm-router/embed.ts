import { fileURLToPath } from 'node:url';
import type { EmbedProfile, EmbedRequest, EmbedResult, ModelTaskRole } from '../../contracts.ts';
import { createDeadline, raceWithSignal, timeoutOf } from '../../engine/timeout.ts';
import { splitModelUid, type EndpointConfig, type EndpointsFileConfig } from './catalog.ts';
import { callGeminiEmbed, imageUrlToGeminiPart, type GeminiPart } from './gemini-driver.ts';
import { callOllamaEmbed, stripBase64DataPrefix, type OllamaEmbedInput } from './ollama-driver.ts';
import { callOpenAiEmbed, fetchUpstream, HttpStatusError, l2Normalize } from './openai-driver.ts';
import { redactLogText } from '../logging/index.ts';
import { endpointSecretValues } from './redaction.ts';
import { isAbortError, sleepWithSignal } from './routing.ts';
import { buildSanitizedOpenAiMessages, DEFAULT_MAX_IMAGE_BYTES, type ImageResizerFn } from './sanitize.ts';

export interface BuiltinEmbedderProvider {
  profile: EmbedProfile;
  embed(texts: string[], kind: 'query' | 'document', signal?: AbortSignal): Promise<Float32Array[]>;
}

/** `embed()` 应用层默认超时；0 表示不限（只透传调用方 signal）。 */
export const DEFAULT_EMBED_TIMEOUT_MS = 30_000;

/** 请求参数本身不合法（缺 base64 图片等）：重试没有意义，直接失败并给出可读原因。 */
class EmbedRequestError extends Error {
  readonly retryable = false;
}

interface PreparedEmbedItem {
  text?: string;
  imageUrl?: string;
}

function shouldUseBuiltin(
  endpointsConfig: EndpointsFileConfig,
  modality: 'text' | 'vision',
  builtin?: BuiltinEmbedderProvider,
): boolean {
  if (!builtin || modality === 'vision' || builtin.profile.modality !== modality) return false;
  const configured = endpointsConfig.embedProfiles?.[modality];
  if (configured) return configured.id === builtin.profile.id && !configured.modelUid;
  return !endpointsConfig.roles?.embed_text?.primary;
}

export interface MultimodalEmbedCompatibility {
  compatible: boolean;
  reason: 'ready' | 'missing_text' | 'missing_vision' | 'dimension_mismatch';
  textDim?: number;
  visionDim?: number;
}

export function isEmbeddingGemmaModel(modelId: string | undefined): boolean {
  return Boolean(modelId && /embeddinggemma/i.test(modelId));
}

/**
 * 判断当前 `embed_text` 与 `embed_vision` 档位是否处于同一向量空间：
 * 只有两边都已配置且输出维度完全一致时（如 EmbeddingGemma 2 双绑定 768 维），
 * `MediaVault` 才把图片 + 配文直接写入 `vec_media`，保证文搜图不发生维度错位。
 */
export function checkMultimodalEmbedCompatibility(
  textProfile?: EmbedProfile,
  visionProfile?: EmbedProfile,
): MultimodalEmbedCompatibility {
  if (!textProfile || !Number.isInteger(textProfile.dim) || textProfile.dim <= 0) {
    return { compatible: false, reason: 'missing_text' };
  }
  if (!visionProfile || !Number.isInteger(visionProfile.dim) || visionProfile.dim <= 0) {
    return { compatible: false, reason: 'missing_vision', textDim: textProfile.dim };
  }
  if (textProfile.dim !== visionProfile.dim) {
    return {
      compatible: false,
      reason: 'dimension_mismatch',
      textDim: textProfile.dim,
      visionDim: visionProfile.dim,
    };
  }
  return {
    compatible: true,
    reason: 'ready',
    textDim: textProfile.dim,
    visionDim: visionProfile.dim,
  };
}

/** 构造 `prepareVisionInputs` 约定的多模态输入串：首行为图片路径/URI，其余为配文。 */
export function formatMultimodalEmbedInput(input: { imagePath?: string; text?: string }): string {
  const image = input.imagePath?.trim() ?? '';
  const text = input.text?.trim() ?? '';
  if (image && text) return `${image}\n${text}`;
  return image || text;
}

function buildDefaultProfile(modelId: string, modality: 'text' | 'vision'): EmbedProfile {
  if (isEmbeddingGemmaModel(modelId)) {
    return {
      id: `endpoint-${modelId}`,
      modality,
      dim: 768,
      mrl: true,
      hotDim: 768,
      coldDim: 256,
      coldType: 'float',
      queryPrefix: 'task: search result | query: ',
      docPrefix: 'title: none | text: ',
      maxTokens: 2048,
    };
  }
  return {
    id: `endpoint-${modelId}`,
    modality,
    dim: 1024,
    mrl: false,
    hotDim: 1024,
    coldDim: 1024,
    coldType: 'int8',
    queryPrefix: '',
    docPrefix: '',
    maxTokens: 2048,
  };
}

/**
 * 嵌入响应形状错误：条数/维度/数值任一不符都视为上游违约，**不得**静默改写
 * `profile.dim`（那会让已建表的 vec0 索引与查询向量悄悄错位），调用方据此降级纯 FTS。
 */
export class EmbedResponseError extends Error {
  readonly code: 'count_mismatch' | 'dim_mismatch' | 'invalid_value' | 'empty_vector';
  readonly detail: Record<string, unknown>;
  readonly retryable = false;

  constructor(
    code: EmbedResponseError['code'],
    message: string,
    detail: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'EmbedResponseError';
    this.code = code;
    this.detail = detail;
  }
}

function isFiniteVector(vector: unknown): vector is Float32Array {
  return vector instanceof Float32Array && vector.length > 0;
}

function hotDimensionOf(profile: EmbedProfile): number {
  const hotDim = Math.floor(profile.hotDim);
  if (!Number.isInteger(hotDim) || hotDim <= 0) return profile.dim;
  return profile.mrl && hotDim < profile.dim ? hotDim : profile.dim;
}

/**
 * 严格校验上游向量响应：
 * - 条数必须与输入文本条数严格一致（顺序一一对应，缺一即错位）；
 * - 每条都必须是非空 Float32Array，且**逐值有限**（拒绝 NaN/Infinity）；
 * - 维度必须等于已配置的 `profile.dim`；MRL 且 `hotDim < dim` 时也允许上游
 *   直接返回已截断的 `profile.hotDim`。两者都不能静默改写档位。
 *
 * 校验失败时先打结构化告警（含条数/维度/模型/端点），再抛出可识别错误。
 */
function validateVectors(params: {
  vectors: unknown;
  expectedCount: number;
  profile: EmbedProfile;
  modelId?: string;
  log: (message: string, detail?: unknown) => void;
}): Float32Array[] {
  const { vectors, expectedCount, profile, modelId, log } = params;
  const acceptedDims = new Set<number>([profile.dim]);
  if (hotDimensionOf(profile) < profile.dim) acceptedDims.add(hotDimensionOf(profile));
  const expectedDims = [...acceptedDims];
  if (!Array.isArray(vectors)) {
    log('[embed] 上游未返回向量数组（拒绝静默改写维度）', {
      expectedCount,
      expectedDims,
      modelId: modelId ?? profile.modelUid ?? profile.id,
    });
    throw new EmbedResponseError('count_mismatch', 'Embedding upstream returned a non-array payload', {
      expectedCount,
      expectedDims,
    });
  }
  if (vectors.length !== expectedCount) {
    log('[embed] 向量条数与输入条数不一致（拒绝静默改写维度）', {
      expectedCount,
      actualCount: vectors.length,
      expectedDims,
      modelId: modelId ?? profile.modelUid ?? profile.id,
    });
    throw new EmbedResponseError(
      'count_mismatch',
      `Embedding count mismatch: expected ${expectedCount}, got ${vectors.length}`,
      { expectedCount, actualCount: vectors.length },
    );
  }
  const out: Float32Array[] = [];
  for (const [index, raw] of vectors.entries()) {
    if (!isFiniteVector(raw)) {
      log('[embed] 向量为空或非 Float32Array（拒绝静默改写维度）', {
        index,
        expectedDim: profile.dim,
        received: raw === null || raw === undefined ? String(raw) : typeof raw,
      });
      throw new EmbedResponseError(
        'empty_vector',
        `Embedding #${index} is empty or not a Float32Array (expected dims ${expectedDims.join('/')})`,
        { index, expectedDims },
      );
    }
    if (!acceptedDims.has(raw.length)) {
      log('[embed] 向量维度与配置不一致（拒绝静默改写 profile.dim）', {
        index,
        expectedDims,
        actualDim: raw.length,
        modelId: modelId ?? profile.modelUid ?? profile.id,
        profileId: profile.id,
      });
      throw new EmbedResponseError(
        'dim_mismatch',
        `Embedding dimension mismatch: profile "${profile.id}" expects ${expectedDims.join('/')}, got ${raw.length} (index ${index})`,
        { index, expectedDims, actualDim: raw.length },
      );
    }
    for (let i = 0; i < raw.length; i += 1) {
      const value = raw[i]!;
      if (!Number.isFinite(value)) {
        log('[embed] 向量含 NaN/Infinity（拒绝写入索引）', {
          index,
          position: i,
          expectedDims,
        });
        throw new EmbedResponseError(
          'invalid_value',
          `Embedding #${index} contains a non-finite value at position ${i}`,
          { index, position: i, expectedDims },
        );
      }
    }
    out.push(raw);
  }
  return out;
}

/**
 * MRL 热表投影：上游无论返回原始 `dim` 还是已截断的 `hotDim`，最终统一切到
 * `hotDim` 并重新做 L2 归一化，保证 `profile.dim` 与已建 vec0 表永不混淆。
 */
function projectVectorsForHotIndex(
  vectors: readonly Float32Array[],
  profile: EmbedProfile,
): Float32Array[] {
  const hotDim = hotDimensionOf(profile);
  if (!profile.mrl || hotDim >= profile.dim) return [...vectors];
  return vectors.map((vector) => l2Normalize(
    vector.length === hotDim ? vector : vector.slice(0, hotDim),
  ));
}

export function resolveEmbedProfile(
  endpointsConfig: EndpointsFileConfig,
  modality: 'text' | 'vision' = 'text',
  builtin?: BuiltinEmbedderProvider,
): EmbedProfile | undefined {
  if (shouldUseBuiltin(endpointsConfig, modality, builtin)) return { ...builtin!.profile };
  const entry = endpointsConfig.embedProfiles?.[modality];
  if (entry) return { ...entry, modality };
  const roleUid = endpointsConfig.roles?.[modality === 'vision' ? 'embed_vision' : 'embed_text']?.primary;
  const parts = roleUid ? splitModelUid(roleUid) : undefined;
  return parts ? buildDefaultProfile(parts.modelId, modality) : undefined;
}

type VisionCandidate =
  | { kind: 'text' }
  | { kind: 'url'; value: string }
  | { kind: 'path'; value: string }
  | { kind: 'reject'; reason: string };

function classifyVisionLine(line: string): VisionCandidate {
  const trimmed = line.trim();
  if (!trimmed) return { kind: 'text' };
  if (/^data:image\/(png|jpeg|jpg|gif|webp);base64,/i.test(trimmed)) return { kind: 'url', value: trimmed };
  if (/^data:/i.test(trimmed)) return { kind: 'reject', reason: 'unsupported data URI' };
  if (/^https?:\/\/\S+$/i.test(trimmed)) return { kind: 'url', value: trimmed };
  if (/^file:\/\//i.test(trimmed)) {
    try { return { kind: 'path', value: fileURLToPath(trimmed) }; }
    catch { return { kind: 'reject', reason: 'malformed file URI' }; }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return { kind: 'reject', reason: 'unsupported URL scheme' };
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    /^[^\s]+\.(png|jpe?g|gif|webp|bmp|svg|tiff?|avif|heic|heif|ico)$/i.test(trimmed)
  ) {
    return { kind: 'path', value: trimmed };
  }
  return { kind: 'text' };
}

async function prepareVisionInputs(params: {
  texts: string[]; prefix: string; maxImageEdge: number; maxImageBytes: number;
  allowedImageDirs: string[]; imageResizer?: ImageResizerFn;
}): Promise<PreparedEmbedItem[]> {
  const out: PreparedEmbedItem[] = [];
  const visionCaps = { vision: true, tools: false, jsonMode: false, reasoning: false, embedding: true, decision: false };

  for (const raw of params.texts) {
    const lines = raw.split(/\r?\n/);
    const idx = lines.findIndex((l) => l.trim().length > 0);
    if (idx < 0) { out.push({ text: params.prefix }); continue; }

    const cand = classifyVisionLine(lines[idx]);
    if (cand.kind === 'reject') {
      throw new Error(`Rejected unsafe image input for vision embedding (${cand.reason})`);
    }
    if (cand.kind === 'text') {
      out.push({ text: `${params.prefix}${raw}` });
      continue;
    }

    const wire = await buildSanitizedOpenAiMessages({
      messages: [{
        role: 'user',
        content: [cand.kind === 'path' ? { type: 'image', path: cand.value } : { type: 'image', url: cand.value }],
      }],
      capabilities: visionCaps,
      maxImageEdge: params.maxImageEdge,
      maxImageBytes: params.maxImageBytes,
      allowedImageDirs: params.allowedImageDirs,
      imageResizer: params.imageResizer,
    });

    const content = wire[0]?.content;
    const firstPart = Array.isArray(content) ? content[0] : undefined;
    if (!firstPart || firstPart.type !== 'image_url') {
      throw new Error(
        'Rejected invalid or unauthorized image input for vision embedding (outside allowedImageDirs, bad magic bytes, or exceeds size cap)',
      );
    }
    const restText = lines.slice(idx + 1).join('\n').trim();
    out.push({ imageUrl: firstPart.image_url.url, ...(restText ? { text: `${params.prefix}${restText}` } : {}) });
  }
  return out;
}

async function callOpenAiMultimodalEmbed(params: {
  endpoint: EndpointConfig; modelId: string; items: PreparedEmbedItem[];
  targetDim?: number; mrl?: boolean; signal?: AbortSignal; fetchImpl: typeof fetch;
}): Promise<Float32Array[]> {
  const secrets = endpointSecretValues(params.endpoint);
  const base = params.endpoint.baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(params.endpoint.headers ?? {}) };
  if (params.endpoint.apiKey) headers.Authorization = `Bearer ${params.endpoint.apiKey}`;

  // TensorSharp / EmbeddingGemma 2 多模态 embeddings 要求每条输入是 { content: [...] }，
  // 不能直接塞 content parts 数组（会被当成非法 prompt 元素）。
  const multimodalInputs = params.items.map((item) => {
    const parts: Array<{ type: 'image_url'; image_url: { url: string } } | { type: 'text'; text: string }> = [];
    if (item.imageUrl) parts.push({ type: 'image_url', image_url: { url: item.imageUrl } });
    if (item.text) parts.push({ type: 'text', text: item.text });
    return { content: parts };
  });

  const resp = await fetchUpstream(params.fetchImpl, `${base}/embeddings`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: params.modelId,
      input: multimodalInputs,
      ...(params.mrl && params.targetDim && params.targetDim > 0 ? { dimensions: params.targetDim } : {}),
    }),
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

  const json = (await resp.json()) as { data?: Array<{ index?: number; embedding: number[] }> };
  return [...(json.data ?? [])]
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map((entry) => {
      const raw = entry.embedding;
      const len = params.mrl && params.targetDim && params.targetDim < raw.length ? params.targetDim : raw.length;
      const vec = new Float32Array(len);
      for (let i = 0; i < len; i++) vec[i] = raw[i];
      return l2Normalize(vec);
    });
}

async function callProtocolEmbed(params: {
  endpoint: EndpointConfig; modelId: string; items: PreparedEmbedItem[];
  kind: 'query' | 'document'; profile: EmbedProfile; signal?: AbortSignal; fetchImpl: typeof fetch;
}): Promise<Float32Array[]> {
  const { endpoint, modelId, items, kind, profile, signal, fetchImpl } = params;
  if (endpoint.protocol === 'openai') {
    if (items.some((i) => Boolean(i.imageUrl))) {
      return callOpenAiMultimodalEmbed({ endpoint, modelId, items, targetDim: profile.dim, mrl: profile.mrl, signal, fetchImpl });
    }
    return callOpenAiEmbed({ endpoint, modelId, inputs: items.map((i) => i.text ?? ''), targetDim: profile.dim, mrl: profile.mrl, signal, fetchImpl });
  }
  if (endpoint.protocol === 'gemini') {
    const geminiInputs: Array<string | GeminiPart[]> = items.map((item) => {
      if (!item.imageUrl) return item.text ?? '';
      const parts: GeminiPart[] = [imageUrlToGeminiPart(item.imageUrl)];
      if (item.text) parts.push({ text: item.text });
      return parts;
    });
    return callGeminiEmbed({ endpoint, modelId, inputs: geminiInputs, kind, targetDim: profile.dim, mrl: profile.mrl, signal, fetchImpl });
  }
  if (endpoint.protocol === 'ollama') {
    // Ollama /api/embed 的多模态是"逐条 map 形态"：{text?, image?}，image 为裸 base64。
    // 旧实现把图片塞进顶层 images、对应 input 退化成 ''，批量 ≥2 条时服务端无法知道
    // 图片属于哪条（下标失配）——改为每条输入自带图片，顺序与 vectors 一一对应。
    const inputs: OllamaEmbedInput[] = items.map((item) => {
      if (!item.imageUrl) return item.text ?? '';
      const b64 = stripBase64DataPrefix(item.imageUrl);
      if (!b64) {
        throw new EmbedRequestError(
          'Ollama multimodal embedding only accepts base64 data-URI images (local files or data:image/...); ' +
            'remote image URLs must be downloaded first',
        );
      }
      return item.text ? { text: item.text, image: b64 } : { image: b64 };
    });
    return callOllamaEmbed({
      endpoint, modelId, inputs, targetDim: profile.dim, mrl: profile.mrl, signal, fetchImpl,
    });
  }
  throw new Error(`Embedding protocol "${endpoint.protocol}" is not supported`);
}

export async function runEmbedRequest(params: {
  req: EmbedRequest; endpointsConfig: EndpointsFileConfig;
  findEndpoint: (id: string) => EndpointConfig | undefined; fetchImpl: typeof fetch;
  builtin?: BuiltinEmbedderProvider; retryCount?: number; retryBaseDelayMs?: number;
  embedTimeoutMs?: number;
  maxImageEdge?: number; maxImageBytes?: number; allowedImageDirs?: string[]; imageResizer?: ImageResizerFn;
  log?: (message: string, detail?: unknown) => void;
}): Promise<EmbedResult> {
  const { req, endpointsConfig, findEndpoint, fetchImpl, builtin } = params;
  req.signal?.throwIfAborted();
  const modality = req.modality ?? 'text';
  const log = params.log ?? ((message: string, detail?: unknown) => {
    let detailText = '';
    if (detail instanceof Error) detailText = `${detail.name}: ${detail.message}`;
    else if (typeof detail === 'string') detailText = detail;
    else if (detail !== undefined) {
      try {
        detailText = JSON.stringify(detail);
      } catch {
        detailText = String(detail);
      }
    }
    console.warn(redactLogText(detailText ? `${message} ${detailText}` : message));
  });

  if (shouldUseBuiltin(endpointsConfig, modality, builtin)) {
    const profile = builtin!.profile;
    const prefix = req.kind === 'query' ? profile.queryPrefix : profile.docPrefix;
    const vectors = await builtin!.embed(req.texts.map((t) => `${prefix}${t}`), req.kind, req.signal);
    return {
      vectors: projectVectorsForHotIndex(
        validateVectors({
          vectors,
          expectedCount: req.texts.length,
          profile,
          modelId: profile.modelUid ?? profile.id,
          log,
        }),
        profile,
      ),
      profile,
    };
  }

  const profileEntry = endpointsConfig.embedProfiles?.[modality];
  const roleTask: ModelTaskRole = modality === 'vision' ? 'embed_vision' : 'embed_text';
  const roleCfg = endpointsConfig.roles?.[roleTask];
  const candidateUids: string[] = [];
  for (const cand of [profileEntry?.modelUid, roleCfg?.primary, roleCfg?.fallback]) {
    const t = cand?.trim();
    if (t && !candidateUids.includes(t)) candidateUids.push(t);
  }
  if (candidateUids.length === 0) {
    throw new Error(
      modality === 'vision'
        ? 'No vision embedding model configured for task "embed_vision" (configure roles.embed_vision or embedProfiles.vision in endpoints.json)'
        : 'No embedding model configured for modality "text"',
    );
  }

  const firstParts = splitModelUid(candidateUids[0]);
  const profile: EmbedProfile = profileEntry
    ? {
        id: profileEntry.id, modality, dim: profileEntry.dim, mrl: profileEntry.mrl,
        hotDim: profileEntry.hotDim, coldDim: profileEntry.coldDim, coldType: profileEntry.coldType,
        queryPrefix: profileEntry.queryPrefix, docPrefix: profileEntry.docPrefix, maxTokens: profileEntry.maxTokens,
        ...(profileEntry.modelUid ? { modelUid: profileEntry.modelUid } : {}),
      }
    : buildDefaultProfile(firstParts?.modelId ?? roleTask, modality);

  const prefix = req.kind === 'query' ? profile.queryPrefix : profile.docPrefix;
  const items: PreparedEmbedItem[] =
    modality === 'vision'
      ? await prepareVisionInputs({
          texts: req.texts,
          prefix,
          maxImageEdge: Math.max(64, Math.floor(params.maxImageEdge ?? 1280)),
          maxImageBytes: Math.max(1, Math.floor(params.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES)),
          allowedImageDirs: params.allowedImageDirs ?? [],
          imageResizer: params.imageResizer,
        })
      : req.texts.map((t) => ({ text: `${prefix}${t}` }));

  const retryCount = Math.max(0, Math.floor(params.retryCount ?? 2));
  const retryBaseDelayMs = Math.max(0, Math.floor(params.retryBaseDelayMs ?? 300));
  const embedTimeoutMs = Math.max(0, Math.floor(params.embedTimeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS));

  let lastErr: unknown;
  for (const uid of candidateUids) {
    const parts = splitModelUid(uid);
    if (!parts) { lastErr = new Error(`Invalid embedding model uid "${uid}"`); continue; }
    const endpoint = findEndpoint(parts.endpointId);
    if (!endpoint) { lastErr = new Error(`Endpoint "${parts.endpointId}" not found or disabled`); continue; }
    if (endpoint.protocol !== 'openai' && endpoint.protocol !== 'gemini' && endpoint.protocol !== 'ollama') {
      lastErr = new Error(`Embedding protocol "${endpoint.protocol}" is not supported`);
      continue;
    }

    for (let attempt = 0; attempt <= retryCount; attempt++) {
      req.signal?.throwIfAborted();
      const deadline = createDeadline(req.signal, embedTimeoutMs, 'EMBED_CALL');
      const attemptSignal = embedTimeoutMs > 0 ? deadline.signal : req.signal;
      try {
        const vectors = await raceWithSignal(callProtocolEmbed({
          endpoint, modelId: parts.modelId, items, kind: req.kind, profile, signal: attemptSignal, fetchImpl,
        }), attemptSignal);
        return {
          vectors: projectVectorsForHotIndex(
            validateVectors({
              vectors,
              expectedCount: req.texts.length,
              profile,
              modelId: `${parts.endpointId}/${parts.modelId}`,
              log,
            }),
            profile,
          ),
          profile,
        };
      } catch (err) {
        lastErr = err;
        // 形状违约是确定性错误：换模型重试没有意义，直接把清晰错误抛给调用方。
        if (err instanceof EmbedResponseError) throw err;
        if (req.signal?.aborted) throw err;
        if (timeoutOf(deadline.signal, 'EMBED_CALL')) {
          // 超时是终态：同一端点重试只会再挂一次，直接换下一个候选模型。
          lastErr = new Error(
            `Embedding request timed out after ${embedTimeoutMs}ms (attempt ${attempt + 1})`,
          );
          break;
        }
        if (isAbortError(err)) throw err;
        const retryable =
          err instanceof HttpStatusError || err instanceof EmbedRequestError ? err.retryable : true;
        if (!retryable || attempt >= retryCount) break;
        deadline.dispose();
        await sleepWithSignal(retryBaseDelayMs * Math.pow(2, attempt), req.signal);
      } finally {
        deadline.dispose();
      }
    }
  }
  throw lastErr;
}
