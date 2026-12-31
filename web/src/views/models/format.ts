import type {
  EmbedProfileEntry,
  EndpointProtocol,
  ModelCallParams,
  ModelCapabilities,
  ModelOverrideEntry,
  ModelQuirks,
  ModelsPayload,
  RoleRouteConfig,
} from '../../types.ts';
import type {
  ProviderSourceView,
  ProviderView,
  SourceBrand,
  SourceBrandFilter,
  SourceKind,
  TaskRoleChanges,
} from './types.ts';

/* -------------------------------------------------------------------------- */
/* 展示元数据                                                                  */
/* -------------------------------------------------------------------------- */

export interface CapabilityMeta {
  key: keyof ModelCapabilities;
  label: string;
  short: string;
}

export const CAPABILITY_METAS: CapabilityMeta[] = [
  { key: 'vision', label: '视觉', short: 'Vision' },
  { key: 'tools', label: '工具调用', short: 'Tools' },
  { key: 'jsonMode', label: '结构化输出', short: 'JSON' },
  { key: 'reasoning', label: '深度思考', short: 'Reasoning' },
  { key: 'embedding', label: '向量', short: 'Vector' },
  { key: 'decision', label: '决策模型', short: 'Decision' },
];

export const QUIRK_METAS: Array<{ key: keyof ModelQuirks; label: string; hint: string }> = [
  { key: 'dropTemperature', label: '忽略温度参数', hint: '部分推理模型不接受 temperature' },
  { key: 'dropTopP', label: '忽略 Top P', hint: '部分模型不接受 top_p' },
  { key: 'dropResponseFormat', label: '忽略 JSON 格式约束', hint: '旧版本网关不支持 response_format' },
  { key: 'useMaxCompletionTokens', label: '改用 max_completion_tokens', hint: '新版 OpenAI 推理模型的字段名' },
  { key: 'dropReasoningEffort', label: '忽略思考程度', hint: '上游不支持 reasoning_effort 参数' },
  { key: 'dropStreamOptions', label: '忽略流式选项', hint: '部分网关不接受 stream_options' },
];

export interface RoleMeta {
  role: string;
  title: string;
  description: string;
  fallbackHint: string;
  icon: 'chat' | 'vision' | 'asr' | 'distill' | 'judge' | 'coding' | 'embedText' | 'embedVision';
}

export const ROLE_METAS: RoleMeta[] = [
  {
    role: 'chat',
    title: '主力对话模型',
    description: '日常群聊与私聊回复，支撑主推理与工具调用',
    fallbackHint: '未配置对话模型',
    icon: 'chat',
  },
  {
    role: 'vision',
    title: '视觉多模态模型',
    description: '图片理解与自动描述。未识别视觉能力时，请在模型库中修正。',
    fallbackHint: '沿用对话路由',
    icon: 'vision',
  },
  {
    role: 'asr',
    title: '语音转写',
    description: '需支持 OpenAI 兼容的语音转写接口',
    fallbackHint: '未启用转写',
    icon: 'asr',
  },
  {
    role: 'distill',
    title: '记忆整理',
    description: '把对话整理成长期事实、关系与记忆',
    fallbackHint: '沿用对话路由',
    icon: 'distill',
  },
  {
    role: 'judge',
    title: '意图判断',
    description: '支持决策或通用模型，最后还会尝试记忆整理的备用模型',
    fallbackHint: '先尝试记忆整理、对话的主模型',
    icon: 'judge',
  },
  {
    role: 'coding',
    title: '代码与分析',
    description: '深度研究分析与沙箱代码子代理',
    fallbackHint: '沿用对话路由',
    icon: 'coding',
  },
  {
    role: 'embed_text',
    title: '文本向量嵌入',
    description: '配合自定义向量端点使用，留空则用内置向量模型',
    fallbackHint: '留空使用内置向量模型',
    icon: 'embedText',
  },
  {
    role: 'embed_vision',
    title: '视觉向量嵌入',
    description: '可选多模态图片向量检索，支持文搜图与图搜图',
    fallbackHint: '可选配置',
    icon: 'embedVision',
  },
];

