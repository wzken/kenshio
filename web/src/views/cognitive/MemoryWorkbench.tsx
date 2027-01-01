import * as React from 'react';
import {
  BookOpen, CalendarDays, ChevronLeft, ChevronRight, Clock3, FileSearch, History, Image as ImageIcon,
  ListChecks, MessageSquare, Network, Plus, RefreshCw, Search, SlidersHorizontal, Sparkles, X,
} from 'lucide-react';
import { Button } from '../../components/ui/coss';
import { fetchMemoryPage, GRAPH_SOURCE_TRUST_LABELS, type StudioEvidence, type StudioGraphNode, type StudioHealth } from '../../lib/studio-api';
import { friendlyError } from '../../lib/ui-errors';
import { changeQuery, initialQuery, memoryKindLabel, memoryKinds, memoryStatus, pageOptions, recentDates, type MemoryQuery } from './MemoryQuery';
import { MemoryDetail, MemoryExport } from './MemoryBrowserDetail';
import './memory-browser.css';

export { MemoryDetail };

type Page = Awaited<ReturnType<typeof fetchMemoryPage>>;
const kindKeys = Object.keys(memoryKinds) as Array<keyof typeof memoryKinds>;
const kindIcons = { claim: BookOpen, entity: Network, directive: ListChecks, utterance: MessageSquare };
const compactTime = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

export interface WorkbenchProps {
  active: boolean;
  scopeKey: string;
  revision: number;
  health: StudioHealth | null;
  selectedId?: string;
  evidence: StudioEvidence | null;
  error: string;
  mediaSrc?: string;
  initialFilter?: Partial<MemoryQuery>;
  onPortrait?: (uid: string) => void;
  onPreview: (src: string) => void;
  onSelect: (id?: string) => void;
  onRefresh: () => void;
  onCreate?: () => void;
  onCorrect?: (atom: StudioEvidence['atom']) => void;
  onArchive?: (id: string, seq: number) => void;
  onRollback?: (id: string, mergedId?: string) => void;
  onJump: (id: string) => void;
}

function MemoryRow({ node, expanded, onSelect }: { node: StudioGraphNode; expanded: boolean; onSelect: WorkbenchProps['onSelect'] }) {
  const kind = node.entityAnchor ? 'entity' : node.kind;
  const Icon = kindIcons[kind as keyof typeof memoryKinds] ?? BookOpen;
  const status = memoryStatus(node, Date.now());
  const expired = status === '已过期' || status === '已失效';
  return <article>
    <button className="memory-row" type="button" aria-expanded={expanded} onClick={() => onSelect(expanded ? undefined : node.id)}>
      <span className="mb-kind" data-dim={expired}><Icon size={16} /></span>
      <span className="min-w-0">
        <span className="mb-row-label">
          <strong>{memoryKindLabel(node)}</strong>
          <span>#{node.seq}</span>
          {(expired || node.openLoop || node.temporal === 'plan' || node.temporal === 'past' || node.basis === 'reported') && <b data-dim={expired}>{status}</b>}
          {node.mediaSha256 && <ImageIcon aria-label="含图片" size={14} />}
          <time title={new Date(node.createdAt).toLocaleString('zh-CN')}>{compactTime.format(node.createdAt)}</time>
        </span>
        <span className="mb-row-text line-clamp-2">{node.label || '（暂无正文）'}</span>
        <span className="memory-meta">
          {(node.authorName || node.subjectName) && <span className="truncate">{node.authorName || node.subjectName}</span>}
          {node.sourceTrust && <span>{GRAPH_SOURCE_TRUST_LABELS[node.sourceTrust]}</span>}
          {node.kind === 'claim' && typeof node.confidence === 'number' && <span>置信度 {Math.round(node.confidence * 100)}%</span>}
          {node.kind === 'claim' && node.accessCount !== undefined && <span>{node.accessCount === 0 ? '未访问' : `访问 ${node.accessCount} 次`}</span>}
        </span>
      </span>
      <ChevronRight className="size-4 text-[var(--coss-muted)]" />
    </button>
  </article>;
}

