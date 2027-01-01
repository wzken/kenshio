import * as React from 'react';
import {
  ArrowUpRight, BookMarked, ChartNoAxesColumn, ChevronRight, ClipboardCheck, Compass, History,
  Layers3, MessagesSquare, Network, NotebookText, RefreshCw, ScrollText, UsersRound,
} from 'lucide-react';
import { Button } from '../../components/ui/coss';
import { GRAPH_SOURCE_TRUST_LABELS, type StudioHealth } from '../../lib/studio-api';
import { api } from '../../lib/utils';
import { friendlyError } from '../../lib/ui-errors';
import type { MemoryQuery } from './MemoryQuery';
import './memory-overview.css';

interface OverviewProps {
  scopeKey: string;
  revision: number;
  health: StudioHealth | null;
  managementAvailable: boolean;
  onJump: (id: string) => void;
  onOpen: (view: 'portraits' | 'reviews' | 'graph' | 'list') => void;
  onBrowse: (filter: Partial<MemoryQuery>) => void;
  onRefresh: () => void;
}

const kinds = [
  ['utterance', '原始对话', MessagesSquare], ['claim', '长期事实', BookMarked],
  ['entity', '核心主题', Network], ['directive', '约定指令', ScrollText],
] as const;
const lists = { latest: '最近写入', popular: '访问最多', upcoming: '需关注' } as const;
type Segment = 'claim' | 'utterance';
type Trust = keyof typeof GRAPH_SOURCE_TRUST_LABELS;
interface Preview {
  id: string; scopeKey: string; seq: number; label: string; accessCount: number; createdAt: number;
  dueAt: number | null; expiresAt: number | null;
}
interface Snapshot {
  scopeKey: string; days: number; generatedAt: number;
  counts: Record<typeof kinds[number][0], number>;
  inactive: number; accessed: number; open: number; expiring: number;
  trend: Array<{ date: string; start: number; claim: number; utterance: number }>;
  edges: { evidence: number; related: number };
  sources: Array<{ source: Trust | null; count: number }>;
  latest: Preview[]; popular: Preview[]; upcoming: Preview[];
}

const count = (n: number) => n.toLocaleString('zh-CN');
const shortDate = (at: number) => new Date(at).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
const validCount = (n: number) => Number.isSafeInteger(n) && n >= 0;

export async function fetchMemoryOverview(scopeKey: string, days: 7 | 30): Promise<Snapshot> {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone?.trim() || 'UTC';
  const query = new URLSearchParams({ scopeKey, timezone, days: String(days) });
  const data = await api<Snapshot>('GET', `/api/cognitive/memory-overview?${query}`);
  if (data?.scopeKey !== scopeKey || data.days !== days || !data.counts || !data.edges
    || ![...kinds.map(([kind]) => data.counts[kind]), data.inactive, data.open, data.expiring, data.accessed,
      data.edges.evidence, data.edges.related].every(validCount)
    || !Array.isArray(data.trend) || data.trend.length !== days
    || !data.trend.every(d => /^\d{4}-\d{2}-\d{2}$/.test(d.date) && validCount(d.claim) && validCount(d.utterance))
    || !Array.isArray(data.sources) || !data.sources.every(s => validCount(s.count)
      && (s.source === null || Object.hasOwn(GRAPH_SOURCE_TRUST_LABELS, s.source)))
    || ![data.latest, data.popular, data.upcoming].every(rows => Array.isArray(rows) && rows.length <= 5
      && rows.every(row => row?.scopeKey === scopeKey && typeof row.id === 'string' && !!row.id
        && typeof row.label === 'string' && validCount(row.seq) && validCount(row.accessCount)))) {
    throw new Error('记忆概览数据或作用域不匹配');
  }
  return data;
}

