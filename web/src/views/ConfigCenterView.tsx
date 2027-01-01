/** 配置和记忆设置：跨分类保留草稿，按模块报告写入与生效状态。 */
import * as React from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Brain,
  ChevronDown,
  CircleCheck,
  Clock3,
  Cpu,
  Database,
  Images,
  MessageSquare,
  Play,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Save,
  Search,
  Server,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  ScrollText,
  Volume2,
  Workflow,
  XCircle,
} from 'lucide-react';
import {
  Button,
  EmptyState,
  Input,
  SchemaForm,
} from '../components/ui/coss';
import { api, cn, configActivationFailure, errorCopy, savePluginConfig } from '../lib/utils';
import { SECRET_KEEP_SENTINEL, validatePluginConfigDraft } from '../lib/config-validation';
import { wakePrefixExamples } from '../lib/wake-prefix';
import type { PrimaryNavId } from '../navigation';
import type { ModelsPayload, PluginConfigSchema, PluginItem } from '../types';
import { ConfigVisualEditor } from './ConfigVisualEditors';
import { SessionRulesPanel } from './SessionRulesPanel';
import { SandboxPanel } from './SandboxPanel';
import './memory-settings.css';

import { dirtyModuleIds, mergeResults, saveDrafts, type DraftControls, type DraftEditor, type ModuleResult, type SaveOutcome } from './config-drafts';

type ConfigSectionId = 'ai' | 'access' | 'system';

interface ConfigModuleDef {
  id: string;
  section: ConfigSectionId;
  title: string;
  subtitle: string;
  icon: React.ComponentType<{ className?: string }>;
  custom?: 'system-settings' | 'session-rules';
  searchText?: string;
}

const CONFIG_MODULES: readonly ConfigModuleDef[] = [
  {
    id: 'pipeline',
    section: 'ai',
    title: '消息流水线',
    subtitle: '唤醒、防抖、分段、转发与回复行为',
    icon: Workflow,
  },
  {
    id: 'llm-router',
    section: 'ai',
    title: '对话与识图路由',
    subtitle: '请求超时、失败重试与非视觉模型识图',
    icon: Cpu,
  },
  {
    id: 'embed-builtin',
    section: 'ai',
    title: '内置向量引擎',
    subtitle: '本地向量模型、后台推理线程与批处理',
    icon: Brain,
  },
  {
    id: 'memory-system',
    section: 'ai',
    title: '记忆系统',
    subtitle: '记忆读写、自动学习与整理间隔',
    searchText: '仅读取 仅会话历史 读写与学习 暂停学习',
    icon: Brain,
  },
  {
    id: 'governance',
    section: 'access',
    title: '会话治理与限流',
    subtitle: '统一黑白名单、管理员豁免与陌生会话保护',
    icon: ShieldCheck,
  },
  {
    id: 'approval',
    section: 'access',
    title: '高危操作审批',
    subtitle: '审批超时、默认策略与无人值守行为',
    icon: ShieldAlert,
  },
  {
    id: 'session-rules',
    section: 'access',
    title: '精细会话覆盖',
    subtitle: '按群聊或私聊覆盖唤醒、限流、模型与人格',
    icon: MessageSquare,
    custom: 'session-rules',
    searchText: '会话规则 群聊 私聊 唤醒方式 限流 模型覆盖 人格 禁用插件 精细会话 白名单',
  },
  {
    id: 'system-settings',
    section: 'system',
    title: '系统运行设置',
    subtitle: '时区、代理、镜像、缓存与登录防护',
    icon: Settings2,
    custom: 'system-settings',
    searchText: '系统设置 时区 代理 noProxy 镜像 缓存 登录 限流 反向代理 system settings proxy',
  },
  {
    id: 'logging',
    section: 'system',
    title: '日志与级别',
    subtitle: '默认日志级别、文件日志与轮转上限',
    icon: ScrollText,
  },
  {
    id: 'ext-observability',
    section: 'system',
    title: '用量统计与链路追踪',
    subtitle: '统计保留天数与追踪库容量上限',
    icon: Activity,
  },
  {
    id: 'storage-sqlite',
    section: 'system',
    title: '本地存储',
    subtitle: '数据库路径、归档与本地缓存策略',
    icon: Database,
  },
  {
    id: 'webui',
    section: 'system',
    title: '控制台监听',
    subtitle: '监听地址与端口，修改后需重启生效',
    icon: Server,
  },
];

const MEMORY_EXTENSIONS: readonly ConfigModuleDef[] = [
  { id: 'ext-persona-learn', section: 'ai', title: '表达习惯采样', subtitle: '群聊语料、样本数量和学习方向', icon: MessageSquare },
  { id: 'ext-persona-evolve', section: 'ai', title: '人格演化', subtitle: '生成供审核的人格调整建议，限制调整区块的字数', icon: Brain },
  { id: 'media-runtime', section: 'ai', title: '媒体与表情包', subtitle: '收藏、自动入包和发送权限，独立于长期记忆模式', icon: Images },
];

const SECTION_LABELS: Record<ConfigSectionId, string> = {
  ai: 'AI 与对话',
  access: '访问与治理',
  system: '系统与存储',
};

/** 只在前端配置中心默认折叠的字段；后端 Schema 仍保持字段语义不变。 */
const UI_ADVANCED_FIELDS: Record<string, readonly string[]> = {
  pipeline: ['hookTimeoutMs', 'maxToolTurns', 'llmTimeoutMs', 'toolResultMaxChars'],
  approval: ['defaultPolicy'],
  webui: ['host', 'port'],
};

function schemaWithUiAdvanced(
  schema: PluginConfigSchema | undefined,
  moduleId: string,
): PluginConfigSchema | undefined {
  const advancedKeys = UI_ADVANCED_FIELDS[moduleId];
  if (!schema || !advancedKeys || advancedKeys.length === 0) return schema;
  const preferred = moduleId === 'pipeline'
    ? ['wakePrefixes', 'chatWakePrefix', 'privateWakePrefixRequired', 'wakeWords', 'cooldownMs',
      'segmentedReply', 'replyPrefix', 'replyWithMention', 'uniqueSession', 'debounceMs']
    : [];
  const fields: PluginConfigSchema['fields'] = {};
  for (const key of preferred) if (schema.fields[key]) fields[key] = schema.fields[key];
  Object.assign(fields, schema.fields);
  for (const key of advancedKeys) {
    const field = fields[key];
    if (field) fields[key] = { ...field, advanced: true };
  }
  return { ...schema, fields };
}


const MEMORY_MODES = [
  ['full', '读写与学习', '召回已有记忆，并从新对话中学习。'],
  ['readonly', '仅读取', '可以回忆，不再采样、整理或写入。'],
  ['off', '仅会话历史', '保留近期对话、人格与权限，不使用长期记忆。'],
] as const;

function configuredMode(config: Record<string, unknown>) {
  return config.longTermEnabled === false ? 'off' : config.learningEnabled === false ? 'readonly' : 'full';
}

