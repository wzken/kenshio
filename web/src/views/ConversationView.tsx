import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronLeft, ChevronRight, MessagesSquare, RefreshCw, RotateCcw, Search, SlidersHorizontal, UserRound, UsersRound, X } from 'lucide-react';
import { api } from '../lib/utils';
import type { StatusData } from '../types';
import './conversations/workspace.css';

interface Conversation {
  id: number; scopeKey: string; personaId: string | null; chatType: 'private' | 'group';
  targetId: string; botKey: string; source: 'web' | 'platform' | 'unknown'; count: number; updated: number;
}
interface Listing { items: Conversation[]; total: number; pageSize: number; bots: string[] }
interface Message {
  seq: number; created: number; author: string | null; authorId: string | null; content: string;
  assistant: boolean; observed: boolean; role: 'owner' | 'admin' | 'member' | null; quote?: string | null;
}
interface History { messages: Message[]; hasEarlier: boolean }
const defaults = { q: '', type: '', source: '', bot: '', sort: 'newest' };
const sources = { platform: '平台消息', web: '网页试聊', unknown: '来源不明' };
const roles = { owner: '群主', admin: '管理员', member: '成员' };
const date = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
function title(row: Conversation) {
  return `${row.chatType === 'group' ? '群聊' : '私聊'} · ${row.targetId}`;
}
function Preview({ row, label, close }: { row: Conversation; label: string; close: () => void }) {
  const [history, setHistory] = useState<History>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [request, setRequest] = useState({ before: 0 });
  const scroll = useRef<HTMLDivElement>(null);
  const priorHeight = useRef(0);
  useEffect(() => {
    let active = true;
    const query = new URLSearchParams({ id: String(row.id) });
    if (request.before) query.set('before', String(request.before));
    api<History>('GET', `/api/conversations?${query}`).then(page => {
      if (!active) return;
      priorHeight.current = scroll.current?.scrollHeight ?? 0;
      setHistory(old => ({ ...page, messages: [...page.messages, ...(old?.messages ?? [])] }));
    }).catch(() => { if (active) setFailed(true); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [row.id, request]);
  useLayoutEffect(() => {
    const pane = scroll.current;
    if (!pane || !history) return;
    pane.scrollTop = request.before ? pane.scrollTop + pane.scrollHeight - priorHeight.current : pane.scrollHeight;
  }, [history]);
  function earlier() {
    setLoading(true);
    setFailed(false);
    setRequest({ before: history?.messages[0]?.seq ?? 0 });
  }
  return <section className="cv-preview" aria-label="消息历史预览">
    <header><button className="cv-close" onClick={close} aria-label="返回对话列表"><ArrowLeft size={17} /></button>
      <div><h2>消息历史预览</h2><small>{row.scopeKey} · {label} · {row.personaId ?? '共享记忆'}</small></div>
      <button className="cv-dismiss" onClick={close} aria-label="关闭预览"><X size={17} /></button>
    </header>
    <p className="cv-note">{row.source === 'web' ? '仅显示已入账的网页试聊。' : '仅显示入账原话和已投递回复。'}旁听不代表已回复；这里不是模型输入记录。</p>
    <div ref={scroll} className="cv-thread" aria-busy={loading}>
      {(loading || failed || history?.hasEarlier) && <button className="cv-earlier" disabled={loading} onClick={earlier}>
        {loading ? '正在读取消息…' : failed ? '读取失败，点击重试' : '加载更早的消息'}</button>}
      {!history?.messages.length && !loading && !failed && <p className="cv-empty">暂无可查看的原话</p>}
      {history?.messages.map(message => <article key={message.seq} className={message.assistant ? 'is-reply' : ''}>
        <div><strong>{message.assistant ? '机器人' : message.author || message.authorId || '发言人未知'}</strong>
          {message.author && message.authorId && <span>{message.authorId}</span>}
          {message.role && <span>{roles[message.role]}</span>}{message.observed && <em>旁听</em>}
          <time>{date.format(message.created)}</time></div>
        <div className="cv-bubble">{message.quote !== undefined && <blockquote>引用 · {message.quote || '原消息不可用'}</blockquote>}
          {message.content || <small>无文字内容</small>}</div>
      </article>)}
    </div>
  </section>;
}

export function ConversationView({ connections }: Pick<StatusData, 'connections'>) {
  const names = new Map(connections?.map(c => [c.adapter, c.name]));
  function botLabel(key: string) {
    const [adapter, instance] = JSON.parse(key) as [string | null, string | null];
    const name = adapter ? names.get(adapter) ?? adapter : '未知适配器';
    return [name, instance].filter(Boolean).join(' · ');
  }
  const [filters, setFilters] = useState(defaults);
  const [page, setPage] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<Listing>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [grouped, setGrouped] = useState(true);
  const [mobileFilters, setMobileFilters] = useState(false);
  const [selected, setSelected] = useState<Conversation>();
  const list = useRef<HTMLDivElement>(null);
  const filtered = Boolean(filters.q || filters.bot || filters.source || filters.type);
  function change(next: Partial<typeof defaults>) {
    setFilters(old => ({ ...old, ...next }));
    setPage(1);
    setSelected(undefined);
  }
  useEffect(() => {
    let active = true;
    setLoading(true);
    setFailed(false);
    const timer = window.setTimeout(() => {
      const query = new URLSearchParams({ ...filters, page: String(page) });
      api<Listing>('GET', `/api/conversations?${query}`).then(data => {
        if (!active) return;
        if (!data.items.length && page > 1) { setPage(1); return; }
        setResult(data);
        list.current?.scrollTo(0, 0);
      }).catch(() => { if (active) { setResult(undefined); setFailed(true); } })
        .finally(() => { if (active) setLoading(false); });
    }, filters.q ? 300 : 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [filters, page, refresh]);
  const groups = new Map<string, Conversation[]>();
  for (const item of result?.items ?? []) {
    const key = grouped ? item.scopeKey : String(item.id);
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  const pages = result ? Math.max(1, Math.ceil(result.total / result.pageSize)) : 1;
  function reload() { setSelected(undefined); setRefresh(n => n + 1); }
  return <div className="cv-workspace">
    <div className="cv-top"><h1>对话</h1>
      <button className="cv-toggle" aria-expanded={mobileFilters} onClick={() => { setMobileFilters(!mobileFilters); setSelected(undefined); }}><SlidersHorizontal size={15} />筛选</button>
      <button disabled={loading} onClick={reload}><RefreshCw size={15} />刷新</button></div>
    <div className={`cv-grid ${selected ? 'with-preview' : ''} ${mobileFilters ? 'with-filters' : ''}`}>
      <aside aria-label="对话筛选">
        <header><SlidersHorizontal size={16} /><h2>筛选</h2><button onClick={() => change(defaults)}><RotateCcw size={14} />重置</button></header>
        <label className="cv-search"><Search size={16} /><input aria-label="搜索对话" type="search" maxLength={100} placeholder="搜索会话、发言人或原话" value={filters.q} onChange={e => change({ q: e.target.value })} /></label>
        <label>机器人 / 适配器<select value={filters.bot} onChange={e => change({ bot: e.target.value })}>
          <option value="">全部机器人</option>{result?.bots.map(key => <option key={key} value={key}>{botLabel(key)}</option>)}</select></label>
        <fieldset><legend>会话类型</legend><div>{[['', '全部'], ['group', '群聊'], ['private', '私聊']].map(([key, label]) =>
          <button key={key} aria-pressed={filters.type === key} onClick={() => change({ type: key })}>{label}</button>)}</div></fieldset>
        <label>会话来源<select value={filters.source} onChange={e => change({ source: e.target.value })}>
          <option value="">全部来源</option>{Object.entries(sources).map(([key, text]) => <option key={key} value={key}>{text}</option>)}</select></label>
        <label>排序方式<select value={filters.sort} onChange={e => change({ sort: e.target.value })}>
          <option value="newest">最近更新优先</option><option value="oldest">较早更新优先</option><option value="count">消息最多优先</option></select></label>
        <button className="cv-toggle" onClick={() => setMobileFilters(false)}>查看结果</button>
      </aside>
      <section className="cv-index" aria-label="对话列表">
        <header><h2>对话列表</h2>{result && <em>{result.total}</em>}
          <label><input type="checkbox" checked={grouped} onChange={e => setGrouped(e.target.checked)} />按会话分组</label></header>
        <div className="cv-list" ref={list} aria-busy={loading}>
          {loading ? <p className="cv-empty" role="status">正在读取对话…</p> : failed ? <div className="cv-empty" role="alert">无法读取对话<button onClick={reload}>重试</button></div>
            : !groups.size ? <div className="cv-empty"><MessagesSquare size={36} strokeWidth={1.4} /><h2>{filtered ? '没有匹配的对话' : '暂无对话'}</h2>
              {filtered ? <button onClick={() => change(defaults)}>清空筛选条件</button> : <p>收到并记录消息后，会话会显示在这里。</p>}</div>
            : [...groups].map(([key, rows]) => <div key={key}>
              {grouped && <div className="cv-group">{rows[0].scopeKey}</div>}
              {rows.map(row => <button key={row.id} className="cv-row" aria-pressed={selected?.id === row.id} onClick={() => { setSelected(row); setMobileFilters(false); }}>
                <span className="cv-icon">{row.chatType === 'group' ? <UsersRound size={18} /> : <UserRound size={18} />}</span>
                <span className="cv-data"><strong>{title(row)}</strong><small>{sources[row.source]} · {botLabel(row.botKey)} · {row.personaId ?? '共享记忆'}</small></span>
                <span className="cv-meta"><time>{date.format(row.updated)}</time><small>{row.count} 条消息</small></span>
              </button>)}
            </div>)}
        </div>
        <footer><span>共 {result?.total ?? 0} 条对话</span>
          <button aria-label="上一页" disabled={loading || page === 1} onClick={() => { setPage(page - 1); setSelected(undefined); }}><ChevronLeft size={16} /></button>
          {page} / {pages}<button aria-label="下一页" disabled={loading || page >= pages} onClick={() => { setPage(page + 1); setSelected(undefined); }}><ChevronRight size={16} /></button></footer>
      </section>
      {selected && <Preview key={selected.id} row={selected} label={botLabel(selected.botKey)} close={() => setSelected(undefined)} />}
    </div>
  </div>;
}
