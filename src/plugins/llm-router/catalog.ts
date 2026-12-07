import fs from 'node:fs';
import path from 'node:path';
import type { EmbedProfile, ModelCallParams, ModelTaskRole } from '../../contracts.ts';
import { fetchDiscoveryResponse, readDiscoveryJson } from './discovery-http.ts';

export type EndpointProtocol = 'openai' | 'gemini' | 'anthropic' | 'ollama' | 'builtin';

export interface EndpointConfig {
  id: string;
  protocol: EndpointProtocol;
  baseUrl: string;
  apiKey?: string;
  accessToken?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
}

export interface RoleRouteConfig {
  primary?: string;
  fallback?: string;
  params?: ModelCallParams;
}

export interface EndpointsFileConfig {
  schemaVersion?: number;
  endpoints: EndpointConfig[];
  roles?: Partial<Record<ModelTaskRole, RoleRouteConfig>>;
  embedProfiles?: Partial<Record<'text' | 'vision', EmbedProfile>>;
  overrides?: Record<string, ModelOverrideEntry>;
  ignoredUids?: string[];
}

export interface ModelCapabilities {
  vision: boolean;
  tools: boolean;
  jsonMode: boolean;
  reasoning: boolean;
  embedding: boolean;
  /** Decisions API 专用模型（Jev / gemini-decision）：judge 角色走 /decisions。 */
  decision?: boolean;
}

export interface ModelQuirks {
  dropTemperature?: boolean;
  dropTopP?: boolean;
  dropResponseFormat?: boolean;
  useMaxCompletionTokens?: boolean;
  dropReasoningEffort?: boolean;
  dropStreamOptions?: boolean;
}

export interface ModelCatalogEntry {
  uid: string;
  endpointId: string;
  modelId: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportedParameters?: string[];
  reasoningLevels?: string[];
  modalities?: string[];
  capabilities: ModelCapabilities;
  quirks: ModelQuirks;
  defaultParams?: ModelCallParams;
  discoveredAt?: string;
  manual?: boolean;
}

export interface ModelOverrideEntry {
  enabled?: boolean;
  capabilities?: Partial<ModelCapabilities>;
  quirks?: Partial<ModelQuirks>;
  defaultParams?: ModelCallParams;
}

export const MODEL_STORE_SCHEMA_VERSION = 3;

export const SYSTEM_DEFAULT_PARAMS: ModelCallParams = {
  temperature: 0.7,
  maxTokens: 2048,
};

export function splitModelUid(uid: string): { endpointId: string; modelId: string } | undefined {
  const idx = uid.indexOf('/');
  if (idx <= 0 || idx === uid.length - 1) return undefined;
  return {
    endpointId: uid.slice(0, idx),
    modelId: uid.slice(idx + 1),
  };
}

type RawMeta = Record<string, unknown>;

function isRecord(value: unknown): value is RawMeta {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

const MAX_METADATA_LIST_ITEMS = 64;

/**
 * 把上游列表字段归一为字符串列表。兼容：
 * - `string[]` / 逗号分隔字符串 / JSON 数组字符串
 * - 对象包装（`{ input: [...] }`、`{ tools: true }`）
 * - 对象数组（`[{ name: 'low' }, { effort: 'high' }]`）
 */
function stringValues(value: unknown): string[] | undefined {
  const pushUnique = (target: string[], item: string): void => {
    const trimmed = item.trim();
    if (!trimmed) return;
    if (!target.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())) {
      target.push(trimmed);
    }
  };

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        return stringValues(JSON.parse(trimmed) as unknown);
      } catch {
        // 不是合法 JSON 数组时按逗号分隔处理。
      }
    }
    const out: string[] = [];
    for (const part of trimmed.split(',')) pushUnique(out, part);
    return out;
  }
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        pushUnique(out, item);
      } else if (isRecord(item)) {
        const candidate =
          item.effort ??
          item.level ??
          item.name ??
          item.id ??
          item.value ??
          item.label ??
          item.slug;
        if (typeof candidate === 'string') pushUnique(out, candidate);
      }
    }
    return out;
  }
  if (isRecord(value)) {
    const nested =
      value.input ??
      value.input_modalities ??
      value.modalities ??
      value.items ??
      value.efforts ??
      value.levels;
    if (nested !== undefined) return stringValues(nested);
    const out: string[] = [];
    for (const [key, item] of Object.entries(value)) {
      if (item === true) pushUnique(out, key);
      else if (typeof item === 'string') pushUnique(out, item);
    }
    return out;
  }
  return undefined;
}

