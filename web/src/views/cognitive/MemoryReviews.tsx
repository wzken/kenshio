import * as React from 'react';
import { ClipboardCheck, RefreshCw } from 'lucide-react';
import { fetchMemoryReviews, resolveMemoryReview, type StudioMemoryReview } from '../../lib/studio-api';
import { friendlyError } from '../../lib/ui-errors';
import { Button } from '../../components/ui/coss';

const KIND_LABELS: Record<StudioMemoryReview['kind'], string> = {
  cross_subject_merge: '跨主题合并',
  trust_conflict: '信源冲突',
  core_block_proposal: '核心记忆草稿',
};

export function MemoryReviews({ active, scopeKey, onApproved, writable }: {
  active: boolean; scopeKey: string; onApproved: () => void; writable: boolean;
}): React.JSX.Element | null {
  const [selectedId, setSelectedId] = React.useState('');
  const [persona, setPersona] = React.useState('');
  const [personaId, setPersonaId] = React.useState('');
  const [decision, setDecision] = React.useState<{ id: string; action: 'approve' | 'reject' }>();
  const [items, setItems] = React.useState<StudioMemoryReview[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState('');
  const [error, setError] = React.useState('');
  const [revision, setRevision] = React.useState(0);
  const changing = personaId !== persona.trim();
  const selected = items.find(item => item.id === selectedId) ?? items[0];

  React.useEffect(() => {
    if (!active) {
      setDecision(undefined);
      setItems([]);
      setLoading(true);
      setError('');
      return;
    }
    if (!scopeKey || changing) return;
    let current = true;
    setLoading(true);
    setItems([]);
    fetchMemoryReviews(scopeKey, personaId)
      .then((reviews) => { if (current) setItems(reviews); })
      .catch((err: unknown) => { if (current) setError(friendlyError(err)); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [active, scopeKey, personaId, revision, changing]);

  async function resolve(id: string, action: 'approve' | 'reject') {
    if (changing || busy || loading || (action === 'approve' && !writable) || !items.some(item => item.id === id)) return;
    setError('');
    setBusy(id);
    try {
      await resolveMemoryReview(id, scopeKey, personaId, action);
      if (action === 'approve') onApproved();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setDecision(undefined);
      setItems([]);
      setBusy('');
      setRevision((value) => value + 1);
    }
  }

  if (!active) return null;
  return (
    <section className="memory-panel memory-reviews" aria-label="记忆审核">
      <div className="memory-query-tools">
        <form className="memory-controls" onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          setLoading(true); setError(''); setItems([]); setDecision(undefined); setSelectedId('');
          setPersonaId(persona.trim()); setRevision(value => value + 1);
        }}>
          <strong className="mr-auto">待审队列{!changing && !loading && !error && ` · ${items.length} 条`}</strong>
          <input aria-label="审核人格 ID" value={persona} disabled={Boolean(busy)} onChange={(event) => {
            setPersona(event.target.value); setDecision(undefined); setError('');
            if (event.target.value.trim() !== personaId) setItems([]);
          }} placeholder="人格 ID，留空查共享分区" className="min-w-0 rounded-lg border border-current/20 bg-transparent px-2 py-1.5" />
          <Button size="sm" variant={changing ? 'brand' : 'outline'} type="submit" disabled={Boolean(busy)}><RefreshCw size={14} />{changing ? '切换审核分区' : '刷新队列'}</Button>
        </form>
        <p className="text-xs text-[var(--coss-muted)]">仅审核 {scopeKey} · {personaId ? `独立人格 ${personaId}` : '共享分区'}，不改变清单和星图的分区。</p>
      </div>
      {changing ? <p className="memory-empty">请确认切换分区后再进行审核。</p> : <>
        {loading && <p className="memory-empty" role="status">正在读取审核队列…</p>}
        {error && <p role="alert" className="p-4 text-red-500">{error}</p>}
        {!loading && !error && items.length === 0 && <div className="memory-empty" role="status"><ClipboardCheck size={24} /><strong>当前分区暂无待审核记忆</strong>
          <p>信源冲突、跨主题合并和核心记忆草稿会在这里列出。输入人格 ID 可查看独立分区。</p></div>}
        {selected && <div className="memory-review-split">
          <div className="memory-rows" aria-label="待审提案">
            {items.map(item => <button key={item.id} className="memory-row" type="button" disabled={Boolean(busy)}
              aria-pressed={selected.id === item.id} onClick={() => { setSelectedId(item.id); setDecision(undefined); }}>
              <span className="memory-caption"><span>{KIND_LABELS[item.kind]}</span></span>
              <span className="line-clamp-2">{item.content}</span>
            </button>)}
          </div>
          <article key={selected.id} className="memory-review-detail space-y-3">
            <h3 className="font-medium">
              {KIND_LABELS[selected.kind]}
              {selected.blockKey && <code className="ml-2 break-all text-xs">{selected.blockKey}</code>}
            </h3>
            {selected.previous.length > 0 && (
              <div>
                <p className="text-xs opacity-70">原有记忆</p>
                <ul className="list-disc pl-5">
                  {selected.previous.map((atom) => (
                    <li key={atom.id} className="whitespace-pre-wrap break-words">
                      <span className="mr-2 text-xs font-medium">{atom.willReplace ? '拟替换' : '拟保留'}</span>
                      {atom.content}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div>
              <p className="text-xs opacity-70">{selected.independentAddition ? '拟新增独立记忆' : '拟写入'}</p>
              <p className="whitespace-pre-wrap break-words">{selected.content}</p>
            </div>
            {[{ label: '原有证据', sources: selected.evidence }, { label: '提案证据', sources: selected.proposedEvidence }].map(({ label, sources }) => sources.length > 0 && (
              <div key={label}>
                <p className="text-xs opacity-70">{label}</p>
                {sources.map((atom) => <blockquote key={atom.id} className="mt-1 whitespace-pre-wrap break-words border-l-2 border-current/20 pl-2">{atom.content}</blockquote>)}
              </div>
            ))}
            <div className="flex flex-wrap items-center gap-2">
              {decision?.id === selected.id ? <>
                <span>{decision.action === 'approve' ? '批准后将按上方提案写入' : '驳回后提案将退出待审队列'} · {personaId || '共享分区'}</span>
                <Button variant="outline" size="sm" disabled={Boolean(busy)} onClick={() => setDecision(undefined)}>取消</Button>
                <Button variant={decision.action === 'approve' ? 'brand' : 'destructive'} size="sm" loading={Boolean(busy)}
                  onClick={() => void resolve(selected.id, decision.action)}>{decision.action === 'approve' ? '确认批准' : '确认驳回'}</Button>
              </> : <>
                {writable && <Button size="sm" variant="brand" disabled={Boolean(busy)} onClick={() => setDecision({ id: selected.id, action: 'approve' })}>批准</Button>}
                <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => setDecision({ id: selected.id, action: 'reject' })}>驳回</Button>
              </>}
            </div>
          </article>
        </div>}
      </>}
    </section>
  );
}
