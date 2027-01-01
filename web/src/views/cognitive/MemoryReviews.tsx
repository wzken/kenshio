import * as React from 'react';
import { ChevronRight, ClipboardCheck, Keyboard, RefreshCw, Search } from 'lucide-react';
import { Button } from '../../components/ui/coss';
import { fetchMemoryReviews, resolveMemoryReview, type StudioMemoryReview } from '../../lib/studio-api';
import { friendlyError, isApiStatus } from '../../lib/ui-errors';
import { api } from '../../lib/utils';
import { KIND_LABELS, STATUS_LABELS, ReviewDetail, filterReviews, reviewTime, reviewTitle, type ReviewStatus } from './ReviewDetail';
import './memory-reviews.css';

interface Props {
  active: boolean;
  scopeKey: string;
  onApproved: () => void;
  writable: boolean;
  initialKind?: 'core_block_proposal';
  revision?: number;
}
type Persona = { id: string; name: string };
type Kind = StudioMemoryReview['kind'] | '';

export function MemoryReviews(props: Props) {
  if (!props.active || !props.scopeKey) return null;
  return <ReviewQueue key={JSON.stringify([props.scopeKey, props.initialKind])} {...props} />;
}

function ReviewQueue({ scopeKey, writable, onApproved, initialKind, revision }: Props) {
  const [status, setStatus] = React.useState<ReviewStatus>('pending');
  const [kind, setKind] = React.useState<Kind>(initialKind ?? '');
  const [search, setSearch] = React.useState('');
  const [personas, setPersonas] = React.useState<Persona[]>([]);
  const [catalogError, setCatalogError] = React.useState(false);
  const [manual, setManual] = React.useState<string>();
  const [personaId, setPersonaId] = React.useState('');
  const [selectedId, select] = React.useState('');
  const [refresh, reload] = React.useReducer(n => n + 1, 0);
  const [result, setResult] = React.useState<{ request: string; items?: StudioMemoryReview[]; error?: string }>();
  const [notice, setNotice] = React.useState<{ error: boolean; text: string }>();
  const [busy, setBusy] = React.useState(false);
  const submitting = React.useRef(false);
  const request = JSON.stringify([scopeKey, personaId, status, refresh, revision]);
  const data = result?.request === request ? result : undefined;
  const items = React.useMemo(() => filterReviews(data?.items ?? [], kind, search), [data?.items, kind, search]);
  const selected = items.find(item => item.id === selectedId) ?? items[0];
  const partition = personas.find(item => item.id === personaId);
  const editing = manual !== undefined;
  const filtered = Boolean(kind || search.trim());

  React.useEffect(() => {
    let current = true;
    api<{ personas: Persona[] }>('GET', '/api/cognitive/personas').then(res => {
      if (current) setPersonas(res.personas.filter(p => p.id).map(({ id, name }) => ({ id, name })));
    }).catch(() => { if (current) setCatalogError(true); });
    return () => { current = false; };
  }, []);

  React.useEffect(() => {
    if (editing) return;
    let current = true;
    fetchMemoryReviews(scopeKey, personaId, status).then(rows => {
      if (!current) return;
      if (rows.some(row => row.status !== status)) throw new Error('审核状态与请求不符，请刷新后重试。');
      setResult({ request, items: rows });
    }).catch((err: unknown) => { if (current) setResult({ request, error: friendlyError(err) }); });
    return () => { current = false; };
  }, [request, scopeKey, personaId, status, editing]);

  function resetSelection() {
    select('');
    setNotice(undefined);
  }

  function switchPartition(id: string) {
    resetSelection();
    setPersonaId(id);
    setManual(undefined);
    setSearch('');
    reload();
  }

  async function resolve(id: string, action: 'approve' | 'reject') {
    if (submitting.current || editing || !data?.items || selected?.id !== id
      || status !== 'pending' || selected.status !== 'pending' || (action === 'approve' && !writable)) return;
    submitting.current = true;
    setBusy(true);
    setNotice(undefined);
    try {
      const response = await resolveMemoryReview(id, scopeKey, personaId, action);
      if (response.status !== (action === 'approve' ? 'approved' : 'rejected')) throw new Error('未确认处理结果，请核对审核记录。');
      setNotice({ error: false, text: action === 'approve' ? '已批准并写入，可在「已批准」查看记录。' : '已驳回，原有记忆未改变。' });
      onApproved();
    } catch (err) {
      setNotice({ error: true, text: isApiStatus(err, 409) ? '提案已被处理或依据已变化，请在审核历史中核对。' : friendlyError(err) });
    } finally {
      select('');
      reload();
      setBusy(false);
      submitting.current = false;
    }
  }

  return <section className="memory-panel memory-reviews" aria-label="记忆审核">
    <div className="memory-query-tools">
      <div className="review-toolbar">
        <div role="group" aria-label="审核状态" className="memory-kinds review-states">
          {(Object.keys(STATUS_LABELS) as ReviewStatus[]).map(key => <button key={key} type="button" disabled={busy}
            aria-pressed={status === key} onClick={() => { if (status !== key) { resetSelection(); setStatus(key); reload(); } }}>
            {STATUS_LABELS[key]}
          </button>)}
        </div>
        <form key={editing ? 'manual' : 'catalog'} className="memory-controls review-partition" onSubmit={event => {
          event.preventDefault();
          if (!busy && manual?.trim()) switchPartition(manual.trim());
        }}>
          {editing ? <>
            <input aria-label="审核人格 ID" placeholder="输入独立人格 ID" value={manual} autoFocus
              onChange={event => setManual(event.target.value)} />
            <Button disabled={!manual.trim()} type="submit">切换分区</Button>
            <Button variant="ghost" onClick={() => setManual(undefined)}>取消</Button>
          </> : <>
            <select aria-label="审核人格 ID" value={personaId} disabled={busy} onChange={event => switchPartition(event.target.value)}>
              <option value="">共享分区</option>
              {personaId && !partition && <option value={personaId}>独立人格 · {personaId}</option>}
              {personas.map(p => <option key={p.id} value={p.id}>{p.name || '独立人格'} · {p.id}</option>)}
            </select>
            <Button disabled={busy} variant="ghost" size="xs" onClick={() => { resetSelection(); setManual(personaId); }}><Keyboard size={14} />手填 ID</Button>
          </>}
        </form>
      </div>
      {!editing && <div className="memory-controls review-filters">
        <label className="relative min-w-0 flex-1 basis-48">
          <Search size={15} className="absolute left-2.5 opacity-60" />
          <input type="search" aria-label="搜索审核提案" placeholder="搜索提案、对照内容或证据" value={search} disabled={busy}
            onChange={event => { resetSelection(); setSearch(event.target.value); }} />
        </label>
        <select aria-label="审核类型" value={kind} disabled={busy} onChange={event => { resetSelection(); setKind(event.target.value as Kind); }}>
          <option value="">全部类型</option>
          {(Object.keys(KIND_LABELS) as StudioMemoryReview['kind'][]).map(key => <option value={key} key={key}>{KIND_LABELS[key]}</option>)}
        </select>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => { resetSelection(); reload(); }}><RefreshCw size={14} />刷新队列</Button>
      </div>}
      {catalogError && <p className="text-xs text-[var(--coss-muted)]">未能获取人格名单，仍可手填人格 ID。</p>}
      {!editing && <p className="review-scope">{scopeKey} · {personaId ? `独立人格 ${personaId}` : '共享分区'}
        {data?.items && <span> · {filtered ? `匹配 ${items.length} / ${data.items.length} 条` : `${items.length} 条记录`}{data.items.length === 100 && '（仅最近创建的 100 条）'}</span>}
      </p>}
    </div>
    {editing ? <p className="memory-empty" role="status">输入人格 ID 后确认切换。选择共享分区请使用下拉菜单。</p> : <>
      {notice && <p className="review-notice" role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
      {!data && <p role="status" className="memory-empty">正在读取审核队列…</p>}
      {data?.error && <p role="alert" className="memory-empty">{data.error}<Button size="xs" onClick={reload}>重试</Button></p>}
      {data?.items && !selected && <div className="memory-empty" role="status">
        <ClipboardCheck size={24} />
        {filtered ? <><strong>没有符合筛选条件的提案</strong>
          <Button variant="outline" onClick={() => { setKind(''); setSearch(''); }}>清除筛选</Button></>
          : status === 'pending' ? <><strong>当前分区暂无待审核记忆</strong><p>画像草稿、信源冲突和跨主题合并会在这里等待确认。可以切换上方状态查看处理历史。</p></>
          : <strong>当前分区暂无{STATUS_LABELS[status]}的提案</strong>}
      </div>}
      {selected && <div className="memory-review-split" data-open={Boolean(selectedId)}>
        <div className="memory-rows" aria-label={`${STATUS_LABELS[status]}提案`}>
          {items.map(item => <button className="memory-row" key={item.id} type="button" disabled={busy} aria-pressed={selected.id === item.id}
            onClick={() => select(item.id)}>
            <span className="review-row-head"><strong>{reviewTitle(item)}</strong><ChevronRight size={15} /></span>
            <span className="line-clamp-2 text-[13px]">{item.content}</span>
            <span className="review-row-meta">{reviewTime(item.createdAt)} · {item.evidence.length + item.proposedEvidence.length} 条证据</span>
          </button>)}
        </div>
        <ReviewDetail key={selected.id} item={selected} writable={writable} busy={busy} onBack={() => select('')}
          partition={personaId ? `独立人格 ${personaId}` : '共享分区'} onResolve={resolve} />
      </div>}
    </>}
  </section>;
}
