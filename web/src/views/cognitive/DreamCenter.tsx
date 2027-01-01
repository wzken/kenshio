import * as React from 'react';
import { ArrowUpRight, Check, CircleAlert, Clock3, History, Loader2, MoonStar, Pause, Play, RefreshCw, ScanSearch, Square } from 'lucide-react';
import { Button, Modal } from '../../components/ui/coss';
import { api } from '../../lib/utils';
import { friendlyError } from '../../lib/ui-errors';
import { emitToast } from '../../lib/use-toast';
import './dream-center.css';

interface Props {
  scopeKey: string; writable: boolean;
  onJump: (id: string) => void; onReviews: () => void;
}
const phases = {
  distill: ['对话蒸馏', '原话', '新增事实', '更替', '过滤噪声，提取有依据的长期事实'],
  episodes: ['情景归纳', '原话', '退出索引', '生成摘要', '按自然日归纳经历，保留原文和证据'],
  reconcile: ['事实协调', '事实', '已整合', '待审核', '识别重复与冲突，争议项交给审核'],
  synthesize: ['画像反思', '候选', '提交草稿', '', '从稳定事实提议画像更新，不自动发布'],
} as const;
const states = { waiting: '待执行', running: '进行中', done: '已完成', partial: '需关注', cancelled: '已取消' };
const kinds = { scan: '自动蒸馏', maintenance: '自动维护', manual: '当前空间整理' };
interface Stage {
  phase: keyof typeof phases; status: keyof typeof states; scanned: number; written: number; secondary: number;
  calls: number; tokens: number; reported: number; errors: number; deferred: number; startedAt?: number; finishedAt?: number;
}
interface Run {
  id: string; kind: keyof typeof kinds; status: keyof typeof states; startedAt: number; finishedAt?: number; stages: Stage[]; scopeKey?: string;
}
interface Schedule {
  revision: string; paused: boolean; active: Run | null; busy: boolean; cancelling: boolean; history: Run[];
  nextScan: number | null; nextMaintenance: number | null; scanMs: number; maintenanceMs: number;
  budget: { day: string; limit: number; remaining: number; spent: number };
}
interface Report {
  scopeKey: string | null; schedule: Schedule | null;
  local: { pending: number; reviewCount: number; retryAt: number | null;
    insights: { atomId: string; content: string; sources: number; variants: number; firstAt: number; lastAt: number }[] } | null;
}
interface Decision {
  title: string; note: string; action: 'pause' | 'resume' | 'cancel' | 'run' | 'retry';
  scopeKey?: string; revision: string; runId?: string;
}
const time = (value: number) => new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const duration = (ms: number) => ms < 1000 ? `${Math.max(0, ms)} 毫秒` : ms < 60000 ? `${(ms / 1000).toFixed(1)} 秒` : `${(ms / 60000).toFixed(1)} 分钟`;
const rate = (ms: number) => ms % 3600000 === 0 ? `${ms / 3600000} 小时` : ms % 60000 === 0 ? `${ms / 60000} 分钟` : `${ms / 1000} 秒`;
const steps = Object.keys(phases) as Stage['phase'][];

function tokens(rows: Stage[]) {
  const sum = (key: 'calls' | 'reported' | 'tokens') => rows.reduce((n, row) => n + row[key], 0);
  const calls = sum('calls');
  const missing = calls - sum('reported');
  if (!calls) return '未调用模型';
  return `${calls} 次请求 · ${calls === missing ? '用量未上报' : `${sum('tokens').toLocaleString()} token${missing ? `（${missing} 次缺报）` : ''}`}`;
}

