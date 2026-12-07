import * as React from 'react';
import { AlertTriangle, Blocks, ChevronDown, ChevronRight, History, MoreHorizontal, RefreshCw, RotateCcw, Save, Search, Settings2 } from 'lucide-react';
import { Badge, Button, DropdownMenu, EmptyState, Input, Modal, SchemaForm, Select, Switch } from '../components/ui/coss';
import { api, configActivationFailure, errorCopy, savePluginConfig } from '../lib/utils';
import { validatePluginConfigDraft } from '../lib/config-validation';
import { wakePrefixExamples } from '../lib/wake-prefix';
import { isStandaloneExtensionPage, resolveExtensionIcon } from '../navigation';
import { CommandToolsPanel } from './CommandToolsPanel';
import { McpSkillsPanel } from './McpSkillsPanel';
import type { ExtPageMeta, ModelsPayload, PluginConfigSchema, PluginItem } from '../types';

export interface PluginsViewProps {
  plugins: PluginItem[];
  modelsData: ModelsPayload;
  extPages?: ExtPageMeta[];
  onReload: () => Promise<void>;
  onOpenExt: (pluginName: string) => void;
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
  subTab?: string;
}

export interface PluginSchemaFieldsProps {
  schema: PluginConfigSchema;
  value: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  modelsData: ModelsPayload;
  changedKeys?: string[];
}

export function PluginSchemaFields({ schema, value, onChange, modelsData, changedKeys = [] }: PluginSchemaFieldsProps) {
  return (
    <div className="space-y-3">
      {changedKeys.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-amber-200 px-3 py-2 dark:border-amber-900">
          <Badge variant="warning" size="xs">已改动 {changedKeys.length} 项</Badge>
          {changedKeys.map((key) => <Badge key={key} variant="outline" size="xs">{schema.fields[key]?.label ?? key}</Badge>)}
        </div>
      )}
      <SchemaForm schema={schema} value={value} onChange={onChange} modelsData={modelsData} />
    </div>
  );
}

