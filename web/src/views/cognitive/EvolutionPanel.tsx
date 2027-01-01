import * as React from 'react';
import { ChevronDown, Compass, History, LockKeyhole, Quote, ShieldCheck, Sparkles, UnlockKeyhole } from 'lucide-react';
import { appendInterest, portraitSpecs, type PortraitField, type PortraitHistoryEntry, type PortraitSnapshot, type PortraitSuggestion } from '../../../../src/shared/portrait-fields';
import { Button, Modal, Switch } from '../../components/ui/coss';
import { friendlyError, isApiStatus } from '../../lib/ui-errors';
import { emitToast } from '../../lib/use-toast';
import type { ApiError } from '../../lib/utils';
import { editableField, fieldLabel, sourceText, submitEvolution, type EvolutionAction } from './evolution';
import './evolution.css';

interface Props {
  snapshot: PortraitSnapshot;
  group: boolean;
  writable: boolean;
  description: string;
  impact: string;
  onRefresh: () => void;
  onSaved: (snapshot: PortraitSnapshot) => void;
  onJump: (id: string) => void;
}

const actions = {
  accept: ['采纳', '已采纳建议'], dismiss: ['忽略', '已忽略建议，画像未改变'],
  append: ['追加', '已保留原兴趣并追加建议'],
  restore: ['恢复', '已恢复该字段，其他字段未改变'],
  enable: ['开启', '已开启自动建议'], disable: ['关闭', '已关闭自动建议'],
  lock: ['锁定', '已锁定字段'], unlock: ['解锁', '已解锁字段'],
} as const;
const tabs = [
  ['suggestions', '画像建议', Sparkles], ['history', '版本记录', History], ['locks', '字段保护', ShieldCheck],
] as const;
type Section = typeof tabs[number][0];
interface Proposal {
  request: EvolutionAction;
  version: string;
  title: string;
  note: string;
  comparison?: { field: PortraitField; value: string };
}
const date = (time: number) => new Date(time).toLocaleString('zh-CN', { hour12: false });

function Comparison({ oldValue, value, labels }: { oldValue?: string; value: string; labels: [string, string] }) {
  return <div className="evolution-comparison">
    <div><small>{labels[0]}</small>{oldValue || '未填写'}</div>
    <div><small>{labels[1]}</small>{value || '清空该字段'}</div>
  </div>;
}

function Suggestion({ item, snapshot, group, writable, onJump, ask }: Pick<Props, 'snapshot' | 'group' | 'writable' | 'onJump'> & {
  item: PortraitSuggestion; ask: (proposal: Proposal) => void;
}) {
  const { id, field, value } = item;
  const title = fieldLabel(field, group);
  const merged = field === 'interests' && appendInterest(snapshot.fields.interests?.value, value);
  const blocked = !snapshot.suggestionsEnabled || !editableField(snapshot, field);
  return <article className="evolution-suggestion">
    <div className="evolution-info">
      <strong>{title}</strong><span>{item.source === 'self' ? '本人直述' : '群内记录'}</span>
      <span title="置信度是对原始事实的估计，不代表本人已确认这段画像。">置信度 {Math.round(item.confidence * 100)}%</span>
      <time>{date(item.createdAt)}</time>
    </div>
    <Comparison oldValue={snapshot.fields[field]?.value} value={value} labels={['当前内容', '建议内容']} />
    <div className="evolution-row">
      <details className="evolution-sources">
        <summary><Quote size={13} />来源依据 · {item.evidence.length} 条原话<ChevronDown size={13} /></summary>
        {item.evidence.map(source => <blockquote key={source.id}>
          <button type="button" onClick={() => onJump(source.id)} title="在星图定位原话">#{source.seq} · {date(source.createdAt)} <Compass size={13} /></button>
          <div>{source.content}</div>
        </blockquote>)}
        <SourceLinks ids={item.claimIds} onJump={onJump} />
      </details>
      {writable && !blocked && <div className="evolution-ops">
        <Button size="xs" variant="ghost" onClick={() => ask({ request: { action: 'dismiss', id }, version: snapshot.version,
          title: `忽略「${title}」的建议？`, note: '当前画像和原始证据均会保留。' })}>忽略</Button>
        {merged && <Button size="xs" variant="outline" onClick={() => ask({ request: { action: 'append', id }, version: snapshot.version,
          title: `追加到「${title}」？`, note: '原有内容保留，新建议将单独加在末尾。', comparison: { field, value: merged } })}>保留并追加</Button>}
        <Button size="xs" variant="outline" onClick={() => ask({ request: { action: 'accept', id }, version: snapshot.version,
          title: `采纳「${title}」的建议？`, note: '本次只替换该字段的全部内容，不会追加到原文末尾。', comparison: { field, value } })}>采纳</Button>
      </div>}
      {blocked && <small>已暂停建议或字段不可修改。</small>}
    </div>
  </article>;
}

