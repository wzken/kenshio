import * as React from 'react';
import { Check, Edit3, ListFilter, MessageCircle, RefreshCw } from 'lucide-react';
import { SAFE_SCOPE_KEY_RE } from '../../../src/ledger/scope-key.ts';
import type { StudioScope } from '../lib/studio-api';
import { formatScopeKey } from '../lib/humanize';
import { Button, Select } from './ui/coss';
import { cn } from '../lib/utils';

interface ScopeFieldProps {
  scopes: StudioScope[];
  value: string;
  onChange: (value: string) => void;
  loading: boolean;
  error: string;
  manual: boolean;
  onManualChange: (manual: boolean) => void;
  onReload: () => void;
  reloadTitle?: string;
  manualPlaceholder?: string;
  compact?: boolean;
}

// Typing a partial ID must not query a different conversation or target its files.
function ManualScope({ value, onChange, onManualChange, manualPlaceholder }: ScopeFieldProps) {
  const [draft, setDraft] = React.useState(value);
  const key = draft.trim();
  const valid = SAFE_SCOPE_KEY_RE.test(key);
  const apply = () => {
    if (!valid) return;
    onChange(key);
    onManualChange(false);
  };
  return <div className="flex min-w-0 flex-1 items-center gap-1">
    <input aria-label="手动输入对话空间标识" autoFocus value={draft} spellCheck={false}
      aria-invalid={!!key && !valid} placeholder={manualPlaceholder ?? '如 qq:group:群号'}
      className="h-9 min-w-0 flex-1 rounded-lg border border-[var(--coss-border-strong)] bg-[var(--coss-surface)] px-2.5 font-mono text-[13px] focus:border-[var(--coss-brand-fg)] focus:outline-none"
      onChange={event => setDraft(event.target.value)} onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') { event.preventDefault(); apply(); }
        if (event.key === 'Escape') onManualChange(false);
      }} />
    <Button size="icon" onClick={apply} disabled={!valid} aria-label="应用对话空间" title="应用对话空间（回车）"><Check className="size-4" /></Button>
  </div>;
}

export function ScopeField(props: ScopeFieldProps) {
  const { value, manual, compact, loading, error } = props;
  const scopes = props.scopes.filter(scope => SAFE_SCOPE_KEY_RE.test(scope.scopeKey));
  const current = formatScopeKey(value);
  return <div className={cn('flex min-w-0 max-w-full flex-wrap items-center gap-1.5 text-[13px]', compact ? 'w-[23rem]' : 'w-full sm:max-w-2xl')}>
    {!compact && <span className="mr-1 inline-flex items-center gap-1 text-xs font-medium text-[var(--coss-muted)]">
      <MessageCircle className="size-4 text-[var(--coss-brand-fg)]" />对话空间
    </span>}
    {manual ? <ManualScope key={value} {...props} /> : <Select
      selectSize="sm" searchable searchPlaceholder="搜索会话、平台或号码" aria-label="选择对话空间"
      title={value ? `${current.label}（${value}）` : '选择对话空间'} wrapperClassName="flex-1" value={value}
      disabled={loading || (!scopes.length && !value)} onValueChange={props.onChange} className="rounded-[10px] font-medium">
      {!value && <option value="" disabled>{loading ? '加载会话中…' : scopes.length ? '选择对话空间' : '暂无对话记录'}</option>}
      {value && !scopes.some(scope => scope.scopeKey === value) && <option value={value}>{current.label}</option>}
      {scopes.map(scope => <option key={scope.scopeKey} value={scope.scopeKey}>
        {formatScopeKey(scope.scopeKey).label} · {scope.atoms} 条记录
      </option>)}
    </Select>}
    <Button variant="outline" className="gap-1 px-2.5 text-xs" title={manual ? '取消手填，返回会话列表' : '手动输入完整会话键'} onClick={() => props.onManualChange(!manual)}>
      {manual ? <ListFilter className="size-3.5" /> : <Edit3 className="size-3.5" />}{manual ? '列表' : '手填'}
    </Button>
    <Button variant="outline" size={compact ? 'icon' : 'sm'} title={props.reloadTitle ?? '刷新对话空间列表'} aria-label="刷新对话空间" onClick={props.onReload} disabled={loading}>
      <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />{!compact && '刷新'}
    </Button>
    {manual && <p className="w-full break-all text-xs leading-5 text-[var(--coss-muted)]">{value ? `当前：${value}。` : ''}填写完整会话键（如 qq:group:1001），点对勾或按回车切换。</p>}
    {error && <span role="alert" className="w-full break-words text-xs text-red-600 dark:text-red-400">{error}</span>}
    {!loading && !error && !scopes.length && !manual && !compact && <p className="w-full text-xs text-[var(--coss-muted)]">有已记录的对话后可刷新选择，也可手填会话键。</p>}
  </div>;
}
