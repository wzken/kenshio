import * as React from 'react';
import {
  Brain,
  Check,
  Download,
  Eye,
  Pencil,
  Plus,
  Search,
  Trash2,
  Wrench,
  Zap,
} from 'lucide-react';
import {
  Badge,
  Button,
  EmptyState,
  Input,
  TooltipHint,
} from '../../components/ui/coss';
import { cn, formatContextWindow } from '../../lib/utils';
import { isEmbeddingProvider, providerOriginLabel, providerOriginVariant } from './format';
import type { ProviderModelView, ProviderSourceView, ProviderView } from './types';

export interface ProviderModelsPanelProps {
  source: ProviderSourceView | null;
  draftDirty: boolean;
  providers: ProviderView[];
  candidates: ProviderModelView[] | null;
  candidatesLoading: boolean;
  candidateError: string;
  testingUid: string | null;
  togglingUid: string | null;
  addingCandidateUid: string | null;
  deletingUid: string | null;
  onPreview: () => void;
  onAddManual: () => void;
  onQuickAddCandidate: (candidate: ProviderModelView) => void;
  onOpenCandidate: (candidate: ProviderModelView) => void;
  onEdit: (provider: ProviderView) => void;
  onDelete: (provider: ProviderView) => void;
  onToggle: (uid: string, enabled: boolean) => void;
  onTest: (uid: string) => void;
  onCloseCandidates: () => void;
}

function EnableCheckbox({
  checked,
  busy,
  label,
  onChange,
}: {
  checked: boolean;
  busy: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      title={label}
      disabled={busy}
      onClick={() => onChange(!checked)}
      className={cn(
        'flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[6px] border transition-colors',
        checked
          ? 'border-[#0f766e] bg-[#0f766e] text-white dark:border-[#38b2ac] dark:bg-[#38b2ac] dark:text-[#051d1c]'
          : 'border-zinc-300 bg-transparent text-transparent hover:border-zinc-400 dark:border-zinc-600 dark:hover:border-zinc-500',
        busy && 'opacity-60',
      )}
    >
      <Check className="size-3" />
    </button>
  );
}

/**
 * 模型清单：已配置模型（勾选启用）+ 上游候选（点 + 按需添加）。
 * 用细线列表代替逐行卡片，只保留「路由在用」这一个有决策价值的徽章。
 */
