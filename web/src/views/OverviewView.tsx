import * as React from 'react';
import {
  ArrowRight, ArrowUpRight, Check, ChevronRight, Compass, MessageSquare, MoreHorizontal,
  RotateCw, ScrollText, Sparkles, X,
} from 'lucide-react';
import { Button, DropdownMenu } from '../components/ui/coss';
import { api, cn, formatUptime } from '../lib/utils';
import { isStandaloneExtensionPage, resolveExtensionIcon, type PrimaryNavId } from '../navigation';
import type { ExtPageMeta, ModelsPayload, PluginItem, StatusData } from '../types';
import { UsageTrend } from './overview/UsageTrend';
import { ModelCheck } from './overview/ModelCheck';

const panel = 'min-w-0 rounded-[22px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-5 shadow-[var(--coss-shadow-xs)] sm:p-6 dark:bg-gradient-to-b dark:from-white/[0.025] dark:to-transparent';
const row = 'flex w-full min-w-0 cursor-pointer items-center gap-2 py-2.5 text-left text-[13px] hover:text-[var(--coss-brand-fg)]';
const muted = 'text-[var(--coss-muted)]';
const roles = [
  ['chat', '主力对话'], ['vision', '视觉多模态'], ['asr', '语音转文字'],
  ['distill', '记忆整理'], ['judge', '意图判断'], ['coding', '代码与分析'],
] as const;
const dismissedKey = 'kenshio:onboarding-dismissed';

interface HostStats {
  process?: { memory?: { rss?: number } };
  host?: { memory?: { usedPercent?: number } };
}
interface Sandbox { configured: boolean; reachable: boolean }

