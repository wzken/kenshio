import * as React from 'react';
import { Activity, ArrowUpRight, BellRing, BookMarked, ChevronLeft, ChevronRight, Clock3, Compass, MessageCircle, RefreshCw, Search, Star } from 'lucide-react';
import { Button, Modal } from '../../components/ui/coss';
import { friendlyError, isApiStatus } from '../../lib/ui-errors';
import { formatScopeKey } from '../../lib/humanize';
import { readConnection, saveConnection, type ConnectionData, type Moment, type Operation } from './connection';
import './connection.css';

interface ConnectionProps {
  scopeKey: string;
  writable: boolean;
  onJump: (id: string) => void;
  onCare: () => void;
}

const tabs = { items: '互动时间线', saved: '共同经历', states: '短期状态' } as const;
const careText = { scheduled: '已安排', ended: '已失效', cancelled: '不再跟进', sent: '已发送', unknown: '送达未知，不再重试' };
type Tab = keyof typeof tabs;
const names: Record<Operation, string> = {
  bookmark: '收藏经历', remove: '取消收藏', state: '记录状态', allow: '用于私聊',
  deny: '停止引用', schedule: '安排关心', cancel: '不再跟进', close: '已完成',
};
const time = (at?: number | null) => at == null ? '暂无记录' : new Date(at).toLocaleString('zh-CN', {
  month: '2-digit', day: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});

function label(action: Operation, row: Moment) {
  if (action === 'close' && row.until) return '结束状态';
  if (action === 'remove' && row.until) return '移除状态记录';
  if (action === 'schedule' && row.care?.status === 'scheduled') return '重新安排';
  return names[action];
}