/** 把上游可能出现的 string[] / { input: string[] } / { input_modalities: string[] } 归一为小写列表。 */
function stringList(value: unknown): string[] | undefined {
  return stringValues(value)?.map((item) => item.toLowerCase());
}

function readPath(raw: RawMeta, path: readonly string[]): unknown {
  let current: unknown = raw;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

function positiveInteger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

const CONTEXT_LENGTH_PATHS: ReadonlyArray<readonly string[]> = [
  ['context_length'],
  ['context_window'],
  ['max_model_len'],
  ['max_context_length'],
  ['inputTokenLimit'],
  ['input_token_limit'],
  ['max_input_tokens'],
];

const MAX_OUTPUT_PATHS: ReadonlyArray<readonly string[]> = [
  ['max_output_tokens'],
  ['maxOutputTokens'],
  ['outputTokenLimit'],
  ['output_token_limit'],
  ['max_completion_tokens'],
  ['max_completion_output_tokens'],
  ['max_tokens'],
  ['top_provider', 'max_completion_tokens'],
];

const SUPPORTED_PARAMETER_PATHS: ReadonlyArray<readonly string[]> = [
  ['supported_parameters'],
  ['supportedParameters'],
  ['architecture', 'supported_parameters'],
];

const REASONING_LEVEL_PATHS: ReadonlyArray<readonly string[]> = [
  ['reasoning_levels'],
  ['reasoningLevels'],
  ['supported_reasoning_efforts'],
  ['reasoning_efforts'],
  ['reasoning', 'supported_efforts'],
  ['reasoning', 'supported_levels'],
  ['reasoning', 'levels'],
  ['capabilities', 'reasoning_levels'],
  ['capabilities', 'reasoningLevels'],
];

const MODALITY_PATHS: ReadonlyArray<readonly string[]> = [
  ['modalities'],
  ['input_modalities'],
  ['architecture', 'input_modalities'],
  ['architecture', 'modalities'],
  ['capabilities', 'input_modalities'],
];

function firstNumber(raw: RawMeta, paths: ReadonlyArray<readonly string[]>): number | undefined {
  for (const path of paths) {
    const parsed = positiveInteger(readPath(raw, path));
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function firstStringList(
  raw: RawMeta,
  paths: ReadonlyArray<readonly string[]>,
): string[] | undefined {
  for (const path of paths) {
    const value = readPath(raw, path);
    if (value === undefined || value === null) continue;
    const parsed = stringValues(value);
    if (parsed !== undefined) return parsed.slice(0, MAX_METADATA_LIST_ITEMS);
  }
  return undefined;
}

interface UpstreamModelMetadata {
  contextWindow?: number;
  maxOutputTokens?: number;
  supportedParameters?: string[];
  reasoningLevels?: string[];
  modalities?: string[];
}

function upstreamModelMetadata(rawMeta?: RawMeta): UpstreamModelMetadata {
  if (!rawMeta) return {};
  const contextWindow = firstNumber(rawMeta, CONTEXT_LENGTH_PATHS);
  const maxOutputTokens = firstNumber(rawMeta, MAX_OUTPUT_PATHS);
  const supportedParameters = firstStringList(rawMeta, SUPPORTED_PARAMETER_PATHS);
  const reasoningLevels = firstStringList(rawMeta, REASONING_LEVEL_PATHS);
  const modalities = firstStringList(rawMeta, MODALITY_PATHS)?.map((item) => item.toLowerCase());
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(supportedParameters !== undefined ? { supportedParameters } : {}),
    ...(reasoningLevels !== undefined ? { reasoningLevels } : {}),
    ...(modalities !== undefined ? { modalities } : {}),
  };
}

function boolField(value: unknown, keys: readonly string[]): boolean | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of keys) {
    const raw = value[key];
    if (typeof raw === 'boolean') return raw;
  }
  return undefined;
}

function includesAny(list: readonly string[] | undefined, needles: readonly string[]): boolean | undefined {
  if (!list) return undefined;
  return needles.some((needle) =>
    list.some((item) => item.toLowerCase().includes(needle.toLowerCase())),
  );
}

