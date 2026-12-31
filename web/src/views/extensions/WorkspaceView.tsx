import * as React from 'react';
import { FolderLock, Plus, RefreshCw } from 'lucide-react';
import { Button } from '../../components/ui/coss';
import { WorkspaceAccess } from './WorkspaceAccess';
import { WebDeliveries } from './WebDeliveries';
import { api, authHeaders, errorCopy, resolveExtApiUrl } from '../../lib/utils';

interface Policy {
  enabled: boolean;
  scopes: string[];
  retentionDays: number;
  limits: { maxFiles: number; maxFileBytes: number; maxTotalBytes: number; maxDepth: number };
}
interface Listing {
  usage: { files: number; bytes: number };
  files: Array<{ path: string; bytes: number; modified: number; text: boolean }>;
}
const bytes = (n: number) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`;
const button = 'rounded-lg border border-zinc-200 px-3 py-1.5 text-xs hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800';

function SessionFiles({ scope, url, limits }: { scope: string; url: string; limits: Policy['limits'] }) {
  const [list, setList] = React.useState<Listing>();
  const [preview, setPreview] = React.useState<{ path: string; text: string; truncated: boolean }>();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const active = React.useRef(false);
  React.useEffect(() => {
    let stale = false;
    active.current = true;
    void api<Listing>('POST', url, { action: 'list', scope }).then(value => {
      if (!stale) setList(value);
    }).catch(err => { if (!stale) setError(errorCopy('读取工作区失败', '请刷新授权与文件', err)); });
    return () => { stale = true; active.current = false; };
  }, [scope, url]);

  async function read(path: string, action: 'preview' | 'download') {
    setBusy(true);
    setError('');
    setPreview(undefined);
    try {
      if (action === 'preview') {
        const result = await api<{ text: string; truncated: boolean }>('POST', url, { action, scope, path });
        if (active.current) setPreview({ path, ...result });
      } else {
        const response = await fetch(url, { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ action, scope, path }) });
        if (!response.ok || response.headers.get('Content-Type') !== 'application/octet-stream') throw new Error('下载被拒绝');
        const blob = await response.blob();
        if (!active.current) return;
        const anchor = document.createElement('a');
        anchor.href = URL.createObjectURL(blob);
        anchor.download = path.split('/').pop() || 'file';
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(anchor.href), 1000);
      }
    } catch (err) { setError(errorCopy('文件读取失败', '请刷新并检查授权、格式和大小', err)); }
    finally { setBusy(false); }
  }

  return <>
    {error && <p role="alert" className="text-red-500">{error}</p>}
    {!list && !error && <p>正在读取文件…</p>}
    {list && <>
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <progress className="h-2 w-36 accent-[var(--coss-brand)]" aria-label="空间用量" max={limits.maxTotalBytes} value={list.usage.bytes} />
        {bytes(list.usage.bytes)} / {bytes(limits.maxTotalBytes)} · {list.usage.files} / {limits.maxFiles} 个文件
      </div>
      {list.files.length < list.usage.files && <p>仅显示前 2000 个符合路径与安全规则的文件。</p>}
      {preview && <section className="rounded-xl bg-zinc-100 p-3 dark:bg-zinc-900">
        <div className="flex items-center justify-between gap-3"><strong className="break-all">{preview.path}{preview.truncated && ' · 仅前 64 KB'}</strong><button className={button} onClick={() => setPreview(undefined)}>关闭</button></div>
        <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-all text-xs">{preview.text}</pre>
      </section>}
      {!list.files.length && <p className="py-6 text-center text-[var(--coss-muted)]">会话已授权，暂无可浏览的文件。可以在这个会话里让机器人把内容保存为文件，然后刷新。</p>}
      <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">{list.files.map(file => <li key={file.path} className="flex flex-wrap items-center gap-2 py-3">
        <div className="min-w-40 flex-1"><div className="break-all font-medium">{file.path}</div><div className="mt-1 text-xs text-zinc-500">{bytes(file.bytes)} · {new Date(file.modified).toLocaleString()}</div></div>
        {file.bytes > limits.maxFileBytes ? <span>超过单文件上限</span> : <>
          {file.text && <button className={button} disabled={busy} onClick={() => void read(file.path, 'preview')}>预览文本</button>}
          <button className={button} disabled={busy} onClick={() => void read(file.path, 'download')}>下载</button>
        </>}
      </li>)}</ul>
    </>}
  </>;
}

export function WorkspaceView({ pluginName, routeOwners }: { pluginName: string; routeOwners: string[] }) {
  const url = resolveExtApiUrl(pluginName, 'browse');
  const [scope, setScope] = React.useState('');
  const [policy, setPolicy] = React.useState<Policy>();
  const [error, setError] = React.useState('');
  const [revision, refresh] = React.useState(0);
  const [dialog, setDialog] = React.useState<'grant' | 'revoke'>();
  const selected = policy?.scopes.includes(scope) ? scope : '';
  function reload() {
    setPolicy(undefined);
    setError('');
    refresh(n => n + 1);
  }
  React.useEffect(() => {
    let stale = false;
    void api<Policy>('POST', url, { action: 'scopes' }).then(value => { if (!stale) setPolicy(value); })
      .catch(err => { if (!stale) setError(errorCopy('读取授权失败', '请检查登录状态后刷新', err)); });
    return () => { stale = true; };
  }, [url, revision]);
  const grant = <Button onClick={() => setDialog('grant')}><Plus className="size-4" />{policy?.scopes.length ? '授权新会话' : '选择会话并授权'}</Button>;
  return <div className="mx-auto max-w-4xl space-y-4 text-sm text-[var(--coss-text)]">
    <header className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="flex items-center gap-2 text-base font-semibold">工作区文件{policy?.enabled && <span className="rounded-full bg-[var(--coss-brand-soft)] px-2 py-1 text-xs font-medium text-[var(--coss-brand-fg)]">已启用</span>}</h2>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" aria-label="刷新授权与文件" onClick={reload}><RefreshCw className="size-4" />刷新</Button>
        {policy?.enabled && policy.scopes.length > 0 && grant}
      </div>
    </header>
    {error && <p role="alert">{error}</p>}
    {!policy && !error && <p>正在读取授权…</p>}
    {policy && <>
      <section className="space-y-4 rounded-2xl border border-[var(--coss-border)] bg-[var(--coss-surface)] p-4 sm:p-6">
        {policy.enabled && routeOwners.includes('ext-webchat') && <WebDeliveries />}
        {policy.enabled && <h3 className="flex items-center gap-2 font-semibold"><FolderLock className="size-4 text-[var(--coss-brand-fg)]" />完整工作区</h3>}
        {!policy.enabled ? <p>工作区已停用。请在「插件 → 已安装 → 会话工作区 → 配置」中启用工作区工具。</p> : !policy.scopes.length ?
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="max-w-lg text-[13px] leading-5 text-[var(--coss-muted)]">查看 QQ、Telegram 或网页会话的全部工作区文件（含上传和草稿），需单独授权。未授权不影响机器人处理文件。</p>
            {grant}
          </div> : <>
          <div className="flex flex-wrap items-center gap-2">
            <select aria-label="选择已授权会话" className="min-w-0 max-w-full flex-[1_1_14rem] rounded-lg border border-[var(--coss-border-strong)] bg-[var(--coss-surface)] p-2" value={selected} onChange={event => setScope(event.target.value)}>
              <option value="">选择已授权会话（{policy.scopes.length}）</option>{policy.scopes.map(key => <option key={key} value={key}>{key}</option>)}
            </select>
            {selected && <Button variant="outline" onClick={() => setDialog('revoke')}>撤销授权</Button>}
          </div>
          {selected && <SessionFiles key={selected} scope={selected} url={url} limits={policy.limits} />}
        </>}
      </section>
      {policy.enabled && <p className="text-xs leading-5 text-[var(--coss-muted)]">只读 · 单文件上限 {bytes(policy.limits.maxFileBytes)} · 路径最多 {policy.limits.maxDepth} 层。每 6 小时检查一次，清理超过 {policy.retentionDays} 天未访问或修改的文件。保留天数和配额可在插件配置中调整。</p>}
      {dialog && <WorkspaceAccess pluginName={pluginName} routeOwners={routeOwners} scopes={policy.scopes}
        revoke={dialog === 'revoke' ? selected : ''} close={() => setDialog(undefined)}
        saved={key => { setDialog(undefined); setScope(key); reload(); }} />}
    </>}
  </div>;
}
