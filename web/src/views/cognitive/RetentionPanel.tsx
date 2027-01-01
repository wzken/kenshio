import * as React from 'react';
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Compass, RefreshCw, RotateCcw, Search, ShieldCheck } from 'lucide-react';
import { Button, Modal } from '../../components/ui/coss';
import { formatVisibility } from '../../lib/humanize';
import { GRAPH_SOURCE_TRUST_LABELS } from '../../lib/studio-api';
import { friendlyError, isApiStatus } from '../../lib/ui-errors';
import {
  fetchRetention, retentionActions, retentionFilters, retentionModes, retentionReasons, saveRetention,
  type Filter, type Mode, type RetentionItem, type RetentionPage,
} from './retention';
import './retention.css';

interface Props {
  scopeKey: string;
  initialSeq?: number;
  writable: boolean;
  onJump: (id: string) => void;
  onRefresh: () => void;
}
const filters = Object.keys(retentionFilters) as Filter[];
const modeIcons = { boost: ArrowUp, lower: ArrowDown, auto: RotateCcw };
const format = (at: number) => new Date(at).toLocaleString('zh-CN', { hour12: false });
const multiplier = (value: number) => `${Number(value.toFixed(3))}×`;
const priority = (item: RetentionItem) => item.mode === 'auto' && item.factor < 1 ? '自动淡化' : retentionModes[item.mode];
const trust = (item: RetentionItem) => item.trust ? GRAPH_SOURCE_TRUST_LABELS[item.trust] : '未标注信源';

interface Choice { item: RetentionItem; mode: Mode }
export function RetentionDetail({ item, writable, onJump, choose }: Pick<Props, 'writable' | 'onJump'> & {
  item: RetentionItem; choose: (choice: Choice) => void;
}) {
  return <article className="rt-detail" aria-label="留存详情">
    <header><span>#{item.seq} · {formatVisibility(item.visibility)}</span>
      <Button variant="ghost" size="xs" onClick={() => onJump(item.id)}><Compass size={14} />星图定位</Button></header>
    <p className="rt-quote">{item.label}{item.truncated && '…（摘要已截短）'}</p>
    <div className="rt-score"><div><span>当前倍率 · {priority(item)}</span><strong>{multiplier(item.factor)}</strong></div>
      <div><span>自动倍率</span><b>{multiplier(item.automatic)}</b></div>
      <div><span>累计访问</span><b>{item.accessCount.toLocaleString()} 次</b></div></div>
    <dl>
      <dt>信源</dt><dd>{trust(item)}{item.confidence !== null && ` · 置信度 ${Math.round(item.confidence * 100)}%`}</dd>
      <dt>创建时间</dt><dd>{format(item.createdAt)} · {item.age} 天前</dd>
      <dt>上次访问</dt><dd>{item.lastAccessAt === null ? '尚未访问' : format(item.lastAccessAt)}</dd>
      <dt>自动到期</dt><dd>{item.expiresAt === null ? '未设期限' : format(item.expiresAt)}</dd>
    </dl>
    <strong>为什么是这个倍率？</strong>
    <ul>{retentionReasons(item).map(text => <li key={text}>{text}</li>)}</ul>
    {writable ? <div className="rt-actions">
      {(['boost', 'lower', 'auto'] as const).map(mode => {
        if (item.mode === mode || (item.protectedReason && mode === 'lower')) return null;
        const Icon = modeIcons[mode];
        return <Button key={mode} variant={mode === 'auto' ? 'secondary' : 'outline'} size="sm" onClick={() => choose({ item, mode })}>
          <Icon size={14} />{retentionActions[mode]}</Button>;
      })}
    </div> : <p className="rt-note">当前为只读。切换到「读写与学习」并重启后才能调整。</p>}
  </article>;
}

