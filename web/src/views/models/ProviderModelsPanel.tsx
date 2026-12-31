import * as React from 'react';
import { Check, Pencil, Plus, Search, Trash2, Zap } from 'lucide-react';
import { Badge, Button, EmptyState, Input, Select, TooltipHint } from '../../components/ui/coss';
import { formatContextWindow } from '../../lib/utils';
import { isEmbeddingProvider, providerOriginLabel, providerOriginVariant } from './format';
import { canSetChatPrimary, capabilityOptions, filterModels, selectCandidates, type JoinStatus } from './providerWorkflow';
import type { ProviderModelView, ProviderSourceView, ProviderView } from './types';

export interface ProviderModelsPanelProps {
  source: ProviderSourceView;
  draftDirty: boolean;
  providers: ProviderView[];
  candidates: ProviderModelView[] | null;
  candidatesLoading: boolean;
  candidateError: string;
  testingUid: string | null;
  togglingUid: string | null;
  joining: { completed: number; total: number } | null;
  joinResults: ReadonlyMap<string, JoinStatus>;
  primaryUid: string | null | undefined;
  settingPrimary: string | null;
  deletingUid: string | null;
  onSetPrimary: (provider: ProviderView) => void;
  onPreview: () => void;
  onAddManual: () => void;
  onQuickAddCandidate: (candidate: ProviderModelView) => void;
  onAddCandidates: (candidates: ProviderModelView[]) => void;
  onOpenCandidate: (candidate: ProviderModelView) => void;
  onEdit: (provider: ProviderView) => void;
  onDelete: (provider: ProviderView) => void;
  onToggle: (uid: string, enabled: boolean) => void;
  onTest: (uid: string) => void;
  onCloseCandidates: () => void;
}

function ModelFilter({ label, query, capability, setQuery, setCapability }: {
  label: string;
  query: string;
  capability: string;
  setQuery: (value: string) => void;
  setCapability: (value: string) => void;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_7rem] gap-2">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
        <Input inputSize="sm" value={query} onChange={event => setQuery(event.target.value)}
          placeholder={label} className="pl-9" aria-label={label} />
      </div>
      <Select selectSize="sm" value={capability} onValueChange={setCapability}
        aria-label={`${label}的能力`} options={capabilityOptions} />
    </div>
  );
}

function ModelName({ model }: { model: ProviderModelView | ProviderView }) {
  const caps = 'effectiveCapabilities' in model ? model.effectiveCapabilities : model.capabilities;
  const traits = capabilityOptions.filter(option => option.value !== 'all' && option.value !== 'chat'
    && caps[option.value as keyof typeof caps]).map(option => option.label);
  const ctx = formatContextWindow(model.contextLength);
  const output = formatContextWindow(model.maxOutputTokens);
  return (
    <span className="block min-w-0">
      <span className="block break-all font-mono text-[13px] font-medium">{model.model || model.uid}</span>
      <span className="block text-xs text-[var(--coss-muted)]">
        {[ctx && `上下文 ${ctx}`, output && `输出 ${output}`, ...traits].filter(Boolean).join(' · ')}
      </span>
    </span>
  );
}

