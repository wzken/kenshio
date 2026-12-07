/**
 * web/src/views/ConfigCenterView.tsx — Raycast / Apple 风格配置中心。
 * 布局结构：五分区导航 + 分区模块卡片 + 单模块聚焦编辑 + 顶部实时搜索高亮 + 底部浮动未保存提醒条。
 */
import * as React from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Brain,
  Check,
  Cpu,
  Database,
  ListChecks,
  MessageSquare,
  Network,
  Play,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Save,
  Search,
  Send,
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
import { validatePluginConfigDraft } from '../lib/config-validation';
import { wakePrefixExamples } from '../lib/wake-prefix';
import type { PrimaryNavId } from '../navigation';
import type { LogEntry, ModelsPayload, PluginConfigSchema, PluginItem } from '../types';
import { ConfigsAndLogsView } from './ConfigsAndLogsView';
import { ConfigVisualEditor } from './ConfigVisualEditors';
import { SessionRulesPanel } from './SessionRulesPanel';
import { SandboxPanel } from './SandboxPanel';

type ConfigSectionId = 'ai' | 'platforms' | 'access' | 'system';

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
    subtitle: '蒸馏扫描间隔',
    icon: Brain,
  },
  {
    id: 'adapter-onebot',
    section: 'platforms',
    title: 'OneBot v11 协议连接',
    subtitle: '正向/反向连接、访问令牌与自动重连',
    icon: Network,
  },
  {
    id: 'adapter-telegram',
    section: 'platforms',
    title: 'Telegram Bot 接入',
    subtitle: '机器人令牌、长轮询、群聊与本地媒体映射',
    icon: Send,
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

const SECTION_LABELS: Record<ConfigSectionId, string> = {
  ai: 'AI 与对话',
  platforms: '平台与接入',
  access: '访问与治理',
  system: '系统与存储',
};

const SUB_TAB_COPY: Record<string, { title: string; description: string }> = {
  ai: { title: 'AI 与对话', description: '高频对话策略默认展开，分段裁剪、引用护栏与本地向量模型收进高级设置' },
  platforms: { title: '平台与接入', description: '保存连接策略后自动热更新；连接参数变化时平滑重连，无需整机重启' },
  access: { title: '访问与治理', description: '统一黑白名单、管理员豁免、审批策略与精细会话覆盖' },
  system: { title: '系统与存储', description: '运行设置、日志轮转、追踪容量、本地数据库与控制台监听' },
  'raw-json': { title: '源码配置', description: '直接编辑可用的系统和插件参数文件' },
};

/** 只在前端配置中心默认折叠的字段；后端 Schema 仍保持字段语义不变。 */
const UI_ADVANCED_FIELDS: Record<string, readonly string[]> = {
  'adapter-onebot': [
    'preAckEmoji',
    'actionTimeoutMs',
    'handshakeTimeoutMs',
    'reconnectBaseMs',
    'reconnectMaxMs',
    'heartbeatTimeoutMs',
  ],
  'adapter-telegram': ['preAckEmoji', 'pollTimeoutSec'],
  approval: ['defaultPolicy'],
  webui: ['host', 'port'],
};

function schemaWithUiAdvanced(
  schema: PluginConfigSchema | undefined,
  moduleId: string,
): PluginConfigSchema | undefined {
  const advancedKeys = UI_ADVANCED_FIELDS[moduleId];
  if (!schema || !advancedKeys || advancedKeys.length === 0) return schema;
  const fields: PluginConfigSchema['fields'] = { ...schema.fields };
  for (const key of advancedKeys) {
    const field = fields[key];
    if (field) fields[key] = { ...field, advanced: true };
  }
  return { ...schema, fields };
}

const SECRET_KEEP_SENTINEL = '__KENSHIO_KEEP__';

interface TelegramAdapterStatus {
  enabled: boolean;
  configured: boolean;
  state: 'disabled' | 'connecting' | 'polling' | 'retrying' | 'error' | 'stopped';
  botUsername: string | null;
  botId: string | null;
  lastPollAt: number | null;
  lastError: string | null;
}

interface TelegramTestResult {
  ok: boolean;
  botUsername?: string;
  botId?: string;
  firstName?: string;
  error?: string;
}

const TELEGRAM_STATE_META: Record<
  TelegramAdapterStatus['state'],
  { label: string; dot: string; text: string }
> = {
  polling: { label: '轮询在线', dot: 'bg-emerald-500', text: 'text-emerald-700 dark:text-emerald-400' },
  connecting: { label: '正在连接', dot: 'bg-amber-500', text: 'text-amber-700 dark:text-amber-400' },
  retrying: { label: '重连退避中', dot: 'bg-amber-500', text: 'text-amber-700 dark:text-amber-400' },
  error: { label: '连接异常', dot: 'bg-rose-500', text: 'text-rose-700 dark:text-rose-400' },
  stopped: { label: '已停止', dot: 'bg-zinc-400', text: 'text-zinc-500 dark:text-zinc-400' },
  disabled: { label: '未启用', dot: 'bg-zinc-400', text: 'text-zinc-500 dark:text-zinc-400' },
};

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
  subTab: string;
  plugins: PluginItem[];
  pluginsLoading: boolean;
  pluginsError: string | null;
  modelsData: ModelsPayload;
  logs: LogEntry[];
  onReloadPlugins: () => Promise<void>;
  onOpenExtByName: (pluginName: string) => void;
  onNavigate?: (nav: PrimaryNavId, subTab?: string) => void;
  onRestart: () => Promise<void>;
  onConfigSaved?: (name: string) => void | Promise<void>;
  onClearLogs: () => Promise<void>;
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
  const [data, setData] = React.useState<Record<string, unknown>>({});
  const [loadedText, setLoadedText] = React.useState('');
  const [configLoading, setConfigLoading] = React.useState(true);
  const [configLoadError, setConfigLoadError] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [requiresRestart, setRequiresRestart] = React.useState(false);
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
  const canSaveConfig = Boolean(!configLoading && !configLoadError && dirty && !saving);

  const save = async () => {
    if (!canSaveConfig) return;
    setSaving(true);
    try {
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
      setRequiresRestart(Boolean(res.requiresRestart));
      await Promise.resolve(onConfigSaved?.('system.json'));
      showToast(res.requiresRestart ? '系统设置已保存，重启后生效' : '系统设置已保存并热更新', 'success');
    } catch (err) {
      showToast(
        errorCopy('保存系统设置失败', '请检查代理地址、缓存上限与登录防护参数后重试', err),
        'error',
      );
    } finally {
      setSaving(false);
    }
  };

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
      {requiresRestart && (
        <div className="flex items-start gap-2 rounded-[10px] border border-amber-200/80 bg-amber-50/75 px-3.5 py-2 text-[13px] text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/35 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>系统设置已保存，部分运行参数将在重启后生效。</span>
        </div>
      )}
      <ConfigVisualEditor
        fileName="system.json"
        data={data}
        readonly={false}
        plugins={plugins}
        modelsData={modelsData}
        onChange={(next) => {
          if (next && typeof next === 'object' && !Array.isArray(next)) {
            setData(next as Record<string, unknown>);
          }
        }}
        showToast={showToast}
      />
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-black/[0.07] px-3.5 py-2.5 dark:border-white/[0.08]">
        <span className="text-[12px] text-zinc-500 dark:text-zinc-400">
          {dirty ? '有未保存修改' : '当前设置已同步'}
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            variant="ghost"
            size="xs"
            disabled={!dirty || saving}
            onClick={() => setData(JSON.parse(loadedText) as Record<string, unknown>)}
          >
            <RotateCcw className="size-3" />
            还原
          </Button>
          <Button variant="brand" size="xs" loading={saving} disabled={!canSaveConfig} onClick={() => void save()}>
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
  routeOwners,
  plugins,
  pluginsLoading,
  pluginsError,
  modelsData,
  logs,
  onReloadPlugins,
  onOpenExtByName,
  onNavigate,
  onRestart,
  onConfigSaved,
  onClearLogs,
  showToast,
}: ConfigCenterViewProps) {
  const [drafts, setDrafts] = React.useState<Record<string, Record<string, unknown>>>({});
  const [dirtyMap, setDirtyMap] = React.useState<Record<string, boolean>>({});
  const [savingId, setSavingId] = React.useState<string | null>(null);
  const [savingAll, setSavingAll] = React.useState(false);
  const [runningActionKey, setRunningActionKey] = React.useState<string | null>(null);
  const [needsRestartMap, setNeedsRestartMap] = React.useState<Record<string, boolean>>({});
  const [search, setSearch] = React.useState('');
  const [activeModuleId, setActiveModuleId] = React.useState<string | null>(null);
  const [telegramStatus, setTelegramStatus] = React.useState<TelegramAdapterStatus | null>(null);
  const [telegramTesting, setTelegramTesting] = React.useState(false);
  const [telegramTestResult, setTelegramTestResult] = React.useState<TelegramTestResult | null>(null);

  const loadTelegramStatus = React.useCallback(async () => {
    try {
      const next = await api<TelegramAdapterStatus>('GET', '/api/adapters/telegram/status');
      setTelegramStatus(next);
    } catch {
      /* 接口不可用时静默跳过，不干扰配置编辑 */
    }
  }, []);

  React.useEffect(() => {
    if (subTab !== 'platforms') return;
    void loadTelegramStatus();
  }, [subTab, loadTelegramStatus]);

  React.useEffect(() => {
    setActiveModuleId(null);
  }, [subTab]);

  const handleTestTelegram = async (draft: Record<string, unknown>) => {
    setTelegramTesting(true);
    setTelegramTestResult(null);
    try {
      const payload: { botToken?: string; apiBaseUrl?: string } = {};
      if (typeof draft.botToken === 'string') {
        const trimmed = draft.botToken.trim();
        if (trimmed && trimmed !== SECRET_KEEP_SENTINEL) payload.botToken = trimmed;
      }
      if (typeof draft.apiBaseUrl === 'string' && draft.apiBaseUrl.trim()) {
        payload.apiBaseUrl = draft.apiBaseUrl.trim();
      }
      const res = await api<TelegramTestResult>('POST', '/api/adapters/telegram/test', payload);
      setTelegramTestResult(res);
      if (res.ok) {
        const who = res.botUsername ? `@${res.botUsername}` : (res.firstName || 'Telegram Bot');
        showToast(`Telegram 连通成功：${who}`, 'success');
      } else {
        showToast(
          errorCopy('Telegram 连通性测试失败', '请检查机器人令牌、网络或代理地址后重试', res.error),
          'error',
        );
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      setTelegramTestResult({ ok: false, error: msg });
      showToast(
        errorCopy('Telegram 连通性测试失败', '请检查后端服务状态与网络连接后重试', e),
        'error',
      );
    } finally {
      setTelegramTesting(false);
    }
  };

  const availableModules = React.useMemo(() => CONFIG_MODULES.filter((mod) => {
    if (mod.id === 'memory-system') return routeOwners.includes('memory-system');
    if (mod.id === 'session-rules') return routeOwners.includes('ext-session-rules');
    if (mod.id === 'ext-observability') return routeOwners.includes('ext-observability');
    return true;
  }), [routeOwners]);
  const visibleModules = React.useMemo(
    () => availableModules.filter((module) => module.section === subTab),
    [subTab, availableModules],
  );
  const visibleModuleIds = React.useMemo(() => visibleModules.map((module) => module.id), [visibleModules]);
  const searchTerm = search.trim().toLowerCase();
  const activeModule = visibleModules.find((module) => module.id === activeModuleId);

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
        plugin?.schema?.title ?? '',
        ...fields.flatMap(([key, field]) => [key, String(field.label ?? ''), String(field.help ?? ''), String(field.group ?? '')]),
      ].join(' ').toLowerCase();
      return haystack.includes(searchTerm);
    },
    [searchTerm, plugins],
  );

  const filteredModules = React.useMemo(
    () => visibleModules.filter(matchesModule),
    [visibleModules, matchesModule],
  );

  const otherTabMatches = React.useMemo(() => {
    if (!searchTerm) return [];
    return availableModules
      .filter((mod) => !visibleModuleIds.includes(mod.id) && matchesModule(mod))
      .map((mod) => ({
        mod,
        owner: {
          nav: 'config' as PrimaryNavId,
          subTab: mod.section,
          label: SECTION_LABELS[mod.section],
        },
      }));
  }, [searchTerm, visibleModuleIds, matchesModule, availableModules]);

  const dirtyVisibleIds = React.useMemo(
    () => visibleModuleIds.filter((id) => Boolean(dirtyMap[id])),
    [visibleModuleIds, dirtyMap],
  );
  const anyDirty = Object.values(dirtyMap).some(Boolean);

  React.useEffect(() => {
    if (!anyDirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [anyDirty]);

  const copy = SUB_TAB_COPY[subTab] ?? SUB_TAB_COPY.ai!;

  React.useEffect(() => {
    setDrafts((prev) => {
      const next = { ...prev };
      for (const modId of visibleModuleIds) {
        if (dirtyMap[modId]) continue;
        const found = plugins.find((p) => p.name === modId || p.id === modId);
        if (found) {
          next[modId] = JSON.parse(JSON.stringify(found.config || {}));
        }
      }
      return next;
    });
  }, [plugins, dirtyMap, visibleModuleIds]);

  const handleSave = async (plugin: PluginItem, moduleId: string) => {
    const cfg = drafts[moduleId] ?? plugin.config ?? {};
    const validationError = validatePluginConfigDraft(plugin.schema, cfg);
    if (validationError) {
      showToast(`请检查配置字段并修正后重试。${validationError}`, 'error');
      return;
    }
    setSavingId(moduleId);
    try {
      const target = plugin.file || plugin.id;
      const res = await savePluginConfig(
        'POST',
        `/api/plugins/${encodeURIComponent(target)}/config`,
        { config: cfg },
      );
      setDirtyMap((prev) => ({ ...prev, [moduleId]: false }));
      let refreshFailed = false;
      try {
        await onReloadPlugins();
      } catch {
        refreshFailed = true;
      }
      if (moduleId === 'adapter-telegram') void loadTelegramStatus();
      if (res.activationFailed) {
        showToast(configActivationFailure(res), 'error');
      } else if (refreshFailed) {
        showToast('配置已保存，但控制台刷新失败。请刷新页面确认运行状态。', 'error');
      } else if (res.requiresRestart) {
        setNeedsRestartMap((prev) => ({ ...prev, [moduleId]: true }));
        showToast(`${plugin.schema?.title || plugin.name} 配置已保存，重启后生效`, 'info');
      } else {
        const hotAction = moduleId === 'adapter-onebot' || moduleId === 'adapter-telegram'
          ? '配置已保存，连接策略已热更新；连接参数变化时已自动重连'
          : `${plugin.schema?.title || plugin.name} 配置已保存并热生效`;
        showToast(hotAction, 'success');
      }
    } catch (e: unknown) {
      showToast(errorCopy('保存配置失败', '请检查填写项后重试；若仍失败，刷新页面再试', e), 'error');
    } finally {
      setSavingId(null);
    }
  };

  const handleSaveAllDirty = async () => {
    if (dirtyVisibleIds.length === 0) return;
    setSavingAll(true);
    try {
      for (const modId of dirtyVisibleIds) {
        const plugin = plugins.find((p) => p.name === modId || p.id === modId);
        if (plugin) await handleSave(plugin, modId);
      }
    } finally {
      setSavingAll(false);
    }
  };

  const handleDiscardDirty = () => {
    setDirtyMap((prev) => {
      const next = { ...prev };
      for (const id of dirtyVisibleIds) next[id] = false;
      return next;
    });
    setDrafts((prev) => {
      const next = { ...prev };
      for (const id of dirtyVisibleIds) {
        const found = plugins.find((p) => p.name === id || p.id === id);
        if (found) next[id] = JSON.parse(JSON.stringify(found.config || {}));
      }
      return next;
    });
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
    const uiSchema = schemaWithUiAdvanced(plugin?.schema, mod.id);
    const Icon = mod.icon;
    const fieldFilterTerm = searchTerm && Object.entries(plugin?.schema?.fields ?? {}).some(([key, field]) =>
      key.toLowerCase().includes(searchTerm) ||
      String(field.label ?? '').toLowerCase().includes(searchTerm) ||
      String(field.help ?? '').toLowerCase().includes(searchTerm) ||
      String(field.group ?? '').toLowerCase().includes(searchTerm))
      ? searchTerm
      : '';
    const draft = drafts[mod.id] ?? plugin?.config ?? {};
    const isDirty = Boolean(dirtyMap[mod.id]);
    const validationError = isDirty ? validatePluginConfigDraft(plugin?.schema, draft) : null;
    const needsRestart = Boolean(needsRestartMap[mod.id]);
    const showBack = Boolean(activeModuleId && !searchTerm);
    const backButton = showBack ? (
      <button
        type="button"
        onClick={() => setActiveModuleId(null)}
        className="mb-3 inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-1 py-0.5 text-[12.5px] font-medium text-[var(--coss-muted)] transition-colors hover:text-[var(--coss-text)]"
      >
        <ArrowLeft className="size-3.5" />
        返回 {SECTION_LABELS[mod.section]} 分区
      </button>
    ) : null;

    if (mod.custom === 'session-rules') {
      return (
        <section
          key={mod.id}
          id={`cfg-mod-${mod.id}`}
          className="rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-5 shadow-[var(--coss-shadow-xs)]"
        >
          {backButton}
          <SessionRulesPanel showToast={showToast} />
        </section>
      );
    }

    if (mod.custom === 'system-settings') {
      return (
        <section
          key={mod.id}
          id={`cfg-mod-${mod.id}`}
          className="rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-5 shadow-[var(--coss-shadow-xs)]"
        >
          {backButton}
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
            plugins={plugins}
            modelsData={modelsData}
            onConfigSaved={onConfigSaved}
            showToast={showToast}
          />
        </section>
      );
    }

    if (!plugin) {
      return (
        <div key={mod.id}>
          {backButton}
          <EmptyState
            icon={<Icon className="size-5" />}
            title={`核心模块「${mod.title}」未加载`}
            description="请点「重新加载」；仍失败就查看「实时日志」确认内核启动是否报错。"
            action={
              <Button variant="outline" size="xs" loading={pluginsLoading} onClick={() => void onReloadPlugins()}>
                <RefreshCw className="size-3.5" />
                重新加载
              </Button>
            }
          />
        </div>
      );
    }

    return (
      <section
        key={mod.id}
        id={`cfg-mod-${mod.id}`}
        className={cn(
          'rounded-[14px] border bg-[var(--coss-surface)] p-5 shadow-[var(--coss-shadow-xs)]',
          isDirty ? 'border-amber-400/70 dark:border-amber-500/60' : 'border-[var(--coss-border)]',
        )}
      >
        {backButton}
        <div className="flex flex-col gap-3 border-b border-[var(--coss-border)] pb-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-2.5">
            <Icon className="mt-0.5 size-4 shrink-0 text-[var(--coss-brand-fg)]" />
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[15px] font-semibold tracking-tight text-[var(--coss-text)]">
                  {plugin.schema?.title || mod.title}
                </h2>
                {plugin.status !== 'running' && (
                  <span className="text-[12px] text-amber-600 dark:text-amber-400">
                    {plugin.status === 'failed' ? '运行异常' : '已停用'}
                  </span>
                )}
                {isDirty && <span className="text-[12px] text-amber-600 dark:text-amber-400">未保存</span>}
              </div>
              <p className="text-[12px] text-[var(--coss-muted)]">{mod.subtitle}</p>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {mod.id === 'adapter-telegram' && (
              <Button
                variant="outline"
                size="xs"
                loading={telegramTesting}
                onClick={() => void handleTestTelegram(draft)}
              >
                <Send className="size-3" />
                测试连通性
              </Button>
            )}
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
            {plugin.schema && (isDirty || savingId === mod.id) && (
              <Button
                variant="brand"
                size="xs"
                loading={savingId === mod.id}
                disabled={Boolean(validationError)}
                onClick={() => void handleSave(plugin, mod.id)}
              >
                <Save className="size-3" />
                保存
              </Button>
            )}
          </div>
        </div>

        <div className="space-y-4 pt-4">
          {validationError && <p role="alert" className="text-[13px] text-red-700 dark:text-red-300">{validationError}</p>}
          {mod.section === 'platforms' && (
            <div className="flex items-start gap-2 rounded-[10px] border border-[var(--coss-brand-border)] bg-[var(--coss-brand-soft)] px-3.5 py-2 text-[12.5px] text-[var(--coss-brand-fg)]">
              <Network className="mt-0.5 size-3.5 shrink-0" />
              <span>保存后自动应用：只改群聊、引用、超时等策略时不断线；连接地址、令牌或端口变化时平滑热重连。</span>
            </div>
          )}
          {mod.id === 'adapter-telegram' && (
            <div className="space-y-2 rounded-[10px] border border-black/[0.07] bg-zinc-50/75 px-3.5 py-2.5 text-[12.5px] dark:border-white/[0.08] dark:bg-white/[0.03]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {(() => {
                    const meta = TELEGRAM_STATE_META[telegramStatus?.state ?? 'disabled'];
                    return (
                      <>
                        <span className={cn('size-2 shrink-0 rounded-full', meta.dot)} />
                        <span className={cn('font-medium', meta.text)}>{meta.label}</span>
                      </>
                    );
                  })()}
                  {telegramStatus?.botUsername && (
                    <span className="font-mono text-[12px] text-zinc-700 dark:text-zinc-200">
                      @{telegramStatus.botUsername}
                    </span>
                  )}
                  {telegramStatus?.configured && !telegramStatus.enabled && (
                    <span className="text-[12px] text-zinc-500 dark:text-zinc-400">
                      · 已保存令牌，开启开关并保存后自动建立轮询
                    </span>
                  )}
                </div>
                {telegramStatus?.lastPollAt && (
                  <span className="font-mono text-[11.5px] tabular-nums text-zinc-400">
                    最近轮询 {new Date(telegramStatus.lastPollAt).toLocaleTimeString('zh-CN', { hour12: false })}
                  </span>
                )}
              </div>
              {telegramStatus?.lastError && (
                <p className="break-all text-[12px] text-rose-600 dark:text-rose-400">
                  最近异常：{telegramStatus.lastError}
                </p>
              )}
              {telegramTestResult && (
                <div
                  className={cn(
                    'flex items-center gap-1.5 text-[12px]',
                    telegramTestResult.ok
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-rose-600 dark:text-rose-400',
                  )}
                >
                  {telegramTestResult.ok ? (
                    <>
                      <Check className="size-3.5 shrink-0" />
                      <span>
                        连通校验通过：
                        {telegramTestResult.botUsername ? `@${telegramTestResult.botUsername}` : telegramTestResult.firstName}
                        {telegramTestResult.botId ? `（ID ${telegramTestResult.botId}）` : ''}
                      </span>
                    </>
                  ) : (
                    <>
                      <XCircle className="size-3.5 shrink-0" />
                      <span className="break-all">连通校验未通过：{telegramTestResult.error || '请检查配置后重试'}</span>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {needsRestart && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-amber-200/80 bg-amber-50/75 px-3.5 py-2 text-[13px] text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/35 dark:text-amber-300">
              <span>配置已保存，部分连接参数需要整机重启后生效。</span>
              <Button variant="outline" size="xs" onClick={() => void onRestart()}>
                <RotateCw className="size-3" />
                立即重启
              </Button>
            </div>
          )}

          {plugin.error && (
            <div className="rounded-[10px] border border-red-200/80 bg-red-50/80 px-3.5 py-2 text-[13px] text-red-700 dark:border-red-900/60 dark:bg-red-950/35 dark:text-red-300">
              模块运行出错：{plugin.error}。请点「重新加载」；若持续失败，查看「实时日志」。
            </div>
          )}

          {mod.id === 'pipeline' && <WakePrefixPreview draft={draft} isDirty={isDirty} />}

          {uiSchema ? (
            <SchemaForm
              schema={uiSchema}
              value={draft}
              onChange={(next) => {
                setDrafts((prev) => ({ ...prev, [mod.id]: next }));
                setDirtyMap((prev) => ({ ...prev, [mod.id]: true }));
              }}
              modelsData={modelsData}
              columns={1}
              filterTerm={fieldFilterTerm}
            />
          ) : (
            <p className="text-[12.5px] leading-relaxed text-zinc-500 dark:text-zinc-400">
              这个模块没有可视化表单，可到「源码配置」直接查看和编辑参数。
            </p>
          )}
        </div>
      </section>
    );
  };

  const renderModuleCard = (mod: ConfigModuleDef) => {
    const plugin = plugins.find((p) => p.name === mod.id || p.id === mod.id);
    const Icon = mod.icon;
    const fields = Object.entries(plugin?.schema?.fields ?? {});
    const requiresRestart = fields.some(([, field]) => field.requiresRestart === true);
    const unavailable = !mod.custom && !plugin;
    const isDirty = Boolean(dirtyMap[mod.id]);
    return (
      <button
        key={mod.id}
        type="button"
        onClick={() => setActiveModuleId(mod.id)}
        className="kenshio-bento-card group flex min-h-36 cursor-pointer flex-col justify-between rounded-[14px] p-4 text-left hover:-translate-y-0.5 hover:border-[var(--coss-brand-border)]"
      >
        <div className="space-y-3">
          <div className="flex items-start justify-between gap-3">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-[10px] border border-[var(--coss-border)] bg-[var(--coss-surface-subtle)] text-[var(--coss-brand-fg)] transition-colors group-hover:bg-[var(--coss-brand-soft)]">
              <Icon className="size-4" />
            </span>
            <ArrowRight className="size-4 text-[var(--coss-muted)] opacity-60 transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--coss-brand-fg)] group-hover:opacity-100" />
          </div>
          <div className="space-y-1">
            <h2 className="text-[14px] font-semibold tracking-tight text-[var(--coss-text)]">
              {plugin?.schema?.title || mod.title}
            </h2>
            <p className="text-[12px] leading-relaxed text-[var(--coss-muted)]">{mod.subtitle}</p>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[12px]">
          {unavailable ? (
            <span className="rounded-md border border-amber-200/80 bg-amber-50 px-1.5 py-0.5 text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300">
              未加载
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-md bg-[var(--coss-surface-subtle)] px-1.5 py-0.5 text-[var(--coss-muted)]">
              <ListChecks className="size-3" />
              {mod.custom === 'session-rules' ? '按会话覆盖' : fields.length > 0 ? `${fields.length} 项参数` : '可视化可用'}
            </span>
          )}
          {requiresRestart && (
            <span className="inline-flex items-center gap-1 rounded-md border border-amber-200/80 bg-amber-50 px-1.5 py-0.5 text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300">
              <RotateCw className="size-3" />
              含需重启项
            </span>
          )}
          {isDirty && (
            <span className="rounded-md border border-amber-300/80 bg-amber-100/70 px-1.5 py-0.5 font-medium text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300">
              未保存
            </span>
          )}
          {plugin && plugin.status !== 'running' && (
            <span className="rounded-md border border-[var(--coss-border)] px-1.5 py-0.5 text-[var(--coss-muted)]">
              {plugin.status === 'failed' ? '运行异常' : '已停用'}
            </span>
          )}
        </div>
      </button>
    );
  };

  if (subTab === 'raw-json') {
    return (
      <div className="mx-auto max-w-5xl space-y-4">
        {onNavigate && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--coss-border)] bg-[var(--coss-surface)] px-4 py-3">
            <p className="text-[13px] text-[var(--coss-muted)]">提供商、任务路由、向量引擎和模型 JSON 在「模型与路由」中配置。</p>
            <Button variant="outline" size="xs" onClick={() => onNavigate('models', 'providers')}>
              前往模型与路由
              <ArrowRight className="size-3" />
            </Button>
          </div>
        )}
        <div className="min-w-0 flex-1">
          <ConfigsAndLogsView
            mode="configs"
            logs={logs}
            plugins={plugins}
            modelsData={modelsData}
            onConfigSaved={onConfigSaved}
            onClearLogs={onClearLogs}
            showToast={showToast}
          />
        </div>
      </div>
    );
  }

  const sandboxVisible = subTab === 'ai' && (!searchTerm || SANDBOX_SEARCH_TEXT.includes(searchTerm));
  const ttsVisible = subTab === 'ai' && (!searchTerm || TTS_SEARCH_TEXT.includes(searchTerm));
  const proactiveVisible = subTab === 'ai' && Boolean(onNavigate) && (!searchTerm || PROACTIVE_SEARCH_TEXT.includes(searchTerm));
  const overviewMode = !searchTerm && !activeModuleId;
  const detailModules = searchTerm ? filteredModules : activeModule ? [activeModule] : [];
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
      {sandboxVisible && <SandboxPanel showToast={showToast} />}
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
    <div className="mx-auto max-w-5xl pb-20">
      <div className="min-w-0 space-y-5">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 className="text-[20px] font-semibold tracking-[-0.02em] text-[var(--coss-text)]">
              {copy.title}
            </h1>
            <p className="mt-1 text-[13px] text-[var(--coss-muted)]">{copy.description}</p>
          </div>
          <Button
            variant="outline"
            size="sm"
            loading={pluginsLoading}
            onClick={() => {
              void onReloadPlugins();
              if (subTab === 'platforms') void loadTelegramStatus();
            }}
          >
            <RefreshCw className="size-3.5" />
            刷新状态
          </Button>
        </div>

        {/* 顶部实时搜索与高亮 */}
        <div className="space-y-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-[var(--coss-muted)]" />
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索全部字段（含高级设置），如 限流 / 超时 / 防抖 / 端口"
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
          {searchTerm && (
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
                  onClick={() => onNavigate(owner.nav, owner.subTab)}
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

        {pluginsError && plugins.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-red-200/80 bg-red-50/80 px-4 py-2.5 text-[13px] text-red-700 dark:border-red-900/60 dark:bg-red-950/35 dark:text-red-300">
            <div className="flex min-w-0 items-center gap-2">
              <XCircle className="size-4 shrink-0" />
              <span className="break-all">刷新核心模块状态失败：{pluginsError}</span>
            </div>
            <Button variant="outline" size="xs" loading={pluginsLoading} onClick={() => void onReloadPlugins()}>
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
            <Button variant="default" size="sm" loading={pluginsLoading} onClick={() => void onReloadPlugins()}>
              <RefreshCw className="size-3.5" />
              重新加载
            </Button>
          </div>
        ) : (
          <div className="space-y-4">
            {detailModules.length === 0 && !(searchTerm && hasToolMatches) && !overviewMode ? (
              <EmptyState
                icon={<Search className="size-5" />}
                title={`本分区未匹配到「${search.trim()}」`}
                description={
                  otherTabMatches.length > 0
                    ? '你可以点击上方提示条直接跳到匹配的分区，或清空搜索查看本页全部项。'
                    : '试试「限流」「超时」「防抖」「重连」等关键词，或清空搜索查看全部模块。'
                }
                action={
                  <Button variant="outline" size="sm" onClick={() => setSearch('')}>
                    清空搜索
                  </Button>
                }
              />
            ) : overviewMode ? (
              <>
                <div
                  className={cn(
                    'grid grid-cols-1 gap-3.5 sm:grid-cols-2',
                    visibleModules.length === 3 && 'lg:grid-cols-3',
                  )}
                >
                  {visibleModules.map(renderModuleCard)}
                </div>
                {subTab === 'ai' && (
                  <details className="rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] px-4 py-3.5 shadow-[var(--coss-shadow-xs)]">
                    <summary className="cursor-pointer select-none text-[13px] font-medium text-[var(--coss-text)]">
                      扩展工具与运行环境
                      <span className="ml-2 text-[12px] font-normal text-[var(--coss-muted)]">
                        沙箱、语音反馈与主动互动
                      </span>
                    </summary>
                    <div className="mt-3.5">
                      {renderAiTools()}
                    </div>
                  </details>
                )}
              </>
            ) : (
              detailModules.map((mod) => renderModuleSection(mod))
            )}
          </div>
        )}
        {searchTerm && hasToolMatches && renderAiTools()}
      </div>

      {/* 底部浮动未保存提醒条 */}
      {dirtyVisibleIds.length > 0 && (
        <div className="fixed bottom-5 left-1/2 z-40 flex w-[min(30rem,calc(100%-2rem))] -translate-x-1/2 items-center justify-between gap-3 rounded-[14px] border border-[var(--coss-border-strong)] bg-[var(--coss-surface)]/95 px-4 py-2.5 text-[13px] shadow-[var(--coss-shadow-md)] backdrop-blur-xl">
          <div className="flex items-center gap-2 text-[var(--coss-text)]">
            <span className="size-2 rounded-full bg-amber-500" />
            <span className="font-medium">有 {dirtyVisibleIds.length} 个模块修改尚未保存</span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button variant="ghost" size="xs" disabled={savingAll} onClick={handleDiscardDirty}>
              <RotateCcw className="size-3" />
              还原
            </Button>
            <Button variant="brand" size="xs" loading={savingAll} onClick={() => void handleSaveAllDirty()}>
              <Save className="size-3" />
              全部保存
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
