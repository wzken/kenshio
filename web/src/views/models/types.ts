import type {
  EmbedProfileEntry,
  EndpointProtocol,
  ModelCallParams,
  ModelCapabilities,
  ModelQuirks,
  RoleRouteConfig,
} from '../../types.ts';

/** 上游发现的模型元数据；内部 contextWindow 在 API 视图统一映射为 contextLength。 */
export interface ModelMetadataView {
  contextLength?: number;
  maxOutputTokens?: number;
  supportedParameters?: string[];
  reasoningLevels?: string[];
  modalities?: string[];
}

/** `GET /api/models/sources` 的单条返回（API Key 只可能是空串或脱敏哨兵）。 */
export interface ProviderSourceView {
  id: string;
  protocol: string;
  baseUrl: string;
  /** 空串 = 未配置；非空 = 脱敏哨兵（`__KENSHIO_KEEP__`），明文永不出现在前端。 */
  apiKey: string;
  /** 敏感键（Authorization / Cookie / *token* / *secret*）的值是脱敏哨兵，回传即保留原值。 */
  headers?: Record<string, string>;
  enabled: boolean;
  label?: string;
  icon?: string;
  modelCount: number;
}

/** `GET /api/models/providers` 的合并视图：source + catalog + override。 */
export interface ProviderView extends ModelMetadataView {
  uid: string;
  id: string;
  sourceId: string;
  model: string;
  protocol: string;
  baseUrl: string;
  enabled: boolean;
  sourceEnabled: boolean;
  effectiveEnabled: boolean;
  manual: boolean;
  capabilities: ModelCapabilities;
  effectiveCapabilities: ModelCapabilities;
  quirks: ModelQuirks;
  defaultParams?: ModelCallParams;
  discoveredAt?: string;
  capabilitySource: 'auto' | 'manual' | 'override';
  orphan: boolean;
  roleRefs: string[];
  sourceLabel?: string;
}

/** `GET /api/models/sources/:id/models` 的模型条目；`configured=false` 表示探测预览候选。 */
export interface ProviderModelView extends ModelMetadataView {
  uid: string;
  id: string;
  sourceId: string;
  model: string;
  manual: boolean;
  configured: boolean;
  capabilities: ModelCapabilities;
  quirks: ModelQuirks;
  discoveredAt?: string;
}

export interface RoleReferenceWarning {
  scope: 'role' | 'embedProfile';
  role?: string;
  profile?: 'text' | 'vision';
  field: 'primary' | 'fallback' | 'modelUid';
  uid: string;
  reason: string;
}

/** 只提交改过的角色；null 分别表示原来不存在或本次删除。 */
export type TaskRoleChanges = Record<string, {
  expected: RoleRouteConfig | null;
  next: RoleRouteConfig | null;
}>;

/** 任务路由快照（`GET/PATCH/PUT /api/models/roles`）。 */
export interface RolesSnapshot {
  roles: Record<string, RoleRouteConfig>;
  embedProfiles: { text?: EmbedProfileEntry; vision?: EmbedProfileEntry };
  warnings: RoleReferenceWarning[];
}

/**
 * 左栏「选源」品牌筛选（AstrBot 式）：按提供商协议/地址/ID 归类，
 * 不改变任何持久化语义，只影响列表展示。
 */
export type SourceBrand = 'openai' | 'deepseek' | 'gemini' | 'ollama' | 'local' | 'other';

export type SourceBrandFilter = 'all' | SourceBrand;

export type SourceKind = 'chat' | 'judge' | 'embedding';

/** source 表单草稿。`apiKey` 永远是「本次要写入的新值」，不会回显已保存密钥。 */
export interface SourceDraft {
  originId: string;
  id: string;
  protocol: EndpointProtocol;
  baseUrl: string;
  label: string;
  enabled: boolean;
  headersText: string;
  headersError?: string;
  apiKey: string;
  keyAlreadySet: boolean;
  clearApiKey: boolean;
  isNew: boolean;
}

/**
 * 新建/更新 source 的请求体（只带需要写的字段）。
 * header 值传 `__KENSHIO_KEEP__` = 保留磁盘旧值；不带 headers 字段 = 整份保持不变。
 */
export interface SourceInput {
  id: string;
  protocol: EndpointProtocol;
  baseUrl: string;
  enabled: boolean;
  /** null = 清空显示名（PUT 语义：字段缺省表示保持原值）。 */
  label?: string | null;
  /** null = 清空已保存密钥；缺省表示保持。 */
  apiKey?: string | null;
  headers?: Record<string, string>;
}

export interface ProviderTestResult {
  ok: boolean;
  uid: string;
  id: string;
  model: string;
  type: string;
  kind: 'chat' | 'embed';
  status: 'available' | 'unavailable';
  latencyMs: number;
  error?: string;
}

export interface SourceModelsResponse {
  source: ProviderSourceView;
  models: ProviderModelView[];
  discoveredAt?: string;
}

export interface DeleteSourceConflict {
  modelCount: number;
  models: string[];
  roleRefs: string[];
  embedProfileRefs: string[];
}

/** 模型编辑弹窗提交的载荷（手动条目写 catalog，自动条目写覆盖层）。 */
export interface ModelEntryInput {
  uid: string;
  capabilities: ModelCapabilities;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportedParameters?: string[];
  reasoningLevels?: string[];
  modalities?: string[];
  quirks: ModelQuirks;
  defaultParams?: ModelCallParams;
}

/** source 模板：新增提供商源时的候选卡片。 */
export interface ProviderTemplate {
  key: string;
  label: string;
  group: string;
  protocol: EndpointProtocol;
  baseUrl: string;
  hint: string;
  initialId: string;
}