function Trend({ data, days, onDays, choice, setChoice, onBrowse, onRefresh }: Pick<OverviewProps, 'onBrowse' | 'onRefresh'> & {
  data: Snapshot; days: 7 | 30; onDays: (next: 7 | 30) => void; choice?: Segment; setChoice: (choice: Segment) => void;
}) {
  const [point, setPoint] = React.useState<number>();
  const { trend } = data;
  const total = (key: Segment) => trend.reduce((n, item) => n + item[key], 0);
  const kind = choice ?? (total('claim') || !total('utterance') ? 'claim' : 'utterance');
  const peak = Math.max(1, ...trend.map(item => item[kind]));
  const selected = point !== undefined ? trend[point] : undefined;
  const browseDate = (day: string) => onBrowse({ kind, status: 'active', start: day, end: day });
  return <section className="mo-trend" aria-label="记忆趋势">
    <header><h3><ChartNoAxesColumn />记忆趋势</h3>
      <div className="mo-switch" role="group" aria-label="趋势时间范围">
        {([7, 30] as const).map(n => <button key={n} type="button" aria-pressed={n === days} onClick={() => onDays(n)}>近 {n} 天</button>)}
      </div>
      <Button variant="ghost" size="sm" aria-label="刷新记忆概览" onClick={onRefresh}><RefreshCw size={14} /></Button>
    </header>
    <div className="mo-totals" role="group" aria-label="趋势指标">
      {(['claim', 'utterance'] as const).map(k => <button key={k} type="button" onClick={() => setChoice(k)} aria-pressed={kind === k}>
        <span>{k === 'claim' ? '新增事实' : '入账对话'}</span><strong>{count(total(k))}</strong>
      </button>)}
      <span className="mo-readout" aria-live="polite">{selected ? `${selected.date.slice(5).replace('-', '/')} · ${count(selected[kind])} 条` : `活跃 ${trend.filter(d => d[kind] > 0).length} 天`}</span>
    </div>
    <div className="mo-bars" data-month={days === 30} onMouseLeave={() => setPoint(undefined)}>
      {trend.map(({ date, [kind]: n }, i) => <button key={date} type="button" onFocus={() => setPoint(i)} onBlur={() => setPoint(undefined)}
        aria-label={`${date} ${kind === 'claim' ? '新增事实' : '入账对话'} ${n} 条，查看清单`}
        onMouseEnter={() => setPoint(i)} onClick={() => browseDate(date)}>
        <span className="mo-bar" style={{ height: `${100 * n / peak}%` }} data-empty={!n}>
          {days === 7 && n > 0 && <span aria-hidden="true">{count(n)}</span>}
        </span>
        {(days === 7 || i === 0 || i === days - 1 || (i + 1) % 6 === 0) && <span className="mo-day">{i === days - 1 ? '今天' : date.slice(5).replace('-', '/')}</span>}
      </button>)}
    </div>
    <p className="mo-help">按本地日期统计目前仍生效的记录。{total(kind) ? '点击柱形查看当天清单。' : `近 ${days} 天暂无${kind === 'claim' ? '新增事实' : '入账对话'}。`}</p>
  </section>;
}

function FactList({ data, onJump, onBrowse }: Pick<OverviewProps, 'onJump' | 'onBrowse'> & { data: Snapshot }) {
  const [tab, setTab] = React.useState<keyof typeof lists>('latest');
  const rows = data[tab];
  return <section className="memory-panel mo-facts">
    <header><h3><NotebookText />事实速览</h3>
      <div className="mo-switch" role="group" aria-label="选择事实排行">
        {(Object.keys(lists) as Array<keyof typeof lists>).map(key => <button key={key} type="button" aria-pressed={tab === key} onClick={() => setTab(key)}>{lists[key]}</button>)}
      </div>
    </header>
    {tab === 'upcoming' && <p className="mo-help">待闭环承诺 {count(data.open)} 条 · 7 天内到期 {count(data.expiring)} 条，按最早时间排列。</p>}
    {tab === 'popular' && <p className="mo-help">按累计访问次数排序，不等同于回复引用次数。浏览本页不会增加访问次数。</p>}
    {rows.length ? <ol>{rows.map(row => <li key={row.id}>
      <button className="mo-fact" type="button" onClick={() => onBrowse({ kind: 'claim', status: 'active', q: `#${row.seq}` })}>
        <span className="mo-seq">#{row.seq}</span><span>{row.label || '（无正文）'}</span>
        <span className="mo-fact-meta">{tab === 'upcoming' ? <>
          {row.dueAt !== null && <span>{row.dueAt < data.generatedAt ? '已过约定时间' : '待跟进'} · {shortDate(row.dueAt)}</span>}
          {row.expiresAt !== null && <span>{shortDate(row.expiresAt)} 到期</span>}
        </> : <><span>{shortDate(row.createdAt)}</span><span>访问 {count(row.accessCount)} 次</span></>}</span>
      </button>
      <button type="button" title="星图定位" aria-label={`在星图中定位 #${row.seq}`} className="mo-jump" onClick={() => onJump(row.id)}><Compass size={16} /></button>
    </li>)}</ol> : <p className="mo-blank">{tab === 'upcoming' ? '没有待闭环承诺或即将到期的事实。' : tab === 'popular' ? '暂时没有已记录访问的事实。' : '当前没有生效事实。开启学习后，符合条件的对话才会整理为事实。'}</p>}
    <footer>
      <button type="button" onClick={() => onBrowse(tab === 'upcoming' ? { kind: 'claim', category: 'open' } : tab === 'popular'
        ? { kind: 'claim', sort: 'access', access: 'accessed' } : { kind: 'claim', sort: 'newest' })}>
        {tab === 'upcoming' ? '查看待闭环承诺' : tab === 'popular' ? '查看已访问事实' : '查看全部事实'}<ArrowUpRight />
      </button>
      <button type="button" onClick={() => onBrowse({ kind: undefined, status: 'inactive' })}><History />历史记录 {count(data.inactive)}</button>
    </footer>
  </section>;
}

