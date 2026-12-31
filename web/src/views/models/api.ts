import { api } from '../../lib/utils';
import type { EmbedProfileEntry, ModelOverrideEntry, RoleRouteConfig } from '../../types';
import { cleanOverridesForSave, mergeOverrideChanges } from './format';
import type {
  DeleteSourceConflict,
  ModelEntryInput,
  ProviderModelView,
  ProviderSourceView,
  ProviderTestResult,
  ProviderView,
  RolesSnapshot,
  SourceInput,
  SourceModelsResponse,
  TaskRoleChanges,
} from './types';

/**
 * 模型 API 薄封装（`src/plugins/llm-router/webui-routes.ts`）。
 *
 * 只做 URL/载荷拼装与类型化，错误一律抛给调用方，由页面用 `backendErrorCopy` 转成
 * 「发生了什么 + 下一步怎么办」的 toast。所有 uid / source id 都走 encodeURIComponent。
 */

interface ApiErrorLike {
  status?: number;
  data?: Record<string, unknown>;
}

export function httpStatusOf(err: unknown): number | undefined {
  return (err as ApiErrorLike | null)?.status;
}

/** 删除被引用 source 时后端 409 带的明细（models/roleRefs/embedProfileRefs）。 */
export function deleteConflictOf(err: unknown): DeleteSourceConflict | undefined {
  const data = (err as ApiErrorLike | null)?.data;
  const details = data?.details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const raw = details as Record<string, unknown>;
  const toList = (value: unknown): string[] => {
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is string => typeof item === 'string');
  };
  return {
    modelCount: typeof raw.modelCount === 'number' ? raw.modelCount : 0,
    models: toList(raw.models),
    roleRefs: toList(raw.roleRefs),
    embedProfileRefs: toList(raw.embedProfileRefs),
  };
}

const sourcePath = (id: string): string => `/api/models/sources/${encodeURIComponent(id)}`;
const providerPath = (uid: string): string => `/api/models/providers/${encodeURIComponent(uid)}`;

export async function fetchSources(): Promise<ProviderSourceView[]> {
  const data = await api<{ sources: ProviderSourceView[] }>('GET', '/api/models/sources');
  if (!Array.isArray(data.sources) || !data.sources.every(source => typeof source.enabled === 'boolean')) {
    throw new Error('模型来源数据格式错误');
  }
  return data.sources;
}

export async function createSource(input: SourceInput): Promise<ProviderSourceView> {
  const data = await api<{ source: ProviderSourceView }>('POST', '/api/models/sources', { source: input });
  return data.source;
}

export interface SourceRenameSummary {
  from: string;
  to: string;
  updated: { catalog: number; overrides: number; roles: number; embedProfiles: number; ignored: number };
}

export interface EmbeddingRebuildResult {
  ok: boolean;
  dimension: number;
  modelId: string;
  profile?: EmbedProfileEntry;
  index: {
    available: boolean;
    dimension: number;
    rebuilt: boolean;
    created: boolean;
    reason?: string;
  };
  backfill: { running: boolean };
  latencyMs: number;
}

export async function updateSource(
  id: string,
  input: SourceInput,
): Promise<{ source: ProviderSourceView; renamed?: SourceRenameSummary }> {
  const data = await api<{ source: ProviderSourceView; renamed?: SourceRenameSummary }>(
    'PUT',
    sourcePath(id),
    { source: input },
  );
  return { source: data.source, ...(data.renamed ? { renamed: data.renamed } : {}) };
}

export async function removeSource(
  id: string,
  cascade = false,
): Promise<{ removed: { models: number; overrides: number; roleRefs: number; embedProfileRefs: number } }> {
  const query = cascade ? '?cascade=true' : '';
  return api('DELETE', `${sourcePath(id)}${query}`);
}

/** 读取本地已配置模型；`refresh=true` 时才访问上游并返回未落盘的预览候选。 */
export async function fetchSourceModels(id: string, refresh = false): Promise<SourceModelsResponse> {
  const query = refresh ? '?refresh=true' : '';
  return api<SourceModelsResponse>('GET', `${sourcePath(id)}/models${query}`);
}

export async function fetchProviders(): Promise<ProviderView[]> {
  const data = await api<{ providers: ProviderView[] }>('GET', '/api/models/providers');
  if (!Array.isArray(data.providers) || !data.providers.every(provider => typeof provider.enabled === 'boolean')) {
    throw new Error('模型数据格式错误');
  }
  return data.providers;
}

export async function setProviderEnabled(uid: string, enabled: boolean): Promise<ProviderView> {
  const data = await api<{ provider: ProviderView }>(
    'PATCH',
    `${providerPath(uid)}/enabled`,
    { enabled },
  );
  return data.provider;
}

export async function testProvider(uid: string, kind?: 'chat' | 'embed'): Promise<ProviderTestResult> {
  return api<ProviderTestResult>('POST', `${providerPath(uid)}/test`, kind ? { kind } : {});
}

