import * as React from 'react';
import type { EndpointProtocol, ModelsPayload } from '../../types';
import * as modelsApi from './api';
import { canSetChatPrimary, joinCandidates, type JoinStatus } from './providerWorkflow';
import {
  backendErrorCopy,
  cleanParams,
  formatLatency,
  headersToText,
  isEmbedTestUnsupportedError,
  isEmbeddingProvider,
  parseHeaders,
  uniqueSourceId,
} from './format';
import type {
  DeleteSourceConflict,
  ModelEntryInput,
  ProviderModelView,
  ProviderSourceView,
  ProviderTemplate,
  ProviderView,
  RolesSnapshot,
  SourceDraft,
  SourceInput,
} from './types';

type Toast = (text: string, type?: 'info' | 'error' | 'success') => void;

export interface UseModelsEditorOptions {
  modelsData: ModelsPayload;
  onReload: () => Promise<void>;
  showToast: Toast;
}

const ENDPOINT_PROTOCOLS: readonly EndpointProtocol[] = ['openai', 'gemini', 'anthropic', 'ollama', 'builtin'];
const SOURCE_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

function protocolOf(raw: string): EndpointProtocol {
  if (!(ENDPOINT_PROTOCOLS as readonly string[]).includes(raw)) throw new Error('不支持的模型协议');
  return raw as EndpointProtocol;
}

function draftFromSource(source: ProviderSourceView): SourceDraft {
  return {
    originId: source.id,
    id: source.id,
    protocol: protocolOf(source.protocol),
    baseUrl: source.baseUrl,
    label: source.label ?? '',
    enabled: source.enabled !== false,
    headersText: headersToText(source.headers),
    headersError: undefined,
    apiKey: '',
    keyAlreadySet: Boolean(source.apiKey),
    clearApiKey: false,
    isNew: false,
  };
}

function draftFromTemplate(template: ProviderTemplate, sources: ProviderSourceView[]): SourceDraft {
  return {
    originId: '',
    id: uniqueSourceId(template.initialId, sources.map((source) => source.id)),
    protocol: template.protocol,
    baseUrl: template.baseUrl,
    label: template.label,
    enabled: true,
    headersText: '',
    headersError: undefined,
    apiKey: '',
    keyAlreadySet: false,
    clearApiKey: false,
    isNew: true,
  };
}

