import * as React from 'react';
import { ChartNoAxesCombined, Download, ListChecks, RefreshCw, ShieldCheck } from 'lucide-react';
import { parseScopeKey } from '../../../../src/ledger/scope-key';
import { qualityChecks, type QualityAction, type QualityItem, type QualityKey, type QualityLabels,
  type QualityReport, type QualityReview, type QualitySummary } from '../../../../src/shared/memory-quality';
import { Button, Modal } from '../../components/ui/coss';
import { api } from '../../lib/utils';
import { friendlyError } from '../../lib/ui-errors';
import './memory-quality.css';

interface Props { scopeKey: string; writable: boolean }
const endpoint = '/api/cognitive/memory-quality';
const actions = {
  arm: ['允许本人开启', '只开放当前私聊的申请入口，不会收集样本。仍需对方在私聊中发送“开启质量评测”并本人确认。'],
  pause: ['暂停采样', '停止记录新回合，不删除历史样本。本人授权仍有效，之后可以恢复。'],
  resume: ['恢复采样', '沿用此前的本人授权，只采集之后成功的回合，不补采暂停期间的对话。'],
  clear: ['清空样本', '永久移除这段私聊的全部质量记录和标注，包括图表时段外的样本。保留本人授权及采样开关，不删除聊天和事实。'],
  disable: ['关闭并清空', '关闭此私聊的采样能力，撤销授权并移除全部样本和标注。不会删除原始聊天。再次开启需要本人重新确认。'],
  export: ['导出汇总', '仅导出所选时段的统计与按日趋势，不含账号、样本编号、对话或提示词。小样本可能通过日期关联到个人，请谨慎分享。'],
  review: ['复核样本', '按当前权限临时读取该次私聊的对话片段和仍可核验的同会话依据。请只在私人环境中查看，不要复制或公开分享。'],
} as const;
const show = (n: number | null) => n === null ? '—' : n.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
const fraction = ({ yes, rated }: { yes: number; rated: number }) => rated ? `${(yes / rated * 100).toFixed(1)}%` : '—';
const time = (at: number) => new Date(at).toLocaleString('zh-CN', { hour12: false });

type Axis = QualityKey | 'total' | 'estimatedTokens' | 'recallMs' | 'latencyMs';
const axes = [['total', '样本数'], ['estimatedTokens', '召回 token'], ['recallMs', '检索耗时'], ['latencyMs', '聊天耗时']] as const;
function chartValue(row: QualitySummary, key: Axis) {
  if (key === 'total' || key === 'estimatedTokens' || key === 'recallMs' || key === 'latencyMs') return row[key];
  const metric = row.metrics[key];
  return metric.rated ? metric.yes / metric.rated * 100 : null;
}