export const TASK_ROLE_METAS = ROLE_METAS.filter(({ role }) => role !== 'embed_text' && role !== 'embed_vision');

/** 与写入端一致：覆盖后的能力决定能否绑定，不能靠手输 UID 绕过。 */
export function taskModelOptions(data: ModelsPayload): Record<string, Set<string>> {
  const options = Object.fromEntries(TASK_ROLE_METAS.map(({ role }) => [role, new Set<string>()]));
  const sources = new Map(data.endpoints.endpoints.map(source => [source.id, source]));
  for (const [uid, model] of Object.entries(data.catalog)) {
    const source = sources.get(model.endpointId);
    const override = data.overrides[uid];
    if (!source || source.enabled === false || source.protocol === 'builtin' || override?.enabled === false ||
        !model.modelId || model.uid !== uid || uid !== `${model.endpointId}/${model.modelId}`) continue;
    const caps = { ...model.capabilities, ...override?.capabilities };
    if (caps.embedding) continue;
    for (const { role } of TASK_ROLE_METAS) {
      if (caps.decision && (role !== 'judge' || !['openai', 'gemini'].includes(source.protocol))) continue;
      if (role === 'vision' && !caps.vision) continue;
      if (role === 'asr' && source.protocol !== 'openai') continue;
      options[role].add(uid);
    }
  }
  return options;
}

/** 每个角色第一次编辑时固定基线，刷新不改变已编辑角色的冲突检查条件。 */
export function editTaskRole(changes: TaskRoleChanges, roles: Record<string, RoleRouteConfig>,
  role: string, patch: Partial<RoleRouteConfig> | null): TaskRoleChanges {
  const previous = changes[role];
  const expected = previous ? previous.expected : roles[role] ?? null;
  const current = previous ? previous.next : expected;
  const next = patch ? sanitizeRolesForSave({ [role]: { ...current, ...patch } }, {}).roles[role] ?? null : null;
  const updated = { ...changes };
  if (stableStringify(expected) === stableStringify(next)) delete updated[role];
  else updated[role] = { expected, next };
  return updated;
}

export const PROTOCOL_OPTIONS: Array<{ value: EndpointProtocol; label: string }> = [
  { value: 'openai', label: 'openai（OpenAI / 兼容网关）' },
  { value: 'gemini', label: 'gemini（Google Gemini API）' },
  { value: 'anthropic', label: 'anthropic（Claude Messages）' },
  { value: 'ollama', label: 'ollama（Ollama 原生协议）' },
];

export const EMPTY_CAPABILITIES: ModelCapabilities = {
  vision: false,
  tools: false,
  jsonMode: false,
  reasoning: false,
  embedding: false,
  decision: false,
};

export const MANUAL_MODEL_DEFAULT_CAPABILITIES: ModelCapabilities = {
  vision: false,
  tools: true,
  jsonMode: true,
  reasoning: false,
  embedding: false,
  decision: false,
};

export const BUILTIN_TEXT_PROFILE: EmbedProfileEntry = {
  id: 'builtin-bge-m3',
  modality: 'text',
  dim: 1024,
  mrl: false,
  hotDim: 1024,
  coldDim: 1024,
  coldType: 'int8',
  queryPrefix: '',
  docPrefix: '',
  maxTokens: 8192,
};

export const GEMMA_TEXT_PROFILE: EmbedProfileEntry = {
  id: 'endpoint-embeddinggemma',
  modality: 'text',
  dim: 768,
  mrl: true,
  hotDim: 512,
  coldDim: 256,
  coldType: 'float',
  queryPrefix: 'task: search result | query: ',
  docPrefix: 'title: none | text: ',
  maxTokens: 2048,
};