function modeLabel(mode: ConfigCenterViewProps['memoryMode']) {
  return MEMORY_MODES.find(([id]) => id === mode)?.[1] ?? '状态未知';
}

function intervalLabel(ms: unknown) {
  if (typeof ms !== 'number' || ms < 1000 || ms > 3_600_000 || !Number.isInteger(ms)) return '请检查间隔';
  return ms % 60000 === 0 ? `每 ${ms / 60000} 分钟` : `每 ${ms / 1000} 秒`;
}

function MemoryInterval({ interval, expanded, paused, children }: {
  interval: unknown; expanded: boolean; paused: boolean; children: React.ReactNode;
}) {
  return (
    <details className="memory-interval" open={expanded || undefined}>
      <summary>
        <Clock3 className="size-4" />自动整理间隔
        <span className="ml-auto text-[var(--coss-muted)]">{intervalLabel(interval)}</span>
        <ChevronDown className="size-4" />
      </summary>
      <div className="pb-4">
        {paused && <p className="mb-3 text-xs text-[var(--coss-muted)]">仅在「读写与学习」模式下自动整理。</p>}
        {children}
      </div>
    </details>
  );
}

const SANDBOX_SEARCH_TEXT = '隔离沙箱与工作区 sandbox python bash sidecar 执行超时 单文件上限 群聊普通成员 私聊调用 启用沙箱 权限矩阵'.toLowerCase();
const TTS_SEARCH_TEXT = '语音合成 tts 音色 试听 dualOutput 双发 触发概率 openai_compatible edge_http 语音回复'.toLowerCase();
const PROACTIVE_SEARCH_TEXT = '主动回复 主动互动 2.0 群聊节拍 兴趣话题 记忆增量 贴表情 表情包 负反馈 止损 冷静期 免打扰'.toLowerCase();

interface TtsStatus {
  enabled: boolean;
  provider: string;
  model: string;
  voice: string;
  format: string;
  dualOutput: boolean;
  triggerProbability: number;
  maxChars: number;
  configured: boolean;
}

function TtsQuickPanel({
  onOpenTtsPage,
  onOpenPlugins,
  showToast,
}: {
  onOpenTtsPage?: () => void;
  onOpenPlugins?: () => void;
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
}) {
  const [status, setStatus] = React.useState<TtsStatus | null>(null);
  const [previewText, setPreviewText] = React.useState('你好，这是一条语音合成试听测试。');
  const [previewing, setPreviewing] = React.useState(false);
  const [audioUrl, setAudioUrl] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    try {
      const data = await api<TtsStatus>('GET', '/api/ext/ext-tts/status');
      setStatus(data);
    } catch {
      setStatus(null);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  React.useEffect(() => {
    return () => {
      if (audioUrl) URL.revokeObjectURL(audioUrl);
    };
  }, [audioUrl]);

  const runPreview = async () => {
    const text = previewText.trim();
    if (!text) {
      showToast('请输入试听文本后再试听', 'error');
      return;
    }
    setPreviewing(true);
    try {
      const res = await api<{ ok?: boolean; audioBase64?: string; mimeType?: string; error?: string }>(
        'POST',
        '/api/ext/ext-tts/preview',
        { text },
      );
      if (res.ok === false || !res.audioBase64) {
        throw new Error(res.error || '语音合成未返回音频数据');
      }
      const binary = atob(res.audioBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      const nextUrl = URL.createObjectURL(new Blob([bytes], { type: res.mimeType || 'audio/mpeg' }));
      setAudioUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return nextUrl;
      });
      showToast('试听音频已生成', 'success');
    } catch (err) {
      showToast(errorCopy('语音试听失败', '请检查 TTS 端点配置与网络后重试', err), 'error');
    } finally {
      setPreviewing(false);
    }
  };

  if (!status) return null;

  return (
    <section className="rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-4 shadow-[var(--coss-shadow-xs)]">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex items-start gap-2.5">
          <Volume2 className="mt-0.5 size-4 shrink-0 text-[var(--coss-brand-fg)]" />
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              <h2 className="text-[15px] font-semibold tracking-tight text-[var(--coss-text)]">
                语音合成（TTS）
              </h2>
              <span className="inline-flex items-center gap-1.5 text-[12px] text-[var(--coss-muted)]">
                <span
                  className={cn(
                    'size-1.5 rounded-full',
                    status.enabled && status.configured
                      ? 'bg-emerald-500'
                      : status.enabled
                        ? 'bg-amber-500'
                        : 'bg-zinc-300 dark:bg-zinc-600',
                  )}
                />
                {!status.enabled ? '未启用' : status.configured ? '已就绪' : '缺少端点配置'}
              </span>
            </div>
            <p className="text-[12px] leading-relaxed text-[var(--coss-muted)]">
              将回复合成为语音发往 QQ 语音段或 WebChat 播放器；支持文字+语音双发与概率触发。
            </p>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button variant="ghost" size="xs" onClick={() => void load()}>
            <RefreshCw className="size-3" />
            刷新
          </Button>
          {onOpenTtsPage && (
            <Button variant="brand" size="xs" onClick={onOpenTtsPage}>
              打开语音合成页
            </Button>
          )}
          {onOpenPlugins && (
            <Button variant="outline" size="xs" onClick={onOpenPlugins}>
              前往插件配置
            </Button>
          )}
        </div>
      </div>

      <div className="mt-3.5 grid grid-cols-2 gap-2 text-[12px] sm:grid-cols-4">
        <div className="rounded-[10px] bg-[var(--coss-surface-subtle)] px-3 py-2">
          <div className="text-[var(--coss-muted)]">音色 / 格式</div>
          <div className="mt-0.5 truncate font-mono text-[var(--coss-text)]">{status.voice} · {status.format}</div>
        </div>
        <div className="rounded-[10px] bg-[var(--coss-surface-subtle)] px-3 py-2">
          <div className="text-[var(--coss-muted)]">模型</div>
          <div className="mt-0.5 truncate font-mono text-[var(--coss-text)]">{status.model}</div>
        </div>
        <div className="rounded-[10px] bg-[var(--coss-surface-subtle)] px-3 py-2">
          <div className="text-[var(--coss-muted)]">输出模式</div>
          <div className="mt-0.5 text-[var(--coss-text)]">{status.dualOutput ? '文字 + 语音双发' : '仅发语音'}</div>
        </div>
        <div className="rounded-[10px] bg-[var(--coss-surface-subtle)] px-3 py-2">
          <div className="text-[var(--coss-muted)]">触发概率 / 字数上限</div>
          <div className="mt-0.5 font-mono text-[var(--coss-text)]">{Math.round(status.triggerProbability * 100)}% · {status.maxChars} 字</div>
        </div>
      </div>

      <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
        <Input
          inputSize="sm"
          value={previewText}
          onChange={(e) => setPreviewText(e.target.value)}
          placeholder="输入一段试听文案…"
          aria-label="语音试听文案"
          className="sm:flex-1"
        />
        <Button
          variant="outline"
          size="sm"
          loading={previewing}
          disabled={!status.configured}
          onClick={() => void runPreview()}
        >
          <Play className="size-3.5" />
          合成试听
        </Button>
      </div>
      {audioUrl && (
        <div className="mt-2.5">
          <audio controls autoPlay src={audioUrl} className="h-9 w-full max-w-sm rounded-lg" />
        </div>
      )}
    </section>
  );
}

