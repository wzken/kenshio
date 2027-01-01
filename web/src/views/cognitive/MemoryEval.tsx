import * as React from 'react';
import { ArrowDownToLine, BadgeCheck, ChevronRight, CircleStop, FlaskConical, Gauge, Play, RotateCcw, WandSparkles } from 'lucide-react';
import { LONG_MEMORY_CATEGORIES, LONG_MEMORY_PRESETS, type LongMemoryCategory, type LongMemoryReport, type LongMemoryStrategy } from '../../../../src/shared/long-memory';
import { Button, Modal } from '../../components/ui/coss';
import { api } from '../../lib/utils';
import { friendlyError, isApiStatus } from '../../lib/ui-errors';
import './memory-eval.css';

type Preset = typeof LONG_MEMORY_PRESETS[number];
type Policy = Preset & { scopeKey: string; revision: number; previous: Preset['id'] | null; updatedAt: number | null };
interface State {
  scopeKey: string | null;
  policy: Policy | null;
  job: { id: string; state: 'running' | 'completed' | 'failed' | 'cancelled'; startedAt: number; message?: string; report?: LongMemoryReport } | null;
  recommended: string | null;
}
interface Props { scopeKey: string; writable: boolean; choose: () => void; onLab: () => void }
const labels: Record<Preset['id'], string> = { baseline: '默认', balanced: '均衡', compact: '精简', lean: '极简' };
const label = (id: string) => labels[id as Preset['id']] ?? id;
const splits = { overall: '全部问题', train: '校准集', holdout: '留出集' } as const;
const verbs = { apply: '应用推荐', reset: '恢复默认', undo: '恢复上一策略', optimize: '评测并自动优化' } as const;
type Action = keyof typeof verbs;
const count = (n: number) => n.toLocaleString('zh-CN');
const rate = (n: number) => `${(100 * n).toFixed(1)}%`;
const format = (item: Pick<Preset, 'id' | 'limit' | 'charBudget'>) => `${label(item.id)} · ${item.limit} 条 / ${count(item.charBudget)} 字符`;
const endpoint = '/api/cognitive/memory-eval';

function download(report: LongMemoryReport) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = `kenshio-memory-eval-${report.startedAt}.json`;
  try { anchor.click(); } finally { setTimeout(() => URL.revokeObjectURL(url), 2000); }
}

function Breakdown({ row }: { row: LongMemoryStrategy }) {
  const [category, setCategory] = React.useState<LongMemoryCategory | ''>('');
  const failures = row.failures.filter(x => !category || x.category === category);
  return <div className="me-breakdown">
    <div><h4>分项表现 · {label(row.id)}</h4><p>点选一项，核对该类问题的失败样本。</p>
      {(Object.keys(LONG_MEMORY_CATEGORIES) as LongMemoryCategory[]).map(id => {
        const bucket = row.byCategory[id];
        return <button key={id} type="button" aria-pressed={category === id} onClick={() => setCategory(old => old === id ? '' : id)}>
          <span>{LONG_MEMORY_CATEGORIES[id]}</span><i><b style={{ width: `${bucket.queries ? 100 * bucket.passed / bucket.queries : 0}%` }} /></i>
          <span>{bucket.passed} / {bucket.queries}</span></button>;
      })}
    </div>
    <div><h4>{category ? LONG_MEMORY_CATEGORIES[category] : '全部'} · 未通过 {failures.length} 题</h4>
      <p>只展示合成样例。通过指完整命中且无禁止项；无依据题须返回空结果。</p>
      {failures.length ? <ol>{failures.map(f => <li key={f.id}>
        <span>{splits[f.split]} · {LONG_MEMORY_CATEGORIES[f.category]}</span>
        <strong>{f.query}</strong><p>{f.reason}</p>
      </li>)}</ol> : <div className="me-passed"><BadgeCheck size={19} />这组样例未发现失败，不代表真实对话一定正确。</div>}
    </div>
  </div>;
}

