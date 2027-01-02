import * as React from 'react';
import { AlertTriangle, ChevronRight, History, RefreshCw, RotateCcw, Save } from 'lucide-react';
import { Badge, Button, Modal, SchemaForm, Select, Switch } from '../components/ui/coss';
import { canSnapshot, changedFields, moduleLabel, type PluginModule } from './plugin-packages/packages';
import { PackageList } from './plugin-packages/PackageList';
import { InstallPluginDialog } from './plugin-packages/InstallPluginDialog';
import type { PackageOperation } from './plugin-packages/installation';
import { api, configActivationFailure, errorCopy, savePluginConfig } from '../lib/utils';
import { validatePluginConfigDraft } from '../lib/config-validation';
import { wakePrefixExamples } from '../lib/wake-prefix';
import { isStandaloneExtensionPage } from '../navigation';
import { CommandToolsPanel } from './CommandToolsPanel';
import { McpSkillsPanel } from './McpSkillsPanel';
import type { ExtPageMeta, ModelsPayload, PluginConfigSchema, PluginItem } from '../types';

export interface PluginsViewProps {
  plugins: PluginModule[];
  openWebchatSettings?: boolean;
  onWebchatSettingsOpened?: () => void;
  version?: string;
  modelsData: ModelsPayload;
  extPages?: ExtPageMeta[];
  onReload: () => Promise<void>;
  onOpenExt: (pluginName: string) => void;
  onRemoved?: (id: string) => void;
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
  subTab?: string;
}

export interface PluginSchemaFieldsProps {
  schema: PluginConfigSchema;
  value: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  onInvalidJson?: (invalid: boolean) => void;
  modelsData: ModelsPayload;
  changedKeys?: string[];
}

export function PluginSchemaFields({ schema, value, onChange, onInvalidJson, modelsData, changedKeys = [] }: PluginSchemaFieldsProps) {
  return (
    <div className="space-y-3">
      {changedKeys.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-amber-200 px-3 py-2 dark:border-amber-900">
          <Badge variant="warning" size="xs">已改动 {changedKeys.length} 项</Badge>
          {changedKeys.map((key) => <Badge key={key} variant="outline" size="xs">{schema.fields[key]?.label ?? key}</Badge>)}
        </div>
      )}
      <SchemaForm schema={schema} value={value} onChange={onChange} onInvalidJson={onInvalidJson} modelsData={modelsData} />
    </div>
  );
}