function CandidateList({ candidates, providers, joining, joinResults, onCloseCandidates,
  onAddCandidates, onQuickAddCandidate, onOpenCandidate }: ProviderModelsPanelProps) {
  const [query, setQuery] = React.useState('');
  const [capability, setCapability] = React.useState('all');
  const [selected, setSelected] = React.useState(new Set<string>());
  const [limit, setLimit] = React.useState(60);
  const models = React.useMemo(() => {
    const configured = new Set(providers.map(provider => provider.uid));
    return (candidates ?? []).map(model => configured.has(model.uid) ? { ...model, configured: true } : model);
  }, [candidates, providers]);
  React.useEffect(() => {
    setSelected(previous => {
      const removed = models.filter(model => model.configured && previous.has(model.uid));
      return removed.length ? selectCandidates(previous, removed, false) : previous;
    });
  }, [models]);
  const visible = filterModels(models, query, capability);
  const available = visible.filter(model => !model.configured);
  const allChecked = available.length > 0 && available.every(model => selected.has(model.uid));
  const chosen = models.filter(model => !model.configured && selected.has(model.uid));
  const hidden = chosen.length - available.filter(model => selected.has(model.uid)).length;
  const failed = models.filter(model => !model.configured && joinResults.get(model.uid) === 'failed');
  const configuredCount = models.filter(model => model.configured).length;
  const busy = Boolean(joining);
  return (
    <div className="space-y-2 border-b border-[var(--coss-border)] pb-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-[13px] font-medium">探测到的模型（可添加）</h4>
        <Button variant="ghost" size="xs" onClick={onCloseCandidates}>收起</Button>
      </div>
      <ModelFilter label="搜索候选模型" query={query} capability={capability} setQuery={setQuery} setCapability={setCapability} />
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-[var(--coss-muted)]">匹配 {visible.length}/{models.length} · 共 {configuredCount} 个已存在</span>
        <Button size="xs" variant="outline" disabled={busy || !available.length}
          onClick={() => setSelected(selectCandidates(selected, available, !allChecked))}>
          {allChecked ? '取消全选' : '全选筛选结果'} ({available.length})
        </Button>
        {chosen.length > 0 && <Button size="xs" variant="ghost" onClick={() => setSelected(new Set())}>清空选择</Button>}
        <Button size="sm" variant="brand" disabled={!chosen.length || busy} onClick={() => onAddCandidates(chosen)}>
          {joining ? `加入中 ${joining.completed}/${joining.total}` : `加入所选 (${chosen.length})`}
        </Button>
        {hidden > 0 && <span>含筛选外 {hidden} 个</span>}
      </div>
      {failed.length > 0 && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-rose-600 dark:text-rose-400">
          {failed.length} 个加入失败，请检查模型信息和连接
          <Button variant="outline" size="xs" disabled={busy} onClick={() => onAddCandidates(failed)}>重试全部失败项</Button>
        </div>
      )}
      {!visible.length ? (
        <p className="py-2 text-xs text-[var(--coss-muted)]">{models.length ? '没有匹配的候选模型' : '上游没有返回模型，可手动添加'}</p>
      ) : (
        <div className="max-h-80 divide-y divide-[var(--coss-border)] overflow-y-auto">
          {visible.slice(0, limit).map(candidate => (
            <div key={candidate.uid} className="flex items-center gap-1 py-2">
              <label className="flex min-w-0 flex-1 items-center gap-2 py-1">
                <input type="checkbox" className="size-4 shrink-0 accent-[var(--coss-brand)]"
                  aria-label={`选择 ${candidate.uid}`} disabled={candidate.configured || busy}
                  checked={!candidate.configured && selected.has(candidate.uid)}
                  onChange={event => setSelected(selectCandidates(selected, [candidate], event.target.checked))} />
                <ModelName model={candidate} />
              </label>
              {candidate.configured ? (
                <span className="inline-flex items-center gap-1 text-xs text-[var(--coss-muted)]">
                  <Check className="size-3.5" />{joinResults.get(candidate.uid) === 'added' ? '已添加' : '已存在'}
                </span>
              ) : (
                <>
                  <Button variant="outline" size="xs" disabled={busy} aria-label={`添加模型 ${candidate.uid}`}
                    onClick={() => onQuickAddCandidate(candidate)}>
                    {joinResults.get(candidate.uid) === 'failed' ? '失败 · 重试' : '加入'}
                  </Button>
                  <Button variant="ghost" size="xs" disabled={busy} onClick={() => onOpenCandidate(candidate)}>详细添加</Button>
                </>
              )}
            </div>
          ))}
          {visible.length > limit && <Button variant="ghost" size="sm" onClick={() => setLimit(limit + 60)}>显示更多</Button>}
        </div>
      )}
    </div>
  );
}