export const CUSTOM_TEXT_PROFILE: EmbedProfileEntry = {
  id: 'endpoint-custom',
  modality: 'text',
  dim: 1024,
  mrl: false,
  hotDim: 1024,
  coldDim: 1024,
  coldType: 'int8',
  queryPrefix: '',
  docPrefix: '',
  maxTokens: 2048,
  modelUid: '',
};

export const DEFAULT_VISION_PROFILE: EmbedProfileEntry = {
  id: 'endpoint-vision-embed',
  modality: 'vision',
  dim: 768,
  mrl: false,
  hotDim: 768,
  coldDim: 768,
  coldType: 'int8',
  queryPrefix: '',
  docPrefix: '',
  maxTokens: 2048,
  modelUid: '',
};

export const GEMMA_VISION_PROFILE: EmbedProfileEntry = {
  id: 'endpoint-embeddinggemma-vision',
  modality: 'vision',
  dim: 768,
  mrl: true,
  hotDim: 512,
  coldDim: 256,
  coldType: 'float',
  queryPrefix: 'task: search result | query: ',
  docPrefix: 'title: none | text: ',
  maxTokens: 2048,
  modelUid: '',
};

export type TextProfilePresetKey = 'builtin' | 'gemma' | 'custom';

export function detectTextProfilePreset(profile?: EmbedProfileEntry): TextProfilePresetKey {
  if (!profile || (profile.id === BUILTIN_TEXT_PROFILE.id && !profile.modelUid)) return 'builtin';
  if (profile.id === GEMMA_TEXT_PROFILE.id) return 'gemma';
  return 'custom';
}

/* -------------------------------------------------------------------------- */
/* 纯函数：清洗与格式化                                                        */
/* -------------------------------------------------------------------------- */