export function PluginsView({
  plugins, version, modelsData, extPages = [], onReload, onOpenExt, onRemoved, showToast, subTab,
  openWebchatSettings, onWebchatSettingsOpened,
}: PluginsViewProps) {
  const standalonePages = React.useMemo(() => extPages.filter(isStandaloneExtensionPage), [extPages]);
  const [install, setInstall] = React.useState<{ target?: PluginModule; operation?: PackageOperation }>();
  const [pendingId, setPendingId] = React.useState<string>();
  const [busy, setBusy] = React.useState(false);
  // 只记录目标标识，刷新后开关、状态、错误与操作均取自最新清单。
  const [selectedTarget, setConfigPlugin] = React.useState<string | null>(null);
  const configPlugin = plugins.find((plugin) => (plugin.file || plugin.id) === selectedTarget);
  const currentPage = standalonePages.find((page) => page.pluginName === configPlugin?.name || page.pluginName === configPlugin?.id);
  const [originalConfig, setOriginalConfig] = React.useState<Record<string, unknown>>({});
  const [configDraft, setConfigDraft] = React.useState<Record<string, unknown>>({});
  const [invalidJson, setInvalidJson] = React.useState(false);
  const [formRevision, resetForm] = React.useReducer((revision: number) => revision + 1, 0);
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

  const [logState, setLogState] = React.useState<'loading' | 'ready' | 'failed'>('loading');
  const logRequest = React.useRef(0);
  const loadLogLevels = React.useCallback(async () => {
    const request = ++logRequest.current;
    setLogState('loading');
    try {
      const data = await api<{ defaultLevel?: string; levels?: Record<string, string> }>('GET', '/api/logs/levels');
      if (request !== logRequest.current) return;
      if (data.defaultLevel) setDefaultLogLevel(data.defaultLevel);
      setLogLevels(data.levels && typeof data.levels === 'object' ? data.levels : {});
      setLogState('ready');
    } catch {
      if (request === logRequest.current) setLogState('failed');
    }
  }, []);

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
    setInvalidJson(false);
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
      if (!result.data || typeof result.data !== 'object' || Array.isArray(result.data)) {
        throw new Error('配置内容格式不正确');
      }
      const data = result.configHidden ? {} : result.data as Record<string, unknown>;
      setConfigSchema(result.schema);
      setConfigHidden(Boolean(result.configHidden));
      setOriginalConfig(data);
      setConfigDraft(structuredClone(data));
    } catch (error) {
      if (request !== configRequest.current) return;
      setConfigLoadError(errorCopy('读取插件配置失败', '请点击重试，或先到插件页热重载后再试', error));
    } finally {
      if (request === configRequest.current) setConfigLoading(false);
    }
  }, []);

  const changedKeys = changedFields(configSchema, originalConfig, configDraft);
  const dirty = Boolean(configPlugin) && !configLoading && !configLoadError && (invalidJson || changedKeys.length > 0);
  const locked = savingConfig || savingLogLevel || busy || snapshotBusy;
  const openConfig = (plugin: PluginItem) => {
    if (locked || dirty) return;
    setConfigPlugin(plugin.file || plugin.id);
    void loadConfig(plugin);
    if (!configPlugin) void loadLogLevels();
  };

  const opened = React.useRef(false);
  React.useEffect(() => {
    if (!openWebchatSettings || opened.current || !plugins.length || locked || dirty) return;
    opened.current = true;
    onWebchatSettingsOpened?.();
    const target = plugins.find(plugin => plugin.id === 'ext-webchat') ?? plugins.find(plugin => plugin.id === 'suite-conversation');
    if (target) openConfig(target);
    else showToast('未找到网页聊天，请检查已安装的插件。', 'info');
  }, [openWebchatSettings, plugins, locked, dirty, onWebchatSettingsOpened]);

  const closeConfig = () => {
    if (locked || dirty) return;
    configRequest.current += 1;
    setConfigPlugin(null);
    setConfigDraft({});
    setOriginalConfig({});
    setConfigSchema(undefined);
    setConfigHidden(false);
    setConfigLoadError('');
    setConfigLoading(false);
  };

  const configValidationError = React.useMemo(
    () => validatePluginConfigDraft(configSchema, configDraft),
    [configSchema, configDraft],
  );

  const refresh = async () => {
    try { await onReload(); }
    catch (error) { showToast(errorCopy('刷新插件失败', '请稍后重试', error), 'error'); }
  };

  const operate = async (plugin: PluginItem, action: 'toggle' | 'reload', enabled?: boolean) => {
    if (locked || dirty || plugin.isCore || (action === 'reload' && !plugin.enabled)) return;
    if (action === 'toggle' && (typeof enabled !== 'boolean' || enabled === plugin.enabled)) return;
    const target = plugin.file || plugin.id;
    setBusy(true);
    setPendingId(plugin.id);
    try {
      await api('POST', `/api/plugins/${encodeURIComponent(target)}/${action}`, action === 'toggle' ? { enabled } : undefined);
      showToast(action === 'reload' ? '插件已热重载' : enabled ? '插件已启用' : '插件已停用', 'success');
    } catch (error) {
      showToast(errorCopy('插件操作失败', '请查看实时日志并重试', error), 'error');
    } finally {
      await refresh();
      if (selectedTarget === target) await loadConfig(plugin);
      setPendingId(undefined);
      setBusy(false);
    }
  };

  const runAction = async (plugin: PluginItem, action: { id: string; label: string }) => {
    if (locked || dirty || plugin.status !== 'running') return;
    setBusy(true);
    try {
      const result = await api<{ message?: string }>('POST', `/api/plugins/${encodeURIComponent(plugin.name)}/actions/${encodeURIComponent(action.id)}`);
      showToast(result.message || `已执行 ${action.label}`, 'success');
    } catch (error) { showToast(errorCopy('执行操作失败', '请查看实时日志', error), 'error'); }
    finally { setBusy(false); }
  };

  const saveConfig = async () => {
    if (!configPlugin || !configSchema || !dirty || invalidJson || configLoading || configLoadError || configHidden || locked) return;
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
      setSavingConfig(false);
      if (result.activationFailed) {
        showToast(configActivationFailure(result), 'error');
        return;
      }
      configRequest.current += 1;
      setConfigPlugin(null);
      setConfigDraft({});
      setOriginalConfig({});
      setConfigSchema(undefined);
      if (refreshFailed) showToast('配置已保存，但控制台刷新失败。请刷新页面确认运行状态。', 'error');
      else if (result.requiresRestart) showToast('配置已保存，重启后生效', 'success');
      else showToast(configPlugin.enabled ? '配置已保存并应用' : '配置已保存，启用后生效', 'success');
    } catch (error) {
      if (request !== configRequest.current) return;
      showToast(errorCopy('保存配置失败', '请检查填写项后重试', error), 'error');
    } finally {
      if (request === configRequest.current) setSavingConfig(false);
    }
  };

  const openSnapshots = async (plugin: PluginModule) => {
    if (!canSnapshot(plugin)) return;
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
      setSnapshotPlugin(null);
      showToast('已回滚插件', 'success');
    } catch (error) { showToast(errorCopy('回滚失败', '请检查日志与本地插件文件', error), 'error'); }
    finally {
      await refresh();
      if (configPlugin?.id === snapshotPlugin.id) await loadConfig(snapshotPlugin);
      setSnapshotBusy(false);
    }
  };

  if (subTab === 'commands') {
    const pipeline = plugins.find((plugin) => plugin.name === 'pipeline' || plugin.id === 'pipeline');
    const { commandPrefix } = wakePrefixExamples(pipeline?.config);
    return <CommandToolsPanel commandPrefix={commandPrefix} showToast={showToast} />;
  }
  if (subTab === 'skills') return <McpSkillsPanel section="skills" showToast={showToast} />;
  if (subTab === 'mcp') return <McpSkillsPanel section="mcp" showToast={showToast} />;

  const canEdit = configSchema && Object.keys(configSchema.fields).length > 0;
  const permissions = configPlugin?.manifest?.permissions;
  return (
    <>
      <PackageList plugins={plugins} version={version} pages={standalonePages} onConfigure={openConfig} onOpenExt={onOpenExt}
        onHistory={plugin => void openSnapshots(plugin)} onReload={plugin => void operate(plugin, 'reload')}
        locked={locked || dirty || Boolean(install)} pendingId={pendingId} onToggle={(plugin, enabled) => void operate(plugin, 'toggle', enabled)}
        onInstall={(target, operation) => setInstall({ target, operation })} onRefresh={refresh} onRemoved={onRemoved} showToast={showToast} />
      {install && <InstallPluginDialog {...install} onClose={() => setInstall(undefined)} onReload={onReload} showToast={showToast} />}
      <Modal open={Boolean(configPlugin)} onClose={closeConfig} preventClose={locked || dirty} size="lg"
        title={configPlugin?.isCore ? '核心服务设置' : '插件配置'}
        description={configPlugin?.isCore ? '查看服务状态、配置与日志级别。' : '启停与日志级别立即生效，保存配置只影响当前插件。'}
        bodyClassName="flex min-h-0 flex-col overflow-hidden p-0 sm:flex-row"
        footer={
          <>
            {dirty && <span className="mr-auto hidden text-xs text-[var(--coss-muted)] sm:block">请先保存或放弃修改</span>}
            {dirty ? (
              <Button variant="outline" disabled={locked} onClick={() => {
                setConfigDraft(structuredClone(originalConfig));
                setInvalidJson(false);
                resetForm();
              }}>放弃修改</Button>
            ) : (
              <Button variant="outline" disabled={locked} onClick={closeConfig}>关闭</Button>
            )}
            {canEdit && <Button loading={savingConfig}
              disabled={locked || !dirty || invalidJson || configLoading || Boolean(configLoadError) || configHidden || Boolean(configValidationError)}
              onClick={() => void saveConfig()}><Save className="size-3.5" />保存配置</Button>}
          </>
        }>
        {configPlugin && (
          <>
            <div key={selectedTarget} className="min-w-0 flex-1 space-y-4 overflow-y-auto px-5 py-4" inert={locked}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="break-all text-sm font-semibold">{moduleLabel(configPlugin)}</h3>
                    {configPlugin.lifecycle?.kind === 'bundled' && <Badge size="xs">官方 · 随版本更新</Badge>}
                    <Badge size="xs" variant={configPlugin.status === 'running' ? 'success' : configPlugin.status === 'failed' ? 'destructive' : 'outline'}>
                      {configPlugin.status === 'running' ? '运行中' : configPlugin.status === 'failed' ? '加载失败' : configPlugin.enabled ? '未运行' : '已停用'}
                    </Badge>
                  </div>
                  <p className="mt-1 font-mono text-xs break-all text-[var(--coss-muted)]">{configPlugin.file || configPlugin.id}</p>
                </div>
                {!configPlugin.isCore && (
                  <div className="flex items-center gap-2 text-[13px]">
                    <span aria-live="polite">{busy ? '操作中…' : '启用插件'}</span>
                    <Switch checked={configPlugin.enabled} disabled={locked || dirty} aria-label={`启用 ${configPlugin.name}`}
                      onCheckedChange={(enabled) => void operate(configPlugin, 'toggle', enabled)} />
                  </div>
                )}
              </div>
              {Array.isArray(permissions) && (
                <p className="text-xs leading-5 break-all text-[var(--coss-muted)]">
                  声明权限：{permissions.length ? permissions.join('、') : '未声明'}。权限由作者自报，启用后插件拥有进程的全部权限。
                </p>
              )}
              {configPlugin.error && (
                <p role="alert" className="flex items-start gap-2 rounded-lg bg-rose-500/10 px-3 py-2 text-[13px] break-all text-rose-700 dark:text-rose-300">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0" />{configPlugin.error}
                </p>
              )}
              {(!configPlugin.isCore || currentPage || Boolean(configPlugin.actions?.length)) && (
                <div className="flex flex-wrap gap-2">
                  {currentPage && <Button variant="secondary" size="xs" disabled={dirty || configPlugin.status !== 'running'} onClick={() => onOpenExt(currentPage.pluginName)}>
                    {currentPage.title}<ChevronRight className="size-3" />
                  </Button>}
                  {configPlugin.actions?.map((action) => (
                    <Button key={action.id} variant="outline" size="xs" disabled={dirty || configPlugin.status !== 'running'} onClick={() => void runAction(configPlugin, action)}>
                      {action.label}
                    </Button>
                  ))}
                  {!configPlugin.isCore && (
                    <>
                      <Button variant="outline" size="xs" disabled={locked || dirty || !configPlugin.enabled} onClick={() => void operate(configPlugin, 'reload')}>
                        <RefreshCw className="size-3.5" />热重载
                      </Button>
                      {canSnapshot(configPlugin) && <Button variant="outline" size="xs" disabled={locked || dirty} onClick={() => void openSnapshots(configPlugin)}>
                        <History className="size-3.5" />历史快照与回滚
                      </Button>}
                    </>
                  )}
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2 border-y border-[var(--coss-border)] py-3">
                <span className="text-[13px] font-medium">日志级别</span>
                {logState === 'failed' ? (
                  <Button variant="outline" size="xs" onClick={() => void loadLogLevels()}>重新读取日志级别</Button>
                ) : (
                  <Select selectSize="sm" wrapperClassName="w-full sm:w-44" disabled={locked || logState !== 'ready'}
                    value={logLevels[configPlugin.name] ?? ''} onChange={(event) => void updatePluginLogLevel(configPlugin.name, event.target.value)}
                    aria-label="插件日志级别">
                    <option value="">跟随全局（{defaultLogLevel}）</option>
                    <option value="debug">debug</option>
                    <option value="info">info</option>
                    <option value="warn">warn</option>
                    <option value="error">error</option>
                  </Select>
                )}
              </div>
              {configLoading ? (
                <p role="status" className="py-5 text-center text-[13px] text-[var(--coss-muted)]">正在读取插件配置…</p>
              ) : configLoadError ? (
                <div role="alert" className="space-y-2 text-[13px] text-red-700 dark:text-red-300">
                  <p>{configLoadError}</p>
                  <Button variant="outline" size="xs" onClick={() => void loadConfig(configPlugin)}>
                    <RefreshCw className="size-3.5" />重试读取
                  </Button>
                </div>
              ) : configHidden ? (
                <p className="text-[13px] text-amber-600">缺少可信配置字段记录，配置已隐藏。请先启用并成功加载插件。</p>
              ) : canEdit && configSchema ? (
                <>
                  <PluginSchemaFields key={formRevision} schema={configSchema} value={configDraft} onChange={setConfigDraft}
                    onInvalidJson={setInvalidJson} modelsData={modelsData} changedKeys={changedKeys} />
                  {configValidationError && <p role="alert" className="text-xs text-red-600 dark:text-red-400">{configValidationError}</p>}
                </>
              ) : <p className="text-[13px] text-[var(--coss-muted)]">此模块没有可视化配置项。</p>}
            </div>
          </>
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
        description={`恢复至 ${pendingRollback ?? ''}，${snapshotPlugin?.enabled ? '并立即热重载' : '保持停用'}。`}
        footer={<><Button variant="outline" size="xs" disabled={snapshotBusy} onClick={() => setPendingRollback(null)}>取消</Button><Button variant="destructive" size="xs" loading={snapshotBusy} onClick={() => void rollback()}>确认回滚</Button></>}>
        <p className="text-[13px] text-zinc-500">当前本地源码将被快照覆盖。</p>
      </Modal>
    </>
  );
}