function Distribution({ page, query, health, change }: {
  page: Page; query: MemoryQuery; health: StudioHealth | null; change: (patch: Partial<MemoryQuery>) => void;
}) {
  const total = kindKeys.reduce((sum, kind) => sum + page.counts[kind], 0);
  return <>
    <header><strong>类型分布</strong><span>共 {total} 条</span></header>
    <p>按当前条件统计，不限类型</p>
    <div className="memory-distribution">
      {kindKeys.map(kind => <button key={kind} type="button" onClick={() => change({ kind })} aria-pressed={query.kind === kind}>
        {memoryKinds[kind]}<span><i style={{ width: `${total ? page.counts[kind] / total * 100 : 0}%` }} /></span>{page.counts[kind]}
      </button>)}
    </div>
    <div className="mb-health">
      <strong>共享分区概况</strong><span>全部记录 · 不随筛选变化</span>
      <dl className="mb-fields">
        <dt>生效事实</dt><dd>{health?.activeClaims ?? '—'}</dd>
        <dt>核心记忆块</dt><dd>{health?.coreBlocks ?? '—'}</dd>
        <dt>向量覆盖率</dt><dd>{health && health.vectorEligibleAtoms > 0 ? `${(health.vectorCoverage * 100).toFixed(1)}%` : '—'}</dd>
        <dt>待向量化</dt><dd>{health?.pendingVectors ?? '—'}</dd>
      </dl>
    </div>
    <p>选择一条记录，查看完整正文和来源证据。</p>
  </>;
}

function QuickFilters({ query, change }: { query: MemoryQuery; change: (patch: Partial<MemoryQuery>) => void }) {
  const dates = recentDates(new Date());
  const recent = query.start === dates.start && query.end === dates.end;
  const toggle = (key: 'open' | 'episode') => change({ category: query.category === key ? undefined : key });
  return <div className="mb-shortcuts" role="group" aria-label="快捷筛选">
    <button type="button" aria-pressed={recent} onClick={() => change(recent ? { start: '', end: '' } : dates)}><CalendarDays />近 7 天</button>
    <button type="button" aria-pressed={query.access === 'unaccessed'} onClick={() => change({ access: query.access === 'unaccessed' ? undefined : 'unaccessed' })}><BookOpen />未访问</button>
    <button type="button" aria-pressed={query.category === 'open'} onClick={() => toggle('open')}><Clock3 />待跟进</button>
    <button type="button" aria-pressed={query.category === 'episode'} onClick={() => toggle('episode')}><Sparkles />情景摘要</button>
    <button type="button" aria-pressed={query.status === 'inactive'} onClick={() => change({ status: query.status === 'inactive' ? 'active' : 'inactive' })}><History />历史版本</button>
    {!recent && (query.start || query.end) && <button type="button" aria-pressed onClick={() => change({ start: '', end: '' })}>{query.start || '不限'} 至 {query.end || '不限'} <X /></button>}
    {query.sourceTrust && <button type="button" aria-pressed onClick={() => change({ sourceTrust: undefined })}>{GRAPH_SOURCE_TRUST_LABELS[query.sourceTrust]} <X /></button>}
    {query.access === 'accessed' && <button type="button" aria-pressed onClick={() => change({ access: undefined })}>已访问 <X /></button>}
    {query.category === 'resolved' && <button type="button" aria-pressed onClick={() => change({ category: undefined })}>已结案 <X /></button>}
  </div>;
}

