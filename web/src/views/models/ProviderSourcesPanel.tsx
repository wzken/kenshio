import * as React from 'react';
import { Plus, Server, Trash2 } from 'lucide-react';
import { Button, EmptyState, Select } from '../../components/ui/coss';
import { cn } from '../../lib/utils';
import { sourceBrand, sourceKinds, sourceMatchesBrand } from './format';
import type { ProviderSourceView, ProviderView, SourceBrand, SourceBrandFilter, SourceKind } from './types';

const BRAND_FILTERS: Array<{ value: SourceBrandFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'openai', label: 'OpenAI' },
  { value: 'deepseek', label: 'DeepSeek' },
  { value: 'gemini', label: 'Gemini' },
  { value: 'ollama', label: 'Ollama' },
  { value: 'local', label: '本地' },
  { value: 'other', label: '其他' },
];

const BRAND_LABEL: Record<SourceBrand, string> = {
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  gemini: 'Gemini',
  ollama: 'Ollama',
  local: '本地',
  other: '其他',
};

const KIND_LABEL: Record<SourceKind, string> = {
  chat: '对话',
  judge: '判断',
  embedding: '嵌入',
};

export interface ProviderSourcesPanelProps {
  sources: ProviderSourceView[];
  providers: ProviderView[];
  selectedId: string;
  brandFilter: SourceBrandFilter;
  creatingNew: boolean;
  loading: boolean;
  deletingId: string | null;
  onBrandFilterChange: (filter: SourceBrandFilter) => void;
  onSelect: (id: string) => void;
  onAdd: () => void;
  onDelete: (id: string) => void;
}

/**
 * 左栏来源列表：品牌作为文字筛选（细下划线），列表用 1px 分隔线而不是逐行卡片。
 * 窄屏塌成下拉框，行为与桌面一致。
 */
export function ProviderSourcesPanel({
  sources,
  providers,
  selectedId,
  brandFilter,
  creatingNew,
  loading,
  deletingId,
  onBrandFilterChange,
  onSelect,
  onAdd,
  onDelete,
}: ProviderSourcesPanelProps) {
  const visible = React.useMemo(
    () => sources.filter((source) => sourceMatchesBrand(source, brandFilter)),
    [sources, brandFilter],
  );

  const countsByBrand = React.useMemo(() => {
    const map = new Map<SourceBrandFilter, number>();
    for (const filter of BRAND_FILTERS) {
      map.set(
        filter.value,
        filter.value === 'all'
          ? sources.length
          : sources.filter((source) => sourceBrand(source) === filter.value).length,
      );
    }
    return map;
  }, [sources]);

  const subtitleOf = (source: ProviderSourceView): string =>
    source.label || source.baseUrl || source.protocol || '未配置地址';

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-black/[0.08] pb-2 dark:border-white/[0.08]">
        {BRAND_FILTERS.map((filter) => {
          const active = brandFilter === filter.value;
          const count = countsByBrand.get(filter.value) ?? 0;
          return (
            <button
              key={filter.value}
              type="button"
              onClick={() => onBrandFilterChange(filter.value)}
              className={cn(
                'cursor-pointer text-[12.5px] transition-colors',
                active
                  ? 'font-medium text-zinc-950 dark:text-zinc-50'
                  : 'text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100',
                count === 0 && !active && 'opacity-55',
              )}
            >
              {filter.label}
              {count > 0 && <span className="ml-1 font-mono text-[12px] text-zinc-400">{count}</span>}
            </button>
          );
        })}
      </div>

      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] text-zinc-500 dark:text-zinc-400">{visible.length} 个来源</span>
        <Button variant="ghost" size="xs" onClick={onAdd}>
          <Plus className="size-3.5" />
          新增
        </Button>
      </div>

      {/* 移动端：下拉选择替代列表 */}
      <div className="lg:hidden">
        <Select
          selectSize="sm"
          value={creatingNew ? '' : selectedId}
          onChange={(event) => onSelect(event.target.value)}
          options={[
            ...(creatingNew ? [{ value: '', label: '新建来源（未保存）' }] : []),
            ...visible.map((source) => ({
              value: source.id,
              label: `${source.id} · ${subtitleOf(source)}`,
            })),
          ]}
        />
        {selectedId && !creatingNew && (
          <Button
            variant="ghost"
            size="xs"
            className="mt-1 text-rose-600 dark:text-rose-400"
            loading={deletingId === selectedId}
            onClick={() => onDelete(selectedId)}
          >
            <Trash2 className="size-3.5" />
            删除当前来源
          </Button>
        )}
      </div>

      <div className="hidden min-h-0 flex-1 flex-col overflow-y-auto pr-0.5 lg:flex">
        {creatingNew && (
          <div className="border-b border-dashed border-black/[0.12] px-1 py-2.5 dark:border-white/[0.14]">
            <div className="text-[12.5px] font-medium text-zinc-700 dark:text-zinc-200">未保存的新来源</div>
            <div className="text-[12px] text-zinc-400">在右侧填写后点保存</div>
          </div>
        )}

        {loading && sources.length === 0 ? (
          <div className="py-6 text-center text-[12.5px] text-zinc-400">正在加载来源…</div>
        ) : visible.length === 0 ? (
          <EmptyState
            icon={<Server className="size-5" />}
            title={sources.length === 0 ? '还没有模型来源' : '这个品牌下暂无来源'}
            description={
              sources.length === 0
                ? '点「新增」从模板开始，填入地址与密钥后即可探测模型'
                : '切换到「全部」查看所有来源，或新增一个对应品牌的来源'
            }
            className="px-2 py-6"
          />
        ) : (
          visible.map((source) => {
            const active = !creatingNew && source.id === selectedId;
            const kinds = sourceKinds(source, providers);
            const brand = sourceBrand(source);
            return (
              <div
                key={source.id}
                className={cn(
                  'group flex items-start gap-2 border-b border-black/[0.06] px-1 py-2.5 transition-colors dark:border-white/[0.06]',
                  active ? 'bg-black/[0.035] dark:bg-white/[0.05]' : 'hover:bg-black/[0.02] dark:hover:bg-white/[0.03]',
                )}
              >
                <button
                  type="button"
                  onClick={() => onSelect(source.id)}
                  className="min-w-0 flex-1 cursor-pointer text-left"
                >
                  <div className="flex items-center gap-1.5">
                    <span
                      className={cn(
                        'size-1.5 shrink-0 rounded-full',
                        source.enabled !== false ? 'bg-emerald-500' : 'bg-zinc-300 dark:bg-zinc-600',
                      )}
                    />
                    <span className="truncate font-mono text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">
                      {source.id}
                    </span>
                    <span className="shrink-0 text-[12px] text-zinc-400">{BRAND_LABEL[brand]}</span>
                  </div>
                  <div className="mt-0.5 truncate text-[12px] text-zinc-500 dark:text-zinc-400">
                    {subtitleOf(source)}
                  </div>
                  <div className="mt-0.5 text-[12px] text-zinc-400">
                    {kinds.map((kind) => KIND_LABEL[kind]).join(' · ')} · {source.modelCount} 个模型
                  </div>
                </button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`删除来源 ${source.id}`}
                  title="删除这个来源"
                  loading={deletingId === source.id}
                  onClick={() => onDelete(source.id)}
                  className="size-8 shrink-0 text-zinc-400 opacity-0 transition-opacity hover:text-rose-600 group-hover:opacity-100 focus-visible:opacity-100 dark:hover:text-rose-400"
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
