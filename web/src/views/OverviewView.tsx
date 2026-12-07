/**
 * web/src/views/OverviewView.tsx — 森林翠绿 Bento 控制台总览（低摩擦一键直达设计）。
 * 布局层次：
 * 1) 标题行 + 清晰主次快捷操作（聊天测试台 / 记忆星图 / 更多）
 * 2) 4 列 Bento KPI 卡片：首卡为深森林绿主视觉状态卡，其余 3 卡带右上角 ↗ 跳转与点阵进度指示
 * 3) 智能行动条（异常/未配置时一键直达修复，健康时提供高频快捷动作）
 * 4) 首次开机 3 步快速开始向导（按需展示）
 * 5) 双栏 Bento 面板：任务模型路由（带语义状态胶囊）+ 扩展工作台
 */
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronRight,
  Compass,
  Cpu,
  MessageSquare,
  MoreHorizontal,
  Puzzle,
  RotateCw,
  ScrollText,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import * as React from 'react';
import { Button, DropdownMenu } from '../components/ui/coss';
import { api, cn, formatUptime } from '../lib/utils';
import { isStandaloneExtensionPage, resolveExtensionIcon, type PrimaryNavId } from '../navigation';
import {
  MODEL_TASK_ROLES,
  type ExtPageMeta,
  type ModelsPayload,
  type ModelTaskRole,
  type PluginItem,
  type StatusData,
} from '../types';

/** 任务路由矩阵只列对话类角色：向量绑定已归属「向量引擎」页，不在总览重复。 */
const TASK_MATRIX_ROLES = MODEL_TASK_ROLES.filter(
  (role) => role !== 'embed_text' && role !== 'embed_vision',
);

const ROLE_META: Record<ModelTaskRole, { title: string; desc: string; optional?: boolean }> = {
  chat: { title: '主力对话', desc: '群聊与私聊主要回复' },
  vision: { title: '视觉多模态', desc: '看图聊天与按需识图' },
  asr: { title: '语音转文字', desc: '语音消息自动转写', optional: true },
  distill: { title: '记忆整理', desc: '提炼长期事实与关联' },
  judge: { title: '意图判断', desc: '判断是否回复与走哪条路径', optional: true },
  coding: { title: '代码与分析', desc: '沙箱脚本与图表处理', optional: true },
  embed_text: { title: '文本语义检索', desc: '记忆库语义召回引擎' },
  embed_vision: { title: '视觉语义检索', desc: '图片与表情包语义检索', optional: true },
};

/** 紧凑点阵健康指示条（借鉴 Alvonia 点阵卡片，一眼分辨覆盖度与异常） */
function DotMatrix({
  total,
  filled,
  failed = 0,
}: {
  total: number;
  filled: number;
  failed?: number;
}) {
  const count = Math.max(4, Math.min(12, total || 6));
  const filledDots = total > 0 ? Math.round((filled / total) * count) : 0;
  const failedDots = total > 0 ? Math.min(count - filledDots, Math.ceil((failed / total) * count)) : 0;
  return (
    <div className="flex items-center gap-1" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => {
        const isFailed = i < failedDots;
        const isFilled = !isFailed && i < failedDots + filledDots;
        return (
          <span
            key={i}
            className={cn(
              'h-2 w-2 rounded-full transition-colors',
              isFailed
                ? 'bg-rose-500'
                : isFilled
                  ? 'bg-[var(--coss-brand)]'
                  : 'bg-black/10 dark:bg-white/10',
            )}
          />
        );
      })}
    </div>
  );
}