/**
 * 从各协议的真实元数据里读能力；返回 undefined 表示"上游没给这个字段"，
 * 由名称启发式兜底。调用方按 vision/tools/jsonMode/reasoning/embedding/decision 顺序合并。
 */
export function capabilityOverridesFromMeta(rawMeta?: RawMeta): Partial<ModelCapabilities> {
  if (!rawMeta) return {};
  const out: Partial<ModelCapabilities> = {};

  const architecture = isRecord(rawMeta.architecture) ? rawMeta.architecture : undefined;
  const capabilities = isRecord(rawMeta.capabilities) ? rawMeta.capabilities : undefined;

  // OpenRouter / NewAPI / SiliconFlow：modalities 或 architecture.input_modalities
  const modalities =
    stringList(rawMeta.input_modalities) ??
    stringList(rawMeta.modalities) ??
    stringList(architecture?.input_modalities) ??
    stringList(architecture?.modalities) ??
    stringList(capabilities?.input_modalities);
  if (modalities) out.vision = modalities.includes('image') || modalities.includes('video');

  // OpenRouter / LiteLLM：supported_parameters 是真实能力清单
  const supportedParameters =
    stringList(rawMeta.supported_parameters) ??
    stringList(rawMeta.supportedParameters) ??
    stringList(architecture?.supported_parameters);
  if (supportedParameters) {
    out.tools = includesAny(supportedParameters, ['tools', 'tool_choice', 'function_calling', 'function-call']);
    out.jsonMode = includesAny(supportedParameters, [
      'response_format',
      'structured_outputs',
      'json_schema',
      'json_mode',
    ]);
    out.reasoning = includesAny(supportedParameters, ['reasoning', 'reasoning_effort', 'include_reasoning', 'thinking']);
  }

  const reasoningLevels = firstStringList(rawMeta, REASONING_LEVEL_PATHS);
  if (reasoningLevels && reasoningLevels.length > 0) out.reasoning = true;

  // Gemini：supportedGenerationMethods
  const generationMethods =
    stringList(rawMeta.supportedGenerationMethods) ??
    stringList(rawMeta.supported_generation_methods);
  if (generationMethods) {
    if (includesAny(generationMethods, ['embedcontent', 'embedding', 'embed'])) out.embedding = true;
    if (includesAny(generationMethods, ['decide', 'decision'])) out.decision = true;
  }

  // 显式 capabilities 对象优先级最高（vision/tools/reasoning/embedding/decision）
  if (capabilities) {
    const vision = boolField(capabilities, ['vision', 'image', 'multimodal']);
    if (vision !== undefined) out.vision = vision;
    const tools = boolField(capabilities, ['tools', 'tool_calling', 'function_calling']);
    if (tools !== undefined) out.tools = tools;
    const reasoning = boolField(capabilities, ['reasoning', 'thinking']);
    if (reasoning !== undefined) out.reasoning = reasoning;
    const embedding = boolField(capabilities, ['embedding', 'embeddings']);
    if (embedding !== undefined) out.embedding = embedding;
    const decision = boolField(capabilities, ['decision', 'decisions']);
    if (decision !== undefined) out.decision = decision;
    const json = boolField(capabilities, ['json', 'json_mode', 'structured_output']);
    if (json !== undefined) out.jsonMode = json;
  }

  // Ollama /api/show：details.families 里出现 clip / mllama / projector 即多模态
  const details = isRecord(rawMeta.details) ? rawMeta.details : undefined;
  const families = stringList(details?.families);
  if (
    out.vision === undefined &&
    families &&
    includesAny(families, ['clip', 'mllama', 'vision', 'vl', 'projector'])
  ) {
    out.vision = true;
  }

  return out;
}