export function ProviderModelsPanel(props: ProviderModelsPanelProps) {
  const { source, draftDirty, providers, candidates, candidatesLoading, candidateError, testingUid,
    togglingUid, primaryUid, settingPrimary, deletingUid, onPreview, onSetPrimary,
    onAddManual, onEdit, onDelete, onToggle, onTest } = props;
  const [query, setQuery] = React.useState('');
  const [capability, setCapability] = React.useState('all');
  const visibleProviders = filterModels(providers, query, capability);
  const enabledCount = providers.filter(provider => provider.effectiveEnabled).length;
  return (
    <section className="space-y-3 border-t border-[var(--coss-border)] pt-4">
      {candidatesLoading && <p role="status" className="text-xs">正在探测上游模型…</p>}
      {candidateError && (
        <div role="alert" className="flex flex-wrap items-center gap-2 break-all text-xs text-rose-600 dark:text-rose-400">
          {candidateError}
          <Button variant="outline" size="xs" onClick={onPreview}>重试探测</Button>
        </div>
      )}
      {candidates !== null && <CandidateList {...props} />}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[13.5px] font-semibold">已添加模型 <span className="text-xs font-normal text-[var(--coss-muted)]">{enabledCount}/{providers.length} 生效</span></h3>
        <Button variant="outline" size="xs" disabled={draftDirty} onClick={onAddManual}>
          <Plus className="size-3.5" />手动添加
        </Button>
      </div>
      {providers.length > 0 && <ModelFilter label="搜索已添加模型" query={query} capability={capability} setQuery={setQuery} setCapability={setCapability} />}
      {visibleProviders.length === 0 ? (
        <EmptyState title={providers.length ? '没有匹配的模型' : '还没有模型'}
          description={providers.length ? '请调整筛选条件' : source.protocol === 'builtin' ? '内置来源不支持探测' : '从上方探测结果中选择，或手动添加'}
          className="px-2 py-4" />
      ) : (
        <div className="divide-y divide-[var(--coss-border)]">
          {visibleProviders.map(provider => {
            const embedding = isEmbeddingProvider(provider);
            return (
              <div key={provider.uid} className="flex flex-wrap items-center gap-2 py-2.5">
                <div className="min-w-0 flex-[1_1_12rem] space-y-1">
                  <ModelName model={provider} />
                  <div className="flex flex-wrap items-center gap-1 text-xs">
                    {provider.uid === primaryUid && <Badge variant="info" size="xs">主聊天模型</Badge>}
                    {provider.manual && <Badge variant={providerOriginVariant(provider)} size="xs">{providerOriginLabel(provider)}</Badge>}
                    {!provider.enabled && <span>模型已停用</span>}
                    {!provider.sourceEnabled && <span>来源已停用</span>}
                    {provider.orphan && <span>来源已删除</span>}
                    {provider.roleRefs.length > 0 && (
                      <TooltipHint content={`正被任务路由使用：${provider.roleRefs.join('、')}`}>
                        <Badge variant="secondary" size="xs">路由在用</Badge>
                      </TooltipHint>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {primaryUid !== undefined && provider.uid !== primaryUid && canSetChatPrimary(provider) && (
                    <Button variant="outline" size="xs" loading={settingPrimary === provider.uid}
                      disabled={draftDirty || Boolean(togglingUid)} onClick={() => onSetPrimary(provider)}>
                      设为主聊天模型
                    </Button>
                  )}
                  <Button variant="ghost" size="xs" disabled={embedding} loading={testingUid === provider.uid}
                    aria-label={embedding ? `向量模型 ${provider.uid} 不支持单模型测试` : `测试模型 ${provider.uid}`}
                    title={embedding ? '向量模型不支持单模型测试：到「向量引擎」用实际检索验证' : '测试模型可用性'}
                    onClick={() => onTest(provider.uid)}>
                    <Zap className="size-3.5" />测试
                  </Button>
                  <Button variant="ghost" size="xs" loading={togglingUid === provider.uid} disabled={Boolean(togglingUid)}
                    aria-label={`${provider.enabled ? '停用' : '启用'}模型 ${provider.uid}`}
                    onClick={() => onToggle(provider.uid, !provider.enabled)}>
                    {provider.enabled ? '停用' : '启用'}
                  </Button>
                  <Button variant="ghost" size="icon" className="size-8" aria-label={`编辑模型 ${provider.uid}`}
                    title={provider.manual ? '编辑手动模型' : '编辑能力覆盖'} onClick={() => onEdit(provider)}>
                    <Pencil className="size-3.5" />
                  </Button>
                  <Button variant="ghost" size="icon" className="size-8 hover:text-rose-600" aria-label={`删除模型 ${provider.uid}`}
                    title={provider.manual ? '删除手动模型' : '删除并加入忽略清单'} loading={deletingUid === provider.uid}
                    onClick={() => onDelete(provider)}>
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