export function cleanParams(params?: ModelCallParams): ModelCallParams | undefined {
  if (!params) return undefined;
  const out: ModelCallParams = {};
  if (typeof params.temperature === 'number' && Number.isFinite(params.temperature)) {
    out.temperature = params.temperature;
  }
  if (typeof params.maxTokens === 'number' && Number.isFinite(params.maxTokens) && params.maxTokens > 0) {
    out.maxTokens = Math.floor(params.maxTokens);
  }
  if (typeof params.topP === 'number' && Number.isFinite(params.topP)) {
    out.topP = params.topP;
  }
  if (typeof params.reasoningEffort === 'string') {
    const effort = params.reasoningEffort.trim();
    if (effort) out.reasoningEffort = effort;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function isEmptyParams(params?: ModelCallParams): boolean {
  return cleanParams(params) === undefined;
}

/**
 * 覆盖层保存的增量合并（纯函数，保存前用最新磁盘快照做底再做局部合并）。
 *
 * 背景：覆盖表是共享状态，如果前端拿「上次加载的快照 + 本次修改」整份提交，
 * 并发启停/编辑期间别人写入的 uid 会被静默覆盖。这里只提交本会话真正改过的 uid：
 * - `latest`  = 保存前重新 GET 到的最新覆盖表（磁盘权威值）
 * - `changes` = 本次会话修改的 uid → 新覆盖条目；`null` 表示显式删除该 uid 的覆盖
 * - `base`    = 本次会话开始时的快照，用于识别「保存前被其他页面改过」的 uid
 *
 * 冲突不阻塞保存（用户显式改动优先），但会返回给 UI 提示刷新复查。
 */
export interface OverrideMergePlan {
  next: Record<string, ModelOverrideEntry>;
  conflicts: string[];
}

export function mergeOverrideChanges(
  latest: Record<string, ModelOverrideEntry> | undefined,
  changes: Record<string, ModelOverrideEntry | null>,
  base: Record<string, ModelOverrideEntry> | undefined = {},
): OverrideMergePlan {
  const next: Record<string, ModelOverrideEntry> = { ...(latest ?? {}) };
  const conflicts: string[] = [];
  for (const [uid, change] of Object.entries(changes)) {
    const remote = latest?.[uid];
    const before = base?.[uid];
    const desired = change ?? undefined;
    // 磁盘值在本次编辑开始后变过，且与我们要写入的值不同 → 对方改动会被本次保存覆盖。
    if (!overridesEqual(remote, before) && !overridesEqual(remote, desired)) {
      conflicts.push(uid);
    }
    if (change === null) delete next[uid];
    else next[uid] = change;
  }
  return { next, conflicts };
}

/** 覆盖条目语义相等（忽略字段顺序、忽略清洗后为空的字段）。 */
export function overridesEqual(
  left?: ModelOverrideEntry,
  right?: ModelOverrideEntry,
): boolean {
  return canonicalOverride(left) === canonicalOverride(right);
}

function canonicalOverride(entry?: ModelOverrideEntry): string {
  const cleaned = cleanOverridesForSave(entry ? { _: entry } : {});
  return stableStringify(cleaned._ ?? null);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

export function cloneOverrides(
  src?: Record<string, ModelOverrideEntry>,
): Record<string, ModelOverrideEntry> {
  const out: Record<string, ModelOverrideEntry> = {};
  if (!src) return out;
  for (const [uid, entry] of Object.entries(src)) {
    if (!entry) continue;
    out[uid] = {
      ...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
      ...(entry.capabilities ? { capabilities: { ...entry.capabilities } } : {}),
      ...(entry.quirks ? { quirks: { ...entry.quirks } } : {}),
      ...(entry.defaultParams ? { defaultParams: { ...entry.defaultParams } } : {}),
    };
  }
  return out;
}

export function cleanOverridesForSave(
  raw: Record<string, ModelOverrideEntry>,
): Record<string, ModelOverrideEntry> {
  const result: Record<string, ModelOverrideEntry> = {};
  for (const [uid, ov] of Object.entries(raw)) {
    if (!ov) continue;
    const item: ModelOverrideEntry = {};
    if (ov.enabled === false) item.enabled = false;
    if (ov.capabilities) {
      const caps: Partial<ModelCapabilities> = {};
      for (const [key, value] of Object.entries(ov.capabilities)) {
        if (typeof value === 'boolean') caps[key as keyof ModelCapabilities] = value;
      }
      if (Object.keys(caps).length > 0) item.capabilities = caps;
    }
    if (ov.quirks) {
      const quirks: Partial<ModelQuirks> = {};
      for (const [key, value] of Object.entries(ov.quirks)) {
        if (typeof value === 'boolean') quirks[key as keyof ModelQuirks] = value;
      }
      if (Object.keys(quirks).length > 0) item.quirks = quirks;
    }
    const params = cleanParams(ov.defaultParams);
    if (params) item.defaultParams = params;
    if (Object.keys(item).length > 0) result[uid] = item;
  }
  return result;
}

export function hasOverrideEntry(entry?: ModelOverrideEntry): boolean {
  if (!entry) return false;
  return (
    entry.enabled === false ||
    Boolean(entry.capabilities && Object.keys(entry.capabilities).length > 0) ||
    Boolean(entry.quirks && Object.keys(entry.quirks).length > 0) ||
    Boolean(cleanParams(entry.defaultParams))
  );
}

export function cloneRoleDraft(
  roles: Record<string, RoleRouteConfig>,
): Record<string, RoleRouteConfig> {
  const out: Record<string, RoleRouteConfig> = {};
  for (const [role, config] of Object.entries(roles)) {
    if (!config) continue;
    out[role] = {
      ...(config.primary ? { primary: config.primary } : {}),
      ...(config.fallback ? { fallback: config.fallback } : {}),
      ...(config.params ? { params: { ...config.params } } : {}),
    };
  }
  return out;
}

export function cloneEmbedDraft(
  profiles: { text?: EmbedProfileEntry; vision?: EmbedProfileEntry },
): { text?: EmbedProfileEntry; vision?: EmbedProfileEntry } {
  return {
    ...(profiles.text ? { text: { ...profiles.text } } : {}),
    ...(profiles.vision ? { vision: { ...profiles.vision } } : {}),
  };
}

/** 角色/向量配置保存请求：去掉空串与空参数，后端只接受非空字符串引用。 */
export function sanitizeRolesForSave(
  roles: Record<string, RoleRouteConfig>,
  profiles: { text?: EmbedProfileEntry; vision?: EmbedProfileEntry },
): {
  roles: Record<string, RoleRouteConfig>;
  embedProfiles: { text?: EmbedProfileEntry; vision?: EmbedProfileEntry };
} {
  const nextRoles: Record<string, RoleRouteConfig> = {};
  for (const [role, config] of Object.entries(roles)) {
    if (!config) continue;
    const primary = config.primary?.trim() || undefined;
    const fallback = config.fallback?.trim() || undefined;
    const params = cleanParams(config.params);
    if (primary || fallback || params) {
      nextRoles[role] = {
        ...(primary ? { primary } : {}),
        ...(fallback ? { fallback } : {}),
        ...(params ? { params } : {}),
      };
    }
  }
  const nextProfiles: { text?: EmbedProfileEntry; vision?: EmbedProfileEntry } = {};
  for (const modality of ['text', 'vision'] as const) {
    const profile = profiles[modality];
    if (!profile) continue;
    const copy: EmbedProfileEntry = { ...profile, modality };
    if (modality === 'text' && profile.id === BUILTIN_TEXT_PROFILE.id && !profile.modelUid) {
      nextProfiles.text = copy;
      continue;
    }
    const modelUid = profile.modelUid?.trim();
    if (modelUid) copy.modelUid = modelUid;
    else delete copy.modelUid;
    nextProfiles[modality] = copy;
  }
  return { roles: nextRoles, embedProfiles: nextProfiles };
}

export function mergeSelectOptions<T extends string>(
  values: readonly T[],
  labels: Record<T, string>,
): Array<{ value: T; label: string }> {
  return values.map((value) => ({ value, label: labels[value] }));
}

/* -------------------------------------------------------------------------- */
/* 密钥哨兵 / 敏感请求头                                                       */
/* -------------------------------------------------------------------------- */

/**
 * 脱敏哨兵，与后端 `src/plugin-kit.ts` 的 SECRET_PLACEHOLDER 保持一致。
 * 后端返回的已保存密钥与敏感请求头只会是这个占位符；回传即表示「保留原值」。
 */
export const SECRET_PLACEHOLDER = '__KENSHIO_KEEP__';

/** 与后端一致的敏感请求头识别（Authorization / Cookie / X-Api-Key / *token* / *secret*）。 */
const SENSITIVE_HEADER_PATTERNS: readonly RegExp[] = [
  /^authorization$/i,
  /^proxy-authorization$/i,
  /^cookie$/i,
  /^set-cookie$/i,
  /^x-api-key$/i,
  /token/i,
  /secret/i,
];

export function isSensitiveHeaderName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return SENSITIVE_HEADER_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * 渲染给编辑框的请求头：敏感键只显示哨兵（即便后端/旧缓存意外返回明文也不落到界面），
 * 用户不改动时原样回传哨兵，后端按「保留旧值」处理。
 */
export function maskHeadersForDisplay(
  headers?: Record<string, string>,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = isSensitiveHeaderName(name) && value ? SECRET_PLACEHOLDER : value;
  }
  return out;
}

export function headersToText(headers?: Record<string, string>): string {
  const masked = maskHeadersForDisplay(headers);
  if (!masked || Object.keys(masked).length === 0) return '';
  return JSON.stringify(masked, null, 2);
}

export function parseHeaders(text: string): { headers?: Record<string, string>; error?: string } {
  const trimmed = text.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: '请求头必须是 JSON 键值对象' };
    }
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const name = key.trim();
      if (!name) return { error: '请求头名称不能为空' };
      headers[name] = String(value ?? '');
    }
    return { headers };
  } catch {
    return { error: '请求头 JSON 格式有误' };
  }
}

