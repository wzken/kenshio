import * as React from 'react';
import {
  Activity, Archive, BellRing, Blocks, BookOpen, Bot, Brain, ChevronRight, CircleHelp, CircleAlert, Clock3,
  CodeXml, Database, Ellipsis, FolderOpen, History, Loader2, MessagesSquare, Monitor, Network, Pin, PinOff,
  Download, GitBranch, Plus, Radio, RefreshCw, RotateCcw, Search, Server, Settings2, ShieldCheck, SlidersHorizontal, Sparkles, Terminal, Trash2, Users, Volume2,
} from 'lucide-react';
import { Badge, Button, DropdownMenu, EmptyState, Input, Modal, Switch, type DropdownMenuItem } from '../../components/ui/coss';
import { ABSORBED_BUILTIN_EXT_PLUGINS } from '../../navigation';
import type { ExtPageMeta } from '../../types';
import type { PluginsViewProps } from '../PluginsView';
import { canSnapshot, canUpdate, filterPlugins, moduleLabel, pluginInfo, removalAction, type PackageFilter, type PluginModule } from './packages';
import type { PackageOperation } from './installation';
import { RemovalDialog } from './RemovalDialog';
import './plugin-cards.css';

const icons = new Map([
  ['ext-command-mgr', SlidersHorizontal], ['ext-cron', Clock3], ['ext-knowledge-base', BookOpen],
  ['ext-maintenance', Archive], ['ext-mcp-skills', Network], ['ext-observability', Activity],
  ['ext-persona-evolve', Sparkles], ['ext-persona-learn', Brain], ['ext-qq-actions', Users],
  ['ext-qq-notify', BellRing], ['ext-qq-sense', Radio], ['ext-research', Search], ['ext-sandbox', CodeXml],
  ['ext-session-rules', ShieldCheck], ['ext-subagent', Bot], ['ext-tts', Volume2], ['ext-webchat', MessagesSquare],
  ['ext-workspace', FolderOpen], ['tool-help', CircleHelp], ['tool-ops', Terminal],
]);
const PIN_KEY = 'kenshio:installed-plugin-pins';
function readPins(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(PIN_KEY) ?? '[]');
    if (Array.isArray(raw)) return [...new Set(raw.filter((id): id is string => typeof id === 'string'))];
  } catch { /* Page-local pins still work without browser storage. */ }
  return [];
}

interface PackageListProps extends Pick<PluginsViewProps, 'showToast' | 'onRemoved'> {
  plugins: PluginModule[];
  version?: string;
  pages: ExtPageMeta[];
  onConfigure: (plugin: PluginModule) => void;
  onOpenExt: (name: string) => void;
  onInstall: (target?: PluginModule, operation?: PackageOperation) => void;
  onToggle: (plugin: PluginModule, enabled: boolean) => void;
  onReload: (plugin: PluginModule) => void;
  onHistory: (plugin: PluginModule) => void;
  locked: boolean;
  pendingId?: string;
  onRefresh: () => Promise<void>;
}

function StorageDetails({ plugin, onClose }: { plugin: PluginModule; onClose: () => void }) {
  const { label, storage } = pluginInfo(plugin);
  return <Modal open size="md" onClose={onClose} title={`${label} · 数据位置`} description="以下为默认部署路径，不会读取文件内容。文件按需创建，停用插件不会删除数据。"
    footer={<Button variant="outline" onClick={onClose}>关闭</Button>}>
    <dl className="space-y-4 text-[13px] leading-6 [overflow-wrap:anywhere]">
      <div><dt className="font-semibold">启停与配置</dt><dd><code>data/plugin-configs.json</code> → <code>{plugin.id}</code></dd></div>
      <div><dt className="font-semibold">运行数据</dt>
        {storage?.map(item => <dd key={item}><code>data/{item}</code></dd>)}
        {storage === undefined && <dd>独立插件自行选择存储位置。宿主提供 <code>data/plugin-data/{plugin.id}/</code>，实际位置请核对插件说明。</dd>}
        {storage?.length === 0 && <dd>该扩展没有单独的业务数据文件。</dd>}
      </div>
      <div><dt className="font-semibold">插件源码</dt><dd>{plugin.lifecycle?.kind === 'bundled'
        ? '官方随附，随版本更新，不单独替换或回滚。' : <code>plugins/{plugin.file}</code>}</dd></div>
      {plugin.lifecycle?.kind === 'package' && <div><dt className="font-semibold">安装来源</dt><dd>{plugin.lifecycle.source === 'zip' ? '本地 ZIP' : plugin.lifecycle.source || '未记录'}</dd></div>}
      <div className="text-[var(--coss-muted)]">{canSnapshot(plugin) && '源码快照不含运行数据。'}备份时请保存完整数据目录，运行中的数据库应使用一致性快照。不要公开配置文件或凭据。</div>
    </dl>
  </Modal>;
}