export function OverviewView({
  status,
  plugins,
  modelsData,
  onNavigate,
  onOpenExt,
  onRestart,
}: {
  status: StatusData;
  plugins: PluginItem[];
  modelsData: ModelsPayload;
  onNavigate: (nav: PrimaryNavId, subTab?: string) => void;
  onOpenExt: (pg: ExtPageMeta) => void;
  onRestart: () => Promise<void>;
}) {
  const memoryAvailable = status.routeOwners.includes('memory-system');
  const extensionPages = status.pages.filter(isStandaloneExtensionPage);
  const userPlugins = plugins.filter((p) => !p.isCore);
  const corePlugins = plugins.filter((p) => p.isCore);
  const runningUserPlugins = userPlugins.filter((p) => p.enabled && p.status === 'running');
  const failedPlugins = plugins.filter((p) => p.status === 'failed');
  const [sandbox, setSandbox] = React.useState<{
    configured: boolean;
    reachable: boolean;
    workspaceCount: number;
  } | null>(null);
  const [hostStats, setHostStats] = React.useState<{
    process?: { memory?: { rss?: number } };
    host?: { memory?: { usedPercent?: number } };
  } | null>(null);
  const [onboardingDismissed, setOnboardingDismissed] = React.useState<boolean>(() => {
    try {
      return window.localStorage.getItem('kenshio:onboarding-dismissed') === '1';
    } catch {
      return false;
    }
  });
  const [onboardingForced, setOnboardingForced] = React.useState(false);

  const dismissOnboarding = () => {
    setOnboardingDismissed(true);
    setOnboardingForced(false);
    try {
      window.localStorage.setItem('kenshio:onboarding-dismissed', '1');
    } catch { /* ignore */ }
  };

  const reopenOnboarding = () => {
    setOnboardingDismissed(false);
    setOnboardingForced(true);
    try {
      window.localStorage.removeItem('kenshio:onboarding-dismissed');
    } catch { /* ignore */ }
  };

  React.useEffect(() => {
    let alive = true;
    void api<{ configured: boolean; reachable: boolean; workspaceCount: number }>(
      'GET',
      '/api/system/sandbox-status',
    )
      .then((next) => {
        if (alive) setSandbox(next);
      })
      .catch(() => {
        /* 旧后端没有该接口时保持「未检测」，不影响总览其它状态 */
      });
    void api<{
      process?: { memory?: { rss?: number } };
      host?: { memory?: { usedPercent?: number } };
    }>('GET', '/api/system/host-stats')
      .then((next) => {
        if (alive) setHostStats(next);
      })
      .catch(() => {
        /* 接口不可用时不展示资源条 */
      });
    return () => {
      alive = false;
    };
  }, []);

  const endpoints = modelsData.endpoints?.endpoints ?? [];
  const enabledEndpoints = endpoints.filter((e) => e.enabled !== false);
  const catalogEntries = Object.values(modelsData.catalog ?? {});
  const roles = modelsData.endpoints?.roles ?? {};
  const textEmbed = modelsData.endpoints?.embedProfiles?.text;
  const visionEmbed = modelsData.endpoints?.embedProfiles?.vision;
  const multimodalUnified = Boolean(
    visionEmbed &&
    (visionEmbed.modelUid?.trim() || roles.embed_vision?.primary?.trim()) &&
    (textEmbed?.dim ?? 1024) === visionEmbed.dim,
  );

  const readyRoleCount = TASK_MATRIX_ROLES.filter((role) =>
    Boolean(roles[role]?.primary?.trim()),
  ).length;
  const chatModelReady = enabledEndpoints.length > 0 && Boolean(roles.chat?.primary?.trim());
  const onebotPlugin = plugins.find((p) => p.name === 'adapter-onebot');
  const telegramPlugin = plugins.find((p) => p.name === 'adapter-telegram');
  const onebotReady = Boolean(
    onebotPlugin &&
    onebotPlugin.enabled &&
    onebotPlugin.status === 'running' &&
    onebotPlugin.config?.mode &&
    onebotPlugin.config.mode !== 'disabled',
  );
  const telegramReady = Boolean(
    telegramPlugin &&
    telegramPlugin.enabled &&
    telegramPlugin.status === 'running' &&
    telegramPlugin.config?.enabled === true,
  );
  const platformReady = onebotReady || telegramReady;
  const activePlatformsLabel = [onebotReady ? 'OneBot (QQ)' : '', telegramReady ? 'Telegram' : '']
    .filter(Boolean)
    .join(' + ');
  const personaExtPage = (status.pages ?? []).find((p) => p.pluginName === 'ext-persona-evolve');
  const showOnboarding = onboardingForced || (!onboardingDismissed && !chatModelReady);
  const onboardingDoneCount = Number(chatModelReady) + Number(Boolean(personaExtPage)) + Number(platformReady);
  const showPrimaryAlert = !showOnboarding || chatModelReady;

  // 单一高优先级行动建议：把多级排查折叠成总览页 1 键直达
  const primaryAlert = !chatModelReady
    ? {
        tone: 'warn' as const,
        title: enabledEndpoints.length === 0 ? '尚未配置模型提供商' : '主力对话角色尚未绑定模型',
        desc: '绑定主力对话模型后即可在聊天台和群聊中正常回复。',
        cta: enabledEndpoints.length === 0 ? '添加模型源' : '绑定对话模型',
        action: () => onNavigate('models', enabledEndpoints.length > 0 ? 'routing' : 'providers'),
      }
    : failedPlugins.length > 0
      ? {
          tone: 'danger' as const,
          title: `检测到 ${failedPlugins.length} 个插件启动异常`,
          desc: `异常插件：${failedPlugins.map((p) => p.name).slice(0, 3).join('、')}`,
          cta: '前往排查插件',
          action: () => onNavigate('extensions', 'installed'),
        }
      : sandbox?.configured && !sandbox.reachable
        ? {
            tone: 'warn' as const,
            title: '隔离沙箱当前离线',
            desc: '代码执行与文档解析将受限，建议检查沙箱服务连接。',
            cta: '检查沙箱配置',
            action: () => onNavigate('config', 'ai'),
          }
        : null;

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      {/* 标题行：清晰主次动作 */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-[20px] font-semibold tracking-[-0.02em] text-[var(--coss-text)]">
            控制台总览
          </h1>
          <p className="mt-1 text-[13px] text-[var(--coss-muted)]">
            一览运行健康、模型路由与高频入口 · 随时按 <kbd className="rounded border border-[var(--coss-border)] bg-[var(--coss-surface)] px-1.5 py-0.5 font-mono text-[12px] text-[var(--coss-text)]">⌘K</kbd> 跳转
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {chatModelReady && (
            <Button variant="brand" size="sm" onClick={() => onNavigate('chat')}>
              <MessageSquare className="size-3.5" />
              开始对话
            </Button>
          )}
          {memoryAvailable && <Button variant="outline" size="sm" onClick={() => onNavigate('cognitive', 'space')}>
            <Sparkles className="size-3.5" />
            记忆星图
          </Button>}
          <DropdownMenu
            align="end"
            trigger={
              <Button variant="outline" size="icon" aria-label="更多操作" title="更多操作">
                <MoreHorizontal className="size-4" />
              </Button>
            }
            items={[
              {
                id: 'onboarding',
                label: '快速开始向导',
                icon: <Compass className="size-3.5" />,
                onClick: reopenOnboarding,
              },
              {
                id: 'logs',
                label: '查看实时日志',
                icon: <ScrollText className="size-3.5" />,
                onClick: () => onNavigate('observability', 'logs'),
              },
              { separator: true },
              {
                id: 'restart',
                label: '整机重启',
                icon: <RotateCw className="size-3.5" />,
                destructive: true,
                onClick: () => void onRestart(),
              },
            ]}
          />
        </div>
      </div>

      {/* 4 列 Bento KPI 卡片：首卡深森林绿主视觉 + 3 张高可读白卡 */}
      <section className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
        {/* Hero Card：系统在线与核心状态 */}
        <button
          type="button"
          onClick={() => onNavigate(chatModelReady ? 'chat' : 'models', chatModelReady ? undefined : 'providers')}
          className="kenshio-hero-card group flex cursor-pointer flex-col justify-between gap-4 rounded-[14px] p-4 text-left text-white transition-transform duration-150 hover:-translate-y-0.5"
        >
          <div className="flex items-start justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-white/90">
              <span className={cn('size-2 rounded-full', status.safeMode ? 'bg-rose-300' : 'bg-emerald-300')} />
              {status.safeMode ? '安全模式运行' : '系统运行在线'}
            </span>
            <span className="inline-flex size-7 items-center justify-center rounded-full bg-white/15 text-white transition-colors group-hover:bg-white/25">
              <ArrowUpRight className="size-4" />
            </span>
          </div>
          <div>
            <div className="flex items-baseline gap-2">
              <span className="font-mono text-[26px] font-semibold leading-none tracking-tight">
                v{status.version}
              </span>
              <span className="rounded-full bg-white/15 px-2 py-0.5 font-mono text-[12px] text-white/95">
                {formatUptime(status.uptimeSec)}
              </span>
            </div>
            <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[12px] text-white/85">
              <span>{chatModelReady ? '主力对话已就绪' : '待绑定主力模型'}</span>
              {hostStats?.host?.memory?.usedPercent !== undefined && (
                <span className="font-mono opacity-85">
                  · 内存 {Math.round(hostStats.host.memory.usedPercent)}%
                </span>
              )}
            </div>
          </div>
        </button>

        {/* Card 2：模型端点与任务路由覆盖 */}
        <button
          type="button"
          onClick={() => onNavigate('models', 'routing')}
          className="kenshio-bento-card group flex cursor-pointer flex-col justify-between gap-3.5 rounded-[14px] p-4 text-left"
        >
          <div className="flex items-start justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--coss-muted)]">
              <Cpu className="size-3.5 text-[var(--coss-brand-fg)]" />
              模型与路由
            </span>
            <span className="inline-flex size-7 items-center justify-center rounded-full border border-[var(--coss-border)] text-[var(--coss-muted)] transition-colors group-hover:border-[var(--coss-brand-border)] group-hover:bg-[var(--coss-brand-soft)] group-hover:text-[var(--coss-brand-fg)]">
              <ArrowUpRight className="size-3.5" />
            </span>
          </div>
          <div className="space-y-2">
            <div className="flex items-baseline gap-1.5">
              <span className="font-mono text-[26px] font-semibold leading-none tracking-tight text-[var(--coss-text)]">
                {readyRoleCount}
              </span>
              <span className="text-[12.5px] text-[var(--coss-muted)]">/ {TASK_MATRIX_ROLES.length} 角色就绪</span>
            </div>
            <DotMatrix total={TASK_MATRIX_ROLES.length} filled={readyRoleCount} />
            <p className="truncate text-[12px] text-[var(--coss-muted)]">
              {enabledEndpoints.length > 0
                ? `${enabledEndpoints.length} 个端点 · ${catalogEntries.length} 个可用模型`
                : '点此添加首个模型端点'}
            </p>
          </div>
        </button>

        {/* Card 3：记忆与向量引擎 */}
        {memoryAvailable && <button
          type="button"
          onClick={() => onNavigate('cognitive', 'space')}
          className="kenshio-bento-card group flex cursor-pointer flex-col justify-between gap-3.5 rounded-[14px] p-4 text-left"
        >
          <div className="flex items-start justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--coss-muted)]">
              <Sparkles className="size-3.5 text-[var(--coss-brand-fg)]" />
              认知与向量
            </span>
            <span className="inline-flex size-7 items-center justify-center rounded-full border border-[var(--coss-border)] text-[var(--coss-muted)] transition-colors group-hover:border-[var(--coss-brand-border)] group-hover:bg-[var(--coss-brand-soft)] group-hover:text-[var(--coss-brand-fg)]">
              <ArrowUpRight className="size-3.5" />
            </span>
          </div>
          <div className="space-y-2">
            <div className="flex items-baseline gap-1.5">
              <span className="font-mono text-[26px] font-semibold leading-none tracking-tight text-[var(--coss-text)]">
                {textEmbed?.dim ?? 1024}
              </span>
              <span className="text-[12.5px] text-[var(--coss-muted)]">维向量</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="rounded-full bg-[var(--coss-brand-soft)] px-2 py-0.5 text-[12px] font-medium text-[var(--coss-brand-fg)]">
                {multimodalUnified ? '图文同空间' : '文本检索'}
              </span>
              <span className="rounded-full bg-[var(--coss-surface-subtle)] px-2 py-0.5 text-[12px] text-[var(--coss-muted)]">
                沙箱 {!sandbox ? '未检' : !sandbox.configured ? '未配' : sandbox.reachable ? '在线' : '离线'}
              </span>
            </div>
            <p className="truncate text-[12px] text-[var(--coss-muted)]">
              引擎：{textEmbed?.id || '内置 BGE'} · 点此打开星图
            </p>
          </div>
        </button>}

        {/* Card 4：业务插件健康 */}
        <button
          type="button"
          onClick={() => onNavigate('extensions')}
          className="kenshio-bento-card group flex cursor-pointer flex-col justify-between gap-3.5 rounded-[14px] p-4 text-left"
        >
          <div className="flex items-start justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--coss-muted)]">
              <Puzzle className="size-3.5 text-[var(--coss-brand-fg)]" />
              业务插件
            </span>
            <span className="inline-flex size-7 items-center justify-center rounded-full border border-[var(--coss-border)] text-[var(--coss-muted)] transition-colors group-hover:border-[var(--coss-brand-border)] group-hover:bg-[var(--coss-brand-soft)] group-hover:text-[var(--coss-brand-fg)]">
              <ArrowUpRight className="size-3.5" />
            </span>
          </div>
          <div className="space-y-2">
            <div className="flex items-baseline gap-1.5">
              <span className="font-mono text-[26px] font-semibold leading-none tracking-tight text-[var(--coss-text)]">
                {runningUserPlugins.length}
              </span>
              <span className="text-[12.5px] text-[var(--coss-muted)]">/ {userPlugins.length} 运行中</span>
            </div>
            <DotMatrix
              total={userPlugins.length}
              filled={runningUserPlugins.length}
              failed={failedPlugins.length}
            />
            <p
              className={cn(
                'truncate text-[12px]',
                failedPlugins.length > 0
                  ? 'font-medium text-rose-600 dark:text-rose-400'
                  : 'text-[var(--coss-muted)]',
              )}
            >
              {failedPlugins.length > 0
                ? `${failedPlugins.length} 个异常，点此处理`
                : `核心底座 ${corePlugins.length} 个正常`}
            </p>
          </div>
        </button>
      </section>

      {/* 智能洞察与一键行动横幅：语义色与操作按钮对齐 */}
      {primaryAlert && showPrimaryAlert && (
        <div
          className={cn(
            'flex flex-col justify-between gap-3 rounded-[14px] border px-4 py-3.5 sm:flex-row sm:items-center',
            primaryAlert.tone === 'danger'
              ? 'border-rose-500/30 bg-rose-50/85 text-rose-950 dark:border-rose-400/25 dark:bg-rose-950/35 dark:text-rose-100'
              : 'border-amber-500/30 bg-amber-50/85 text-amber-950 dark:border-amber-400/25 dark:bg-amber-950/35 dark:text-amber-100',
          )}
        >
          <div className="flex items-start gap-3">
            <span
              className={cn(
                'mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-xl',
                primaryAlert.tone === 'danger'
                  ? 'bg-rose-600 text-white'
                  : 'bg-amber-600 text-white',
              )}
            >
              <AlertTriangle className="size-4" />
            </span>
            <div>
              <div className="text-[13.5px] font-semibold">{primaryAlert.title}</div>
              <div className="mt-0.5 text-[12.5px] opacity-85">{primaryAlert.desc}</div>
            </div>
          </div>
          <Button
            variant={primaryAlert.tone === 'danger' ? 'destructive' : 'brand'}
            size="sm"
            onClick={primaryAlert.action}
            className="shrink-0"
          >
            {primaryAlert.cta}
            <ArrowRight className="size-3.5" />
          </Button>
        </div>
      )}
      {!primaryAlert && (
        <div className="kenshio-insight-banner flex flex-col justify-between gap-3 rounded-[14px] px-4 py-3 text-white sm:flex-row sm:items-center">
          <div className="flex items-center gap-3">
            <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-xl bg-white/15 text-white">
              <Zap className="size-4" />
            </span>
            <div className="text-[13px]">
              <span className="font-semibold">核心服务运行健康</span>
              <span className="ml-2 text-white/85">
                {platformReady ? `已接入 ${activePlatformsLabel}` : 'WebChat 对话台已就绪'}
                {hostStats?.process?.memory?.rss
                  ? ` · 进程 ${Math.round(hostStats.process.memory.rss / 1024 / 1024)}MB`
                  : ''}
              </span>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => onNavigate('config', 'platforms')}
              className="cursor-pointer rounded-lg bg-white/12 px-2.5 py-1.5 text-[12px] font-medium text-white transition-colors hover:bg-white/22"
            >
              平台接入
            </button>
            <button
              type="button"
              onClick={() => onNavigate('observability', 'logs')}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/12 px-2.5 py-1.5 text-[12px] font-medium text-white transition-colors hover:bg-white/22"
            >
              <Activity className="size-3" />
              实时日志
            </button>
          </div>
        </div>
      )}

      {/* 首次开机 3 步快速开始向导（模型未就绪时自动展开，可随时收起或从右上角重开） */}
      {showOnboarding && (
        <section
          aria-label="首次使用快速开始向导"
          className="kenshio-bento-card rounded-[14px] p-5"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-[14.5px] font-semibold tracking-tight text-[var(--coss-text)]">
                  3 步快速上手
                </h2>
                <span className="rounded-full bg-[var(--coss-brand-soft)] px-2 py-0.5 font-mono text-[12px] font-medium text-[var(--coss-brand-fg)]">
                  已完成 {onboardingDoneCount}/3
                </span>
              </div>
              <p className="mt-0.5 text-[12.5px] text-[var(--coss-muted)]">
                完成模型配置后即可开始对话，也可以按需定制人格记忆与群聊接入。
              </p>
            </div>
            <button
              type="button"
              onClick={dismissOnboarding}
              aria-label="收起快速开始向导"
              className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--coss-muted)] transition-colors hover:bg-[var(--coss-surface-subtle)] hover:text-[var(--coss-text)]"
            >
              <X className="size-4" />
            </button>
          </div>

          <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
            {/* Step 1 */}
            <div className={cn(
              'flex flex-col justify-between gap-3 rounded-xl border p-3.5',
              chatModelReady
                ? 'border-[var(--coss-border)] bg-[var(--coss-surface-subtle)]'
                : 'border-[var(--coss-brand-border)] bg-[var(--coss-brand-soft)]',
            )}>
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--coss-text)]">
                  <span
                    className={cn(
                      'inline-flex size-5 shrink-0 items-center justify-center rounded-full font-mono text-[12px]',
                      chatModelReady
                        ? 'bg-[var(--coss-brand)] text-[var(--coss-brand-btn-fg)]'
                        : 'bg-[var(--coss-brand-soft)] text-[var(--coss-brand-fg)]',
                    )}
                  >
                    {chatModelReady ? <Check className="size-3" /> : '1'}
                  </span>
                  <span>连接首个模型并绑定对话</span>
                </div>
                {!chatModelReady && <div className="text-xs font-medium text-[var(--coss-brand-fg)]">当前步骤</div>}
                <p className="text-[12px] leading-relaxed text-[var(--coss-muted)]">
                  {chatModelReady
                    ? `主力对话已绑定 ${roles.chat?.primary}`
                    : '添加一个模型提供商并探测模型，随后绑定主力对话角色。'}
                </p>
              </div>
              <div>
                <Button
                  variant={chatModelReady ? 'outline' : 'brand'}
                  size="xs"
                  onClick={() => onNavigate('models', enabledEndpoints.length > 0 ? 'routing' : 'providers')}
                >
                  {chatModelReady ? '调整路由' : enabledEndpoints.length > 0 ? '绑定主力对话' : '添加模型源'}
                  <ArrowRight className="size-3" />
                </Button>
              </div>
            </div>

            {/* Step 2 */}
            <div className="flex flex-col justify-between gap-3 rounded-xl border border-[var(--coss-border)] bg-[var(--coss-surface-subtle)] p-3.5">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--coss-text)]">
                  <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-[var(--coss-brand-soft)] font-mono text-[12px] text-[var(--coss-brand-fg)]">
                    2
                  </span>
                  <span>设定角色人格与记忆模式</span>
                </div>
                <p className="text-[12px] leading-relaxed text-[var(--coss-muted)]">
                  编辑说话风格、切换「共用大脑 / 角色独立记忆」，或为角色写入跨会话自我记忆。
                </p>
              </div>
              <div>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() =>
                    personaExtPage ? onOpenExt(personaExtPage) : onNavigate('extensions', 'installed')
                  }
                >
                  打开人格中心
                  <ArrowRight className="size-3" />
                </Button>
              </div>
            </div>

            {/* Step 3 */}
            <div className="flex flex-col justify-between gap-3 rounded-xl border border-[var(--coss-border)] bg-[var(--coss-surface-subtle)] p-3.5">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--coss-text)]">
                  <span
                    className={cn(
                      'inline-flex size-5 shrink-0 items-center justify-center rounded-full font-mono text-[12px]',
                      platformReady
                        ? 'bg-[var(--coss-brand)] text-[var(--coss-brand-btn-fg)]'
                        : 'bg-[var(--coss-brand-soft)] text-[var(--coss-brand-fg)]',
                    )}
                  >
                    {platformReady ? <Check className="size-3" /> : '3'}
                  </span>
                  <span>立即试聊或接入聊天平台</span>
                </div>
                <p className="text-[12px] leading-relaxed text-[var(--coss-muted)]">
                  {platformReady
                    ? `已开启 ${activePlatformsLabel} 接入，也可随时在聊天测试台直接验证。`
                    : '可直接进入聊天测试台验证回复与记忆，或配置 QQ (OneBot) 与 Telegram 接入。'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {chatModelReady && (
                  <Button variant="outline" size="xs" onClick={() => onNavigate('chat')}>
                    进入聊天台
                  </Button>
                )}
                <Button variant="ghost" size="xs" onClick={() => onNavigate('config', 'platforms')}>
                  接入聊天平台
                </Button>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* 双栏 Bento 主体：左任务路由，右扩展工作台（统一分隔线节奏与等高对齐） */}
      <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-12">
        {/* 任务模型路由 Bento 面板 */}
        <section className="kenshio-bento-card flex flex-col rounded-[14px] p-5 lg:col-span-7">
          <div className="mb-3 flex items-end justify-between gap-3">
            <div>
              <h2 className="text-[14.5px] font-semibold tracking-tight text-[var(--coss-text)]">
                任务模型路由
              </h2>
              <p className="mt-0.5 text-[12px] text-[var(--coss-muted)]">
                点击任意角色即可直达绑定主备模型
              </p>
            </div>
            <Button variant="ghost" size="xs" onClick={() => onNavigate('models', 'routing')}>
              全部设置
              <ArrowRight className="size-3" />
            </Button>
          </div>

          <div className="divide-y divide-[var(--coss-border)]">
            {TASK_MATRIX_ROLES.map((role) => {
              const meta = ROLE_META[role];
              const primary = roles[role]?.primary?.trim() || '';
              return (
                <button
                  key={role}
                  type="button"
                  title={`${meta.title}：${primary || '未绑定'}`}
                  onClick={() => onNavigate('models', 'routing')}
                  className="group flex w-full cursor-pointer items-center justify-between gap-3 py-2.5 text-left transition-colors hover:text-[var(--coss-text)]"
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <span
                      className={cn(
                        'size-2 shrink-0 rounded-full',
                        primary ? 'bg-[var(--coss-brand)]' : 'bg-[var(--coss-border-strong)]',
                      )}
                    />
                    <span className="min-w-0">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-[13.5px] font-medium text-[var(--coss-text)]">
                          {meta.title}
                        </span>
                        {meta.optional && !primary && (
                          <span className="rounded bg-[var(--coss-surface-subtle)] px-1.5 py-0.5 text-[12px] text-[var(--coss-muted)]">
                            可选
                          </span>
                        )}
                      </span>
                      <span className="block truncate text-[12px] text-[var(--coss-muted)]">
                        {meta.desc}
                      </span>
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    {primary ? (
                      <span className="max-w-[180px] truncate rounded-full bg-[var(--coss-brand-soft)] px-2.5 py-0.5 font-mono text-[12px] text-[var(--coss-brand-fg)]">
                        {primary}
                      </span>
                    ) : (
                      <span className="rounded-full bg-amber-500/12 px-2.5 py-0.5 text-[12px] font-medium text-amber-800 transition-colors group-hover:bg-amber-500/20 dark:text-amber-300">
                        去绑定 ↗
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        {/* 扩展工作台 Bento 面板 */}
        <section className="kenshio-bento-card flex flex-col rounded-[14px] p-5 lg:col-span-5">
          <div className="mb-3 flex items-end justify-between gap-3">
            <div>
              <h2 className="text-[14.5px] font-semibold tracking-tight text-[var(--coss-text)]">
                扩展工作台
              </h2>
              <p className="mt-0.5 text-[12px] text-[var(--coss-muted)]">
                {extensionPages.length} 个快捷入口
              </p>
            </div>
            <Button variant="ghost" size="xs" onClick={() => onNavigate('extensions')}>
              管理插件
              <ArrowRight className="size-3" />
            </Button>
          </div>

          {extensionPages.length === 0 ? (
            <p className="my-auto py-8 text-center text-[13px] text-[var(--coss-muted)]">
              启用带独立页面的插件后，快捷入口会自动出现在这里。
            </p>
          ) : (
            <div className="flex flex-1 flex-col divide-y divide-[var(--coss-border)]">
              {extensionPages.map((pg) => {
                const Icon = resolveExtensionIcon({
                  pluginName: pg.pluginName,
                  title: pg.title,
                  url: '',
                  ...(pg.icon ? { icon: pg.icon } : {}),
                });
                return (
                  <button
                    key={pg.pluginName}
                    type="button"
                    onClick={() => onOpenExt(pg)}
                    className="group flex w-full cursor-pointer items-center gap-3 py-2.5 text-left transition-colors hover:text-[var(--coss-brand-fg)]"
                  >
                    <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-[var(--coss-surface-subtle)] text-[var(--coss-muted)] transition-colors group-hover:bg-[var(--coss-brand-soft)] group-hover:text-[var(--coss-brand-fg)]">
                      <Icon className="size-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13.5px] font-medium text-[var(--coss-text)] group-hover:text-[var(--coss-brand-fg)]">
                        {pg.title}
                      </span>
                      <span className="block truncate text-[12px] text-[var(--coss-muted)]">
                        {pg.tooltip || pg.pluginName}
                      </span>
                    </span>
                    <ChevronRight className="size-4 shrink-0 text-[var(--coss-muted)] opacity-60 transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--coss-brand-fg)] group-hover:opacity-100" />
                  </button>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