export function inferModelCatalogEntry(
  endpointId: string,
  modelId: string,
  rawMeta?: Record<string, unknown>,
): ModelCatalogEntry {
  const lower = modelId.toLowerCase();
  const normalized = lower.replace(/^models\//, '');
  const isEmbedding = /(embed|bge-|e5-|gte-|minilm|siglip|clip)/i.test(lower);
  const isDecision =
    !isEmbedding &&
    (/^gemini-decision/i.test(normalized) ||
      /(^|[/:_-])jev($|[/:_-])/i.test(normalized) ||
      /(^|[/:_-])decision($|[/:_-])/i.test(normalized));
  const isOpenAiReasoning =
    /(^|[/:_-])(o1|o3|o4)([/:_-]|$)/i.test(lower) || /(^|[/:_-])gpt-5/i.test(lower);
  const baseReasoning =
    isOpenAiReasoning ||
    /(reasoner|deepseek-r1|deepseek-v4|deepseek-flash|qwq|thinking|r1-|claude-3-7|claude-(sonnet|opus|haiku)-4|claude-4|claude-5|gemini-2\.5|gemini-3|qwen3|kimi-k2|glm-4\.5)/i.test(
      lower,
    );
  const isReasoning = !isEmbedding && !isDecision && baseReasoning;
  const isVision =
    !isEmbedding &&
    !isDecision &&
    /(gpt-4o|gpt-4\.1|gpt-4-vision|gpt-5|claude-3|claude-4|claude-5|claude-(sonnet|opus|haiku)-4|claude-(sonnet|opus|haiku)-5|gemini-|qwen.*vl|vl-|vision|pixtral|llava|glm-4v|glm-4\.5v|internvl|gemma-?3|gemma-?4|kimi.*vl|minicpm-v|moondream)/i.test(
      lower,
    );
  const isLegacyO1 = /(^|[/:_-])o1-(mini|preview)/i.test(lower);

  const metadata = upstreamModelMetadata(rawMeta);
  const meta = capabilityOverridesFromMeta(rawMeta);
  const vision = meta.vision ?? isVision;
  const embedding = meta.embedding ?? isEmbedding;
  const decision = embedding ? false : (meta.decision ?? isDecision);
  const tools = meta.tools ?? (!embedding && !decision && !isLegacyO1);
  const jsonMode = meta.jsonMode ?? (!embedding && !decision && !isLegacyO1);
  const reasoning = meta.reasoning ?? isReasoning;

  const quirks: ModelQuirks = {};
  if (isOpenAiReasoning) {
    quirks.dropTemperature = true;
    quirks.dropTopP = true;
    quirks.useMaxCompletionTokens = true;
  }

  return {
    uid: `${endpointId}/${modelId}`,
    endpointId,
    modelId,
    ...metadata,
    capabilities: {
      vision,
      tools,
      jsonMode,
      reasoning,
      embedding,
      decision,
    },
    quirks,
    discoveredAt: new Date().toISOString(),
  };
}

export interface QuirkPatch {
  quirks?: Partial<ModelQuirks>;
  capabilities?: Partial<ModelCapabilities>;
  reason: string;
}

/**
 * L3 runtime self-healing: inspect upstream HTTP 400 error body and derive parameter/capability quirks.
 */
export function detectQuirkFrom400(errorBody: string): QuirkPatch | undefined {
  const lower = errorBody.toLowerCase();

  if (
    lower.includes('max_completion_tokens') &&
    (lower.includes('max_tokens') || lower.includes('unsupported parameter'))
  ) {
    return {
      quirks: { useMaxCompletionTokens: true },
      reason: 'useMaxCompletionTokens',
    };
  }

  if (
    lower.includes('temperature') &&
    (lower.includes('top_p') || lower.includes('topp')) &&
    /(cannot both|not both|mutually exclusive|only one)/i.test(lower)
  ) {
    return {
      quirks: { dropTopP: true },
      reason: 'dropTopP',
    };
  }

  if (
    lower.includes('temperature') &&
    /(unsupported|not supported|does not support|invalid|only.*default|cannot be)/i.test(lower)
  ) {
    return {
      quirks: { dropTemperature: true },
      reason: 'dropTemperature',
    };
  }

  if (
    (lower.includes('top_p') || lower.includes('topp')) &&
    /(unsupported|not supported|does not support|invalid|cannot be)/i.test(lower)
  ) {
    return {
      quirks: { dropTopP: true },
      reason: 'dropTopP',
    };
  }

  if (
    (lower.includes('response_format') ||
      lower.includes('responsemimetype') ||
      lower.includes('response_mime_type')) &&
    /(unsupported|not supported|does not support|invalid|unknown|not allowed)/i.test(lower)
  ) {
    return {
      quirks: { dropResponseFormat: true },
      reason: 'dropResponseFormat',
    };
  }

  if (
    lower.includes('reasoning_effort') &&
    /(unsupported|not supported|does not support|invalid|unknown)/i.test(lower)
  ) {
    return {
      quirks: { dropReasoningEffort: true },
      reason: 'dropReasoningEffort',
    };
  }

  if (
    (lower.includes('stream_options') || lower.includes('include_usage')) &&
    /(unsupported|not supported|does not support|invalid|unknown|unrecognized|not allowed|not permitted|unexpected|cannot be)/i.test(
      lower,
    )
  ) {
    return {
      quirks: { dropStreamOptions: true },
      reason: 'dropStreamOptions',
    };
  }

  if (
    (lower.includes('tools') || lower.includes('function calling') || lower.includes('tool_choice')) &&
    /(not support|unsupported|does not support|not allowed|not enabled)/i.test(lower)
  ) {
    return {
      capabilities: { tools: false },
      reason: 'disableTools',
    };
  }

  return undefined;
}

/**
 * Parameter merge precedence:
 * System safe defaults < Catalog defaultParams < Role defaultParams < Model overrides < Slot/Decision params
 */
export function mergeModelCallParams(
  catalogDefault?: ModelCallParams,
  roleDefault?: ModelCallParams,
  overrideDefault?: ModelCallParams,
  slotParams?: ModelCallParams,
  maxOutputTokens?: number,
): ModelCallParams {
  const merged: ModelCallParams = { ...SYSTEM_DEFAULT_PARAMS };
  for (const layer of [catalogDefault, roleDefault, overrideDefault, slotParams]) {
    if (!layer) continue;
    if (layer.temperature !== undefined) merged.temperature = layer.temperature;
    if (layer.maxTokens !== undefined) merged.maxTokens = layer.maxTokens;
    if (layer.topP !== undefined) merged.topP = layer.topP;
    if (layer.reasoningEffort !== undefined) merged.reasoningEffort = layer.reasoningEffort;
  }
  if (
    typeof maxOutputTokens === 'number' &&
    Number.isFinite(maxOutputTokens) &&
    maxOutputTokens > 0 &&
    merged.maxTokens !== undefined &&
    merged.maxTokens > maxOutputTokens
  ) {
    merged.maxTokens = Math.floor(maxOutputTokens);
  }
  return merged;
}

function extractModelItems(payload: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(payload)) {
    return payload.filter(isRecord);
  }
  if (!isRecord(payload)) return [];
  if (Array.isArray(payload.data)) return payload.data.filter(isRecord);
  if (Array.isArray(payload.models)) return payload.models.filter(isRecord);
  // 少数网关会把列表再包一层：{ data: { models: [...] } } / { result: { data: [...] } }
  if (isRecord(payload.data)) {
    if (Array.isArray(payload.data.models)) return payload.data.models.filter(isRecord);
    if (Array.isArray(payload.data.data)) return payload.data.data.filter(isRecord);
  }
  return [];
}

