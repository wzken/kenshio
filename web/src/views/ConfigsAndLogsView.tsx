import * as React from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  Check,
  CheckCircle2,
  Code2,
  Copy,
  Download,
  FileJson,
  LayoutGrid,
  Lock,
  Puzzle,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
  Input,
  Modal,
  Switch,
} from '../components/ui/coss';
import { api, authHeaders, cn, configActivationFailure, formatTimeShort, savePluginConfig, type ConfigSaveResult } from '../lib/utils';
import { validateConfigShape } from '../lib/config-validation';
import type { ConfigFileMeta, LogEntry, ModelsPayload, PluginConfigSchema, PluginItem } from '../types';
import { ConfigVisualEditor } from './ConfigVisualEditors';
import { PluginSchemaFields } from './PluginsView';
import { backendErrorCopy } from './models/format';

const EMPTY_MODELS_DATA: ModelsPayload = {
  endpoints: { endpoints: [], roles: {} },
  catalog: {},
  overrides: {},
};

export interface ConfigsAndLogsViewProps {
  mode: 'configs' | 'logs';
  logs: LogEntry[];
  /** logs 模式初始级别筛选（observability 的「链路追踪」直达 [trace]）。 */
  initialLevelFilter?: LogLevelFilter;
  plugins?: PluginItem[];
  modelsData?: ModelsPayload;
  onConfigSaved?: (name: string) => void | Promise<void>;
  onClearLogs: () => Promise<void>;
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
}

const DEFAULT_CONFIG_HINTS: Record<string, { label: string; description: string; readonly?: boolean }> = {
  'system.json': {
    label: '系统设置',
    description: '时区、网络代理与镜像加速、缓存上限及登录防爆破策略',
  },
  'plugin-configs.json': {
    label: '插件配置与启停',
    description: '核心与业务插件的启用状态和持久化配置参数',
  },
  'admins.json': {
    label: '管理员白名单',
    description: '可执行高权限管理员指令的平台与用户 ID 清单',
  },
  '.boot-state.json': {
    label: '守护进程状态',
    description: '进程启动健康记录与重启保护状态',
    readonly: true,
  },
};

type LogLevelFilter = 'all' | 'info' | 'warn' | 'error' | 'trace';

/** `/api/configs` 条目：内置白名单文件（kind=file）或动态插件参数（kind=plugin）。 */
interface ConfigListItem extends ConfigFileMeta {
  kind: 'file' | 'plugin';
  pluginId?: string;
  isCore?: boolean;
  fields?: number;
  requiresRestart?: boolean;
  /** 停用/加载失败插件也会列出，用于在清单与详情页标注状态。 */
  enabled?: boolean;
  status?: PluginStatus;
}

type PluginStatus = 'running' | 'failed' | 'disabled';

function pluginStatusLabel(status?: PluginStatus): string {
  if (status === 'failed') return '加载失败';
  if (status === 'disabled') return '已停用';
  return '运行中';
}

/** `/api/configs` 原始条目：静态文件条目只带基础字段，插件条目额外带 kind 等元信息。 */
type RawConfigListEntry = ConfigFileMeta & {
  kind?: string;
  pluginId?: string;
  isCore?: boolean;
  fields?: number;
  requiresRestart?: boolean;
  enabled?: boolean;
  status?: PluginStatus;
};

/** `/api/configs/plugin:<id>` 的读/写响应（含可视化表单所需的 schema 与运行状态）。 */
interface PluginConfigResponse extends ConfigSaveResult {
  name: string;
  readonly: boolean;
  data: unknown;
  kind?: string;
  configHidden?: boolean;
  reloaded?: boolean;
  requiresRestart?: boolean;
  pluginId?: string;
  label?: string;
  isCore?: boolean;
  fields?: number;
  enabled?: boolean;
  status?: PluginStatus;
  schema?: PluginConfigSchema;
}

/** schema 至少有一个字段时才值得渲染可视化表单；空 schema 与无 schema 等价。 */
function visualSchemaOf(schema: PluginConfigSchema | undefined): PluginConfigSchema | undefined {
  return schema && schema.fields && Object.keys(schema.fields).length > 0 ? schema : undefined;
}

/** 变更高亮用的浅比较：对象/数组按 JSON 序列化比较，足够覆盖 schema 字段值。 */
function schemaValueEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

interface ParsedTraceStage {
  name: string;
  ms: number;
  note?: string;
}

interface ParsedTraceLog {
  sessionId: string;
  stages: ParsedTraceStage[];
  totalMs: number;
}

