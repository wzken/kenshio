import * as React from 'react';
import {
  AlertTriangle,
  Cpu,
  Pencil,
  Plus,
  RotateCcw,
  Save,
  Search,
  SlidersHorizontal,
  Trash2,
  Zap,
} from 'lucide-react';
import {
  Badge,
  Button,
  EmptyState,
  Input,
  ReasoningEffortPicker,
  Select,
  Switch,
} from '../../components/ui/coss';
import { cn, formatContextWindow } from '../../lib/utils';
import type {
  ModelCallParams,
  ModelCapabilities,
  ModelCatalogEntry,
  ModelOverrideEntry,
  ModelQuirks,
  ModelsPayload,
} from '../../types';
import * as modelsApi from './api';
import {
  backendErrorCopy,
  CAPABILITY_METAS,
  QUIRK_METAS,
  cleanOverridesForSave,
  cleanParams,
  hasOverrideEntry,
  isEmbeddingProvider,
  providerOriginVariant,
} from './format';
import type { ProviderSourceView, ProviderView } from './types';

type Toast = (text: string, type?: 'info' | 'error' | 'success') => void;

type CatalogEntryWithManual = ModelCatalogEntry & { manual?: boolean };

interface CatalogRow {
  uid: string;
  endpointId: string;
  modelId: string;
  entry: CatalogEntryWithManual;
  provider?: ProviderView;
}

export interface ModelCatalogPanelProps {
  modelsData: ModelsPayload;
  providers: ProviderView[];
  sources: ProviderSourceView[];
  togglingUid: string | null;
  testingUid: string | null;
  deletingUid: string | null;
  onToggleProvider: (uid: string, enabled: boolean) => void;
  onTest: (uid: string) => void;
  onDeleteModel: (uid: string, manual: boolean) => void;
  onEditModel: (provider: ProviderView) => void;
  onAddManual: () => void;
  onSaved: () => Promise<void>;
  showToast: Toast;
}

const CAPABILITY_FILTERS: Array<{ value: 'all' | keyof ModelCapabilities | 'overridden'; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'vision', label: '视觉' },
  { value: 'tools', label: '工具调用' },
  { value: 'reasoning', label: '深度思考' },
  { value: 'jsonMode', label: '结构化输出' },
  { value: 'embedding', label: '向量' },
  { value: 'decision', label: '决策模型' },
  { value: 'overridden', label: '已修改' },
];

/**
 * 模型库与覆盖：搜索 / 能力筛选 / 手动模型 / 能力与参数覆盖编辑。
 *
 * 覆盖写入 `endpoints.json.overrides`；启用开关走 `PATCH /api/models/providers/:uid/enabled`
 * 即时生效；所有模型都可删除——自动探测条目删除后会进入忽略清单，探测不再复活。
 */
