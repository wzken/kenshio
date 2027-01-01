import * as React from 'react';
import { Check, ChevronDown, Download, LockKeyhole, PencilLine, RotateCcw, StickyNote, Undo2 } from 'lucide-react';
import { portraitSpecs, type PortraitChanges, type PortraitField, type PortraitSnapshot } from '../../../../src/shared/portrait-fields';
import { parseScopeKey } from '../../../../src/ledger/scope-key';
import { Button, Modal } from '../../components/ui/coss';
import { api, type ApiError } from '../../lib/utils';
import { friendlyError } from '../../lib/ui-errors';
import { emitToast } from '../../lib/use-toast';
import { portraitSources, type PortraitFact } from './portrait-browser';
import { EvolutionPanel } from './EvolutionPanel';
import { checkSnapshot, editableField, sourceText } from './evolution';
import './profile-editor.css';

interface Props {
  scopeKey: string;
  uid?: string;
  name: string;
  excerpts: PortraitFact[];
  revision: number;
  writable: boolean;
  onRefresh: () => void;
  onJump: (id: string) => void;
}

type Dialog = 'edit' | 'review' | 'clear' | 'undo' | 'export' | 'discard';
const tips = {
  name: '希望怎样称呼对方', summary: '只记录对方明确提过、今后仍有用的信息',
  interests: '例如：自然摄影、徒步、科幻小说', boundaries: '例如：不喜欢被催促，不讨论私人住址', rules: '例如：先说结论，需要时再展开',
};
const groupTips = {
  name: '例如：周末骑行小组', summary: '这个群平时一起做什么？有哪些长期约定？',
  interests: '例如：城市路线、器材分享', boundaries: '例如：不要公开成员联系方式', rules: '例如：群里发活动通知时附上集合时间和地点',
};

export function profileDiff(current: PortraitSnapshot, draft: PortraitChanges): PortraitChanges {
  const changes: PortraitChanges = {};
  for (const { id } of portraitSpecs) {
    const value = draft[id];
    if (value === undefined || !editableField(current, id)) continue;
    const previous = current.fields[id]?.value ?? '';
    if (previous !== value && previous !== value.trim()) changes[id] = value.trim();
  }
  return changes;
}