export function QualityChart({ report }: { report: QualityReport }) {
  const [axis, setAxis] = React.useState<Axis>('total');
  const [index, setIndex] = React.useState<number>();
  const { summary: s, trend } = report;
  const series = trend.map(row => chartValue(row, axis));
  const normalized = Object.hasOwn(s.metrics, axis);
  const max = normalized ? 100 : Math.max(1, ...series.map(n => n ?? 0));
  const unit = normalized ? '%' : axis === 'estimatedTokens' ? ' token' : axis === 'total' ? ' 条' : ' ms';
  const inspect = (i: number) => `${trend[i].day} · ${series[i] === null ? '没有可计算的样本' : show(series[i]) + unit}${normalized ? ` · 该项标注 ${trend[i].metrics[axis as QualityKey].rated} 条` : ''}`;
  return <>
    <div className="mq-counters">
      <div><span>成功回合</span><strong>{s.total}</strong><small>私聊 {s.chat} · 关心 {s.care}</small></div>
      <div><span>已标注样本</span><strong>{s.annotated} / {s.total}</strong><small>至少判断了一项</small></div>
      <div><span>每轮召回 · 估算 token</span><strong>{show(s.estimatedTokens)}</strong><small>{s.tokenCount} 轮有估算 · {s.matched} 轮命中</small></div>
      <div><span>平均检索耗时 · ms</span><strong>{show(s.recallMs)}</strong><small>{s.recallCount} 轮有计时</small></div>
    </div>
    <div className="mq-columns">
      <section><header><h4><ChartNoAxesCombined />每日趋势</h4><select aria-label="质量趋势指标" value={axis} onChange={e => { setAxis(e.target.value as Axis); setIndex(undefined); }}>
        {[...axes, ...qualityChecks].map(([key, title]) => <option key={key} value={key}>{title}</option>)}</select></header>
        <p role="status">{inspect(index ?? trend.length - 1)}</p>
        <div className="mq-chart">{trend.map(({ day }, i) => <button key={day} type="button" aria-label={inspect(i)} aria-pressed={i === (index ?? trend.length - 1)}
          onFocus={() => setIndex(i)} onMouseEnter={() => setIndex(i)} onClick={() => setIndex(i)}><i data-empty={series[i] === null} style={{ height: `${(series[i] ?? 0) * 100 / max}%` }} /></button>)}</div>
        <div className="mq-range"><span>{trend[0].day}</span><span>{trend.at(-1)?.day}</span></div>
        <p>按 UTC 自然日。柱形显示当日样本数、平均值或所选问题中“是”的比例。灰线表示未标注或无数据，不按零计算。</p>
        <p>聊天平均耗时 {show(s.latencyMs)} ms。检索和召回用量只看自动召回，非整轮费用。命中不等于回答正确。</p>
      </section>
      <section><header><h4><ListChecks />人工判断</h4><small>是 / 已判断</small></header>
        <div className="mq-rates">{qualityChecks.map(([key, title, prompt]) => {
          const metric = s.metrics[key];
          return <button type="button" key={key} title={prompt} aria-pressed={axis === key} onClick={() => { setAxis(key); setIndex(undefined); }}>
            <span>{title}</span><b>{fraction(metric)}</b><span>{metric.yes} / {metric.rated}</span></button>;
        })}</div>
        <p>点指标查看趋势。每项只按已判断样本计算，不用未回复推断“打扰”。人工标注可能有偏差。</p>
      </section>
    </div>
  </>;
}

function Review({ details, sample, saving, close, save }: { details: QualityReview; sample: QualityItem; saving: boolean;
  close: () => void; save: (labels: QualityLabels) => void }) {
  const [labels, edit] = React.useState<QualityLabels>(sample.labels);
  const changed = qualityChecks.some(([k]) => labels[k] !== sample.labels[k]);
  return <Modal open title="复核与标注" description={`${time(sample.at)} · ${sample.kind === 'care' ? '预约关心' : '私聊回复'}`} onClose={close} preventClose={saving}
    footer={<><Button variant="outline" disabled={saving} onClick={close}>取消</Button><Button variant="brand" loading={saving} disabled={!changed} onClick={() => save(labels)}>确认保存标注</Button></>}>
    <div className="mq-review">
      {details.question && <><strong>本轮主要发言</strong><blockquote>{details.question}</blockquote></>}
      <strong>已送达回复</strong><blockquote>{details.reply}</blockquote>
      {details.evidence.length > 0 && <details><summary>仍可核对的召回依据 · {details.evidence.length} 条</summary>
        {details.evidence.map((value, i) => <blockquote key={i}>{value}</blockquote>)}</details>}
      <p>仅展示片段；授权前、其他空间、失效或受限内容不作为依据展示。未展示不代表没有依据。无法判断请留空。</p>
      {qualityChecks.filter(([key]) => (sample.kind === 'care') === (key === 'disturbing')).map(([key, , question]) => <label key={key}><span>{question}</span>
        <select aria-label={question} disabled={saving} value={labels[key] === undefined ? '' : labels[key] ? 'yes' : 'no'} onChange={event => {
          const next = { ...labels };
          if (event.target.value === '') delete next[key]; else next[key] = event.target.value === 'yes';
          edit(next);
        }}><option value="">未判断</option><option value="yes">是</option><option value="no">否</option></select></label>)}
      <p>保存只改变本地质量统计，不修改事实或训练模型。全部改回未判断即可撤销本次标注。</p>
    </div>
  </Modal>;
}

function download(data: Pick<QualityReport, 'days' | 'summary' | 'trend'>) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a'); a.href = url; a.download = `memory-quality-${data.days}d.json`;
  try { a.click(); } finally { window.setTimeout(() => URL.revokeObjectURL(url), 2000); }
}