export function ProviderModelsPanel({
  source,
  draftDirty,
  providers,
  candidates,
  candidatesLoading,
  candidateError,
  testingUid,
  togglingUid,
  addingCandidateUid,
  deletingUid,
  onPreview,
  onAddManual,
  onQuickAddCandidate,
  onOpenCandidate,
  onEdit,
  onDelete,
  onToggle,
  onTest,
  onCloseCandidates,
}: ProviderModelsPanelProps) {
  const [query, setQuery] = React.useState('');
  const [candidateQuery, setCandidateQuery] = React.useState('');

  const normalized = query.trim().toLowerCase();
  const matches = (uid: string): boolean => !normalized || uid.toLowerCase().includes(normalized);
  const visibleProviders = React.useMemo(
    () => providers.filter((provider) => matches(provider.uid)),
    [providers, normalized],
  );
  const normalizedCandidateQuery = candidateQuery.trim().toLowerCase();
  const visibleCandidates = React.useMemo(
    () =>
      (candidates ?? []).filter((candidate) => {
        if (!normalizedCandidateQuery) return true;
        return (
          candidate.uid.toLowerCase().includes(normalizedCandidateQuery) ||
          candidate.model.toLowerCase().includes(normalizedCandidateQuery)
        );
      }),
    [candidates, normalizedCandidateQuery],
  );
  const candidateCount = (candidates ?? []).filter((candidate) => !candidate.configured).length;
  const enabledCount = providers.filter((provider) => provider.enable).length;

  return (
    <section className="space-y-3 border-t border-black/[0.07] pt-4 dark:border-white/[0.07]">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="flex flex-wrap items-center gap-2 text-[13.5px] font-semibold text-zinc-900 dark:text-zinc-50">
            <Wrench className="size-3.5 text-zinc-400" />
            模型
            <span className="font-mono text-[12px] font-normal text-zinc-400">
              {enabledCount}/{providers.length} 启用
            </span>
            {candidates !== null && candidateCount > 0 && (
              <span className="text-[12px] font-normal text-zinc-400">{candidateCount} 个可添加</span>
            )}
          </h3>
          <p className="mt-1 text-[12px] text-zinc-500 dark:text-zinc-400">
            {draftDirty
              ? '有未保存修改：探测模型时会先自动保存'
              : '点「探测模型」获取上游列表，再点 + 按需添加到已启用模型'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button variant="outline" size="xs" loading={candidatesLoading} onClick={onPreview}>
            <Download className="size-3.5" />
            预览上游
          </Button>
          <Button variant="ghost" size="xs" onClick={onAddManual}>
            <Plus className="size-3.5" />
            手动添加
          </Button>
        </div>
      </div>

      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
        <Input
          inputSize="sm"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索模型"
          className="pl-9"
          aria-label="搜索模型"
        />
      </div>

      {visibleProviders.length === 0 ? (
        <EmptyState
          icon={<Wrench className="size-4" />}
          title={providers.length === 0 ? '还没有模型' : '没有匹配的模型'}
          description={
            providers.length === 0
              ? source
                ? '点上方「探测模型」拉取上游模型，或手动添加'
                : '先保存来源配置，再探测模型'
              : '清空搜索词再试'
          }
          className="px-2 py-6"
        />
      ) : (
        <div>
          {visibleProviders.map((provider) => {
            const ctx = formatContextWindow(provider.contextLength);
            const maxOutput = formatContextWindow(provider.maxOutputTokens);
            const roleRefs = provider.roleRefs ?? [];
            const embedding = isEmbeddingProvider(provider);
            return (
              <div
                key={provider.uid}
                className={cn(
                  'flex flex-wrap items-center gap-2.5 border-b border-black/[0.06] py-2.5 dark:border-white/[0.06]',
                  !provider.effectiveEnabled && 'opacity-60',
                )}
              >
                <EnableCheckbox
                  checked={provider.enable}
                  busy={togglingUid === provider.uid}
                  label={provider.enable ? `停用模型 ${provider.uid}` : `启用模型 ${provider.uid}`}
                  onChange={(next) => onToggle(provider.uid, next)}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="break-all font-mono text-[13px] font-medium text-zinc-900 dark:text-zinc-100">
                      {provider.model || provider.uid}
                    </span>
                    {ctx && <span className="font-mono text-[12px] text-zinc-400">{ctx}</span>}
                    {maxOutput && (
                      <span className="font-mono text-[12px] text-zinc-400">输出 {maxOutput}</span>
                    )}
                    {!embedding && (
                      <span className="inline-flex items-center gap-1.5 text-zinc-400">
                        {provider.effectiveCapabilities.vision && (
                          <TooltipHint content="支持图像视觉输入">
                            <Eye className="size-3.5 text-teal-600 dark:text-teal-400" aria-label="支持视觉" />
                          </TooltipHint>
                        )}
                        {provider.effectiveCapabilities.tools && (
                          <TooltipHint content="支持工具调用 (Function Calling)">
                            <Wrench className="size-3.5 text-zinc-500 dark:text-zinc-400" aria-label="支持工具" />
                          </TooltipHint>
                        )}
                        {provider.effectiveCapabilities.reasoning && (
                          <TooltipHint content="支持深度思考 / 推理链">
                            <Brain className="size-3.5 text-amber-600 dark:text-amber-400" aria-label="支持思考" />
                          </TooltipHint>
                        )}
                      </span>
                    )}
                    {provider.manual && (
                      <Badge variant={providerOriginVariant(provider)} size="xs">
                        {providerOriginLabel(provider)}
                      </Badge>
                    )}
                    {!provider.sourceEnabled && <span className="text-[12px] text-amber-600 dark:text-amber-400">来源已停用</span>}
                    {provider.orphan && <span className="text-[12px] text-amber-600 dark:text-amber-400">来源已删除</span>}
                    {roleRefs.length > 0 && (
                      <TooltipHint content={`正被任务路由使用：${roleRefs.join('、')}`}>
                        <Badge variant="secondary" size="xs">
                          路由在用
                        </Badge>
                      </TooltipHint>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-8 text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100"
                    aria-label={embedding ? `向量模型 ${provider.uid} 不支持单模型测试` : `测试模型 ${provider.uid}`}
                    title={
                      embedding
                        ? '向量模型不支持单模型测试：到「向量引擎」用实际检索验证'
                        : '测试模型可用性'
                    }
                    disabled={embedding}
                    loading={testingUid === provider.uid}
                    onClick={() => onTest(provider.uid)}
                  >
                    <Zap className="size-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-8 text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100"
                    aria-label={`编辑模型 ${provider.uid}`}
                    title={provider.manual ? '编辑手动模型' : '编辑能力覆盖'}
                    onClick={() => onEdit(provider)}
                  >
                    <Pencil className="size-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-8 text-zinc-400 hover:text-rose-600 dark:hover:text-rose-400"
                    aria-label={`删除模型 ${provider.uid}`}
                    title={provider.manual ? '删除手动模型' : '删除并加入忽略清单'}
                    loading={deletingUid === provider.uid}
                    onClick={() => onDelete(provider)}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {candidates !== null && (
        <div className="space-y-2 border-t border-black/[0.07] pt-3 dark:border-white/[0.07]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-[12.5px] font-medium text-zinc-700 dark:text-zinc-300">
              探测到的模型（可添加）
              <span className="ml-2 font-normal text-zinc-400">
                {candidateCount > 0 ? `${candidateCount} 个未添加` : '已全部添加'}
              </span>
            </h4>
            <Button variant="ghost" size="xs" onClick={onCloseCandidates}>
              收起
            </Button>
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
            <Input
              inputSize="sm"
              value={candidateQuery}
              onChange={(event) => setCandidateQuery(event.target.value)}
              placeholder="搜索候选模型"
              className="pl-9"
              aria-label="搜索候选模型"
            />
          </div>
          {candidateError ? (
            <div className="py-2 text-[12px] text-rose-600 dark:text-rose-400">{candidateError}</div>
          ) : (candidates ?? []).length === 0 ? (
            <p className="py-2 text-[12px] text-zinc-400">上游没有返回模型</p>
          ) : visibleCandidates.length === 0 ? (
            <p className="py-2 text-[12px] text-zinc-400">没有匹配的候选模型</p>
          ) : (
            <div className="max-h-72 overflow-y-auto">
              {visibleCandidates.map((candidate) => {
                const ctx = formatContextWindow(candidate.contextLength);
                const maxOutput = formatContextWindow(candidate.maxOutputTokens);
                return (
                  <div
                    key={candidate.uid}
                    className="flex flex-wrap items-center gap-2.5 border-b border-black/[0.06] py-2 dark:border-white/[0.06]"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="break-all font-mono text-[12.5px] text-zinc-800 dark:text-zinc-200">
                        {candidate.model || candidate.uid}
                      </span>
                      {ctx && <span className="ml-2 font-mono text-[12px] text-zinc-400">{ctx}</span>}
                      {maxOutput && (
                        <span className="ml-2 font-mono text-[12px] text-zinc-400">
                          输出 {maxOutput}
                        </span>
                      )}
                    </div>
                    {candidate.configured ? (
                      <Button variant="ghost" size="xs" disabled>
                        <Check className="size-3.5" />
                        已添加
                      </Button>
                    ) : (
                      <>
                        <TooltipHint content="按上游元数据加入并启用">
                          <Button
                            variant="outline"
                            size="icon"
                            className="size-7 text-[#0f766e] dark:text-[#38b2ac]"
                            aria-label={`添加模型 ${candidate.uid}`}
                            title={`添加模型 ${candidate.uid}`}
                            loading={addingCandidateUid === candidate.uid}
                            disabled={addingCandidateUid !== null}
                            onClick={() => onQuickAddCandidate(candidate)}
                          >
                            <Plus className="size-3.5" />
                          </Button>
                        </TooltipHint>
                        <Button variant="ghost" size="xs" onClick={() => onOpenCandidate(candidate)}>
                          详细添加
                        </Button>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
