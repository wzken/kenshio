import * as React from 'react';
import { CircleArrowUp, ExternalLink, LoaderCircle, RefreshCw } from 'lucide-react';
import type { UpdateBuild, UpdateChannel, UpdateMode, UpdateStatus, UpdateTarget } from '../../../src/shared/update';
import { channels, modes, phases, releasePage, updateOptions } from '../lib/updates';
import { useUpdates } from '../lib/use-updates';
import { Badge, Button, Card, Modal, fieldBaseClass } from './ui/coss';

type Updates = ReturnType<typeof useUpdates>;
const Context = React.createContext<Updates | null>(null);
const muted = 'text-xs leading-5 text-[var(--coss-muted)]';
const warning = 'rounded-xl bg-amber-500/10 px-3 py-2 text-[13px] leading-5 text-amber-800 dark:text-amber-200';
const build = ({ version, revision }: UpdateBuild | UpdateTarget) => `v${version} · ${revision ? revision.slice(0, 8) : '提交未知'}`;
const time = (ms?: number) => ms ? new Date(ms).toLocaleString() : '尚未检查';
const compatibility = { compatible: '兼容', incompatible: '不兼容', unknown: '兼容性尚未确认' };
const external = {
  docker: '请在部署主机用目标版本重建或替换镜像，核对数据卷和插件后再切换容器。',
  source: '请在独立目录检出目标提交，按该版本说明安装依赖、构建控制台，再切换服务。',
  archive: '请下载目标版本的完整发行包，在新目录解压并验证后再切换。不要只替换核心文件。',
  unknown: '请联系部署管理员确认安装方式，再按对应版本的说明更新。',
};

export function StudioUpdates({ enabled, children }: { enabled: boolean; children: React.ReactNode }) {
  return enabled ? <SessionUpdates>{children}</SessionUpdates> : <>{children}</>;
}

function SessionUpdates({ children }: { children: React.ReactNode }) {
  const updates = useUpdates();
  return <Context.Provider value={updates}>
    {children}
    {updates.open && <Modal open onClose={updates.close} title="版本与更新" bodyClassName="space-y-4 text-[13px] leading-5 [overflow-wrap:anywhere]">
      {updates.error ? <UpdateError updates={updates} /> : !updates.status ? <p role="status">正在读取版本信息…</p>
        : <UpdateDetails key={`${updates.status.channel}:${updates.status.mode}:${updates.status.target?.id}:${updates.status.phase}`}
          status={updates.status} run={updates.run} pending={updates.pending} />}
    </Modal>}
  </Context.Provider>;
}

export function VersionButton({ version, compact, safeMode, closeDrawer }: {
  version: string; compact: boolean; safeMode: boolean; closeDrawer?: () => void;
}) {
  const updates = React.useContext(Context);
  const mode = <span data-safe={safeMode}>{safeMode ? '安全模式' : '在线'}</span>;
  if (!updates || updates.denied) return compact ? null : <div className="studio-version"><span>v{version}</span>{mode}</div>;
  const current = updates.status?.current;
  const label = `版本与更新 · ${current ? build(current) : `v${version}`}${updates.remind ? ' · 有新版本' : ''}`;
  return <button type="button" title={label} aria-label={label} aria-haspopup="dialog" data-news={updates.remind}
    className={compact ? 'studio-link' : 'studio-version'} onClick={() => { closeDrawer?.(); updates.show(); }}>
    {compact ? <CircleArrowUp className={updates.remind ? 'text-[var(--accent)]' : ''} /> : <>
      <span><bdi className="truncate">v{current?.version ?? version}</bdi>{updates.remind && <CircleArrowUp className="size-3.5 shrink-0" />}</span>{mode}
    </>}
  </button>;
}

export function UpdateNotice() {
  const updates = React.useContext(Context);
  const target = updates?.status?.target;
  if (!updates?.remind || !target) return null;
  const title = `更新提醒：发现新版本 ${build(target)}`;
  return <button type="button" className="studio-tool studio-update" aria-label={title} title={title} aria-haspopup="dialog" onClick={updates.show}>
    <CircleArrowUp /><span>有新版本</span>
  </button>;
}