/* -------------------------------------------------------------------------- */
/* 后端错误原因（至少保留状态码 / 错误码，不吞英文短原因）                     */
/* -------------------------------------------------------------------------- */

interface BackendErrorLike {
  status?: unknown;
  code?: unknown;
  data?: unknown;
  message?: unknown;
}

/** 从后端错误里尽力提取原始状态 / 错误码 / 短原因，供错误 toast 的次要说明使用。 */
export function backendErrorDetail(err?: unknown, maxLength = 140): string {
  if (err === undefined || err === null) return '';
  if (typeof err === 'string') return truncateDetail(err.replace(/\s+/g, ' ').trim(), maxLength);
  if (typeof err !== 'object') return '';
  const like = err as BackendErrorLike;
  const data = (like.data && typeof like.data === 'object' ? like.data : undefined) as
    | Record<string, unknown>
    | undefined;
  const status =
    typeof like.status === 'number'
      ? like.status
      : typeof data?.status === 'number'
        ? (data.status as number)
        : undefined;
  const details = (data?.details && typeof data.details === 'object' ? data.details : undefined) as
    | Record<string, unknown>
    | undefined;
  const code =
    typeof data?.code === 'string'
      ? data.code
      : typeof details?.code === 'string'
        ? details.code
        : typeof like.code === 'string'
          ? like.code
          : undefined;
  const message =
    typeof data?.error === 'string'
      ? data.error
      : typeof like.message === 'string'
        ? like.message
        : '';
  const normalized = message.replace(/\s+/g, ' ').trim();

  // 短中文错误本身就是用户能懂的说明，直接作为次要详情。
  if (normalized && /[\u4e00-\u9fff]/.test(normalized) && normalized.length <= 40) {
    return truncateDetail(normalized, maxLength);
  }
  const parts: string[] = [];
  if (status !== undefined) parts.push(`HTTP ${status}`);
  if (code) parts.push(code);
  // 前端 api() 在响应不是 JSON 时会自己拼 "HTTP 502"，已经由上面状态码覆盖，避免重复。
  const duplicatedStatus = status !== undefined && new RegExp(`^HTTP\\s+${status}$`).test(normalized);
  if (normalized && !duplicatedStatus) parts.push(`“${truncateDetail(normalized, maxLength)}”`);
  return parts.join(' · ');
}