export function PackageList({ plugins, pages, version, onConfigure, onOpenExt, onInstall, onRefresh, onReload, onHistory, onToggle, onRemoved, showToast, locked, pendingId }: PackageListProps) {
  const [filter, setFilter] = React.useState<PackageFilter>('all');
  const [query, setQuery] = React.useState('');
  const [refreshing, setRefreshing] = React.useState(false);
  const [pins, setPins] = React.useState(readPins);
  const [storage, setStorage] = React.useState<PluginModule>();
  const [removal, setRemoval] = React.useState<PluginModule>();
  const blocked = locked || refreshing || Boolean(removal);
  const installed = plugins.filter(plugin => !plugin.isCore);
  const disabledCount = installed.filter(plugin => !plugin.enabled).length;
  const destinations = new Map<string, string>();
  for (const plugin of installed) {
    if (plugin.status !== 'running') continue;
    const page = pages.find(item => item.pluginName === plugin.name || item.pluginName === plugin.id);
    if (page) destinations.set(plugin.id, page.pluginName);
    else if (ABSORBED_BUILTIN_EXT_PLUGINS.has(plugin.id)) destinations.set(plugin.id, plugin.id);
    else if (['ext-qq-actions', 'ext-qq-sense'].includes(plugin.id) && pages.some(item => item.pluginName === 'ext-qq-notify')) {
      destinations.set(plugin.id, 'ext-qq-notify');
    }
  }
  const visible = filterPlugins(plugins, filter, query, new Set(destinations.keys()), pins);
  const failures = visible.filter(plugin => plugin.status === 'failed' && !plugin.isCore);
  const cards = visible.filter(plugin => plugin.status !== 'failed' && !plugin.isCore);
  function pin(id: string) {
    const next = pins.includes(id) ? pins.filter(value => value !== id) : [id, ...pins];
    setPins(next);
    try { localStorage.setItem(PIN_KEY, JSON.stringify(next)); } catch { /* Session only. */ }
  }
  const tabs: [PackageFilter, string][] = [['all', '已安装'], ['disabled', '已停用'], ['hasPage', '有页面']];
  if (filter === 'failed' || installed.some(plugin => plugin.status === 'failed')) tabs.push(['failed', '异常']);
  if (plugins.some(plugin => plugin.isCore)) tabs.push(['core', '核心服务']);
  const toggle = (plugin: PluginModule) => <Switch checked={plugin.enabled} disabled={blocked} className="plugin-switch"
    aria-label={`启用 ${moduleLabel(plugin)}`} onCheckedChange={enabled => onToggle(plugin, enabled)} />;
  const more = (plugin: PluginModule) => {
    const action = removalAction(plugin);
    const items: DropdownMenuItem[] = [
      { id: 'storage', label: '数据位置', icon: <Database className="size-4" />, onClick: () => setStorage(plugin) },
      { id: 'settings', label: '日志级别与设置', icon: <Settings2 className="size-4" />, onClick: () => onConfigure(plugin) },
    ];
    if (canSnapshot(plugin)) items.push({ id: 'history', label: '历史快照与回滚', icon: <History className="size-4" />, onClick: () => onHistory(plugin) });
    if (action === 'uninstall') {
      const stopFirst = plugin.enabled && plugin.status !== 'running';
      const guard = { disabled: stopFirst, badge: stopFirst ? '请先停用' : undefined };
      items.push({ separator: true },
        { id: 'reinstall', label: '重新安装', icon: <Download className="size-4" />, ...guard, onClick: () => onInstall(plugin, 'reinstall') },
        { id: 'change-source', label: '更换插件源', icon: <GitBranch className="size-4" />, ...guard, onClick: () => onInstall(plugin, 'change-source') });
    }
    if (action) items.push({ separator: true }, {
      id: action, label: action === 'uninstall' ? '删除插件' : '重置与清理', destructive: true,
      icon: action === 'uninstall' ? <Trash2 className="size-4" /> : <RotateCcw className="size-4" />, onClick: () => setRemoval(plugin),
    });
    return <DropdownMenu trigger={<button type="button" className="plugin-action" disabled={blocked} aria-label={`更多操作 ${moduleLabel(plugin)}`}><Ellipsis /></button>} items={items} />;
  };
  return <div className="plugin-library mx-auto max-w-6xl space-y-4 tabular-nums">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h1 className="text-xl font-semibold tracking-tight">插件管理</h1>
        <span className="text-[13px] text-[var(--coss-muted)]" aria-live="polite">{installed.length - disabledCount} / {installed.length} 个扩展已启用</span>
      </div>
      <div className="flex items-center gap-2">
        <Button variant="outline" size="sm" loading={refreshing} disabled={blocked} onClick={() => {
          setRefreshing(true); void onRefresh().finally(() => setRefreshing(false));
        }}>{!refreshing && <RefreshCw className="size-3.5" />}刷新</Button>
        <Button size="sm" disabled={blocked} onClick={() => onInstall()}><Plus className="size-4" />安装插件</Button>
      </div>
    </header>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="plugin-tabs" role="group" aria-label="筛选插件">
        {tabs.map(([value, label]) => <button key={value} type="button" aria-pressed={filter === value} onClick={() => setFilter(value)}>
          {label}{value === 'disabled' && ` ${disabledCount}`}
        </button>)}
      </div>
      <div className="relative w-full sm:w-72">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-[var(--coss-muted)]" />
        <Input inputSize="sm" type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder={filter === 'core' ? '搜索核心服务…' : '搜索插件、作者或用途…'} aria-label="搜索插件" className="pl-8" />
      </div>
    </div>
    {failures.length > 0 && <section aria-label="加载失败的插件" className="plugin-failures">
      <h2 className="mb-1 flex items-center gap-2 font-semibold"><CircleAlert className="size-5" />加载失败的插件（{failures.length}）</h2>
      <p>检查配置和依赖后可重载。独立安装的插件也可先停用，再从「更多操作」重新安装。停用不会删除数据。</p>
      {failures.map(plugin => <div className="plugin-failure" key={plugin.id}>
        <strong>{moduleLabel(plugin)}{plugin.lifecycle?.kind === 'bundled' && <span className="block text-xs font-normal">官方 · 随版本更新</span>}</strong><span className="break-all">{plugin.error || '加载失败，请查看日志'}</span>
        <div className="flex items-center gap-3">
          <Button size="xs" variant="outline" disabled={blocked || !plugin.enabled} onClick={() => onReload(plugin)}>重载</Button>
          <Button size="xs" variant="outline" disabled={blocked} onClick={() => onConfigure(plugin)}>配置</Button>{toggle(plugin)}{more(plugin)}
        </div>
      </div>)}
    </section>}
    {!visible.length && <EmptyState icon={<Blocks className="size-5" />} title={filter === 'disabled' && !query ? '没有已停用的插件' : '没有匹配的结果'} description="请调整筛选条件或搜索词。" />}
    {filter === 'core' && visible.length > 0 && <section aria-label="核心服务" className="divide-y divide-[var(--coss-border)]">
      <p className="pb-3 text-[13px] text-[var(--coss-muted)]">核心服务由主程序管理，不提供独立启停开关。可在此查看配置与日志级别。</p>
      {visible.map(plugin => <button type="button" className="flex w-full cursor-pointer items-center gap-3 py-3 text-left text-sm" key={plugin.id} disabled={blocked} onClick={() => onConfigure(plugin)}>
        <Server className="size-4 shrink-0" /><span className="min-w-0 flex-1 break-all">{moduleLabel(plugin)}<span className="ml-2 text-xs text-[var(--coss-muted)]">{plugin.id}</span></span>
        <Badge size="xs" variant={plugin.status === 'failed' ? 'destructive' : 'outline'}>{plugin.status === 'running' ? '运行中' : plugin.status === 'failed' ? '异常' : '未运行'}</Badge><ChevronRight className="size-4" />
      </button>)}
    </section>}
    {cards.length > 0 && <ul className="plugin-grid">
      {cards.map(plugin => {
        const { label, author, description, version: release, native } = pluginInfo(plugin, version);
        const Icon = native ? icons.get(plugin.id) ?? Blocks : Blocks;
        const pinned = pins.includes(plugin.id);
        const destination = destinations.get(plugin.id);
        const pending = pendingId === plugin.id;
        const pinTitle = `${pinned ? '取消置顶' : '置顶'} ${label}插件卡片`;
        return <li key={plugin.id} className="plugin-card" data-plugin-id={plugin.id} aria-busy={pending}>
          <div className="plugin-emblem" aria-hidden="true"><Icon strokeWidth={1.7} /></div>
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex min-w-0 items-start gap-1.5">
              <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5 pt-1">
                <h2 title={label} className="truncate text-base font-semibold">{label}</h2>
                {plugin.lifecycle?.kind === 'bundled' ? <span className="text-xs text-[var(--coss-brand-fg)]">官方 · 随版本更新</span>
                  : author && <span className="max-w-full truncate text-xs text-[var(--coss-muted)]">by {author}</span>}
              </div>
              <button type="button" className="plugin-action" title={pinTitle} aria-label={pinTitle} aria-pressed={pinned} onClick={() => pin(plugin.id)}>
                {pinned ? <PinOff /> : <Pin />}
              </button>
              <div className="flex h-8 shrink-0 items-center">{toggle(plugin)}</div>
            </div>
            <p className="plugin-description" title={description}>{description}</p>
            {plugin.lifecycle?.kind === 'bundled' && plugin.error && <p className="mb-2 text-xs leading-5 text-amber-700 [overflow-wrap:anywhere] dark:text-amber-300">{plugin.error}</p>}
            <div className="plugin-actions">
              <span className="mr-auto min-w-0 truncate text-xs text-[var(--coss-muted)]" title={plugin.id}>
                {pending ? '操作中…' : !plugin.enabled ? '已停用' : plugin.status !== 'running' ? '未运行' : release ? `${native ? '随仓 ' : ''}${release}` : plugin.id}
              </span>
              {canUpdate(plugin) && <Button variant="outline" size="xs" disabled={blocked} aria-label={`更新 ${plugin.id}`} onClick={() => onInstall(plugin)}>更新</Button>}
              {destination && <button type="button" className="plugin-action" title="打开页面" aria-label={`打开 ${label}`} disabled={blocked} onClick={() => onOpenExt(destination)}><Monitor /></button>}
              <button type="button" className="plugin-action" title={plugin.enabled ? '热重载' : '启用后可重载'} aria-label={`重载 ${label}`} disabled={blocked || !plugin.enabled} onClick={() => onReload(plugin)}>
                {pending ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              </button>
              <Button variant="secondary" size="xs" disabled={blocked} onClick={() => onConfigure(plugin)} aria-label={`配置 ${label}`}>配置</Button>
              {more(plugin)}
            </div>
          </div>
        </li>;
      })}
    </ul>}
    {storage && <StorageDetails plugin={storage} onClose={() => setStorage(undefined)} />}
    {removal && <RemovalDialog target={removal} showToast={showToast} onRefresh={onRefresh} onClose={() => setRemoval(undefined)}
      onRemoved={id => { if (pins.includes(id)) pin(id); onRemoved?.(id); }} />}
  </div>;
}