function Results({ report, recommended }: { report: LongMemoryReport; recommended: string | null }) {
  const [split, setSplit] = React.useState<keyof typeof splits>('overall');
  const [selected, select] = React.useState(recommended ?? report.baselineId);
  const base = report.strategies[0]!;
  const chosen = report.strategies.find(s => s.id === selected) ?? base;
  const summary = chosen[split];
  const saving = base[split].estimatedTokens - summary.estimatedTokens;
  return <section className="memory-panel me-results">
    <header><div><h3>策略对照</h3><p>{new Date(report.startedAt).toLocaleString('zh-CN')} · {report.suite} · 耗时 {(report.durationMs / 1000).toFixed(2)} 秒</p></div>
      <Button variant="outline" size="sm" onClick={() => download(report)}><ArrowDownToLine size={14} />导出报告</Button>
    </header>
    <div className="me-strip">
      <div><span>合成跨度</span><strong>{report.days} 天</strong><span>{report.scopes} 个空间 · {count(report.atoms)} 条记录</span></div>
      <div><span>{splits[split]}通过 · {label(chosen.id)}</span><strong>{summary.passed} / {summary.queries}</strong><span>越界 {summary.leaks} 题</span></div>
      <div><span>完整命中目标</span><strong>{summary.hits} / {summary.targets}</strong><span>正确弃答 {summary.correctAbstentions} / {summary.abstentions}</span></div>
      <div><span>注入估算 · token</span><strong>{count(summary.estimatedTokens)}</strong><span>{saving > 0 ? `较默认减少 ${rate(saving / base[split].estimatedTokens)}` : saving < 0 ? `较默认增加 ${count(-saving)}` : '与默认相同'}</span></div>
    </div>
    <div className="me-filters" role="group" aria-label="对照数据集">{(Object.keys(splits) as Array<keyof typeof splits>).map(key =>
      <Button key={key} variant={split === key ? 'secondary' : 'ghost'} aria-pressed={split === key} size="xs" onClick={() => setSplit(key)}>{splits[key]} · {base[key].queries}</Button>)}</div>
    <div className="me-table" role="region" aria-label="召回策略对照" tabIndex={0}><table>
      <thead><tr>{['查看方案', '上限 / 字符', '通过', '目标命中', '正确弃答', '噪声条数', '越界', '估算 token', 'P95 毫秒'].map(t => <th key={t}>{t}</th>)}</tr></thead>
      <tbody>{report.strategies.map(s => {
        const score = s[split];
        return <tr key={s.id} data-active={chosen.id === s.id}><td><button type="button" aria-pressed={chosen.id === s.id} onClick={() => select(s.id)}>
          {label(s.id)}{recommended === s.id && <span>推荐</span>}</button></td>
          <td>{s.limit} / {s.charBudget}</td><td>{score.passed} / {score.queries}</td><td>{score.hits} / {score.targets}</td>
          <td>{score.correctAbstentions} / {score.abstentions}</td><td>{score.noise}</td><td>{score.leaks}</td><td>{count(score.estimatedTokens)}</td><td>{score.p95Ms.toFixed(2)}</td></tr>;
      })}</tbody></table></div>
    <p className="me-foot">切换数据集可比较命中和用量。下方分项始终汇总所有问题。噪声是额外返回的非目标记录，token 数由本地估算，不代表模型账单。</p>
    <Breakdown key={chosen.id} row={chosen} />
  </section>;
}

