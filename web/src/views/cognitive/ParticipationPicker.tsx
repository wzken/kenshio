import { AtSign, Check, MessageCircleMore, MessagesSquare } from 'lucide-react';
import type { Participation } from '../../../../src/shared/social';
import { modeNames } from '../extensions/persona-preview';
import './participation.css';

const cards = [
  ['called', AtSign, '不主动插话，叫到时再回应。'],
  ['natural', MessageCircleMore, '根据兴趣、性格和气氛决定是否开口。'],
  ['lively', MessagesSquare, '多抓住一些接话机会，仍尊重人格和边界。'],
] as const;

export function ParticipationPicker({ mode, enabled, runtimeEnabled, supportsLive, learningEnabled, onChange }: {
  mode?: Participation;
  enabled: boolean;
  runtimeEnabled: boolean;
  supportsLive: boolean;
  learningEnabled: boolean;
  onChange: (mode?: Participation) => void;
}) {
  return <div className="group-policy">
    <div role="group" aria-label="本群相处方式" className="group-policy-choices">
      {cards.map(([value, Icon, desc]) => <button key={value} type="button" aria-label={modeNames[value]}
        aria-pressed={mode === value} onClick={() => onChange(value)}>
        <span><Icon size={16} />{modeNames[value]}{mode === value && <Check size={15} />}</span>
        <small>{desc}</small>
      </button>)}
    </div>
    <div className="group-policy-note">
      {mode ? <><p>不再定时找话题，已安排的跟进仍按策略执行。</p>
        <button type="button" onClick={() => onChange()}>改回定时策略</button></>
        : <p>当前沿用定时策略。选择相处方式不会自动开启主动互动。</p>}
    </div>
    {!runtimeEnabled ? <p className="group-policy-warning">整机主动互动未开启。可以先保存设置；开启整机功能后，仍需本群允许才能主动参与。</p>
      : !supportsLive ? <p className="group-policy-warning">实时接话只适用于 OneBot 或 Telegram 的真实群聊。可以在「人格管理」预演。</p>
      : !learningEnabled ? <p className="group-policy-warning">「读写与学习」未开启，实时接话暂停。这里不会更改学习权限。</p>
      : mode && mode !== 'called' && !enabled ? <p className="group-policy-warning">本群主动互动未开启。只保存相处方式不会主动发言。</p> : null}
    <details>
      <summary>如何调整性格和个人边界？</summary>
      <p>在「人格管理 → 人格预演」用模拟对话试试。Bot 管理员可在群里 @机器人 说「查看本群相处方式」或「按人格自然参与」。</p>
      <p>成员可 @机器人 说「不要主动跟我互动」，或说「恢复和我互动」并确认。只影响本群临场互动，不改变定时策略、直接对话和已安排的跟进。</p>
    </details>
  </div>;
}
