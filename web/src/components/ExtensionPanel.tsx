import type { ReactNode } from 'react';
import { ExternalLink, RefreshCw, ShieldAlert } from 'lucide-react';
import type { ExtPageMeta } from '../types';
import { Button } from './ui/coss';

interface PanelProps {
  page: ExtPageMeta;
  state: 'idle' | 'loading' | 'ready' | 'timeout';
  builtin: boolean;
  reload: () => void;
  manage: () => void;
  children: ReactNode;
}

export function ExtensionPanel({ page, state, builtin, reload, manage, children }: PanelProps) {
  const loading = !builtin && state === 'loading';
  const timeout = !builtin && state === 'timeout';
  return <main className="studio-external flex min-h-0 flex-1 flex-col overflow-auto text-[var(--coss-text)]">
    <header className="flex min-h-14 shrink-0 items-center gap-3 border-b border-[var(--coss-border)] px-3 sm:px-5">
      <h1 className="min-w-0 truncate text-sm font-semibold">{page.title}</h1>
      <span className="hidden truncate text-xs text-[var(--coss-muted)] sm:block">
        {builtin ? '内置视图' : timeout ? '加载超时' : state === 'ready' ? '已就绪' : '正在加载'}
      </span>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        <Button variant="outline" size="xs" loading={loading} onClick={reload}><RefreshCw className="size-3.5" />重新加载</Button>
        <Button variant="ghost" size="xs" onClick={manage}><ExternalLink className="size-3.5" />插件管理</Button>
      </div>
    </header>
    <div className="relative min-h-0 flex-1 overflow-hidden">
      {children}
      {(loading || timeout) && <div className="absolute inset-0 grid place-items-center bg-[var(--coss-surface)] px-5">
        {loading ? <p role="status" className="flex items-center gap-2 text-sm"><RefreshCw className="size-4 animate-spin" />正在加载「{page.title}」…</p>
          : <div role="alert" className="max-w-md space-y-3 text-sm">
            <h2 className="flex items-center gap-2 font-semibold"><ShieldAlert className="size-4 text-amber-500" />扩展页加载超时</h2>
            <p className="leading-relaxed text-[var(--coss-muted)]">页面在 5 秒内没有响应。请重新加载，或到插件管理检查扩展是否已启用。</p>
            <Button size="sm" onClick={reload}>重新加载</Button> <Button size="sm" variant="outline" onClick={manage}>插件管理</Button>
          </div>}
      </div>}
    </div>
  </main>;
}