function Browser({ scopeKey, initialSeq, writable, onJump, onRefresh }: Props) {
  const [q, setQuery] = React.useState(initialSeq ? `#${initialSeq}` : '');
  const [filter, setFilter] = React.useState<Filter>('all');
  const [page, setPage] = React.useState(1);
  const [selected, select] = React.useState('');
  const [choice, ask] = React.useState<Choice>();
  const [busy, setBusy] = React.useState(false);
  const submitting = React.useRef(false);
  const live = React.useRef(false);
  const [notice, setNotice] = React.useState<{ text: string; error: boolean }>();
  const [revision, reload] = React.useReducer(n => n + 1, 0);
  const [result, setResult] = React.useState<{ request: string; data?: RetentionPage; error?: string }>();
  const term = q.trim();
  const request = JSON.stringify([scopeKey, term, filter, page, revision]);
  const data = result?.request === request ? result.data : undefined;
  const error = result?.request === request ? result.error : undefined;
  const current = data?.items.find(item => item.id === selected) ?? data?.items[0];
  const pages = data ? Math.ceil(data.total / data.pageSize) : 0;
  const dirty = term !== '' || filter !== 'all';
  const detail = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  React.useEffect(() => {
    if (!scopeKey) return;
    let active = true;
    const timer = window.setTimeout(() => {
      fetchRetention(scopeKey, filter, term, page).then(output => {
        if (!active) return;
        const last = Math.max(1, Math.ceil(output.total / output.pageSize));
        if (page > last) setPage(last);
        else setResult({ request, data: output });
      }).catch(cause => { if (active) setResult({ request, error: friendlyError(cause) }); });
    }, term ? 200 : 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [scopeKey, term, filter, page, request]);

  function reset(next: Filter, text: string, number = 1) {
    setPage(number); setFilter(next); setQuery(text); select(''); ask(undefined); setNotice(undefined);
  }
  async function apply() {
    if (!writable || !choice || submitting.current || choice.item.version !== current?.version) return;
    submitting.current = true;
    setBusy(true);
    try {
      await saveRetention(scopeKey, choice.item, choice.mode);
      if (live.current) {
        setNotice({ text: `#${choice.item.seq} 已${retentionActions[choice.mode]}，下次召回按新设置排序。`, error: false });
        onRefresh();
      }
    } catch (cause) {
      if (live.current) setNotice({ error: true, text: isApiStatus(cause, 404) || isApiStatus(cause, 409)
        ? '记录已变更或到期，已重新读取。请核对后再操作。' : friendlyError(cause) });
    } finally {
      submitting.current = false;
      if (live.current) { ask(undefined); setBusy(false); reload(); }
    }
  }

  if (!scopeKey) return <p className="memory-empty">先选择需要查看的对话空间。</p>;
  return <section className="memory-panel retention" aria-label="保留与淡化">
    <div className="rt-toolbar">
      <div className="rt-heading"><h3>保留与淡化</h3>
        <label><Search size={14} /><input type="search" aria-label="搜索留存事实" placeholder="搜索正文或 #序号" maxLength={160}
          value={q} onChange={event => reset(filter, event.target.value)} /></label>
        <Button aria-label="刷新留存清单" variant="ghost" size="sm" onClick={reload}><RefreshCw size={14} /></Button>
      </div>
      <p className="rt-note">只调整当前会话的召回排序，不删除原文、不延长有效期。仅显示可用的共享事实，不含专属画像。{!writable && ' 当前只读。'}</p>
      <div className="rt-filters" role="group" aria-label="留存条件">
        {filters.map(id => <button key={id} type="button" aria-pressed={id === filter} onClick={() => reset(id, q)}>
          {retentionFilters[id]} <span>{data?.counts[id] ?? '—'}</span></button>)}
        {dirty && <button type="button" onClick={() => reset('all', '')}>重置筛选</button>}
      </div>
      {notice && <p className="rt-note" role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
    </div>
    {error ? <p className="memory-empty" role="alert">{error}<Button variant="outline" size="sm" onClick={reload}>重新读取</Button></p>
      : !data ? <p className="memory-empty" role="status">正在读取留存策略…</p>
        : !current ? <div className="memory-empty"><ShieldCheck size={20} /><strong>{dirty ? '没有匹配的可调整事实' : '当前会话还没有可调整的事实'}</strong>
          <p>{dirty ? '可换个关键词或重置筛选。' : '已有长期事实后，可在这里查看优先级和自动淡化依据。'}</p></div>
        : <div className="rt-grid">
          <div className="rt-master"><div className="rt-rows" key={request}>
            {data.items.map(item => <button key={item.id} type="button" className="rt-item" aria-pressed={current.id === item.id}
              onClick={() => { select(item.id); if (detail.current && detail.current.getBoundingClientRect().top >= window.innerHeight * .65) detail.current.scrollIntoView({ block: 'nearest' }); }}>
              <span className="rt-line">#{item.seq} · {trust(item)}{item.protectedReason && <ShieldCheck aria-label="受保护" size={13} />}
                <span>{item.expiring ? '即将到期' : `闲置 ${item.idle} 天`}</span></span>
              <span className="rt-label line-clamp-2">{item.label}</span>
              <span className="rt-line"><span className="rt-bar"><i style={{ width: `${item.factor / 1.16 * 100}%` }} /></span>
                <span>{priority(item)} · {multiplier(item.factor)}</span></span>
            </button>)}
          </div>
          {pages > 1 && <footer><span>共 {data.total} 条 · {page} / {pages} 页</span>
            <Button variant="ghost" size="xs" aria-label="上一页留存记录" disabled={page === 1} onClick={() => reset(filter, q, page - 1)}><ChevronLeft size={14} /></Button>
            <Button variant="ghost" size="xs" aria-label="下一页留存记录" disabled={page >= pages} onClick={() => reset(filter, q, page + 1)}><ChevronRight size={14} /></Button>
          </footer>}
          </div>
          <div ref={detail}><RetentionDetail key={current.id} item={current} writable={writable} onJump={onJump} choose={ask} /></div>
        </div>}
    {choice && <Modal open title={`${retentionActions[choice.mode]}？`} description={<span className="break-all">{scopeKey} · #{choice.item.seq}</span>}
      preventClose={busy} onClose={() => ask(undefined)} footer={<>
        <Button variant="outline" disabled={busy} onClick={() => ask(undefined)}>取消</Button>
        <Button variant="brand" disabled={choice.item.version !== current?.version} loading={busy} onClick={() => void apply()}>确认调整</Button>
      </>}>
      <div className="space-y-3 break-words text-sm leading-relaxed"><p>{choice.item.label}{choice.item.truncated && '…'}</p>
        <p>排序倍率：{multiplier(choice.item.factor)} → {multiplier(choice.mode === 'auto' ? choice.item.automatic : choice.mode === 'boost' ? 1.16 : .72)}。
          {choice.mode === 'auto' ? '之后将随实际访问自动调整。' : '手动设置保持到主动重置或该记录失效。'}</p>
        <p>调整不会更改事实内容、可见范围或到期时间，也不保证每次命中。</p></div>
    </Modal>}
  </section>;
}

export function RetentionPanel(props: Props) {
  return <Browser key={JSON.stringify([props.scopeKey, props.initialSeq, props.writable])} {...props} />;
}