export function MemoryQuality(props: Props) {
  const scope = parseScopeKey(props.scopeKey);
  if (!scope || scope.network === 'persona' || scope.chatType !== 'private') return <section className="memory-panel memory-empty"><ShieldCheck />
    <strong>质量观察仅限本人授权的私聊</strong><p>请先选择具体的私聊。不会采集群聊、独立人格或过去的聊天。</p></section>;
  return <PrivateQuality key={JSON.stringify([props.scopeKey, props.writable])} {...props} />;
}

function PrivateQuality({ scopeKey, writable }: Props) {
  const [snapshot, update] = React.useState<QualityReport>();
  const [days, chooseDays] = React.useState<7 | 30>(7);
  const [page, choosePage] = React.useState(1);
  const [error, fail] = React.useState('');
  const [refresh, reload] = React.useReducer(n => n + 1, 0);
  const [pending, ask] = React.useState<{ action: keyof typeof actions; sample?: QualityItem }>();
  const [preview, open] = React.useState<{ sample: QualityItem; details: QualityReview }>();
  const [busy, wait] = React.useState(false);
  const sequence = React.useRef(0);
  const submitting = React.useRef(false);
  React.useEffect(() => {
    const id = ++sequence.current;
    fail(''); ask(undefined); open(undefined); update(undefined);
    void api<QualityReport>('GET', `${endpoint}?${new URLSearchParams({ scopeKey, days: String(days), page: String(page) })}`).then(report => {
      if (id !== sequence.current) return;
      if (report.scopeKey !== scopeKey || report.days !== days || report.trend?.length !== days || !Array.isArray(report.items)
        || !Number.isSafeInteger(report.consent?.revision)) throw new Error('质量报告不匹配，请刷新后重试');
      update(report);
    }).catch(cause => { if (id === sequence.current) fail(friendlyError(cause)); });
    return () => { sequence.current++; };
  }, [scopeKey, days, page, refresh]);
  // Avoid leaving a private preview on screen when the administrator walks away.
  React.useEffect(() => {
    if (!preview) return;
    const close = () => open(undefined);
    const timer = window.setTimeout(close, 120_000);
    const onHidden = () => { if (document.hidden) close(); };
    document.addEventListener('visibilitychange', onHidden);
    return () => { window.clearTimeout(timer); document.removeEventListener('visibilitychange', onHidden); };
  }, [preview]);
  async function submit(labels?: QualityLabels) {
    const action = labels ? 'rate' : pending?.action;
    const sample = labels ? preview?.sample : pending?.sample;
    if (!snapshot || submitting.current || !action) return;
    const id = sequence.current;
    submitting.current = true; wait(true); fail('');
    const body = { scopeKey, revision: snapshot.consent.revision, action, confirm: true,
      ...(sample ? { id: sample.id, sampleRevision: sample.revision } : {}) };
    try {
      if (action === 'review' && sample) {
        const details = await api<QualityReview>('POST', endpoint, body);
        if (details.scopeKey !== scopeKey || details.id !== sample.id) throw new Error('样本不符，请刷新后重试');
        if (id === sequence.current && !document.hidden) open({ details, sample });
      } else if (action === 'export') {
        const output = await api<Pick<QualityReport, 'days' | 'summary' | 'trend'>>('POST', endpoint, { ...body, days: String(days) });
        if (id === sequence.current) download({ days: output.days, summary: output.summary, trend: output.trend });
      } else {
        await api('POST', endpoint, { ...body, labels });
        if (id === sequence.current) { open(undefined); reload(); }
      }
    } catch (cause) {
      if (id === sequence.current) { fail(friendlyError(cause)); open(undefined); update(undefined); }
    } finally { submitting.current = false; if (id === sequence.current) { wait(false); ask(undefined); } }
  }
  const consent = snapshot?.consent;
  const state = !consent?.armed ? '未开放' : !consent.enabled ? '等待本人确认' : consent.paused ? '已暂停' : snapshot?.recording ? '正在采样' : '学习已关闭';
  const policy = (action: QualityAction, primary = false) => <Button size="sm" variant={primary ? 'brand' : 'outline'} disabled={busy} onClick={() => ask({ action })}>{actions[action][0]}</Button>;
  return <section className="memory-panel memory-quality" aria-label="质量观察">
    <header><h3><ShieldCheck />质量观察</h3><div className="mq-days">{([7, 30] as const).map(n => <button type="button" key={n} disabled={busy} aria-pressed={days === n}
      onClick={() => { choosePage(1); chooseDays(n); }}>近 {n} 天</button>)}</div>
      <Button size="sm" variant="ghost" disabled={busy} aria-label="刷新质量报告" onClick={reload}><RefreshCw size={15} /></Button></header>
    {error ? <p role="alert">{error} <Button size="xs" variant="outline" onClick={reload}>重新读取</Button></p> : !snapshot || !consent ? <p role="status">正在读取授权状态…</p> : <>
      <div className="mq-consent"><div><strong>{state}</strong><p>{!consent.armed ? '先开放此私聊的申请入口。只有对方本人在私聊中确认后，才会开始采样。'
        : !consent.enabled ? '请对方本人在此私聊发送“开启质量评测”，按提示确认。控制台不能代为同意。'
          : `本人已于 ${time(consent.since!)} 确认。可随时在私聊发送“关闭质量评测”撤回并清空。`}</p></div>
        <div className="mq-buttons">{writable && !consent.armed && policy('arm', true)}
          {consent.enabled && (!consent.paused ? policy('pause') : writable && policy('resume', true))}
          {consent.enabled && policy('clear')}{consent.armed && policy('disable')}</div></div>
      <p>仅记录授权后的成功私聊和已送达的预约关心。近 30 个自然日最多 1,000 条，本地保存用量、时间、标注和可关联的记录编号，不复制正文，不上传。管理员可逐条临时复核。</p>
      {!writable && <p>当前未启用读写与学习，可停止或清空已有采样，不能新开、复核或标注。</p>}
      {consent.enabled && (snapshot.summary.total ? <>
        <QualityChart key={days} report={snapshot} />
        <header><h4>最近样本</h4><Button size="sm" variant="outline" disabled={busy} onClick={() => ask({ action: 'export' })}><Download size={14} />导出汇总</Button></header>
        <div className="mq-list">{snapshot.items.map(sample => <article key={sample.id}>
          <div><strong>{sample.kind === 'chat' ? '私聊回复' : '预约关心'}</strong> · {time(sample.at)}<p>{sample.kind === 'chat' ? `命中 ${sample.hits} 条 · 约 ${show(sample.estimatedTokens)} token · ` : ''}耗时 {show(sample.latencyMs)} ms</p></div>
          <span>{Object.keys(sample.labels).length ? `已标注 ${Object.keys(sample.labels).length} 项` : '未标注'}</span>
          {writable && <Button size="xs" variant="outline" disabled={busy} onClick={() => ask({ action: 'review', sample })}>复核样本</Button>}
        </article>)}</div>
        {snapshot.pages > 1 && <div className="mq-buttons"><Button size="xs" variant="outline" disabled={busy || snapshot.page <= 1} onClick={() => choosePage(snapshot.page - 1)}>上一页</Button>
          <span>{snapshot.page} / {snapshot.pages}</span><Button size="xs" variant="outline" disabled={busy || snapshot.page >= snapshot.pages} onClick={() => choosePage(snapshot.page + 1)}>下一页</Button></div>}
      </> : <div className="memory-empty"><ChartNoAxesCombined /><strong>此时段暂无样本</strong><p>不会回填过去的聊天。采样期间完成新的私聊后再刷新，网页聊天还需允许写入记忆。</p></div>)}
      {pending && <Modal open title={`${actions[pending.action][0]}？`} description={<span className="break-all">仅当前私聊 · {scopeKey}</span>}
        preventClose={busy} onClose={() => ask(undefined)} footer={<><Button variant="outline" disabled={busy} onClick={() => ask(undefined)}>取消</Button>
          <Button variant={pending.action === 'clear' || pending.action === 'disable' ? 'destructive' : 'brand'} loading={busy} onClick={() => void submit()}>确认{actions[pending.action][0]}</Button></>}>
        <p className="text-sm leading-relaxed">{actions[pending.action][1]}</p></Modal>}
      {preview && <Review {...preview} saving={busy} close={() => open(undefined)} save={labels => void submit(labels)} />}
    </>}
  </section>;
}
