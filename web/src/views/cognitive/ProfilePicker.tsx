import * as React from 'react';
import { parseScopeKey } from '../../../../src/ledger/scope-key';
import { Button, Modal } from '../../components/ui/coss';
import { api } from '../../lib/utils';

const modes = { group: 'QQ 群', private: 'QQ 私聊', web: '网页会话', key: '完整会话键' };
type Mode = keyof typeof modes;
type WebSession = { id: string; title: string };

export function portraitTarget(mode: Mode, input: string) {
  const value = input.trim();
  if (mode === 'private' || mode === 'group') return /^[1-9]\d{0,19}$/.test(value) ? `qq:${mode}:${value}` : '';
  const key = mode === 'web' ? `web:${value}` : value;
  const scope = parseScopeKey(key);
  return scope && scope.network !== 'persona' && key.length <= 512 ? key : '';
}

export function ProfilePicker({ choose, close, conversation = false }: { choose: (key: string) => void; close: () => void; conversation?: boolean }) {
  const [mode, setMode] = React.useState<Mode>('group');
  const [value, setValue] = React.useState('');
  const [sessions, setSessions] = React.useState<WebSession[]>();
  const [error, setError] = React.useState(false);
  React.useEffect(() => {
    if (mode !== 'web') return;
    let current = true;
    setError(false); setSessions(undefined);
    api<{ sessions: WebSession[] }>('GET', '/api/ext/ext-webchat/sessions?limit=100').then(data => {
      if (current) setSessions(data.sessions.filter(item => typeof item.id === 'string' && typeof item.title === 'string' && portraitTarget('web', item.id)));
    }).catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [mode]);
  const target = portraitTarget(mode, value);
  const input = 'w-full min-w-0 rounded-lg border border-[var(--coss-border-strong)] bg-[var(--coss-input-bg)] px-3 py-2';
  return <Modal open title={conversation ? '选择对话空间' : '选择画像对象'} description="只打开对应的会话，不会发消息、改变学习设置或自动写入画像。" onClose={close}
    footer={<><Button variant="outline" onClick={close}>取消</Button><Button variant="brand" disabled={!target} onClick={() => choose(target)}>{conversation ? '选择此会话' : '打开画像'}</Button></>}>
    <div className="space-y-4 break-words text-sm">
      <div className="flex flex-wrap gap-1">{(Object.keys(modes) as Mode[]).map(id => <Button key={id} size="sm" aria-pressed={mode === id}
        variant={mode === id ? 'secondary' : 'ghost'} onClick={() => { setMode(id); setValue(''); }}>{modes[id]}</Button>)}</div>
      {mode === 'web' ? error ? <p role="alert">未能读取会话，请检查网页聊天是否已启用。</p> : !sessions ? <p>正在读取网页会话…</p>
        : !sessions.length ? <p>还没有网页会话。先到「聊天」新建对话，再回来选择。</p>
          : <select className={input} aria-label="选择网页会话" value={value} onChange={e => setValue(e.target.value)}>
            <option value="">选择最近 100 个网页会话之一</option>
            {sessions.map(item => <option key={item.id} value={item.id}>{item.title} · {item.id}</option>)}
          </select>
        : <input key={mode} className={input} autoFocus inputMode={mode === 'key' ? 'text' : 'numeric'} maxLength={512} value={value}
          aria-label={mode === 'key' ? '完整会话键' : mode === 'group' ? 'QQ群号' : '对方QQ号'}
          placeholder={mode === 'key' ? '例如 telegram:private:12345' : mode === 'group' ? '输入默认机器人的 QQ 群号' : '输入对方的 QQ 号'}
          onChange={e => setValue(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && target) choose(target); }} />}
      <p className="text-xs leading-5 text-[var(--coss-muted)]">{mode === 'web' ? '网页会话与平台私聊相互独立。这里不会导入旧对话。'
        : '附加账号、按成员隔离的群或 Telegram 请使用完整会话键。请核对平台、机器人和会话类型。'}</p>
      {target && <p className="break-all rounded-lg bg-[var(--coss-surface-subtle)] p-3">将打开：{target}</p>}
    </div>
  </Modal>;
}