export interface ConfigCenterViewProps {
  routeOwners: string[];
  memoryMode?: 'full' | 'readonly' | 'off';
  subTab: string;
  plugins: PluginItem[];
  pluginsLoading: boolean;
  pluginsError: string | null;
  modelsData: ModelsPayload;
  onReloadPlugins: () => Promise<void>;
  onOpenExtByName: (pluginName: string) => void;
  onNavigate?: (nav: PrimaryNavId, subTab?: string) => void;
  onRestart: () => Promise<void>;
  onConfigSaved?: (name: string) => void | Promise<void>;
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
}

function WakePrefixPreview({ draft, isDirty }: { draft: Record<string, unknown>; isDirty: boolean }) {
  const { commandPrefix, chatPrefix, groupWakePrefixRequired, privateWakePrefixRequired } = wakePrefixExamples(draft);
  const chatExample = <code className="break-all text-zinc-900 dark:text-zinc-100">{chatPrefix} 你好</code>;
  return (
    <div aria-live="polite" className="space-y-1 rounded-[10px] border border-black/[0.07] bg-zinc-50/75 px-3.5 py-2.5 text-[12.5px] text-zinc-600 dark:border-white/[0.08] dark:bg-white/[0.03] dark:text-zinc-300">
      <p>
        指令示例：<code className="break-all text-zinc-900 dark:text-zinc-100">{commandPrefix}人格</code>
        {isDirty && <span className="ml-2 text-zinc-500 dark:text-zinc-400">（未保存）</span>}
      </p>
      <p>
        群聊对话：{groupWakePrefixRequired
          ? <>需带组合唤醒词，例如 {chatExample}</>
          : <>可发送 {chatExample}、@机器人或回复机器人消息</>}
      </p>
      <p>
        私聊（含网页私聊）：{privateWakePrefixRequired
          ? <>对话示例 {chatExample}，指令使用上方示例的唤醒词</>
          : '对话和指令均可直接发送'}
      </p>
    </div>
  );
}