export async function discoverOpenAiModels(
  endpoint: EndpointConfig,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ModelCatalogEntry[]> {
  const base = endpoint.baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = {
    ...(endpoint.headers ?? {}),
  };
  if (endpoint.apiKey) {
    headers.Authorization = `Bearer ${endpoint.apiKey}`;
  }

  let resp = await fetchDiscoveryResponse(fetchImpl, `${base}/models`, { method: 'GET', headers, signal });
  // 部分自建网关把 OpenAI 兼容接口挂在 /v1 下，而用户只填了根地址。
  if (resp.status === 404 && !/\/v1(?:\/|$)/i.test(base)) {
    resp = await fetchDiscoveryResponse(fetchImpl, `${base}/v1/models`, { method: 'GET', headers, signal });
  }
  if (!resp.ok) {
    throw new Error(`Model discovery failed (${resp.status}) for endpoint "${endpoint.id}"`);
  }
  const json = await readDiscoveryJson<unknown>(resp, signal);
  const entries: ModelCatalogEntry[] = [];
  for (const item of extractModelItems(json)) {
    if (typeof item.id === 'string' && item.id.trim()) {
      entries.push(inferModelCatalogEntry(endpoint.id, item.id.trim(), item));
    }
  }
  return entries;
}

export function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function normalizeEndpointsFileConfig(raw: unknown): EndpointsFileConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { endpoints: [] };
  }
  const obj = raw as Record<string, unknown>;
  const rawEndpoints = Array.isArray(obj.endpoints) ? obj.endpoints : [];
  const endpoints: EndpointConfig[] = [];
  for (const item of rawEndpoints) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const ep = item as Record<string, unknown>;
    if (
      typeof ep.id !== 'string' ||
      !ep.id.trim() ||
      typeof ep.protocol !== 'string' ||
      typeof ep.baseUrl !== 'string'
    ) {
      continue;
    }
    endpoints.push(item as EndpointConfig);
  }
  const roles =
    obj.roles && typeof obj.roles === 'object' && !Array.isArray(obj.roles)
      ? (obj.roles as EndpointsFileConfig['roles'])
      : undefined;
  const embedProfiles =
    obj.embedProfiles && typeof obj.embedProfiles === 'object' && !Array.isArray(obj.embedProfiles)
      ? (obj.embedProfiles as EndpointsFileConfig['embedProfiles'])
      : undefined;
  return {
    endpoints,
    roles,
    embedProfiles,
    overrides: normalizeOverridesMap(obj.overrides),
    ignoredUids: normalizeIgnoredUids(obj.ignoredUids),
    ...(typeof obj.schemaVersion === 'number' ? { schemaVersion: obj.schemaVersion } : {}),
  };
}