export function MemoryEval({ scopeKey, writable, choose, onLab }: Props) {
  const [state, setState] = React.useState<State>();
  const [error, setError] = React.useState('');
  const [pending, setPending] = React.useState<{ action: Action; base: Policy; target?: Preset; id?: string }>();
  const [busy, setBusy] = React.useState(false);
  const generation = React.useRef(0);
  const writing = React.useRef(false);
  const reload = React.useCallback(async (data?: Record<string, unknown>) => {
    if (writing.current) return;
    const request = ++generation.current;
    setError('');
    if (data) { writing.current = true; setBusy(true); }
    try {
      const result = data ? await api<State>('POST', endpoint, { ...data, scopeKey: scopeKey || undefined })
        : await api<State>('GET', `${endpoint}${scopeKey ? `?scopeKey=${encodeURIComponent(scopeKey)}` : ''}`);
      if (request !== generation.current) return;
      if (result?.scopeKey !== (scopeKey || null) || (scopeKey && result.policy?.scopeKey !== scopeKey)) throw new Error('会话不符，已停止操作');
      setState(result); setPending(undefined);
    } catch (e) {
      if (request === generation.current) {
        setError(isApiStatus(e, 409) ? '任务或策略已改变，刷新后重新核对。' : friendlyError(e));
        setPending(undefined);
      }
    } finally { if (data) { writing.current = false; setBusy(false); } }
  }, [scopeKey]);
  React.useEffect(() => { void reload(); return () => { generation.current++; }; }, [reload]);
  const job = state?.job;
  const running = job?.state === 'running';
  React.useEffect(() => {
    if (!running || busy || error) return;
    const timer = window.setTimeout(() => void reload(), 900);
    return () => window.clearTimeout(timer);
  }, [running, busy, state, error, reload]);
  const policy = state?.policy;
  const canChange = writable && !running && !busy && !error;
  const recommended = LONG_MEMORY_PRESETS.find(p => p.id === state?.recommended);
  function ask(action: Action) {
    if (!policy || !canChange) return;
    const target = action === 'apply' ? recommended : action === 'undo' ? LONG_MEMORY_PRESETS.find(p => p.id === policy.previous)
      : action === 'reset' ? LONG_MEMORY_PRESETS[0] : undefined;
    setPending({ action, base: policy, target, id: action === 'apply' ? job?.id : undefined });
  }
  return <div className="memory-evaluation">
    <section className="memory-panel me-intro">
      <div><h3><FlaskConical size={18} />长期记忆评测</h3>
        <p>在独立内存库中比较四种检索预算，不读取聊天样本，不调用模型。评测的是本地检索结果，不是实际回答准确率。</p></div>
      <div className="me-ops">
        {running ? <Button size="sm" variant="outline" disabled={busy} onClick={() => void reload({ action: 'cancel', id: job.id })}><CircleStop size={15} />取消评测</Button>
          : <Button size="sm" variant="brand" disabled={busy || !state} onClick={() => void reload({ action: 'run' })}><Play size={14} />{job ? '重新评测' : '运行离线评测'}</Button>}
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void reload()}>刷新</Button>
      </div>
    </section>
    {error && <p className="me-error" role="alert">{error}</p>}
    {state && <section className="me-policy">
      <div><h4><Gauge size={16} />{policy ? `当前空间 · ${format(policy)}` : '未选择对话空间'}</h4>
        <p>{!policy ? '可以先跑离线评测。需要应用策略时，请选择一个具体空间。' : !writable ? '当前模式只允许查看，未开放策略调整。' : '只影响这个空间共享分区的自动召回，不改变其他空间或独立人格。'}</p>
      </div>
      <div className="me-ops">
        {!policy ? <Button size="sm" variant="outline" onClick={choose}>选择会话</Button> : <>
          {canChange && recommended && recommended.id !== policy.id && <Button size="sm" variant="brand" onClick={() => ask('apply')}>应用推荐 · {label(recommended.id)}</Button>}
          {canChange && policy.id === 'baseline' && <Button size="sm" variant="outline" onClick={() => ask('optimize')}><WandSparkles size={14} />评测并自动优化</Button>}
          {canChange && policy.previous && <Button size="sm" variant="outline" onClick={() => ask('undo')}><RotateCcw size={14} />恢复上一策略</Button>}
          {canChange && policy.id !== 'baseline' && policy.previous !== 'baseline' && <Button size="sm" variant="ghost" onClick={() => ask('reset')}>恢复默认</Button>}
          <Button size="sm" variant="ghost" onClick={onLab}>召回实验室 <ChevronRight size={13} /></Button>
        </>}
      </div>
    </section>}
    {job?.message && <p role="status" className="me-note">{job.message}</p>}
    {running && <section className="memory-panel memory-empty" role="status"><FlaskConical className="animate-pulse" /><strong>正在校准并验证候选策略</strong><p>任务由本机后台执行。离开页面不会取消，结果保留到下次评测或服务重启。</p></section>}
    {job?.state === 'cancelled' && <p role="status" className="me-note">本次评测已取消，没有应用新策略。</p>}
    {job?.report && <>
      <div className="me-verdict"><strong>{recommended ? `推荐${label(recommended.id)}方案` : '未选出可应用的改进'}</strong> {job.report.reason}</div>
      <Results report={job.report} recommended={state?.recommended ?? null} />
    </>}
    {!job && !error && <section className="memory-panel me-empty"><h3>用同一组问题，比较不同记忆预算</h3>
      <p>先在校准集选择能保留证据、减少噪声与估算用量的方案，再用另一组故事复核。留出集只能否决，不参与选优。单独运行评测不会更改配置。</p>
      <ul>{Object.values(LONG_MEMORY_CATEGORIES).map(c => <li key={c}>{c}</li>)}</ul>
      <p>评测报告在本次服务运行期间共享，可下载 JSON 保存；已确认的会话策略在重启后继续生效。</p></section>}
    {pending && <Modal open title={`${verbs[pending.action]}？`} onClose={() => setPending(undefined)} preventClose={busy}
      footer={<><Button variant="outline" disabled={busy} onClick={() => setPending(undefined)}>取消</Button>
        <Button variant="brand" loading={busy} onClick={() => void reload({ action: pending.action, id: pending.id, revision: pending.base.revision, confirm: true })}>确认{verbs[pending.action]}</Button></>}>
      <div className="space-y-3 break-words text-sm leading-relaxed"><p className="break-all">仅当前空间：{scopeKey}</p><p>现在：{format(pending.base)}</p>
        <p>{pending.target ? `调整为：${format(pending.target)}` : '本次将在后台运行一次评测。只有选出比默认更省且通过留出验证的方案时才会自动应用，最少保留 3 条上限、480 字符预算。'}</p>
        <p>合成数据不代表你的真实对话。下一轮自动召回生效，可恢复上一策略。不会改写记忆或触发消息。</p></div>
    </Modal>}
  </div>;
}
