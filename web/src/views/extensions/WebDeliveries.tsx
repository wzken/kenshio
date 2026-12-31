import * as React from 'react';
import { Download, MessagesSquare } from 'lucide-react';
import { Button } from '../../components/ui/coss';
import { api, authHeaders } from '../../lib/utils';
import type { ChatSession } from '../webchat/history';

interface Delivery { path: string; ts: string; cursor: number }
interface Result { ok: boolean; files: Delivery[]; before?: number }

function SentFiles({ id }: { id: string }) {
  const [files, setFiles] = React.useState<Delivery[]>([]);
  const [before, setBefore] = React.useState<number>();
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(true);
  const active = React.useRef<AbortController | null>(null);
  const load = React.useCallback(async (signal: AbortSignal, end?: number) => {
    setBusy(true);
    setError('');
    try {
      const url = `/api/ext/ext-webchat/sessions/${encodeURIComponent(id)}/deliveries`;
      const result = await api<Result>('GET', end ? `${url}?before=${end}` : url);
      if (signal.aborted) return;
      if (!result.ok || !Array.isArray(result.files)) throw new Error();
      setFiles(old => {
        const paths = new Set(old.map(f => f.path));
        return [...old, ...result.files.filter(file => !paths.has(file.path))];
      });
      setBefore(result.before);
    } catch { if (!signal.aborted) setError('交付记录不可用，请刷新后重试。'); }
    finally { if (!signal.aborted) setBusy(false); }
  }, [id]);
  React.useEffect(() => {
    const request = new AbortController();
    active.current = request;
    void load(request.signal);
    return () => request.abort();
  }, [load]);

  async function download(file: Delivery) {
    const signal = active.current?.signal;
    if (!signal || signal.aborted || busy) return;
    setBusy(true);
    setError('');
    try {
      const query = new URLSearchParams({ sessionId: id, path: file.path, delivery: String(file.cursor) });
      const response = await fetch(`/api/ext/ext-webchat/file?${query}`, { headers: authHeaders(), signal });
      if (!response.ok || !response.headers.get('content-disposition')?.startsWith('attachment;')) throw new Error();
      const blob = await response.blob();
      if (signal.aborted) return;
      const anchor = document.createElement('a');
      anchor.href = URL.createObjectURL(blob);
      anchor.download = file.path.split('/').pop() || 'file';
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(anchor.href), 1000);
    } catch { if (!signal.aborted) setError('文件已清理或暂时无法下载，请回到原对话确认。'); }
    finally { if (!signal.aborted) setBusy(false); }
  }

  return <div className="space-y-2">
    {error && <p role="alert">{error}</p>}
    {files.length > 0 && <ul className="divide-y divide-[var(--coss-border)]">{files.map(file =>
      <li key={file.path} className="flex items-center gap-3 py-2">
        <div className="min-w-0 flex-1"><div className="break-all font-medium">{file.path}</div>
          <p className="text-xs text-[var(--coss-muted)]">{new Date(file.ts).toLocaleString()}</p></div>
        <Button variant="outline" disabled={busy} onClick={() => void download(file)}><Download className="size-4" />下载</Button>
      </li>)}</ul>}
    {!busy && !error && !files.length && <p className="text-[var(--coss-muted)]">{before ? '这部分对话中没有交付文件。' : '还没有交付文件。可以让机器人把内容整理成文件并发回来。'}</p>}
    {busy && <p role="status">正在读取…</p>}
    {before && <Button variant="outline" disabled={busy} onClick={() => { if (active.current) void load(active.current.signal, before); }}>查看更早的交付</Button>}
  </div>;
}

export function WebDeliveries() {
  const [sessions, setSessions] = React.useState<ChatSession[]>();
  const [id, setId] = React.useState('');
  const [error, setError] = React.useState(false);
  React.useEffect(() => {
    let stale = false;
    void api<{ sessions: ChatSession[] }>('GET', '/api/ext/ext-webchat/sessions?limit=100').then(result => {
      if (!Array.isArray(result.sessions)) throw new Error();
      if (!stale) setSessions(result.sessions);
    }).catch(() => { if (!stale) setError(true); });
    return () => { stale = true; };
  }, []);
  return <div className="space-y-3 pb-4 border-b border-[var(--coss-border)]">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="inline-flex items-center gap-2 font-semibold"><MessagesSquare className="size-4 text-[var(--coss-brand-fg)]" />网页聊天交付</h3>
      <a href="#chat/webchat" className="text-[13px] font-medium text-[var(--coss-brand-fg)] hover:underline">去聊天 →</a>
    </div>
    {error ? <p role="alert">读取网页会话失败，请刷新后重试。</p> : !sessions ? <p>正在读取会话…</p> : <>
      <p className="text-[13px] leading-5 text-[var(--coss-muted)]">{sessions.length ? '选择最近的网页会话，下载机器人已发回的工作区文件。同名文件以当前内容为准。' : '还没有网页会话。让机器人把报告保存为文件并发回来，就可以在这里下载，无需另行授权。'}</p>
      {sessions.length > 0 && <select aria-label="选择网页会话" className="w-full rounded-lg border border-[var(--coss-border-strong)] bg-[var(--coss-surface)] p-2" value={id} onChange={event => setId(event.target.value)}>
        <option value="">选择网页会话</option>
        {sessions.map(session => <option key={session.id} value={session.id}>{session.title && session.title !== session.id ? `${session.title} · ` : ''}{session.id}</option>)}
      </select>}
      {id && <SentFiles key={id} id={id} />}
    </>}
  </div>;
}