export function normalizeIgnoredUids(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const uid = item.trim();
    if (uid && !out.includes(uid)) out.push(uid);
  }
  return out;
}

export function normalizeOverridesMap(raw: unknown): Record<string, ModelOverrideEntry> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, ModelOverrideEntry> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = v as ModelOverrideEntry;
    }
  }
  return out;
}

export function normalizeCatalogMap(raw: unknown): Record<string, ModelCatalogEntry> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, ModelCatalogEntry> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = v as ModelCatalogEntry;
    }
  }
  return out;
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

// ===== 模型条目 schema（catalog / override 共用的写入校验） =====

export const MAX_REASONING_EFFORT_LENGTH = 32;
export const MODEL_CAPABILITY_KEYS = [
  'vision',
  'tools',
  'jsonMode',
  'reasoning',
  'embedding',
  'decision',
] as const;
export const MODEL_QUIRK_KEYS = [
  'dropTemperature',
  'dropTopP',
  'dropResponseFormat',
  'useMaxCompletionTokens',
  'dropReasoningEffort',
  'dropStreamOptions',
] as const;
export const MODEL_PARAM_KEYS = ['temperature', 'topP', 'maxTokens', 'reasoningEffort'] as const;

export class ModelStoreError extends Error {
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(status: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ModelsStoreError';
    this.status = status;
    if (details) this.details = details;
  }
}

function failModelStore(status: number, message: string, details?: Record<string, unknown>): never {
  throw new ModelStoreError(status, message, details);
}

export function defaultModelCapabilities(): ModelCapabilities {
  return { vision: false, tools: false, jsonMode: false, reasoning: false, embedding: false, decision: false };
}

export function normalizeModelCapabilities(raw: unknown): ModelCapabilities {
  const out = defaultModelCapabilities();
  if (isRecord(raw)) for (const key of MODEL_CAPABILITY_KEYS) if (raw[key] === true) out[key] = true;
  return out;
}

export function normalizeModelQuirks(raw: unknown): ModelQuirks {
  const out: ModelQuirks = {};
  if (isRecord(raw)) for (const key of MODEL_QUIRK_KEYS) if (raw[key] === true) out[key] = true;
  return out;
}