const hoursList = [1, 6, 24, 72];
const hour = 3_600_000;
function localTime(at: number) {
  return new Date(at - new Date(at).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

interface Pending { base: ConnectionData; row: Moment; action: Operation }
function Decision({ pending, close, saved }: { pending: Pending; close: (reload?: boolean) => void; saved: () => void }) {
  const { row, base, action } = pending;
  const [hours, setHours] = React.useState(() => hoursList.find(n => n >= 6 && row.at + n * hour > Date.now()) ?? 72);
  const [when, setWhen] = React.useState(() => localTime(Date.now() + 24 * hour));
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const saving = React.useRef(false);
  const dueAt = new Date(when).getTime();
  const now = Date.now();
  const invalid = action === 'schedule' && (!Number.isSafeInteger(dueAt) || dueAt <= now || dueAt > now + 30 * 24 * hour
    || localTime(dueAt) !== when) || action === 'state' && row.at + hours * hour <= now;
  const descriptions: Record<Operation, string> = {
    bookmark: '收藏只保留对原话的引用，不会写入画像、启用回复引用或发送消息。',
    state: `仅标记本人自述「${row.state}」，不作心理判断。有效期从发言时刻开始；默认不交给模型，不会触发主动联系。`,
    allow: `允许本私聊的正常回复在有效期内参考「${row.state || row.topic}」和时间。若配置外部模型，该标签会随请求发送。不会自动安排关心。`,
    deny: '停止将此标签作为单独的临时参考。原话仍可能在近期会话中出现，不会取消已有的关心安排。',
    schedule: `只创建「${row.topic}」的一次关心提案，不给对方发消息。本人须在此私聊发送「查看关心安排」并回复确认码。改期后须重新确认，仍受主动策略限制；到期后 24 小时失效。`,
    cancel: '取消这条尚未发送的关心安排。保留收藏，不改变其他活动和全局策略。',
    close: '将此项标为结束，停止临时引用和后续关心。保留原话和标记记录。',
    remove: '移除此项标记并撤回它的引用及关心安排，不删除原始对话。已尝试投递的活动不会因重新收藏而再次发送。',
  };
  const submit = async () => {
    if (invalid || saving.current || error) return;
    saving.current = true; setBusy(true);
    try { await saveConnection(base, row.id, action, dueAt, hours); saved(); }
    catch (cause) {
      setError(isApiStatus(cause, 409) ? '发言、时间或记录已变化，或标记数量已满。请刷新核对。' : friendlyError(cause));
    } finally { setBusy(false); saving.current = false; }
  };
  return <Modal open title={`确认${label(action, row)}？`} preventClose={busy} onClose={() => close(!!error)}
    description={<span className="break-all">{base.scopeKey} · {row.name} · #{row.seq}</span>}
    footer={error ? <Button variant="outline" onClick={() => close(true)}>刷新记录</Button> : <>
      <Button variant="outline" disabled={busy} onClick={() => close()}>取消</Button>
      <Button variant={action === 'remove' ? 'destructive' : 'brand'} loading={busy} disabled={invalid} onClick={() => void submit()}>确认{label(action, row)}</Button>
    </>}>
    <div className="cn-confirm">
      <blockquote>{row.content}{row.truncated ? '…' : ''}</blockquote>
      <p>{descriptions[action]}</p>
      {action === 'state' && <label>自述有效期<select aria-label="自述有效期" value={hours} onChange={e => setHours(Number(e.target.value))}>
        {hoursList.map(h => <option key={h} value={h} disabled={row.at + h * hour <= now}>{h} 小时 · 截至 {time(row.at + h * hour)}</option>)}
      </select></label>}
      {action === 'schedule' && <label>关心时间 · 浏览器本地时间<input type="datetime-local" aria-label="关心时间" value={when}
        min={localTime(now)} max={localTime(now + 30 * 24 * hour)} onChange={e => setWhen(e.target.value)} /></label>}
      {(error || invalid) && <p role="alert">{error || (action === 'state' ? '已超出这段自述的有效期。' : '请选择未来 30 天内的有效时间。')}</p>}
    </div>
  </Modal>;
}

function Item({ row, now, writable, ask, onJump, filterAuthor }: Pick<ConnectionProps, 'writable' | 'onJump'> & {
  row: Moment; now: number; ask: (action: Operation) => void; filterAuthor?: () => void;
}) {
  const saved = row.savedAt !== undefined;
  const ended = row.expired || row.closedAt != null || !!row.stop;
  const state = row.state && !saved && !ended && row.at + 72 * hour > now;
  const actionable = saved && !ended;
  const action = (mode: Operation) => <Button variant={mode === 'state' || mode === 'schedule' ? 'outline' : 'ghost'} size="xs"
    onClick={() => ask(mode)}>{mode === 'bookmark' && <Star size={13} />}{mode === 'schedule' && <BellRing size={13} />}{label(mode, row)}</Button>;
  return <li className="cn-moment" data-marked={saved}>
    <span className="cn-node">{saved ? <BookMarked size={15} /> : <MessageCircle size={14} />}</span>
    <div className="cn-event">
      <div className="cn-line">
        {filterAuthor ? <button type="button" className="cn-name" onClick={filterAuthor} title={`只看 ${row.uid} 的发言`}>{row.name}</button> : <strong>{row.name}</strong>}
        <time>{time(row.at)}</time>
        {row.state && <span className="cn-badge">自述 · {row.state}</span>}
        {row.topic && <span className="cn-badge">{row.topic}</span>}
        {saved && <span>{row.closedAt ? '已结束' : row.until ? row.expired ? '状态已过期' : '状态已登记' : '已收藏'}</span>}
        <button type="button" className="cn-jump" aria-label={`星图定位 #${row.seq}`} onClick={() => onJump(row.id)}>#{row.seq}<Compass size={13} /></button>
      </div>
      <p>{row.content}{row.truncated ? '…' : ''}</p>
      {row.reply && <details><summary>查看当时的回复</summary><blockquote>{row.reply.content}
        <button type="button" className="cn-jump" onClick={() => onJump(row.reply!.id)}>助手 #{row.reply.seq} <Compass size={13} /></button></blockquote></details>}
      {(row.stop || row.care || row.careUsed || row.allowed || row.until) && <div className="cn-status">
        {row.stop && <span>{row.stop}</span>}
        {row.allowed ? <span>已授权本私聊引用 · 至 {time(row.referenceUntil)}</span> : row.until && !ended && <span>仅在此页登记 · 至 {time(row.until)}</span>}
        {row.care && <span>关心 · {row.care.status === 'scheduled' && !row.care.confirmed ? '待本人确认' : careText[row.care.status]} · {time(row.care.dueAt)}</span>}
        {row.careUsed && !row.care && <span>此活动已尝试投递，不重复安排关心</span>}
      </div>}
      {writable && <div className="cn-operations">
        {!saved && !row.state && action('bookmark')}
        {state && action('state')}
        {actionable && row.referenceUntil && row.referenceUntil > now && action(row.allowed ? 'deny' : 'allow')}
        {actionable && row.topic && !row.careUsed && action('schedule')}
        {row.care?.status === 'scheduled' && action('cancel')}
        {saved && !row.closedAt && !row.expired && action('close')}
        {saved && action('remove')}
      </div>}
    </div>
  </li>;
}

function Board({ scopeKey, writable, onJump, onCare }: ConnectionProps) {
  const group = scopeKey.split(':')[1] === 'group';
  const [tab, setTab] = React.useState<Tab>('items');
  const [q, setQ] = React.useState('');
  const [uid, setUid] = React.useState<string>();
  const [page, setPage] = React.useState(1);
  const [response, setResponse] = React.useState<{ key: string; data?: ConnectionData; error?: string }>();
  const [pending, setPending] = React.useState<Pending>();
  const [reload, refresh] = React.useReducer(n => n + 1, 0);
  const [notice, setNotice] = React.useState('');
  const query = tab === 'items' ? q.trim() : '';
  const key = JSON.stringify([scopeKey, uid, query, page, reload]);
  const current = response?.key === key ? response : undefined;
  const data = current?.data;
  const summary = data?.summary;
  const active = data?.states.filter(row => !row.closedAt && !row.expired && !row.stop).length;
  const pages = data && Math.max(1, Math.ceil(data.total / data.pageSize));
  const nav = (next: Tab) => { setTab(next); setPage(1); setNotice(''); };
  const select = (id?: string) => { setQ(''); setUid(id); nav('items'); };
  const peak = Math.max(1, ...summary?.activity ?? []);
  React.useEffect(() => {
    let live = true;
    const timer = window.setTimeout(() => {
      readConnection(scopeKey, uid, query, page).then(result => {
        if (!live) return;
        const last = Math.max(1, Math.ceil(result.total / result.pageSize));
        if (page > last) setPage(last);
        else setResponse({ key, data: result });
      }).catch(cause => { if (live) setResponse({ key, error: friendlyError(cause) }); });
    }, query ? 240 : 0);
    return () => { live = false; window.clearTimeout(timer); };
  }, [scopeKey, uid, query, page, key]);
  React.useEffect(() => {
    if (!data || pending) return;
    const next = data.states.concat(data.saved).flatMap(row => [row.referenceUntil, row.care?.expiresAt])
      .filter((at): at is number => !!at && at > data.generatedAt);
    if (!next.length) return;
    const timer = window.setTimeout(refresh, Math.min(Math.min(...next) - data.generatedAt + 100, 2_000_000_000));
    return () => window.clearTimeout(timer);
  }, [data, pending]);
  return <section className="memory-panel cn-board" aria-label="关系与共同经历">
    <header className="cn-head">
      <div><h3><Activity size={17} />{uid ? `成员 ${uid}` : formatScopeKey(scopeKey).label}</h3>
        <p>仅统计可用于学习的真人发言，不推断亲密程度。</p></div>
      <div className="cn-tools">
        {uid && <Button variant="outline" size="sm" onClick={() => select()}>返回全群</Button>}
        {!group && <Button variant="outline" size="sm" onClick={onCare}>关心设置<ArrowUpRight size={14} /></Button>}
        <Button variant="ghost" size="sm" aria-label="刷新共同经历" onClick={refresh}><RefreshCw size={14} /></Button>
      </div>
    </header>
    {summary && <div className="cn-summary">
      <div>最早发言<strong>{time(summary.firstAt)}</strong></div>
      <div>最近发言<strong>{time(summary.lastAt)}</strong></div>
      <div>累计发言<strong>{summary.messages.toLocaleString()} 条{group && !uid && ` · ${summary.speakers} 人`}</strong></div>
      <div className="cn-trend"><div>近 14 天<strong>{summary.activity.reduce((a,b) => a+b, 0)} 条</strong></div>
        <div className="cn-bars" role="img" aria-label={`近 14 天每 24 小时发言数：${summary.activity.join('、')}`}>
          {summary.activity.map((n,i) => <i key={i} data-empty={!n} title={`${14-i} 到 ${13-i} 天前：${n} 条`} style={{ height: `${Math.max(7, n * 100 / peak)}%` }} />)}
        </div></div>
    </div>}
    <div className="cn-row">
      <div className="cn-tabs" role="group" aria-label="关系记录">
        {(Object.keys(tabs) as Tab[]).filter(k => !group || k !== 'states').map(id => <button key={id} type="button" onClick={() => nav(id)} aria-pressed={tab === id}>
          {tabs[id]}{id !== 'items' && <span>{id === 'saved' ? data?.saved.length : active}</span>}</button>)}
      </div>
      {tab === 'items' && <label className="cn-search"><Search size={14} />
        <input type="search" aria-label="搜索互动记录" maxLength={128} placeholder={group ? '搜索原话、昵称或 ID' : '搜索原话'} value={q}
          onChange={e => { setQ(e.target.value); setPage(1); }} /></label>}
    </div>
    <p className="cn-note"><Clock3 size={14} />{!writable ? '当前只读，切换为「读写与学习」并重启后可更改。' : group ? '点发言者可只看本人。群内收藏不会用于私聊或主动关心。'
      : tab === 'states' ? '只记录明确的第一人称短句，最多保留 72 小时，不写入画像。数字为当前有效项。'
      : '收藏不会发消息。关心提案须由本人在私聊发送「查看关心安排」并回复确认码；本人可随时说「暂停主动关心」。'}</p>
    {notice && <p className="cn-notice" role="status">{notice}</p>}
    {current?.error ? <div className="memory-empty" role="alert">{current.error}<Button size="sm" onClick={refresh}>重试</Button></div>
      : !data ? <p className="memory-empty" role="status">正在读取互动记录…</p>
      : !data[tab].length ? <div className="memory-empty"><BookMarked /><strong>{tab === 'states' ? '暂无已登记的短期状态' : tab === 'saved' ? '尚未收藏共同经历' : query ? '没有找到相关发言' : '暂无可用于学习的发言'}</strong>
        <p>{tab === 'states' ? '在互动时间线找到近期自述，例如「我今天有点累」，点击「记录状态」并选择有效期。' : tab === 'saved' ? '在互动时间线标记值得保留的原话，随时可以取消收藏。' : '请核对对话空间及学习开关，网页聊天默认不写入长期记忆。'}</p>
        {tab !== 'items' && <Button variant="outline" size="sm" onClick={() => nav('items')}>查看时间线</Button>}
        {query && <Button variant="outline" size="sm" onClick={() => setQ('')}>清除搜索</Button>}</div>
      : <ol className="cn-list" key={`${tab}:${key}`}>{data[tab].map(row => <Item key={row.id} row={row} now={data.generatedAt} writable={writable}
        onJump={onJump} ask={action => setPending({ base: data, row, action })} filterAuthor={group && !uid ? () => select(row.uid) : undefined} />)}</ol>}
    {data && tab === 'items' && pages && pages > 1 && <footer><span>共 {data.total} 条 · {page} / {pages}</span>
      <Button size="xs" variant="outline" disabled={page <= 1} onClick={() => setPage(page-1)}><ChevronLeft size={14} />上一页</Button>
      <Button size="xs" variant="outline" disabled={page >= pages} onClick={() => setPage(page+1)}>下一页<ChevronRight size={14} /></Button></footer>}
    {pending && <Decision pending={pending} close={retry => { setPending(undefined); if (retry) refresh(); }} saved={() => {
      setNotice(`${label(pending.action, pending.row)} · 操作已保存`); setPending(undefined); refresh();
    }} />}
  </section>;
}

export function ConnectionPanel(props: ConnectionProps) {
  return <Board key={JSON.stringify([props.scopeKey, props.writable])} {...props} />;
}