export function PluginsView({
  plugins, modelsData, extPages = [], onReload, onOpenExt, showToast, subTab,
}: PluginsViewProps) {
  const standalonePages = React.useMemo(() => extPages.filter(isStandaloneExtensionPage), [extPages]);
  const standaloneOwners = React.useMemo(() => new Set(standalonePages.map((page) => page.pluginName)), [standalonePages]);
  const [filter, setFilter] = React.useState<'all' | 'failed' | 'hasPage'>('all');
  const [showSystemPlugins, setShowSystemPlugins] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [refreshing, setRefreshing] = React.useState(false);
  const [busyKey, setBusyKey] = React.useState<string | null>(null);
  const [configPlugin, setConfigPlugin] = React.useState<PluginItem | null>(null);
  const [configDraft, setConfigDraft] = React.useState<Record<string, unknown>>({});
  const [configSchema, setConfigSchema] = React.useState<PluginConfigSchema | undefined>(undefined);
  const [configLoading, setConfigLoading] = React.useState(false);
  const [configLoadError, setConfigLoadError] = React.useState('');
  const [configHidden, setConfigHidden] = React.useState(false);
  const [savingConfig, setSavingConfig] = React.useState(false);
  const configRequest = React.useRef(0);
  const [defaultLogLevel, setDefaultLogLevel] = React.useState('info');
  const [logLevels, setLogLevels] = React.useState<Record<string, string>>({});
  const [savingLogLevel, setSavingLogLevel] = React.useState(false);
  const [snapshotPlugin, setSnapshotPlugin] = React.useState<PluginItem | null>(null);
  const [snapshots, setSnapshots] = React.useState<string[]>([]);
  const [snapshotLoading, setSnapshotLoading] = React.useState(false);
  const [snapshotBusy, setSnapshotBusy] = React.useState(false);
  const [pendingRollback, setPendingRollback] = React.useState<string | null>(null);
  const snapshotRequest = React.useRef(0);

  const loadLogLevels = React.useCallback(async () => {
    try {
      const data = await api<{ defaultLevel?: string; levels?: Record<string, string> }>('GET', '/api/logs/levels');
      if (data.defaultLevel) setDefaultLogLevel(data.defaultLevel);
      setLogLevels(data.levels && typeof data.levels === 'object' ? data.levels : {});
    } catch {
      /* 日志级别接口不可用时保持默认 */
    }
  }, []);

  React.useEffect(() => {
    void loadLogLevels();
  }, [loadLogLevels]);

  const updatePluginLogLevel = async (pluginName: string, nextValue: string) => {
    setSavingLogLevel(true);
    try {
      const level = nextValue === '' ? null : nextValue;
      const res = await api<{ levels?: Record<string, string> }>('PUT', '/api/logs/levels', { plugin: pluginName, level });
      if (res.levels && typeof res.levels === 'object') setLogLevels(res.levels);
      else await loadLogLevels();
      showToast(level ? `已将 ${pluginName} 日志级别设为 ${level}（立即生效）` : `已将 ${pluginName} 日志级别恢复跟随全局`, 'success');
    } catch (error) {
      showToast(errorCopy('更新插件日志级别失败', '请稍后重试', error), 'error');
    } finally {
      setSavingLogLevel(false);
    }
  };

  const loadConfig = React.useCallback(async (plugin: PluginItem) => {
    const request = ++configRequest.current;
    setConfigDraft({});
    setConfigSchema(plugin.schema);
    setConfigHidden(Boolean(plugin.configHidden));
    setConfigLoadError('');
    setConfigLoading(true);
    try {
      const result = await api<{
        data?: unknown;
        schema?: PluginConfigSchema;
        configHidden?: boolean;
      }>('GET', `/api/configs/${encodeURIComponent(`plugin:${plugin.id}`)}`);
      if (request !== configRequest.current) return;
      setConfigSchema(result.schema);
      setConfigHidden(Boolean(result.configHidden));
      setConfigDraft(
        result.data && typeof result.data === 'object' && !Array.isArray(result.data)
          ? structuredClone(result.data as Record<string, unknown>)
          : {},
      );
    } catch (error) {
      if (request !== configRequest.current) return;
      setConfigLoadError(errorCopy('读取插件配置失败', '请点击重试，或先到插件页热重载后再试', error));
    } finally {
      if (request === configRequest.current) setConfigLoading(false);
    }
  }, []);

  const openConfig = React.useCallback((plugin: PluginItem) => {
    setConfigPlugin(plugin);
    setSavingConfig(false);
    void loadConfig(plugin);
    void loadLogLevels();
  }, [loadConfig, loadLogLevels]);

  const closeConfig = React.useCallback(() => {
    if (savingConfig) return;
    configRequest.current += 1;
    setConfigPlugin(null);
    setConfigDraft({});
    setConfigSchema(undefined);
    setConfigHidden(false);
    setConfigLoadError('');
    setConfigLoading(false);
  }, [savingConfig]);

  const configValidationError = React.useMemo(
    () => validatePluginConfigDraft(configSchema, configDraft),
    [configSchema, configDraft],
  );

  const failedPlugins = React.useMemo(() => plugins.filter((plugin) => plugin.status === 'failed'), [plugins]);

  const matchesQuery = React.useCallback((plugin: PluginItem) => {
    const search = query.trim().toLowerCase();
    return !search || [plugin.name, plugin.id, plugin.file ?? '', plugin.schema?.title ?? '']
      .some((value) => value.toLowerCase().includes(search));
  }, [query]);

  const userPlugins = React.useMemo(() => plugins.filter((plugin) => {
    if (plugin.isCore) return false;
    if (filter === 'failed' && plugin.status !== 'failed') return false;
    if (filter === 'hasPage' && !standaloneOwners.has(plugin.name)) return false;
    return matchesQuery(plugin);
  }), [plugins, filter, matchesQuery, standaloneOwners]);

  const systemPlugins = React.useMemo(() => plugins.filter((plugin) => {
    if (!plugin.isCore) return false;
    if (filter === 'failed' && plugin.status !== 'failed') return false;
    if (filter === 'hasPage' && !standaloneOwners.has(plugin.name)) return false;
    return matchesQuery(plugin);
  }), [plugins, filter, matchesQuery, standaloneOwners]);

  const totalSystemCount = React.useMemo(() => plugins.filter((plugin) => plugin.isCore).length, [plugins]);
  const hasFailedSystem = React.useMemo(() => plugins.some((plugin) => plugin.isCore && plugin.status === 'failed'), [plugins]);
  const systemExpanded = showSystemPlugins || hasFailedSystem || (query.trim().length > 0 && systemPlugins.length > 0);

  const refresh = async () => {
    setRefreshing(true);
    try { await onReload(); }
    catch (error) { showToast(errorCopy('刷新插件失败', '请稍后重试', error), 'error'); }
    finally { setRefreshing(false); }
  };

  const operate = async (plugin: PluginItem, action: 'toggle' | 'reload', enabled?: boolean) => {
    const target = plugin.file || plugin.id;
    setBusyKey(target);
    try {
      await api('POST', `/api/plugins/${encodeURIComponent(target)}/${action}`, action === 'toggle' ? { enabled } : undefined);
      await onReload();
      showToast(action === 'reload' ? '插件已热重载' : enabled ? '插件已启用' : '插件已停用', 'success');
    } catch (error) {
      showToast(errorCopy('插件操作失败', '请查看实时日志并重试', error), 'error');
      await onReload();
    } finally { setBusyKey(null); }
  };

  const runAction = async (plugin: PluginItem, action: { id: string; label: string }) => {
    setBusyKey(plugin.file || plugin.id);
    try {
      const result = await api<{ message?: string }>('POST', `/api/plugins/${encodeURIComponent(plugin.name)}/actions/${encodeURIComponent(action.id)}`);
      showToast(result.message || `已执行 ${action.label}`, 'success');
    } catch (error) { showToast(errorCopy('执行操作失败', '请查看实时日志', error), 'error'); }
    finally { setBusyKey(null); }
  };

  const saveConfig = async () => {
    if (!configPlugin || !configSchema || configLoading || configLoadError || configHidden || savingConfig) return;
    if (configValidationError) {
      showToast(`配置未保存，请修正字段类型后重试：${configValidationError}`, 'error');
      return;
    }
    const request = configRequest.current;
    const target = configPlugin.file || configPlugin.id;
    const draft = structuredClone(configDraft);
    setSavingConfig(true);
    try {
      const result = await savePluginConfig('POST', `/api/plugins/${encodeURIComponent(target)}/config`, { config: draft });
      if (request !== configRequest.current) return;
      let refreshFailed = false;
      try {
        await onReload();
      } catch {
        refreshFailed = true;
      }
      if (request !== configRequest.current) return;
      configRequest.current += 1;
      setConfigPlugin(null);
      setConfigDraft({});
      setConfigSchema(undefined);
      setConfigHidden(false);
      setConfigLoadError('');
      setConfigLoading(false);
      setSavingConfig(false);
      if (result.activationFailed) showToast(configActivationFailure(result), 'error');
      else if (refreshFailed) showToast('配置已保存，但控制台刷新失败。请刷新页面确认运行状态。', 'error');
      else showToast(result.requiresRestart ? '核心配置已保存，重启后生效' : '配置已保存并热重载生效', 'success');
    } catch (error) {
      if (request !== configRequest.current) return;
      showToast(errorCopy('保存配置失败', '请检查填写项后重试', error), 'error');
    } finally {
      if (request === configRequest.current) setSavingConfig(false);
    }
  };

  const openSnapshots = async (plugin: PluginItem) => {
    const request = ++snapshotRequest.current;
    setSnapshotPlugin(plugin);
    setSnapshots([]);
    setSnapshotLoading(true);
    try {
      const result = await api<{ snapshots: string[] }>('GET', `/api/plugins/${encodeURIComponent(plugin.file || plugin.id)}/snapshots`);
      if (snapshotRequest.current === request) setSnapshots(result.snapshots);
    } catch (error) { showToast(errorCopy('读取快照失败', '请稍后重试', error), 'error'); }
    finally { if (snapshotRequest.current === request) setSnapshotLoading(false); }
  };

  const createSnapshot = async () => {
    if (!snapshotPlugin) return;
    setSnapshotBusy(true);
    try {
      const result = await api<{ snapshots: string[] }>('POST', `/api/plugins/${encodeURIComponent(snapshotPlugin.file || snapshotPlugin.id)}/snapshot`);
      setSnapshots(result.snapshots);
      showToast('已创建本地源码快照', 'success');
    } catch (error) { showToast(errorCopy('创建快照失败', '请稍后重试', error), 'error'); }
    finally { setSnapshotBusy(false); }
  };

  const rollback = async () => {
    if (!snapshotPlugin || !pendingRollback) return;
    setSnapshotBusy(true);
    try {
      await api('POST', `/api/plugins/${encodeURIComponent(snapshotPlugin.file || snapshotPlugin.id)}/rollback`, { ts: pendingRollback });
      setPendingRollback(null);
      await onReload();
      showToast('已回滚并热重载插件', 'success');
    } catch (error) { showToast(errorCopy('回滚失败', '请检查日志与本地插件文件', error), 'error'); }
    finally { setSnapshotBusy(false); }
  };

  if (subTab === 'commands') {
    const pipeline = plugins.find((plugin) => plugin.name === 'pipeline' || plugin.id === 'pipeline');
    const { commandPrefix } = wakePrefixExamples(pipeline?.config);
    return <CommandToolsPanel commandPrefix={commandPrefix} showToast={showToast} />;
  }
  if (subTab === 'skills') return <McpSkillsPanel section="skills" showToast={showToast} />;
  if (subTab === 'mcp' || subTab === 'mcp-skills') return <McpSkillsPanel section="mcp" showToast={showToast} />;

  const renderPluginRow = (plugin: PluginItem) => {
    const target = plugin.file || plugin.id;
    const busy = busyKey === target;
    const statusVariant = plugin.status === 'running' ? 'success' : plugin.status === 'failed' ? 'destructive' : 'outline';
    const statusLabel = plugin.status === 'running' ? '运行中' : plugin.status === 'failed' ? '加载失败' : '已停用';
    return (
      <div key={target} className="border-b border-[var(--coss-border)] py-3.5 last:border-b-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[14px] font-medium text-[var(--coss-text)]">{plugin.schema?.title || plugin.name}</span>
              <Badge variant={statusVariant} size="xs">{statusLabel}</Badge>
              <Badge variant="outline" size="xs">{plugin.isCore ? '系统内置' : '本地'}</Badge>
            </div>
            <p className="mt-1 truncate font-mono text-[12px] text-[var(--coss-muted)]">{plugin.file || plugin.id}</p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {standaloneOwners.has(plugin.name) && (
              <Button variant="secondary" size="xs" onClick={() => onOpenExt(plugin.name)}>
                打开页面
                <ChevronRight className="size-3" />
              </Button>
            )}
            <Button variant="ghost" size="xs" disabled={busy} onClick={() => openConfig(plugin)}>
              <Settings2 className="size-3.5" />
              {plugin.schema ? '参数配置' : '日志级别'}
            </Button>
            {plugin.actions?.map((action) => (
              <Button key={action.id} variant="outline" size="xs" disabled={busy} onClick={() => void runAction(plugin, action)}>
                {action.label}
              </Button>
            ))}
            {!plugin.isCore && (
              <>
                <DropdownMenu
                  align="end"
                  trigger={
                    <Button variant="ghost" size="icon" className="size-8" disabled={busy} aria-label={`${plugin.name} 更多操作`} title="更多操作">
                      <MoreHorizontal className="size-4" />
                    </Button>
                  }
                  items={[
                    {
                      id: 'reload',
                      label: '热重载插件',
                      icon: <RefreshCw className="size-3.5" />,
                      disabled: busy || !plugin.enabled,
                      onClick: () => void operate(plugin, 'reload'),
                    },
                    {
                      id: 'snapshots',
                      label: '历史快照与回滚',
                      icon: <History className="size-3.5" />,
                      disabled: busy,
                      onClick: () => void openSnapshots(plugin),
                    },
                  ]}
                />
                <Switch checked={plugin.enabled} disabled={busy} onCheckedChange={(enabled) => void operate(plugin, 'toggle', enabled)} aria-label={`启用 ${plugin.name}`} />
              </>
            )}
          </div>
        </div>
        {plugin.error && (
          <p className="mt-2 flex items-start gap-2 break-all rounded-lg bg-rose-500/10 px-2.5 py-1.5 text-[12px] text-rose-700 dark:text-rose-300">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            {plugin.error}
          </p>
        )}
      </div>
    );
  };

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[20px] font-semibold tracking-[-0.02em] text-[var(--coss-text)]">已安装插件</h1>
          <p className="mt-1 text-[13px] text-[var(--coss-muted)]">管理本地 plugins/ 目录中的业务插件；系统内置模块默认收起在底部。</p>
        </div>
        <Button variant="outline" size="sm" loading={refreshing} onClick={() => void refresh()}>
          <RefreshCw className="size-3.5" />
          刷新
        </Button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-[var(--coss-border)] bg-[var(--coss-surface-subtle)] p-1">
          {([
            ['all', '全部业务'], ['failed', '异常'], ['hasPage', '含独立页'],
          ] as const).map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
              className={
                filter === value
                  ? 'cursor-pointer rounded-lg bg-[var(--coss-surface)] px-3 py-1.5 text-[13px] font-medium text-[var(--coss-brand-fg)] shadow-[var(--coss-shadow-xs)] transition-colors'
                  : 'cursor-pointer rounded-lg px-3 py-1.5 text-[13px] font-medium text-[var(--coss-muted)] hover:text-[var(--coss-text)] transition-colors'
              }
            >
              {label}
            </button>
          ))}
        </div>
        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-[var(--coss-muted)]" />
          <Input inputSize="sm" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索插件名称或文件名" aria-label="搜索插件" className="pl-8" />
        </div>
      </div>
      {failedPlugins.length > 0 && (
        <section className="rounded-[14px] border border-rose-500/30 bg-rose-50/85 px-4 py-3.5 dark:border-rose-400/25 dark:bg-rose-950/35">
          <div className="flex items-center gap-2 text-[13px] font-semibold text-rose-900 dark:text-rose-200">
            <AlertTriangle className="size-4 shrink-0 text-rose-600 dark:text-rose-400" />
            <span>加载失败插件（{failedPlugins.length}）</span>
          </div>
          <div className="mt-2.5 divide-y divide-rose-200/70 dark:divide-rose-900/50">
            {failedPlugins.map((plugin) => {
              const target = plugin.file || plugin.id;
              return (
                <div key={target} className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-[13px] font-medium text-rose-950 dark:text-rose-100">
                      <span>{plugin.schema?.title || plugin.name}</span>
                      <span className="font-mono text-[12px] text-rose-700/80 dark:text-rose-300/80">{target}</span>
                    </div>
                    {plugin.error && <p className="mt-0.5 break-all text-[12px] text-rose-800 dark:text-rose-300">{plugin.error}</p>}
                  </div>
                  {!plugin.isCore && (
                    <Button variant="outline" size="xs" disabled={busyKey === target} onClick={() => void operate(plugin, 'reload')}>
                      <RefreshCw className="size-3.5" />
                      重载
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}
      {standalonePages.length > 0 && (
        <section className="rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-4 shadow-[var(--coss-shadow-xs)]">
          <div className="mb-2.5 flex items-center justify-between">
            <h2 className="kenshio-section-title">独立扩展页快捷入口</h2>
            <span className="text-[12px] text-[var(--coss-muted)]">{standalonePages.length} 个页面</span>
          </div>
          <div className="flex flex-wrap gap-2">
            {standalonePages.map((page) => {
              const Icon = resolveExtensionIcon({ ...page, url: '' });
              const owner = plugins.find((plugin) => plugin.name === page.pluginName || plugin.id === page.pluginName);
              const disabled = owner?.status !== 'running';
              return (
                <button
                  key={page.pluginName}
                  type="button"
                  disabled={disabled}
                  onClick={() => onOpenExt(page.pluginName)}
                  className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-[var(--coss-border)] bg-[var(--coss-surface-subtle)] px-3 py-1.5 text-[13px] font-medium text-[var(--coss-text)] transition-colors hover:border-[var(--coss-brand-border)] hover:bg-[var(--coss-brand-soft)] hover:text-[var(--coss-brand-fg)] disabled:pointer-events-none disabled:opacity-45"
                >
                  <Icon className="size-3.5 text-[var(--coss-brand-fg)]" />
                  <span>{page.title}</span>
                  <ChevronRight className="size-3.5 opacity-60" />
                </button>
              );
            })}
          </div>
        </section>
      )}
      {userPlugins.length === 0 ? (
        <EmptyState icon={<Blocks className="size-5" />} title="没有匹配的业务插件" description="调整筛选或搜索词；新增插件请放入本地 plugins/ 目录后刷新。" />
      ) : (
        <section className="rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] px-4 shadow-[var(--coss-shadow-xs)]">
          {userPlugins.map(renderPluginRow)}
        </section>
      )}
      {totalSystemCount > 0 && (
        <section className="rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] shadow-[var(--coss-shadow-xs)]">
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
            <button
              type="button"
              onClick={() => setShowSystemPlugins((prev) => !prev)}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
              aria-expanded={systemExpanded}
            >
              {systemExpanded ? <ChevronDown className="size-4 shrink-0 text-[var(--coss-muted)]" /> : <ChevronRight className="size-4 shrink-0 text-[var(--coss-muted)]" />}
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-[13.5px] font-semibold text-[var(--coss-text)]">系统插件</span>
                  <span className="font-mono text-[12px] text-[var(--coss-muted)]">
                    {systemPlugins.length === totalSystemCount ? `${totalSystemCount}` : `${systemPlugins.length} / ${totalSystemCount}`}
                  </span>
                </div>
                <p className="mt-0.5 text-[12px] text-[var(--coss-muted)]">
                  内核常驻内置模块（不可停用，可调整参数配置与日志级别）
                </p>
              </div>
            </button>
            <div className="flex items-center gap-2">
              <span className="text-[12px] text-[var(--coss-muted)]">{systemExpanded ? '已展开' : '已收起'}</span>
              <Switch
                checked={systemExpanded}
                onCheckedChange={(checked) => setShowSystemPlugins(checked)}
                aria-label="显示系统插件"
              />
            </div>
          </div>
          {systemExpanded && (
            <div className="border-t border-[var(--coss-border)] px-4">
              {systemPlugins.length === 0 ? (
                <p className="py-4 text-[13px] text-[var(--coss-muted)]">当前筛选条件下无匹配的系统插件。</p>
              ) : (
                systemPlugins.map(renderPluginRow)
              )}
            </div>
          )}
        </section>
      )}
      <Modal open={Boolean(configPlugin)} onClose={closeConfig} preventClose={savingConfig} size="lg"
        title={`${configSchema?.title || configPlugin?.name || ''} · ${configSchema ? '参数配置' : '日志设置'}`}
        description={configSchema ? (configPlugin?.isCore ? '核心配置保存后需重启生效；日志级别修改立即生效' : '参数保存后自动热重载；日志级别修改立即生效') : '单插件日志级别修改后立即生效，无需重启'}
        footer={
          configSchema ? (
            <><Button variant="outline" size="sm" disabled={savingConfig} onClick={closeConfig}>取消</Button><Button size="sm" loading={savingConfig} disabled={savingConfig || configLoading || Boolean(configLoadError) || configHidden || Boolean(configValidationError)} onClick={() => void saveConfig()}><Save className="size-3.5" />保存并应用</Button></>
          ) : (
            <Button variant="outline" size="sm" onClick={closeConfig}>关闭</Button>
          )
        }>
        {configPlugin && (
          <div className="space-y-4">
            <div className="flex flex-col gap-2 border-b border-black/[0.07] pb-3.5 sm:flex-row sm:items-center sm:justify-between dark:border-white/[0.08]">
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-zinc-900 dark:text-zinc-100">日志级别</div>
                <p className="mt-0.5 text-[12px] text-zinc-500 dark:text-zinc-400">仅影响该插件的日志输出，立即生效，无需重启</p>
              </div>
              <Select
                selectSize="sm"
                wrapperClassName="w-full sm:w-44"
                disabled={savingLogLevel}
                value={logLevels[configPlugin.name] ?? ''}
                onChange={(event) => void updatePluginLogLevel(configPlugin.name, event.target.value)}
                aria-label="插件日志级别"
              >
                <option value="">跟随全局（{defaultLogLevel}）</option>
                <option value="debug">debug</option>
                <option value="info">info</option>
                <option value="warn">warn</option>
                <option value="error">error</option>
              </Select>
            </div>
            {configLoading ? (
              <p className="py-5 text-center text-[13px] text-zinc-500">正在读取插件配置…</p>
            ) : configLoadError ? (
              <div className="flex flex-col items-start gap-2 rounded-xl border border-red-200 bg-red-50/70 px-3.5 py-3 dark:border-red-900/60 dark:bg-red-950/30">
                <p className="text-[13px] text-red-700 dark:text-red-300">{configLoadError}</p>
                <Button variant="outline" size="xs" onClick={() => void loadConfig(configPlugin)}>
                  <RefreshCw className="size-3.5" />重试读取
                </Button>
              </div>
            ) : (
              <>
                {configHidden && <p className="text-[13px] text-amber-600">缺少可信配置字段记录，配置已隐藏。请先启用并成功加载插件。</p>}
                {configSchema && <PluginSchemaFields schema={configSchema} value={configDraft} onChange={setConfigDraft} modelsData={modelsData} />}
                {configValidationError && <p className="text-[12px] text-red-600 dark:text-red-400">{configValidationError}</p>}
              </>
            )}
          </div>
        )}
      </Modal>
      <Modal open={Boolean(snapshotPlugin)} onClose={() => { if (!snapshotBusy) { snapshotRequest.current++; setSnapshotPlugin(null); } }} preventClose={snapshotBusy}
        title={`${snapshotPlugin?.name || ''} · 历史快照与回滚`} size="md">
        <div className="space-y-3">
          <Button size="xs" loading={snapshotBusy} disabled={snapshotLoading} onClick={() => void createSnapshot()}><History className="size-3.5" />立即创建快照</Button>
          {snapshotLoading ? <p className="text-[13px] text-zinc-500">正在读取快照…</p> : snapshots.length === 0 ? <p className="text-[13px] text-zinc-500">暂无快照，可备份当前本地插件源码。</p> : snapshots.map((timestamp) => (
            <div key={timestamp} className="flex items-center justify-between gap-2"><span className="font-mono text-[12px]">{timestamp}</span><Button variant="outline" size="xs" disabled={snapshotBusy} onClick={() => setPendingRollback(timestamp)}><RotateCcw className="size-3" />回滚</Button></div>
          ))}
        </div>
      </Modal>
      <Modal open={Boolean(pendingRollback)} onClose={() => !snapshotBusy && setPendingRollback(null)} preventClose={snapshotBusy} title="确认回滚插件？"
        description={`恢复至 ${pendingRollback ?? ''} 并立即热重载。`}
        footer={<><Button variant="outline" size="xs" disabled={snapshotBusy} onClick={() => setPendingRollback(null)}>取消</Button><Button variant="destructive" size="xs" loading={snapshotBusy} onClick={() => void rollback()}>确认回滚</Button></>}>
        <p className="text-[13px] text-zinc-500">当前本地源码将被快照覆盖。</p>
      </Modal>
    </div>
  );
}