export function normalizeModelCallParams(raw: unknown): ModelCallParams | undefined {
  if (!isRecord(raw)) return undefined;
  const out: ModelCallParams = {};
  if (typeof raw.temperature === 'number' && raw.temperature >= 0 && raw.temperature <= 2) out.temperature = raw.temperature;
  if (typeof raw.topP === 'number' && raw.topP >= 0 && raw.topP <= 1) out.topP = raw.topP;
  if (typeof raw.maxTokens === 'number' && Number.isInteger(raw.maxTokens) && raw.maxTokens > 0) out.maxTokens = raw.maxTokens;
  if (typeof raw.reasoningEffort === 'string') {
    const effort = raw.reasoningEffort.trim();
    if (effort && effort.length <= MAX_REASONING_EFFORT_LENGTH) out.reasoningEffort = effort;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeReasoningEffort(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    failModelStore(400, 'Invalid defaultParams.reasoningEffort: must be a non-empty string');
  }
  const effort = raw.trim();
  if (effort.length > MAX_REASONING_EFFORT_LENGTH) {
    failModelStore(400, `Invalid defaultParams.reasoningEffort: must be at most ${MAX_REASONING_EFFORT_LENGTH} characters`);
  }
  return effort;
}

function checkBooleanFields(
  raw: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
  noun: string,
): void {
  for (const [key, value] of Object.entries(raw)) {
    if (!allowed.includes(key)) failModelStore(400, `Invalid ${label}: unknown ${noun} "${key}"`);
    if (typeof value !== 'boolean') failModelStore(400, `Invalid ${label}: ${noun} "${key}" must be a boolean`);
  }
}

export function parseModelCapabilities(raw: unknown, label = 'model entry'): ModelCapabilities {
  if (raw === undefined) return defaultModelCapabilities();
  if (!isRecord(raw)) failModelStore(400, `Invalid ${label}: "capabilities" must be an object of booleans`);
  checkBooleanFields(raw, MODEL_CAPABILITY_KEYS, label, 'capability');
  return normalizeModelCapabilities(raw);
}

export function parseModelQuirks(raw: unknown, label = 'model entry'): ModelQuirks | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) failModelStore(400, `Invalid ${label}: "quirks" must be an object of booleans`);
  checkBooleanFields(raw, MODEL_QUIRK_KEYS, label, 'quirk');
  const out = normalizeModelQuirks(raw);
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parseModelCallParams(raw: unknown, label = 'model entry'): ModelCallParams | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) failModelStore(400, `Invalid ${label}: "defaultParams" must be an object`);
  const out: ModelCallParams = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!(MODEL_PARAM_KEYS as readonly string[]).includes(key)) {
      failModelStore(400, `Invalid ${label}: unknown defaultParams field "${key}"`);
    }
    if (key === 'reasoningEffort') {
      out.reasoningEffort = sanitizeReasoningEffort(value);
      continue;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      failModelStore(400, `Invalid defaultParams.${key}: must be a finite number`);
    }
    if (key === 'temperature') {
      if (value < 0 || value > 2) failModelStore(400, 'Invalid defaultParams.temperature: must be within 0..2');
      out.temperature = value;
    } else if (key === 'topP') {
      if (value < 0 || value > 1) failModelStore(400, 'Invalid defaultParams.topP: must be within 0..1');
      out.topP = value;
    } else {
      if (!Number.isInteger(value) || value < 1 || value > 1_000_000) {
        failModelStore(400, 'Invalid defaultParams.maxTokens: must be a positive integer');
      }
      out.maxTokens = value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parseModelOverride(raw: unknown): ModelOverrideEntry | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) failModelStore(400, 'Invalid override: expected an object or null');
  const out: ModelOverrideEntry = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'enabled') {
      if (typeof value !== 'boolean') failModelStore(400, 'Invalid override.enabled: must be a boolean');
      out.enabled = value;
    } else if (key === 'capabilities') {
      if (!isRecord(value)) failModelStore(400, 'Invalid override.capabilities: must be an object');
      checkBooleanFields(value, MODEL_CAPABILITY_KEYS, 'override.capabilities', 'capability');
      const partial = value as Partial<ModelCapabilities>;
      if (Object.keys(partial).length > 0) out.capabilities = partial;
    } else if (key === 'quirks') {
      if (!isRecord(value)) failModelStore(400, 'Invalid override.quirks: must be an object');
      checkBooleanFields(value, MODEL_QUIRK_KEYS, 'override.quirks', 'quirk');
      const partial = value as Partial<ModelQuirks>;
      if (Object.keys(partial).length > 0) out.quirks = partial;
    } else if (key === 'defaultParams') {
      const params = parseModelCallParams(value, 'override');
      if (params) out.defaultParams = params;
    } else {
      failModelStore(400, `Invalid override: unknown field "${key}"`);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