function SystemSettingsModule({
  onDirtyChange, onConfigSaved, editorRef, onSave, saving,
}: DraftControls & Pick<ConfigCenterViewProps, 'onConfigSaved'>) {
  const [data, setData] = React.useState<Record<string, unknown>>({});
  const [loadedText, setLoadedText] = React.useState('');
  const [configLoading, setConfigLoading] = React.useState(true);
  const [configLoadError, setConfigLoadError] = React.useState('');
  const loadSeqRef = React.useRef(0);

  const load = React.useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setConfigLoading(true);
    setConfigLoadError('');
    try {
      const res = await api<{ data?: unknown }>('GET', '/api/configs/system.json');
      if (seq !== loadSeqRef.current) return;
      if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
        throw new Error('系统设置内容不是对象');
      }
      const next = res.data as Record<string, unknown>;
      const text = JSON.stringify(next, null, 2);
      setData(next);
      setLoadedText(text);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setConfigLoadError(errorCopy('读取系统设置失败', '请点击重试；若仍失败，刷新页面或查看实时日志', err));
    } finally {
      if (seq === loadSeqRef.current) setConfigLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const dirty = !configLoading && !configLoadError && JSON.stringify(data, null, 2) !== loadedText;
  React.useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  const canSaveConfig = Boolean(!configLoading && !configLoadError && dirty && !saving);

  React.useImperativeHandle(editorRef, () => ({
    discard: () => setData(JSON.parse(loadedText) as Record<string, unknown>),
    save: async () => {
      if (configLoading || configLoadError || !dirty) throw new Error('系统设置尚未就绪');
      const res = await api<{ data?: unknown; requiresRestart?: boolean }>(
        'PUT',
        '/api/configs/system.json',
        { data },
      );
      const saved = res.data && typeof res.data === 'object' && !Array.isArray(res.data)
        ? (res.data as Record<string, unknown>)
        : data;
      const text = JSON.stringify(saved, null, 2);
      setData(saved);
      setLoadedText(text);
      try {
        await onConfigSaved?.('system.json');
        return { requiresRestart: res.requiresRestart };
      } catch {
        return { requiresRestart: res.requiresRestart, warning: '系统设置已保存，但刷新失败，请刷新页面确认状态。' };
      }
    },
  }));

  if (configLoading) {
    return (
      <div className="flex min-h-64 items-center justify-center rounded-[14px] border border-black/[0.08] bg-white text-[13px] text-zinc-400 dark:border-white/[0.08] dark:bg-[#14161a]">
        正在读取系统设置…
      </div>
    );
  }

  if (configLoadError) {
    return (
      <div className="flex flex-col items-start gap-3 rounded-[14px] border border-red-200/80 bg-red-50/70 px-4 py-4 text-[13px] text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-300">
        <div className="flex items-start gap-2">
          <XCircle className="mt-0.5 size-4 shrink-0" />
          <span>{configLoadError}</span>
        </div>
        <Button variant="outline" size="xs" loading={configLoading} onClick={() => void load()}>
          <RefreshCw className="size-3" />
          重试读取
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <fieldset disabled={saving} className="min-w-0">
        <ConfigVisualEditor
          fileName="system.json"
          data={data}
          onChange={(next) => {
            if (next && typeof next === 'object' && !Array.isArray(next)) {
              setData(next as Record<string, unknown>);
            }
          }}
        />
      </fieldset>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-black/[0.07] px-3.5 py-2.5 dark:border-white/[0.08]">
        <span className="text-[12px] text-zinc-500 dark:text-zinc-400">
          {dirty ? '有未保存修改' : '当前设置已同步'}
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            variant="ghost"
            size="xs"
            disabled={!dirty || saving}
            onClick={() => { if (window.confirm('还原未保存的系统设置？')) setData(JSON.parse(loadedText) as Record<string, unknown>); }}
          >
            <RotateCcw className="size-3" />
            还原
          </Button>
          <Button variant="brand" size="xs" loading={saving} disabled={!canSaveConfig} onClick={onSave}>
            <Save className="size-3" />
            保存系统设置
          </Button>
        </div>
      </div>
    </div>
  );
}

export function ConfigCenterView({
  subTab,
  memoryMode,
  routeOwners,
  plugins,
  pluginsLoading,
  pluginsError,
  modelsData,
  onReloadPlugins,
  onOpenExtByName,
  onNavigate,
  onRestart,
  onConfigSaved,
  showToast,
}: ConfigCenterViewProps) {
  const [drafts, setDrafts] = React.useState<Record<string, Record<string, unknown>>>({});
  const [invalidJson, setInvalidJson] = React.useState<Record<string, Record<string, string>>>({});
  const [editorDirty, setEditorDirty] = React.useState<Record<string, boolean>>({});
  const [savingId, setSavingId] = React.useState<string | null>(null);
  const saving = savingId !== null;
  const saveLock = React.useRef(false);
  const [runningActionKey, setRunningActionKey] = React.useState<string | null>(null);
  const [results, setResults] = React.useState<Record<string, ModuleResult>>({});
  const [search, setSearch] = React.useState('');
  const [selection, setSelection] = React.useState<Record<string, string>>({ ai: 'pipeline' });
  const system = React.useRef<DraftEditor>(null);
  const rules = React.useRef<DraftEditor>(null);
  const sandbox = React.useRef<DraftEditor>(null);
  const editors: Record<string, React.RefObject<DraftEditor | null>> = {
    'system-settings': system, 'session-rules': rules, 'ext-sandbox': sandbox,
  };
  const isMemory = subTab === 'memory';
  React.useEffect(() => {
    setSearch('');
  }, [subTab]);

  const availableModules = React.useMemo(() => CONFIG_MODULES.filter((mod) => {
    if (mod.id === 'memory-system') return routeOwners.includes('memory-system');
    if (mod.id === 'session-rules') return routeOwners.includes('ext-session-rules');
    if (mod.id === 'ext-observability') return routeOwners.includes('ext-observability');
    return true;
  }), [routeOwners]);
  const visibleModules = React.useMemo(() => {
    if (!isMemory) return availableModules.filter((module) => module.section === subTab);
    const extensions = MEMORY_EXTENSIONS.filter((mod) => plugins.some((plugin) =>
      (plugin.name === mod.id || plugin.id === mod.id) && plugin.enabled && plugin.schema && !plugin.configHidden));
    return [...CONFIG_MODULES.filter((mod) => mod.id === 'memory-system'), ...extensions];
  }, [subTab, availableModules, isMemory, plugins]);
  const visibleModuleIds = React.useMemo(() => visibleModules.map((module) => module.id), [visibleModules]);
  const searchTerm = search.trim().toLowerCase();

  const matchesModule = React.useCallback(
    (mod: ConfigModuleDef) => {
      if (!searchTerm) return true;
      const plugin = plugins.find((p) => p.name === mod.id || p.id === mod.id);
      const fields = Object.entries(plugin?.schema?.fields ?? {});
      const haystack = [
        mod.id,
        mod.title,
        mod.subtitle,
        mod.searchText ?? '',
        isMemory && mod.id === 'memory-system' ? '长期记忆模式 自动整理间隔 只读' : '',
        plugin?.schema?.title ?? '',
        ...fields.flatMap(([key, field]) => [key, String(field.label ?? ''), String(field.help ?? ''), String(field.group ?? '')]),
      ].join(' ').toLowerCase();
      return haystack.includes(searchTerm);
    },
    [searchTerm, plugins, isMemory],
  );

  const filteredModules = React.useMemo(
    () => visibleModules.filter(matchesModule),
    [visibleModules, matchesModule],
  );

  const otherTabMatches = React.useMemo(() => {
    if (!searchTerm || isMemory) return [];
    return availableModules
      .filter((mod) => !visibleModuleIds.includes(mod.id) && matchesModule(mod))
      .map((mod) => ({
        mod,
        owner: {
          nav: 'config' as const,
          subTab: mod.section,
          label: SECTION_LABELS[mod.section],
        },
      }));
  }, [searchTerm, visibleModuleIds, matchesModule, availableModules, isMemory]);

  const dirtyMap = { ...editorDirty };
  for (const id of [...Object.keys(drafts), ...Object.keys(invalidJson)]) dirtyMap[id] = true;
  const dirtyIds = dirtyModuleIds(dirtyMap);
  const anyDirty = dirtyIds.length > 0 || saving;
  const title = (id: string) => id === 'ext-sandbox' ? '隔离沙箱' :
    [...CONFIG_MODULES, ...MEMORY_EXTENSIONS].find(mod => mod.id === id)?.title ?? id;
  const findPlugin = (id: string) => plugins.find((plugin) => plugin.name === id || plugin.id === id);
  const memory = isMemory ? findPlugin('memory-system') : undefined;
  const savedMode = memory?.schema?.fields.longTermEnabled && memory.schema.fields.learningEnabled &&
    !memory.configHidden && !results['memory-system']?.warning ? configuredMode(memory.config) : undefined;
  const modePending = Boolean(memoryMode && savedMode && savedMode !== memoryMode && memory?.status === 'running');
  const chooseModule = (id: string) => {
    setSelection((prev) => ({ ...prev, [subTab]: id }));
  };
  const activeModule = filteredModules.find((mod) => mod.id === selection[subTab])
    ?? filteredModules[0];
  // 自有编辑器持有本地表单状态，切换分类或搜索时只隐藏，不销毁草稿。
  const [visitedEditors, setVisitedEditors] = React.useState<string[]>([]);
  const editorId = activeModule?.custom;
  React.useEffect(() => {
    if (editorId) setVisitedEditors((prev) => prev.includes(editorId) ? prev : [...prev, editorId]);
  }, [editorId]);
  const refresh = () => {
    void onReloadPlugins().then(() => {
      setResults(prev => Object.fromEntries(Object.entries(prev).map(([id, item]) =>
        [id, editors[id] ? item : { ...item, warning: undefined }])));
    }).catch(() => showToast('状态刷新失败，请稍后重试', 'error'));
  };

  const saveModule = async (id: string): Promise<SaveOutcome> => {
    if (invalidJson[id]) throw new Error('请修正格式无效的 JSON 后再保存');
    if (editors[id]) {
      const editor = editors[id].current;
      if (!editor) throw new Error('编辑器不可用，请重新打开此分类');
      return editor.save();
    }
    const plugin = findPlugin(id);
    const cfg = drafts[id];
    if (!plugin?.schema || plugin.configHidden || !cfg) throw new Error('配置不可用，请刷新状态后重试');
    const validationError = validatePluginConfigDraft(plugin.schema, cfg);
    if (validationError) throw new Error(`请检查配置字段并修正后重试。${validationError}`);
    const target = plugin.file || plugin.id;
    const res = await savePluginConfig('POST', `/api/plugins/${encodeURIComponent(target)}/config`, { config: cfg })
      .catch(error => { throw new Error(errorCopy('保存配置失败', '请检查填写项后重试；若仍失败，刷新页面再试', error)); });
    if (res.activationFailed) throw new Error(configActivationFailure(res));
    return { requiresRestart: res.requiresRestart };
  };

  const save = async (ids: string[], all = false) => {
    if (saveLock.current || !ids.length) return;
    saveLock.current = true;
    setSavingId(all ? 'all' : ids[0]);
    try {
      const batch = await saveDrafts(ids, saveModule);
      const written = batch.filter(item => !item.failure && !editors[item.id]);
      if (written.length) {
        try {
          await onReloadPlugins();
        } catch {
          for (const item of written) {
            item.warning = [item.warning, '配置已保存，但控制台刷新失败。请刷新页面确认运行状态。'].filter(Boolean).join(' ');
          }
        }
        setDrafts(prev => {
          const next = { ...prev };
          for (const { id } of written) if (prev[id] === drafts[id]) delete next[id];
          return next;
        });
      }
      setResults(prev => mergeResults(prev, batch));
      const failed = batch.filter(item => item.failure).length;
      const warnings = batch.filter(item => item.warning).length;
      const restart = batch.filter(item => item.requiresRestart).length;
      const message = [`已保存 ${batch.length - failed} 项`, failed && `${failed} 项未保存`,
        warnings && `${warnings} 项需检查`, restart && `${restart} 项需重启`].filter(Boolean).join('，');
      if (failed || warnings) showToast(`${message}。请查看页面上方的模块提示后重试。`, 'error');
      else showToast(message, restart ? 'info' : 'success');
    } finally {
      saveLock.current = false;
      setSavingId(null);
    }
  };

  const controls = (id: string): DraftControls => ({
    editorRef: editors[id], saving,
    onSave: () => void save([id]),
    onDirtyChange: dirty => setEditorDirty(prev => Boolean(prev[id]) === dirty ? prev : { ...prev, [id]: dirty }),
  });

  const handleDiscardDirty = () => {
    if (saveLock.current || !window.confirm(`还原以下模块的未保存修改？${dirtyIds.map(title).join('、')}`)) return;
    for (const id of dirtyIds) editors[id]?.current?.discard();
    setDrafts({});
    setInvalidJson({});
    setEditorDirty({});
    setResults(prev => Object.fromEntries(Object.entries(prev).filter(([, item]) => !item.failure || item.requiresRestart)
      .map(([id, item]) => [id, { ...item, failure: undefined }])));
    showToast('已还原未保存的修改', 'info');
  };

  const handleRunAction = async (plugin: PluginItem, actionId: string, actionLabel: string) => {
    const key = `${plugin.name}:${actionId}`;
    setRunningActionKey(key);
    try {
      const res = await api<{ ok?: boolean; message?: string }>(
        'POST',
        `/api/plugins/${encodeURIComponent(plugin.name)}/actions/${encodeURIComponent(actionId)}`,
      );
      showToast(res.message || `${actionLabel} 执行完成`, 'success');
    } catch (e: unknown) {
      showToast(
        errorCopy(`${actionLabel} 执行失败`, '请稍后重试；若持续失败，查看「实时日志」了解原因', e),
        'error',
      );
    } finally {
      setRunningActionKey(null);
    }
  };

  const renderModuleSection = (mod: ConfigModuleDef) => {
    const plugin = plugins.find((p) => p.name === mod.id || p.id === mod.id);
    let uiSchema = schemaWithUiAdvanced(plugin?.schema, mod.id);
    const Icon = mod.icon;
    const draft = drafts[mod.id] ?? plugin?.config ?? {};
    const memorySettings = mod.id === 'memory-system' && uiSchema?.fields.longTermEnabled && uiSchema.fields.learningEnabled;
    const selectedMode = configuredMode(draft);
    const related = isMemory && mod.id !== 'memory-system';
    const learning = related && mod.id !== 'media-runtime';
    const isDirty = Boolean(dirtyMap[mod.id]);
    const validationError = invalidJson[mod.id] ? '请修正格式无效的 JSON 后再保存'
      : isDirty ? validatePluginConfigDraft(plugin?.schema, draft) : null;
    const intervalSearch = isMemory && Boolean(searchTerm) && '自动整理间隔'.includes(searchTerm);
    if (memorySettings && uiSchema) {
      const fields = { ...uiSchema.fields };
      delete fields.longTermEnabled;
      delete fields.learningEnabled;
      const interval = fields.distillIntervalMs;
      const intervalMatch = searchTerm && interval && ['distillIntervalMs', interval.label, interval.help, interval.group]
        .some(text => text?.toLowerCase().includes(searchTerm));
      if (selectedMode !== 'full' && !(isMemory && (intervalMatch || intervalSearch || validationError))) delete fields.distillIntervalMs;
      uiSchema = { ...uiSchema, fields };
    }
    const fieldFilterTerm = searchTerm && Object.entries(uiSchema?.fields ?? {}).some(([key, field]) =>
      [key, field.label, field.help, field.group].some(text => text?.toLowerCase().includes(searchTerm)))
      ? searchTerm : '';
    const stale = Boolean(results[mod.id]?.warning);
    const editDraft = (next: Record<string, unknown>) => {
      if (saveLock.current || stale) return;
      setDrafts(prev => {
        const updated = { ...prev, [mod.id]: next };
        if (JSON.stringify(next) === JSON.stringify(plugin?.config)) delete updated[mod.id];
        return updated;
      });
    };
    if (mod.custom === 'session-rules') {
      return (
        <section
          key={mod.id}
          id={`cfg-mod-${mod.id}`}
          className="min-w-0"
        >
          <SessionRulesPanel showToast={showToast} {...controls(mod.id)} />
        </section>
      );
    }

    if (mod.custom === 'system-settings') {
      return (
        <section
          key={mod.id}
          id={`cfg-mod-${mod.id}`}
          className="min-w-0"
        >
          <div className="mb-4 flex items-start gap-2.5">
            <Icon className="mt-0.5 size-4 shrink-0 text-[var(--coss-brand-fg)]" />
            <div>
              <h2 className="text-[15px] font-semibold tracking-tight text-[var(--coss-text)]">
                {mod.title}
              </h2>
              <p className="text-[12px] text-[var(--coss-muted)]">{mod.subtitle}</p>
            </div>
          </div>
          <SystemSettingsModule
            {...controls(mod.id)}
            onConfigSaved={onConfigSaved}
          />
        </section>
      );
    }

    if (!plugin) {
      return (
        <div key={mod.id}>
          <EmptyState
            icon={<Icon className="size-5" />}
            title={`核心模块「${mod.title}」未加载`}
            description="请点「重新加载」；仍失败就查看「实时日志」确认内核启动是否报错。"
            action={
              <Button variant="outline" size="xs" loading={pluginsLoading} onClick={refresh}>
                <RefreshCw className="size-3.5" />
                重新加载
              </Button>
            }
          />
        </div>
      );
    }

    const fieldsForm = uiSchema && !plugin.configHidden && Object.keys(uiSchema.fields).length > 0 && (
      <SchemaForm
        schema={uiSchema}
        moduleId={mod.id}
        value={draft}
        invalidJsonDrafts={invalidJson[mod.id] ?? {}}
        onInvalidJson={(invalid, fields) => {
          setInvalidJson(prev => {
            const next = { ...prev };
            if (invalid) next[mod.id] = fields;
            else delete next[mod.id];
            return next;
          });
        }}
        onChange={(next) => {
          // 清空新输入的令牌应恢复保留标记，而不是覆盖原有密钥。
          for (const [key, field] of Object.entries(uiSchema.fields)) {
            if ('secret' in field && field.secret && plugin.config[key] === SECRET_KEEP_SENTINEL && next[key] === '') {
              next[key] = SECRET_KEEP_SENTINEL;
            }
          }
          editDraft(next);
        }}
        modelsData={modelsData}
        columns={1}
        filterTerm={fieldFilterTerm}
      />
    );
    const moduleHeader = (
        <div className={isMemory ? 'memory-section-head' : 'flex flex-col gap-3 border-b border-[var(--coss-border)] pb-4 sm:flex-row sm:items-start sm:justify-between'}>
          {!related && <div className="flex items-start gap-2.5">
            <Icon className="mt-0.5 size-4 shrink-0 text-[var(--coss-brand-fg)]" />
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[15px] font-semibold tracking-tight text-[var(--coss-text)]">
                  {isMemory ? '长期记忆模式' : plugin.schema?.title || mod.title}
                </h2>
                {plugin.status !== 'running' && (
                  <span className="text-[12px] text-amber-600 dark:text-amber-400">
                    {plugin.status === 'failed' ? '运行异常' : '已停用'}
                  </span>
                )}
                {isDirty && <span className="text-[12px] text-amber-600 dark:text-amber-400">未保存</span>}
              </div>
              <p className="text-[12px] text-[var(--coss-muted)]">{isMemory ? '保存并重启后生效' : mod.subtitle}</p>
            </div>
          </div>}

          <div className="flex flex-wrap items-center gap-1.5 sm:justify-end">
            {plugin.hasPage && (
              <Button variant="outline" size="xs" onClick={() => onOpenExtByName(plugin.name)}>
                <ArrowRight className="size-3" />
                打开{plugin.pageTitle || '扩展页'}
              </Button>
            )}
            {plugin.actions?.map((act) => {
              const actionKey = `${plugin.name}:${act.id}`;
              return (
                <Button
                  key={act.id}
                  variant="secondary"
                  size="xs"
                  loading={runningActionKey === actionKey}
                  onClick={() => void handleRunAction(plugin, act.id, act.label)}
                >
                  <Play className="size-3" />
                  {act.label}
                </Button>
              );
            })}
            {plugin.schema && !plugin.configHidden && (
              <Button
                variant="brand"
                size="xs"
                loading={savingId === mod.id}
                disabled={!isDirty || Boolean(validationError) || saving}
                onClick={() => void save([mod.id])}
              >
                <Save className="size-3" />
                保存
              </Button>
            )}
          </div>
        </div>
    );
    const section = (
      <section key={mod.id} id={related ? undefined : `cfg-mod-${mod.id}`}
        className={isMemory ? 'memory-section' : 'min-w-0'}>
        {!related && moduleHeader}
        <div className={related ? 'space-y-4' : 'space-y-4 pt-4'}>
          {validationError && <p role="alert" className="text-[13px] text-red-700 dark:text-red-300">{validationError}</p>}
          {plugin.error && (
            <div className="rounded-[10px] border border-red-200/80 bg-red-50/80 px-3.5 py-2 text-[13px] text-red-700 dark:border-red-900/60 dark:bg-red-950/35 dark:text-red-300">
              模块运行出错：{plugin.error}。请点「重新加载」；若持续失败，查看「实时日志」。
            </div>
          )}

          {mod.id === 'pipeline' && <WakePrefixPreview draft={draft} isDirty={isDirty} />}
          {learning && memoryMode !== 'full' && (
            <p className="text-xs text-[var(--coss-muted)]">可提前配置。仅在「读写与学习」模式下生效。</p>
          )}

          {uiSchema && !plugin.configHidden ? (
            <fieldset disabled={saving || stale} className="min-w-0">
              {memorySettings && <div className="mb-4 space-y-3">
                <div className={isMemory ? 'memory-choices' : 'grid gap-2 sm:grid-cols-3'} role="group" aria-label="长期记忆模式">
                  {MEMORY_MODES.map(([id, label, help]) => (
                    <button type="button" key={id} aria-pressed={selectedMode === id}
                      className={isMemory ? 'memory-choice' : cn('cursor-pointer rounded-xl border p-3 text-left', selectedMode === id
                        ? 'border-[var(--coss-brand-border)] bg-[var(--coss-brand-soft)] text-[var(--coss-brand-fg)]'
                        : 'border-[var(--coss-border)] hover:bg-[var(--coss-surface-subtle)]')}
                      onClick={() => {
                        if (id === selectedMode) return;
                        const next: Record<string, unknown> = { ...draft, longTermEnabled: id !== 'off', learningEnabled: id === 'full' };
                        if (isMemory && id === savedMode) {
                          for (const key of ['longTermEnabled', 'learningEnabled'] as const) {
                            if (!Object.hasOwn(plugin.config, key)) delete next[key];
                            else next[key] = plugin.config[key];
                          }
                        }
                        editDraft(next);
                      }}>
                      <strong className="text-sm font-semibold">{label}</strong>
                      {isMemory && selectedMode === id && <CircleCheck className="size-4" />}
                      <span className="mt-1 block text-xs leading-relaxed text-[var(--coss-muted)]">{help}</span>
                    </button>
                  ))}
                </div>
                <p className="text-xs leading-relaxed text-[var(--coss-muted)]">{isMemory
                  ? '三种模式都保留会话历史。暂停学习期间的对话，恢复后也不会补学。'
                  : '保存并重启后生效。暂停学习期间的对话不会在恢复后补学。'}</p>
              </div>}
              {isMemory && memorySettings && uiSchema.fields.distillIntervalMs ? <MemoryInterval
                interval={draft.distillIntervalMs === undefined ? uiSchema.fields.distillIntervalMs?.default : draft.distillIntervalMs}
                paused={selectedMode !== 'full'}
                expanded={Boolean(fieldFilterTerm || intervalSearch)}>
                {fieldsForm}
              </MemoryInterval> : fieldsForm}
            </fieldset>
          ) : (
            <p className="text-[12.5px] leading-relaxed text-zinc-500 dark:text-zinc-400">
              此模块暂未提供可编辑的配置。请刷新状态或检查模块是否已加载。
            </p>
          )}
        </div>
        {related && moduleHeader}
      </section>
    );
    if (!related) return section;
    const relatedStatus = plugin.status !== 'running' ? (plugin.status === 'failed' ? '运行异常' : '已停用')
      : !learning ? '重启生效'
      : memoryMode && memoryMode !== 'full' ? '学习暂停'
      : draft.enabled === false ? '配置关闭' : '配置开启';
    return (
      <details key={mod.id} id={`cfg-mod-${mod.id}`} className="memory-related"
        open={searchTerm || plugin.error ? true : undefined}>
        <summary>
          <Icon className="size-4 text-[var(--coss-brand-fg)]" />
          <span className="min-w-0">
            <strong className="block text-sm font-semibold">{plugin.schema?.title || mod.title}</strong>
            <span className="text-xs text-[var(--coss-muted)]">{mod.subtitle}</span>
          </span>
          <span className="memory-related-status">
            {isDirty && <span className="text-[var(--coss-warning-fg)]">{validationError ? '请检查设置' : '未保存'}</span>}
            {relatedStatus}
          </span>
          <ChevronDown className="size-4" />
        </summary>
        {section}
      </details>
    );
  };

  const renderListItem = (mod: ConfigModuleDef) => {
    const Icon = mod.icon;
    const selected = activeModule?.id === mod.id;
    return (
      <button
        key={mod.id}
        type="button"
        aria-pressed={selected}
        onClick={() => chooseModule(mod.id)}
        className={cn(
          'flex shrink-0 cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-[13px] transition-colors md:w-full',
          selected ? 'bg-[var(--coss-brand-soft)] font-semibold text-[var(--coss-brand-fg)] ring-1 ring-inset ring-[var(--coss-brand-border)]'
            : 'text-[var(--coss-text)] hover:bg-[var(--coss-surface)]',
        )}
      >
        <Icon className="size-4 shrink-0" />
        <span className="min-w-0">
          {mod.title}
        </span>
        {dirtyMap[mod.id] && (
          <span aria-label="未保存" className="ml-auto size-2 shrink-0 rounded-full bg-amber-500" />
        )}
      </button>
    );
  };

  const sandboxVisible = subTab === 'ai' && (!searchTerm || SANDBOX_SEARCH_TEXT.includes(searchTerm));
  const ttsVisible = subTab === 'ai' && (!searchTerm || TTS_SEARCH_TEXT.includes(searchTerm));
  const proactiveVisible = subTab === 'ai' && Boolean(onNavigate) && (!searchTerm || PROACTIVE_SEARCH_TEXT.includes(searchTerm));
  const hasToolMatches = sandboxVisible || ttsVisible || proactiveVisible;
  const renderAiTools = () => (
    <div className="space-y-4">
      {proactiveVisible && onNavigate && (
        <section className="rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] px-4 py-4 shadow-[var(--coss-shadow-xs)]">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-2.5">
              <Brain className="mt-0.5 size-4 shrink-0 text-[var(--coss-brand-fg)]" />
              <div className="min-w-0 space-y-1">
                <h2 className="text-[15px] font-semibold tracking-tight text-[var(--coss-text)]">
                  主动互动策略
                </h2>
                <p className="text-[12px] leading-relaxed text-[var(--coss-muted)]">
                  按对话空间独立配置群聊节拍、本地记忆增量、兴趣话题雷达与负反馈止损。
                </p>
              </div>
            </div>
            <Button
              variant="outline"
              size="xs"
              className="shrink-0"
              onClick={() => onNavigate('cognitive', 'wm')}
            >
              前往按空间配置
              <ArrowRight className="size-3" />
            </Button>
          </div>
        </section>
      )}
      <div hidden={!sandboxVisible}><SandboxPanel showToast={showToast} {...controls('ext-sandbox')} /></div>
      {ttsVisible && (
        <TtsQuickPanel
          onOpenTtsPage={() => onOpenExtByName('ext-tts')}
          onOpenPlugins={onNavigate ? () => onNavigate('extensions', 'installed') : undefined}
          showToast={showToast}
        />
      )}
    </div>
  );

  return (
    <div data-config-dirty={anyDirty} data-view={isMemory ? 'memory-settings' : undefined}
      className={isMemory ? 'memory-settings' : 'mx-auto max-w-6xl pb-20'}>
      <div className={isMemory ? 'memory-layout' : 'min-w-0 space-y-5'}>
        <div className={isMemory ? 'contents' : 'flex flex-wrap items-center justify-between gap-2'}>
          {isMemory ? <div className="memory-status" role="status">
            <span><Activity className="size-4 text-[var(--coss-brand-fg)]" />当前生效 <strong>{modeLabel(memoryMode)}</strong></span>
            {modePending && <span className="text-[var(--coss-warning-fg)]">待重启 <strong>{modeLabel(savedMode)}</strong></span>}
            {drafts['memory-system'] && configuredMode(drafts['memory-system']) !== savedMode && (
              <span className="text-[var(--coss-brand-fg)]">未保存 <strong>{modeLabel(configuredMode(drafts['memory-system']))}</strong></span>
            )}
          </div> : <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-xl font-semibold tracking-tight text-[var(--coss-text)]">
              {SECTION_LABELS[subTab as ConfigSectionId]}
            </h1>
          </div>}
          <Button
            variant="outline"
            size="sm"
            loading={pluginsLoading}
            disabled={saving}
            onClick={refresh}
          >
            <RefreshCw className="size-3.5" />
            刷新状态
          </Button>
        </div>

        {/* 顶部实时搜索与高亮 */}
        <div className={isMemory ? 'memory-search' : 'space-y-2'}>
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-[var(--coss-muted)]" />
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={isMemory ? '搜索记忆设置' : '搜索配置项（含高级设置），如限流、超时、防抖'}
              aria-label="搜索配置项"
              className="h-9 w-full rounded-[10px] border border-[var(--coss-border-strong)] bg-[var(--coss-input-bg)] pl-9 pr-14 text-[13px] text-[var(--coss-text)] outline-none transition-[border-color,box-shadow] placeholder:text-[var(--coss-muted)]/70 focus:border-[var(--coss-brand)] focus:ring-2 focus:ring-[var(--coss-ring)]"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                aria-label="清空搜索"
                className="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer rounded-md px-2 py-0.5 text-[12px] text-[var(--coss-muted)] hover:bg-[var(--coss-surface-subtle)] hover:text-[var(--coss-text)]"
              >
                清空
              </button>
            )}
          </div>
          {searchTerm && !isMemory && (
            <p className="px-1 text-[12px] text-[var(--coss-muted)]">
              已同时搜索折叠的高级设置；匹配字段会自动展开并高亮。
            </p>
          )}

          {otherTabMatches.length > 0 && onNavigate && (
            <div className="flex flex-wrap items-center gap-2 rounded-[10px] border border-[var(--coss-brand-border)] bg-[var(--coss-brand-soft)] px-3 py-2 text-[12px] text-[var(--coss-text)]">
              <span className="text-[var(--coss-muted)]">其他分区也匹配到：</span>
              {otherTabMatches.map(({ mod, owner }) => (
                <button
                  key={mod.id}
                  type="button"
                  onClick={() => {
                    setSelection((prev) => ({ ...prev, [owner.subTab]: mod.id }));
                    onNavigate(owner.nav, owner.subTab);
                  }}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--coss-border)] bg-[var(--coss-surface)] px-2 py-0.5 font-medium text-[var(--coss-text)] transition-colors hover:border-[var(--coss-brand-border)] hover:text-[var(--coss-brand-fg)]"
                >
                  <span>{mod.title}</span>
                  <span className="opacity-60">({owner.label})</span>
                  <ArrowRight className="size-3" />
                </button>
              ))}
            </div>
          )}
        </div>
        <div aria-live="polite" className={isMemory ? 'memory-notices' : 'space-y-2 text-[13px]'}>
          {Object.values(results).map(item => (item.failure || item.warning || (item.requiresRestart && !(modePending && item.id === 'memory-system'))) && (
            <div key={item.id} role={item.failure || item.warning ? 'alert' : 'status'} className="rounded-xl border border-[var(--coss-border)] p-3">
              <strong>{title(item.id)}：</strong>
              {item.failure && <span className="text-red-600">未保存。{item.failure}</span>}
              {item.warning && <span className="text-red-600">{item.warning}</span>}
              {item.requiresRestart && <span className="text-amber-700 dark:text-amber-300"><AlertTriangle className="inline size-4" /> 已保存的配置需重启后生效。</span>}
            </div>
          ))}
          {(modePending || Object.values(results).some(item => item.requiresRestart)) && (
            <>
              {isMemory && anyDirty && <span>请先保存或还原修改，再重启。</span>}
              <Button variant="outline" size="xs" disabled={anyDirty} onClick={() => void onRestart()}>
                <RotateCw className="size-3" />立即重启
              </Button>
            </>
          )}
        </div>
        {pluginsError && plugins.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-red-200/80 bg-red-50/80 px-4 py-2.5 text-[13px] text-red-700 dark:border-red-900/60 dark:bg-red-950/35 dark:text-red-300">
            <div className="flex min-w-0 items-center gap-2">
              <XCircle className="size-4 shrink-0" />
              <span className="break-all">刷新核心模块状态失败：{pluginsError}</span>
            </div>
            <Button variant="outline" size="xs" loading={pluginsLoading} onClick={refresh}>
              <RefreshCw className="size-3" />
              重新加载
            </Button>
          </div>
        )}

        {pluginsLoading && plugins.length === 0 ? (
          <div className="space-y-4 rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-5">
            <div className="h-4 w-44 animate-pulse rounded bg-[var(--coss-surface-subtle)]" />
            <div className="space-y-3 pt-2">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="space-y-2 border-t border-[var(--coss-border)] pt-3">
                  <div className="h-3 w-28 animate-pulse rounded bg-[var(--coss-surface-subtle)]" />
                  <div className="h-8 w-full animate-pulse rounded-lg bg-[var(--coss-surface-subtle)]/70" />
                </div>
              ))}
            </div>
          </div>
        ) : pluginsError && plugins.length === 0 ? (
          <div className="flex flex-col items-center space-y-3 rounded-[14px] border border-red-200/80 bg-[var(--coss-surface)] py-10 text-center dark:border-red-900/60">
            <span className="flex size-10 items-center justify-center rounded-xl bg-red-50 text-red-600 dark:bg-red-950/50 dark:text-red-400">
              <XCircle className="size-5" />
            </span>
            <div className="max-w-lg space-y-1 px-4">
              <h2 className="text-sm font-semibold text-[var(--coss-text)]">核心模块加载失败</h2>
              <p className="break-all font-mono text-[13px] text-red-600 dark:text-red-400">{pluginsError}</p>
              <p className="text-[13px] text-[var(--coss-muted)]">
                请确认后端服务正常运行或登录会话未过期，然后点击下方按钮重试。
              </p>
            </div>
            <Button variant="default" size="sm" loading={pluginsLoading} onClick={refresh}>
              <RefreshCw className="size-3.5" />
              重新加载
            </Button>
          </div>
        ) : (
          <div className={cn('grid min-w-0 overflow-clip rounded-2xl border border-[var(--coss-border)] bg-[var(--coss-surface)] shadow-[var(--coss-shadow-xs)]', !isMemory && 'md:grid-cols-[13.5rem_minmax(0,1fr)]')}>
            {!isMemory && (
              <aside className="min-w-0 border-b border-[var(--coss-border)] bg-[var(--coss-surface-subtle)] p-3 md:border-r md:border-b-0">
                <div className="space-y-2 md:sticky md:top-3">
                  <div className="flex flex-wrap items-center justify-between gap-1 px-1 py-1">
                    <h2 className="text-xs font-semibold text-[var(--coss-muted)]">配置分类</h2>
                  </div>
                  <nav aria-label="配置分类" className="flex gap-1 overflow-x-auto p-px md:flex-col">
                    {filteredModules.map(renderListItem)}
                    {!filteredModules.length && (
                      <p className="px-2 py-2 text-xs text-[var(--coss-muted)]">
                        没有匹配项
                      </p>
                    )}
                  </nav>
                </div>
              </aside>
            )}
            <div className={isMemory ? 'min-w-0' : 'min-w-0 p-4 sm:p-5'}>
              {availableModules.filter((mod) => mod.custom && (editorId === mod.custom || visitedEditors.includes(mod.custom))).map((mod) => (
                <div key={mod.id} hidden={editorId !== mod.custom}>{renderModuleSection(mod)}</div>
              ))}
              {isMemory && filteredModules.length ? (
                <div className="memory-modules">{filteredModules.map(renderModuleSection)}</div>
              ) : activeModule ? !activeModule.custom && renderModuleSection(activeModule) : !hasToolMatches && (
                <EmptyState icon={<Search className="size-5" />} title={`未匹配到「${search.trim()}」`}
                  description={isMemory ? '试试「学习」「仅读取」「表情包」等关键词。' : '试试「限流」「超时」「防抖」等关键词。'}
                  action={<Button variant="outline" size="sm" onClick={() => setSearch('')}>清空搜索</Button>} />
              )}
              {!isMemory && (
                <details hidden={!hasToolMatches} open={searchTerm ? true : undefined} className="mt-5 border-t border-[var(--coss-border)] pt-4">
                  <summary className="cursor-pointer text-[13px] font-medium text-[var(--coss-text)]">扩展工具与运行环境 · 沙箱、语音反馈与主动互动</summary>
                  <div className="mt-3.5">{renderAiTools()}</div>
                </details>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 底部浮动未保存提醒条 */}
      {anyDirty && (
        <div className="fixed bottom-20 md:bottom-5 left-1/2 z-30 flex w-[min(30rem,calc(100%-2rem))] -translate-x-1/2 flex-wrap items-center justify-between gap-2 rounded-[14px] border border-[var(--coss-border-strong)] bg-[var(--coss-surface)]/95 px-4 py-2.5 text-[13px] shadow-[var(--coss-shadow-md)] backdrop-blur-xl">
          <div className="flex items-center gap-2 text-[var(--coss-text)]">
            <span className="size-2 rounded-full bg-amber-500" />
            <span className="font-medium" role="status">{saving ? '正在保存…' : `有 ${dirtyIds.length} 个模块修改尚未保存：${dirtyIds.map(title).join('、')}`}</span>
          </div>
          <div className="ml-auto flex items-center gap-1.5">
            <Button variant="ghost" size="xs" disabled={saving} onClick={handleDiscardDirty}>
              <RotateCcw className="size-3" />
              还原
            </Button>
            <Button variant="brand" size="xs" loading={savingId === 'all'} disabled={saving} onClick={() => void save(dirtyIds, true)}>
              <Save className="size-3" />
              全部保存
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