function truncateDetail(text: string, maxLength: number): string {
  if (!text) return '';
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

/**
 * 主控制台通用错误文案：保留「发生了什么 + 下一步」，并把后端短英文原因 / 状态码放进括号，
 * 不再像旧 errorCopy 那样把非中文详情整体丢弃。配置中心与模型页共用。
 */
export function backendErrorCopy(what: string, next: string, err?: unknown): string {
  const detail = backendErrorDetail(err);
  if (detail) {
    // 后端英文短原因/状态码留在 toast 里给用户看；同时把原始对象记到控制台便于排查。
    if (typeof console !== 'undefined' && !/[\u4e00-\u9fff]/.test(detail)) {
      console.warn(`[kenshio] ${what}`, err);
    }
    return `${what}，${next}（${detail}）`;
  }
  return `${what}，${next}`;
}

/** 单模型测试对向量模型不开放（后端返回 400 ERR_EMBED_TEST_UNSUPPORTED）。 */
export function isEmbedTestUnsupportedError(err: unknown): boolean {
  const detail = backendErrorDetail(err, 400);
  return /ERR_EMBED_TEST_UNSUPPORTED|Embedding availability test is not supported/i.test(detail);
}

export function isEmbeddingProvider(provider?: {
  effectiveCapabilities?: { embedding?: boolean };
  capabilities?: { embedding?: boolean };
}): boolean {
  return Boolean(
    provider?.effectiveCapabilities?.embedding ?? provider?.capabilities?.embedding ?? false,
  );
}

/* -------------------------------------------------------------------------- */
/* source 类型推断 / 表单辅助                                                   */
/* -------------------------------------------------------------------------- */

/**
 * 某 source 的用途分类（按已配置模型能力推断，用于列表角标，不是持久化字段）。
 */
export function sourceKinds(source: ProviderSourceView, providers: ProviderView[]): SourceKind[] {
  const own = providers.filter((provider) => provider.sourceId === source.id);
  if (own.length === 0) return ['chat'];
  const kinds = new Set<SourceKind>();
  if (own.some((provider) => !provider.effectiveCapabilities.embedding)) kinds.add('chat');
  if (own.some((provider) => provider.effectiveCapabilities.embedding)) kinds.add('embedding');
  if (
    own.some(
      (provider) =>
        !provider.effectiveCapabilities.embedding &&
        (provider.effectiveCapabilities.jsonMode || provider.effectiveCapabilities.reasoning),
    )
  ) {
    kinds.add('judge');
  }
  return [...kinds];
}

/**
 * 左栏「选源」品牌推断：只做展示分组，不写回任何配置。
 *
 * 判定顺序有讲究：先看专属协议/域名（DeepSeek → Gemini → Ollama），再看本地地址，
 * 最后才回落到 `openai`（大量聚合网关都是 OpenAI 兼容协议，按协议判会全部标成 openai）。
 */
export function sourceBrand(source: ProviderSourceView): SourceBrand {
  const id = source.id.toLowerCase();
  const url = (source.baseUrl || '').toLowerCase();
  if (/deepseek/.test(id) || /deepseek\.com/.test(url)) return 'deepseek';
  if (source.protocol === 'gemini' || /gemini/.test(id) || /generativelanguage\.googleapis\.com/.test(url)) {
    return 'gemini';
  }
  if (source.protocol === 'ollama' || /ollama/.test(id) || /:11434\b/.test(url)) return 'ollama';
  if (
    /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|host\.docker\.internal)/.test(url) ||
    source.protocol === 'builtin'
  ) {
    return 'local';
  }
  if (/openai/.test(id) || /api\.openai\.com/.test(url)) return 'openai';
  return 'other';
}

