import * as React from 'react';
import { ChevronDown, Clock3, MessagesSquare, Pencil, RotateCcw, Sparkles } from 'lucide-react';
import { understandPersona } from '../../../../src/shared/social-profile';
import { decideSocial, readScene } from '../../../../src/shared/social-scene';
import type { Participation } from '../../../../src/shared/social';
import { Button, Select, Textarea } from '../../components/ui/coss';
import { actionNames, modeNames, moodNames, previewLines, scenes } from './persona-preview';
import './persona-preview.css';

interface PreviewProps {
  name: string;
  body: string;
  original: string;
  proactiveOff: boolean;
  memeOff: boolean;
  onEdit: (body: string) => void;
}

const refinements = ['平时很安静', '喜欢独立游戏', '熟悉后喜欢开玩笑', '不要复读', '不喜欢吐槽', '不要发表情包', '仅在被叫到时回应'];

export function PersonaPreview({ name, body, original, proactiveOff, memeOff, onEdit }: PreviewProps) {
  const [example, setExample] = React.useState(0);
  const [custom, setCustom] = React.useState('');
  const [mode, setMode] = React.useState<Participation>('natural');
  const [familiar, setFamiliar] = React.useState(false);
  const [media, setMedia] = React.useState(false);
  const [late, setLate] = React.useState(false);
  const [undo, setUndo] = React.useState<{ before: string; after: string }>();
  const profile = React.useMemo(() => understandPersona(body), [body]);
  const prior = React.useMemo(() => original.trim() ? understandPersona(original) : undefined, [original]);
  const script = scenes[example]?.script ?? custom;
  const lines = previewLines(script, name);
  const scene = lines.length ? readScene(lines) : undefined;
  const predict = (personality: typeof profile) => scene && decideSocial({
    scene, profile: personality, mode, now: late ? scene.expiresAt + 1 : scene.current.at,
    signals: { familiar }, canReact: media, canMeme: media && !memeOff,
  });
  const result = predict(profile);
  const previous = prior && original !== body ? predict(prior) : undefined;
  const append = (text: string) => {
    const next = `${body}${body ? '\n' : ''}${text}。`;
    setUndo({ before: body, after: next });
    onEdit(next);
  };
  return <div className="pp" aria-label="人格预演">
    <div className="pp-summary">
      <div className="pp-heading"><Sparkles size={16} /><h3>从人格正文读到的倾向</h3><small>本地推断 · 无需模型</small></div>
      {!body.trim() ? <p>还没有正文，先按中性性格预演。可以在下方补充性格和兴趣。</p> :
        <ul>{profile.summary.map((line, i) => <li key={i}>{line}</li>)}</ul>}
      {proactiveOff && <p className="pp-warning">此人格已禁用主动发言，以下仅展示假设允许时的倾向。实际不会主动搭话。</p>}
      <details className="pp-refine">
        <summary><Pencil size={13} />理解不对？调整人格草稿<ChevronDown size={14} /></summary>
        <Textarea aria-label="预演用人格正文" maxLength={200000} rows={4} value={body} placeholder="例如：平时很安静，聊到独立游戏会变得健谈。"
          onChange={event => { setUndo(undefined); onEdit(event.target.value); }} />
        <div className="pp-choices" role="group" aria-label="追加到人格草稿">
          {refinements.map(text => <button key={text} type="button" disabled={body.includes(text) || body.length + text.length + 2 > 200000}
            title={`将「${text}」追加到草稿`} onClick={() => append(text)}>＋{text}</button>)}
        </div>
        <div className="pp-heading"><small>点击短句追加到正文。核对后点「保存」，对使用这个人格的会话生效。</small>
          {undo?.after === body && <Button variant="outline" size="xs" onClick={() => { onEdit(undo.before); setUndo(undefined); }}><RotateCcw size={13} />撤销追加</Button>}
        </div>
      </details>
    </div>

    <div className="pp-heading"><MessagesSquare size={16} /><h3>换一段群聊试试</h3><small>{original !== body ? '正在使用未保存的草稿' : '正在使用当前正文'}</small></div>
    <div className="pp-choices" role="group" aria-label="群聊示例">
      {scenes.map((item, i) => <button type="button" key={item.label} aria-pressed={example === i} onClick={() => setExample(i)}>{item.label}</button>)}
      <button type="button" aria-pressed={example === -1} onClick={() => setExample(-1)}>自己写</button>
    </div>
    <div className="pp-pair">
      <div className="pp-scene">
        {example === -1 ? <>
          <Textarea aria-label="模拟群聊内容" rows={4} maxLength={1200} value={custom} onChange={event => setCustom(event.target.value)} placeholder={'小林：今晚有人开黑吗？\n阿雨：@小林 几点？'} />
          <p>一行一句，取最后 12 行。用「@机器人 」指向当前人格，用「[图片]」模拟图片。请勿粘贴隐私内容。</p>
        </> : <>
          <ol>{lines.map(item => <li key={item.id}><span>{item.speaker}</span><div>{item.text}</div></li>)}</ol>
          <Button variant="ghost" size="xs" onClick={() => { setCustom(script); setExample(-1); }}><Pencil size={13} />改写示例</Button>
        </>}
      </div>
      <div className="pp-result" aria-live="polite" aria-atomic="true">
        {result && scene ? <>
          <div className="pp-heading"><span>{moodNames[scene.mood]}</span><small><Clock3 size={13} />{late ? '时机已过' : '刚收到'}</small></div>
          <strong>{actionNames[result.action]}</strong>
          <p>{result.reason}</p>
          {previous && <small>同一场景 · 原版人格会{actionNames[previous.action]}{previous.action === result.action ? '（选择相同）' : ''}</small>}
          {result.text && <blockquote>{result.text}</blockquote>}
          {result.hint && !result.text && <small>表达方向：{result.hint}</small>}
        </> : <p>写一两句群聊，就能看到对最后一句的判断。</p>}
      </div>
    </div>
    <div className="pp-conditions">
      <Select aria-label="模拟相处方式" selectSize="sm" value={mode}
        onValueChange={choice => { if (choice === 'natural' || choice === 'lively' || choice === 'called') setMode(choice); }}
        options={Object.entries(modeNames).map(([value, label]) => ({ value, label }))} />
      <label><input type="checkbox" checked={familiar} onChange={e => setFamiliar(e.target.checked)} />熟人群</label>
      <label><input type="checkbox" checked={media} onChange={e => setMedia(e.target.checked)} />{memeOff ? '可贴表情' : '可贴表情和斗图'}</label>
      <label><input type="checkbox" checked={late} onChange={e => setLate(e.target.checked)} />错过时机</label>
    </div>
    <p>只在浏览器里预演，不读取聊天历史、不上传示例、不发消息。模拟条件不更改群设置，实际参与还要满足会话权限和频率限制。</p>
  </div>;
}
