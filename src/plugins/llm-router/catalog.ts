import fs from 'node:fs';
import path from 'node:path';
import type { EmbedProfile, ModelCallParams, ModelTaskRole } from '../../contracts.ts';

export type EndpointProtocol = 'openai' | 'gemini' | 'anthropic' | 'ollama' | 'builtin';

export interface EndpointConfig {
  id: string;
  protocol: EndpointProtocol;
  baseUrl: string;
  apiKey?: string;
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
  capabilities: ModelCapabilities;
  quirks: ModelQuirks;
  defaultParams?: ModelCallParams;
  discoveredAt?: string;
}

export interface ModelOverrideEntry {
  enabled?: boolean;
  capabilities?: Partial<ModelCapabilities>;
  quirks?: Partial<ModelQuirks>;
  defaultParams?: ModelCallParams;
}

export const MODEL_STORE_SCHEMA_VERSION = 3;
const LEGACY_OVERRIDES_FILE = 'model-overrides.json';
const LEGACY_IGNORE_FILE = 'model-catalog-ignore.json';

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

/** 把上游可能出现的 string[] / { input: string[] } / { input_modalities: string[] } 归一为小写列表。 */
function stringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string').map((item) => item.toLowerCase());
  }
  if (isRecord(value)) {
    return (
      stringList(value.input) ??
      stringList(value.input_modalities) ??
      stringList(value.modalities) ??
      stringList(value.items)
    );
  }
  return undefined;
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
  return needles.some((needle) => list.some((item) => item.includes(needle)));
}

/**
 * 从各协议的真实元数据里读能力；返回 undefined 表示"上游没给这个字段"，
 * 由名称启发式兜底。调用方按 vision/tools/jsonMode/reasoning/embedding/decision 顺序合并。
 */
function capabilitiesFromMeta(rawMeta?: RawMeta): Partial<ModelCapabilities> {
  if (!rawMeta) return {};
  const out: Partial<ModelCapabilities> = {};

  const architecture = isRecord(rawMeta.architecture) ? rawMeta.architecture : undefined;
  const capabilities = isRecord(rawMeta.capabilities) ? rawMeta.capabilities : undefined;

  // OpenRouter / NewAPI / SiliconFlow：modalities 或 architecture.input_modalities
  const modalities =
    stringList(rawMeta.input_modalities) ??
    stringList(rawMeta.modalities) ??
    stringList(architecture?.input_modalities) ??
    stringList(architecture?.modalities);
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
  if (families && includesAny(families, ['clip', 'mllama', 'vision', 'vl', 'projector'])) {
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

  const meta = capabilitiesFromMeta(rawMeta);
  const vision = meta.vision ?? isVision;
  const embedding = meta.embedding ?? isEmbedding;
  const decision = embedding ? false : (meta.decision ?? isDecision);
  const tools = meta.tools ?? (!embedding && !decision && !isLegacyO1);
  const jsonMode = meta.jsonMode ?? (!embedding && !decision && !isLegacyO1);
  const reasoning = meta.reasoning ?? isReasoning;

  const contextWindow =
    typeof rawMeta?.context_length === 'number'
      ? rawMeta.context_length
      : typeof rawMeta?.context_window === 'number'
        ? rawMeta.context_window
        : typeof rawMeta?.max_model_len === 'number'
          ? rawMeta.max_model_len
          : typeof rawMeta?.max_context_length === 'number'
            ? rawMeta.max_context_length
            : typeof rawMeta?.inputTokenLimit === 'number'
              ? rawMeta.inputTokenLimit
              : typeof rawMeta?.input_token_limit === 'number'
                ? rawMeta.input_token_limit
                : undefined;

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
    contextWindow,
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
): ModelCallParams {
  const merged: ModelCallParams = { ...SYSTEM_DEFAULT_PARAMS };
  for (const layer of [catalogDefault, roleDefault, overrideDefault, slotParams]) {
    if (!layer) continue;
    if (layer.temperature !== undefined) merged.temperature = layer.temperature;
    if (layer.maxTokens !== undefined) merged.maxTokens = layer.maxTokens;
    if (layer.topP !== undefined) merged.topP = layer.topP;
    if (layer.reasoningEffort !== undefined) merged.reasoningEffort = layer.reasoningEffort;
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

  let resp = await fetchImpl(`${base}/models`, { method: 'GET', headers, signal });
  // 部分自建网关把 OpenAI 兼容接口挂在 /v1 下，而用户只填了根地址。
  if (resp.status === 404 && !/\/v1(?:\/|$)/i.test(base)) {
    resp = await fetchImpl(`${base}/v1/models`, { method: 'GET', headers, signal });
  }
  if (!resp.ok) {
    throw new Error(`Model discovery failed (${resp.status}) for endpoint "${endpoint.id}"`);
  }
  const json = (await resp.json().catch(() => undefined)) as unknown;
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

interface StrictJsonObject {
  exists: boolean;
  ok: boolean;
  value: Record<string, unknown>;
}

function readStrictObject(filePath: string): StrictJsonObject {
  if (!fs.existsSync(filePath)) return { exists: false, ok: true, value: {} };
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return { exists: true, ok: false, value: {} };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, ok: false, value: {} };
    }
    return { exists: true, ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { exists: true, ok: false, value: {} };
  }
}

function readLegacyIgnoredUids(filePath: string): string[] {
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.trim()) throw new Error(`${path.basename(filePath)} is empty`);
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error(`${path.basename(filePath)} must be a JSON array`);
  return normalizeIgnoredUids(parsed);
}