function UpdateError({ updates }: { updates: Updates }) {
  return <div className="flex flex-wrap items-center justify-between gap-2" role="alert">
    <p className={muted}>{updates.error}</p>
    <Button size="xs" variant="outline" onClick={() => void updates.run()}>刷新状态</Button>
  </div>;
}

function Phase({ status, pending }: Pick<Updates, 'pending'> & { status: UpdateStatus }) {
  const phase = pending === 'check' ? 'checking' : status.phase;
  const active = updateOptions(status).active || pending === 'check';
  const attention = ['blocked', 'failed', 'rolled-back'].includes(phase);
  return <span role="status"><Badge variant={attention ? 'warning' : phase === 'verified' ? 'success' : 'secondary'}>
    {active && <LoaderCircle className="size-3 motion-safe:animate-spin" />}{phases[phase]}
  </Badge></span>;
}

function CheckButton({ status, run, pending }: DetailsProps) {
  return <Button size="xs" variant="outline" loading={pending === 'check'} disabled={!!pending || updateOptions(status).active}
    onClick={() => void run({ action: 'check' })}>{pending !== 'check' && <RefreshCw className="size-3.5" />}检查更新</Button>;
}

export function UpdateCard() {
  const updates = React.useContext(Context);
  if (!updates) return null;
  const { status, pending, error, denied } = updates;
  return <Card className="space-y-2 p-4 [overflow-wrap:anywhere]">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold"><CircleArrowUp className="size-4 text-[var(--coss-brand-fg)]" />版本与更新</h2>
          {status && !error && <Phase status={status} pending={pending} />}
        </div>
        {status && <p className={muted}><bdi className="font-mono text-[var(--coss-text)]">{build(status.current)}</bdi>
          {' · '}{channels[status.channel]} · {modes[status.mode]} · 上次检查：{time(status.checkedAt)}
        </p>}
      </div>
      {status && !error && <div className="flex flex-wrap gap-2">
        <CheckButton status={status} run={updates.run} pending={pending} />
        <Button size="xs" aria-haspopup="dialog" onClick={updates.show}>查看详情</Button>
      </div>}
    </div>
    {denied ? <p className={muted}>当前会话无权管理更新，请联系管理员。</p> : error ? <UpdateError updates={updates} />
      : !status ? <p role="status" className={muted}>正在读取版本信息…</p> : <>
        {status.target && <p className={muted}>目标版本：{build(status.target)} · {compatibility[status.compatibility]}{!status.hostManaged && ' · 需在部署主机更新'}</p>}
        {status.reason && <p className={muted}>{status.reason}</p>}
      </>}
  </Card>;
}

type DetailsProps = Pick<Updates, 'pending' | 'run'> & { status: UpdateStatus };