export function OverviewView({ status, plugins, modelsData, onNavigate, onOpenExt, onRestart }: {
  status: StatusData;
  plugins: PluginItem[];
  modelsData: ModelsPayload;
  onNavigate: (nav: PrimaryNavId, subTab?: string) => void;
  onOpenExt: (page: ExtPageMeta) => void;
  onRestart: () => Promise<void>;
}) {
  const [host, setHost] = React.useState<HostStats>();
  const [sandbox, setSandbox] = React.useState<Sandbox>();
  React.useEffect(() => {
    let active = true;
    void api<HostStats>('GET', '/api/system/host-stats')
      .then(data => { if (active) setHost(data); }).catch(() => { /* 可选指标保持空值 */ });
    void api<Sandbox>('GET', '/api/system/sandbox-status')
      .then(data => { if (active) setSandbox(data); }).catch(() => { /* 旧实例可能没有沙箱接口 */ });
    return () => { active = false; };
  }, []);

  const extensionPages = status.pages.filter(isStandaloneExtensionPage);
  const userPlugins = plugins.filter(p => !p.isCore);
  const failed = plugins.filter(p => p.status === 'failed');
  const running = (p: PluginItem) => p.enabled && p.status === 'running';
  const active = status.connections?.filter(c => c.state !== 'disabled' && c.state !== 'stopped') ?? [];
  const online = active.filter(c => c.state === 'connected' || c.state === 'polling');
  const platformDetail = !status.connections ? '暂时无法获取连接状态。' : !active.length
    ? '配置 QQ 或 Telegram，也可以跳过这步直接试聊。'
    : `${online.length} / ${active.length} 在线 · ${online.length ? online.map(c => c.name).join('、')
      : active.some(c => c.state === 'listening') ? '监听中，等待协议端连接' : '请检查连接状态'}`;
  const webchat = status.routeOwners.includes('ext-webchat');
  const memory = status.routeOwners.includes('conversation-core') || status.routeOwners.includes('memory-system');
  const endpoints = modelsData.endpoints.endpoints.filter(e => e.enabled !== false && e.protocol !== 'builtin');
  const bindings = modelsData.endpoints.roles;
  const primary = bindings?.chat?.primary?.trim();
  const modelReady = Boolean(primary && modelsData.overrides[primary]?.enabled !== false &&
    endpoints.some(e => e.id === modelsData.catalog[primary]?.endpointId));
  const embed = modelsData.endpoints.embedProfiles?.text;
  const rss = host?.process?.memory?.rss;
  const used = host?.host?.memory?.usedPercent;
  const [guide, setGuide] = React.useState<'auto' | 'open' | 'closed'>(() => {
    try { return window.localStorage.getItem(dismissedKey) === '1' ? 'closed' : 'auto'; }
    catch { return 'auto'; }
  });
  function toggleGuide(open: boolean) {
    setGuide(open ? 'open' : 'closed');
    try {
      if (open) window.localStorage.removeItem(dismissedKey);
      else window.localStorage.setItem(dismissedKey, '1');
    } catch { /* 浏览器禁用存储时，仍支持本次切换 */ }
  }
  const showGuide = guide === 'open' || (guide === 'auto' && (!modelReady || (!online.length && !status.replied)));
  const openPlugins = () => onNavigate('extensions', 'installed');
  const openChat = () => onNavigate('chat', 'webchat');
  const openBots = () => onNavigate('bots', 'platforms');
  const openRoutes = () => onNavigate('models', 'routing');
  const openProviders = () => onNavigate('models', 'providers');
  const steps = [
    {
      title: '配置对话模型', done: modelReady,
      detail: modelReady ? `主力对话 · ${primary}` : endpoints.length ? '在任务路由中为主力对话选择模型。' : '添加模型提供商，获取模型列表并绑定主力对话。',
      action: endpoints.length ? openRoutes : openProviders,
      label: modelReady ? '调整路由' : endpoints.length ? '绑定模型' : '添加模型',
    },
    {
      title: '接入机器人', done: online.length > 0,
      detail: platformDetail,
      action: openBots, label: active.length ? '管理机器人' : '接入机器人',
    },
    {
      title: '发送第一条消息', done: status.replied === true,
      detail: status.replied ? '本次启动后已成功投递回复。' : webchat ? '在网页中发一条消息，检查模型能否正常回复。' : '先在插件中启用网页聊天，再回来试聊。',
      action: webchat ? openChat : openPlugins, label: webchat ? '开始试聊' : '管理插件',
    },
  ];
  const current = steps.findIndex(step => !step.done);
  const trend = (
    <div className={cn(panel, 'grid', !showGuide && 'min-h-[350px]')}>
      <UsageTrend available={status.routeOwners.includes('ext-observability')}
        onDetails={() => onNavigate('observability', 'stats')} onEnable={openPlugins} />
    </div>
  );

  return (
    <div className="mx-auto max-w-6xl space-y-5 text-[var(--coss-text)] tabular-nums">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[22px] font-semibold tracking-tight">控制台总览</h1>
        <div className="flex flex-wrap items-center gap-2">
          {!showGuide && <Button variant="brand" size="sm" onClick={modelReady && webchat ? openChat : () => toggleGuide(true)}>
            {modelReady && webchat ? <><MessageSquare className="size-4" />开始试聊</> : '继续接入'}
          </Button>}
          <Button variant="outline" size="sm" onClick={() => onNavigate('observability', 'conversations')}>查看会话</Button>
          <DropdownMenu align="end" trigger={<Button variant="outline" size="icon" aria-label="更多操作"><MoreHorizontal className="size-4" /></Button>}
            items={[
              { id: 'guide', label: showGuide ? '收起接入引导' : '快速开始向导', icon: <Compass className="size-4" />, onClick: () => toggleGuide(!showGuide) },
              { id: 'logs', label: '查看实时日志', icon: <ScrollText className="size-4" />, onClick: () => onNavigate('observability', 'logs') },
              { separator: true },
              { id: 'restart', label: '整机重启', destructive: true, icon: <RotateCw className="size-4" />, onClick: () => void onRestart() },
            ]} />
        </div>
      </header>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,64fr)_minmax(0,36fr)]">
        {showGuide ? (
          <section aria-label="首次接入" className={cn(panel, 'bg-gradient-to-br from-[var(--coss-info-soft)] via-transparent to-transparent dark:from-[var(--coss-info-soft)]')}>
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="text-xs font-medium tracking-wide text-[var(--coss-info-fg)]">{current < 0 ? '接入完成' : `首次接入 · 第 ${current + 1} 步`}</p>
                <h2 className="mt-1 text-2xl font-semibold tracking-tight">{current < 0 ? '机器人已就绪' : ['先连接一个模型', '选择聊天平台', '试试你的对话模型'][current]}</h2>
              </div>
              <button type="button" aria-label="收起快速开始向导" className={cn('cursor-pointer rounded-full p-2 hover:bg-[var(--coss-surface-subtle)]', muted)} onClick={() => toggleGuide(false)}><X className="size-4" /></button>
            </div>
            <ol className="mt-4 divide-y divide-[var(--coss-border)]">
              {steps.map((step, i) => (
                <li key={step.title} aria-current={i === current ? 'step' : undefined} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-4 last:pb-1">
                  <span className={cn('flex size-7 shrink-0 items-center justify-center rounded-full text-[13px] font-medium', i === current ? 'bg-[var(--coss-info)] text-[var(--coss-surface)]' : 'bg-[var(--coss-surface-subtle)] text-[var(--coss-muted)]')}>
                    {step.done ? <Check aria-label="已配置" className="size-4 text-[var(--coss-brand-fg)]" /> : i + 1}
                  </span>
                  <div className="min-w-0 flex-[1_1_155px]">
                    <h3 className="text-sm font-semibold">{step.title}</h3>
                    <p className={cn('mt-1 text-[13px] leading-relaxed [overflow-wrap:anywhere]', muted)}>{step.detail}</p>
                  </div>
                  <Button variant={i === current ? 'brand' : 'ghost'} size="sm" className="ml-auto rounded-full" onClick={step.action}>
                    {step.label}<ArrowRight className="size-3.5" />
                  </Button>
                </li>
              ))}
            </ol>
          </section>
        ) : trend}
        {showGuide ? trend : (
          <section className={cn(panel, 'flex flex-col')}>
            <h2 className="text-base font-semibold">对话接入</h2>
            <div className="my-auto divide-y divide-[var(--coss-border)]">
              {steps.map(step => (
                <button key={step.title} type="button" className={cn(row, 'py-4')} onClick={step.action}>
                  <span className="min-w-0 flex-1"><strong className="font-medium">{step.label}</strong><span className={cn('mt-1 block truncate text-xs', muted)} title={step.detail}>{step.detail}</span></span>
                  <ChevronRight className="size-4" />
                </button>
              ))}
            </div>
          </section>
        )}
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        <section className={panel}>
          <h2 className="text-base font-semibold">运行状态</h2>
          <p className={cn('mt-2 text-[13px]', status.safeMode ? 'text-amber-700 dark:text-amber-300' : muted)}>
            {status.safeMode ? '安全模式' : '已运行'} {formatUptime(status.uptimeSec)} · v{status.version}
          </p>
          <dl className="mt-4 space-y-3 text-[13px]">
            <div className="flex justify-between"><dt className={muted}>主机内存</dt><dd>{used === undefined ? '—' : `${Math.round(used)}%`}</dd></div>
            <div className="flex justify-between"><dt className={muted}>进程占用</dt><dd>{rss === undefined ? '—' : `${Math.round(rss / 1024 / 1024)} MB`}</dd></div>
          </dl>
          <button type="button" className={cn(row, 'mt-2')} onClick={() => onNavigate('config', 'ai')}>
            隔离沙箱<span className={cn('ml-auto', sandbox?.configured && !sandbox.reachable && 'text-amber-700 dark:text-amber-300')}>{!sandbox ? '未检测' : !sandbox.configured ? '未配置' : sandbox.reachable ? '在线' : '离线 · 检查配置'}</span><ChevronRight className="size-3.5" />
          </button>
          {memory && <button type="button" className={row} onClick={() => onNavigate('cognitive', 'space')}>
            <Sparkles className="size-4" />记忆管理<span className={cn('ml-auto min-w-0 truncate text-xs', muted)}>{embed && `${embed.id} · ${embed.dim} 维`}</span><ChevronRight className="size-3.5" />
          </button>}
          <button type="button" className={cn(row, 'border-t border-[var(--coss-border)]')} onClick={() => onNavigate('observability', 'logs')}>查看实时日志<ArrowRight className="size-3.5" /></button>
        </section>
        <section className={panel}>
          <h2 className="text-base font-semibold"><button type="button" onClick={openRoutes} className="flex w-full cursor-pointer items-center justify-between">任务模型路由<ArrowUpRight className="size-4" /></button></h2>
          <button type="button" className={cn(row, muted)} onClick={openProviders}>{endpoints.length} 个已启用提供商 · {Object.keys(modelsData.catalog).length} 个目录模型</button>
          {modelReady && primary && <ModelCheck key={primary} uid={primary} />}
          {roles.some(([id]) => bindings?.[id]?.primary?.trim()) ? (
            <div className="divide-y divide-[var(--coss-border)]">
              {roles.map(([id, name]) => {
                const value = bindings?.[id]?.primary?.trim();
                return <button key={id} type="button" className={cn(row, 'justify-between py-2')} onClick={openRoutes}>
                  <span className="shrink-0">{name}</span><span className={cn('truncate text-xs', muted)} title={value}>{value || '未绑定'}</span>
                </button>;
              })}
            </div>
          ) : <div className="mt-4 border-t border-[var(--coss-border)] pt-4 text-[13px]">
            <p className={cn('leading-relaxed', muted)}>还没有绑定任务模型。先配置主力对话，再按需设置识图、语音转文字和记忆整理。</p>
            <button type="button" className={cn(row, 'mt-2')} onClick={endpoints.length ? openRoutes : openProviders}>{endpoints.length ? '绑定主力对话' : '添加模型提供商'}<ArrowRight className="size-3.5" /></button>
          </div>}
        </section>
        <section className={cn(panel, 'md:col-span-2 xl:col-span-1')}>
          <h2 className="text-base font-semibold"><button type="button" onClick={openPlugins} className="flex w-full cursor-pointer items-center justify-between">插件与扩展<ArrowUpRight className="size-4" /></button></h2>
          <p className={cn('my-2 text-[13px]', muted)}>业务插件 {userPlugins.filter(running).length} / {userPlugins.length} 运行中</p>
          {failed.length > 0 && <button type="button" className={cn(row, 'text-rose-700 dark:text-rose-300')} onClick={openPlugins}>
            <span className="truncate">排查 {failed.length} 个异常插件：{failed.map(p => p.name).join('、')}</span><ChevronRight className="size-4 shrink-0" />
          </button>}
          <div className="max-h-60 divide-y divide-[var(--coss-border)] overflow-y-auto">
            {extensionPages.map(page => {
              const Icon = resolveExtensionIcon({ ...page, url: '' });
              return <button key={page.pluginName} type="button" className={row} title={page.tooltip} onClick={() => onOpenExt(page)}>
                <Icon className="size-4 shrink-0" /><span className="min-w-0 flex-1 truncate">{page.title}</span><ChevronRight className="size-3.5" />
              </button>;
            })}
          </div>
          {!extensionPages.length && <button type="button" className={row} onClick={openPlugins}>管理插件<ArrowRight className="size-3.5" /></button>}
        </section>
      </div>
    </div>
  );
}