export function MemoryWorkbench(props: WorkbenchProps) {
  const { active, scopeKey, revision, health, selectedId, onSelect } = props;
  const [query, setQuery] = React.useState(() => changeQuery(initialQuery, props.initialFilter ?? {}));
  const [moreFilters, setMoreFilters] = React.useState(false);
  const extraCount = [query.start, query.end, query.category, query.sourceTrust, query.access].filter(Boolean).length;
  const controls = React.useRef<HTMLDivElement>(null);
  const rows = React.useRef<HTMLDivElement>(null);
  const [result, setResult] = React.useState<{ page?: Page; error?: string; request: string }>();
  const options = React.useMemo(() => pageOptions(query), [query]);
  const request = JSON.stringify([scopeKey, revision, query]);
  const page = result?.request === request ? result.page : undefined;
  const error = result?.request === request ? result.error : undefined;
  const pages = Math.max(1, Math.ceil((page?.total ?? 0) / query.pageSize));
  const change = (patch: Partial<MemoryQuery>) => {
    if (patch.page || patch.pageSize) controls.current?.scrollIntoView({ block: 'nearest' });
    onSelect(undefined);
    setQuery(prev => changeQuery(prev, patch));
  };
  const reset = () => { onSelect(undefined); setQuery(initialQuery); };
  const selectedIndex = page?.nodes.findIndex(node => node.id === selectedId) ?? -1;
  const selected = page?.nodes[selectedIndex];
  const filtered = Boolean(extraCount || query.q?.trim() || query.status !== 'active');
  const total = page ? kindKeys.reduce((sum, kind) => sum + page.counts[kind], 0) : 0;

  // Detail navigation can advance past the last visible row. Scroll only the list,
  // not the whole workspace (especially on phones where the list is hidden).
  React.useEffect(() => {
    const list = rows.current;
    const row = list?.children[selectedIndex];
    if (!list?.clientHeight || !row) return;
    const bounds = list.getBoundingClientRect();
    const current = row.getBoundingClientRect();
    if (current.top < bounds.top) list.scrollTop += current.top - bounds.top;
    else if (current.bottom > bounds.bottom) list.scrollTop += current.bottom - bounds.bottom;
  }, [selectedIndex]);

  React.useEffect(() => {
    if (!active || !options) return;
    let current = true;
    const timer = window.setTimeout(() => {
      fetchMemoryPage(scopeKey, options).then(data => {
        if (!current) return;
        if (data.nodes.some(node => node.scopeKey !== scopeKey)) throw new Error('清单作用域不匹配');
        const last = Math.max(1, Math.ceil(data.total / options.pageSize));
        if (options.page > last) {
          onSelect(undefined);
          setQuery(prev => ({ ...prev, page: last }));
        } else setResult({ request, page: data });
      }).catch((err: unknown) => { if (current) setResult({ request, error: friendlyError(err) }); });
    }, options.q ? 240 : 0);
    return () => { current = false; window.clearTimeout(timer); };
  }, [active, scopeKey, request, options, onSelect]);

  if (!active) return null;
  return <section className="memory-workbench memory-browser" aria-label="记忆清单">
    <div className="memory-panel">
      <div className="memory-query-tools" ref={controls}>
        <div role="group" aria-label="按类型浏览" className="memory-kinds">
          {kindKeys.map(kind => <button key={kind} type="button" aria-pressed={query.kind === kind} onClick={() => change({ kind })}>
            {memoryKinds[kind]} <span>{page?.counts[kind] ?? '—'}</span>
          </button>)}
          <button type="button" aria-pressed={!query.kind} onClick={() => change({ kind: undefined })}>全部类型 <span>{page ? total : '—'}</span></button>
        </div>
        <div className="memory-controls memory-main-controls">
          <label className="relative min-w-0 flex-1 basis-48">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 opacity-50" />
            <input aria-label="搜索记忆" type="search" maxLength={200} placeholder="搜索正文、主题、作者或 #序号" value={query.q ?? ''} onChange={e => change({ q: e.target.value })} />
          </label>
          <select aria-label="生效状态" value={query.status} onChange={e => change({ status: e.target.value as MemoryQuery['status'] })}>
            <option value="active">当前生效</option><option value="inactive">已失效 / 历史</option><option value="all">全部状态</option>
          </select>
          <select aria-label="排序方式" value={query.sort} onChange={e => change({ sort: e.target.value as MemoryQuery['sort'] })}>
            <option value="newest">最新优先</option><option value="oldest">最早优先</option><option value="access">访问最多</option>
          </select>
          <Button variant={moreFilters || extraCount ? 'secondary' : 'outline'} size="sm" className="memory-expand" aria-expanded={moreFilters} onClick={() => setMoreFilters(!moreFilters)}>
            <SlidersHorizontal size={14} />{moreFilters ? '收起筛选' : '更多筛选'}{extraCount > 0 && ` (${extraCount})`}
          </Button>
          <Button variant="ghost" size="sm" onClick={reset}>重置</Button>
          <Button variant="outline" size="sm" aria-label="刷新记忆" onClick={props.onRefresh}><RefreshCw className="size-3.5" /></Button>
        </div>
        <div className="memory-controls memory-advanced" data-expanded={moreFilters}>
          <label>从 <input aria-label="创建开始日期" type="date" value={query.start} onChange={e => change({ start: e.target.value })} /></label>
          <label>至 <input aria-label="创建结束日期" type="date" value={query.end} onChange={e => change({ end: e.target.value })} /></label>
          {query.kind === 'claim' && <>
            <select aria-label="情景与承诺" value={query.category ?? ''} onChange={e => change({ category: e.target.value as MemoryQuery['category'] || undefined })}>
              <option value="">不限情景与承诺</option><option value="episode">情景摘要</option><option value="open">待闭环承诺</option><option value="resolved">已结案承诺</option>
            </select>
            <select aria-label="记忆信源" value={query.sourceTrust ?? ''} onChange={e => change({ sourceTrust: e.target.value as MemoryQuery['sourceTrust'] || undefined })}>
              <option value="">不限信源</option>{Object.entries(GRAPH_SOURCE_TRUST_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <select aria-label="记忆访问" value={query.access ?? ''} onChange={e => change({ access: e.target.value as MemoryQuery['access'] || undefined })}>
              <option value="">不限访问</option><option value="accessed">已访问</option><option value="unaccessed">未访问</option>
            </select>
          </>}
        </div>
        <div className="mb-toolbar">
          <QuickFilters query={query} change={change} />
          {page && page.nodes.length > 0 && <MemoryExport key={request} scopeKey={scopeKey} page={query.page} nodes={page.nodes} />}
        </div>
      </div>
      {!options ? <div className="memory-empty" role="alert">请检查起止日期，开始日期不能晚于结束日期，且不支持早于 1970 年的时间。<Button size="sm" variant="outline" onClick={() => change({ start: '', end: '' })}>清除日期</Button></div>
        : error ? <p className="memory-empty" role="alert">{error} <Button size="sm" onClick={props.onRefresh}>重试</Button></p>
        : !page ? <p className="memory-empty" role="status">正在读取记忆与共享分区概况…</p>
        : <div className="memory-results" data-selected={Boolean(selected)} key={request}>
          <div className="memory-rows" ref={rows}>
            {!page.nodes.length && <div className="memory-empty" role="status">
              {filtered ? <FileSearch size={24} /> : <BookOpen size={24} />}
              <strong>{filtered ? '没有符合筛选条件的记录' : `暂无生效的${query.kind ? memoryKinds[query.kind] : '记忆'}`}</strong>
              <p>{filtered ? '试试减少筛选条件，或换一个关键词。' : total ? '当前条件下还有其他类型的记录，可以切换类型查看。'
                : props.onCreate ? '可以手动录入长期事实，或在对话后整理记忆。' : '切换对话空间，或查看包含历史版本的记录。'}</p>
              <div className="flex flex-wrap justify-center gap-2">
                {filtered ? <Button variant="outline" size="sm" onClick={reset}>重置筛选</Button> : <>
                  {props.onCreate && <Button size="sm" variant="outline" onClick={props.onCreate}><Plus size={14} />录入长期事实</Button>}
                  <Button variant="ghost" size="sm" onClick={() => change({ kind: undefined, status: total ? 'active' : 'all' })}>{total ? '查看全部类型' : '查看历史记录'}</Button>
                </>}
              </div>
            </div>}
            {page.nodes.map(node => <MemoryRow key={node.id} node={node} expanded={selectedId === node.id} onSelect={onSelect} />)}
          </div>
          <aside className="memory-inspector" key={selected?.id} aria-label={selected ? '记忆详情' : '类型分布'}>
            {selected ? <>
              <header>
                <strong>记忆详情 · #{selected.seq}</strong>
                <div className="flex items-center gap-1">
                  <Button size="xs" variant="ghost" aria-label="上一条记忆" disabled={selectedIndex <= 0} onClick={() => onSelect(page.nodes[selectedIndex - 1].id)}><ChevronLeft size={15} /></Button>
                  <Button size="xs" variant="ghost" aria-label="下一条记忆" disabled={selectedIndex >= page.nodes.length - 1} onClick={() => onSelect(page.nodes[selectedIndex + 1].id)}><ChevronRight size={15} /></Button>
                  <Button size="xs" variant="ghost" aria-label="关闭记忆详情" onClick={() => onSelect(undefined)}><X size={15} /></Button>
                </div>
              </header>
              <MemoryDetail {...props} node={selected} />
            </> : <Distribution query={query} page={page} change={change} health={health?.scopeKey === scopeKey ? health : null} />}
          </aside>
        </div>}
      {page && page.total > 0 && <div className="memory-controls memory-pager">
        <span role="status" className="mr-auto">共 {page.total} 条 · 第 {query.page} / {pages} 页</span>
        <select aria-label="每页数量" value={query.pageSize} onChange={e => change({ pageSize: Number(e.target.value) })}>
          {[10, 20, 50, 100].map(n => <option key={n} value={n}>{n} 条 / 页</option>)}
        </select>
        <Button variant="outline" size="sm" disabled={query.page <= 1} onClick={() => change({ page: query.page - 1 })}>上一页</Button>
        <Button variant="outline" size="sm" disabled={query.page >= pages} onClick={() => change({ page: query.page + 1 })}>下一页</Button>
      </div>}
    </div>
  </section>;
}
