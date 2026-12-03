/**
 * web/src/views/ConfigCenterView.tsx — Raycast / Apple 风格配置中心。
 * 布局结构：左侧固定分区目录 + 右侧舒适阅读宽度（max-w-3xl）单列排布 + 顶部实时搜索高亮 + 底部浮动未保存提醒条。
 */
import * as React from 'react';
import {
  ArrowRight,
  Brain,
  Check,
  Cpu,
  Database,
  Network,
  Play,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Save,
  Search,
  Send,
  SlidersHorizontal,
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
import { api, cn, errorCopy } from '../lib/utils';
import { isPrivateBypassChatWakePrefix, wakePrefixExamples } from '../lib/wake-prefix';
import type { PrimaryNavId } from '../navigation';
import type { LogEntry, ModelsPayload, PluginItem } from '../types';
import { ConfigsAndLogsView } from './ConfigsAndLogsView';
import { SessionRulesPanel } from './SessionRulesPanel';
import { SandboxPanel } from './SandboxPanel';

const CORE_RULE_MODULES = [
  {
    id: 'adapter-onebot',
    tabLabel: 'OneBot v11',
    title: 'OneBot v11 协议连接',
    subtitle: '管理正向/反向连接地址、访问令牌与断线自动重连参数',
    icon: Network,
  },
  {
    id: 'adapter-telegram',
    tabLabel: 'Telegram Bot',
    title: 'Telegram Bot 接入',
    subtitle: '配置机器人令牌、长轮询超时、群聊开关与白名单',
    icon: Send,
  },
  {
    id: 'governance',
    tabLabel: '会话治理',
    title: '会话治理与限流',
    subtitle: '配置默认限流、陌生会话保护与全局治理参数',
    icon: SlidersHorizontal,
  },
] as const;

const INFRA_CORE_MODULES = [
  {
    id: 'pipeline',
    title: '消息流水线',
    subtitle: '配置消息合并、唤醒与指令前缀、推理限制和回复样式',
    icon: Workflow,
  },
  {
    id: 'llm-router',
    title: '大模型路由器',
    subtitle: '控制请求超时、失败重试退避与多模态识图策略',
    icon: Cpu,
  },
  {
    id: 'embed-builtin',
    title: '内置向量引擎',
    subtitle: '管理内置向量模型的后台推理线程与批处理参数',
    icon: Brain,
  },
  {
    id: 'storage-sqlite',
    title: '本地存储',
    subtitle: '管理本机数据库归档与磁盘占用上限',
    icon: Database,
  },
] as const;

const ALL_RULE_MODULES = [...CORE_RULE_MODULES, ...INFRA_CORE_MODULES] as const;

const SUB_TAB_MODULES: Record<string, readonly string[]> = {
  ai: ['pipeline', 'llm-router', 'embed-builtin'],
  platforms: ['adapter-onebot', 'adapter-telegram'],
  access: ['governance'],
  storage: ['storage-sqlite'],
};

const MODULE_OWNER_NAV: Record<string, { nav: PrimaryNavId; subTab: string; label: string }> = {
  pipeline: { nav: 'config', subTab: 'ai', label: 'AI 与流水线' },
  'llm-router': { nav: 'config', subTab: 'ai', label: 'AI 与流水线' },
  'embed-builtin': { nav: 'config', subTab: 'ai', label: 'AI 与流水线' },
  'adapter-onebot': { nav: 'config', subTab: 'platforms', label: '平台与消息' },
  'adapter-telegram': { nav: 'config', subTab: 'platforms', label: '平台与消息' },
  governance: { nav: 'config', subTab: 'access', label: '访问与限流' },
  'storage-sqlite': { nav: 'system', subTab: 'storage', label: '本地存储' },
};

const SUB_TAB_COPY: Record<string, { title: string; description: string }> = {
  ai: { title: 'AI 与流水线', description: '消息流水线、模型路由与向量引擎的运行时参数' },
  platforms: { title: '平台与消息', description: 'OneBot v11 与 Telegram Bot 接入、连通性检测与重连策略' },
  access: { title: '访问与限流', description: '会话治理、限流与陌生会话保护' },
  'raw-json': { title: '源码配置', description: '直接编辑系统、模型与全部插件的参数文件' },
  storage: { title: '本地存储', description: '记忆库归档、磁盘占用上限与本地缓存策略' },
};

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
    <section className="border-b border-black/[0.08] py-4 dark:border-white/[0.08]">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex items-start gap-2.5">
          <Volume2 className="mt-0.5 size-4 shrink-0 text-zinc-400" />
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              <h2 className="text-[15px] font-semibold tracking-tight text-zinc-950 dark:text-zinc-50">
                语音合成（TTS）
              </h2>
              <span className="inline-flex items-center gap-1.5 text-[12px] text-zinc-600 dark:text-zinc-300">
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
            <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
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

      <div className="mt-3 grid grid-cols-2 gap-2 text-[12px] sm:grid-cols-4">
        <div className="rounded-lg border border-black/[0.06] px-2.5 py-2 dark:border-white/[0.07]">
          <div className="text-zinc-400">音色 / 格式</div>
          <div className="mt-0.5 truncate font-mono text-zinc-900 dark:text-zinc-100">{status.voice} · {status.format}</div>
        </div>
        <div className="rounded-lg border border-black/[0.06] px-2.5 py-2 dark:border-white/[0.07]">
          <div className="text-zinc-400">模型</div>
          <div className="mt-0.5 truncate font-mono text-zinc-900 dark:text-zinc-100">{status.model}</div>
        </div>
        <div className="rounded-lg border border-black/[0.06] px-2.5 py-2 dark:border-white/[0.07]">
          <div className="text-zinc-400">输出模式</div>
          <div className="mt-0.5 text-zinc-900 dark:text-zinc-100">{status.dualOutput ? '文字 + 语音双发' : '仅发语音'}</div>
        </div>
        <div className="rounded-lg border border-black/[0.06] px-2.5 py-2 dark:border-white/[0.07]">
          <div className="text-zinc-400">触发概率 / 字数上限</div>
          <div className="mt-0.5 font-mono text-zinc-900 dark:text-zinc-100">{Math.round(status.triggerProbability * 100)}% · {status.maxChars} 字</div>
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
  const { commandPrefix, chatPrefix } = wakePrefixExamples(draft);
  const privateBypass = isPrivateBypassChatWakePrefix(draft);
  return (
    <div aria-live="polite" className="space-y-1 rounded-[10px] border border-black/[0.07] bg-zinc-50/75 px-3.5 py-2.5 text-[12.5px] text-zinc-600 dark:border-white/[0.08] dark:bg-white/[0.03] dark:text-zinc-300">
      <p>
        指令示例：<code className="break-all text-zinc-900 dark:text-zinc-100">{commandPrefix}人格</code>
        {isDirty && <span className="ml-2 text-zinc-500 dark:text-zinc-400">（未保存）</span>}
      </p>
      <p>
        聊天唤醒：{chatPrefix ? (
          privateBypass ? (
            <>群聊需发送 <code className="break-all text-zinc-900 dark:text-zinc-100">{chatPrefix} 内容</code> 才会触发 AI 回复；私聊与网页私聊可直接发送</>
          ) : (
            <>发送 <code className="break-all text-zinc-900 dark:text-zinc-100">{chatPrefix} 内容</code> 才会触发 AI 回复，网页聊天也适用</>
          )
        ) : '私聊直接发送，群聊可 @Bot 或使用唤醒词'}
      </p>
    </div>
  );
}

