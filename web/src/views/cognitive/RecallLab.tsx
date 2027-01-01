import * as React from 'react';
import { ChevronDown, Compass, FlaskConical, GitCompareArrows, Layers3, ListFilter, Search, ShieldCheck, SlidersHorizontal, X } from 'lucide-react';
import { Button } from '../../components/ui/coss';
import { friendlyError, isApiStatus } from '../../lib/ui-errors';
import { channels, compareHits, factors, outcomes, runRecallLab, type Decision, type LabResult, type Trial } from './recall-lab';
import './recall-lab.css';

interface Props {
  scopeKey: string;
  writable: boolean;
  onJump: (id: string) => void;
  onRetention?: (seq: number) => void;
}

const types = { claim: '事实', utterance: '原话', directive: '指令' };
const ranks = (seqs: number[]) => seqs.length ? seqs.map(n => `#${n}`).join('、') : '无';

function Stats({ label, trial }: { label: string; trial: Trial }) {
  return <div className="rl-stats">
    <strong>{label}</strong><span>命中 <b>{trial.hits.length}</b> / {trial.limit} 条</span>
    <span>字符 <b>{trial.debug.chars}</b> / {trial.charBudget}</span><span>约 <b>{trial.estimatedTokens}</b> token</span>
    <span>检索 {trial.debug.ms.toFixed(1)} ms</span>
  </div>;
}

function Funnel({ trial, vector }: { trial: Trial; vector: boolean }) {
  const peak = Math.max(1, ...trial.debug.paths.map(p => p.candidates));
  return <section className="rl-funnel">
    <h4><Layers3 size={15} />通道明细</h4>
    <div className="rl-path rl-muted"><span>通道</span><span>候选</span><span>保留</span><span>新增</span></div>
    {trial.debug.paths.map(p => {
      const off = !vector && (p.path === 'hot' || p.path === 'cold');
      return <div key={p.path} className="rl-path" title={`本路耗时 ${p.ms.toFixed(2)} ms`}>
        <span>{channels[p.path]}</span>
        {off ? <span className="rl-path-off">未启用</span> : <>
          <span>{p.candidates}</span><span>{p.allowed - p.supersededDropped}</span><span>{p.added}</span>
          <i><b style={{ width: `${100 * p.candidates / peak}%` }} /></i>
        </>}
      </div>;
    })}
    <p className="rl-muted">按通道顺序合并，重复命中 {trial.debug.deduped} 次。“新增”只计第一次出现的记录，不等于最终注入。未识别到日期时不启动时间通道。</p>
  </section>;
}

export function Explanation({ row, onJump, onRetention, writable, skip, onToggle, disabled }: Omit<Props, 'scopeKey'> & {
  row: Decision; skip: boolean; onToggle?: () => void; disabled: boolean;
}) {
  const dropped = !row.rank;
  const unscored = row.outcome === 'temporal' || row.outcome === 'weak';
  return <article className="rl-decision" data-skip={skip}>
    <details>
      <summary>
        <span className="rl-line"><strong>#{row.seq} · {types[row.kind]}</strong>
          <span>{row.contributions.map(c => channels[c.path]).join(' + ')}</span>
          <span>{outcomes[row.outcome]}{row.reserved ? ' · 图谱保留' : ''}</span>
          <ChevronDown size={15} />
        </span>
        <span className="rl-preview">{row.preview || '这条记录没有正文'}</span>
      </summary>
      <div className="rl-score">
        <div className="rl-line">
          <strong>{unscored ? '未进入排序' : `综合分 ${row.score.toFixed(5)}`}</strong>
          <span>写入 {row.ageDays} 天前</span><span>访问 {row.accessCount} 次</span>
          {row.confidence != null && row.confidence >= 0 && row.confidence <= 1 && <span>置信度 {Math.round(row.confidence * 100)}%</span>}
        </div>
        <div className="rl-line">{row.contributions.map(c => <span key={c.path}>{channels[c.path]} 第 {c.rank} 名 +{c.score.toFixed(5)}</span>)}</div>
        {!unscored && <div className="rl-line">{(Object.keys(factors) as Array<keyof typeof factors>).map(key =>
          <span key={key} data-adjusted={row.factors[key] !== 1}>{factors[key]} ×{Number(row.factors[key].toFixed(3))}</span>)}</div>}
        {!unscored && <p className="rl-muted">通道贡献相加后乘以上述系数，分数不是概率。基础质量综合类型、冷热层、可见性、时间、访问和置信度，最终还需去重并满足条数与字符上限。</p>}
        {row.outcome === 'weak' && <p className="rl-muted">只有关键词通道返回了零散线索，没有足够证据支持问题中的具体属性。</p>}
        <div className="rl-line">
          <Button variant="outline" size="xs" onClick={() => onJump(row.atomId)}><Compass size={13} />星图定位</Button>
          {row.retentionEligible && writable && onRetention && <Button variant="ghost" size="xs" onClick={() => onRetention(row.seq)}><SlidersHorizontal size={13} />调整留存</Button>}
        </div>
      </div>
    </details>
    {!dropped && onToggle && <button type="button" className="rl-skip" disabled={disabled} aria-pressed={skip}
      aria-label={`对照排除 #${row.seq}`} onClick={onToggle}>{skip ? '取消排除' : '对照排除'}</button>}
  </article>;
}

