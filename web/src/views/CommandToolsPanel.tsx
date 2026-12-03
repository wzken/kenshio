import * as React from 'react';
import { AlertTriangle, RefreshCw, RotateCcw, Save, Search, Terminal, Wrench } from 'lucide-react';
import { api, cn, errorCopy } from '../lib/utils';

interface ToolRow {
  name: string;
  plugin: string;
  spec: {
    description?: string;
    slashCommand?: string;
    triggers?: string[];
    scope?: string;
    adminOnly?: boolean;
    resident?: boolean;
    timeoutMs?: number;
  };
  effective: {
    enabled: boolean;
    slashCommand: string;
    triggers: string[];
    scope: string;
    adminOnly: boolean;
    resident: boolean;
    timeoutMs: number;
  };
  stats?: { calls: number; errors: number; avgMs: number; lastUsedAt?: number | null };
  conflictAlias?: string | null;
  conflictOwner?: { name: string; plugin: string } | null;
  hasConflict?: boolean;
}

interface Draft {
  enabled: boolean;
  slashAlias: string;
  resident: boolean;
  adminOnly: boolean;
  timeoutMs: number;
}

function toDraft(tool: ToolRow): Draft {
  return {
    enabled: tool.effective.enabled,
    slashAlias: tool.effective.slashCommand,
    resident: tool.effective.resident,
    adminOnly: tool.effective.adminOnly,
    timeoutMs: tool.effective.timeoutMs,
  };
}

