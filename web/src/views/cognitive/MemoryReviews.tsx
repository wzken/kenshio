import * as React from 'react';
import { fetchMemoryReviews, resolveMemoryReview, type StudioMemoryReview } from '../../lib/studio-api';
import { friendlyError } from '../../lib/ui-errors';

const KIND_LABELS: Record<StudioMemoryReview['kind'], string> = {
  cross_subject_merge: '跨主题合并',
  trust_conflict: '信源冲突',
  core_block_proposal: '核心记忆草稿',
};

export function MemoryReviews({ scopeKey, onApproved }: { scopeKey: string; onApproved: () => void }): React.JSX.Element {
  const [open, setOpen] = React.useState(false);
  const [persona, setPersona] = React.useState('');
  const [items, setItems] = React.useState<StudioMemoryReview[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [busy, setBusy] = React.useState('');
  const [error, setError] = React.useState('');
  const [revision, setRevision] = React.useState(0);
  const personaId = persona.trim();

  React.useEffect(() => {
    if (!open || !scopeKey) return;
    let current = true;
    setLoading(true);
    setItems([]);
    fetchMemoryReviews(scopeKey, personaId)
      .then((reviews) => { if (current) setItems(reviews); })
      .catch((err: unknown) => { if (current) setError(friendlyError(err)); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [scopeKey, personaId, open, revision]);

  async function resolve(id: string, action: 'approve' | 'reject') {
    setError('');
    setBusy(id);
    try {
      await resolveMemoryReview(id, scopeKey, personaId, action);
      if (action === 'approve') onApproved();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy('');
      setRevision((value) => value + 1);
    }
  }

  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="rounded-xl border border-current/15 p-3 text-sm">
      <summary className="cursor-pointer font-medium">记忆审核</summary>
      <div className="mt-3 space-y-3">
        <label className="flex flex-wrap items-center gap-2">
          人格 ID
          <input value={persona} disabled={Boolean(busy)} onChange={(event) => { setPersona(event.target.value); setError(''); }}
            placeholder="留空查看共享记忆" className="rounded border border-current/20 bg-transparent px-2 py-1" />
        </label>
        {loading && <p role="status">正在读取审核队列…</p>}
        {error && <p role="alert" className="text-red-500">{error}</p>}
        {!loading && !error && items.length === 0 && <p>当前分区暂无待审核记忆。</p>}
        {items.map((item) => (
          <article key={item.id} className="space-y-3 rounded-lg border border-current/15 p-3">
            <h3 className="font-medium">
              {KIND_LABELS[item.kind]}
              {item.blockKey && <code className="ml-2 break-all text-xs">{item.blockKey}</code>}
            </h3>
            {item.previous.length > 0 && (
              <div>
                <p className="text-xs opacity-70">原有记忆</p>
                <ul className="list-disc pl-5">
                  {item.previous.map((atom) => (
                    <li key={atom.id} className="whitespace-pre-wrap break-words">
                      <span className="mr-2 text-xs font-medium">{atom.willReplace ? '拟替换' : '拟保留'}</span>
                      {atom.content}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div>
              <p className="text-xs opacity-70">{item.independentAddition ? '拟新增独立记忆' : '拟写入'}</p>
              <p className="whitespace-pre-wrap break-words">{item.content}</p>
            </div>
            {[{ label: '原有证据', sources: item.evidence }, { label: '提案证据', sources: item.proposedEvidence }].map(({ label, sources }) => sources.length > 0 && (
              <div key={label}>
                <p className="text-xs opacity-70">{label}</p>
                {sources.map((atom) => <blockquote key={atom.id} className="mt-1 whitespace-pre-wrap break-words border-l-2 border-current/20 pl-2">{atom.content}</blockquote>)}
              </div>
            ))}
            <div className="flex gap-2">
              <button type="button" disabled={Boolean(busy)} onClick={() => void resolve(item.id, 'approve')} className="rounded-md bg-teal-700 px-3 py-1.5 text-white disabled:opacity-50">批准</button>
              <button type="button" disabled={Boolean(busy)} onClick={() => void resolve(item.id, 'reject')} className="rounded-md border border-current/20 px-3 py-1.5 disabled:opacity-50">驳回</button>
            </div>
          </article>
        ))}
      </div>
    </details>
  );
}
