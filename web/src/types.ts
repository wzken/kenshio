import type { ModelTaskRole } from '../../src/shared/model-roles.ts';
export type { ModelTaskRole } from '../../src/shared/model-roles.ts';
export { MODEL_TASK_ROLES } from '../../src/shared/model-roles.ts';

export interface ModelCallParams {
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  /**
   * 思考程度（provider-specific）：语义由服务商决定，通用快捷值为
   * 'low' | 'medium' | 'high'，也允许服务商自定义档位（如 minimal/none）。
   * 与主 contracts.ts 保持一致（放宽为字符串）。
   */
  reasoningEffort?: string;
}

export interface ModelSlotValue {
  uid: string;
  params?: ModelCallParams;
}

export interface ExtPageMeta {
  pluginName: string;
  title: string;
  group?: string;
  icon?: string;
  tooltip?: string;
  /** 内置 React 视图键；存在时宿主直接渲染，不再走 iframe 扩展页。 */
  view?: string;
}

export interface StatusData {
  version: string;
  safeMode: boolean;
  nodeVersion: string;
  uptimeSec?: number;
  memoryMode?: 'full' | 'readonly' | 'off';
  connections?: { adapter: string; name: string; state: string }[];
  replied?: boolean;
  pages: ExtPageMeta[];
  routeOwners: string[];
}

interface SchemaFieldCommon {
  label: string;
  help?: string;
  group?: string;
  requiresRestart?: boolean;
  advanced?: boolean;
}

export type SchemaField = SchemaFieldCommon & (
  | {
      type: 'string' | 'textarea' | 'string[]';
      default?: unknown;
      secret?: boolean;
    }
  | {
      type: 'number';
      default?: number;
      min?: number;
      max?: number;
      integer?: boolean;
      slider?: { min: number; max: number; step?: number };
    }
  | {
      type: 'boolean';
      default?: boolean;
    }
  | {
      type: 'select';
      options: string[];
      labels?: string[];
      default?: string;
    }
  | {
      type: 'model';
      default?: ModelSlotValue;
      modelFilter?: { task?: ModelTaskRole; capability?: string };
    }
  | {
      type: 'persona';
      default?: string;
    }
  | {
      type: 'scope';
      multiple?: boolean;
      default?: string | string[];
    }
  | {
      type: 'json';
      default?: unknown;
    }
);

export interface PluginConfigSchema {
  title: string;
  fields: Record<string, SchemaField>;
}

export interface PluginActionItem {
  id: string;
  label: string;
}

export interface PluginItem {
  id: string;
  file?: string;
  name: string;
  isCore: boolean;
  enabled: boolean;
  status: 'running' | 'failed' | 'disabled';
  error?: string;
  schema?: PluginConfigSchema;
  config: Record<string, unknown>;
  /** 插件未加载且没有可信的 schema 记录时为 true：`config` 已被服务端整体隐藏 */
  configHidden?: boolean;
  hasPage?: boolean;
  pageTitle?: string;
  actions?: PluginActionItem[];
}

/** 审批变更的单个字段前后对比。 */
export interface ApprovalDiffEntry {
  field: string;
  before: unknown;
  after: unknown;
}

/** `POST /api/approvals/:id/decide` 响应。 */
export interface ApprovalDecisionResult {
  ok: boolean;
  allow: boolean;
  kind?: 'blocking' | 'proposal';
  applied?: boolean;
  summary?: string;
  requiresRestart?: boolean;
  error?: string;
}

/** 一条等待人工裁决的高危操作或配置变更提案（`GET /api/approvals` 返回）。 */
export interface PendingApproval {
  requestId: string;
  action: string;
  summary: string;
  details?: unknown;
  sessionId?: string;
  requesterId?: string;
  /** 入队时间（Unix 毫秒） */
  createdAt: number;
  kind?: 'blocking' | 'proposal';
  category?: string;
  expiresAt?: number;
  diff?: ApprovalDiffEntry[];
}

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

export interface EmbedProfileEntry {
  id: string;
  modality: 'text' | 'vision';
  dim: number;
  mrl: boolean;
  hotDim: number;
  coldDim: number;
  coldType: 'float' | 'int8';
  queryPrefix: string;
  docPrefix: string;
  maxTokens: number;
  modelUid?: string;
}

export interface EndpointsFileConfig {
  endpoints: EndpointConfig[];
  roles?: Partial<Record<ModelTaskRole, RoleRouteConfig>> & Record<string, RoleRouteConfig | undefined>;
  embedProfiles?: {
    text?: EmbedProfileEntry;
    vision?: EmbedProfileEntry;
  };
}

export interface ModelCapabilities {
  vision: boolean;
  tools: boolean;
  jsonMode: boolean;
  reasoning: boolean;
  embedding: boolean;
  /** Decisions API 专用模型（Jev / gemini-decision）：judge 可直接绑定。 */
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
  /** 上游返回的最大输出 token 数（与默认 defaultParams.maxTokens 区分）。 */
  maxOutputTokens?: number;
  supportedParameters?: string[];
  reasoningLevels?: string[];
  modalities?: string[];
  capabilities: ModelCapabilities;
  quirks?: ModelQuirks;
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

export interface ModelsPayload {
  endpoints: EndpointsFileConfig;
  catalog: Record<string, ModelCatalogEntry>;
  overrides: Record<string, ModelOverrideEntry>;
}

export interface AuthRateLimitConfig {
  maxAttempts: number;
  windowMs: number;
  windowSec?: number;
  blockSec?: number;
}

export interface SystemSettings {
  timezone: string;
  hfMirror: string;
  httpProxy: string;
  noProxy: string[];
  cacheMaxMb: number;
  trustProxyHeaders: boolean;
  authRateLimit?: AuthRateLimitConfig;
  hasPassword?: boolean;
}

export interface AdminEntry {
  platform: string;
  uid: string;
}

export interface ConfigFileMeta {
  name: string;
  label: string;
  description: string;
  readonly: boolean;
  exists: boolean;
}

export interface LogEntry {
  ts: string;
  level: 'info' | 'warn' | 'error' | string;
  message: string;
}

export interface ToastItem {
  id: number;
  text: string;
  type: 'info' | 'error' | 'success';
}
