import * as React from 'react';
import { ArrowUpRight, BookOpen, Boxes, ChevronRight, CircleCheck, Clock3, FileSearch, Plus, RefreshCw, ScanLine, Search, SlidersHorizontal, X } from 'lucide-react';
import { Button } from '../../components/ui/coss';
import { fetchMemoryPage, GRAPH_SOURCE_TRUST_LABELS, type StudioEvidence, type StudioGraphNode, type StudioHealth } from '../../lib/studio-api';
import { formatVisibility } from '../../lib/humanize';
import { friendlyError } from '../../lib/ui-errors';
import { activeClaim, changeQuery, initialQuery, pageOptions, type MemoryQuery } from './MemoryQuery';

type Page = Awaited<ReturnType<typeof fetchMemoryPage>>;
const kinds = { claim: '长期事实', entity: '核心主题', directive: '约定指令', utterance: '原始对话' } as const;
const kindKeys = Object.keys(kinds) as Array<keyof typeof kinds>;
const time = (value: number) => new Date(value).toLocaleString('zh-CN', { hour12: false });

interface WorkbenchProps {
  active: boolean;
  scopeKey: string;
  revision: number;
  health: StudioHealth | null;
  selectedId?: string;
  evidence: StudioEvidence | null;
  error: string;
  mediaSrc?: string;
  onPreview: (src: string) => void;
  onSelect: (id?: string) => void;
  onRefresh: () => void;
  onCreate?: () => void;
  onCorrect?: (atom: StudioEvidence['atom']) => void;
  onArchive?: (id: string, seq: number) => void;
  onRollback?: (id: string, mergedId?: string) => void;
  onJump: (id: string) => void;
}

export function MemoryDetail({ node, ...props }: WorkbenchProps & { node: StudioGraphNode }) {
  const { evidence, onCorrect, onArchive, onRollback, mediaSrc } = props;
  if (node.scopeKey !== props.scopeKey || props.selectedId !== node.id) return null;
  if (props.error) return <p role="alert">{props.error} <Button size="xs" onClick={props.onRefresh}>重试</Button></p>;
  if (!evidence || evidence.atom.id !== node.id || !('scopeKey' in evidence.atom) || evidence.atom.scopeKey !== props.scopeKey) return <p role="status">正在读取原文与证据…</p>;
  const editable = activeClaim(node, Date.now()) && evidence.atom.kind === 'claim';
  return <div className="memory-detail">
    {mediaSrc && <button type="button" onClick={() => props.onPreview(mediaSrc)}><img className="max-h-36 rounded-lg" src={mediaSrc} alt="查看记忆原图" /></button>}
    <p className="whitespace-pre-wrap text-sm font-medium">{evidence.atom.content || '（暂无正文）'}</p>
    <div className="memory-meta">
      <span>{time(node.createdAt)}</span>
      <span>{formatVisibility(node.visibility)}</span>
      {node.expiresAt !== undefined && <span>有效至 {time(node.expiresAt)}</span>}
      {node.episode && <span>情景：{time(node.episode.validFrom)} — {time(node.episode.validUntil)}</span>}
      {node.openLoop && <span>{node.openLoop.status === 'open' ? '待闭环' : '已结案'} · 到期 {time(node.openLoop.dueAt)}</span>}
      {typeof evidence.atom.confidence === 'number' && <span>置信度 {Math.round(evidence.atom.confidence * 100)}%</span>}
    </div>
    <strong className="border-t border-[var(--coss-border)] pt-3 text-xs">来源证据 · {evidence.evidence.length}</strong>
    {evidence.evidence.length === 0 && <p className="text-xs text-[var(--coss-muted)]">没有可查看的直接来源。</p>}
    {evidence.evidence.map(source => <blockquote key={source.linkId} className="whitespace-pre-wrap border-l-2 border-current/20 pl-3 text-sm">
      {source.content || '（来源原文为空）'}
    </blockquote>)}
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" onClick={() => props.onJump(node.id)}>星图定位 <ArrowUpRight className="size-3" /></Button>
      {editable && !node.entityAnchor && onCorrect && <Button size="sm" variant="brand" onClick={() => onCorrect(evidence.atom)}>修正</Button>}
      {editable && onArchive && <Button size="sm" variant="outline" onClick={() => onArchive(node.id, node.seq)}>归档（遗忘）</Button>}
      {onRollback && evidence.supersedes.map(link => <Button key={link.linkId} size="sm" variant="outline"
        onClick={() => onRollback(link.linkId, link.mergeBatch ? link.src : undefined)}>{link.mergeBatch ? '撤销整批合并' : '回滚此版本'}</Button>)}
    </div>
  </div>;
}