function Stages({ run }: { run?: Run }) {
  return <ol className="dream-stages">{steps.map((id, index) => {
    const item = run?.stages.find(s => s.phase === id);
    const [label, scanned, written, secondary, help] = phases[id];
    const status = item?.status;
    const reached = item?.startedAt != null;
    return <li key={id} data-state={status}>
      <i>{status === 'running' ? <Loader2 className="animate-spin" /> : status === 'done' ? <Check /> : status === 'partial' ? <CircleAlert /> : index + 1}</i>
      <div><div className="dream-line"><strong>{label}</strong><span>{status ? status === 'waiting' && run?.finishedAt ? '未执行' : states[status] : run ? '本轮不含' : '等待首轮'}</span></div>
        {item && reached ? <>
          <p>检查 {item.scanned} 条{scanned} · {written} {item.written}{secondary && ` · ${secondary} ${item.secondary}`}</p>
          <small>{tokens([item])}{item.finishedAt != null && ` · ${duration(item.finishedAt - item.startedAt!)}`}</small>
          {!!item.errors && <p className="dream-attention">{item.errors} 项异常，请检查模型配置、输出或存储。后续阶段独立执行。</p>}
          {!!item.deferred && <p>部分工作因预算、退避或本轮处理上限暂缓。</p>}
        </> : <p>{help}</p>}
      </div>
    </li>;
  })}</ol>;
}

export function DreamCenter(props: Props) {
  return <DreamWorkspace key={JSON.stringify([props.scopeKey, props.writable])} {...props} />;
}