function moveToMigratedBackup(filePath: string): void {
  const backupPath = `${filePath}.migrated.bak`;
  fs.rmSync(backupPath, { force: true });
  fs.renameSync(filePath, backupPath);
}

/**
 * 一次性把旧 `model-overrides.json` / `model-catalog-ignore.json` 合入 endpoints.json。
 * 成功后旧文件改名为 `.migrated.bak`；损坏时抛错且绝不改名，避免静默丢数据。
 */
export function migrateLegacyModelStoreFiles(dataDir: string): { changed: boolean; warnings: string[] } {
  const endpointsPath = path.join(dataDir, 'endpoints.json');
  const overridesPath = path.join(dataDir, LEGACY_OVERRIDES_FILE);
  const ignorePath = path.join(dataDir, LEGACY_IGNORE_FILE);
  const hasOverrides = fs.existsSync(overridesPath);
  const hasIgnore = fs.existsSync(ignorePath);
  if (!hasOverrides && !hasIgnore) return { changed: false, warnings: [] };

  const endpointsState = readStrictObject(endpointsPath);
  if (!endpointsState.ok) {
    throw new Error('endpoints.json is corrupted; legacy model store files were left untouched');
  }
  const endpoints: Record<string, unknown> = { ...endpointsState.value };
  const warnings: string[] = [];
  let changed = false;

  if (hasOverrides) {
    const legacy = readStrictObject(overridesPath);
    if (!legacy.ok) throw new Error(`${LEGACY_OVERRIDES_FILE} is corrupted; migration aborted`);
    const current = normalizeOverridesMap(endpoints.overrides);
    endpoints.overrides = { ...legacy.value, ...current };
    changed = true;
    warnings.push(`migrated ${LEGACY_OVERRIDES_FILE} into endpoints.json`);
  }
  if (hasIgnore) {
    let legacyUids: string[];
    try {
      legacyUids = readLegacyIgnoredUids(ignorePath);
    } catch (err) {
      throw new Error(`${LEGACY_IGNORE_FILE} is corrupted; migration aborted: ${(err as Error).message}`);
    }
    const current = normalizeIgnoredUids(endpoints.ignoredUids);
    endpoints.ignoredUids = [...new Set([...current, ...legacyUids])];
    changed = true;
    warnings.push(`migrated ${LEGACY_IGNORE_FILE} into endpoints.json`);
  }
  // 迁移结果必须已经是规范化形状，否则 normalizeModelsStore 会再写一次并覆盖迁移前的 .bak。
  if (!Array.isArray(endpoints.endpoints)) endpoints.endpoints = [];
  for (const key of ['roles', 'embedProfiles', 'overrides'] as const) {
    if (!isRecord(endpoints[key])) endpoints[key] = {};
  }
  endpoints.ignoredUids = normalizeIgnoredUids(endpoints.ignoredUids);
  endpoints.schemaVersion = MODEL_STORE_SCHEMA_VERSION;

  try {
    if (endpointsState.exists) {
      fs.writeFileSync(`${endpointsPath}.bak`, fs.readFileSync(endpointsPath, 'utf8'), 'utf8');
    }
    writeJsonAtomic(endpointsPath, endpoints);
    if (hasOverrides) moveToMigratedBackup(overridesPath);
    if (hasIgnore) moveToMigratedBackup(ignorePath);
  } catch (err) {
    throw new Error(`Failed to migrate legacy model store: ${(err as Error).message}`);
  }
  return { changed, warnings };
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
