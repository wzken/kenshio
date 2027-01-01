import * as React from 'react';
import { ChartColumn, Coins, Layers3, RefreshCw, SlidersHorizontal } from 'lucide-react';
import type { MemoryCostReport } from '../../../../src/shared/memory-cost';
import { Button, Modal } from '../../components/ui/coss';
import { friendlyError } from '../../lib/ui-errors';
import { loadMemoryCost, priceKey, readPrices, stages, summarizeCost, validRate, type Price, type Prices } from './memory-cost';
import './memory-cost.css';

const number = (n: number | null) => n === null ? '—' : n.toLocaleString('zh-CN');
const percent = (ratio: number | null) => ratio === null ? '—' : `${(ratio * 100).toFixed(1)}%`;
const amount = (n: number | null) => n === null ? '—' : n > 0 && n < 0.0001 ? '< ¥0.0001' : `¥${n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
const parts = ['稳态锚点', '近期对话', '动态记忆', '本轮输入'];
const fields = [['input', '未命中输入'], ['cached', '缓存命中输入'], ['output', '输出']] as const;
type Summary = ReturnType<typeof summarizeCost>;

function EditPrice({ model, prices, onSave, close }: {
  model: string; prices: Prices; onSave: (rates: Prices, localOnly: boolean) => void; close: () => void;
}) {
  const current = prices.get(model);
  const [draft, setDraft] = React.useState(() => ({ input: String(current?.input ?? ''), cached: String(current?.cached ?? ''), output: String(current?.output ?? '') }));
  const valid = fields.every(([key]) => /^\d+(?:\.\d+)?$/.test(draft[key]) && validRate(Number(draft[key])));
  function save(rate?: Price) {
    const next = new Map(prices);
    if (rate) next.set(model, rate); else next.delete(model);
    let failed = false;
    try { localStorage.setItem(priceKey, JSON.stringify(Object.fromEntries(next))); } catch { failed = true; }
    onSave(next, failed);
    close();
  }
  return <Modal open onClose={close} title="模型估算单价" description={<span className="break-all">{model}</span>} footer={<>
    {current && <Button size="sm" variant="ghost" onClick={() => save()}>移除单价</Button>}
    <Button size="sm" variant="outline" onClick={close}>取消</Button>
    <Button size="sm" variant="brand" disabled={!valid} onClick={() => save({ input: Number(draft.input), cached: Number(draft.cached), output: Number(draft.output) })}>保存并重算</Button>
  </>}>
    <div className="mc-edit">
      <p>人民币元 / 百万 token。按当前价格重算整个时段，仅保存在此浏览器，不修改模型服务配置。</p>
      {fields.map(([key, label]) => <label key={key}>{label}<input aria-label={label} type="text" inputMode="decimal" maxLength={24}
        value={draft[key]} onChange={e => setDraft({ ...draft, [key]: e.target.value.trim() })} /></label>)}
      <p>各项填写 0 至 1,000,000 的数字，0 表示免费。没有缓存折扣时，请将两项输入单价设为相同值。</p>
    </div>
  </Modal>;
}

function Trend({ summary }: { summary: Summary }) {
  const [index, select] = React.useState<number>();
  const [cost, showCost] = React.useState(false);
  const money = cost && !!summary.priced;
  const daily = summary.trend;
  const chosen = daily[index ?? daily.length - 1];
  const peak = Math.max(...daily.map(day => (money ? day.cost : day.total) ?? 0)) || 1;
  return <section className="mc-trend">
    <header><h4><ChartColumn />按日趋势</h4><div className="mc-tabs" role="group" aria-label="趋势指标">
      <button type="button" aria-pressed={!money} onClick={() => showCost(false)}>用量</button>
      <button type="button" aria-pressed={money} disabled={!summary.priced} onClick={() => showCost(true)}>估算费用</button>
    </div></header>
    <p className="mc-tips" aria-live="polite">{chosen.day} · {chosen.reports ? `输入 ${number(chosen.input)} / 输出 ${number(chosen.output)} · ${chosen.priced ? `${amount(chosen.cost)}${chosen.priced < chosen.reports ? '（部分）' : ''}` : '未计价'}` : '没有用量上报'}</p>
    <div className="mc-chart" data-month={daily.length === 30}>
      {daily.map((day, i) => {
        const value = money ? day.cost : day.reports ? day.total : null;
        return <button key={day.day} type="button" onFocus={() => select(i)} onClick={() => select(i)} onMouseEnter={() => select(i)}
          aria-pressed={chosen.day === day.day} aria-label={`${day.day} ${money ? amount(day.cost) : number(value)}${money ? '' : ' token'}`}>
          <i style={{ height: `${100 * (value ?? 0) / peak}%` }} data-missing={value === null} />
          {(daily.length === 7 || i === 0 || i === daily.length - 1 || (i + 1) % 6 === 0) && <span>{day.day.slice(5).replace('-', '/')}</span>}
        </button>;
      })}
    </div>
    <p className="mc-tips">{money ? '仅含已设置单价的模型。' : '输入包含命中缓存的部分，不重复相加。'}点选日期可查看当天数据。</p>
  </section>;
}

function ContextUsage({ report }: { report: MemoryCostReport }) {
  const data = report.context;
  const total = data?.segments.reduce((sum, n) => sum + n, 0) ?? 0;
  return <section className="mc-context"><header><h4><Layers3 />当前会话 · 上下文占用</h4>
    {!!data?.samples && <span>{number(data.samples)} 个样本</span>}</header>
    {report.scopeKey && <p className="mc-tips">{report.scopeKey}</p>}
    {!data?.samples ? <p className="mc-tips">{!data ? '选择对话空间查看四段上下文，仅统计选定会话。' : '暂无有效样本。完成一轮包含四段上下文的对话后再刷新。'}</p> : <>
      <div className="mc-segments">{data.segments.map((n, i) => <div key={parts[i]}>
        <span>{parts[i]}</span><span className="mc-meter"><i style={{ width: `${total ? n / total * 100 : 0}%` }} /></span>
        <b>{number(Math.round(n / data.samples))}</b><span>{percent(total ? n / total : null)}</span></div>)}</div>
      <p className="mc-tips">每轮平均 token 数（估算）与占比。动态记忆还含工具提示等内容，不代表全部记忆成本；不与后台用量相加。</p>
    </>}
    {data && (data.truncated || data.skipped > 0) && <p className="mc-tips">{data.truncated && '仅取最近 20,000 个候选样本。'}{data.skipped > 0 && `已排除 ${data.skipped} 条格式异常的样本。`}</p>}
  </section>;
}

function Breakdown({ summary, edit }: { summary: Summary; edit: (model: string) => void }) {
  const [mode, switchMode] = React.useState<'model' | 'stage'>('model');
  const list = mode === 'model' ? summary.models : summary.stages;
  return <section className="mc-detail"><header><h4>整机整理明细</h4><div className="mc-tabs" role="group" aria-label="明细分组">
    <button type="button" aria-pressed={mode === 'model'} onClick={() => switchMode('model')}>按模型</button>
    <button type="button" aria-pressed={mode === 'stage'} onClick={() => switchMode('stage')}>按环节</button>
  </div></header>
    <div className="mc-row mc-label"><span>{mode === 'model' ? '模型' : '环节'}</span><span>上报次数</span><span>未命中输入</span><span>缓存命中</span><span>输出</span><span>估算费用</span>{mode === 'model' && <span>操作</span>}</div>
    {list.map(row => {
      const name = 'stage' in row ? stages[row.stage] : row.model ?? '未识别模型';
      return <div className="mc-row" key={name}>
        <strong>{name}</strong><span data-label="上报次数">{number(row.reports)}</span>
        <span data-label="未命中输入">{number(row.reports ? row.input - row.cached : null)}</span>
        <span data-label="缓存命中">{number(row.reports ? row.cached : null)}</span>
        <span data-label="输出">{number(row.reports ? row.output : null)}</span>
        <span data-label="估算费用">{amount(row.cost)}{row.priced > 0 && row.priced < row.reports && '（部分）'}</span>
        {'model' in row && !!row.model && <Button size="xs" variant="outline" aria-label={`设置单价 ${name}`} onClick={() => edit(name)}>
          <SlidersHorizontal size={13} />{row.priced ? '调价' : '设单价'}</Button>}
      </div>;
    })}
    <p className="mc-tips">按当前浏览器设置的价格估算，仅合计已计价上报，不是供应商账单。未报告缓存命中数的调用按普通输入估算。</p>
  </section>;
}

export function CostPanel({ report }: { report: MemoryCostReport }) {
  const [editor, edit] = React.useState<string>();
  const [rates, setRates] = React.useState<{ prices: Prices; notice?: string }>(() => {
    try { return { prices: readPrices(localStorage.getItem(priceKey)) }; }
    catch { return { prices: new Map(), notice: '无法读取本机单价。本次重新设置将替换本机单价记录。' }; }
  });
  const summary = React.useMemo(() => summarizeCost(report, rates.prices), [report, rates]);
  return <>
    <div className="mc-summary">
      <div><span>整机整理用量 · token</span><strong>{number(summary.reports ? summary.total : null)}</strong><span>{number(summary.reports)} 次用量上报</span></div>
      <div><span>输入缓存命中率</span><strong>{percent(summary.ratio)}</strong><span>命中 {number(summary.reports ? summary.cached : null)} / 输入 {number(summary.reports ? summary.input : null)}</span></div>
      <div><span>已计价部分</span><strong>{amount(summary.cost)}</strong><span>{summary.priced ? `已计价 ${summary.priced} / ${summary.reports} 次` : '在模型明细中设置单价'}</span></div>
      <div><span>预算账本 · token</span><strong>{number(summary.budget)}</strong><span>今日 {number(report.global.at(-1)?.budgetTokens ?? null)}</span></div>
    </div>
    <p className="mc-tips">{!report.recording && '当前已停止采集，只显示历史记录。'}统计事实提取、情景摘要、事实整合及画像合成，按 UTC 自然日统计，不含聊天、向量和重排。预算账本是单独口径，不能与上报相加。</p>
    <div className="mc-split">{summary.reports ? <Trend summary={summary} /> : <section className="mc-blank">
      <h4><ChartColumn />暂无整理用量上报</h4><p>启用读写与学习，配置记忆整理模型。等待有效对话整理完成后刷新。旧记录如只有预算扣量，不会补造模型、缓存或价格。</p>
    </section>}<ContextUsage report={report} /></div>
    <p className="mc-tips">模型尝试 {number(summary.attempts)} 次，失败 {number(summary.failures)} 次。一次成功尝试也可能没有用量报告。{summary.invalid > 0 && `排除 ${summary.invalid} 条异常或超限上报。`}</p>
    {rates.notice && <p role="alert">{rates.notice}</p>}
    {summary.reports > 0 && <Breakdown summary={summary} edit={edit} />}
    {editor && <EditPrice model={editor} prices={rates.prices} close={() => edit(undefined)} onSave={(prices, failed) =>
      setRates({ prices, notice: failed ? '浏览器存储不可用，调整仅在本页有效。' : undefined })} />}
  </>;
}

export function MemoryCost({ scopeKey }: { scopeKey: string }) {
  const [days, setDays] = React.useState<7 | 30>(7);
  const [refresh, reload] = React.useReducer(n => n + 1, 0);
  const key = JSON.stringify([scopeKey, days, refresh]);
  const [result, setResult] = React.useState<{ key: string; report?: MemoryCostReport; error?: string }>();
  const snapshot = result?.key === key ? result : undefined;
  React.useEffect(() => {
    let live = true;
    loadMemoryCost(scopeKey, days).then(report => { if (live) setResult({ key, report }); })
      .catch(err => { if (live) setResult({ key, error: friendlyError(err) }); });
    return () => { live = false; };
  }, [scopeKey, days, key]);
  return <section className="memory-cost memory-panel" aria-label="记忆成本">
    <header><h3><Coins />记忆成本</h3><div className="mc-tabs" role="group" aria-label="成本时段">
      {([7, 30] as const).map(n => <button key={n} type="button" aria-pressed={days === n} onClick={() => setDays(n)}>近 {n} 天</button>)}
    </div><Button size="sm" variant="ghost" aria-label="刷新记忆成本" onClick={reload}><RefreshCw size={14} /></Button></header>
    {snapshot?.error ? <p role="alert">{snapshot.error} <Button size="xs" variant="outline" onClick={reload}>重试</Button></p>
      : !snapshot?.report ? <p role="status" className="mc-tips">正在核对用量与账本…</p> : <CostPanel report={snapshot.report} />}
  </section>;
}