export function ConfigCenterView({
  subTab,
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
  const [drafts, setDrafts] = React.useState<Record<string, Record<string, any>>>({});
  const [dirtyMap, setDirtyMap] = React.useState<Record<string, boolean>>({});
  const [savingId, setSavingId] = React.useState<string | null>(null);
  const [savingAll, setSavingAll] = React.useState(false);
  const [runningActionKey, setRunningActionKey] = React.useState<string | null>(null);
  const [needsRestartMap, setNeedsRestartMap] = React.useState<Record<string, boolean>>({});
  const [search, setSearch] = React.useState('');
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

  const handleTestTelegram = async (draft: Record<string, any>) => {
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
    } catch (e: any) {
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

  const visibleModuleIds = React.useMemo(
    () => SUB_TAB_MODULES[subTab] ?? ALL_RULE_MODULES.map((m) => m.id),
    [subTab],
  );
  const visibleModules = ALL_RULE_MODULES.filter((m) => visibleModuleIds.includes(m.id));
  const searchTerm = search.trim().toLowerCase();

  const matchesModule = React.useCallback(
    (mod: (typeof ALL_RULE_MODULES)[number]) => {
      if (!searchTerm) return true;
      const plugin = plugins.find((p) => p.name === mod.id || p.id === mod.id);
      const fields = Object.entries(plugin?.schema?.fields ?? {});
      const haystack = [
        mod.id,
        mod.title,
        mod.subtitle,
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
    return ALL_RULE_MODULES
      .filter((mod) => !visibleModuleIds.includes(mod.id) && matchesModule(mod))
      .map((mod) => ({ mod, owner: MODULE_OWNER_NAV[mod.id] }))
      .filter((item): item is { mod: (typeof ALL_RULE_MODULES)[number]; owner: { nav: PrimaryNavId; subTab: string; label: string } } => Boolean(item.owner));
  }, [searchTerm, visibleModuleIds, matchesModule]);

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
    setSavingId(moduleId);
    try {
      const target = plugin.file || plugin.id;
      const cfg = drafts[moduleId] ?? plugin.config ?? {};
      const res = await api<{ ok: boolean; requiresRestart?: boolean }>(
        'POST',
        `/api/plugins/${encodeURIComponent(target)}/config`,
        { config: cfg },
      );
      setDirtyMap((prev) => ({ ...prev, [moduleId]: false }));
      await onReloadPlugins();
      if (moduleId === 'adapter-telegram') void loadTelegramStatus();
      if (res.requiresRestart) {
        setNeedsRestartMap((prev) => ({ ...prev, [moduleId]: true }));
        showToast(`${plugin.schema?.title || plugin.name} 配置已保存，重启后生效`, 'info');
      } else {
        showToast(`${plugin.schema?.title || plugin.name} 配置已保存并热生效`, 'success');
      }
    } catch (e: any) {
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
    } catch (e: any) {
      showToast(
        errorCopy(`${actionLabel} 执行失败`, '请稍后重试；若持续失败，查看「实时日志」了解原因', e),
        'error',
      );
    } finally {
      setRunningActionKey(null);
    }
  };

  const renderModuleSection = (mod: {
    id: string;
    title: string;
    subtitle: string;
    icon: React.ComponentType<{ className?: string }>;
  }) => {
    const plugin = plugins.find((p) => p.name === mod.id || p.id === mod.id);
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
    const needsRestart = Boolean(needsRestartMap[mod.id]);

    if (!plugin) {
      return (
        <EmptyState
          key={mod.id}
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
      );
    }

    return (
      <section
        key={mod.id}
        id={`cfg-mod-${mod.id}`}
        className={cn(
          'border-b border-black/[0.07] pb-5 dark:border-white/[0.07]',
          isDirty && 'border-amber-400/60 dark:border-amber-500/50',
        )}
      >
        <div className="flex flex-col gap-3 pb-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-2">
            <Icon className="mt-0.5 size-4 shrink-0 text-zinc-400" />
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[15px] font-semibold tracking-tight text-zinc-950 dark:text-zinc-50">
                  {plugin.schema?.title || mod.title}
                </h2>
                {plugin.status !== 'running' && (
                  <span className="text-[12px] text-amber-600 dark:text-amber-400">
                    {plugin.status === 'failed' ? '运行异常' : '已停用'}
                  </span>
                )}
                {isDirty && <span className="text-[12px] text-amber-600 dark:text-amber-400">未保存</span>}
              </div>
              <p className="text-[12px] text-zinc-500 dark:text-zinc-400">{mod.subtitle}</p>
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
                onClick={() => void handleSave(plugin, mod.id)}
              >
                <Save className="size-3" />
                保存
              </Button>
            )}
          </div>
        </div>

        <div className="space-y-4 pt-4">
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
                      · 已保存令牌，开启开关并重启后启动轮询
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

          {plugin.schema ? (
            <SchemaForm
              schema={plugin.schema}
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

  if (subTab === 'raw-json') {
    return (
      <div className="mx-auto max-w-4xl">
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

  if (subTab === 'sessions') {
    return (
      <div className="mx-auto max-w-4xl">
        <SessionRulesPanel showToast={showToast} />
      </div>
    );
  }

  const sandboxVisible = subTab === 'ai' && (!searchTerm || SANDBOX_SEARCH_TEXT.includes(searchTerm));
  const ttsVisible = subTab === 'ai' && (!searchTerm || TTS_SEARCH_TEXT.includes(searchTerm));
  const proactiveVisible = subTab === 'ai' && (!searchTerm || PROACTIVE_SEARCH_TEXT.includes(searchTerm));

  return (
    <div className="mx-auto max-w-4xl pb-20">
      <div className="min-w-0 space-y-5">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-[19px] font-semibold tracking-[-0.02em] text-zinc-950 dark:text-zinc-50">
              {copy.title}
            </h1>
            <p className="mt-0.5 text-[13px] text-zinc-500 dark:text-zinc-400">{copy.description}</p>
          </div>
          <Button
            variant="outline"
            size="xs"
            loading={pluginsLoading}
            onClick={() => {
              void onReloadPlugins();
              if (subTab === 'platforms') void loadTelegramStatus();
            }}
          >
            <RefreshCw className="size-3" />
            刷新状态
          </Button>
        </div>

        {/* 顶部实时搜索与高亮 */}
        <div className="space-y-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索配置项，如 限流 / 超时 / 防抖 / 沙箱"
              aria-label="搜索配置项"
              className="h-9 w-full rounded-[10px] border border-black/[0.09] bg-white pl-9 pr-14 text-[13px] text-zinc-900 outline-none transition-colors placeholder:text-zinc-400 focus:border-[#0f766e] focus:ring-2 focus:ring-[#0f766e]/15 dark:border-white/[0.09] dark:bg-[#14161a] dark:text-zinc-100 dark:focus:border-[#38b2ac] dark:focus:ring-[#38b2ac]/20"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                aria-label="清空搜索"
                className="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer rounded-md px-2 py-0.5 text-[12px] text-zinc-400 hover:bg-black/[0.05] hover:text-zinc-700 dark:hover:bg-white/[0.08] dark:hover:text-zinc-200"
              >
                清空
              </button>
            )}
          </div>

          {otherTabMatches.length > 0 && onNavigate && (
            <div className="flex flex-wrap items-center gap-2 rounded-[10px] border border-[#0f766e]/20 bg-[#0f766e]/[0.05] px-3 py-2 text-[12px] text-zinc-700 dark:border-[#38b2ac]/25 dark:bg-[#38b2ac]/[0.08] dark:text-zinc-200">
              <span className="text-zinc-500 dark:text-zinc-400">其他分区也匹配到：</span>
              {otherTabMatches.map(({ mod, owner }) => (
                <button
                  key={mod.id}
                  type="button"
                  onClick={() => onNavigate(owner.nav, owner.subTab)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-black/[0.09] bg-white px-2 py-0.5 font-medium text-zinc-800 transition-colors hover:border-[#0f766e] hover:text-[#0f766e] dark:border-white/[0.1] dark:bg-[#14161a] dark:text-zinc-200 dark:hover:border-[#38b2ac] dark:hover:text-[#38b2ac]"
                >
                  <span>{mod.title}</span>
                  <span className="opacity-55">({owner.label})</span>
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

        {proactiveVisible && onNavigate && (
          <section className="border-b border-black/[0.08] py-4 dark:border-white/[0.08]">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-2.5">
                <Brain className="mt-0.5 size-4 shrink-0 text-teal-600 dark:text-teal-400" />
                <div className="min-w-0 space-y-1">
                  <h2 className="text-[15px] font-semibold tracking-tight text-zinc-950 dark:text-zinc-50">
                    主动互动策略
                  </h2>
                  <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                    按对话空间独立配置群聊节拍、本地记忆增量、兴趣话题雷达、贴表情/梗图/短句阶梯与负反馈止损。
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

        {pluginsLoading && plugins.length === 0 ? (
          <div className="space-y-4 rounded-[14px] border border-black/[0.08] bg-white p-5 dark:border-white/[0.08] dark:bg-[#14161a]">
            <div className="h-4 w-44 animate-pulse rounded bg-zinc-200/70 dark:bg-zinc-800" />
            <div className="space-y-3 pt-2">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="space-y-2 border-t border-black/[0.05] pt-3 dark:border-white/[0.05]">
                  <div className="h-3 w-28 animate-pulse rounded bg-zinc-200/70 dark:bg-zinc-800" />
                  <div className="h-8 w-full animate-pulse rounded-lg bg-zinc-100 dark:bg-zinc-800/60" />
                </div>
              ))}
            </div>
          </div>
        ) : pluginsError && plugins.length === 0 ? (
          <div className="flex flex-col items-center space-y-3 rounded-[14px] border border-red-200/80 bg-white py-10 text-center dark:border-red-900/60 dark:bg-[#14161a]">
            <span className="flex size-10 items-center justify-center rounded-xl bg-red-50 text-red-600 dark:bg-red-950/50 dark:text-red-400">
              <XCircle className="size-5" />
            </span>
            <div className="max-w-lg space-y-1 px-4">
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">核心模块加载失败</h2>
              <p className="break-all font-mono text-[13px] text-red-600 dark:text-red-400">{pluginsError}</p>
              <p className="text-[13px] text-zinc-500 dark:text-zinc-400">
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
            {filteredModules.length === 0 && !sandboxVisible && !ttsVisible && !proactiveVisible ? (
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
            ) : (
              filteredModules.map((mod) => renderModuleSection(mod))
            )}
          </div>
        )}
      </div>

      {/* 底部浮动未保存提醒条 */}
      {dirtyVisibleIds.length > 0 && (
        <div className="fixed bottom-5 left-1/2 z-40 flex w-[min(30rem,calc(100%-2rem))] -translate-x-1/2 items-center justify-between gap-3 rounded-[14px] border border-black/[0.12] bg-white/95 px-4 py-2.5 text-[13px] shadow-lg backdrop-blur-xl dark:border-white/[0.14] dark:bg-[#181a1f]/95">
          <div className="flex items-center gap-2 text-zinc-800 dark:text-zinc-100">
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