export function MemoryOverview(props: OverviewProps) {
  const { revision, scopeKey, managementAvailable, onOpen, onBrowse, onRefresh } = props;
  const [days, setDays] = React.useState<7 | 30>(7);
  const [choice, setChoice] = React.useState<Segment>();
  const [result, setResult] = React.useState<{ key: string; data?: Snapshot; error?: string }>();
  const key = JSON.stringify([scopeKey, days, revision]);
  const snapshot = result?.key === key ? result : undefined;
  const data = snapshot?.data;
  React.useEffect(() => {
    if (!scopeKey) return;
    let active = true;
    fetchMemoryOverview(scopeKey, days)
      .then(value => { if (active) setResult({ key, data: value }); })
      .catch((err: unknown) => { if (active) setResult({ key, error: friendlyError(err) }); });
    return () => { active = false; };
  }, [scopeKey, days, key]);
  if (!scopeKey) return null;
  if (snapshot?.error) return <section role="alert" className="memory-panel memory-empty">{snapshot.error}<Button size="sm" onClick={onRefresh}>重试</Button></section>;
  if (!data) return <section role="status" className="memory-panel memory-empty">正在汇总当前空间的记忆…</section>;
  const total = kinds.reduce((sum, [id]) => sum + data.counts[id], 0);
  if (!total) return <section className="memory-panel memory-empty">
    <BookMarked /><strong>这个空间还没有生效记录</strong>
    <p>切换到有历史的对话空间，或先在清单中查看记录。网页聊天默认不写入长期记忆。</p>
    <div className="flex flex-wrap justify-center gap-2">
      <Button size="sm" variant="outline" onClick={() => onBrowse({ kind: undefined, status: 'all' })}>查看清单{data.inactive ? ` · ${count(data.inactive)} 条历史` : ''}</Button>
      {managementAvailable && <Button size="sm" variant="outline" onClick={() => onOpen('portraits')}>管理画像</Button>}
      <Button size="sm" variant="ghost" onClick={onRefresh}>刷新</Button>
    </div>
  </section>;
  return <div className="memory-overview" aria-label="记忆概览">
    <div className="memory-panel mo-primary">
      <Trend data={data} days={days} onDays={setDays} choice={choice} setChoice={setChoice} onBrowse={onBrowse} onRefresh={onRefresh} />
      <section className="mo-composition">
        <header><h3><Layers3 />生效记录</h3><strong>{count(total)} 条</strong></header>
        <div className="mo-layer-list">{kinds.map(([kind, label, Icon]) => <button key={kind} type="button" onClick={() => onBrowse({ kind, status: 'active' })}>
          <Icon size={16} /><span>{label}</span><strong>{count(data.counts[kind])}</strong><ChevronRight size={14} />
        </button>)}</div>
        <button type="button" className="mo-graph" onClick={() => onOpen('graph')}>
          <span>证据链 {count(data.edges.evidence)} · 关联边 {count(data.edges.related)}</span><span>星图 <ArrowUpRight /></span>
        </button>
      </section>
    </div>
    {managementAvailable && <div className="mo-shortcuts">
      <button type="button" onClick={() => onOpen('portraits')}><UsersRound />画像管理<ChevronRight /></button>
      <button type="button" onClick={() => onOpen('reviews')}><ClipboardCheck />审核提案<ChevronRight /></button>
      {data.open > 0 && <button type="button" onClick={() => onBrowse({ kind: 'claim', category: 'open' })}>待闭环 {count(data.open)}<ChevronRight /></button>}
      {data.expiring > 0 && <span>7 天内到期 {count(data.expiring)} 条</span>}
    </div>}
    <div className="mo-secondary">
      <FactList data={data} onBrowse={onBrowse} onJump={props.onJump} />
      <section className="memory-panel mo-sources">
        <header><h3>事实信源</h3><span>共 {count(data.counts.claim)} 条</span></header>
        {data.sources.length ? <ul>{data.sources.map(({ source, count: amount }) => {
          const pct = amount / data.counts.claim * 100;
          return <li key={source ?? 'unknown'}><button type="button" disabled={!source}
            onClick={() => { if (source) onBrowse({ kind: 'claim', sourceTrust: source }); }}>
            <span>{source ? GRAPH_SOURCE_TRUST_LABELS[source] : '未标注'}</span><b>{count(amount)}</b><span>{pct.toFixed(1)}%</span>
            <span className="mo-track"><i style={{ width: `${pct}%` }} /></span>
          </button></li>;
        })}</ul> : <p className="mo-blank">有生效事实后，这里会按来源显示分布。</p>}
        <footer><button type="button" onClick={() => onBrowse({ kind: 'claim', access: 'unaccessed' })}>
          未访问 {count(data.counts.claim - data.accessed)} 条<ArrowUpRight />
        </button></footer>
      </section>
    </div>
  </div>;
}
