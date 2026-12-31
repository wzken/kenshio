import * as React from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Info,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Terminal,
  Wrench,
} from 'lucide-react';
import { Button, Input, Modal, Select, Switch } from '../components/ui/coss';
import { api, cn, errorCopy } from '../lib/utils';

interface SchemaProperty {
  type?: string;
  description?: string;
  enum?: unknown[];
}

interface ToolParameters {
  type?: string;
  properties?: Record<string, SchemaProperty>;
  required?: string[];
}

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
    parameters?: ToolParameters;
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

interface EditDraft {
  slashAlias: string;
  scope: 'all' | 'group' | 'private';
  adminOnly: boolean;
  resident: boolean;
  enabled: boolean;
  timeoutMs: number;
}

const SYSTEM_COMMAND_PLUGINS = new Set(['core', 'pipeline', 'builtin', 'ext-command-mgr', 'tool-help', 'tool-ops']);
const sources = ['全部来源', '内置', '插件', 'MCP', '技能', '子代理'] as const;
function sourceOf(tool: ToolRow): typeof sources[number] {
  if (tool.plugin === 'ext-subagent') return '子代理';
  if (tool.plugin === 'ext-mcp-skills') return tool.name.startsWith('mcp_') ? 'MCP' : '技能';
  return tool.plugin.startsWith('ext-') || tool.plugin.startsWith('tool-') ? '插件' : '内置';
}

const SCOPE_LABELS: Record<string, string> = {
  all: '通用',
  group: '仅群聊',
  private: '仅私聊',
};

function isSystemPlugin(pluginName: string): boolean {
  return SYSTEM_COMMAND_PLUGINS.has(pluginName);
}

function getParamEntries(params?: ToolParameters): Array<{ name: string; type: string; required: boolean; description: string }> {
  const props = params?.properties ?? {};
  const requiredSet = new Set(Array.isArray(params?.required) ? params.required : []);
  return Object.entries(props).map(([key, schema]) => ({
    name: key,
    type: schema?.type || (Array.isArray(schema?.enum) ? 'enum' : 'any'),
    required: requiredSet.has(key),
    description: schema?.description || '—',
  }));
}

interface PermissionMenuProps {
  adminOnly: boolean;
  disabled?: boolean;
  onChange: (nextAdminOnly: boolean) => void;
}

function PermissionMenu({ adminOnly, disabled, onChange }: PermissionMenuProps) {
  const [open, setOpen] = React.useState(false);
  const [coords, setCoords] = React.useState<{ top: number; left: number; openUp: boolean } | null>(null);
  const triggerRef = React.useRef<HTMLButtonElement | null>(null);
  const menuRef = React.useRef<HTMLDivElement | null>(null);

  const toggleMenu = () => {
    if (open) {
      setOpen(false);
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const menuWidth = 224;
    const estimatedHeight = 148;
    const openUp = window.innerHeight - rect.bottom < estimatedHeight + 12 && rect.top > estimatedHeight + 12;
    const left = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, rect.right - menuWidth));
    const top = openUp ? rect.top - 6 : rect.bottom + 6;
    setCoords({ top, left, openUp });
    setOpen(true);
  };

  React.useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    const onScrollOrResize = () => setOpen(false);
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [open]);

  return (
    <div className="inline-block">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onClick={toggleMenu}
        className={cn(
          'inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-md border px-2 py-0.5 text-[12px] font-medium transition-colors disabled:opacity-50',
          adminOnly
            ? 'border-amber-300/80 bg-amber-50 text-amber-800 hover:bg-amber-100/80 dark:border-amber-800/80 dark:bg-amber-950/50 dark:text-amber-200 dark:hover:bg-amber-950/80'
            : 'border-emerald-300/80 bg-emerald-50 text-emerald-800 hover:bg-emerald-100/80 dark:border-emerald-800/70 dark:bg-emerald-950/45 dark:text-emerald-200 dark:hover:bg-emerald-950/75',
        )}
        aria-expanded={open}
        aria-haspopup="menu"
      >
        <span>{adminOnly ? '仅管理员' : '所有人'}</span>
        <ChevronDown className="size-3 shrink-0 opacity-80" />
      </button>
      {open && coords && createPortal(
        <div
          ref={menuRef}
          role="menu"
          style={{
            position: 'fixed',
            left: `${coords.left}px`,
            top: `${coords.top}px`,
            transform: coords.openUp ? 'translateY(-100%)' : undefined,
          }}
          className="z-50 w-56 overflow-hidden rounded-xl border border-black/[0.1] bg-[var(--coss-surface,#fdfdfd)] p-1 shadow-xl dark:border-white/[0.12] dark:bg-zinc-900"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => { setOpen(false); if (adminOnly) onChange(false); }}
            className={cn(
              'block w-full cursor-pointer rounded-lg px-2.5 py-2 text-left transition-colors',
              !adminOnly
                ? 'bg-teal-50/80 text-teal-900 dark:bg-teal-950/50 dark:text-teal-200'
                : 'text-zinc-800 hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-800',
            )}
          >
            <div className="text-[13px] font-medium">所有人</div>
            <div className="mt-0.5 text-[12px] text-zinc-500 dark:text-zinc-400">群聊与私聊所有成员均可触发</div>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => { setOpen(false); if (!adminOnly) onChange(true); }}
            className={cn(
              'mt-0.5 block w-full cursor-pointer rounded-lg px-2.5 py-2 text-left transition-colors',
              adminOnly
                ? 'bg-amber-50/90 text-amber-900 dark:bg-amber-950/50 dark:text-amber-200'
                : 'text-zinc-800 hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-800',
            )}
          >
            <div className="text-[13px] font-medium">仅管理员</div>
            <div className="mt-0.5 text-[12px] text-zinc-500 dark:text-zinc-400">仅 Bot 管理员可用，普通成员不可触发</div>
          </button>
        </div>,
        document.body,
      )}
    </div>
  );
}