function DreamWorkspace({ scopeKey, writable, onJump, onReviews }: Props) {
  const [report, setReport] = React.useState<Report>();
  const [error, setError] = React.useState('');
  const [decision, setDecision] = React.useState<Decision>();
  const [busy, setBusy] = React.useState(false);
  const [selected, setSelected] = React.useState('');
  const [revision, refresh] = React.useReducer(v => v + 1, 0);
  const live = React.useRef(true);
  const sending = React.useRef(false);
  const schedule = report?.schedule;
  const local = report?.local;
  const running = schedule?.active;
  const current = running ?? schedule?.history.find(row => row.id === selected) ?? schedule?.history[0];
  const latestManual = schedule?.history.find(row => row.kind === 'manual');
  const budget = schedule?.budget;
  const allowed = writable && !!schedule && !busy && !error;
  const stale = decision && (decision.revision !== schedule?.revision
    || ((decision.action === 'run' || decision.action === 'retry') && schedule?.busy)
    || (decision.action === 'retry' && decision.runId !== latestManual?.id)
    || (decision.action === 'cancel' && (decision.runId !== running?.id || schedule?.cancelling)));
  React.useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  React.useEffect(() => {
    let valid = true;
    let timer: number;
    async function load() {
      try {
        const query = scopeKey ? `?scopeKey=${encodeURIComponent(scopeKey)}` : '';
        const data = await api<Report>('GET', `/api/cognitive/dream-center${query}`);
        if (!valid) return;
        if (data?.scopeKey !== (scopeKey || null) || !!data.local !== !!scopeKey || (data.schedule &&
          (!Array.isArray(data.schedule.history) || [...data.schedule.history, ...(data.schedule.active ? [data.schedule.active] : [])]
            .some(run => run.kind === 'manual' ? run.scopeKey !== scopeKey : run.scopeKey != null)))) throw new Error('整理范围不匹配，请刷新');
        setReport(data); setError('');
        timer = window.setTimeout(() => void load(), data.schedule?.busy ? 1800 : 30000);
      } catch (cause) {
        if (valid) { setError(friendlyError(cause)); setReport(undefined); }
      }
    }
    void load();
    return () => { valid = false; window.clearTimeout(timer); };
  }, [scopeKey, revision]);

  function ask(action: Decision['action']) {
    if (!allowed || !schedule || decision) return;
    const base = { revision: schedule.revision, action };
    if (action === 'pause' || action === 'resume') {
      setDecision({ ...base, title: action === 'pause' ? '暂停整机自动整理？' : '恢复整机自动整理？', note: action === 'pause'
        ? '停止后续自动蒸馏和自动维护，重启后仍暂停。已开始的任务不受影响，手动整理仍可使用。不会暂停正常对话、记忆写入或过期清扫。'
        : '按原定间隔继续所有会话及人格分区的自动蒸馏和维护。可能调用配置的模型并消耗额度。' });
    } else if (action === 'cancel' && running) {
      setDecision({ ...base, scopeKey: running.scopeKey, runId: running.id, title: '取消正在运行的整理任务？',
        note: '停止本轮尚未完成的处理。已提交的阶段不会回滚；已发出的请求仍可能计费，后续计划不受影响。' });
    } else if (scopeKey && (action === 'run' || action === 'retry')) {
      setDecision({ ...base, scopeKey, runId: action === 'retry' ? latestManual?.id : undefined,
        title: action === 'retry' ? '重新整理当前共享分区？' : '开始整理当前共享分区？',
        note: '按当前游标执行一轮，不含独立人格。可能把该分区的原话与事实发送给配置的模型并计费；可能新增、整合或更替事实，旧原话可退出索引但保留正文。画像草稿仍须审核。不跳过预算或退避。' });
    }
  }
  async function submit() {
    if (!decision || !allowed || sending.current || stale) return;
    sending.current = true; setBusy(true);
    try {
      const { action, revision, runId, scopeKey: target } = decision;
      const result = await api<{ ok: boolean }>('POST', '/api/cognitive/dream-center', {
        action, revision, runId, scopeKey: target, confirm: target ? 'shared' : 'global',
      });
      if (!live.current) return;
      if (result?.ok !== true) throw new Error('未确认操作结果，请刷新核对');
      setSelected('');
      emitToast(({ run: '已发起当前空间整理', retry: '已重新发起整理', cancel: '已请求取消本轮任务', pause: '整机自动整理已暂停', resume: '整机自动整理已恢复' })[action], 'success');
    } catch (cause) { if (live.current) emitToast(friendlyError(cause), 'error'); }
    finally {
      sending.current = false;
      if (live.current) { setBusy(false); setDecision(undefined); refresh(); }
    }
  }
  return <section className="dream-center" aria-label="梦境整理">
    <div className="dream-banner">
      <div><h3><MoonStar size={19} />梦境整理</h3><p>{scopeKey ? `当前共享分区 · ${scopeKey}` : '未选会话，仅查看整机调度和用量。'}</p></div>
      <div className="dream-ops">
        <Button variant="outline" size="sm" aria-label="刷新整理状态" disabled={busy} onClick={refresh}><RefreshCw size={14} /></Button>
        {running && allowed && <Button variant="outline" size="sm" disabled={schedule.cancelling} onClick={() => ask('cancel')}><Square size={13} />{schedule.cancelling ? '取消中…' : '取消任务'}</Button>}
        {!!scopeKey && writable && <Button variant="brand" size="sm" disabled={!allowed || schedule.busy} onClick={() => ask('run')}><Play size={14} />整理当前空间</Button>}
      </div>
    </div>
    {error ? <div className="dream-box memory-empty" role="alert">{error}<Button variant="outline" size="sm" onClick={refresh}>重新读取</Button></div>
      : !report ? <div className="memory-empty" role="status">正在读取后台任务…</div> : <>
        {!schedule && <p className="dream-box">当前没有可用的整理调度器。请确认记忆系统已启用「读写与学习」并完成重启。</p>}
        {schedule && budget && <div className="dream-grid">
          <section className="dream-box dream-primary">
            <header className="dream-line"><h4>{current ? kinds[current.kind] : '整理流程'}</h4>
              <span role="status">{running ? '运行中' : schedule.busy ? '其他任务执行中' : current ? states[current.status] : '暂无运行记录'}</span></header>
            <p>{current ? `${time(current.startedAt)} 开始 · ${tokens(current.stages)}` : '每轮按预算与处理上限执行，模型输出需通过证据检查。'}</p>
            <Stages run={current} />
            {allowed && !schedule.busy && current?.kind === 'manual' && latestManual?.id === current.id && current.status !== 'done' &&
              <Button size="sm" variant="outline" onClick={() => ask('retry')}><RefreshCw size={13} />重试本次</Button>}
          </section>
          <aside className="dream-box dream-schedule">
            <header className="dream-line"><h4><Clock3 size={16} />整机自动计划</h4><span>{schedule.paused ? '已暂停' : '已开启'}</span></header>
            <dl>{([['蒸馏扫描', schedule.scanMs, schedule.nextScan], ['离线维护', schedule.maintenanceMs, schedule.nextMaintenance]] as const).map(([name, interval, next]) =>
              <div key={name}><dt>{name} · 每 {rate(interval)}</dt><dd>{next ? `下次 ${time(next)}` : '已暂停'}</dd></div>)}</dl>
            {writable && <Button size="sm" variant="outline" disabled={!allowed} onClick={() => ask(schedule.paused ? 'resume' : 'pause')}>
              {schedule.paused ? <Play size={14} /> : <Pause size={14} />}{schedule.paused ? '恢复自动整理' : '暂停自动整理'}</Button>}
            <div className="dream-budget"><h4>整机整理预算 · UTC</h4>
              <p><strong>{budget.spent.toLocaleString()}</strong> / {budget.limit.toLocaleString()} token</p>
              <div><i style={{ width: `${Math.min(100, 100 * budget.spent / Math.max(1, budget.limit))}%` }} /></div>
              <p>{budget.day} · 余 {budget.remaining.toLocaleString()} token</p>
              <small>含蒸馏、情景、协调与画像合成。按实际用量回报累计，未上报的请求不计入，不代表账单。</small>
            </div>
          </aside>
        </div>}
        {local && <section className="dream-box dream-insights">
          <header className="dream-line"><h4><ScanSearch size={16} />本空间反思线索</h4>
            <button type="button" onClick={onReviews}>待审核 {local.reviewCount} <ArrowUpRight size={13} /></button></header>
          <p>游标后可扫描的原话 {local.pending} 条{local.retryAt && local.retryAt > Date.now() ? `，退避至 ${time(local.retryAt)}` : ''}。下方仅核对有多条原话支持的主题，不会自动判定一致或冲突。</p>
          {local.insights.length ? local.insights.map(row => <button type="button" className="dream-insight" key={row.atomId} onClick={() => onJump(row.atomId)}>
            <span>{row.variants > 1 ? '多种表述' : '重复提及'} · {row.sources} 条原话</span>
            <strong>{row.content}</strong><small>{time(row.firstAt)} — {time(row.lastAt)}</small><ArrowUpRight size={14} />
          </button>) : <p>暂时没有重复出现的稳定主题。</p>}
          <small>从最近 80 条合格事实中取样，每条最多核对 4 条原话，展示最多 5 个主题。点击可在星图核对最新一条。</small>
        </section>}
        {schedule && <section className="dream-box dream-history">
          <h4><History size={16} />运行记录</h4>
          <p>本次加载以来最近 20 轮中的整机自动任务和当前空间手动任务。不保存模型对话或原始错误。</p>
          {schedule.history.length ? schedule.history.map(row => <button type="button" key={row.id} aria-pressed={row.id === current?.id} disabled={!!running}
            onClick={event => { setSelected(row.id); event.currentTarget.closest('.dream-center')?.querySelector('.dream-primary')?.scrollIntoView({ block: 'nearest' }); }}>
            <strong>{kinds[row.kind]}</strong><span>{time(row.startedAt)}</span><span>{duration((row.finishedAt ?? row.startedAt) - row.startedAt)}</span><span>{tokens(row.stages)}</span>
            <span>{states[row.status]}</span></button>) : <p>还没有已结束的任务。</p>}
        </section>}
      </>}
    {decision && <Modal open title={decision.title} onClose={() => { if (!busy) setDecision(undefined); }} preventClose={busy}
      description={<span className="break-all">{decision.scopeKey ? `仅当前共享分区 · ${decision.scopeKey}` : '全局操作 · 全部会话及独立人格分区'}</span>}
      footer={<><Button variant="outline" disabled={busy} onClick={() => setDecision(undefined)}>返回</Button>
        <Button variant="brand" loading={busy} disabled={!allowed || stale} onClick={() => void submit()}>
          {({ run: '确认整理', retry: '确认重试', pause: '确认暂停', resume: '确认恢复', cancel: '确认取消任务' })[decision.action]}</Button></>}>
      <p className="text-sm leading-6">{decision.note}</p>
      {stale && <p role="alert">状态已变化，请返回重新核对。</p>}
    </Modal>}
  </section>;
}