export function CommandToolsPanel({ showToast }: { showToast: (text: string, type?: 'info' | 'error' | 'success') => void }) {
  const [tools, setTools] = React.useState<ToolRow[]>([]);
  const [drafts, setDrafts] = React.useState<Record<string, Draft>>({});
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [plugin, setPlugin] = React.useState('all');
  const [statusFilter, setStatusFilter] = React.useState<'all' | 'enabled' | 'disabled' | 'conflict' | 'admin'>('all');

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      const data = await api<{ tools?: ToolRow[] }>('GET', '/api/ext/ext-command-mgr/tools');
      const rows = Array.isArray(data.tools) ? data.tools : [];
      setTools(rows);
      setDrafts(Object.fromEntries(rows.map((tool) => [tool.name, toDraft(tool)])));
    } catch (err) {
      showToast(errorCopy('读取工具列表失败', '请刷新页面后重试', err), 'error');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  React.useEffect(() => { void load(); }, [load]);

  const plugins = React.useMemo(() => ['all', ...new Set(tools.map((tool) => tool.plugin))], [tools]);
  const conflictCount = React.useMemo(() => tools.filter((tool) => tool.hasConflict).length, [tools]);
  const filtered = tools.filter((tool) => {
    if (plugin !== 'all' && tool.plugin !== plugin) return false;
    if (statusFilter === 'enabled' && !tool.effective.enabled) return false;
    if (statusFilter === 'disabled' && tool.effective.enabled) return false;
    if (statusFilter === 'conflict' && !tool.hasConflict) return false;
    if (statusFilter === 'admin' && !tool.effective.adminOnly) return false;
    const keyword = query.trim().toLowerCase();
    if (!keyword) return true;
    return `${tool.name} ${tool.plugin} ${tool.effective.slashCommand} ${(tool.spec.description ?? '')}`.toLowerCase().includes(keyword);
  });

  const save = async (tool: ToolRow) => {
    const draft = drafts[tool.name];
    if (!draft) return;
    setSaving(tool.name);
    try {
      await api('POST', '/api/ext/ext-command-mgr/policy', {
        toolName: tool.name,
        patch: {
          enabled: draft.enabled,
          slashAlias: draft.slashAlias.trim() || null,
          resident: draft.resident,
          adminOnly: draft.adminOnly,
          timeoutMs: draft.timeoutMs,
        },
      });
      await load();
      showToast(`已更新 ${tool.name} 的策略`, 'success');
    } catch (err) {
      showToast(errorCopy(`保存 ${tool.name} 失败`, '请刷新页面后重试', err), 'error');
    } finally {
      setSaving('');
    }
  };

  const reset = async (tool: ToolRow) => {
    try {
      await api('POST', `/api/ext/ext-command-mgr/reset/${encodeURIComponent(tool.name)}`);
      await load();
      showToast(`已重置 ${tool.name}`, 'success');
    } catch (err) {
      showToast(errorCopy('重置失败', '请刷新页面后重试', err), 'error');
    }
  };

  const resetPlugin = async (name: string) => {
    try {
      await api('POST', `/api/ext/ext-command-mgr/reset-plugin/${encodeURIComponent(name)}`);
      await load();
      showToast(`已重置插件 ${name} 下的工具`, 'success');
    } catch (err) {
      showToast(errorCopy('重置插件失败', '请刷新页面后重试', err), 'error');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-1.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100"><Wrench className="size-4 text-zinc-400" />指令与工具</h2>
          <p className="text-[12px] text-zinc-500 dark:text-zinc-400">热启停工具、修改斜杠别名与超时；禁用后模型与 /commands 都不会再看到它</p>
        </div>
        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3 -translate-y-1/2 text-zinc-400" />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索工具 / 指令" className="w-52 rounded-lg border border-zinc-200 bg-white py-1.5 pl-7 pr-2 text-[12px] outline-none dark:border-zinc-800 dark:bg-zinc-900" />
          </div>
          <select value={plugin} onChange={(event) => setPlugin(event.target.value)} className="rounded-lg border border-zinc-200 bg-white px-2 py-1.5 text-[12px] dark:border-zinc-800 dark:bg-zinc-900">
            {plugins.map((item) => <option key={item} value={item}>{item === 'all' ? '全部插件' : item}</option>)}
          </select>
          <button type="button" onClick={() => void load()} className="rounded-lg border border-zinc-200 p-1.5 text-zinc-500 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-900" title="刷新">
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
          </button>
          {plugin !== 'all' && (
            <button type="button" onClick={() => void resetPlugin(plugin)} className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2 py-1.5 text-[12px] text-zinc-500 dark:border-zinc-800"><RotateCcw className="size-3" />重置插件</button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {([
          ['all', `全部 (${tools.length})`],
          ['enabled', '已启用'],
          ['disabled', '已禁用'],
          ['conflict', `别名冲突 (${conflictCount})`],
          ['admin', '仅管理员'],
        ] as const).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setStatusFilter(key)}
            className={cn(
              'cursor-pointer rounded-lg px-2.5 py-1 text-[12px] transition-colors',
              statusFilter === key
                ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-950'
                : 'border border-zinc-200 text-zinc-600 hover:bg-zinc-50 dark:border-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-900',
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {conflictCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300/70 bg-amber-50/75 px-3.5 py-2.5 text-[12px] text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/30 dark:text-amber-200">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <AlertTriangle className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
            发现 {conflictCount} 个工具存在斜杠别名冲突，建议修改别名避免命令覆盖。
          </span>
          {statusFilter !== 'conflict' && (
            <button type="button" onClick={() => setStatusFilter('conflict')} className="cursor-pointer font-medium text-amber-800 underline dark:text-amber-200">
              只看冲突项
            </button>
          )}
        </div>
      )}

      <div className="space-y-2">
        {filtered.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-zinc-200 py-12 text-center text-[13px] text-zinc-400 dark:border-zinc-800">{loading ? '加载中…' : '没有匹配的工具'}</div>
        ) : (
          filtered.map((tool) => {
            const draft = drafts[tool.name] ?? toDraft(tool);
            return (
              <div key={tool.name} className="rounded-2xl border border-zinc-200/90 bg-white p-3 shadow-sm dark:border-zinc-800/90 dark:bg-zinc-950/70">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">{tool.name}</span>
                      <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[12px] text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">{tool.plugin}</span>
                      {tool.effective.slashCommand && <span className="rounded bg-teal-50 px-1.5 py-0.5 font-mono text-[12px] text-teal-700 dark:bg-teal-950/40 dark:text-teal-300">/{tool.effective.slashCommand}</span>}
                      {tool.hasConflict && (
                        <span className="inline-flex items-center gap-1 rounded bg-amber-50 px-1.5 py-0.5 text-[12px] text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
                          <AlertTriangle className="size-3" />
                          {tool.conflictOwner ? `与 ${tool.conflictOwner.name} (${tool.conflictOwner.plugin}) 冲突` : '别名冲突'}
                        </span>
                      )}
                      {!tool.effective.enabled && <span className="rounded bg-red-50 px-1.5 py-0.5 text-[12px] text-red-500 dark:bg-red-950/40 dark:text-red-300">已禁用</span>}
                    </div>
                    <p className="mt-1 line-clamp-2 text-[12px] text-zinc-500 dark:text-zinc-400">{tool.spec.description || '—'}</p>
                    <div className="mt-1 text-[12px] text-zinc-400">调用 {tool.stats?.calls ?? 0} · 错误 {tool.stats?.errors ?? 0} · 平均 {tool.stats?.avgMs ?? 0}ms · 范围 {tool.effective.scope}{tool.effective.adminOnly ? ' · 仅管理员' : ''}</div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button type="button" onClick={() => void reset(tool)} className="rounded-lg border border-zinc-200 px-1.5 py-1 text-[12px] text-zinc-500 dark:border-zinc-800" title="重置统计与策略"><RotateCcw className="size-3" /></button>
                    <button type="button" disabled={saving === tool.name} onClick={() => void save(tool)} className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-2 py-1 text-[12px] text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-950"><Save className="size-3" />保存</button>
                  </div>
                </div>
                <div className="mt-2 grid gap-2 rounded-xl bg-zinc-50/70 p-2 text-[12px] dark:bg-zinc-900/50 sm:grid-cols-2 lg:grid-cols-5">
                  <label className="flex items-center gap-1.5"><input type="checkbox" checked={draft.enabled} onChange={(event) => setDrafts({ ...drafts, [tool.name]: { ...draft, enabled: event.target.checked } })} />启用</label>
                  <label className="flex items-center gap-1.5"><input type="checkbox" checked={draft.resident} onChange={(event) => setDrafts({ ...drafts, [tool.name]: { ...draft, resident: event.target.checked } })} />常驻</label>
                  <label className="flex items-center gap-1.5"><input type="checkbox" checked={draft.adminOnly} onChange={(event) => setDrafts({ ...drafts, [tool.name]: { ...draft, adminOnly: event.target.checked } })} />仅管理员</label>
                  <label className="flex items-center gap-1.5"><span className="shrink-0 text-zinc-400">/</span><input value={draft.slashAlias} onChange={(event) => setDrafts({ ...drafts, [tool.name]: { ...draft, slashAlias: event.target.value } })} placeholder="斜杠别名" className="min-w-0 flex-1 rounded border border-zinc-200 bg-white px-1.5 py-0.5 font-mono text-[12px] outline-none dark:border-zinc-800 dark:bg-zinc-900" /></label>
                  <label className="flex items-center gap-1.5"><Terminal className="size-3 text-zinc-400" /><input type="number" min={1000} max={120000} step={500} value={draft.timeoutMs} onChange={(event) => setDrafts({ ...drafts, [tool.name]: { ...draft, timeoutMs: Number(event.target.value) || 15000 } })} className="w-20 rounded border border-zinc-200 bg-white px-1.5 py-0.5 text-[12px] outline-none dark:border-zinc-800 dark:bg-zinc-900" /><span className="text-zinc-400">ms</span></label>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
