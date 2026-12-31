import * as React from 'react';
import { Button, Input, Select } from '../../components/ui/coss';
import { fetchScopes } from '../../lib/studio-api';
import { ExtSection } from './shared';
import type { VoiceProfile } from './tts-options';

interface Props {
  value: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  voices: VoiceProfile[];
  loading: boolean;
}

export function TtsSessionVoices({ value, onChange, voices, loading }: Props) {
  const [scopes, setScopes] = React.useState<string[]>([]);
  const [scope, setScope] = React.useState('');
  const [voice, setVoice] = React.useState('');
  const listId = React.useId();
  React.useEffect(() => {
    let active = true;
    void fetchScopes().then((items) => {
      if (active) setScopes(items.map((item) => item.scopeKey));
    }).catch(() => { /* 会话列表不可用时仍可手填完整键。 */ });
    return () => { active = false; };
  }, []);

  const key = scope.trim();
  const valid = /^[A-Za-z0-9_-]+:(group|private):[A-Za-z0-9_.:@-]+$/.test(key);
  const choices = voices.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.id.slice(0, 8)}</option>);
  return (
    <ExtSection title="会话默认音色" description="工具明确指定的音色优先，其次是会话、人格，最后使用全局音色。人格音色可在角色设置中修改。">
      <div className="space-y-3">
        {Object.entries(value).map(([target, id]) => (
          <div key={target} className="grid items-center gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
            <span className="break-all text-sm">{target}</span>
            <Select searchable aria-label={`${target} 默认音色`} value={id} onValueChange={(next) => onChange({ ...value, [target]: next })}>
              {!voices.some((item) => item.id === id) && <option value={id}>{loading ? '加载中…' : '音色已删除或协议不匹配 · 仅发文本'}</option>}
              {choices}
            </Select>
            <Button size="sm" variant="ghost" aria-label={`移除 ${target} 的音色`} onClick={() => {
              const next = { ...value };
              delete next[target];
              onChange(next);
            }}>移除</Button>
          </div>
        ))}
        <div className="grid items-center gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
          <Input list={listId} aria-label="会话键" value={scope} placeholder="选择或输入，如 telegram:private:123"
            onChange={(event) => setScope(event.target.value)} />
          <datalist id={listId}>{scopes.map((item) => <option key={item} value={item} />)}</datalist>
          <Select searchable aria-label="新会话默认音色" value={voice} onValueChange={setVoice}>
            <option value="">选择音色库记录</option>
            {choices}
          </Select>
          <Button size="sm" variant="outline" disabled={!valid || !voices.some((item) => item.id === voice)} onClick={() => {
            onChange({ ...value, [key]: voice });
            setScope('');
            setVoice('');
          }}>{Object.hasOwn(value, key) ? '替换' : '添加'}</Button>
        </div>
        <p className="text-xs text-zinc-500">
          {key && !valid ? '请输入完整会话键，例如 qq:group:123 或 telegram:private:123。'
            : !loading && !voices.length ? '先在下方音色库添加当前协议的音色。'
              : '使用完整平台会话键，同群话题共用音色。移除后恢复继承。修改后请点击「保存并生效」。'}
        </p>
      </div>
    </ExtSection>
  );
}