export function UpdateDetails({ status, pending, run }: DetailsProps) {
  const { current, target, phase, hostManaged, reason } = status;
  const options = updateOptions(status);
  const [channel, setChannel] = React.useState(status.channel);
  const [mode, setMode] = React.useState(status.mode);
  const [confirmId, setConfirmId] = React.useState<string>();
  const changed = channel !== status.channel || mode !== status.mode;
  const allowAuto = options.auto && channel === 'stable';
  const busy = !!pending || options.active;
  if (target && options.apply && confirmId === target.id) return <>
    <h3 className="font-semibold">确认更新到 {build(target)}？</h3>
    <p className={warning}>服务空闲后将安装并重启，控制台和聊天会短暂离线。请先保存修改并确认已有可用备份。</p>
    <div className="flex flex-wrap justify-end gap-2">
      <Button variant="outline" disabled={busy} onClick={() => setConfirmId(undefined)}>取消</Button>
      <Button loading={pending === 'apply'} disabled={busy} onClick={() => void run({ action: 'apply', targetId: confirmId })}>确认更新并重启</Button>
    </div>
  </>;
  return <>
    <div className="space-y-1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>当前版本 <bdi className="font-mono">{build(current)}</bdi></strong>
        <Phase status={status} pending={pending} />
      </div>
      <p className={muted}>{channels[current.channel]} · 上次检查：{time(status.checkedAt)}</p>
      <p className={muted}>账本格式 {current.ledgerSchema} · 插件契约 {current.pluginContract}</p>
    </div>
    {target && <section className="space-y-2 rounded-xl bg-[var(--coss-surface-subtle)] p-3">
      <h3 className="font-semibold">目标版本 <bdi className="font-mono">{build(target)}</bdi></h3>
      <p>{channels[target.channel]} · {compatibility[status.compatibility]}</p>
      {target.notes && <p className="max-h-32 overflow-y-auto whitespace-pre-line text-[var(--coss-muted)]" dir="auto">{target.notes}</p>}
    </section>}
    {reason && <p role="status" className={warning}>{reason}</p>}
    {phase === 'verified' && <p>更新已通过验证。请先保存修改，再刷新控制台使用新版界面。</p>}
    {phase === 'rolled-back' && <p>请核对当前版本和运行状态，排除失败原因后再检查更新。</p>}
    {phase === 'applying' && <p>重启时可能暂时断开。恢复连接后会自动读取结果；如需重新登录，请登录后查看版本与更新。</p>}
    {phase === 'waiting' && <p>更新已排队，无需重复提交。可关闭此窗口，稍后回来查看结果。</p>}
    {hostManaged && phase === 'ready' && !options.apply && <p>部署主机尚未允许安装，请联系管理员核对更新策略。</p>}
    {(!hostManaged || (phase === 'available' && !options.prepare)) && <p>此渠道无法在控制台安装。请先完整备份并用副本验证兼容性。{external[current.distribution]}</p>}
    <a href={releasePage(target?.url)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[var(--coss-brand-fg)] hover:underline">
      查看官方发布信息 <ExternalLink className="size-3.5" />
    </a>
    <fieldset className="grid min-w-0 grid-cols-1 gap-3 border-t border-[var(--coss-border)] pt-4 sm:grid-cols-2" disabled={busy}>
      <label className="space-y-1">更新渠道
        <select className={`${fieldBaseClass} block h-9 px-2`} value={channel} onChange={e => setChannel(e.target.value as UpdateChannel)}>
          {Object.entries(channels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <label className="space-y-1">更新方式
        <select className={`${fieldBaseClass} block h-9 px-2`} value={mode} onChange={e => setMode(e.target.value as UpdateMode)}>
          {Object.entries(modes).map(([value, label]) => value !== 'auto' || allowAuto || mode === 'auto'
            ? <option key={value} disabled={value === 'auto' && !allowAuto} value={value}>{label}</option> : null)}
        </select>
      </label>
      <p className={`${muted} sm:col-span-2`}>{mode === 'manual' ? '仅在点击「检查更新」时检查新版本。' : mode === 'notify'
        ? '发现新版本时在控制台提醒，不自动安装。' : allowAuto ? '仅在维护时段自动安装当前稳定版的补丁（主、次版本号不变）。重启时会短暂离线。' : '部署主机未允许此渠道自动更新，请选择其他方式。'}
        {status.window && ` 维护时段：${status.window}`}
      </p>
    </fieldset>
    {options.snoozed && <p className={muted}>已延后提醒至 {time(status.snoozedUntil)}</p>}
    <div className="sticky bottom-0 -mx-5 -mb-4 flex flex-wrap items-center justify-end gap-2 border-t border-[var(--coss-border)] bg-[var(--coss-surface)] px-3 py-3 sm:px-5">
      {changed ? <>
        <Button size="xs" variant="outline" disabled={busy} onClick={() => { setChannel(status.channel); setMode(status.mode); }}>取消修改</Button>
        <Button size="xs" disabled={busy || (mode === 'auto' && !allowAuto)} loading={pending === 'settings'}
          onClick={() => void run({ action: 'settings', channel, mode })}>保存设置</Button>
      </> : <>
        {target && options.remind && <Button size="xs" className="mr-auto" variant="ghost" disabled={busy} loading={pending === 'defer'}
          onClick={() => void run({ action: 'defer', targetId: target.id })}>稍后提醒</Button>}
        <CheckButton status={status} pending={pending} run={run} />
        {target && options.apply ? <Button size="xs" disabled={busy} onClick={() => setConfirmId(target.id)}>安装更新</Button>
          : target && options.prepare && <Button size="xs" disabled={busy} loading={pending === 'prepare'}
            onClick={() => void run({ action: 'prepare', targetId: target.id })}>准备更新</Button>}
      </>}
    </div>
  </>;
}
