import { ChevronDown, Edit3, ListFilter, MessageCircle, RefreshCw } from 'lucide-react';
import type { StudioScope } from '../lib/studio-api';
import { formatScopeKey } from '../lib/humanize';
import { cn } from '../lib/utils';

export function ScopeField(props: {
  scopes: StudioScope[];
  value: string;
  onChange: (value: string) => void;
  loading: boolean;
  error: string;
  manual: boolean;
  onManualChange: (manual: boolean) => void;
  onReload: () => void;
  /** 刷新按钮的无障碍标题（不同页面刷新范围不同）。 */
  reloadTitle?: string;
  manualPlaceholder?: string;
  compact?: boolean;
}) {
  const friendlyCurrent = formatScopeKey(props.value);

  return (
    <div className={cn('flex flex-wrap items-center gap-2 text-[13px]', props.compact ? 'gap-1.5' : 'gap-2')}>
      <div className={cn('flex items-center gap-1.5 min-w-0', props.compact ? 'max-w-[280px]' : 'min-w-[240px] flex-1 max-w-md')}>
        {!props.compact && (
          <span className="inline-flex shrink-0 items-center gap-1 text-[12px] font-medium text-slate-500 dark:text-slate-400">
            <MessageCircle className="size-3.5 text-teal-600 dark:text-teal-400" />
            对话空间
          </span>
        )}

        {!props.manual ? (
          <div className="relative min-w-0 flex-1">
            <select
              aria-label="选择对话空间"
              title={props.value ? `${friendlyCurrent.label}（${props.value}）` : '选择对话空间'}
              className={cn(
                'w-full appearance-none truncate rounded-xl border border-slate-200/90 bg-white pr-8 font-medium text-slate-800 shadow-2xs transition-[background-color,border-color,color,box-shadow,opacity,transform] cursor-pointer',
                'hover:border-slate-300 focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-500/20 disabled:opacity-50',
                'dark:border-slate-700/80 dark:bg-slate-900/90 dark:text-slate-100 dark:hover:border-slate-600 dark:focus:border-teal-400',
                props.compact ? 'h-9 pl-2.5 text-[13px]' : 'h-9 pl-3 text-[13px]',
              )}
              value={props.value}
              disabled={props.loading}
              onChange={(event) => props.onChange(event.target.value)}
            >
              <option value="">{props.loading ? '正在加载对话空间…' : '选择一个对话空间'}</option>
              {props.value && !props.scopes.some((scope) => scope.scopeKey === props.value) && (
                <option value={props.value}>
                  {friendlyCurrent.label}（{props.value}）
                </option>
              )}
              {props.scopes.map((scope) => {
                const info = formatScopeKey(scope.scopeKey);
                return (
                  <option key={scope.scopeKey} value={scope.scopeKey}>
                    {info.label} · {scope.atoms} 条记忆
                  </option>
                );
              })}
            </select>
            <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-400" />
          </div>
        ) : (
          <input
            aria-label="手动输入对话空间标识"
            className={cn(
              'w-full rounded-xl border border-slate-200/90 bg-white px-3 font-mono text-[13px] text-slate-800 shadow-2xs transition-[background-color,border-color,color,box-shadow,opacity,transform]',
              'placeholder:text-slate-400 focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-500/20',
              'dark:border-slate-700/80 dark:bg-slate-900/90 dark:text-slate-100 dark:focus:border-teal-400',
              props.compact ? 'h-9' : 'h-9',
            )}
            value={props.value}
            onChange={(event) => props.onChange(event.target.value.trim())}
            placeholder={props.manualPlaceholder ?? '例如 qq:group:群号 或 web:private:会话ID'}
          />
        )}
      </div>

      <button
        type="button"
        title={props.manual ? '切换回下拉选择已知对话空间' : '手动输入特定群号或私聊标识'}
        className={cn(
          'inline-flex items-center gap-1 rounded-xl border border-slate-200/90 bg-white px-2.5 text-[12px] font-medium text-slate-600 shadow-2xs transition-colors cursor-pointer',
          'hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900',
          'dark:border-slate-700/80 dark:bg-slate-900/80 dark:text-slate-300 dark:hover:border-slate-600 dark:hover:bg-slate-800 dark:hover:text-slate-100',
          props.compact ? 'h-9' : 'h-9',
        )}
        onClick={() => props.onManualChange(!props.manual)}
      >
        {props.manual ? <ListFilter className="size-3" /> : <Edit3 className="size-3" />}
        {props.manual ? '选列表' : '手填'}
      </button>

      <button
        type="button"
        title={props.reloadTitle ?? '刷新已知对话空间列表'}
        aria-label="刷新对话空间"
        className={cn(
          'inline-flex items-center justify-center rounded-xl border border-slate-200/90 bg-white text-slate-600 shadow-2xs transition-colors cursor-pointer disabled:opacity-50',
          'hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900',
          'dark:border-slate-700/80 dark:bg-slate-900/80 dark:text-slate-300 dark:hover:border-slate-600 dark:hover:bg-slate-800 dark:hover:text-slate-100',
          props.compact ? 'h-9 w-9' : 'h-9 px-2.5 gap-1 text-[12px] font-medium',
        )}
        onClick={props.onReload}
        disabled={props.loading}
      >
        <RefreshCw className={cn('size-3.5', props.loading && 'animate-spin')} />
        {!props.compact && <span>刷新</span>}
      </button>

      {props.error && <span className="text-[12px] text-rose-600 dark:text-rose-400">{props.error}</span>}
      {!props.loading && props.scopes.length === 0 && !props.manual && !props.compact && (
        <span className="text-[12px] text-slate-500 dark:text-slate-400">
          暂无对话记录；去「聊天」发一句话后会自动出现，也可点「手填」直接指定。
        </span>
      )}
    </div>
  );
}