/** 新增/更新手动模型（`manual: true` 条目）；已自动探测的 uid 会被后端 409 拒绝。 */
export async function addManualModel(
  sourceId: string,
  modelId: string,
  input: ModelEntryInput,
  createOnly = false,
): Promise<ProviderView> {
  const data = await api<{ provider: ProviderView }>('POST', '/api/models/providers', {
    sourceId,
    modelId,
    ...(createOnly ? { createOnly: true } : {}),
    entry: {
      capabilities: input.capabilities,
      quirks: input.quirks,
      defaultParams: input.defaultParams,
      ...(input.contextWindow !== undefined ? { contextWindow: input.contextWindow } : {}),
      ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
      ...(input.supportedParameters && input.supportedParameters.length > 0
        ? { supportedParameters: input.supportedParameters }
        : {}),
      ...(input.reasoningLevels && input.reasoningLevels.length > 0
        ? { reasoningLevels: input.reasoningLevels }
        : {}),
      ...(input.modalities && input.modalities.length > 0
        ? { modalities: input.modalities }
        : {}),
    },
  });
  return data.provider;
}

/**
 * 删除模型（manual 与自动探测条目都允许）。
 * 自动探测条目删除后会被后端写入忽略清单（`ignored: true`），探测/刷新不再复活。
 */
export async function deleteProvider(uid: string): Promise<{ ignored: boolean }> {
  const data = await api<{ ignored?: boolean }>('DELETE', providerPath(uid));
  return { ignored: data.ignored === true };
}

/** 已忽略（删除后不再被自动探测复活）的模型 uid 列表。 */
export async function fetchIgnoredModels(): Promise<string[]> {
  const data = await api<{ uids?: unknown }>('GET', '/api/models/ignored');
  if (!Array.isArray(data.uids)) return [];
  return data.uids.filter((uid): uid is string => typeof uid === 'string');
}

/** 恢复被删除的自动探测模型：移出忽略清单，下次获取模型列表时会重新出现。 */
export async function restoreIgnoredModel(uid: string): Promise<void> {
  await api('DELETE', `/api/models/ignored/${encodeURIComponent(uid)}`);
}

function rolesSnapshot({ roles, embedProfiles, warnings }: RolesSnapshot): RolesSnapshot {
  if (!roles || typeof roles !== 'object' || Array.isArray(roles)
      || !embedProfiles || typeof embedProfiles !== 'object' || Array.isArray(embedProfiles)
      || !Array.isArray(warnings)) throw new Error('任务路由数据格式错误');
  return { roles, embedProfiles, warnings };
}

export async function fetchRoles(): Promise<RolesSnapshot> {
  return rolesSnapshot(await api<RolesSnapshot>('GET', '/api/models/roles'));
}

export async function setChatPrimary(primary: string, expectedPrimary: string | null): Promise<RolesSnapshot> {
  return rolesSnapshot(await api<RolesSnapshot>('PATCH', '/api/models/roles/chat', { primary, expectedPrimary }));
}

export async function patchTaskRoles(changes: TaskRoleChanges): Promise<RolesSnapshot> {
  return rolesSnapshot(await api<RolesSnapshot>('PATCH', '/api/models/roles', { changes }));
}

/** 向量引擎同时保存角色绑定与向量档位。 */
export async function saveRoles(
  roles: Record<string, RoleRouteConfig>,
  embedProfiles: RolesSnapshot['embedProfiles'],
): Promise<RolesSnapshot> {
  return rolesSnapshot(await api<RolesSnapshot>('PUT', '/api/models/roles', { roles, embedProfiles }));
}

/** 实测当前 embed_text 维度，重建热/冷向量表并立即触发回填。 */
export async function rebuildEmbeddingIndex(): Promise<EmbeddingRebuildResult> {
  return api<EmbeddingRebuildResult>('POST', '/api/models/embedding/rebuild');
}

/**
 * 读取最新覆盖层快照（`/api/models` 的 `overrides` 字段，磁盘权威值）。
 * 保存覆盖前必须重新 GET，避免用陈旧整表覆盖并发修改。
 */
export async function fetchOverrides(): Promise<Record<string, ModelOverrideEntry>> {
  const { overrides } = await api<{ overrides: Record<string, ModelOverrideEntry> }>('GET', '/api/models');
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) throw new Error('模型覆盖数据格式错误');
  return overrides;
}

export interface OverridesSaveResult {
  /** 本次实际提交的 uid 列表（仅本会话修改过的）。 */
  changed: string[];
  /** 保存前被其他页面改过、且本次保存会覆盖对方改动的 uid。 */
  conflicts: string[];
}

/**
 * 能力/参数覆盖保存：按 uid 调用 `PUT /api/models/providers/:uid/override`，只提交
 * 「本会话修改过的 uid」。保存前先 GET 最新覆盖表识别并发冲突；`changes[uid] = null`
 * 表示显式删除该 uid 的覆盖。
 */
export async function saveOverrides(
  changes: Record<string, ModelOverrideEntry | null>,
  base: Record<string, ModelOverrideEntry> = {},
): Promise<OverridesSaveResult> {
  const latest = await fetchOverrides();
  const { next, conflicts } = mergeOverrideChanges(latest, changes, base);
  const cleaned = cleanOverridesForSave(next);
  for (const uid of Object.keys(changes)) {
    await api('PUT', `${providerPath(uid)}/override`, { override: cleaned[uid] ?? null });
  }
  return { changed: Object.keys(changes), conflicts };
}

export type { ProviderModelView, ProviderSourceView, ProviderView };