function Injection({ trial }: { trial: Trial }) {
  return <section className="rl-prompt"><h4>模拟注入文本</h4>
    {trial.text ? <pre>{trial.text}</pre> : <p className="rl-muted">本次没有注入记忆。</p>}
    <p className="rl-muted">只显示实际装入自动召回段的文本，不含人格、近期对话或本轮消息。token 数为本地估算，耗时不含向量请求。</p>
  </section>;
}

function ResultView({ data, skipped, toggle, busy, ...props }: Props & {
  data: LabResult; skipped: string[]; toggle: (id: string) => void; busy: boolean;
}) {
  const { baseline, comparison } = data;
  const [side, setSide] = React.useState<'A' | 'B'>(comparison ? 'B' : 'A');
  const trial = side === 'B' && comparison ? comparison : baseline;
  const diff = comparison && compareHits(baseline, comparison);
  return <section className="rl-report memory-panel" aria-label="召回实验结果">
    <header>
      <Stats label="A · 当前策略" trial={baseline} />
      {comparison && diff && <>
        <Stats label="B · 临时对照" trial={comparison} />
        <div className="rl-changes">
          <span>新增 {ranks(diff.added)}</span><span>不再注入 {ranks(diff.removed)}</span>
          <strong>{diff.delta === 0 ? '估算用量不变' : `预计${diff.delta > 0 ? '多用' : '少用'} ${Math.abs(diff.delta)} token`}</strong>
        </div>
      </>}
    </header>
    <div className="rl-columns">
      <section className="rl-main">
        <header><h4><ListFilter size={15} />命中与排序</h4>
          {comparison && <div className="rl-sides" role="group" aria-label="查看实验结果">
            {(['A', 'B'] as const).map(key => <button key={key} type="button" aria-pressed={side === key} onClick={() => setSide(key)}>{key === 'A' ? 'A 基准' : 'B 对照'}</button>)}
          </div>}
        </header>
        <p className="rl-muted">展开记录看通道贡献与加权。{trial === baseline ? '选“对照排除”可在 B 组临时移除，不会修改原文。' : '切换到 A 组可调整排除项。'}</p>
        {trial.hits.length === 0 && <div className="rl-empty"><strong>本轮未命中</strong><p>检查时间和关键词、可见范围或字符预算。已过期、停学期间的原话和识别出的短时状态不作为长期记忆注入。</p></div>}
        {trial.hits.map(row => <Explanation key={`${side}:${row.atomId}`} {...props} row={row} skip={trial === baseline && skipped.includes(row.atomId)}
          onToggle={trial === baseline ? () => toggle(row.atomId) : undefined} disabled={busy} />)}
        {trial.excludedCount > 0 && <details key={side} className="rl-dropped"><summary>未入选 · {trial.excludedCount} 条{trial.excludedCount > trial.excluded.length ? `（显示前 ${trial.excluded.length} 条）` : ''}</summary>
          <p className="rl-muted">仅显示通过范围和权限筛选、但未装入本轮的记录。未进入候选集的记录不会在这里出现。</p>
          {trial.excluded.map(row => <Explanation key={row.atomId} {...props} row={row} skip={false} disabled={busy} />)}
        </details>}
      </section>
      <aside><Funnel trial={trial} vector={data.embeddingAvailable} /><Injection trial={trial} /></aside>
    </div>
  </section>;
}