export function sourceMatchesBrand(
  source: ProviderSourceView,
  filter: SourceBrandFilter,
): boolean {
  if (filter === 'all') return true;
  return sourceBrand(source) === filter;
}

/** 用「来源/模型」的来源标记，帮助用户区分自动探测、手动添加与覆盖来源。 */
export function providerOriginLabel(provider: ProviderView): string {
  if (provider.manual) return '手动添加';
  if (provider.capabilitySource === 'override') return '自动探测 · 已覆盖';
  return '自动探测';
}

export function providerOriginVariant(provider: ProviderView): 'secondary' | 'success' | 'info' {
  if (provider.manual) return 'success';
  if (provider.capabilitySource === 'override') return 'info';
  return 'secondary';
}

export function uniqueSourceId(baseId: string, existing: string[]): string {
  const base = baseId.trim() || 'provider';
  const taken = new Set(existing);
  if (!taken.has(base)) return base;
  let index = 2;
  while (taken.has(`${base}-${index}`)) index += 1;
  return `${base}-${index}`;
}

export function formatLatency(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} 秒` : `${Math.round(ms)} 毫秒`;
}

export function shortError(error?: string, maxLength = 120): string {
  if (!error) return '';
  const oneLine = error.replace(/\s+/g, ' ').trim();
  return oneLine.length > maxLength ? `${oneLine.slice(0, maxLength)}…` : oneLine;
}