export function MemoryWorkbench(props: WorkbenchProps) {
  const { active, scopeKey, revision, health, selectedId, onSelect } = props;
  const [query, setQuery] = React.useState(initialQuery);
  const [moreFilters, setMoreFilters] = React.useState(false);
  const extraCount = [query.start, query.end, query.category, query.sourceTrust, query.access].filter(Boolean).length;
  const controls = React.useRef<HTMLDivElement>(null);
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
  const selected = page?.nodes.find(node => node.id === selectedId);
  const filtered = Boolean(extraCount || query.q?.trim() || query.status !== 'active');
  const total = page ? kindKeys.reduce((sum, kind) => sum + page.counts[kind], 0) : 0;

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
  return <section className="memory-workbench" aria-label="记忆清单">
    <div className="memory-metrics" aria-label="共享分区概况">
      <div><CircleCheck />生效事实<strong>{health?.activeClaims ?? '—'}</strong></div>
      <div><Boxes />核心记忆块<strong>{health?.coreBlocks ?? '—'}</strong></div>
      <div><ScanLine />向量覆盖率<strong>{health && health.vectorEligibleAtoms > 0 ? `${(health.vectorCoverage * 100).toFixed(1)}%` : '—'}</strong></div>
      <div><Clock3 />待向量化<strong>{health?.pendingVectors ?? '—'}</strong></div>
    </div>
    <div className="memory-panel">
      <div className="memory-query-tools" ref={controls}>
        <div role="group" aria-label="按类型浏览" className="memory-kinds">
          {kindKeys.map(kind => <button key={kind} type="button" aria-pressed={query.kind === kind} onClick={() => change({ kind })}>
            {kinds[kind]} <span>{page?.counts[kind] ?? '—'}</span>
          </button>)}
          <button type="button" aria-pressed={!query.kind} onClick={() => change({ kind: undefined })}>全部类型</button>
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
      </div>
      {!options ? <div className="memory-empty" role="alert">请检查起止日期，开始日期不能晚于结束日期。<Button size="sm" variant="outline" onClick={() => change({ start: '', end: '' })}>清除日期</Button></div>
        : error ? <p className="memory-empty" role="alert">{error} <Button size="sm" onClick={props.onRefresh}>重试</Button></p>
        : !page ? <p className="memory-empty" role="status">正在读取记忆…</p>
        : <div className="memory-results" data-selected={Boolean(selected)} key={request}>
          <div className="memory-rows">
          {!page.nodes.length && <div className="memory-empty" role="status">
            {filtered ? <FileSearch size={24} /> : <BookOpen size={24} />}
            <strong>{filtered ? '没有符合筛选条件的记录' : `暂无生效的${query.kind ? kinds[query.kind] : '记忆'}`}</strong>
            <p>{filtered ? '试试减少筛选条件，或换一个关键词。' : total ? '当前条件下还有其他类型的记录，可以切换类型查看。'
              : props.onCreate ? '可以手动录入长期事实，或在对话后整理记忆。' : '切换对话空间，或查看包含历史版本的记录。'}</p>
            <div className="flex flex-wrap justify-center gap-2">
              {filtered ? <Button variant="outline" size="sm" onClick={reset}>重置筛选</Button> : <>
                {props.onCreate && <Button size="sm" variant="outline" onClick={props.onCreate}><Plus size={14} />录入长期事实</Button>}
                <Button variant="ghost" size="sm" onClick={() => change({ kind: undefined, status: total ? 'active' : 'all' })}>{total ? '查看全部类型' : '查看历史记录'}</Button>
              </>}
            </div>
          </div>}
          {page.nodes.map(node => {
            const expanded = selectedId === node.id;
            const kind = node.entityAnchor ? 'entity' : node.kind;
            return <article key={node.id}>
              <button className="memory-row" type="button" aria-expanded={expanded} onClick={() => onSelect(expanded ? undefined : node.id)}>
                <span className="memory-caption"><span>{kinds[kind as keyof typeof kinds] ?? kind}</span> #{node.seq}</span>
                <span className="min-w-0">
                  <span className="line-clamp-2 text-sm font-medium">{node.label || '（暂无正文）'}</span>
                  <span className="memory-meta">
                    {!node.isActive && <strong>已失效</strong>}
                    <span>{time(node.createdAt)}</span>
                    {(node.authorName || node.subjectName) && <span>{node.authorName || node.subjectName}</span>}
                    {node.sourceTrust && <span>{GRAPH_SOURCE_TRUST_LABELS[node.sourceTrust]}</span>}
                    {node.kind === 'claim' && node.accessCount !== undefined && <span>访问 {node.accessCount} 次</span>}
                    {node.mediaSha256 && <span>含图片</span>}
                  </span>
                </span>
                <ChevronRight className="size-4" />
              </button>
            </article>;
          })}
          </div>
          <aside className="memory-inspector" key={selected?.id} aria-label={selected ? '记忆详情' : '类型分布'}>
            {selected ? <>
              <header><strong>记忆详情 · #{selected.seq}</strong>
                <Button size="xs" variant="ghost" aria-label="关闭记忆详情" onClick={() => onSelect(undefined)}><X size={15} /></Button>
              </header>
              <MemoryDetail {...props} node={selected} />
            </> : <>
              <header><strong>类型分布</strong><span>共 {total} 条</span></header>
              <p>按当前条件统计，不限类型</p>
              <div className="memory-distribution">
                {kindKeys.map(kind => <button key={kind} type="button" onClick={() => change({ kind })} aria-pressed={query.kind === kind}>
                  {kinds[kind]}<span><i style={{ width: `${total ? page.counts[kind] / total * 100 : 0}%` }} /></span>{page.counts[kind]}
                </button>)}
              </div>
              <p className="border-t border-[var(--coss-border)] pt-3">选择一条记录，查看完整正文和来源证据。</p>
            </>}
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