function Experiment(props: Props) {
  const { scopeKey } = props;
  const [text, setText] = React.useState('');
  const [vector, setVector] = React.useState(false);
  const [busy, setBusy] = React.useState<'test' | 'compare'>();
  const [result, setResult] = React.useState<LabResult>();
  const [iteration, setIteration] = React.useState(0);
  const [issue, setIssue] = React.useState('');
  const [limit, setLimit] = React.useState('4');
  const [budget, setBudget] = React.useState('800');
  const [skip, setSkip] = React.useState<string[]>([]);
  const generation = React.useRef(0);
  React.useEffect(() => () => { generation.current++; }, []);
  const clear = () => { setResult(undefined); setIssue(''); setSkip([]); };
  const resetCompare = () => {
    setResult(prev => prev && { ...prev, comparison: undefined });
    setIssue('');
  };
  const toggle = (id: string) => {
    resetCompare();
    setSkip(prev => prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]);
  };
  const validPlan = Number.isInteger(+limit) && +limit > 0 && +limit <= 20 && Number.isInteger(+budget) && +budget > 0 && +budget <= 6000;
  const submit = async (compare: boolean) => {
    if (busy || !text.trim() || (compare && (!validPlan || !result))) return;
    const revision = ++generation.current;
    setBusy(compare ? 'compare' : 'test'); setIssue('');
    try {
      const response = await runRecallLab({ scopeKey, text: text.trim(), useEmbedding: vector,
        ...(compare ? { compare: { limit: Number(limit), charBudget: Number(budget), excludedAtomIds: skip } } : {}) });
      if (revision === generation.current) { setResult(response); setIteration(revision); if (!compare) setSkip([]); }
    } catch (cause) {
      if (revision !== generation.current) return;
      clear();
      setIssue(isApiStatus(cause, 409) ? '基准已变化，请重新测试后再选择排除项。' : friendlyError(cause));
    } finally { if (revision === generation.current) setBusy(undefined); }
  };
  return <div className="recall-lab" aria-label="召回实验室">
    <section className="memory-panel rl-query">
      <header><h3><FlaskConical size={17} />召回实验室</h3><span className="rl-muted"><ShieldCheck size={14} />仅当前共享分区 · 不写入访问次数</span></header>
      <form onSubmit={event => { event.preventDefault(); void submit(false); }}>
        <label><Search size={16} /><input type="search" aria-label="召回问题" maxLength={500} value={text} disabled={!!busy}
          placeholder="输入你想问助手的问题，例如：周末的集合地点在哪里？" onChange={event => { clear(); setText(event.target.value); }} /></label>
        <Button type="submit" variant="brand" loading={busy === 'test'} disabled={!!busy || !text.trim()}>测试召回</Button>
      </form>
      <div className="rl-options">
        <label><input type="checkbox" checked={vector} disabled={!!busy} onChange={event => { clear(); setVector(event.target.checked); }} />使用已配置的向量模型</label>
        <span>勾选后每次运行可能向服务商发送问题并产生费用。默认离线，不调用聊天模型或远程精排。</span>
      </div>
      {issue && <p className="rl-issue" role="alert">{issue}</p>}
      {result && vector && !result.embeddingAvailable && <p className="rl-issue" role="status">向量模型或索引不可用，已降级为本地检索。</p>}
      {result && <div className="rl-compare">
        <strong><GitCompareArrows size={15} />B 组对照</strong>
        <label>最多 <input type="number" min={1} max={20} value={limit} disabled={!!busy} aria-label="对照条数" onChange={e => { resetCompare(); setLimit(e.target.value); }} /> 条</label>
        <label>预算 <input type="number" min={1} max={6000} value={budget} disabled={!!busy} aria-label="对照字符预算" onChange={e => { resetCompare(); setBudget(e.target.value); }} /> 字符</label>
        <Button size="sm" variant="outline" disabled={!validPlan || !!busy} loading={busy === 'compare'} onClick={() => void submit(true)}>运行对照</Button>
        <div className="rl-chips">{!validPlan ? '条数应为 1–20 的整数，字符预算为 1–6000 的整数。' : <>
          <span>重新计算 A 和 B，不更改线上策略。{skip.length ? 'B 组排除：' : ''}</span>
          {result.baseline.hits.filter(hit => skip.includes(hit.atomId)).map(hit => <button type="button" key={hit.atomId} disabled={!!busy}
            aria-label={`取消排除 #${hit.seq}`} onClick={() => toggle(hit.atomId)}>#{hit.seq}<X size={12} /></button>)}
        </>}</div>
      </div>}
    </section>
    {result ? <ResultView key={`${iteration}:${!!result.comparison}`} {...props} data={result} busy={!!busy} skipped={skip} toggle={toggle} />
      : !busy && !issue && <div className="rl-start"><Search size={22} /><strong>哪些记忆会进入本轮上下文？</strong>
        <p>先用当前会话的召回策略检索，再临时排除某条命中或调整字数，对比注入内容。这里不读取其他会话的公开记录、独立人格或短时状态。</p></div>}
  </div>;
}

export function RecallLab(props: Props) {
  return <Experiment key={JSON.stringify([props.scopeKey, props.writable])} {...props} />;
}
