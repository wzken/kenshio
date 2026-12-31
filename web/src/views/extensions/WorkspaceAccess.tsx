import * as React from 'react';
import { workspaceChatType } from '../../../../src/shared/workspace-access.ts';
import { Button, Modal } from '../../components/ui/coss';
import { formatScopeKey } from '../../lib/humanize';
import { fetchScopes } from '../../lib/studio-api';
import { api, errorCopy, resolveExtApiUrl } from '../../lib/utils';
import type { ChatSession } from '../webchat/history';

const modes = { recent: '最近会话', qq: 'QQ 号码', key: '完整会话键' };
const input = 'h-10 min-w-0 w-full rounded-lg border border-[var(--coss-border-strong)] bg-[var(--coss-surface)] px-3 text-sm';
const muted = 'text-[13px] leading-5 text-[var(--coss-muted)]';
type Admin = { group: boolean; private: boolean };
type Candidate = { key: string; title: string; time: number };

export async function recentSessions(ledger: boolean, chat: boolean) {
  const [records, sessions] = await Promise.allSettled([
    ledger ? fetchScopes() : [],
    chat ? api<{ sessions: ChatSession[] }>('GET', '/api/ext/ext-webchat/sessions?limit=100') : { sessions: [] },
  ]);
  const byKey = new Map<string, Candidate>();
  if (records.status === 'fulfilled') {
    for (const { scopeKey: key, lastAt } of records.value) {
      if (workspaceChatType(key)) byKey.set(key, { key, title: formatScopeKey(key).label, time: lastAt });
    }
  }
  if (sessions.status === 'fulfilled') {
    for (const { id, title, updatedAt } of sessions.value.sessions) {
      if (typeof id !== 'string' || typeof title !== 'string') continue;
      const key = `web:${id}`;
      if (!workspaceChatType(key)) continue;
      byKey.set(key, { key, title: title || formatScopeKey(key).label, time: Math.max(byKey.get(key)?.time ?? 0, Date.parse(updatedAt) || 0) });
    }
  }
  return { items: [...byKey.values()].sort((a, b) => b.time - a.time), failed: records.status === 'rejected' || sessions.status === 'rejected' };
}