export function CommandToolsPanel({ commandPrefix, showToast }: {
  commandPrefix: string;
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
}) {
  const [viewMode, setViewMode] = React.useState<'commands' | 'tools'>('tools');
  const [source, setSource] = React.useState<typeof sources[number]>('全部来源');
  const [tools, setTools] = React.useState<ToolRow[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [busyTool, setBusyTool] = React.useState('');

  // Shared & Commands filters
  const [query, setQuery] = React.useState('');
  const [pluginFilter, setPluginFilter] = React.useState('all');
  const [scopeFilter, setScopeFilter] = React.useState<'all' | 'global' | 'group' | 'private'>('all');
  const [permissionFilter, setPermissionFilter] = React.useState<'all' | 'everyone' | 'admin'>('all');
  const [statusFilter, setStatusFilter] = React.useState<'all' | 'enabled' | 'disabled' | 'conflict'>('all');
  const [residentFilter, setResidentFilter] = React.useState<'all' | 'resident' | 'ondemand'>('all');
  const [showSystemCommands, setShowSystemCommands] = React.useState(false);

  // Pagination & expand state
  const [pageSize, setPageSize] = React.useState(10);
  const [page, setPage] = React.useState(1);
  const [expandedTools, setExpandedTools] = React.useState<Set<string>>(() => new Set());
  const tableScrollRef = React.useRef<HTMLDivElement | null>(null);

  // Modals
  const [editingTool, setEditingTool] = React.useState<ToolRow | null>(null);
  const [editDraft, setEditDraft] = React.useState<EditDraft | null>(null);
  const [savingEdit, setSavingEdit] = React.useState(false);
  const [detailsTool, setDetailsTool] = React.useState<ToolRow | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      const data = await api<{ tools?: ToolRow[] }>('GET', '/api/ext/ext-command-mgr/tools');
      setTools(Array.isArray(data.tools) ? data.tools : []);
    } catch (err) {
      showToast(errorCopy('读取指令与工具列表失败', '请刷新页面后重试', err), 'error');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  React.useEffect(() => { void load(); }, [load]);

  const commandRows = React.useMemo(
    () => tools.filter((tool) => Boolean(tool.effective.slashCommand || tool.spec.slashCommand)),
    [tools],
  );

  const hasSystemCommandConflict = React.useMemo(
    () => commandRows.some((row) => row.hasConflict && isSystemPlugin(row.plugin)),
    [commandRows],
  );
  const effectiveShowSystem = showSystemCommands || hasSystemCommandConflict;

  const availablePlugins = React.useMemo(() => {
    const source = viewMode === 'commands' ? commandRows : tools;
    return [...new Set(source.map((item) => item.plugin))].sort();
  }, [viewMode, commandRows, tools]);

  const filteredCommands = React.useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return commandRows.filter((row) => {
      if (!effectiveShowSystem && isSystemPlugin(row.plugin)) return false;
      if (pluginFilter !== 'all' && row.plugin !== pluginFilter) return false;
      if (scopeFilter === 'global' && row.effective.scope !== 'all') return false;
      if (scopeFilter === 'group' && row.effective.scope !== 'group') return false;
      if (scopeFilter === 'private' && row.effective.scope !== 'private') return false;
      if (permissionFilter === 'everyone' && row.effective.adminOnly) return false;
      if (permissionFilter === 'admin' && !row.effective.adminOnly) return false;
      if (statusFilter === 'enabled' && !row.effective.enabled) return false;
      if (statusFilter === 'disabled' && row.effective.enabled) return false;
      if (statusFilter === 'conflict' && !row.hasConflict) return false;
      if (!keyword) return true;
      return `${commandPrefix}${row.effective.slashCommand} ${row.name} ${row.plugin} ${row.spec.description ?? ''}`
        .toLowerCase()
        .includes(keyword);
    });
  }, [commandRows, effectiveShowSystem, pluginFilter, scopeFilter, permissionFilter, statusFilter, query, commandPrefix]);

  const filteredTools = React.useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return tools.filter((row) => {
      if (source !== '全部来源' && sourceOf(row) !== source) return false;
      if (pluginFilter !== 'all' && row.plugin !== pluginFilter) return false;
      if (permissionFilter === 'everyone' && row.effective.adminOnly) return false;
      if (permissionFilter === 'admin' && !row.effective.adminOnly) return false;
      if (residentFilter === 'resident' && !row.effective.resident) return false;
      if (residentFilter === 'ondemand' && row.effective.resident) return false;
      if (statusFilter === 'enabled' && !row.effective.enabled) return false;
      if (statusFilter === 'disabled' && row.effective.enabled) return false;
      if (!keyword) return true;
      const command = row.effective.slashCommand ? `${commandPrefix}${row.effective.slashCommand}` : '';
      return `${row.name} ${row.plugin} ${command} ${row.spec.description ?? ''} ${row.effective.triggers.join(' ')}`
        .toLowerCase()
        .includes(keyword);
    });
  }, [tools, source, pluginFilter, permissionFilter, residentFilter, statusFilter, query, commandPrefix]);

  const activeRows = viewMode === 'commands' ? filteredCommands : filteredTools;
  const totalPages = Math.max(1, Math.ceil(activeRows.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pageStart = (safePage - 1) * pageSize;
  const pagedRows = activeRows.slice(pageStart, pageStart + pageSize);

  React.useEffect(() => {
    setPage(1);
  }, [viewMode, source, query, pluginFilter, scopeFilter, permissionFilter, statusFilter, residentFilter, showSystemCommands, pageSize]);

  React.useEffect(() => {
    if (tableScrollRef.current) tableScrollRef.current.scrollLeft = 0;
  }, [viewMode]);

  const conflictCount = React.useMemo(() => commandRows.filter((row) => row.hasConflict).length, [commandRows]);
  const disabledCommandCount = React.useMemo(() => filteredCommands.filter((row) => !row.effective.enabled).length, [filteredCommands]);
  const residentToolCount = React.useMemo(() => filteredTools.filter((row) => row.effective.resident).length, [filteredTools]);
  const disabledToolCount = React.useMemo(() => filteredTools.filter((row) => !row.effective.enabled).length, [filteredTools]);

  const patchPolicy = async (
    tool: ToolRow,
    patch: Record<string, unknown>,
    successMsg: string,
    confirmConflict = false,
  ): Promise<boolean> => {
    setBusyTool(tool.name);
    try {
      const res = await api<{ ok?: boolean; tools?: ToolRow[]; error?: string }>('POST', '/api/ext/ext-command-mgr/policy', {
        toolName: tool.name,
        patch,
        ...(confirmConflict ? { confirmConflict: true } : {}),
      });
      if (Array.isArray(res.tools)) setTools(res.tools);
      else await load();
      showToast(successMsg, 'success');
      return true;
    } catch (err) {
      showToast(errorCopy(`更新 ${tool.name} 失败`, '请检查填写项或刷新页面后重试', err), 'error');
      return false;
    } finally {
      setBusyTool('');
    }
  };

  const openEditModal = (tool: ToolRow) => {
    setEditingTool(tool);
    setEditDraft({
      slashAlias: tool.effective.slashCommand,
      scope: tool.effective.scope === 'group' || tool.effective.scope === 'private' ? tool.effective.scope : 'all',
      adminOnly: tool.effective.adminOnly,
      resident: tool.effective.resident,
      enabled: tool.effective.enabled,
      timeoutMs: tool.effective.timeoutMs,
    });
  };

  const saveEditModal = async () => {
    if (!editingTool || !editDraft) return;
    setSavingEdit(true);
    try {
      const ok = await patchPolicy(
        editingTool,
        {
          enabled: editDraft.enabled,
          slashAlias: editDraft.slashAlias.trim() || null,
          scope: editDraft.scope,
          adminOnly: editDraft.adminOnly,
          resident: editDraft.resident,
          timeoutMs: editDraft.timeoutMs,
        },
        `已保存 ${editingTool.name} 的策略`,
      );
      if (ok) {
        setEditingTool(null);
        setEditDraft(null);
      }
    } finally {
      setSavingEdit(false);
    }
  };

  const resetTool = async (tool: ToolRow) => {
    setBusyTool(tool.name);
    try {
      const res = await api<{ tools?: ToolRow[] }>('POST', `/api/ext/ext-command-mgr/reset/${encodeURIComponent(tool.name)}`);
      if (Array.isArray(res.tools)) setTools(res.tools);
      else await load();
      showToast(`已恢复 ${tool.name} 的默认策略`, 'success');
      if (editingTool?.name === tool.name) {
        setEditingTool(null);
        setEditDraft(null);
      }
    } catch (err) {
      showToast(errorCopy('恢复默认策略失败', '请刷新页面后重试', err), 'error');
    } finally {
      setBusyTool('');
    }
  };

  const resetPlugin = async (pluginName: string) => {
    try {
      const res = await api<{ tools?: ToolRow[] }>('POST', `/api/ext/ext-command-mgr/reset-plugin/${encodeURIComponent(pluginName)}`);
      if (Array.isArray(res.tools)) setTools(res.tools);
      else await load();
      showToast(`已重置插件 ${pluginName} 下的全部策略`, 'success');
    } catch (err) {
      showToast(errorCopy('重置插件策略失败', '请刷新页面后重试', err), 'error');
    }
  };

  const toggleExpand = (toolName: string) => {
    setExpandedTools((prev) => {
      const next = new Set(prev);
      if (next.has(toolName)) next.delete(toolName);
      else next.add(toolName);
      return next;
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="text-[19px] font-semibold text-zinc-950 dark:text-zinc-50">能力中心</h1>
          <p className="mt-1 text-[13px] text-zinc-500 dark:text-zinc-400">
            管理指令与工具的权限和启停状态。统计仅包含实际注册的能力。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {pluginFilter !== 'all' && (
            <Button variant="outline" size="xs" onClick={() => void resetPlugin(pluginFilter)}>
              <RotateCcw className="size-3.5" />
              重置该插件
            </Button>
          )}
          <Button variant="ghost" size="icon" loading={loading} onClick={() => void load()} title="刷新列表">
            <RefreshCw className="size-4" />
          </Button>
        </div>
      </div>

      {/* Top segmented switcher: 指令 / 函数工具 */}
      <div className="inline-flex rounded-xl border border-black/[0.08] bg-zinc-100/75 p-1 dark:border-white/[0.09] dark:bg-zinc-900/75">
        <button
          type="button"
          onClick={() => setViewMode('commands')}
          className={cn(
            'inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-[13px] font-medium transition-colors',
            viewMode === 'commands'
              ? 'bg-[var(--coss-surface,#fdfdfd)] text-zinc-950 shadow-xs dark:bg-zinc-800 dark:text-zinc-50'
              : 'text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100',
          )}
        >
          <Terminal className="size-3.5" />
          指令
          <span className="font-mono text-[12px] opacity-70">{commandRows.length}</span>
        </button>
        <button
          type="button"
          onClick={() => setViewMode('tools')}
          className={cn(
            'inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-[13px] font-medium transition-colors',
            viewMode === 'tools'
              ? 'bg-[var(--coss-surface,#fdfdfd)] text-zinc-950 shadow-xs dark:bg-zinc-800 dark:text-zinc-50'
              : 'text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100',
          )}
        >
          <Wrench className="size-3.5" />
          函数工具
          <span className="font-mono text-[12px] opacity-70">{tools.length}</span>
        </button>
      </div>

      {viewMode === 'tools' && <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="按能力来源筛选">
        {sources.map(label => <button key={label} type="button" aria-pressed={source === label} onClick={() => {
          setSource(label); setPluginFilter('all');
        }} className={cn('cursor-pointer rounded-lg px-3 py-2 text-xs font-medium', source === label
          ? 'bg-[var(--coss-brand-soft)] text-[var(--coss-brand-fg)]' : 'text-[var(--coss-muted)] hover:bg-[var(--coss-surface-subtle)]')}>
          {label} · {label === '全部来源' ? tools.length : tools.filter(t => sourceOf(t) === label).length}</button>)}
        {source === 'MCP' && <a href="#extensions/mcp" className="ml-auto text-xs text-[var(--coss-brand-fg)]">同步与审核 →</a>}
        {source === '技能' && <a href="#extensions/skills" className="ml-auto text-xs text-[var(--coss-brand-fg)]">管理技能 →</a>}
        {source === '子代理' && <a href="#ext:ext-subagent" className="ml-auto text-xs text-[var(--coss-brand-fg)]">子代理编排 →</a>}
      </div>}
      {/* 4-column filter bar */}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
        <label className="space-y-1">
          <span className="block text-[12px] text-zinc-500 dark:text-zinc-400">按插件筛选</span>
          <Select selectSize="sm" value={pluginFilter} onChange={(e) => setPluginFilter(e.target.value)} aria-label="按插件筛选">
            <option value="all">全部插件</option>
            {availablePlugins.map((item) => <option key={item} value={item}>{item}</option>)}
          </Select>
        </label>

        {viewMode === 'commands' ? (
          <label className="space-y-1">
            <span className="block text-[12px] text-zinc-500 dark:text-zinc-400">按范围筛选</span>
            <Select selectSize="sm" value={scopeFilter} onChange={(e) => setScopeFilter(e.target.value as typeof scopeFilter)} aria-label="按范围筛选">
              <option value="all">全部范围</option>
              <option value="global">通用</option>
              <option value="group">仅群聊</option>
              <option value="private">仅私聊</option>
            </Select>
          </label>
        ) : (
          <label className="space-y-1">
            <span className="block text-[12px] text-zinc-500 dark:text-zinc-400">按加载方式筛选</span>
            <Select selectSize="sm" value={residentFilter} onChange={(e) => setResidentFilter(e.target.value as typeof residentFilter)} aria-label="按加载方式筛选">
              <option value="all">全部工具</option>
              <option value="resident">常驻前缀</option>
              <option value="ondemand">按需触发</option>
            </Select>
          </label>
        )}

        <label className="space-y-1">
          <span className="block text-[12px] text-zinc-500 dark:text-zinc-400">按权限筛选</span>
          <Select selectSize="sm" value={permissionFilter} onChange={(e) => setPermissionFilter(e.target.value as typeof permissionFilter)} aria-label="按权限筛选">
            <option value="all">全部权限</option>
            <option value="everyone">所有人</option>
            <option value="admin">仅管理员</option>
          </Select>
        </label>

        <label className="space-y-1">
          <span className="block text-[12px] text-zinc-500 dark:text-zinc-400">按状态筛选</span>
          <Select selectSize="sm" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)} aria-label="按状态筛选">
            <option value="all">全部状态</option>
            <option value="enabled">已启用</option>
            <option value="disabled">已禁用</option>
            {viewMode === 'commands' && <option value="conflict">别名冲突 ({conflictCount})</option>}
          </Select>
        </label>
      </div>

      {/* Search + inline summary + system toggle */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
          <Input
            inputSize="sm"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={viewMode === 'commands' ? '搜索指令、插件或描述…' : '搜索工具名、触发词或描述…'}
            aria-label={viewMode === 'commands' ? '搜索指令' : '搜索函数工具'}
            className="pl-8"
          />
        </div>

        {viewMode === 'commands' ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[13px] text-zinc-500 dark:text-zinc-400">
            <span>
              展示的指令数：<strong className="font-mono text-teal-700 dark:text-teal-400">{filteredCommands.length}</strong>
            </span>
            <span>
              已禁用：<strong className="font-mono text-rose-600 dark:text-rose-400">{disabledCommandCount}</strong>
            </span>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-zinc-700 dark:text-zinc-300">
              <input
                type="checkbox"
                checked={effectiveShowSystem}
                disabled={hasSystemCommandConflict}
                onChange={(e) => setShowSystemCommands(e.target.checked)}
                className="size-3.5 rounded accent-[var(--coss-brand)]"
              />
              <span>显示系统内置指令</span>
              {hasSystemCommandConflict && (
                <span title="存在与系统内置指令的别名冲突，已自动展开" className="text-amber-600 dark:text-amber-400">
                  <AlertTriangle className="size-3.5" />
                </span>
              )}
            </label>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[13px] text-zinc-500 dark:text-zinc-400">
            <span>
              展示的工具数：<strong className="font-mono text-teal-700 dark:text-teal-400">{filteredTools.length}</strong>
            </span>
            <span>
              常驻：<strong className="font-mono text-zinc-900 dark:text-zinc-100">{residentToolCount}</strong>
            </span>
            <span>
              已禁用：<strong className="font-mono text-rose-600 dark:text-rose-400">{disabledToolCount}</strong>
            </span>
          </div>
        )}
      </div>

      {viewMode === 'commands' && conflictCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300/70 bg-amber-50/75 px-3.5 py-2.5 text-[12px] text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/30 dark:text-amber-200">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <AlertTriangle className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
            发现 {conflictCount} 个指令存在别名冲突，请编辑别名以避免覆盖。
          </span>
          {statusFilter !== 'conflict' && (
            <button type="button" onClick={() => setStatusFilter('conflict')} className="cursor-pointer font-medium text-amber-800 underline dark:text-amber-200">
              只看冲突项
            </button>
          )}
        </div>
      )}

      {/* Main data table */}
      <div className="overflow-hidden rounded-xl border border-black/[0.08] bg-[var(--coss-surface,#fdfdfd)] dark:border-white/[0.08] dark:bg-zinc-950/60">
        {viewMode === 'commands' ? (
          <div ref={tableScrollRef} className="overflow-x-auto">
            <table className="w-full min-w-[820px] border-collapse text-left text-[13px]">
              <thead>
                <tr className="border-b border-black/[0.07] bg-zinc-50/80 text-[12px] font-medium whitespace-nowrap text-zinc-500 dark:border-white/[0.08] dark:bg-zinc-900/60 dark:text-zinc-400">
                  <th className="px-4 py-2.5">指令</th>
                  <th className="w-24 px-3 py-2.5">范围</th>
                  <th className="w-40 px-3 py-2.5">所属插件</th>
                  <th className="px-3 py-2.5">描述</th>
                  <th className="w-32 px-3 py-2.5">权限</th>
                  <th className="w-24 px-3 py-2.5">状态</th>
                  <th className="w-32 px-4 py-2.5 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-black/[0.06] dark:divide-white/[0.06]">
                {pagedRows.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-12 text-center text-[13px] text-zinc-400">
                      {loading ? '正在加载指令列表…' : '没有符合条件的指令'}
                    </td>
                  </tr>
                ) : (
                  pagedRows.map((row) => {
                    const busy = busyTool === row.name;
                    const cmdLabel = row.effective.slashCommand ? `${commandPrefix}${row.effective.slashCommand}` : row.name;
                    return (
                      <tr
                        key={row.name}
                        className={cn(
                          'transition-colors hover:bg-zinc-50/80 dark:hover:bg-zinc-900/50',
                          row.hasConflict && 'bg-amber-50/40 dark:bg-amber-950/20',
                        )}
                      >
                        <td className="px-4 py-2.5 font-mono text-[13px] font-medium text-zinc-900 dark:text-zinc-100">
                          <div className="flex items-center gap-1.5">
                            <span>{cmdLabel}</span>
                            {row.hasConflict && (
                              <span
                                title={row.conflictOwner ? `与 ${row.conflictOwner.name}（${row.conflictOwner.plugin}）别名冲突` : '存在别名冲突'}
                                className="text-amber-600 dark:text-amber-400"
                              >
                                <AlertTriangle className="size-3.5" />
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <span className="inline-flex whitespace-nowrap rounded-md bg-teal-50 px-2 py-0.5 text-[12px] font-medium text-teal-800 dark:bg-teal-950/50 dark:text-teal-300">
                            {SCOPE_LABELS[row.effective.scope] ?? row.effective.scope}
                          </span>
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap font-mono text-[12px] text-zinc-600 dark:text-zinc-300">
                          {row.plugin}
                        </td>
                        <td className="max-w-[300px] px-3 py-2.5 text-zinc-500 dark:text-zinc-400">
                          <div className="truncate" title={row.spec.description || ''}>
                            {row.spec.description || '—'}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <PermissionMenu
                            adminOnly={row.effective.adminOnly}
                            disabled={busy}
                            onChange={(nextAdmin) =>
                              void patchPolicy(
                                row,
                                { adminOnly: nextAdmin },
                                `已将 ${cmdLabel} 权限设为${nextAdmin ? '仅管理员' : '所有人'}`,
                              )
                            }
                          />
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          {row.hasConflict ? (
                            <span className="inline-flex whitespace-nowrap rounded-md bg-amber-100 px-2 py-0.5 text-[12px] font-medium text-amber-800 dark:bg-amber-950/70 dark:text-amber-300">
                              冲突
                            </span>
                          ) : row.effective.enabled ? (
                            <span className="inline-flex whitespace-nowrap rounded-md bg-emerald-100 px-2 py-0.5 text-[12px] font-medium text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
                              已启用
                            </span>
                          ) : (
                            <span className="inline-flex whitespace-nowrap rounded-md border border-rose-300/80 px-2 py-0.5 text-[12px] font-medium text-rose-600 dark:border-rose-800 dark:text-rose-400">
                              已禁用
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-2.5">
                          <div className="flex items-center justify-end gap-1">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                void patchPolicy(
                                  row,
                                  { enabled: !row.effective.enabled },
                                  row.effective.enabled ? `已停用 ${cmdLabel}` : `已启用 ${cmdLabel}`,
                                )
                              }
                              title={row.effective.enabled ? '停用指令' : '启用指令'}
                              aria-label={row.effective.enabled ? `停用 ${cmdLabel}` : `启用 ${cmdLabel}`}
                              className={cn(
                                'inline-flex size-7 cursor-pointer items-center justify-center rounded-md transition-colors disabled:opacity-40',
                                row.effective.enabled
                                  ? 'text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/40'
                                  : 'text-emerald-600 hover:bg-emerald-50 dark:text-emerald-400 dark:hover:bg-emerald-950/40',
                              )}
                            >
                              {row.effective.enabled ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => openEditModal(row)}
                              title="编辑别名与策略"
                              aria-label={`编辑 ${cmdLabel}`}
                              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-amber-600 transition-colors hover:bg-amber-50 disabled:opacity-40 dark:text-amber-400 dark:hover:bg-amber-950/40"
                            >
                              <Pencil className="size-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setDetailsTool(row)}
                              title="查看详情与调用统计"
                              aria-label={`查看 ${cmdLabel} 详情`}
                              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-teal-700 transition-colors hover:bg-teal-50 dark:text-teal-400 dark:hover:bg-teal-950/40"
                            >
                              <Info className="size-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        ) : (
          <div ref={tableScrollRef} className="overflow-x-auto">
            <table className="w-full min-w-[840px] border-collapse text-left text-[13px]">
              <thead>
                <tr className="border-b border-black/[0.07] bg-zinc-50/80 text-[12px] font-medium whitespace-nowrap text-zinc-500 dark:border-white/[0.08] dark:bg-zinc-900/60 dark:text-zinc-400">
                  <th className="px-4 py-2.5">函数工具</th>
                  <th className="px-3 py-2.5">描述</th>
                  <th className="w-40 px-3 py-2.5">所属插件</th>
                  <th className="w-24 px-3 py-2.5">加载模式</th>
                  <th className="w-32 px-3 py-2.5">权限</th>
                  <th className="w-20 px-3 py-2.5">启用</th>
                  <th className="w-24 px-4 py-2.5 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-black/[0.06] dark:divide-white/[0.06]">
                {pagedRows.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-12 text-center text-[13px] text-zinc-400">
                      {loading ? '正在加载工具列表…' : '没有符合条件的函数工具'}
                    </td>
                  </tr>
                ) : (
                  pagedRows.map((row) => {
                    const busy = busyTool === row.name;
                    const expanded = expandedTools.has(row.name);
                    const params = getParamEntries(row.spec.parameters);
                    return (
                      <React.Fragment key={row.name}>
                        <tr className="transition-colors hover:bg-zinc-50/80 dark:hover:bg-zinc-900/50">
                          <td className="px-4 py-2.5">
                            <div className="font-mono text-[13px] font-medium text-zinc-900 dark:text-zinc-100">{row.name}</div>
                            {row.effective.slashCommand && (
                              <div className="mt-0.5 font-mono text-[12px] text-teal-700 dark:text-teal-400">{commandPrefix}{row.effective.slashCommand}</div>
                            )}
                          </td>
                          <td className="max-w-[300px] px-3 py-2.5 text-zinc-500 dark:text-zinc-400">
                            <div className="truncate" title={row.spec.description || ''}>{row.spec.description || '—'}</div>
                          </td>
                          <td className="px-3 py-2.5 whitespace-nowrap font-mono text-[12px] text-zinc-600 dark:text-zinc-300">
                            {row.plugin}
                          </td>
                          <td className="px-3 py-2.5 whitespace-nowrap">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                void patchPolicy(
                                  row,
                                  { resident: !row.effective.resident },
                                  row.effective.resident ? `已将 ${row.name} 改为按需触发` : `已将 ${row.name} 设为常驻工具`,
                                )
                              }
                              className={cn(
                                'cursor-pointer whitespace-nowrap rounded-md border px-2 py-0.5 text-[12px] font-medium transition-colors disabled:opacity-40',
                                row.effective.resident
                                  ? 'border-teal-300 bg-teal-50 text-teal-800 dark:border-teal-800 dark:bg-teal-950/50 dark:text-teal-300'
                                  : 'border-black/[0.09] text-zinc-600 hover:bg-zinc-100 dark:border-white/[0.12] dark:text-zinc-400 dark:hover:bg-zinc-800',
                              )}
                              title="点击切换常驻前缀 / 按需触发"
                            >
                              {row.effective.resident ? '常驻' : '按需'}
                            </button>
                          </td>
                          <td className="px-3 py-2.5 whitespace-nowrap">
                            <PermissionMenu
                              adminOnly={row.effective.adminOnly}
                              disabled={busy}
                              onChange={(nextAdmin) =>
                                void patchPolicy(
                                  row,
                                  { adminOnly: nextAdmin },
                                  `已将 ${row.name} 权限设为${nextAdmin ? '仅管理员' : '所有人'}`,
                                )
                              }
                            />
                          </td>
                          <td className="px-3 py-2.5">
                            <Switch
                              checked={row.effective.enabled}
                              disabled={busy}
                              onCheckedChange={(enabled) =>
                                void patchPolicy(
                                  row,
                                  { enabled },
                                  enabled ? `已启用工具 ${row.name}` : `已停用工具 ${row.name}`,
                                )
                              }
                              aria-label={`启用工具 ${row.name}`}
                            />
                          </td>
                          <td className="px-4 py-2.5">
                            <div className="flex items-center justify-end gap-1">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => openEditModal(row)}
                                title="编辑策略"
                                aria-label={`编辑工具 ${row.name}`}
                                className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                              >
                                <Pencil className="size-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => toggleExpand(row.name)}
                                title={expanded ? '收起参数定义' : '展开参数定义'}
                                aria-label={expanded ? `收起 ${row.name} 参数` : `展开 ${row.name} 参数`}
                                aria-expanded={expanded}
                                className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                              >
                                {expanded ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
                              </button>
                            </div>
                          </td>
                        </tr>
                        {expanded && (
                          <tr className="bg-zinc-50/70 dark:bg-zinc-900/40">
                            <td colSpan={7} className="px-5 py-3.5">
                              <div className="space-y-3">
                                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-zinc-500 dark:text-zinc-400">
                                  <span>调用 <strong className="font-mono text-zinc-800 dark:text-zinc-200">{row.stats?.calls ?? 0}</strong></span>
                                  <span>错误 <strong className="font-mono text-zinc-800 dark:text-zinc-200">{row.stats?.errors ?? 0}</strong></span>
                                  <span>平均耗时 <strong className="font-mono text-zinc-800 dark:text-zinc-200">{row.stats?.avgMs ?? 0}ms</strong></span>
                                  <span>超时 <strong className="font-mono text-zinc-800 dark:text-zinc-200">{row.effective.timeoutMs}ms</strong></span>
                                  {row.effective.triggers.length > 0 && (
                                    <span>唤醒词：{row.effective.triggers.join('、')}</span>
                                  )}
                                </div>
                                {params.length === 0 ? (
                                  <p className="text-[12px] text-zinc-400">该工具无需传入参数。</p>
                                ) : (
                                  <div className="overflow-hidden rounded-lg border border-black/[0.07] bg-[var(--coss-surface,#fdfdfd)] dark:border-white/[0.08] dark:bg-zinc-950/70">
                                    <table className="w-full border-collapse text-left text-[12px]">
                                      <thead>
                                        <tr className="border-b border-black/[0.06] bg-zinc-50/80 text-zinc-500 dark:border-white/[0.07] dark:bg-zinc-900/60 dark:text-zinc-400">
                                          <th className="w-40 px-3 py-1.5 font-medium">参数名</th>
                                          <th className="w-28 px-3 py-1.5 font-medium">类型</th>
                                          <th className="px-3 py-1.5 font-medium">说明</th>
                                        </tr>
                                      </thead>
                                      <tbody className="divide-y divide-black/[0.05] dark:divide-white/[0.06]">
                                        {params.map((param) => (
                                          <tr key={param.name}>
                                            <td className="px-3 py-1.5 font-mono font-medium text-zinc-900 dark:text-zinc-100">
                                              {param.name}
                                              {param.required && <span className="ml-1 text-rose-500">*</span>}
                                            </td>
                                            <td className="px-3 py-1.5 font-mono text-teal-700 dark:text-teal-400">{param.type}</td>
                                            <td className="px-3 py-1.5 text-zinc-600 dark:text-zinc-300">{param.description}</td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </div>
                                )}
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination footer */}
        {activeRows.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-black/[0.07] px-4 py-2.5 text-[12px] text-zinc-500 dark:border-white/[0.08] dark:text-zinc-400">
            <div className="flex items-center gap-2">
              <span>每页</span>
              <Select
                selectSize="sm"
                wrapperClassName="w-20"
                className="h-7 rounded-md px-2 text-[12px]"
                value={String(pageSize)}
                onValueChange={(next) => setPageSize(Number(next))}
                aria-label="每页条数"
                options={[
                  { value: '10', label: '10' },
                  { value: '20', label: '20' },
                  { value: '50', label: '50' },
                ]}
              />
              <span>条</span>
            </div>
            <div className="flex items-center gap-3">
              <span className="font-mono">
                {pageStart + 1}–{Math.min(pageStart + pageSize, activeRows.length)} / 共 {activeRows.length} 条
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-black/[0.08] hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/[0.1] dark:hover:bg-zinc-800"
                  aria-label="上一页"
                >
                  <ChevronLeft className="size-3.5" />
                </button>
                <button
                  type="button"
                  disabled={safePage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-black/[0.08] hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/[0.1] dark:hover:bg-zinc-800"
                  aria-label="下一页"
                >
                  <ChevronRight className="size-3.5" />
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Edit policy modal */}
      <Modal
        open={Boolean(editingTool && editDraft)}
        onClose={() => !savingEdit && setEditingTool(null)}
        preventClose={savingEdit}
        title={`编辑策略 · ${editingTool?.name ?? ''}`}
        description={`来源插件：${editingTool?.plugin ?? ''}`}
        size="md"
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            {editingTool && (
              <Button variant="ghost" size="sm" disabled={savingEdit} onClick={() => void resetTool(editingTool)}>
                <RotateCcw className="size-3.5" />
                恢复默认
              </Button>
            )}
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" disabled={savingEdit} onClick={() => setEditingTool(null)}>取消</Button>
              <Button size="sm" loading={savingEdit} onClick={() => void saveEditModal()}>
                <Save className="size-3.5" />
                保存策略
              </Button>
            </div>
          </div>
        }
      >
        {editDraft && (
          <div className="space-y-4 text-[13px]">
            <label className="block space-y-1">
              <span className="text-[12px] font-medium text-zinc-700 dark:text-zinc-300">指令别名（留空恢复默认）</span>
              <div className="flex items-center gap-1.5">
                <span className="font-mono text-zinc-400">{commandPrefix}</span>
                <Input
                  inputSize="sm"
                  value={editDraft.slashAlias}
                  onChange={(e) => setEditDraft({ ...editDraft, slashAlias: e.target.value })}
                  placeholder="例如 help"
                  className="font-mono"
                />
              </div>
            </label>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-zinc-700 dark:text-zinc-300">生效范围</span>
                <Select
                  selectSize="sm"
                  value={editDraft.scope}
                  onChange={(e) => setEditDraft({ ...editDraft, scope: e.target.value as EditDraft['scope'] })}
                >
                  <option value="all">通用（群聊与私聊）</option>
                  <option value="group">仅群聊</option>
                  <option value="private">仅私聊</option>
                </Select>
              </label>

              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-zinc-700 dark:text-zinc-300">执行超时（ms）</span>
                <Input
                  inputSize="sm"
                  type="number"
                  min={1000}
                  max={120000}
                  step={500}
                  value={editDraft.timeoutMs}
                  onChange={(e) => setEditDraft({ ...editDraft, timeoutMs: Number(e.target.value) || 15000 })}
                  className="font-mono"
                />
              </label>
            </div>

            <div className="divide-y divide-black/[0.06] rounded-xl border border-black/[0.08] px-3.5 dark:divide-white/[0.07] dark:border-white/[0.08]">
              <div className="flex items-center justify-between py-2.5">
                <div>
                  <div className="font-medium text-zinc-900 dark:text-zinc-100">启用状态</div>
                  <div className="text-[12px] text-zinc-500 dark:text-zinc-400">禁用后模型与 /commands 均不再可见</div>
                </div>
                <Switch checked={editDraft.enabled} onCheckedChange={(enabled) => setEditDraft({ ...editDraft, enabled })} />
              </div>
              <div className="flex items-center justify-between py-2.5">
                <div>
                  <div className="font-medium text-zinc-900 dark:text-zinc-100">仅管理员可用</div>
                  <div className="text-[12px] text-zinc-500 dark:text-zinc-400">普通群成员调用时将被权限门控拦截</div>
                </div>
                <Switch checked={editDraft.adminOnly} onCheckedChange={(adminOnly) => setEditDraft({ ...editDraft, adminOnly })} />
              </div>
              <div className="flex items-center justify-between py-2.5">
                <div>
                  <div className="font-medium text-zinc-900 dark:text-zinc-100">常驻工具</div>
                  <div className="text-[12px] text-zinc-500 dark:text-zinc-400">开启后每轮固定向模型开放，无需命中唤醒词</div>
                </div>
                <Switch checked={editDraft.resident} onCheckedChange={(resident) => setEditDraft({ ...editDraft, resident })} />
              </div>
            </div>
          </div>
        )}
      </Modal>

      {/* Details modal */}
      <Modal
        open={Boolean(detailsTool)}
        onClose={() => setDetailsTool(null)}
        title={`指令详情 · ${detailsTool?.effective.slashCommand ? `${commandPrefix}${detailsTool.effective.slashCommand}` : (detailsTool?.name ?? '')}`}
        description={detailsTool ? `工具标识：${detailsTool.name} · 所属插件：${detailsTool.plugin}` : undefined}
        size="lg"
        footer={<Button variant="outline" size="sm" onClick={() => setDetailsTool(null)}>关闭</Button>}
      >
        {detailsTool && (
          <div className="space-y-4 text-[13px]">
            <div>
              <div className="text-[12px] font-medium text-zinc-500 dark:text-zinc-400">功能描述</div>
              <p className="mt-1 text-zinc-800 dark:text-zinc-200">{detailsTool.spec.description || '暂无描述'}</p>
            </div>

            <div className="grid grid-cols-2 gap-3 rounded-xl border border-black/[0.07] bg-zinc-50/70 p-3 text-[12px] sm:grid-cols-4 dark:border-white/[0.08] dark:bg-zinc-900/50">
              <div><div className="text-zinc-400">调用次数</div><div className="mt-0.5 font-mono text-[14px] font-semibold text-zinc-900 dark:text-zinc-100">{detailsTool.stats?.calls ?? 0}</div></div>
              <div><div className="text-zinc-400">错误次数</div><div className="mt-0.5 font-mono text-[14px] font-semibold text-zinc-900 dark:text-zinc-100">{detailsTool.stats?.errors ?? 0}</div></div>
              <div><div className="text-zinc-400">平均耗时</div><div className="mt-0.5 font-mono text-[14px] font-semibold text-zinc-900 dark:text-zinc-100">{detailsTool.stats?.avgMs ?? 0}ms</div></div>
              <div><div className="text-zinc-400">超时上限</div><div className="mt-0.5 font-mono text-[14px] font-semibold text-zinc-900 dark:text-zinc-100">{detailsTool.effective.timeoutMs}ms</div></div>
            </div>

            <div>
              <div className="text-[12px] font-medium text-zinc-500 dark:text-zinc-400">唤醒触发词</div>
              <p className="mt-1 text-zinc-700 dark:text-zinc-300">
                {detailsTool.effective.triggers.length > 0 ? detailsTool.effective.triggers.join('、') : '未设置（仅常驻或通过指令触发）'}
              </p>
            </div>

            <div>
              <div className="mb-1.5 text-[12px] font-medium text-zinc-500 dark:text-zinc-400">参数定义</div>
              {getParamEntries(detailsTool.spec.parameters).length === 0 ? (
                <p className="text-[12px] text-zinc-400">无需参数。</p>
              ) : (
                <div className="overflow-hidden rounded-lg border border-black/[0.07] dark:border-white/[0.08]">
                  <table className="w-full border-collapse text-left text-[12px]">
                    <thead>
                      <tr className="border-b border-black/[0.06] bg-zinc-50/80 text-zinc-500 dark:border-white/[0.07] dark:bg-zinc-900/60 dark:text-zinc-400">
                        <th className="w-36 px-3 py-1.5 font-medium">参数名</th>
                        <th className="w-24 px-3 py-1.5 font-medium">类型</th>
                        <th className="px-3 py-1.5 font-medium">说明</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-black/[0.05] dark:divide-white/[0.06]">
                      {getParamEntries(detailsTool.spec.parameters).map((param) => (
                        <tr key={param.name}>
                          <td className="px-3 py-1.5 font-mono font-medium text-zinc-900 dark:text-zinc-100">
                            {param.name}{param.required && <span className="ml-1 text-rose-500">*</span>}
                          </td>
                          <td className="px-3 py-1.5 font-mono text-teal-700 dark:text-teal-400">{param.type}</td>
                          <td className="px-3 py-1.5 text-zinc-600 dark:text-zinc-300">{param.description}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
