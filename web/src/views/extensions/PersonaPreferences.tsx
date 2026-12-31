import * as React from 'react';
import { Input, Select } from '../../components/ui/coss';
import { extApi } from '../../lib/ext-api';
import type { ModelsPayload } from '../../types';

export interface Preferences {
  modelUid?: string;
  fallbackUid?: string;
  voiceProfileId?: string;
  knowledgeBaseIds?: number[];
  memeTags?: string[];
  proactive?: 'off' | 'inherit';
}

interface Base { id: number; name: string; scopeKey: string; personaId?: string }
interface Voice { id: string; name: string; provider: string }

export function PersonaPreferences({ value = {}, personaId, owners, models, onChange }: {
  value?: Preferences; personaId: string; owners: string[]; models: ModelsPayload; onChange: (prefs: Preferences) => void;
}) {
  const [bases, setBases] = React.useState<Base[]>([]);
  const [voices, setVoices] = React.useState<Voice[]>([]);
  const [tags, setTags] = React.useState(value.memeTags?.join('，') ?? '');
  const [warnings, setWarnings] = React.useState<string[]>([]);
  const hasKnowledge = owners.includes('ext-knowledge-base');
  const hasVoice = owners.includes('ext-tts');
  React.useEffect(() => {
    let active = true;
    const warn = (label: string) => { if (active) setWarnings(old => [...old, label]); };
    if (hasKnowledge) void extApi<{ bases: Base[] }>('ext-knowledge-base', 'GET', 'bases')
      .then(data => { if (active) setBases(data.bases); })
      .catch(() => warn('知识库'));
    if (hasVoice) void Promise.all([
      extApi<{ voices: Voice[] }>('ext-tts', 'GET', 'voices'), extApi<{ provider: string }>('ext-tts', 'GET', 'status'),
    ]).then(([data, status]) => { if (active) setVoices(data.voices.filter(v => v.provider === status.provider)); })
      .catch(() => warn('音色库'));
    return () => { active = false; };
  }, [hasKnowledge, hasVoice]);
  const patch = (change: Preferences) => onChange({ ...value, ...change });
  const choices = Object.keys(models.catalog).filter(uid => models.overrides[uid]?.enabled !== false &&
    models.endpoints.endpoints.some(e => e.enabled !== false && models.catalog[uid]?.endpointId === e.id));
  const ids = value.knowledgeBaseIds;
  const eligible = bases.filter(b => !b.personaId || b.personaId === personaId);
  return <div className="pc-preferences space-y-4 text-[13px]">
    <div className="grid gap-4 sm:grid-cols-2">
      {(['modelUid', 'fallbackUid'] as const).map(key => {
        const label = key === 'modelUid' ? '对话模型' : '备用模型';
        return <label key={key} className="space-y-1"><span>{label}</span>
          <Select searchable searchPlaceholder="搜索模型…" selectSize="sm" aria-label={label} value={value[key] ?? ''} disabled={key === 'fallbackUid' && !value.modelUid}
            onValueChange={uid => patch({ [key]: uid || undefined, ...(key === 'modelUid' && (!uid || value.fallbackUid === uid) ? { fallbackUid: undefined } : {}) })}>
            <option value="">跟随系统路由</option>
            {value[key] && !choices.includes(value[key]!) && <option value={value[key]}>{value[key]}（不可用）</option>}
            {choices.filter(uid => key === 'modelUid' || uid !== value.modelUid).map(uid => <option key={uid} value={uid}>{uid}</option>)}
          </Select>
        </label>;
      })}
      <label className="space-y-1"><span>回复音色</span>
        <Select aria-label="回复音色" selectSize="sm" value={value.voiceProfileId ?? ''} onValueChange={voiceProfileId => patch({ voiceProfileId: voiceProfileId || undefined })}>
          <option value="">{hasVoice ? '跟随语音设置' : '语音插件未运行'}</option>
          {value.voiceProfileId && !voices.some(v => v.id === value.voiceProfileId) && <option value={value.voiceProfileId}>原音色（当前不可用）</option>}
          {voices.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
        </Select>
      </label>
      <label className="space-y-1"><span>主动发言</span><Select aria-label="主动发言" selectSize="sm" value={value.proactive ?? 'inherit'}
        onValueChange={mode => patch({ proactive: mode === 'off' ? 'off' : undefined })}>
        <option value="inherit">遵循会话策略</option><option value="off">此人格不主动发言</option>
      </Select></label>
    </div>
    <p className="leading-5 text-[var(--coss-muted)]">选择对话模型后可指定备用模型。会话单独指定的模型和音色优先。人格设置不会扩大任何访问权限。</p>
    <label className="flex items-center gap-2 border-t border-[var(--coss-border)] pt-4"><input type="checkbox" checked={ids !== undefined} onChange={e => patch({ knowledgeBaseIds: e.target.checked ? [] : undefined })} />只检索勾选的知识库</label>
    {ids && <div className="max-h-32 space-y-2 overflow-y-auto pl-4">
      {!ids.length && <p className="text-[var(--coss-muted)]">未勾选任何库，本人格不检索知识库。</p>}
      {eligible.map(b => <label key={b.id} className="flex items-center gap-2"><input type="checkbox" checked={ids.includes(b.id)}
        onChange={e => patch({ knowledgeBaseIds: e.target.checked ? [...ids, b.id] : ids.filter(id => id !== b.id) })} />{b.name} · {b.scopeKey}</label>)}
      {ids.filter(id => !eligible.some(b => b.id === id)).map(id => <label key={id} className="flex gap-2"><input type="checkbox" checked onChange={() => patch({ knowledgeBaseIds: ids.filter(x => x !== id) })} />原知识库 #{id}（当前不可用）</label>)}
    </div>}
    <label className="flex items-center gap-2"><input type="checkbox" checked={!!value.memeTags}
      onChange={e => patch({ memeTags: e.target.checked ? tags.split(/[,，]/).map(t => t.trim()).filter(Boolean) : undefined })} />限制表情包标签</label>
    {value.memeTags && <Input inputSize="sm" aria-label="表情包标签" placeholder="如 开心，期待；留空不发送表情包" value={tags} onChange={e => {
      setTags(e.target.value); patch({ memeTags: e.target.value.split(/[,，]/).map(t => t.trim()).filter(Boolean) });
    }} />}
    {!!warnings.length && <p role="alert">{warnings.join('、')}暂不可用，已保留原选择。请重新打开表单重试。</p>}
  </div>;
}