function downloadFields(snapshot: PortraitSnapshot) {
  const data = { format: 'kenshio-portrait-1', exportedAt: new Date().toISOString(), scopeKey: snapshot.scopeKey,
    uid: snapshot.uid, fields: snapshot.fields };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `kenshio-profile-${new Date().toISOString().slice(0, 10)}.json`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** Key the whole editor by subject, including the confirmation, conflict and undo state. */
export function ProfileEditor(props: Props) {
  return <Fields key={JSON.stringify([props.scopeKey, props.uid, props.writable])} {...props} />;
}

function Fields({ scopeKey, uid, name, excerpts, revision, writable, onRefresh, onJump }: Props) {
  const group = !uid && parseScopeKey(scopeKey)?.chatType === 'group';
  const [current, setSnapshot] = React.useState<PortraitSnapshot>();
  const [base, setBase] = React.useState<PortraitSnapshot>();
  const [readError, setReadError] = React.useState('');
  const [dialog, setDialog] = React.useState<Dialog>();
  const [draft, setDraft] = React.useState<PortraitChanges>({});
  const [destination, setDestination] = React.useState<PortraitField>('summary');
  const [previous, setPrevious] = React.useState<{ version: string; values: PortraitChanges }>();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [outdated, setConflict] = React.useState(false);
  const [expanded, setExpanded] = React.useState(false);
  const [attempt, retry] = React.useReducer(x => x + 1, 0);
  const mounted = React.useRef(false);
  const readGeneration = React.useRef(0);
  const writing = React.useRef(false);
  React.useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  React.useEffect(() => {
    const request = ++readGeneration.current;
    setReadError('');
    const qs = new URLSearchParams({ scopeKey, ...(uid ? { uid } : {}) });
    api<PortraitSnapshot>('GET', `/api/cognitive/portrait-fields?${qs}`)
      .then(result => {
        if (request !== readGeneration.current) return;
        setSnapshot(checkSnapshot(result, scopeKey, uid));
        setPrevious(old => old?.version === result.version ? old : undefined);
      }).catch((cause: unknown) => { if (request === readGeneration.current) { setSnapshot(undefined); setReadError(friendlyError(cause)); } });
    return () => { readGeneration.current++; };
  }, [scopeKey, uid, revision, attempt]);

  // Do not silently rebase a pending confirmation on a newer read.
  const snapshot = (dialog && base) || current;
  const conflict = outdated || (!!dialog && base?.version !== current?.version);
  if (!snapshot) return <div className="profile-editor" role={readError ? 'alert' : 'status'}>{readError || '正在读取画像字段…'}
    {readError && <Button variant="outline" size="xs" onClick={retry}>重试</Button>}</div>;

  const filled = portraitSpecs.filter(({ id }) => snapshot.fields[id]);
  const allowed = portraitSpecs.filter(({ id }) => editableField(snapshot, id));
  const changes = profileDiff(snapshot, draft);
  const changed = portraitSpecs.filter(({ id }) => id in changes);
  const clearCount = changed.filter(({ id }) => !changes[id]).length;
  const limits = group ? groupTips : tips;
  const title = uid ? '成员画像' : group ? '群画像' : '用户画像';
  const description = uid ? `本群成员 ${name} · ${uid}` : `${name} · ${scopeKey}`;
  const impact = uid ? '保存为本群共享事实，可按权限被召回。请勿写入仅供私聊的信息。'
    : `${group ? '本群共享' : '当前私聊'} · 字段会写入核心记忆，可进入模型上下文。只记录适合这个会话的内容。`;
  const open = (mode: Dialog) => {
    setBase(snapshot);
    setError(''); setConflict(false);
    setDestination(allowed.find(field => field.id === 'summary')?.id ?? allowed[0]?.id ?? 'summary');
    setDraft(mode === 'undo' ? previous?.values ?? {} : Object.fromEntries(allowed.map(({ id }) =>
      [id, mode === 'clear' ? '' : snapshot.fields[id]?.value ?? ''])));
    setDialog(mode);
  };
  const close = () => {
    if (busy) return;
    if (dialog === 'discard') { setDialog('edit'); return; }
    if ((dialog === 'edit' || dialog === 'review') && changed.length) setDialog('discard');
    else { setDraft({}); setDialog(undefined); if (conflict) retry(); }
  };
  const save = async () => {
    if (!writable || busy || writing.current || conflict || !changed.length || !['clear', 'undo', 'review'].includes(dialog ?? '')) return;
    writing.current = true;
    setBusy(true); setError('');
    try {
      const response = await api<PortraitSnapshot>('PUT', '/api/cognitive/portrait-fields', {
        scopeKey, uid, changes, version: snapshot.version, confirmClear: clearCount > 0,
      });
      const fresh = checkSnapshot(response, scopeKey, uid);
      if (!mounted.current) return;
      readGeneration.current++;
      setPrevious(dialog === 'undo' ? undefined : { version: fresh.version,
        values: Object.fromEntries(changed.map(({ id }) => [id, snapshot.fields[id]?.value ?? ''])) });
      setSnapshot(fresh); setDialog(undefined); setDraft({});
      emitToast(dialog === 'undo' ? '已还原上次编辑的内容' : `已更新 ${changed.length} 个画像字段`, 'success');
      onRefresh();
    } catch (cause) {
      if ((cause as ApiError).status === 409) { setConflict(true); setError('内容已被其他操作更新。请保留需要的草稿，关闭后刷新核对。'); }
      else setError(friendlyError(cause));
    } finally { writing.current = false; setBusy(false); }
  };
  const label = (spec: typeof portraitSpecs[number]) => group ? spec.groupLabel : spec.label;
  const modalTitles = { edit: `编辑${title}`, clear: '确认清空画像字段？', review: '核对画像修改', export: '导出画像字段', undo: '还原上次编辑的内容？', discard: '放弃未保存的修改？' };
  return <><section className="profile-editor" aria-label="画像字段">
    <header><h4><StickyNote size={16} />画像档案<span>{filled.length} / {portraitSpecs.length} 项</span></h4>
      <div>
        {writable && previous && <Button size="xs" variant="ghost" onClick={() => open('undo')}><Undo2 size={13} />撤销编辑</Button>}
        {!!filled.length && <Button size="xs" variant="ghost" onClick={() => open('export')}><Download size={13} />导出</Button>}
        {writable && !!allowed.length && <Button size="sm" variant="outline" onClick={() => open('edit')}><PencilLine size={13} />编辑画像</Button>}
      </div>
    </header>
    {!filled.length && <p>{writable ? `还没有填写${title}。可先核对下方的事实和原话，再补充${group ? '群内约定' : '称呼与偏好'}。` : '暂无画像字段。仅在「读写与学习」模式下允许编辑。'}</p>}
    {!!filled.length && <dl>{filled.map(spec => {
      const field = snapshot.fields[spec.id]!;
      return <div key={spec.id}><dt>{label(spec)}{snapshot.protectedFields.includes(spec.id) && <LockKeyhole size={12} aria-label="已锁定" className="ml-1 inline-block" />}</dt><dd className={expanded ? '' : 'line-clamp-2'}>{field.value}</dd>
        {expanded && <small>{sourceText[field.source]} · {new Date(field.updatedAt).toLocaleString('zh-CN')}
          {field.atomId && <button type="button" onClick={() => onJump(field.atomId!)}>在星图查看</button>}</small>}</div>;
    })}</dl>}
    {snapshot.locked.length > 0 && <p>部分字段与已有记录冲突或不适合在此编辑，请在工作记忆或清单核对。</p>}
    {!!filled.length && <footer><button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? '收起详情' : '查看全文与更新时间'}<ChevronDown size={13} /></button>
      {writable && allowed.some(spec => snapshot.fields[spec.id]) && <button type="button" onClick={() => open('clear')}><RotateCcw size={12} />清空字段</button>}
    </footer>}
    <Modal open={!!dialog} onClose={close} preventClose={busy} size="lg" title={dialog && modalTitles[dialog]}
      description={<span className="break-all">{description}</span>}
      footer={dialog === 'discard' ? <><Button variant="outline" onClick={() => setDialog('edit')}>继续编辑</Button>
        <Button variant="destructive" onClick={() => { setDialog(undefined); setDraft({}); if (conflict) retry(); }}>放弃修改</Button></>
        : <><Button variant="outline" disabled={busy} onClick={dialog === 'review' ? () => setDialog('edit') : close}>{dialog === 'review' ? '返回修改' : '取消'}</Button>
          {dialog === 'edit' ? <Button variant="brand" disabled={!changed.length} onClick={() => setDialog('review')}>核对修改{changed.length ? ` · ${changed.length}` : ''}</Button>
            : dialog === 'export' ? <Button variant="brand" onClick={() => { downloadFields(snapshot); close(); }}>下载 JSON</Button>
            : <Button variant={clearCount ? 'destructive' : 'brand'} disabled={conflict || !changed.length} loading={busy} onClick={() => void save()}><Check size={14} />{dialog === 'clear' ? '确认清空' : dialog === 'undo' ? '确认还原' : '保存画像'}</Button>}
        </>}>
      <div className="profile-edit-form">
        {dialog === 'export' ? <p>仅导出当前对象已填写的 {filled.length} 个字段、会话及成员标识、来源类型和更新时间。不含聊天原文、其他人的档案或完整账本。文件可能含个人信息，请妥善保管。</p>
          : dialog === 'discard' ? <p>关闭后将丢弃这次修改，已保存的内容不会改变。</p>
          : <><p>{impact}</p>
            {!!snapshot.protectedFields.length && <p>已锁定的字段不会修改或清空，需先到「字段保护」解锁。</p>}
            {dialog === 'edit' && excerpts.length > 0 && <details className="profile-excerpts">
              <summary>从本页关联事实摘录 · {excerpts.length} 条</summary>
              <p>只追加到草稿，不会自动保存。请核对事实是否适合长期保留，尤其注意转述和临时事项。</p>
              <label>追加到 <select aria-label="摘录到字段" value={destination} onChange={event => setDestination(event.target.value as PortraitField)}>
                {allowed.map(spec => <option key={spec.id} value={spec.id}>{label(spec)}</option>)}
              </select></label>
              {excerpts.map(item => {
                const before = draft[destination] ?? '';
                const next = [before.trimEnd(), item.content.trim()].filter(Boolean).join('\n');
                const reason = before.includes(item.content.trim()) ? '已摘录' : item.expiresAt != null ? '临时记录'
                  : next.length > (allowed.find(spec => spec.id === destination)?.limit ?? 0) ? '超过字数' : '';
                return <div key={item.id}><span><small>#{item.seq} · {portraitSources[item.source]}</small>{item.content}</span>
                  <Button size="xs" variant="outline" disabled={!!reason} onClick={() => setDraft(old => ({ ...old, [destination]: next }))}>{reason || '摘录'}</Button></div>;
              })}
            </details>}
            {dialog === 'edit' ? allowed.map(spec => <label key={spec.id}>
              <span>{label(spec)}<small>{(draft[spec.id] ?? '').length} / {spec.limit}</small></span>
              <textarea aria-label={label(spec)} rows={spec.id === 'name' ? 1 : 2} maxLength={spec.limit} placeholder={limits[spec.id]}
                value={draft[spec.id] ?? ''} onChange={event => setDraft({ ...draft, [spec.id]: event.target.value })} />
            </label>) : changed.map(spec => <div className="profile-change" key={spec.id}>
              <strong>{label(spec)}</strong>
              <span>原内容：{snapshot.fields[spec.id]?.value || '未填写'}</span>
              <span>改为：{changes[spec.id] || '清空该字段'}</span>
            </div>)}
            {clearCount > 0 && <p className="text-[var(--coss-danger-fg)]">将清空 {clearCount} 项，不会清除其他字段、原始对话或关联事实。清空前的文本仍保留在版本记录中。{!uid && '对应的待审草稿会失效。'}</p>}
            {(error || conflict) && <p role="alert">{error || '画像已更新。请先保留需要的草稿，关闭后刷新核对。'}</p>}
          </>}
      </div>
    </Modal>
  </section>
  <EvolutionPanel snapshot={snapshot} writable={writable} group={group} description={description} impact={impact} onJump={onJump}
    onRefresh={retry} onSaved={fresh => {
      readGeneration.current++;
      setSnapshot(fresh);
      setPrevious(undefined);
      onRefresh();
    }} />
  </>;
}