function SourceLinks({ ids, onJump }: { ids?: string[]; onJump: Props['onJump'] }) {
  if (!ids?.length) return null;
  return <div className="evolution-links">{ids.map((id, i) => <button key={id} type="button" onClick={() => onJump(id)}>
    <Compass size={13} />关联事实 {i + 1}
  </button>)}</div>;
}

function Version({ item, snapshot, writable, group, ask, onJump }: Pick<Props, 'snapshot' | 'writable' | 'group' | 'onJump'> & {
  item: PortraitHistoryEntry; ask: (proposal: Proposal) => void;
}) {
  const { id, field, before, after } = item;
  const label = fieldLabel(field, group);
  const canRestore = editableField(snapshot, field);
  const same = (snapshot.fields[field]?.value ?? '') === before;
  return <details className="evolution-version">
    <summary><span className="evolution-info">
      <strong>{label}</strong><span>{sourceText[item.source]}</span><time>{date(item.at)}</time>
    </span><ChevronDown size={15} />
      <span className="evolution-summary">{after || '已清空'}</span>
    </summary>
    <Comparison oldValue={before} value={after} labels={['变更前', '变更后']} />
    <div className="evolution-row"><SourceLinks ids={item.claimIds} onJump={onJump} />
      {writable && (!canRestore || same ? <small>{same ? '当前内容与变更前相同' : '字段已锁定或暂不可修改'}</small>
        : <Button size="xs" variant="outline" onClick={() => ask({ request: { action: 'restore', id, confirmClear: !before }, version: snapshot.version,
          comparison: { field, value: before }, title: `恢复「${label}」？`, note: `只恢复到 ${date(item.at)} 此次变更之前的文本，不重新确认当时的依据。会写入新版本，其他字段不变。` })}>
          恢复之前的值
        </Button>)}
    </div>
  </details>;
}