function validateDraft(
  draft: SourceDraft,
  sources: ProviderSourceView[],
): { input: SourceInput } | { error: string } {
  const id = draft.id.trim();
  if (!id) return { error: '提供商 ID 不能为空，请填写后再保存' };
  if (id.length > 64 || !SOURCE_ID_PATTERN.test(id)) {
    return { error: '提供商 ID 只能包含字母、数字与 ._-（最多 64 个字符），请修改后再保存' };
  }
  if (draft.isNew && sources.some((source) => source.id === id)) {
    return { error: `提供商 ID「${id}」已存在，请换一个后再保存` };
  }
  const baseUrl = draft.baseUrl.trim();
  if (!/^https?:\/\//i.test(baseUrl)) {
    return { error: '接口地址需要以 http:// 或 https:// 开头，请修改后再保存' };
  }
  const parsedHeaders = parseHeaders(draft.headersText);
  if (parsedHeaders.error) {
    return { error: `自定义请求头格式有误（${parsedHeaders.error}），请修正 JSON 后再保存` };
  }
  const originHeaders = sources.find((source) => source.id === draft.originId)?.headers;
  // 请求头没改就整个字段省略（PUT 缺省 = 保持原值），避免把后端口径的哨兵之外的东西写回去；
  // 改过时按输入框内容提交，敏感键保留的哨兵由后端还原成磁盘旧值。
  const headersChanged = draft.headersText.trim() !== headersToText(originHeaders).trim();
  const input: SourceInput = {
    id,
    protocol: draft.protocol,
    baseUrl,
    enabled: draft.enabled,
    label: draft.label.trim() || null,
    ...(draft.clearApiKey ? { apiKey: null } : draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
    ...(headersChanged ? { headers: parsedHeaders.headers ?? {} } : {}),
  };
  return { input };
}

function candidateInput(candidate: ProviderModelView): ModelEntryInput {
  return {
    uid: candidate.uid,
    capabilities: candidate.capabilities,
    ...(candidate.contextLength !== undefined ? { contextWindow: candidate.contextLength } : {}),
    ...(candidate.maxOutputTokens !== undefined
      ? { maxOutputTokens: candidate.maxOutputTokens }
      : {}),
    ...(candidate.supportedParameters !== undefined
      ? { supportedParameters: candidate.supportedParameters }
      : {}),
    ...(candidate.reasoningLevels !== undefined
      ? { reasoningLevels: candidate.reasoningLevels }
      : {}),
    ...(candidate.modalities !== undefined ? { modalities: candidate.modalities } : {}),
    quirks: candidate.quirks,
  };
}

/**
 * 提供商工作台状态机。
 *
 * - 数据来源：`/api/models/sources`、`/api/models/providers`、`/api/models/roles` 三个新接口；
 *   聚合接口 `/api/models` 经 `onReload` 刷新，供 ModelPicker 读取。
 * - 保存顺序：探测前若草稿脏必先保存；写操作成功后先 `onReload()` 再重拉新视图。
 * - 删除：默认阻塞（409 带引用明细）→ 用户确认后才 `cascade=true` 级联清理。
 */
export function useModelsEditor({ modelsData, onReload, showToast }: UseModelsEditorOptions) {
  const modelsDataRef = React.useRef(modelsData);
  modelsDataRef.current = modelsData;

  const [sources, setSources] = React.useState<ProviderSourceView[]>([]);
  const [providers, setProviders] = React.useState<ProviderView[]>([]);
  const [rolesSnapshot, setRolesSnapshot] = React.useState<RolesSnapshot>({
    roles: {},
    embedProfiles: {},
    warnings: [],
  });
  const [loading, setLoading] = React.useState(true);
  const [rolesReady, setRolesReady] = React.useState(false);
  const [loadError, setLoadError] = React.useState('');

  const [selectedSourceId, setSelectedSourceId] = React.useState('');
  const [sourceDraft, setSourceDraft] = React.useState<SourceDraft | null>(null);
  const [sourceDirty, setSourceDirty] = React.useState(false);
  const [savingSource, setSavingSource] = React.useState(false);
  const [deletingSourceId, setDeletingSourceId] = React.useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = React.useState<{
    sourceId: string;
    conflict: DeleteSourceConflict;
  } | null>(null);

  const [candidates, setCandidates] = React.useState<ProviderModelView[] | null>(null);
  const [candidatesLoading, setCandidatesLoading] = React.useState(false);
  const [candidateError, setCandidateError] = React.useState('');
  const [joining, setJoining] = React.useState<{ completed: number; total: number } | null>(null);
  const [joinResults, setJoinResults] = React.useState(new Map<string, JoinStatus>());
  const [settingPrimary, setSettingPrimary] = React.useState<string | null>(null);
  const workflowLock = React.useRef(false);
  const [savingModel, setSavingModel] = React.useState(false);
  const [deletingModelUid, setDeletingModelUid] = React.useState<string | null>(null);
  const [testingUid, setTestingUid] = React.useState<string | null>(null);
  const [togglingUid, setTogglingUid] = React.useState<string | null>(null);
  /** 等待二次确认删除的模型（manual 与自动探测条目都走这里）。 */
  const [pendingDeleteModel, setPendingDeleteModel] = React.useState<{
    uid: string;
    manual: boolean;
  } | null>(null);
  /** 自动探测模型删除后进入的忽略清单；恢复后重新探测会再次出现。 */
  const [ignoredUids, setIgnoredUids] = React.useState<string[]>([]);
  const [restoringUid, setRestoringUid] = React.useState<string | null>(null);
  const editorRevisionRef = React.useRef(0);
  const dataRequestRef = React.useRef(0);
  const candidateRequestRef = React.useRef(0);

  const selectedIdRef = React.useRef(selectedSourceId);
  selectedIdRef.current = selectedSourceId;

  const selectedSource = React.useMemo(
    () => sources.find((source) => source.id === selectedSourceId),
    [sources, selectedSourceId],
  );

  const sourceProviders = React.useMemo(
    () => providers.filter((provider) => provider.sourceId === selectedSourceId),
    [providers, selectedSourceId],
  );

  const applySources = React.useCallback((next: ProviderSourceView[], preferredId?: string, preserveDraft?: boolean) => {
    setSources(next);
    if (preserveDraft) return;
    const wanted = preferredId ?? selectedIdRef.current;
    const id = wanted && next.some((source) => source.id === wanted) ? wanted : (next[0]?.id ?? '');
    const target = next.find((source) => source.id === id);
    setSelectedSourceId(id);
    setSourceDraft(target ? draftFromSource(target) : null);
    setSourceDirty(false);
  }, []);

  const loadData = React.useCallback(
    async (preferredId?: string, options: { quiet?: boolean; editorRevision?: number; preserveDraft?: boolean } = {}) => {
      const request = ++dataRequestRef.current;
      const revision = options.editorRevision ?? editorRevisionRef.current;
      if (!options.quiet) setLoading(true);
      setLoadError('');
      const [sourcesResult, providersResult, rolesResult, ignoredResult] = await Promise.allSettled([
        modelsApi.fetchSources(),
        modelsApi.fetchProviders(),
        modelsApi.fetchRoles(),
        modelsApi.fetchIgnoredModels(),
      ]);
      if (request !== dataRequestRef.current) return;
      let failed = '';
      // 忽略清单是辅助信息：接口不可用时按空处理，不阻塞主视图。
      if (ignoredResult.status === 'fulfilled') setIgnoredUids(ignoredResult.value);
      if (sourcesResult.status === 'fulfilled') {
        applySources(sourcesResult.value, preferredId, options.preserveDraft || revision !== editorRevisionRef.current);
      }
      else failed = backendErrorCopy('加载提供商列表失败', '请刷新页面或稍后重试', sourcesResult.reason);
      if (providersResult.status === 'fulfilled') setProviders(providersResult.value);
      else failed = failed || backendErrorCopy('加载模型列表失败', '请刷新页面或稍后重试', providersResult.reason);
      if (rolesResult.status === 'fulfilled') {
        setRolesSnapshot(rolesResult.value);
        setRolesReady(true);
      } else {
        failed = failed || backendErrorCopy('加载任务路由失败', '请刷新页面或稍后重试', rolesResult.reason);
      }
      if (failed) setLoadError(failed);
      setLoading(false);
    },
    [applySources],
  );

  React.useEffect(() => {
    void loadData();
    return () => {
      dataRequestRef.current += 1;
      candidateRequestRef.current += 1;
    };
  }, [loadData]);

  const safeReload = React.useCallback(async () => {
    try {
      await onReload();
    } catch {
      // 聚合视图刷新失败不影响细粒度接口视图；下一次操作会重试。
    }
  }, [onReload]);

  /* ------------------------------ source CRUD ------------------------------ */

  const clearCandidates = () => {
    candidateRequestRef.current += 1;
    setJoinResults(new Map());
    setCandidates(null);
    setCandidateError('');
    setCandidatesLoading(false);
  };

  const allowReplace = () => !workflowLock.current && !savingSource && !deletingSourceId &&
    (!sourceDirty || window.confirm('放弃当前提供商的未保存修改？'));

  const selectSource = (id: string) => {
    if (id === selectedSourceId || !allowReplace()) return;
    editorRevisionRef.current += 1;
    const source = sources.find((item) => item.id === id);
    setSelectedSourceId(id);
    setSourceDraft(source ? draftFromSource(source) : null);
    setSourceDirty(false);
    clearCandidates();
  };

  const startNewSource = (template: ProviderTemplate) => {
    if (!allowReplace()) return;
    editorRevisionRef.current += 1;
    setSelectedSourceId('');
    setSourceDraft(draftFromTemplate(template, sources));
    setSourceDirty(true);
    clearCandidates();
  };

  const updateSourceDraft = (patch: Partial<SourceDraft>) => {
    editorRevisionRef.current += 1;
    clearCandidates();
    setSourceDraft((prev) => {
      if (!prev) return prev;
      const next = { ...prev, ...patch };
      if (patch.headersText !== undefined) {
        next.headersError = parseHeaders(patch.headersText).error;
      }
      return next;
    });
    setSourceDirty(true);
  };

  const discardDraft = () => {
    if (!allowReplace()) return;
    editorRevisionRef.current += 1;
    clearCandidates();
    const source = sources.find((item) => item.id === selectedSourceId);
    setSourceDraft(source ? draftFromSource(source) : null);
    setSourceDirty(false);
  };

  const persistSourceDraft = async (
    options: { silent?: boolean } = {},
  ): Promise<ProviderSourceView | null> => {
    const draft = sourceDraft;
    if (!draft) return null;
    const editorRevision = editorRevisionRef.current;
    const validated = validateDraft(draft, sources);
    if ('error' in validated) {
      showToast(validated.error, 'error');
      return null;
    }
    setSavingSource(true);
    const acceptSource = (saved: ProviderSourceView) => {
      if (editorRevision !== editorRevisionRef.current) return;
      const next = sources.filter(source => source.id !== draft.originId && source.id !== saved.id);
      applySources([...next, saved], saved.id);
    };
    try {
      if (draft.isNew) {
        const saved = await modelsApi.createSource(validated.input);
        acceptSource(saved);
        await safeReload();
        await loadData(saved.id, { quiet: true, editorRevision });
        if (!options.silent) {
          showToast(`已新增提供商源 ${saved.id}，可以继续获取模型列表`, 'success');
        }
        return saved;
      }
      const result = await modelsApi.updateSource(draft.originId, validated.input);
      acceptSource(result.source);
      await safeReload();
      await loadData(result.source.id, { quiet: true, editorRevision });
      if (!options.silent) {
        if (result.renamed) {
          const updated = result.renamed.updated;
          showToast(
            `已保存并重命名 ${result.renamed.from} → ${result.renamed.to}，同步更新 ${updated.catalog} 个模型与 ${updated.roles + updated.embedProfiles} 处路由引用`,
            'success',
          );
        } else {
          showToast('提供商配置已保存并生效', 'success');
        }
      }
      return result.source;
    } catch (err) {
      showToast(backendErrorCopy('保存提供商配置失败', '请检查填写项后重试', err), 'error');
      return null;
    } finally {
      setSavingSource(false);
    }
  };

  const saveSource = async (): Promise<boolean> => (await persistSourceDraft()) !== null;

  const deleteSourceNow = async (sourceId: string, cascade: boolean) => {
    const editorRevision = editorRevisionRef.current;
    setDeletingSourceId(sourceId);
    try {
      const result = await modelsApi.removeSource(sourceId, cascade);
      if (cascade) {
        const cleared = result.removed.roleRefs + result.removed.embedProfileRefs;
        showToast(
          `已删除提供商源 ${sourceId}，同时清理 ${result.removed.models} 个模型与 ${cleared} 处路由引用`,
          'success',
        );
      } else {
        showToast(`已删除提供商源 ${sourceId}`, 'success');
      }
      setPendingDelete(null);
      if (editorRevision === editorRevisionRef.current) clearCandidates();
      await safeReload();
      await loadData(undefined, { quiet: true, editorRevision, preserveDraft: sourceDirty && selectedSourceId !== sourceId });
    } catch (err) {
      const conflict = modelsApi.deleteConflictOf(err);
      if (!cascade && modelsApi.httpStatusOf(err) === 409 && conflict) {
        setPendingDelete({ sourceId, conflict });
        return;
      }
      showToast(backendErrorCopy('删除提供商源失败', '请刷新页面后重试', err), 'error');
    } finally {
      setDeletingSourceId(null);
    }
  };

  const requestDeleteSource = (sourceId: string) => {
    if (savingSource || deletingSourceId) return;
    if (sourceDirty && selectedSourceId === sourceId && !allowReplace()) return;
    void deleteSourceNow(sourceId, false);
  };

  const confirmCascadeDelete = () => {
    if (!pendingDelete) return;
    void deleteSourceNow(pendingDelete.sourceId, true);
  };

  const cancelCascadeDelete = () => setPendingDelete(null);

  /* ----------------------------- 模型面板操作 ----------------------------- */

  const loadCandidates = async () => {
    if (workflowLock.current || candidatesLoading || savingSource || (!selectedSource && !sourceDraft?.isNew)) return;
    clearCandidates();
    const request = ++candidateRequestRef.current;
    setCandidatesLoading(true);
    setCandidateError('');
    try {
      let sourceId = selectedSourceId;
      if (sourceDraft?.isNew || sourceDirty) {
        const saved = await persistSourceDraft({ silent: true });
        if (!saved || request !== candidateRequestRef.current) return;
        sourceId = saved.id;
      }
      const result = await modelsApi.fetchSourceModels(sourceId, true);
      if (request !== candidateRequestRef.current) return;
      setCandidates(result.models);
      const fresh = result.models.filter((model) => !model.configured).length;
      showToast(`已从上游获取 ${result.models.length} 个模型，其中 ${fresh} 个可添加`, 'success');
    } catch (err) {
      if (request !== candidateRequestRef.current) return;
      const message = backendErrorCopy('配置已保存，探测失败', '请检查接口地址与密钥后重试', err);
      setCandidateError(message);
      showToast(message, 'error');
    } finally {
      if (request === candidateRequestRef.current) setCandidatesLoading(false);
    }
  };

  const addCandidates = async (items: ProviderModelView[]) => {
    if (workflowLock.current || !items.length || !selectedSource || sourceDirty || candidatesLoading || !candidates) return;
    workflowLock.current = true;
    const request = candidateRequestRef.current;
    const active = () => request === candidateRequestRef.current;
    const total = items.length;
    setJoining({ completed: 0, total });
    try {
      const results = await joinCandidates(
        items, selectedSource.id, new Set(providers.map(provider => provider.uid)),
        async candidate => {
          await modelsApi.addManualModel(candidate.sourceId, candidate.model, candidateInput(candidate), true);
        }, active, completed => setJoining({ completed, total }),
      );
      if (!active()) return;
      setJoinResults(previous => new Map([...previous, ...results]));
      setCandidates(previous => previous?.map(model => {
        const status = results.get(model.uid);
        return status === 'added' || status === 'existing' ? { ...model, configured: true } : model;
      }) ?? null);
      const statuses = [...results.values()];
      const added = statuses.filter(status => status === 'added').length;
      const existing = statuses.filter(status => status === 'existing').length;
      const failed = statuses.length - added - existing;
      showToast(`已加入 ${added} · 已存在 ${existing} · 失败 ${failed}${failed ? '，可重试失败项' : ''}`, failed ? 'error' : 'success');
      await safeReload();
      if (active()) await loadData(undefined, { quiet: true, preserveDraft: true });
    } finally {
      workflowLock.current = false;
      setJoining(null);
    }
  };

  const setChatPrimary = async (provider: ProviderView) => {
    if (workflowLock.current || !rolesReady || sourceDirty || togglingUid || !canSetChatPrimary(provider)) return;
    const current = rolesSnapshot.roles.chat?.primary?.trim() || null;
    if (current === provider.uid || !window.confirm(
      `将主聊天模型从「${current ?? '未设置'}」改为「${provider.uid}」？\n其他任务不变；若备用聊天模型与新主模型相同，将移除该重复备用。`,
    )) return;
    workflowLock.current = true;
    setSettingPrimary(provider.uid);
    try {
      const saved = await modelsApi.setChatPrimary(provider.uid, current);
      dataRequestRef.current += 1;
      setRolesSnapshot(saved);
      showToast(`已将 ${provider.uid} 设为主聊天模型`, 'success');
      await safeReload();
    } catch (err) {
      const status = modelsApi.httpStatusOf(err);
      showToast(status === 409 ? '主聊天模型已被其他页面修改，未覆盖。请核对后重新确认。'
        : status === 400 || status === 404 ? '目标模型不可用，请确认模型和来源均已启用。'
          : '无法确认主聊天模型是否已切换，请核对最新配置', 'error');
    } finally {
      await loadData(undefined, { quiet: true, preserveDraft: true });
      workflowLock.current = false;
      setSettingPrimary(null);
    }
  };

  const saveModelEntry = async (input: ModelEntryInput, createOnly: boolean): Promise<boolean> => {
    const existing = providers.find((provider) => provider.uid === input.uid);
    const [sourceId, ...rest] = input.uid.split('/');
    const modelId = rest.join('/');
    setSavingModel(true);
    try {
      if (createOnly || !existing || existing.manual) {
        await modelsApi.addManualModel(sourceId, modelId, input, createOnly);
        showToast(
          existing
            ? `已更新手动模型 ${input.uid} 的能力配置`
            : `已添加手动模型 ${input.uid}，保存后即可在任务路由中选择`,
          'success',
        );
      } else {
        // 只提交本会话改过的这一个 uid；保存前 api 层会重新 GET 最新覆盖表做局部合并，
        // 避免把其他页面并发启停/编辑的 uid 整表覆盖掉。
        const base = modelsDataRef.current.overrides ?? {};
        const entry = { ...(base[input.uid] ?? {}) };
        entry.capabilities = { ...input.capabilities };
        entry.quirks = { ...input.quirks };
        const params = cleanParams(input.defaultParams);
        if (params) entry.defaultParams = params;
        else delete entry.defaultParams;
        const result = await modelsApi.saveOverrides({ [input.uid]: entry }, base);
        if (result.conflicts.length > 0) {
          showToast(
            `已保存 ${input.uid} 的能力覆盖，但该模型在你编辑期间被其他页面改过，本次保存覆盖了对方改动；请刷新后复查`,
            'error',
          );
        } else {
          showToast(`已保存 ${input.uid} 的能力覆盖，自动探测条目本身保持不变`, 'success');
        }
      }
      setCandidates((prev) =>
        prev
          ? prev.map((model) =>
              model.uid === input.uid
                ? {
                    ...model,
                    configured: true,
                    ...(!existing || existing.manual ? { manual: true } : {}),
                  }
                : model,
            )
          : prev,
      );
      await safeReload();
      await loadData(undefined, { quiet: true, preserveDraft: true });
      return true;
    } catch (err) {
      if (createOnly && modelsApi.httpStatusOf(err) === 409) {
        showToast('该模型已存在，未覆盖原配置。请在已添加列表中编辑。', 'error');
        return false;
      }
      showToast(backendErrorCopy('保存模型能力失败', '请检查模型标识与参数后重试', err), 'error');
      return false;
    } finally {
      setSavingModel(false);
    }
  };

  /** 行内删除入口：只打开二次确认，不直接删。 */
  const requestDeleteModel = (uid: string, manual: boolean) => {
    setPendingDeleteModel({ uid, manual });
  };

  const cancelDeleteModel = () => setPendingDeleteModel(null);

  const confirmDeleteModel = async () => {
    if (!pendingDeleteModel) return;
    const { uid, manual } = pendingDeleteModel;
    setDeletingModelUid(uid);
    try {
      const result = await modelsApi.deleteProvider(uid);
      if (result.ignored) {
        showToast(
          `已删除 ${uid}，并加入忽略清单：重新获取模型列表不会再自动加回；可在「忽略清单」里恢复`,
          'success',
        );
        setCandidates((prev) => (prev ? prev.filter((model) => model.uid !== uid) : prev));
      } else {
        showToast(`已删除手动模型 ${uid}，候选列表已恢复可添加状态`, 'success');
        setCandidates((prev) =>
          prev
            ? prev.map((model) =>
                model.uid === uid ? { ...model, configured: false, manual: false } : model,
              )
            : prev,
        );
      }
      setPendingDeleteModel(null);
      await safeReload();
      await loadData(undefined, { quiet: true, preserveDraft: true });
    } catch (err) {
      showToast(
        backendErrorCopy(
          manual ? '删除模型失败' : '删除自动探测模型失败',
          '请刷新页面后重试；若模型正被任务路由引用，可先到「任务路由」解除引用',
          err,
        ),
        'error',
      );
    } finally {
      setDeletingModelUid(null);
    }
  };

  const restoreIgnored = async (uid: string) => {
    setRestoringUid(uid);
    try {
      await modelsApi.restoreIgnoredModel(uid);
      showToast(`已恢复 ${uid}：点「探测模型」后会再次出现在候选列表`, 'success');
      await loadData(undefined, { quiet: true, preserveDraft: true });
    } catch (err) {
      showToast(backendErrorCopy('恢复忽略模型失败', '请刷新页面后重试', err), 'error');
    } finally {
      setRestoringUid(null);
    }
  };

  const toggleModelEnabled = async (uid: string, enabled: boolean) => {
    setTogglingUid(uid);
    try {
      const provider = await modelsApi.setProviderEnabled(uid, enabled);
      setProviders((prev) => prev.map((item) => (item.uid === uid ? provider : item)));
      showToast(enabled ? `已启用模型 ${uid}` : `已停用模型 ${uid}`, 'info');
      await safeReload();
    } catch (err) {
      showToast(backendErrorCopy(enabled ? '启用模型失败' : '停用模型失败', '请刷新页面后重试', err), 'error');
    } finally {
      setTogglingUid(null);
    }
  };

  const testModel = async (uid: string) => {
    const target = providers.find((provider) => provider.uid === uid);
    // 向量模型没有「单模型问答测试」语义（llm.embed 不接收 uid），后端会明确拒绝；
    // 这里提前说明原因，避免用户看到一条只有错误码的 toast。
    if (target && isEmbeddingProvider(target)) {
      showToast(
        '向量模型不支持单模型测试：请到「任务路由」里绑定向量配置后，用实际检索验证是否可用',
        'info',
      );
      return;
    }
    setTestingUid(uid);
    try {
      const result = await modelsApi.testProvider(uid);
      if (result.ok) {
        showToast(`模型 ${uid} 测试通过，延迟 ${formatLatency(result.latencyMs)}`, 'success');
      } else {
        showToast(
          backendErrorCopy(`模型 ${uid} 测试未通过`, '请检查密钥、接口地址或稍后重试', result.error),
          'error',
        );
      }
    } catch (err) {
      if (isEmbedTestUnsupportedError(err)) {
        showToast(
          '向量模型不支持单模型测试：请到「任务路由」里绑定向量配置后，用实际检索验证是否可用',
          'info',
        );
        return;
      }
      showToast(backendErrorCopy('模型测试失败', '请稍后重试或检查网络', err), 'error');
    } finally {
      setTestingUid(null);
    }
  };

  return {
    // 数据与加载
    sources,
    providers,
    rolesSnapshot,
    rolesReady,
    acceptRoles: async (snapshot: RolesSnapshot) => {
      // The PUT response is already authoritative, including when a following GET fails.
      dataRequestRef.current += 1;
      setRolesSnapshot(snapshot);
      await safeReload();
    },
    loading,
    loadError,
    selectedSourceId,
    selectedSource,
    sourceProviders,
    refresh: async () => {
      const editorRevision = editorRevisionRef.current;
      await safeReload();
      await loadData(undefined, { quiet: true, editorRevision, preserveDraft: sourceDirty });
    },
    // source 表单
    sourceDraft,
    sourceDirty,
    savingSource,
    deletingSourceId,
    pendingDelete,
    selectSource,
    startNewSource,
    updateSourceDraft,
    discardDraft,
    saveSource,
    requestDeleteSource,
    confirmCascadeDelete,
    cancelCascadeDelete,
    // 模型面板
    candidates,
    candidatesLoading,
    candidateError,
    loadCandidates,
    clearCandidates,
    addCandidates,
    joining,
    joinResults,
    setChatPrimary,
    settingPrimary,
    saveModelEntry,
    savingModel,
    requestDeleteModel,
    confirmDeleteModel,
    cancelDeleteModel,
    pendingDeleteModel,
    deletingModelUid,
    ignoredUids,
    restoringUid,
    restoreIgnored,
    toggleModelEnabled,
    togglingUid,
    testModel,
    testingUid,
  };
}

export type ModelsEditor = ReturnType<typeof useModelsEditor>;
