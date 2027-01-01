import * as React from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, ClipboardCheck, Compass, MessageSquareText, RefreshCw, Search, UserRound, UsersRound } from 'lucide-react';
import { Button } from '../../components/ui/coss';
import { formatScopeKey } from '../../lib/humanize';
import { friendlyError } from '../../lib/ui-errors';
import {
  loadPortrait, portraitKinds, portraitSources, portraitUrl, searchMembers,
  type Category, type Directory, type PortraitFact, type PortraitPage, type PortraitSummary, type Quote, type RecordQuery,
} from './portrait-browser';
import './portrait-browser.css';

export interface MemoryPortraitsProps {
  scopeKey: string;
  revision: number;
  initialUid?: string;
  onJump: (id: string) => void;
  onReviews: () => void;
  renderEditor: (target: { uid?: string; name: string; excerpts: PortraitFact[] }) => React.ReactNode;
  onRefresh: () => void;
}

const time = (at: number | null) => at == null ? '暂无记录' : new Date(at).toLocaleString('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});
const initialQuery: RecordQuery = { tab: 'facts', page: 1 };

function Pager({ page, pages, label, onChange }: { page: number; pages: number; label: string; onChange: (page: number) => void }) {
  if (pages <= 1 && page === 1) return null;
  return <div className="portrait-pager">
    <Button size="xs" variant="ghost" disabled={page === 1} aria-label={`${label}上一页`} onClick={() => onChange(page - 1)}><ChevronLeft size={15} /></Button>
    <span>{page} / {Math.max(1, pages)}</span>
    <Button size="xs" variant="ghost" disabled={page >= pages} aria-label={`${label}下一页`} onClick={() => onChange(page + 1)}><ChevronRight size={15} /></Button>
  </div>;
}

function DirectoryPanel({ scopeKey, revision, uid, initial, loading, onChoose }: {
  scopeKey: string; revision: number; uid?: string; initial?: PortraitPage; loading: boolean; onChoose: (uid?: string) => void;
}) {
  const [search, setSearch] = React.useState('');
  const [page, setPage] = React.useState(1);
  const [expanded, setExpanded] = React.useState(false);
  const q = search.trim();
  const key = JSON.stringify([scopeKey, revision, q, page]);
  const [result, setResult] = React.useState<{ key: string; data?: Directory; error?: string }>();
  const [retry, setRetry] = React.useState(0);
  const base = !q && page === 1 && initial?.members ? initial : undefined;
  const data = base ?? (result?.key === key ? result.data : undefined);
  const failure = !base && result?.key === key && result.error;
  // The portrait normally includes the first directory page. A missing member must not strand the selector.
  const needsDirectory = !!q || page !== 1 || (!loading && !base);
  React.useEffect(() => {
    if (!needsDirectory) return;
    let active = true;
    const timer = window.setTimeout(() => {
      searchMembers(scopeKey, q, page).then(answer => {
        if (!active) return;
        const last = Math.max(1, Math.ceil(answer.memberTotal / answer.memberPageSize));
        if (page > last) setPage(last);
        else setResult({ key, data: answer });
      }).catch(err => { if (active) setResult({ key, error: friendlyError(err) }); });
    }, q ? 250 : 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [scopeKey, key, q, page, retry, needsDirectory]);
  function choose(value?: string) { setExpanded(false); onChoose(value); }
  return <aside className="portrait-directory" aria-label="群聊与成员" data-open={expanded}>
    <button type="button" className="portrait-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <UsersRound size={16} />切换群聊或成员 <span>{initial?.memberTotal ?? (!q && data ? data.memberTotal : '—')} 位发言者</span><ChevronDown size={14} />
    </button>
    <div className="portrait-menu">
      <button type="button" className="portrait-choice" aria-pressed={!uid} onClick={() => choose()}>
        <span className="portrait-icon"><UsersRound size={18} /></span>
        <span><strong>群聊画像</strong><small>全部可见的群内记录</small></span><ChevronRight size={14} />
      </button>
      <label className="portrait-lookup"><Search size={14} /><input type="search" aria-label="搜索群成员" maxLength={128} value={search}
        onChange={e => { setSearch(e.target.value); setPage(1); }} placeholder="搜索昵称或成员 ID" /></label>
      <div className="portrait-count">{q ? '搜索结果' : '群内发言者'} · {data?.memberTotal ?? '—'}<span>最近活跃优先</span></div>
      <div className="portrait-members" key={key}>
        {failure ? <p role="alert">{failure} <Button size="xs" onClick={() => { setResult(undefined); setRetry(v => v + 1); }}>重试</Button></p>
          : !data?.members ? <p role="status">正在读取成员…</p>
          : !data.members.length ? <p>{q ? '没有匹配的成员，试试完整 ID。' : '群里有允许学习的成员发言后，会在这里列出。'}</p>
          : data.members.map(member => <button className="portrait-choice" type="button" key={member.uid} aria-pressed={uid === member.uid}
            onClick={() => choose(member.uid)} title={`${member.name} · ${member.uid} · ${time(member.lastAt)}`}>
            <span className="portrait-icon">{[...member.name][0]}</span>
            <span><strong>{member.name}</strong><small>ID {member.uid}</small></span>
            <small>{member.messages.toLocaleString()} 条</small>
          </button>)}
      </div>
      {data?.memberPageSize && <Pager label="成员" page={page} pages={Math.ceil((data.memberTotal ?? 0) / data.memberPageSize)} onChange={setPage} />}
      <p className="portrait-policy">仅统计当前群允许学习的发言，不是实时群成员名单。</p>
    </div>
  </aside>;
}

export function PortraitActivity({ summary }: { summary: PortraitSummary }) {
  const peak = Math.max(...summary.activity, 1);
  const week = summary.activity.reduce((sum, n) => sum + n, 0);
  return <div className="portrait-activity">
    <div><span>最近 7 天</span><strong>{week.toLocaleString()} 条发言</strong></div>
    <div className="portrait-bars" role="img" aria-label={`从早到晚，每 24 小时的发言数：${summary.activity.join('、')}`}>
      {summary.activity.map((n, i) => <i key={i} data-empty={!n} style={{ height: `${Math.max(7, 100 * n / peak)}%` }}
        title={`${(7 - i) * 24} 至 ${(6 - i) * 24} 小时前 · ${n} 条`} />)}
    </div>
  </div>;
}

function Source({ item, onJump }: { item: Quote; onJump: (id: string) => void }) {
  return <blockquote>
    <div className="portrait-caption"><strong>{item.name}</strong><span>{time(item.createdAt)}</span>
      <button type="button" onClick={() => onJump(item.id)} aria-label={`星图定位原话 #${item.seq}`}>#{item.seq} <Compass size={13} /></button>
    </div>
    <p>{item.content || '（这条消息没有文字）'}{item.truncated ? '…' : ''}</p>
  </blockquote>;
}

export function PortraitRecords({ data, query, setQuery, onJump }: {
  data: PortraitPage; query: RecordQuery; setQuery: (next: RecordQuery) => void; onJump: (id: string) => void;
}) {
  const facts = query.tab === 'facts';
  const kinds = (Object.keys(portraitKinds) as Category[]).filter(k => data.categories[k]);
  return <section className="portrait-records" aria-label="画像依据">
    <div className="portrait-tabs" role="group" aria-label="选择画像依据">
      <button type="button" aria-pressed={facts} onClick={() => setQuery(initialQuery)}>关联事实 <span>{data.summary.facts}</span></button>
      <button type="button" aria-pressed={!facts} onClick={() => setQuery({ page: 1, tab: 'messages' })}>发言记录 <span>{data.summary.messages}</span></button>
    </div>
    {facts && (kinds.length > 1 || query.category) && <div className="portrait-kinds" role="group" aria-label="按事实类别筛选">
      <button type="button" aria-pressed={!query.category} onClick={() => setQuery(initialQuery)}>全部</button>
      {kinds.map(kind => <button key={kind} type="button" aria-pressed={query.category === kind}
        onClick={() => setQuery({ ...initialQuery, category: kind })}>{portraitKinds[kind]} {data.categories[kind]}</button>)}
    </div>}
    {data.items.length === 0 ? <div className="portrait-no-records">
      <MessageSquareText size={19} /><strong>{facts ? '暂无关联事实' : '还没有可用于画像的发言'}</strong>
      <p>{!facts ? '只显示学习开启期间允许整理的用户消息。'
        : data.uid ? '只列出明确关联该成员、来源可核对的生效事实，不把群聊话题当作个人偏好。'
        : '这里会显示人工确认或能追溯到对话的生效事实。画像内容仍可单独维护。'}</p>
    </div> : <>
      <p className="portrait-explain">{!facts ? '仅展示可用于学习的原话，点击序号可在星图核对。'
        : data.uid ? '按成员 ID 关联；转述或推断不代表本人确认。'
        : '这些是会话中的事实，不一定描述某个人。展开记录可核对原话。'}</p>
      {data.items.map(item => 'evidence' in item ? <details className="portrait-fact" key={item.id}>
        <summary>
          <span className="portrait-caption">
            <strong>{portraitKinds[item.category]}</strong><span>{portraitSources[item.source]}</span>
            {item.temporal === 'plan' && <strong>计划 · 未确认完成</strong>}
            {item.temporal === 'past' && <strong>过去的情况</strong>}
            <span>{time(item.createdAt)}</span><span>{item.sources ? `${item.sources} 条证据` : '无直接原话'}</span>
          </span>
          <span className="portrait-copy">{item.content}</span><ChevronDown size={15} />
        </summary>
        <div className="portrait-evidence">
          {item.evidence.map(quote => <Source item={quote} key={quote.id} onJump={onJump} />)}
          {item.sources > item.evidence.length && <p>仅预览最近 {item.evidence.length} 条原话。</p>}
          <div className="portrait-caption"><span>{item.expiresAt != null ? `有效至 ${time(item.expiresAt)}` : '未设到期时间'}</span>
            <button type="button" onClick={() => onJump(item.id)}><Compass size={14} />星图定位 #{item.seq}</button></div>
        </div>
      </details> : <Source key={item.id} item={item} onJump={onJump} />)}
      <Pager label="画像依据" page={query.page} pages={Math.ceil(data.total / data.pageSize)} onChange={page => setQuery({ ...query, page })} />
    </>}
  </section>;
}

function Browser({ scopeKey, initialUid, revision, onJump, renderEditor, onRefresh, onReviews }: MemoryPortraitsProps) {
  const isGroup = scopeKey.split(':')[1] === 'group';
  const [uid, setUid] = React.useState(isGroup ? initialUid : undefined);
  const [query, setQuery] = React.useState(initialQuery);
  const [response, setResponse] = React.useState<{ key: string; data?: PortraitPage; error?: string }>();
  const url = portraitUrl(scopeKey, uid, query);
  const key = JSON.stringify([url, revision]);
  const data = response?.data?.scopeKey === scopeKey && response.data.uid === uid ? response.data : undefined;
  const failure = key === response?.key ? response.error : undefined;
  const records = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    let current = true;
    loadPortrait(url, scopeKey, uid).then(page => {
      if (!current) return;
      const last = Math.max(1, Math.ceil(page.total / page.pageSize));
      if (query.page > last) setQuery(old => ({ ...old, page: last }));
      else setResponse({ data: page, key });
    }).catch(err => { if (current) setResponse({ key, error: friendlyError(err) }); });
    return () => { current = false; };
  }, [scopeKey, key, uid, url, query.page]);
  function choose(value?: string) { setUid(value); setQuery(initialQuery); }
  const name = uid ? data?.name ?? uid : isGroup ? '群聊画像' : '私聊画像';
  const subtitle = uid ? `成员 ID · ${uid}` : formatScopeKey(scopeKey).label;
  const stats = data?.summary;
  return <section className="portrait-browser" data-group={isGroup} aria-label="画像管理">
    {isGroup && <DirectoryPanel scopeKey={scopeKey} revision={revision} uid={uid} initial={response?.data} loading={!response} onChoose={choose} />}
    <div className="portrait-inspector" key={uid ? `member:${uid}` : 'conversation'}>
      {failure ? <div className="memory-empty" role="alert"><p>{failure}</p>
        <div className="flex gap-2">{uid && <Button variant="outline" size="sm" onClick={() => choose()}>返回群聊画像</Button>}
          <Button size="sm" onClick={onRefresh}>重试</Button></div></div>
        : !stats || !data ? <p role="status" className="memory-empty">正在读取画像…</p>
        : <>
          <div className="portrait-head">
            <div className="portrait-title">
              <span className="portrait-icon">{uid ? [...name][0] : isGroup ? <UsersRound size={22} /> : <UserRound size={22} />}</span>
              <div><h3>{name}</h3><p>{subtitle}</p></div>
            </div>
            <div className="portrait-actions">
              <Button variant="outline" size="sm" onClick={onReviews}><ClipboardCheck size={14} />画像草稿</Button>
              <Button size="sm" variant="ghost" aria-label="刷新画像" onClick={onRefresh}><RefreshCw size={14} /></Button>
            </div>
          </div>
          <div className="portrait-stats">
            <div><span>累计发言</span><strong>{stats.messages.toLocaleString()} 条</strong></div>
            <div><span>首次记录</span><strong>{time(stats.firstAt)}</strong></div>
            <div><span>最近发言</span><strong>{time(stats.lastAt)}</strong></div>
            <PortraitActivity summary={stats} />
          </div>
          {renderEditor({ uid, name, excerpts: response?.key === key ? data.items.filter((item): item is PortraitFact =>
            'evidence' in item && item.temporal === 'current' && item.source !== 'reported' && item.category !== 'temporary') : [] })}
          <div ref={records}>
            {response?.key !== key ? <p role="status" className="portrait-explain">正在更新记录…</p> : <PortraitRecords data={data} query={query} onJump={onJump}
              setQuery={next => { setQuery(next); records.current?.scrollIntoView({ block: 'nearest' }); }} />}
          </div>
        </>}
    </div>
  </section>;
}

export function MemoryPortraits(props: MemoryPortraitsProps) {
  return <Browser key={JSON.stringify([props.scopeKey, props.initialUid])} {...props} />;
}