export function WorkspaceAccess({ pluginName, routeOwners, scopes, revoke, close, saved }: {
  pluginName: string; routeOwners: string[]; scopes: string[]; revoke: string;
  close: () => void; saved: (scope: string) => void;
}) {
  const [mode, setMode] = React.useState<keyof typeof modes>('recent');
  const [recent, setRecent] = React.useState<Awaited<ReturnType<typeof recentSessions>>>();
  const [admin, setAdmin] = React.useState<Admin>();
  const [kind, setKind] = React.useState('group');
  const [value, setValue] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const ledger = routeOwners.includes('conversation-core');
  const chat = routeOwners.includes('ext-webchat');
  React.useEffect(() => {
    if (revoke) return;
    let stale = false;
    void recentSessions(ledger, chat).then(data => { if (!stale) setRecent(data); })
      .catch(() => { if (!stale) setRecent({ items: [], failed: true }); });
    void api<{ policy: { admin: Admin } }>('GET', resolveExtApiUrl(pluginName, 'policy'))
      .then(data => { if (!stale) setAdmin(data.policy.admin); })
      .catch(() => { if (!stale) setError('未能读取管理员权限，请关闭后重试。'); });
    return () => { stale = true; };
  }, [pluginName, ledger, chat, revoke]);

  const scope = revoke || (mode === 'qq' ? (/^[1-9]\d*$/.test(value) ? `qq:${kind}:${value}` : '') : value);
  const type = workspaceChatType(scope);
  const duplicate = !revoke && scopes.includes(scope);
  const allowed = type && (revoke || (admin?.[type] === true && !duplicate));
  const matches = recent?.items.filter(item => `${item.title} ${item.key}`.toLowerCase().includes(query.trim().toLowerCase()));
  async function save() {
    if (!allowed || busy) return;
    setBusy(true);
    try {
      const result = await api<{ ok: boolean }>('PATCH', `/api/plugins/${encodeURIComponent(pluginName)}/workspace-access`, {
        action: revoke ? 'revoke' : 'grant', scope,
      });
      if (result.ok !== true) throw new Error('未确认保存结果');
      saved(revoke ? '' : scope);
    } catch (err) {
      setError(errorCopy('未能确认授权变更', '请关闭并刷新', err));
      setBusy(false);
    }
  }

  return <Modal open preventClose={busy} onClose={close} title={revoke ? '撤销只读授权' : '选择会话并授权'}
    description={revoke ? '控制台将不能再浏览此会话的文件。不会删除文件或改变聊天权限。' : '授权后，所有登录此控制台的管理员都能预览和下载该会话现有及今后的工作区文件。'}
    bodyClassName="space-y-4" footer={<>
      <Button variant="outline" disabled={busy} onClick={close}>取消</Button>
      <Button variant={revoke ? 'destructive' : 'default'} disabled={!allowed || !!error} loading={busy} onClick={() => void save()}>{revoke ? '确认撤销' : '确认授权'}</Button>
    </>}>
    {!revoke && <fieldset disabled={busy} className="min-w-0 space-y-3">
      <div className="flex flex-wrap gap-1">{(Object.keys(modes) as Array<keyof typeof modes>).map(m =>
        <Button key={m} variant={mode === m ? 'secondary' : 'ghost'} size="xs" aria-pressed={mode === m}
          onClick={() => { if (m !== mode) { setMode(m); setValue(''); setQuery(''); } }}>{modes[m]}</Button>)}</div>
      {mode === 'recent' && <>
        {recent?.failed && <p className={muted}>部分会话读取失败，可重新打开或手动输入。</p>}
        {!recent ? <p className={muted}>正在读取会话…</p> : !recent.items.length ? <p className={muted}>
          暂无可选会话。先和机器人聊一句，再打开这里；也可以直接填写 QQ 号码或完整会话键。
        </p> : <>
          <input type="search" className={input} aria-label="搜索最近会话" placeholder="搜索名称、群号或会话键" value={query} onChange={e => { setQuery(e.target.value); setValue(''); }} />
          <div className="max-h-56 divide-y divide-[var(--coss-border)] overflow-y-auto">
            {matches?.map(({ key, title }) => <label key={key} className="flex cursor-pointer items-center gap-3 py-2 text-sm">
              <input type="radio" name="workspace-scope" value={key} checked={key === value} disabled={scopes.includes(key)} onChange={() => setValue(key)} />
              <span className="min-w-0 flex-1"><span className="block truncate">{title}</span><span className="block break-all font-mono text-xs text-[var(--coss-muted)]">{key}</span></span>
              {scopes.includes(key) && <span className={muted}>已授权</span>}
            </label>)}
            {!matches?.length && <p className={muted}>没有匹配的会话，可改用 QQ 号码或完整会话键。</p>}
          </div>
        </>}
      </>}
      {mode === 'qq' && <>
        <div className="flex gap-2">
          <select className={`${input} max-w-24`} aria-label="QQ 会话类型" value={kind} onChange={e => { setKind(e.target.value); setValue(''); }}><option value="group">群聊</option><option value="private">私聊</option></select>
          <input className={input} inputMode="numeric" maxLength={20} aria-label="QQ 号码" placeholder={kind === 'group' ? '输入群号' : '输入对方 QQ 号'} value={value} onChange={e => setValue(e.target.value.trim())} />
        </div>
        <p className={muted}>仅适用于默认 QQ 机器人。附加账号或按成员隔离的会话请从最近会话选择，或输入完整会话键。</p>
      </>}
      {mode === 'key' && <input className={input} aria-label="完整会话键" placeholder="例如 web:private:demo" maxLength={512} value={value} onChange={e => setValue(e.target.value.trim())} />}
      {value && !type && <p role="alert" className={muted}>{mode === 'qq' ? '请输入有效的数字号码。' : '格式为 网络:group或private:目标，不支持空格和通配符。'}</p>}
      {duplicate && <p className={muted}>该会话已授权。</p>}
      {admin && ((!admin.group && !admin.private) || (type && !admin[type])) && <p role="alert" className={muted}>此类型的管理员访问已关闭，请先在会话工作区插件配置中开启。</p>}
    </fieldset>}
    {type && <p className="break-all rounded-lg bg-[var(--coss-surface-subtle)] p-3 text-sm">{revoke ? '将撤销：' : '将授权：'}<bdi className="font-mono">{scope}</bdi></p>}
    {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
  </Modal>;
}