export function EvolutionPanel({ snapshot, writable, group, description, impact, onRefresh, onSaved, onJump }: Props) {
  const [section, setSection] = React.useState<Section>();
  const [filter, setFilter] = React.useState<PortraitField | ''>('');
  const [pending, setPending] = React.useState<Proposal>();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [outdated, setOutdated] = React.useState(false);
  const active = React.useRef(false);
  const saving = React.useRef(false);
  React.useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const { suggestions, suggestionsEnabled, history, protectedFields } = snapshot;
  const count = { suggestions: suggestions.length, history: history.length, locks: protectedFields.length };
  const filtered = filter ? history.filter(entry => entry.field === filter) : history;
  const ask = (proposal: Proposal) => {
    if (!writable || saving.current || pending) return;
    setError(''); setOutdated(false); setPending(proposal);
  };
  const target = pending?.request;
  const vanished = target && (target.action === 'accept' || target.action === 'append' || target.action === 'dismiss')
    && !suggestions.some(item => item.id === target.id);
  const conflict = outdated || vanished || (!!pending && pending.version !== snapshot.version);
  const close = () => {
    if (saving.current) return;
    setPending(undefined);
    if (conflict) onRefresh();
  };
  const apply = async () => {
    if (!writable || !pending || saving.current || conflict) return;
    saving.current = true; setBusy(true); setError('');
    try {
      const fresh = await submitEvolution(snapshot, pending.request);
      if (!active.current) return;
      setPending(undefined);
      onSaved(fresh);
      emitToast(actions[pending.request.action][1], 'success');
    } catch (cause) {
      if (!active.current) return;
      if (isApiStatus(cause, 409) || isApiStatus(cause, 404)) {
        setOutdated(true);
        setError((cause as ApiError).data?.code === 'suggestion_stale' ? '这条建议已失效，原始依据可能已更正或到期。' : '画像版本或可用范围已变化，请刷新后重新核对。');
      } else setError(friendlyError(cause));
    } finally {
      saving.current = false;
      if (active.current) setBusy(false);
    }
  };
  const { comparison } = pending ?? {};
  return <section className="evolution" aria-label="画像演化">
    <div className="evolution-top">
      <div className="evolution-tabs" role="group" aria-label="画像演化操作">
        {tabs.map(([id, label, Icon]) => <button type="button" key={id} aria-expanded={section === id}
          aria-label={label} onClick={() => setSection(id === section ? undefined : id)}>
          <Icon size={15} />{label}{(count[id] > 0 || id === 'suggestions') && <span data-new={id === 'suggestions' && count[id] > 0}>{count[id]}</span>}
        </button>)}
      </div>
      <div className="evolution-toggle">{writable ? '自动建议' : '只读 · 自动建议'}
        <Switch aria-label="自动建议" size="sm" checked={suggestionsEnabled} disabled={!writable || busy} onCheckedChange={enabled => ask({
          request: { action: enabled ? 'enable' : 'disable' }, version: snapshot.version,
          title: `${enabled ? '开启' : '关闭'}自动建议？`,
          note: enabled ? '根据符合条件的事实提出更新，须人工确认才会写入。'
              : `暂停当前对象的新建议${snapshot.uid ? '' : '与自动画像合成，已有待审画像草稿将失效'}。保留现有画像和变更记录，不影响其他对象。`,
        })} />
      </div>
    </div>
    {section && <div className="evolution-open">
      {!writable && <p>仅查看。请在「记忆设置」启用读写与学习，重启生效后再操作。</p>}
      {section === 'suggestions' && <>
        <p>{!suggestionsEnabled ? '已暂停该对象的自动建议。' : suggestions.length ? '建议还不是已确认的画像。请核对原话和适用范围后再采纳。'
          : '暂无可用建议。系统会从符合条件的事实中提取候选，不会自行替换你的档案。'}</p>
        {suggestions.map(item => <Suggestion key={item.id} {...{ item, snapshot, writable, group, onJump, ask }} />)}
      </>}
      {section === 'history' && <>
        <div className="evolution-row"><p>最近 30 条变更，按时间倒序</p>
          <select aria-label="筛选历史字段" value={filter} onChange={event => setFilter(event.target.value as PortraitField | '')}>
            <option value="">全部字段</option>{portraitSpecs.map(({ id }) => <option key={id} value={id}>{fieldLabel(id, group)}</option>)}
          </select></div>
        {!filtered.length && <p>{history.length ? '近期没有该字段的变更，可切换至全部字段。' : '暂时没有版本记录。'}</p>}
        {filtered.map(item => <Version key={item.id} {...{ item, snapshot, writable, group, onJump, ask }} />)}
      </>}
      {section === 'locks' && <>
        <p>锁定后将保留当前值。编辑、清空、恢复或采纳建议前，需要先解锁。</p>
        {portraitSpecs.map(({ id }) => {
          const locked = protectedFields.includes(id);
          const blocked = snapshot.locked.includes(id);
          const label = fieldLabel(id, group);
          const verb = locked ? '解锁' : '锁定';
          return <div className="evolution-lock" key={id}>
            <strong>{label}</strong><span>{snapshot.fields[id]?.value || (blocked ? '另有同键记录' : '未填写')}</span>
            {!writable || (blocked && !locked) ? <small>{blocked ? '不可操作' : locked ? '已锁定' : '未锁定'}</small> : <Button size="xs" variant={locked ? 'secondary' : 'outline'}
              aria-label={`${verb}${label}`} onClick={() => ask({ request: { action: locked ? 'unlock' : 'lock', field: id },
                version: snapshot.version, title: `${verb}「${label}」？`, note: locked ? '解锁不改动已有内容。如有同键冲突，仍需先核对记录。' : `解锁前不可修改、清空或恢复该字段。${snapshot.uid ? '' : '该字段的待审画像草稿将失效。'}` })}>
              {locked ? <UnlockKeyhole size={13} /> : <LockKeyhole size={13} />}{verb}
            </Button>}
          </div>;
        })}
      </>}
    </div>}
    {pending && <Modal open title={pending.title} description={<span className="break-all">{description}</span>}
      onClose={close} preventClose={busy} size={comparison ? 'lg' : 'md'}
      footer={conflict ? <Button variant="outline" onClick={close}>刷新画像</Button> : <>
        <Button variant="outline" disabled={busy} onClick={close}>取消</Button>
        <Button variant={comparison && !comparison.value ? 'destructive' : 'brand'} disabled={!writable} loading={busy} onClick={() => void apply()}>
          确认{actions[pending.request.action][0]}</Button>
      </>}>
      <div className="evolution-confirm">
        {!conflict && <p>{pending.note}</p>}
        {!conflict && comparison && <>
          <Comparison oldValue={snapshot.fields[comparison.field]?.value} value={comparison.value}
            labels={['当前内容', pending.request.action === 'restore' ? '恢复后' : '采纳后']} />
          <p>{impact}</p>
        </>}
        {(error || conflict) && <p role="alert">{error || (vanished ? '原建议已失效，请核对最新证据。' : '画像已更新，请重新核对。')}</p>}
      </div>
    </Modal>}
  </section>;
}
