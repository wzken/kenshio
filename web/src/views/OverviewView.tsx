/**
 * web/src/views/OverviewView.tsx — Raycast / Apple 桌面风格控制台总览。
 * 布局层次：
 * 1) 顶部紧凑单行系统状态条（运行状态 / 模型就绪 / 插件与沙箱健康 + 快捷入口）
 * 2) 中部严格等高对齐的 3 列核心指标区
 * 3) 下方主次分明：8 项任务路由细线矩阵 + 扩展工作台（去除大盒套小盒）
 */
import {
  ArrowRight,
  Check,
  ChevronRight,
  Compass,
  MessageSquare,
  MoreHorizontal,
  RotateCw,
  Sparkles,
  X,
} from 'lucide-react';
import * as React from 'react';
import { Button, DropdownMenu } from '../components/ui/coss';
import { api, cn, formatUptime } from '../lib/utils';
import { resolveExtensionIcon, type PrimaryNavId } from '../navigation';
import {
  TASK_ROLES,
  type ExtPageMeta,
  type ModelsPayload,
  type ModelTaskRole,
  type PluginItem,
  type StatusData,
} from '../types';

/** 任务路由矩阵只列对话类角色：向量绑定已归属「向量引擎」页，不在总览重复。 */
const TASK_MATRIX_ROLES = TASK_ROLES.filter(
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

  const stats = [
    {
      id: 'models',
      label: '模型端点',
      value: String(enabledEndpoints.length),
      unit: '个',
      meta:
        catalogEntries.length > 0
          ? `${catalogEntries.length} 个模型 · ${endpoints
              .map((e) => e.id)
              .slice(0, 3)
              .join(' / ')}`
          : '尚未配置模型端点',
      onClick: () => onNavigate('models'),
    },
    {
      id: 'vectors',
      label: '记忆向量',
      value: String(textEmbed?.dim ?? 1024),
      unit: '维',
      meta: `${multimodalUnified ? '图文同空间' : '文本向量'} · ${textEmbed?.id || '内置引擎'}`,
      onClick: () => onNavigate('cognitive', 'space'),
    },
    {
      id: 'plugins',
      label: '业务插件',
      value: String(runningUserPlugins.length),
      unit: `/ ${userPlugins.length}`,
      meta:
        failedPlugins.length > 0
          ? `${failedPlugins.length} 个插件异常，需要处理`
          : `核心底座 ${corePlugins.length} 个正常`,
      onClick: () => onNavigate('extensions'),
    },
  ];

  return (
    <div className="mx-auto max-w-6xl space-y-8">
      {/* 标题行：一个主行动，其余收进「更多」 */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-[19px] font-semibold tracking-[-0.02em] text-zinc-950 dark:text-zinc-50">
            控制台总览
          </h1>
          <p className="mt-1 text-[13px] text-zinc-500 dark:text-zinc-400">
            运行状态、模型路由与扩展入口 · 按 ⌘K 快速跳转
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => onNavigate('cognitive', 'space')}>
            <Sparkles className="size-3.5" />
            记忆星图
          </Button>
          <Button variant="brand" size="sm" onClick={() => onNavigate('chat')}>
            <MessageSquare className="size-3.5" />
            聊天测试台
          </Button>
          <DropdownMenu
            align="end"
            trigger={
              <Button variant="ghost" size="icon" aria-label="更多操作" title="更多操作">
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

      {/* 状态条：一条信息带，不再套卡片 */}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-y border-black/[0.08] py-2.5 text-[12.5px] dark:border-white/[0.08]">
        <div className="flex items-center gap-2">
          <span className={cn('size-1.5 rounded-full', status.safeMode ? 'bg-rose-500' : 'bg-emerald-500')} />
          <span className="font-medium text-zinc-900 dark:text-zinc-100">
            {status.safeMode ? '安全模式' : '容器在线'}
          </span>
          <span className="font-mono text-[12px] text-zinc-400">
            v{status.version}
            <span className="hidden sm:inline"> · {formatUptime(status.uptimeSec)}</span>
          </span>
        </div>

        <button
          type="button"
          onClick={() => onNavigate('models', 'routing')}
          className="flex cursor-pointer items-center gap-2 text-zinc-600 transition-colors hover:text-zinc-950 dark:text-zinc-300 dark:hover:text-white"
        >
          <span
            className={cn(
              'size-1.5 rounded-full',
              enabledEndpoints.length > 0 ? 'bg-emerald-500' : 'bg-amber-500',
            )}
          />
          模型路由
          <span className="font-mono text-zinc-900 dark:text-zinc-100">
            {readyRoleCount}/{TASK_MATRIX_ROLES.length}
          </span>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('extensions')}
          className="flex cursor-pointer items-center gap-2 text-zinc-600 transition-colors hover:text-zinc-950 dark:text-zinc-300 dark:hover:text-white"
        >
          <span
            className={cn(
              'size-1.5 rounded-full',
              failedPlugins.length > 0 ? 'bg-rose-500' : 'bg-emerald-500',
            )}
          />
          {failedPlugins.length > 0
            ? `插件异常 ${failedPlugins.length} 项`
            : `插件 ${runningUserPlugins.length}/${userPlugins.length}`}
        </button>

        <button
          type="button"
          onClick={() => onNavigate('config', 'ai')}
          title="隔离沙箱与工作区设置"
          className="flex cursor-pointer items-center gap-2 text-zinc-600 transition-colors hover:text-zinc-950 dark:text-zinc-300 dark:hover:text-white"
        >
          <span
            className={cn(
              'size-1.5 rounded-full',
              !sandbox
                ? 'bg-zinc-300 dark:bg-zinc-600'
                : !sandbox.configured
                  ? 'bg-zinc-400'
                  : sandbox.reachable
                    ? 'bg-emerald-500'
                    : 'bg-amber-500',
            )}
          />
          沙箱
          <span className="font-mono text-zinc-900 dark:text-zinc-100">
            {!sandbox ? '未检测' : !sandbox.configured ? '未配置' : sandbox.reachable ? '在线' : '离线'}
          </span>
        </button>

        {hostStats?.host?.memory?.usedPercent !== undefined && (
          <button
            type="button"
            onClick={() => onNavigate('system', 'maintenance')}
            title="查看内存与运行诊断"
            className="flex cursor-pointer items-center gap-2 text-zinc-600 transition-colors hover:text-zinc-950 dark:text-zinc-300 dark:hover:text-white"
          >
            <span>内存</span>
            <span className="font-mono tabular-nums text-zinc-900 dark:text-zinc-100">
              {Math.round(hostStats.host.memory.usedPercent)}%
              {hostStats.process?.memory?.rss
                ? ` · 进程 ${Math.round(hostStats.process.memory.rss / 1024 / 1024)}MB`
                : ''}
            </span>
          </button>
        )}
      </div>

      {/* 首次开机 3 步快速开始向导（模型未就绪时自动展开，可随时收起或从右上角重开） */}
      {showOnboarding && (
        <section
          aria-label="首次使用快速开始向导"
          className="rounded-2xl border border-black/[0.08] bg-white p-4 shadow-[0_1px_2px_rgba(15,23,42,0.03)] dark:border-white/[0.08] dark:bg-[#14161a]"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-[14px] font-semibold tracking-tight text-zinc-950 dark:text-zinc-50">
                  3 步快速上手
                </h2>
                <span className="font-mono text-[12px] text-teal-700 dark:text-teal-400">
                  已完成 {onboardingDoneCount}/3
                </span>
              </div>
              <p className="mt-0.5 text-[12.5px] text-zinc-500 dark:text-zinc-400">
                完成模型配置后即可开始对话，也可以按需定制人格记忆与群聊接入。
              </p>
            </div>
            <button
              type="button"
              onClick={dismissOnboarding}
              aria-label="收起快速开始向导"
              className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-black/[0.05] hover:text-zinc-700 dark:hover:bg-white/[0.08] dark:hover:text-zinc-200"
            >
              <X className="size-4" />
            </button>
          </div>

          <div className="mt-3.5 grid grid-cols-1 gap-2.5 md:grid-cols-3">
            {/* Step 1 */}
            <div className="flex flex-col justify-between gap-3 rounded-xl border border-black/[0.07] bg-zinc-50/60 p-3.5 dark:border-white/[0.07] dark:bg-white/[0.025]">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-[13px] font-medium text-zinc-900 dark:text-zinc-100">
                  <span
                    className={cn(
                      'inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-mono',
                      chatModelReady
                        ? 'bg-emerald-600 text-white'
                        : 'bg-teal-600/12 text-teal-700 dark:bg-teal-400/15 dark:text-teal-300',
                    )}
                  >
                    {chatModelReady ? <Check className="size-3" /> : '1'}
                  </span>
                  <span>连接首个模型并绑定对话</span>
                </div>
                <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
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
            <div className="flex flex-col justify-between gap-3 rounded-xl border border-black/[0.07] bg-zinc-50/60 p-3.5 dark:border-white/[0.07] dark:bg-white/[0.025]">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-[13px] font-medium text-zinc-900 dark:text-zinc-100">
                  <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-teal-600/12 font-mono text-[11px] text-teal-700 dark:bg-teal-400/15 dark:text-teal-300">
                    2
                  </span>
                  <span>设定角色人格与记忆模式</span>
                </div>
                <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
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
            <div className="flex flex-col justify-between gap-3 rounded-xl border border-black/[0.07] bg-zinc-50/60 p-3.5 dark:border-white/[0.07] dark:bg-white/[0.025]">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-[13px] font-medium text-zinc-900 dark:text-zinc-100">
                  <span
                    className={cn(
                      'inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-mono',
                      platformReady
                        ? 'bg-emerald-600 text-white'
                        : 'bg-teal-600/12 text-teal-700 dark:bg-teal-400/15 dark:text-teal-300',
                    )}
                  >
                    {platformReady ? <Check className="size-3" /> : '3'}
                  </span>
                  <span>立即试聊或接入聊天平台</span>
                </div>
                <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                  {platformReady
                    ? `已开启 ${activePlatformsLabel} 接入，也可随时在聊天测试台直接验证。`
                    : '可直接进入聊天测试台验证回复与记忆，或配置 QQ (OneBot) 与 Telegram 接入。'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button variant="outline" size="xs" onClick={() => onNavigate('chat')}>
                  进入聊天台
                </Button>
                <Button variant="ghost" size="xs" onClick={() => onNavigate('config', 'platforms')}>
                  接入聊天平台
                </Button>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* 系统快照：无卡片、无图标块，三列细线分隔 */}
      <section className="grid grid-cols-1 border-b border-black/[0.08] sm:grid-cols-3 sm:divide-x sm:divide-black/[0.08] dark:border-white/[0.08] dark:sm:divide-white/[0.08]">
        {stats.map((item, index) => (
          <button
            key={item.id}
            type="button"
            onClick={item.onClick}
            className={cn(
              'group flex cursor-pointer flex-col gap-1 border-b border-black/[0.08] py-4 text-left transition-colors last:border-b-0 hover:bg-black/[0.015] dark:border-white/[0.08] dark:hover:bg-white/[0.02] sm:border-b-0',
              index === 0 ? 'sm:pr-6' : 'sm:px-6',
              index === stats.length - 1 && 'sm:pr-0',
            )}
          >
            <span className="text-[12px] font-medium text-zinc-500 dark:text-zinc-400">{item.label}</span>
            <span className="flex items-baseline gap-1.5">
              <span className="font-mono text-[22px] font-semibold leading-none tracking-tight text-zinc-950 dark:text-zinc-50">
                {item.value}
              </span>
              <span className="text-[12.5px] text-zinc-400">{item.unit}</span>
            </span>
            <span className="truncate text-[12px] text-zinc-500 dark:text-zinc-400">{item.meta}</span>
          </button>
        ))}
      </section>

      {/* 任务路由：两列行式清单 */}
      <section className="space-y-1">
        <div className="flex items-end justify-between gap-3">
          <div>
            <h2 className="kenshio-section-title">任务模型路由</h2>
            <p className="mt-0.5 text-[12px] text-zinc-500 dark:text-zinc-400">
              点任意角色调整主模型与备用模型
            </p>
          </div>
          <Button variant="ghost" size="xs" onClick={() => onNavigate('models', 'routing')}>
            全部设置
            <ArrowRight className="size-3" />
          </Button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 sm:gap-x-10">
          {TASK_MATRIX_ROLES.map((role) => {
            const meta = ROLE_META[role];
            const primary = roles[role]?.primary?.trim() || '';
            return (
              <button
                key={role}
                type="button"
                title={`${meta.title}：${primary || '未绑定'}`}
                onClick={() => onNavigate('models', 'routing')}
                className="group flex cursor-pointer items-center justify-between gap-3 border-b border-black/[0.06] py-2.5 text-left transition-colors hover:text-zinc-950 dark:border-white/[0.06] dark:hover:text-white"
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <span
                    className={cn(
                      'size-1.5 shrink-0 rounded-full',
                      primary ? 'bg-[#0f766e] dark:bg-[#38b2ac]' : 'bg-zinc-300 dark:bg-zinc-600',
                    )}
                  />
                  <span className="truncate text-[13.5px] font-medium text-zinc-800 dark:text-zinc-200">
                    {meta.title}
                  </span>
                  {meta.optional && !primary && (
                    <span className="shrink-0 text-[12px] text-zinc-400">可选</span>
                  )}
                </span>
                <span
                  className={cn(
                    'max-w-[55%] truncate font-mono text-[12px]',
                    primary ? 'text-zinc-500 dark:text-zinc-400' : 'text-zinc-400 dark:text-zinc-500',
                  )}
                >
                  {primary || '未绑定'}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {/* 扩展工作台：两列行式清单 */}
      <section className="space-y-1">
        <div className="flex items-end justify-between gap-3">
          <div>
            <h2 className="kenshio-section-title">扩展工作台</h2>
            <p className="mt-0.5 text-[12px] text-zinc-500 dark:text-zinc-400">
              {status.pages.length} 个独立页面
            </p>
          </div>
          <Button variant="ghost" size="xs" onClick={() => onNavigate('extensions')}>
            管理插件
            <ArrowRight className="size-3" />
          </Button>
        </div>

        {status.pages.length === 0 ? (
          <p className="border-b border-black/[0.06] py-4 text-[13px] text-zinc-500 dark:border-white/[0.06]">
            还没有带独立页面的插件。启用后，快捷入口会自动出现在这里。
          </p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 sm:gap-x-10">
            {status.pages.map((pg) => {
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
                  className="group flex cursor-pointer items-center gap-2.5 border-b border-black/[0.06] py-2.5 text-left transition-colors hover:text-zinc-950 dark:border-white/[0.06] dark:hover:text-white"
                >
                  <Icon className="size-4 shrink-0 text-zinc-400 transition-colors group-hover:text-[#0f766e] dark:group-hover:text-[#38b2ac]" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13.5px] font-medium text-zinc-800 dark:text-zinc-200">
                      {pg.title}
                    </span>
                    <span className="block truncate text-[12px] text-zinc-500 dark:text-zinc-400">
                      {pg.tooltip || pg.pluginName}
                    </span>
                  </span>
                  <ChevronRight className="size-3.5 shrink-0 text-zinc-300 dark:text-zinc-600" />
                </button>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