function parseTraceMessage(message: string): ParsedTraceLog | null {
  const match = message.match(/^\[trace\]\s+([^|]+?)\s*\|\s*(.+)$/);
  if (!match) return null;
  const sessionId = match[1].trim();
  const stagesRaw = match[2]
    .split(/\s*(?:->|→)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  const stages: ParsedTraceStage[] = [];
  let totalMs = 0;
  for (const seg of stagesRaw) {
    const m = seg.match(/^([^:]+):(\d+(?:\.\d+)?)ms(?:\((.+)\))?$/);
    if (m) {
      const ms = Number(m[2]);
      totalMs += Number.isFinite(ms) ? ms : 0;
      stages.push({ name: m[1].trim(), ms, note: m[3]?.trim() });
    } else {
      stages.push({ name: seg, ms: 0 });
    }
  }
  return { sessionId, stages, totalMs };
}

function stageLatencyClass(ms: number): string {
  if (ms >= 2000) return 'border-red-800/80 bg-red-950/70 text-red-300';
  if (ms >= 500) return 'border-amber-800/80 bg-amber-950/70 text-amber-300';
  if (ms >= 50) return 'border-sky-800/80 bg-sky-950/70 text-sky-300';
  return 'border-emerald-800/80 bg-emerald-950/70 text-emerald-300';
}

function logSignature(l: LogEntry): string {
  return `${l.ts}|${l.level}|${l.message}`;
}

/* -------------------------------------------------------------------------- */
/* Configs Center Subview                                                     */
/* -------------------------------------------------------------------------- */

function ConfigsCenter({
  plugins,
  modelsData,
  onConfigSaved,
  showToast,
}: {
  plugins: PluginItem[];
  modelsData: ModelsPayload;
  onConfigSaved?: (name: string) => void | Promise<void>;
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
}) {
  const [files, setFiles] = React.useState<ConfigListItem[]>([]);
  const [listLoading, setListLoading] = React.useState(true);
  const [selectedName, setSelectedName] = React.useState<string>('');
  const [viewMode, setViewMode] = React.useState<'visual' | 'json'>('visual');
  const [editorText, setEditorText] = React.useState('');
  const [originalText, setOriginalText] = React.useState('');
  const [selectedReadonly, setSelectedReadonly] = React.useState(false);
  const [selectedConfigHidden, setSelectedConfigHidden] = React.useState(false);
  const [selectedSchema, setSelectedSchema] = React.useState<PluginConfigSchema | undefined>(undefined);
  const [contentLoading, setContentLoading] = React.useState(false);
  const [configLoadError, setConfigLoadError] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const [listFilter, setListFilter] = React.useState('');
  const [pendingSwitchName, setPendingSwitchName] = React.useState<string | null>(null);
  const selectedNameRef = React.useRef('');
  const editorTextRef = React.useRef('');
  const saveSeqRef = React.useRef(0);
  editorTextRef.current = editorText;

  const jsonValidation = React.useMemo(() => {
    const trimmed = editorText.trim();
    if (!trimmed) {
      return { valid: false, error: '配置内容不能为空', parsed: undefined as unknown };
    }
    try {
      const parsed = JSON.parse(trimmed);
      return { valid: true, error: '', parsed };
    } catch (err) {
      return {
        valid: false,
        error: err instanceof Error ? err.message : 'JSON 语法错误',
        parsed: undefined as unknown,
      };
    }
  }, [editorText]);

  const isDirty = editorText !== originalText;

  /** 当前插件可用的 schema：优先用详情接口下发的权威 schema，退而用模块中心已加载的插件 schema。 */
  const pluginSchema = React.useMemo<PluginConfigSchema | undefined>(() => {
    // 服务端整体隐藏了配置（未加载且无可信字段记录）时只能只读查看，不能拿可视化表单误导。
    if (selectedConfigHidden) return undefined;
    const direct = visualSchemaOf(selectedSchema);
    if (direct) return direct;
    if (!selectedName.startsWith('plugin:')) return undefined;
    const pluginId = selectedName.slice('plugin:'.length);
    const fromList = files.find((f) => f.name === selectedName)?.pluginId ?? pluginId;
    const item = plugins.find((p) => p.id === fromList || p.name === fromList);
    return visualSchemaOf(item?.schema);
  }, [selectedConfigHidden, selectedSchema, selectedName, files, plugins]);

  const configShapeError = !selectedName || !jsonValidation.valid
    ? ''
    : validateConfigShape(selectedName, jsonValidation.parsed) ?? '';

  const configValidationError = React.useMemo(() => {
    if (!selectedName || !jsonValidation.valid || configShapeError) return configShapeError;
    const schemasById = new Map<string, PluginConfigSchema>();
    if (selectedName === 'plugin-configs.json') {
      for (const plugin of plugins) {
        if (!plugin.schema) continue;
        schemasById.set(plugin.id, plugin.schema);
        schemasById.set(plugin.name, plugin.schema);
      }
    }
    return validateConfigShape(selectedName, jsonValidation.parsed, pluginSchema, schemasById) ?? '';
  }, [selectedName, jsonValidation.valid, jsonValidation.parsed, configShapeError, pluginSchema, plugins]);

  const canSaveConfig = Boolean(
    selectedName
    && !selectedReadonly
    && !selectedConfigHidden
    && !contentLoading
    && !configLoadError
    && !saving
    && jsonValidation.valid
    && !configValidationError,
  );

  /** 当前编辑中的配置对象（可视化表单 / 变更高亮共用）。 */
  const parsedRecord = React.useMemo<Record<string, unknown>>(() => {
    if (!jsonValidation.valid) return {};
    const parsed = jsonValidation.parsed;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  }, [jsonValidation.valid, jsonValidation.parsed]);

  /** 可视化表单里与初始值不同的字段（用于「已改动」高亮）。 */
  const changedPluginKeys = React.useMemo(() => {
    if (!pluginSchema) return [];
    let base: Record<string, unknown> = {};
    try {
      const parsedBase: unknown = originalText.trim() ? JSON.parse(originalText) : {};
      if (parsedBase && typeof parsedBase === 'object' && !Array.isArray(parsedBase)) {
        base = parsedBase as Record<string, unknown>;
      }
    } catch {
      base = {};
    }
    return Object.keys(pluginSchema.fields).filter((key) => {
      const fallback = pluginSchema.fields[key]?.default;
      return !schemaValueEqual(
        parsedRecord[key] !== undefined ? parsedRecord[key] : fallback,
        base[key] !== undefined ? base[key] : fallback,
      );
    });
  }, [pluginSchema, parsedRecord, originalText]);

  // 迟到响应不得覆盖当前编辑器：只接受最后一次加载请求（切文件/自动打开首项都会经过这里）。
  const contentSeqRef = React.useRef(0);
  const loadConfigContent = React.useCallback(
    async (name: string) => {
      if (!name) return;
      const seq = ++contentSeqRef.current;
      saveSeqRef.current += 1;
      setSaving(false);
      selectedNameRef.current = name;
      setSelectedName(name);
      setSelectedSchema(undefined);
      setSelectedReadonly(false);
      setSelectedConfigHidden(false);
      setEditorText('');
      setOriginalText('');
      setConfigLoadError('');
      setContentLoading(true);
      try {
        const res = await api<PluginConfigResponse>('GET', `/api/configs/${encodeURIComponent(name)}`);
        if (seq !== contentSeqRef.current) return;
        const formatted = JSON.stringify(res.data ?? {}, null, 2);
        const resolvedName = res.name || name;
        selectedNameRef.current = resolvedName;
        setSelectedName(resolvedName);
        setSelectedReadonly(Boolean(res.readonly));
        setSelectedConfigHidden(Boolean(res.configHidden));
        setEditorText(formatted);
        setOriginalText(formatted);
        // 插件参数默认可视化：有 Schema 字段走表单；没有 Schema 的插件只能 JSON 编辑。
        const isPlugin = res.kind === 'plugin' || name.startsWith('plugin:');
        const schema = isPlugin ? visualSchemaOf(res.schema) : undefined;
        setSelectedSchema(schema);
        setViewMode(isPlugin && !schema ? 'json' : 'visual');
      } catch (err) {
        if (seq !== contentSeqRef.current) return;
        const message = backendErrorCopy(`读取配置「${name}」失败`, '请点击重试；若持续失败，刷新页面再试', err);
        setConfigLoadError(message);
        showToast(`${message}；可点击下方重试`, 'error');
      } finally {
        if (seq === contentSeqRef.current) setContentLoading(false);
      }
    },
    [showToast],
  );

  const loadConfigList = React.useCallback(async () => {
    setListLoading(true);
    try {
      const res = await api<
        RawConfigListEntry[] | { configs?: RawConfigListEntry[]; files?: RawConfigListEntry[] }
      >('GET', '/api/configs');
      const rawList: RawConfigListEntry[] = Array.isArray(res)
        ? res
        : Array.isArray(res?.configs)
          ? res.configs
          : Array.isArray(res?.files)
            ? res.files
            : [];
      const normalized: ConfigListItem[] = rawList.map((item) => {
        const fallback = DEFAULT_CONFIG_HINTS[item.name];
        const isPlugin = item.kind === 'plugin';
        return {
          name: item.name,
          label: item.label || fallback?.label || item.name,
          description: item.description || fallback?.description || '',
          readonly: Boolean(item.readonly ?? fallback?.readonly),
          exists: Boolean(item.exists),
          kind: isPlugin ? 'plugin' : 'file',
          ...(isPlugin
            ? {
                pluginId: item.pluginId,
                isCore: Boolean(item.isCore),
                fields: Number(item.fields) || 0,
                requiresRestart: Boolean(item.requiresRestart),
                enabled: item.enabled !== false,
                status: item.status,
              }
            : {}),
        };
      });
      setFiles(normalized);
      if (normalized.length > 0) {
        const current = selectedNameRef.current;
        const target = current && normalized.some((f) => f.name === current) ? current : normalized[0].name;
        selectedNameRef.current = target;
        setSelectedName(target);
        void loadConfigContent(target);
      }
    } catch (err) {
      showToast(backendErrorCopy('加载配置文件清单失败', '请刷新页面后重试', err), 'error');
    } finally {
      setListLoading(false);
    }
  }, [loadConfigContent, showToast]);

  React.useEffect(() => {
    void loadConfigList();
  }, [loadConfigList]);

  const selectFile = (name: string) => {
    if (saving) return;
    if (name === selectedName) return;
    if (isDirty) {
      setPendingSwitchName(name);
      return;
    }
    void loadConfigContent(name);
  };

  const formatJson = () => {
    if (!jsonValidation.valid) {
      showToast(backendErrorCopy('JSON 还无法格式化', '请先按下方提示修正语法错误再试', jsonValidation.error), 'error');
      return;
    }
    setEditorText(JSON.stringify(jsonValidation.parsed, null, 2));
    showToast('JSON 已格式化', 'info');
  };

  const saveConfig = async () => {
    if (!jsonValidation.valid) {
      showToast(`配置未保存，请先修正 JSON 语法后重试：${jsonValidation.error}`, 'error');
      return;
    }
    if (configValidationError) {
      showToast(`配置未保存，请按红色提示修正后重试：${configValidationError}`, 'error');
      return;
    }
    if (!canSaveConfig) return;
    const name = selectedName;
    const contentSeq = contentSeqRef.current;
    const submittedText = editorText;
    const payload = jsonValidation.parsed;
    const request = ++saveSeqRef.current;
    const pluginItem = files.find((f) => f.name === name && f.kind === 'plugin');
    const isCurrent = (expectedText: string) => (
      request === saveSeqRef.current
      && selectedNameRef.current === name
      && contentSeqRef.current === contentSeq
      && editorTextRef.current === expectedText
    );
    setSaving(true);
    try {
      const res = await savePluginConfig<PluginConfigResponse>(
        'PUT',
        `/api/configs/${encodeURIComponent(name)}`,
        { data: payload },
      );
      if (!isCurrent(submittedText)) return;
      const nextText =
        res.data !== undefined
          ? JSON.stringify(res.data, null, 2)
          : JSON.stringify(payload, null, 2);
      setEditorText(nextText);
      setOriginalText(nextText);
      editorTextRef.current = nextText;
      if (res.schema) setSelectedSchema(visualSchemaOf(res.schema));
      setFiles((prev) =>
        prev.map((f) => (f.name === name ? { ...f, exists: true } : f)),
      );
      let refreshFailed = false;
      try {
        await Promise.resolve(onConfigSaved?.(name));
      } catch {
        refreshFailed = true;
      }
      if (!isCurrent(nextText)) return;
      if (res.activationFailed) {
        showToast(configActivationFailure(res), 'error');
      } else if (pluginItem) {
        const effect = res.requiresRestart
          ? '核心插件参数已保存，整机重启后生效'
          : res.reloaded === false
            ? '插件参数已保存，插件启用后生效'
            : '插件参数已保存，已热重载生效';
        showToast(`「${pluginItem.label}」${effect}`, 'success');
      } else {
        showToast(res.requiresRestart
          ? `配置 ${name} 已保存，重启后全部生效`
          : `配置 ${name} 已保存并应用`, 'success');
      }
      if (refreshFailed) {
        showToast('配置已保存，但控制台数据刷新失败；请刷新页面后确认新配置已生效', 'error');
      }
    } catch (err) {
      if (!isCurrent(submittedText)) return;
      if (pluginItem) {
        showToast(
          backendErrorCopy(
            `保存插件参数「${pluginItem.label}」失败`,
            '请检查字段类型是否与插件 Schema 一致；若提示插件未加载，请先到「插件」页启用或修复并热重载后重试',
            err,
          ),
          'error',
        );
      } else {
        showToast(
          backendErrorCopy(`保存配置「${name}」失败`, '请检查 JSON 内容后重试', err),
          'error',
        );
      }
    } finally {
      if (request === saveSeqRef.current) setSaving(false);
    }
  };

  const handleVisualChange = React.useCallback((nextData: unknown) => {
    setEditorText(JSON.stringify(nextData, null, 2));
  }, []);

  const selectedMeta = files.find((f) => f.name === selectedName);
  const selectedIsPlugin = selectedMeta?.kind === 'plugin';
  /** 有 Schema 字段才能可视化；否则只能 JSON 编辑（面板里给出提示与下一步）。 */
  const pluginVisualAvailable = Boolean(selectedIsPlugin && pluginSchema);

  const switchViewMode = (nextMode: 'visual' | 'json') => {
    if (nextMode === viewMode) return;
    if (nextMode === 'visual') {
      if (selectedIsPlugin && !pluginSchema) {
        showToast(
          '该插件未提供 Schema，仅支持 JSON 编辑；可先在「插件」页启用或修复并热重载后再试',
          'info',
        );
        return;
      }
      if (!jsonValidation.valid) {
        showToast(`当前 JSON 存在语法错误，请先修复后再切换到可视化表单：${jsonValidation.error}`, 'error');
        return;
      }
      if (configShapeError) {
        showToast(`当前配置结构不符合要求，请先修复后再切换到可视化表单：${configShapeError}`, 'error');
        return;
      }
    }
    setViewMode(nextMode);
  };

  const copyJson = async () => {
    try {
      await navigator.clipboard.writeText(editorText);
      setCopied(true);
      showToast('配置内容已复制', 'info');
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      showToast('复制失败，请允许浏览器剪贴板权限后重试，或手动选中复制', 'error');
    }
  };

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (selectedReadonly) return;
    if (e.key === 'Tab') {
      e.preventDefault();
      const target = e.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const next = `${editorText.slice(0, start)}  ${editorText.slice(end)}`;
      setEditorText(next);
      window.requestAnimationFrame(() => {
        target.selectionStart = target.selectionEnd = start + 2;
      });
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (canSaveConfig) void saveConfig();
    }
  };

  const listFilterTerm = listFilter.trim().toLowerCase();
  const visibleFiles = React.useMemo(() => {
    if (!listFilterTerm) return files;
    return files.filter((item) =>
      `${item.name} ${item.label} ${item.description} ${item.pluginId ?? ''}`.toLowerCase().includes(listFilterTerm),
    );
  }, [files, listFilterTerm]);
  const fileItems = visibleFiles.filter((item) => item.kind !== 'plugin');
  const pluginItems = visibleFiles.filter((item) => item.kind === 'plugin');

  const renderConfigItem = (item: ConfigListItem) => {
    const active = item.name === selectedName;
    const isPlugin = item.kind === 'plugin';
    const Icon = isPlugin ? Puzzle : FileJson;
    return (
      <button
        key={item.name}
        type="button"
        onClick={() => selectFile(item.name)}
        className={cn(
          'w-full rounded-xl border px-3 py-2.5 text-left transition-[background-color,border-color,color,box-shadow,opacity,transform] cursor-pointer space-y-1',
          active
            ? 'border-zinc-900 bg-zinc-900/[0.04] dark:border-zinc-100/80 dark:bg-zinc-100/[0.06]'
            : 'border-transparent hover:bg-zinc-100/70 dark:hover:bg-zinc-800/60',
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 min-w-0">
            <Icon className="size-3.5 shrink-0 text-zinc-400" />
            <span
              className={cn(
                'text-[13px] font-semibold text-zinc-900 dark:text-zinc-100 truncate',
                !isPlugin && 'font-mono',
              )}
            >
              {isPlugin ? item.label : item.name}
            </span>
          </span>
          <div className="flex items-center gap-1 shrink-0">
            {active && isDirty && (
              <span className="size-1.5 rounded-full bg-amber-500" title="有未保存修改" />
            )}
            {isPlugin && (
              <Badge variant="outline" size="xs">
                {item.isCore ? '核心' : '业务'}
              </Badge>
            )}
            {isPlugin && item.status && item.status !== 'running' && (
              <Badge variant={item.status === 'failed' ? 'destructive' : 'secondary'} size="xs">
                {pluginStatusLabel(item.status)}
              </Badge>
            )}
            {item.readonly && (
              <Badge variant="outline" size="xs">
                <Lock className="size-2.5" />
                只读
              </Badge>
            )}
            {!item.exists && (
              <Badge variant="secondary" size="xs">
                默认
              </Badge>
            )}
          </div>
        </div>
        <div className="text-[12px] font-medium text-zinc-700 dark:text-zinc-300 truncate">
          {isPlugin ? `plugin:${item.pluginId ?? item.name.slice('plugin:'.length)}` : item.label}
        </div>
        {item.description && (
          <p className="text-[12px] leading-relaxed text-zinc-400 line-clamp-2">
            {item.description}
          </p>
        )}
      </button>
    );
  };

  return (
    <div className="space-y-5">
      {/* Page Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-lg font-semibold tracking-tight text-zinc-950 dark:text-zinc-50">
            配置文件中心
          </h1>
          <p className="text-[13px] text-zinc-500 dark:text-zinc-400">
            可视化表单与 JSON 源码双模式同步管理 <code className="font-mono">data/</code> 配置文件与全部插件参数
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Dual Mode Segmented Switch */}
          <div
            role="tablist"
            aria-label="配置编辑模式切换"
            className="inline-flex items-center rounded-xl border border-zinc-200/90 bg-zinc-100/90 p-1 dark:border-zinc-800 dark:bg-zinc-900"
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'visual'}
              disabled={Boolean(selectedIsPlugin) && !pluginVisualAvailable}
              title={
                selectedIsPlugin && !pluginVisualAvailable
                  ? '该插件未提供 Schema，仅支持 JSON 编辑'
                  : '用表单编辑配置项'
              }
              onClick={() => switchViewMode('visual')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-medium transition-[background-color,border-color,color,box-shadow,opacity,transform] cursor-pointer',
                viewMode === 'visual'
                  ? 'bg-white text-zinc-950 shadow-xs dark:bg-zinc-800 dark:text-zinc-50'
                  : 'text-zinc-600 hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-zinc-100',
                selectedIsPlugin && !pluginVisualAvailable && 'cursor-not-allowed opacity-50',
              )}
            >
              <LayoutGrid className="size-3.5" />
              可视化表单
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'json'}
              onClick={() => switchViewMode('json')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-medium transition-[background-color,border-color,color,box-shadow,opacity,transform] cursor-pointer',
                viewMode === 'json'
                  ? 'bg-white text-zinc-950 shadow-xs dark:bg-zinc-800 dark:text-zinc-50'
                  : 'text-zinc-600 hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-zinc-100',
              )}
            >
              <Code2 className="size-3.5" />
              JSON 源码
            </button>
          </div>

          <Button
            variant="outline"
            size="sm"
            loading={listLoading}
            onClick={() => void loadConfigList()}
          >
            <RefreshCw className="size-3.5" />
            刷新清单
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[290px_1fr] gap-4 items-start min-h-0">
        {/* Left: Whitelist Config Files + Dynamic Plugin Configs */}
        {/* 长清单在独立容器内滚动（lg 下还吸顶），避免插件参数过多时把整页撑爆、右侧编辑器被推走。 */}
        <Card className="flex min-h-0 flex-col max-h-[52vh] sm:max-h-[60vh] lg:sticky lg:top-4 lg:max-h-[calc(100vh-11rem)]">
          <CardHeader className="shrink-0 space-y-2 pb-2.5 px-4 pt-4">
            <CardTitle className="flex items-center justify-between text-[13px] uppercase tracking-wider text-zinc-500">
              <span>配置文件与插件参数</span>
              <Badge variant="secondary" size="xs" className="font-mono">
                {visibleFiles.length}/{files.length}
              </Badge>
            </CardTitle>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
              <Input
                inputSize="sm"
                value={listFilter}
                onChange={(e) => setListFilter(e.target.value)}
                placeholder="筛选配置或插件…"
                className="pl-8"
              />
            </div>
          </CardHeader>
          <CardContent className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 pb-3 space-y-1">
            {listLoading && files.length === 0 ? (
              <div className="py-8 text-center text-[13px] text-zinc-400">加载清单中...</div>
            ) : files.length === 0 ? (
              <EmptyState
                icon={<FileJson className="size-4" />}
                title="暂无可用配置文件"
                description="配置文件会在 Bot 首次启动后自动生成；保存任意配置项后也会出现在这里。"
                className="py-6"
              />
            ) : (
              <div className="space-y-1">
                {fileItems.map(renderConfigItem)}
                {pluginItems.length > 0 && (
                  <div className="space-y-1 pt-1.5">
                    <div className="flex items-center justify-between px-2 pt-1">
                      <span className="inline-flex items-center gap-1 text-[12px] font-semibold uppercase tracking-wider text-zinc-400">
                        <Puzzle className="size-3" />
                        插件参数
                      </span>
                      <Badge variant="secondary" size="xs" className="font-mono">
                        {pluginItems.length}
                      </Badge>
                    </div>
                    {pluginItems.map(renderConfigItem)}
                  </div>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Right: JSON Code Editor */}
        <Card className="flex min-h-0 min-w-0 flex-col">
          <CardHeader className="shrink-0 pb-3 border-b border-zinc-100 dark:border-zinc-800">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <CardTitle className={cn('text-sm', !selectedIsPlugin && 'font-mono')}>
                    {selectedName
                      ? selectedIsPlugin
                        ? selectedMeta?.label ?? selectedName
                        : `data/${selectedName}`
                      : '选择配置文件'}
                  </CardTitle>
                  {selectedMeta && (
                    <Badge variant="secondary" size="xs">
                      {selectedIsPlugin
                        ? `plugin:${selectedMeta.pluginId ?? selectedName.slice('plugin:'.length)}`
                        : selectedMeta.label}
                    </Badge>
                  )}
                  {selectedIsPlugin && (
                    <Badge variant="outline" size="xs">
                      {selectedMeta?.isCore ? '核心插件' : '业务插件'}
                    </Badge>
                  )}
                  {selectedIsPlugin && (
                    <Badge
                      variant={
                        selectedMeta?.status === 'failed'
                          ? 'destructive'
                          : selectedMeta?.status === 'disabled'
                            ? 'secondary'
                            : 'success'
                      }
                      size="xs"
                    >
                      {pluginStatusLabel(selectedMeta?.status)}
                    </Badge>
                  )}
                  {selectedReadonly ? (
                    <Badge variant="outline" size="xs">
                      <Lock className="size-2.5" />
                      只读保护
                    </Badge>
                  ) : isDirty ? (
                    <Badge variant="warning" size="xs">
                      未保存
                    </Badge>
                  ) : null}
                  {!contentLoading && selectedName && (
                    viewMode === 'visual' && pluginVisualAvailable && pluginSchema ? (
                      <Badge variant="success" size="xs">
                        <LayoutGrid className="size-3" />
                        {Object.keys(pluginSchema.fields).length} 项可视化参数
                      </Badge>
                    ) : (
                      <Badge variant={jsonValidation.valid && !configValidationError ? 'success' : 'destructive'} size="xs">
                        {jsonValidation.valid && !configValidationError ? (
                          <>
                            <CheckCircle2 className="size-3" />
                            JSON 语法有效
                          </>
                        ) : jsonValidation.valid ? (
                          <>
                            <XCircle className="size-3" />
                            配置结构有误
                          </>
                        ) : (
                          <>
                            <XCircle className="size-3" />
                            语法错误
                          </>
                        )}
                      </Badge>
                    )
                  )}
                </div>
                {selectedMeta?.description && (
                  <CardDescription>{selectedMeta.description}</CardDescription>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={!selectedName || contentLoading || Boolean(configLoadError)}
                  onClick={() => void copyJson()}
                >
                  {copied ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
                  复制 JSON
                </Button>
                {viewMode === 'json' && (
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={!selectedName || selectedReadonly || selectedConfigHidden || contentLoading || Boolean(configLoadError) || !jsonValidation.valid || saving}
                    onClick={formatJson}
                  >
                    <Sparkles className="size-3.5" />
                    格式化 JSON
                  </Button>
                )}
                <Button
                  variant="outline"
                  size="xs"
                  loading={contentLoading}
                  disabled={!selectedName || saving}
                  onClick={() => void loadConfigContent(selectedName)}
                >
                  <RefreshCw className="size-3.5" />
                  重新加载
                </Button>
                {!selectedReadonly && !selectedConfigHidden && (
                  <Button
                    variant="default"
                    size="xs"
                    loading={saving}
                    disabled={!canSaveConfig}
                    onClick={() => void saveConfig()}
                  >
                    <Save className="size-3.5" />
                    {selectedIsPlugin ? '保存插件参数' : '保存配置'}
                  </Button>
                )}
              </div>
            </div>
          </CardHeader>

          <CardContent className="min-h-0 pt-4 space-y-3">
            {selectedIsPlugin && !contentLoading && (
              <div
                className={cn(
                  'rounded-lg border px-3 py-2 text-[12px] flex items-start gap-2',
                  selectedConfigHidden
                    ? 'border-amber-300/80 bg-amber-50/80 text-amber-800 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-300'
                    : 'border-zinc-200/80 bg-zinc-50/70 text-zinc-500 dark:border-zinc-800 dark:bg-zinc-950/50 dark:text-zinc-400',
                )}
              >
                <AlertTriangle className="size-3.5 shrink-0 mt-0.5 text-amber-500" />
                <span>
                  {selectedConfigHidden
                    ? '该插件尚未成功加载或缺少可信的字段记录，配置暂不可读也无法保存；请先到「插件」页启用或修复并热重载后再来编辑。'
                    : selectedMeta?.isCore
                      ? '核心插件参数保存后不会热更新，需要重启整机（或重启 Bot 进程）后才会生效。'
                      : '业务插件参数保存后会立即热重载该插件并生效；密钥字段保持 __KENSHIO_KEEP__ 哨兵即保留原值。'}
                </span>
              </div>
            )}

            {selectedIsPlugin &&
              !contentLoading &&
              !pluginVisualAvailable &&
              !selectedConfigHidden && (
                <div className="rounded-lg border border-amber-200/80 bg-amber-50/70 px-3 py-2 text-[12px] text-amber-800 flex items-start gap-2 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300">
                  <AlertTriangle className="size-3.5 shrink-0 mt-0.5 text-amber-500" />
                  <span>
                    该插件未提供 Schema，仅支持 JSON 编辑；可先在「插件」页启用或修复并热重载，成功加载后再回来用可视化参数。
                  </span>
                </div>
              )}

            {viewMode === 'json' && selectedName === 'system.json' && (
              <div className="rounded-lg border border-zinc-200/80 bg-zinc-50/70 px-3 py-2 text-[12px] text-zinc-500 flex items-center gap-2 dark:border-zinc-800 dark:bg-zinc-950/50 dark:text-zinc-400">
                <AlertTriangle className="size-3.5 shrink-0 text-amber-500" />
                <span>
                  出于安全脱敏保护，<code className="font-mono">webuiPasswordHash</code> 不会在此回显且禁止直接覆写；如需修改管理员密码请前往「系统设置」页。
                </span>
              </div>
            )}

            {contentLoading ? (
              <div className="h-[460px] flex items-center justify-center rounded-xl border border-zinc-200 dark:border-zinc-800 text-[13px] text-zinc-400">
                正在读取 {selectedName}...
              </div>
            ) : configLoadError ? (
              <div className="flex min-h-[460px] flex-col items-center justify-center gap-3 rounded-xl border border-red-200/80 bg-red-50/60 px-6 text-center dark:border-red-900/60 dark:bg-red-950/25">
                <XCircle className="size-6 text-red-500" />
                <div className="max-w-xl space-y-1">
                  <div className="text-[14px] font-semibold text-red-700 dark:text-red-300">配置读取失败</div>
                  <p className="break-all text-[12.5px] text-red-600 dark:text-red-400">{configLoadError}</p>
                </div>
                <Button variant="outline" size="sm" onClick={() => void loadConfigContent(selectedName)}>
                  <RefreshCw className="size-3.5" />
                  重试读取
                </Button>
              </div>
            ) : selectedIsPlugin ? (
              viewMode === 'visual' && pluginVisualAvailable && pluginSchema ? (
                <PluginSchemaFields
                  schema={pluginSchema}
                  value={parsedRecord}
                  onChange={handleVisualChange}
                  modelsData={modelsData}
                  changedKeys={changedPluginKeys}
                />
              ) : (
                <textarea
                  value={editorText}
                  readOnly={selectedReadonly || selectedConfigHidden}
                  spellCheck={false}
                  onChange={(e) => setEditorText(e.target.value)}
                  onKeyDown={handleEditorKeyDown}
                  rows={22}
                  className={cn(
                    'w-full min-h-[460px] rounded-xl border p-4 font-mono text-[13px] leading-relaxed focus:outline-none focus:ring-2 resize-y',
                    'bg-zinc-950 text-zinc-100 border-zinc-800 focus:ring-zinc-500/40',
                    (!jsonValidation.valid || Boolean(configValidationError)) && 'border-red-500/80 focus:ring-red-500/30',
                  )}
                />
              )
            ) : viewMode === 'visual' && jsonValidation.valid && !configShapeError ? (
              <ConfigVisualEditor
                fileName={selectedName}
                data={jsonValidation.parsed}
                readonly={selectedReadonly}
                plugins={plugins}
                modelsData={modelsData}
                onChange={handleVisualChange}
                showToast={showToast}
              />
            ) : (
              <textarea
                value={editorText}
                readOnly={selectedReadonly || selectedConfigHidden}
                spellCheck={false}
                onChange={(e) => setEditorText(e.target.value)}
                onKeyDown={handleEditorKeyDown}
                rows={22}
                className={cn(
                  'w-full min-h-[460px] rounded-xl border p-4 font-mono text-[13px] leading-relaxed focus:outline-none focus:ring-2 resize-y',
                  'bg-zinc-950 text-zinc-100 border-zinc-800 focus:ring-zinc-500/40',
                  (!jsonValidation.valid || Boolean(configValidationError)) && 'border-red-500/80 focus:ring-red-500/30',
                )}
              />
            )}

            {!contentLoading && !configLoadError && selectedName && (!jsonValidation.valid || configValidationError) && (
              <div className="rounded-xl border border-red-200 bg-red-50/80 px-3.5 py-2.5 text-[13px] text-red-700 font-mono flex items-center gap-2 dark:border-red-900/70 dark:bg-red-950/40 dark:text-red-300">
                <XCircle className="size-4 shrink-0" />
                <span className="break-all">
                  {jsonValidation.valid ? `配置无效：${configValidationError}` : `JSON 解析失败：${jsonValidation.error}`}
                </span>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <Modal
        open={Boolean(pendingSwitchName)}
        onClose={() => setPendingSwitchName(null)}
        size="sm"
        title="放弃当前未保存修改？"
        description={`「${selectedName}」仍有未保存改动，切换到「${pendingSwitchName ?? ''}」后会丢失本次编辑内容。`}
        footer={
          <>
            <Button variant="outline" size="xs" onClick={() => setPendingSwitchName(null)}>
              留在此页
            </Button>
            <Button
              variant="destructive"
              size="xs"
              onClick={() => {
                const target = pendingSwitchName;
                setPendingSwitchName(null);
                if (target) void loadConfigContent(target);
              }}
            >
              放弃并切换
            </Button>
          </>
        }
      >
        <p className="text-[13px] text-zinc-500 dark:text-zinc-400">
          如果想保留修改，请先取消并点击右上角保存按钮。
        </p>
      </Modal>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Realtime Logs & Trace Waterfall Subview                                    */
/* -------------------------------------------------------------------------- */

function LogsConsole({
  logs,
  onClearLogs,
  showToast,
  initialLevelFilter = 'all',
}: {
  logs: LogEntry[];
  onClearLogs: () => Promise<void>;
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
  initialLevelFilter?: LogLevelFilter;
}) {
  const [historyLogs, setHistoryLogs] = React.useState<LogEntry[]>([]);
  const [loadingHistory, setLoadingHistory] = React.useState(false);
  const [levelFilter, setLevelFilter] = React.useState<LogLevelFilter>(initialLevelFilter);
  const [keyword, setKeyword] = React.useState('');
  const [autoScroll, setAutoScroll] = React.useState(true);
  const [unseenCount, setUnseenCount] = React.useState(0);
  const [clearing, setClearing] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const [copiedLine, setCopiedLine] = React.useState<number | null>(null);
  const terminalRef = React.useRef<HTMLDivElement | null>(null);
  const prevLenRef = React.useRef(0);

  const fetchHistoryLogs = React.useCallback(async () => {
    setLoadingHistory(true);
    try {
      const res = await api<{ logs?: LogEntry[] }>('GET', '/api/logs');
      setHistoryLogs(Array.isArray(res?.logs) ? res.logs : []);
    } catch {
      // Fallback gracefully to SSE stream logs from parent
    } finally {
      setLoadingHistory(false);
    }
  }, []);

  React.useEffect(() => {
    void fetchHistoryLogs();
  }, [fetchHistoryLogs]);

  // Merge historical buffer + parent SSE realtime logs without duplicates
  const combinedLogs = React.useMemo(() => {
    const seen = new Set<string>();
    const out: LogEntry[] = [];
    for (const entry of [...historyLogs, ...logs]) {
      if (!entry || typeof entry.message !== 'string') continue;
      const sig = logSignature(entry);
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push(entry);
    }
    return out;
  }, [historyLogs, logs]);

  const counts = React.useMemo(() => {
    let info = 0;
    let warn = 0;
    let error = 0;
    let trace = 0;
    for (const l of combinedLogs) {
      const lv = String(l.level || '').toLowerCase();
      if (lv === 'error') error++;
      else if (lv === 'warn') warn++;
      else info++;
      if (l.message.includes('[trace]')) trace++;
    }
    return { all: combinedLogs.length, info, warn, error, trace };
  }, [combinedLogs]);

  const filteredLogs = React.useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return combinedLogs.filter((l) => {
      const lv = String(l.level || 'info').toLowerCase();
      if (levelFilter === 'trace' && !l.message.includes('[trace]')) return false;
      if (levelFilter === 'info' && lv !== 'info') return false;
      if (levelFilter === 'warn' && lv !== 'warn') return false;
      if (levelFilter === 'error' && lv !== 'error') return false;
      if (!q) return true;
      return (
        l.message.toLowerCase().includes(q) ||
        lv.includes(q) ||
        (l.ts || '').toLowerCase().includes(q)
      );
    });
  }, [combinedLogs, levelFilter, keyword]);

  // Auto-scroll terminal to bottom on new logs, or accumulate unseen count when user scrolled up
  React.useEffect(() => {
    const delta = filteredLogs.length - prevLenRef.current;
    prevLenRef.current = filteredLogs.length;
    if (autoScroll) {
      setUnseenCount(0);
      const el = terminalRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    } else if (delta > 0) {
      setUnseenCount((prev) => prev + delta);
    }
  }, [filteredLogs.length, autoScroll]);

  const copySingleLine = async (entry: LogEntry, idx: number) => {
    try {
      await navigator.clipboard.writeText(`${entry.ts} [${String(entry.level || 'info').toUpperCase()}] ${entry.message}`);
      setCopiedLine(idx);
      window.setTimeout(() => setCopiedLine((cur) => (cur === idx ? null : cur)), 1400);
    } catch {
      showToast('复制单行日志失败，请允许浏览器剪贴板权限后重试', 'error');
    }
  };

  const [exportingLogs, setExportingLogs] = React.useState(false);

  const handleExportLogs = async () => {
    setExportingLogs(true);
    try {
      const res = await fetch('/api/logs/export?days=7', {
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const disposition = res.headers.get('content-disposition') ?? '';
      const match = /filename="?([^";]+)"?/i.exec(disposition);
      const filename = match?.[1] || `kenshio-logs-${new Date().toISOString().slice(0, 10)}.zip`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
      showToast('已导出近 7 天脱敏日志与诊断包', 'success');
    } catch {
      showToast('导出日志诊断包失败，请确认登录状态后重试', 'error');
    } finally {
      setExportingLogs(false);
    }
  };

  const handleCopyLogs = async () => {
    if (filteredLogs.length === 0) {
      showToast('当前视图没有可复制的日志', 'info');
      return;
    }
    const text = filteredLogs
      .map((l) => `${l.ts} [${String(l.level || 'info').toUpperCase()}] ${l.message}`)
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      showToast(`已复制 ${filteredLogs.length} 条日志`, 'success');
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      showToast('复制日志失败，请允许浏览器剪贴板权限后重试，或手动选中复制', 'error');
    }
  };

  const scrollToBottom = () => {
    const el = terminalRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    setAutoScroll(true);
    setUnseenCount(0);
  };

  const handleTerminalScroll = () => {
    const el = terminalRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distance <= 28;
    setAutoScroll(atBottom);
    if (atBottom) setUnseenCount(0);
  };

  const handleClear = async () => {
    setClearing(true);
    try {
      setHistoryLogs([]);
      await onClearLogs();
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="flex flex-col gap-4 min-h-[calc(100vh-8rem)]">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <h1 className="text-[19px] font-semibold tracking-[-0.02em] text-zinc-950 dark:text-zinc-50">
              实时日志
            </h1>
            <Badge variant="success" size="xs" className="gap-1">
              <span className="size-1.5 rounded-full bg-emerald-500 animate-pulse" />
              实时推送
            </Badge>
          </div>
          <p className="mt-1 text-[13px] text-zinc-500 dark:text-zinc-400">
            系统运行日志与链路阶段耗时
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="xs"
            loading={loadingHistory}
            onClick={() => void fetchHistoryLogs()}
          >
            <RefreshCw className="size-3.5" />
            同步历史
          </Button>
          <Button variant="outline" size="xs" onClick={() => void handleCopyLogs()}>
            {copied ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
            复制当前日志
          </Button>
          <Button
            variant="outline"
            size="xs"
            loading={exportingLogs}
            onClick={() => void handleExportLogs()}
          >
            <Download className="size-3.5" />
            导出诊断包
          </Button>
          <Button
            variant="outline"
            size="xs"
            loading={clearing}
            onClick={() => void handleClear()}
            className="text-red-600 hover:text-red-700 dark:text-red-400"
          >
            <Trash2 className="size-3.5" />
            清空日志
          </Button>
        </div>
      </div>

      {/* Filter & Search Bar */}
      <div className="flex flex-col gap-3 border-y border-black/[0.07] py-3 lg:flex-row lg:items-center lg:justify-between dark:border-white/[0.07]">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: 'all', label: '全部', count: counts.all },
                { id: 'info', label: '提示', count: counts.info },
                { id: 'warn', label: '警告', count: counts.warn },
                { id: 'error', label: '错误', count: counts.error },
                { id: 'trace', label: '链路', count: counts.trace },
              ] as const
            ).map((pill) => {
              const active = levelFilter === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => setLevelFilter(pill.id)}
                  className={cn(
                    'inline-flex cursor-pointer items-center gap-1.5 text-[12.5px] transition-colors',
                    active
                      ? 'font-medium text-zinc-950 dark:text-zinc-50'
                      : 'text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100',
                  )}
                >
                  {pill.id === 'trace' && <Activity className="size-3" />}
                  <span>{pill.label}</span>
                  <span className={cn('font-mono text-[12px]', active ? 'opacity-80' : 'text-zinc-400')}>
                    {pill.count}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="relative flex-1 sm:w-60">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
              <Input
                inputSize="sm"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="按关键词或会话筛选"
                className="pl-8 font-mono"
              />
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <span className="text-[13px] text-zinc-500">自动滚动</span>
              <Switch size="sm" checked={autoScroll} onCheckedChange={setAutoScroll} />
            </div>
          </div>
      </div>

      {/* Dark High-Contrast Terminal Panel — 自然贴合视口高度 */}
      <div className="relative flex-1 flex flex-col h-[calc(100vh-17.5rem)] min-h-[440px] rounded-2xl border border-zinc-800/90 bg-[#070b14] text-zinc-200 shadow-sm overflow-hidden">
        <div className="flex items-center justify-between border-b border-zinc-800/90 bg-zinc-900/70 px-4 py-2 text-[12px] text-zinc-400 font-mono">
          <span className="flex items-center gap-2">
            <Terminal className="size-3.5 text-zinc-500" />
            <span>kenshio-runtime.log</span>
          </span>
          <span>
            显示 {filteredLogs.length} / 共 {combinedLogs.length} 条
          </span>
        </div>

        <div
          ref={terminalRef}
          onScroll={handleTerminalScroll}
          className="flex-1 overflow-y-auto p-4 font-mono text-[13px] space-y-1.5"
        >
          {filteredLogs.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center py-16 text-zinc-500 gap-2">
              <Terminal className="size-6 opacity-50" />
              <span>
                {combinedLogs.length === 0
                  ? '还没有日志：先在聊天里发一条消息或触发一次操作，日志会实时出现在这里'
                  : '当前筛选条件下暂无匹配日志'}
              </span>
            </div>
          ) : (
            filteredLogs.map((l, idx) => {
              const lv = String(l.level || 'info').toLowerCase();
              const parsedTrace = l.message.includes('[trace]') ? parseTraceMessage(l.message) : null;

              if (parsedTrace) {
                return (
                  <div
                    key={`${l.ts}-${idx}`}
                    className="space-y-1.5 rounded-lg bg-white/[0.03] px-3 py-2"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-zinc-500 shrink-0">{formatTimeShort(l.ts)}</span>
                      <span className="rounded bg-[var(--coss-brand-soft)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--coss-brand-fg)]">
                        链路
                      </span>
                      <span className="text-zinc-300 font-semibold truncate">
                        {parsedTrace.sessionId}
                      </span>
                      <span className="ml-auto rounded bg-zinc-900 px-1.5 py-0.5 text-[12px] text-zinc-400">
                        总耗时 {parsedTrace.totalMs}ms
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {parsedTrace.stages.map((st, sIdx) => (
                        <React.Fragment key={`${st.name}-${sIdx}`}>
                          <span
                            title={st.note ? `${st.name}: ${st.ms}ms (${st.note})` : `${st.name}: ${st.ms}ms`}
                            className={cn(
                              'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[12px]',
                              stageLatencyClass(st.ms),
                            )}
                          >
                            <span className="font-semibold">{st.name}</span>
                            <span className="opacity-85">{st.ms}ms</span>
                            {st.note && (
                              <span className="opacity-70 text-[12px] max-w-36 truncate">
                                ({st.note})
                              </span>
                            )}
                          </span>
                          {sIdx < parsedTrace.stages.length - 1 && (
                            <ArrowRight className="size-3 text-zinc-600 shrink-0" />
                          )}
                        </React.Fragment>
                      ))}
                    </div>
                  </div>
                );
              }

              return (
                <div
                  key={`${l.ts}-${idx}`}
                  className={cn(
                    'group flex items-start gap-2 rounded-md px-2 py-0.5 hover:bg-zinc-900/90 transition-colors',
                    lv === 'error' && 'bg-red-950/35',
                    lv === 'warn' && 'bg-amber-950/25',
                  )}
                >
                  <span className="text-zinc-500 shrink-0 select-none">
                    {formatTimeShort(l.ts)}
                  </span>
                  <span
                    className={cn(
                      'shrink-0 w-12 text-center rounded px-1 py-0.5 text-[12px] font-semibold uppercase select-none',
                      lv === 'error'
                        ? 'bg-red-500/20 text-red-300'
                        : lv === 'warn'
                          ? 'bg-amber-500/20 text-amber-300'
                          : 'bg-teal-500/15 text-teal-300',
                    )}
                  >
                    {lv === 'info' ? '提示' : lv === 'warn' ? '警告' : lv === 'error' ? '错误' : lv}
                  </span>
                  <span
                    className={cn(
                      'min-w-0 flex-1 break-all leading-relaxed',
                      lv === 'error'
                        ? 'text-red-200'
                        : lv === 'warn'
                          ? 'text-amber-200'
                          : 'text-zinc-200',
                    )}
                  >
                    {l.message}
                  </span>
                  <button
                    type="button"
                    title="复制此行日志"
                    onClick={() => void copySingleLine(l, idx)}
                    className="shrink-0 rounded p-0.5 text-zinc-500 opacity-0 transition-opacity hover:bg-zinc-800 hover:text-zinc-200 group-hover:opacity-100"
                  >
                    {copiedLine === idx ? <Check className="size-3 text-teal-400" /> : <Copy className="size-3" />}
                  </button>
                </div>
              );
            })
          )}
        </div>

        {!autoScroll && (
          <button
            type="button"
            onClick={scrollToBottom}
            data-action="logs-back-to-bottom"
            className="absolute bottom-4 right-4 z-10 inline-flex items-center gap-1.5 rounded-full border border-teal-500/40 bg-slate-900/95 px-3.5 py-1.5 text-[12px] font-medium text-teal-200 shadow-lg backdrop-blur transition-colors hover:bg-teal-600 hover:text-white"
          >
            <ArrowDown className="size-3.5" />
            {unseenCount > 0 ? `有 ${unseenCount} 条新日志 · 回到底部` : '回到底部'}
          </button>
        )}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Combined Export                                                            */
/* -------------------------------------------------------------------------- */

export function ConfigsAndLogsView({
  mode,
  logs,
  initialLevelFilter,
  plugins = [],
  modelsData = EMPTY_MODELS_DATA,
  onConfigSaved,
  onClearLogs,
  showToast,
}: ConfigsAndLogsViewProps) {
  if (mode === 'configs') {
    return (
      <ConfigsCenter
        plugins={plugins}
        modelsData={modelsData}
        onConfigSaved={onConfigSaved}
        showToast={showToast}
      />
    );
  }
  return <LogsConsole logs={logs} onClearLogs={onClearLogs} showToast={showToast} {...(initialLevelFilter ? { initialLevelFilter } : {})} />;
}