export function ModelCatalogPanel({
  modelsData,
  providers,
  sources,
  togglingUid,
  testingUid,
  deletingUid,
  onToggleProvider,
  onTest,
  onDeleteModel,
  onEditModel,
  onAddManual,
  onSaved,
  showToast,
}: ModelCatalogPanelProps) {
  const [overridesDraft, setOverridesDraft] = React.useState<Record<string, ModelOverrideEntry>>({});
  const [dirty, setDirty] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  /** 本会话真正改过的 uid；保存时只提交这些 uid（配合保存前 GET 最新覆盖表做合并）。 */
  const dirtyUidsRef = React.useRef<Set<string>>(new Set());
  /** 保存前发现被其他页面并发改过的 uid，显示「请刷新复查」提示。 */
  const [conflictUids, setConflictUids] = React.useState<string[]>([]);
  const [query, setQuery] = React.useState('');
  const [endpointFilter, setEndpointFilter] = React.useState('all');
  const [capFilter, setCapFilter] = React.useState<(typeof CAPABILITY_FILTERS)[number]['value']>('all');
  const [expandedParams, setExpandedParams] = React.useState<Record<string, boolean>>({});

  React.useEffect(() => {
    if (dirty) return;
    setOverridesDraft(cloneOverrides(modelsData.overrides));
  }, [modelsData.overrides, dirty]);

  const providerByUid = React.useMemo(() => {
    const map = new Map<string, ProviderView>();
    for (const provider of providers) map.set(provider.uid, provider);
    return map;
  }, [providers]);

  const rows = React.useMemo<CatalogRow[]>(() => {
    const catalog = modelsData.catalog ?? {};
    return Object.entries(catalog)
      .filter(([, entry]) => Boolean(entry))
      .map(([key, raw]) => {
        const entry = raw as CatalogEntryWithManual;
        const uid = entry.uid || key;
        const endpointId = entry.endpointId || uid.split('/')[0] || 'unknown';
        const modelId = entry.modelId || uid.split('/').slice(1).join('/') || key;
        return { uid, endpointId, modelId, entry, provider: providerByUid.get(uid) };
      })
      .sort((left, right) => left.uid.localeCompare(right.uid));
  }, [modelsData.catalog, providerByUid]);

  const endpointIds = React.useMemo(() => {
    const ids = new Set<string>();
    for (const row of rows) ids.add(row.endpointId);
    for (const source of sources) ids.add(source.id);
    return [...ids].sort();
  }, [rows, sources]);

  const overrideCount = Object.values(overridesDraft).filter((entry) => hasOverrideEntry(entry)).length;

  const filteredRows = React.useMemo(() => {
    const search = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (endpointFilter !== 'all' && row.endpointId !== endpointFilter) return false;
      const override = overridesDraft[row.uid];
      if (capFilter === 'overridden') {
        if (!hasOverrideEntry(override)) return false;
      } else if (capFilter !== 'all') {
        const value = override?.capabilities?.[capFilter] ?? row.entry.capabilities?.[capFilter];
        if (!value) return false;
      }
      if (!search) return true;
      return (
        row.uid.toLowerCase().includes(search) ||
        row.modelId.toLowerCase().includes(search) ||
        row.endpointId.toLowerCase().includes(search)
      );
    });
  }, [rows, endpointFilter, capFilter, query, overridesDraft]);

  const mutateOverride = (uid: string, mutate: (entry: ModelOverrideEntry) => void) => {
    dirtyUidsRef.current.add(uid);
    setOverridesDraft((prev) => {
      const next = { ...prev };
      const entry: ModelOverrideEntry = {
        ...(next[uid] ?? {}),
        ...(next[uid]?.capabilities ? { capabilities: { ...next[uid]?.capabilities } } : {}),
        ...(next[uid]?.quirks ? { quirks: { ...next[uid]?.quirks } } : {}),
        ...(next[uid]?.defaultParams ? { defaultParams: { ...next[uid]?.defaultParams } } : {}),
      };
      mutate(entry);
      next[uid] = entry;
      return next;
    });
    setDirty(true);
  };

  const toggleCapability = (row: CatalogRow, key: keyof ModelCapabilities) => {
    const baseValue = Boolean(row.entry.capabilities?.[key]);
    mutateOverride(row.uid, (entry) => {
      const caps = { ...(entry.capabilities ?? {}) };
      const effective = caps[key] !== undefined ? Boolean(caps[key]) : baseValue;
      const nextValue = !effective;
      if (nextValue === baseValue) delete caps[key];
      else caps[key] = nextValue;
      if (Object.keys(caps).length > 0) entry.capabilities = caps;
      else delete entry.capabilities;
    });
  };

  const toggleQuirk = (row: CatalogRow, key: keyof ModelQuirks) => {
    const baseValue = Boolean(row.entry.quirks?.[key]);
    mutateOverride(row.uid, (entry) => {
      const quirks = { ...(entry.quirks ?? {}) };
      const effective = quirks[key] !== undefined ? Boolean(quirks[key]) : baseValue;
      const nextValue = !effective;
      if (nextValue === baseValue) delete quirks[key];
      else quirks[key] = nextValue;
      if (Object.keys(quirks).length > 0) entry.quirks = quirks;
      else delete entry.quirks;
    });
  };

  const updateParam = <K extends keyof ModelCallParams>(
    row: CatalogRow,
    key: K,
    value: ModelCallParams[K] | undefined,
  ) => {
    mutateOverride(row.uid, (entry) => {
      const params: ModelCallParams = { ...(entry.defaultParams ?? {}) };
      if (value === undefined) delete params[key];
      else params[key] = value;
      const cleaned = cleanParams(params);
      if (cleaned) entry.defaultParams = cleaned;
      else delete entry.defaultParams;
    });
  };

  const resetOverride = (uid: string) => {
    dirtyUidsRef.current.add(uid);
    setOverridesDraft((prev) => {
      const next = { ...prev };
      delete next[uid];
      return next;
    });
    setDirty(true);
  };

  const save = async () => {
    // 只提交本会话修改过的 uid：其余 uid 以保存前重新 GET 到的最新磁盘值为准，
    // 避免并发启停/编辑被这份整表草稿静默覆盖。
    const changes: Record<string, ModelOverrideEntry | null> = {};
    for (const uid of dirtyUidsRef.current) {
      const entry = overridesDraft[uid];
      const cleaned = entry ? cleanOverridesForSave({ [uid]: entry })[uid] : undefined;
      changes[uid] = cleaned && hasOverrideEntry(cleaned) ? cleaned : null;
    }
    if (Object.keys(changes).length === 0) {
      setDirty(false);
      return;
    }
    setSaving(true);
    try {
      const result = await modelsApi.saveOverrides(changes, modelsData.overrides ?? {});
      dirtyUidsRef.current = new Set();
      setDirty(false);
      setConflictUids(result.conflicts);
      if (result.conflicts.length > 0) {
        showToast(
          `模型能力与默认参数覆盖已保存，但其中 ${result.conflicts.length} 个模型在你编辑期间被其他页面改过，本次保存覆盖了对方改动；请刷新后复查`,
          'error',
        );
      } else {
        showToast('模型能力与默认参数覆盖已保存并生效', 'success');
      }
      await onSaved();
    } catch (err) {
      showToast(backendErrorCopy('保存模型覆盖失败', '请检查参数后重试', err), 'error');
    } finally {
      setSaving(false);
    }
  };

  const resetFilters = () => {
    setQuery('');
    setEndpointFilter('all');
    setCapFilter('all');
  };

  const providerOf = (row: CatalogRow): ProviderView | undefined => row.provider;

  return (
    <div className="space-y-4">
      {conflictUids.length > 0 && (
        <div className="flex flex-col gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-[13px] text-amber-800 sm:flex-row sm:items-center sm:justify-between dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200">
          <span className="flex items-start gap-1.5 leading-relaxed">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            检测到并发修改：{conflictUids.slice(0, 3).join('、')}
            {conflictUids.length > 3 ? ` 等 ${conflictUids.length} 个模型` : ''}{' '}
            的能力覆盖在你编辑期间被其他页面改过，本次保存已用你的改动覆盖。请刷新后复查。
          </span>
          <Button
            variant="outline"
            size="xs"
            onClick={() => {
              setConflictUids([]);
              void onSaved();
            }}
          >
            <RotateCcw className="size-3.5" />
            刷新确认
          </Button>
        </div>
      )}

      <section className="space-y-3 border-y border-black/[0.07] py-3.5 dark:border-white/[0.07]">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
              <Input
                inputSize="sm"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索模型标识、模型名或提供商…"
                className="pl-8 font-mono"
                aria-label="搜索模型"
              />
            </div>
            <Select
              selectSize="sm"
              wrapperClassName="sm:w-56"
              value={endpointFilter}
              onChange={(event) => setEndpointFilter(event.target.value)}
              options={[
                { value: 'all', label: `全部提供商 (${rows.length})` },
                ...endpointIds.map((id) => ({ value: id, label: id })),
              ]}
            />
            <div className="flex items-center gap-1.5">
              {dirty && (
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    setOverridesDraft(cloneOverrides(modelsData.overrides));
                    setDirty(false);
                    dirtyUidsRef.current = new Set();
                    setConflictUids([]);
                  }}
                >
                  <RotateCcw className="size-3.5" />
                  撤销
                </Button>
              )}
              <Button variant="outline" size="xs" onClick={onAddManual}>
                <Plus className="size-3.5" />
                手动添加模型
              </Button>
              <Button variant="default" size="sm" loading={saving} disabled={!dirty} onClick={() => void save()}>
                <Save className="size-3.5" />
                保存能力覆盖
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {CAPABILITY_FILTERS.map((filter) => (
                <button
                  key={filter.value}
                  type="button"
                  onClick={() => setCapFilter(filter.value)}
                  className={cn(
                    'cursor-pointer text-[12.5px] transition-colors',
                    capFilter === filter.value
                      ? 'font-medium text-zinc-950 dark:text-zinc-50'
                      : 'text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100',
                  )}
                >
                  {filter.label}
                  {filter.value === 'overridden' && overrideCount > 0 && ` (${overrideCount})`}
                </button>
              ))}
            </div>
            <span className="text-[12px] text-zinc-400">
              点能力标签可手动修正自动识别的结果；向量模型不提供单模型测试
            </span>
          </div>
      </section>

      {filteredRows.length === 0 ? (
        <EmptyState
          icon={<Cpu className="size-5" />}
          title={rows.length === 0 ? '模型库还是空的' : '没有符合筛选条件的模型'}
          description={
            rows.length === 0
              ? '先在「提供商工作台」新增提供商并获取模型列表，或手动添加一个模型'
              : '清空搜索关键词或切换筛选条件再试'
          }
          action={
            <Button variant="outline" size="sm" onClick={rows.length === 0 ? onAddManual : resetFilters}>
              {rows.length === 0 ? (
                <>
                  <Plus className="size-3.5" />
                  手动添加模型
                </>
              ) : (
                '重置筛选'
              )}
            </Button>
          }
        />
      ) : (
        <div>
          {filteredRows.map((row) => {
            const override = overridesDraft[row.uid];
            const provider = providerOf(row);
            const enabled = provider ? provider.enable : override?.enabled !== false;
            const hasOverride = hasOverrideEntry(override);
            const mergedQuirks: ModelQuirks = { ...(row.entry.quirks ?? {}), ...(override?.quirks ?? {}) };
            const activeQuirks = QUIRK_METAS.filter((quirk) => Boolean(mergedQuirks[quirk.key]));
            const embedding =
              (provider ? isEmbeddingProvider(provider) : false) ||
              Boolean(override?.capabilities?.embedding ?? row.entry.capabilities?.embedding);
            const paramsOpen = Boolean(expandedParams[row.uid]);
            const effectiveParams = override?.defaultParams ?? {};
            const ctx = formatContextWindow(row.entry.contextWindow);
            const maxOutput = formatContextWindow(row.entry.maxOutputTokens);
            const isManual = provider ? provider.manual : row.entry.manual === true;

            return (
              <div
                key={row.uid}
                className={cn(
                  'space-y-2 border-b border-black/[0.06] py-3 dark:border-white/[0.06]',
                  !enabled && 'opacity-70',
                )}
              >
                  <div className="flex flex-col justify-between gap-2 lg:flex-row lg:items-center">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="break-all font-mono text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">
                          {row.uid}
                        </span>
                        {ctx && (
                          <Badge variant="outline" size="xs" className="font-mono">
                            上下文 {ctx}
                          </Badge>
                        )}
                        {maxOutput && (
                          <Badge variant="outline" size="xs" className="font-mono">
                            输出 {maxOutput}
                          </Badge>
                        )}
                        {provider?.manual && (
                          <Badge variant={providerOriginVariant(provider)} size="xs">
                            手动
                          </Badge>
                        )}
                        {!provider && (
                          <Badge variant="warning" size="xs">
                            提供商已删除
                          </Badge>
                        )}
                        {hasOverride && (
                          <Badge variant="info" size="xs">
                            有覆盖
                          </Badge>
                        )}
                        {!enabled && (
                          <Badge variant="destructive" size="xs">
                            已停用
                          </Badge>
                        )}
                        {provider && provider.roleRefs.length > 0 && (
                          <Badge variant="info" size="xs">
                            路由在用
                          </Badge>
                        )}
                      </div>
                      {activeQuirks.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="mr-0.5 inline-flex items-center gap-1 text-[12px] text-amber-600 dark:text-amber-400">
                            <AlertTriangle className="size-3" />
                            兼容参数：
                          </span>
                          {activeQuirks.map((quirk) => (
                            <button
                              key={quirk.key}
                              type="button"
                              onClick={() => toggleQuirk(row, quirk.key)}
                              title="点击切换这条兼容参数覆盖"
                              className="rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 font-mono text-[12px] text-amber-700 hover:bg-amber-100 dark:border-amber-900/70 dark:bg-amber-950/50 dark:text-amber-300 cursor-pointer"
                            >
                              {quirk.label}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <div className="flex flex-wrap items-center gap-1">
                        {CAPABILITY_METAS.map((capability) => {
                          const baseValue = Boolean(row.entry.capabilities?.[capability.key]);
                          const overrideValue = override?.capabilities?.[capability.key];
                          const effective = overrideValue !== undefined ? Boolean(overrideValue) : baseValue;
                          const isOverridden = overrideValue !== undefined && overrideValue !== baseValue;
                          return (
                            <button
                              key={capability.key}
                              type="button"
                              onClick={() => toggleCapability(row, capability.key)}
                              title={`${capability.label}：当前${effective ? '开启' : '关闭'}${isOverridden ? '（手动覆盖）' : '（自动推断）'}，点击切换`}
                              className={cn(
                                'inline-flex cursor-pointer select-none items-center gap-1 rounded-md px-2 py-1 text-[12px] font-medium transition-colors',
                                effective
                                  ? 'bg-black/[0.055] text-zinc-800 hover:bg-black/[0.08] dark:bg-white/[0.08] dark:text-zinc-100 dark:hover:bg-white/[0.12]'
                                  : 'text-zinc-400 hover:bg-black/[0.03] hover:text-zinc-600 dark:text-zinc-500 dark:hover:bg-white/[0.05] dark:hover:text-zinc-300',
                                isOverridden && 'underline decoration-[var(--coss-brand)]/60 decoration-2 underline-offset-4',
                              )}
                            >
                              {capability.label}
                            </button>
                          );
                        })}
                      </div>

                      <div className="flex items-center gap-1 border-l border-zinc-200 pl-1 dark:border-zinc-800">
                        <Button
                          variant={paramsOpen || hasOverrideEntry({ defaultParams: override?.defaultParams }) ? 'secondary' : 'ghost'}
                          size="xs"
                          onClick={() =>
                            setExpandedParams((prev) => ({ ...prev, [row.uid]: !prev[row.uid] }))
                          }
                          title="配置该模型的默认参数覆盖"
                        >
                          <SlidersHorizontal className="size-3" />
                          参数
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7 text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100"
                          aria-label={
                            embedding
                              ? `向量模型 ${row.uid} 不支持单模型测试`
                              : `测试模型 ${row.uid}`
                          }
                          title={
                            embedding
                              ? '向量模型不支持单模型测试：请到「任务路由」绑定向量配置后用实际检索验证'
                              : '测试模型可用性'
                          }
                          disabled={embedding}
                          loading={testingUid === row.uid}
                          onClick={() => onTest(row.uid)}
                        >
                          <Zap className="size-3.5" />
                        </Button>
                        {provider && (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7 text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100"
                            aria-label={`编辑模型 ${row.uid}`}
                            title={isManual ? '编辑手动模型' : '编辑能力覆盖'}
                            onClick={() => onEditModel(provider)}
                          >
                            <Pencil className="size-3.5" />
                          </Button>
                        )}
                        {hasOverride && (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7 text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100"
                            onClick={() => resetOverride(row.uid)}
                            title="恢复该模型的全部默认设置"
                          >
                            <RotateCcw className="size-3" />
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7 text-zinc-400 hover:text-red-600 dark:hover:text-red-400"
                          aria-label={`删除模型 ${row.uid}`}
                          title={
                            isManual
                              ? '删除这个手动模型（可重新手动添加）'
                              : '删除并从自动探测中忽略：探测/刷新不会再自动加回，可在忽略清单恢复'
                          }
                          loading={deletingUid === row.uid}
                          onClick={() => onDeleteModel(row.uid, isManual)}
                        >
                          <Trash2 className="size-3" />
                        </Button>
                        <Switch
                          size="sm"
                          checked={enabled}
                          disabled={togglingUid === row.uid}
                          onCheckedChange={(checked) => onToggleProvider(row.uid, checked)}
                          aria-label={`启用模型 ${row.uid}`}
                        />
                      </div>
                    </div>
                  </div>

                  {paramsOpen && (
                    <div className="space-y-2.5 rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-3 text-[13px] dark:border-zinc-800 dark:bg-zinc-950/60">
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
                        <div className="space-y-1">
                          <label className="text-[12px] text-zinc-500">温度 Temperature</label>
                          <Input
                            type="number"
                            inputSize="sm"
                            min={0}
                            max={2}
                            step={0.05}
                            placeholder="默认"
                            value={effectiveParams.temperature ?? ''}
                            onChange={(event) =>
                              updateParam(
                                row,
                                'temperature',
                                event.target.value === '' ? undefined : Number(event.target.value),
                              )
                            }
                            className="font-mono"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-[12px] text-zinc-500">Top P</label>
                          <Input
                            type="number"
                            inputSize="sm"
                            min={0}
                            max={1}
                            step={0.05}
                            placeholder="默认"
                            value={effectiveParams.topP ?? ''}
                            onChange={(event) =>
                              updateParam(
                                row,
                                'topP',
                                event.target.value === '' ? undefined : Number(event.target.value),
                              )
                            }
                            className="font-mono"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-[12px] text-zinc-500">最大输出长度</label>
                          <Input
                            type="number"
                            inputSize="sm"
                            min={64}
                            step={256}
                            placeholder="默认"
                            value={effectiveParams.maxTokens ?? ''}
                            onChange={(event) =>
                              updateParam(
                                row,
                                'maxTokens',
                                event.target.value === '' ? undefined : Number(event.target.value),
                              )
                            }
                            className="font-mono"
                          />
                        </div>
                        <div className="space-y-1 sm:col-span-2">
                          <label className="text-[12px] text-zinc-500">默认思考程度</label>
                          <ReasoningEffortPicker
                            value={effectiveParams.reasoningEffort}
                            inheritedHint="留空 = 不指定（按模型/角色默认）"
                            onChange={(next) => updateParam(row, 'reasoningEffort', next)}
                          />
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 border-t border-zinc-200/70 pt-2 dark:border-zinc-800">
                        <span className="mr-1 text-[12px] text-zinc-400">兼容参数开关：</span>
                        {QUIRK_METAS.map((quirk) => {
                          const on = Boolean(mergedQuirks[quirk.key]);
                          return (
                            <button
                              key={quirk.key}
                              type="button"
                              onClick={() => toggleQuirk(row, quirk.key)}
                              className={cn(
                                'rounded border px-1.5 py-0.5 font-mono text-[12px] transition-colors cursor-pointer',
                                on
                                  ? 'border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                                  : 'border-zinc-200 text-zinc-400 hover:text-zinc-600 dark:border-zinc-800',
                              )}
                            >
                              {quirk.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function cloneOverrides(src?: Record<string, ModelOverrideEntry>): Record<string, ModelOverrideEntry> {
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
