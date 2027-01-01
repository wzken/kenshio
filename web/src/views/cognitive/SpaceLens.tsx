import * as React from 'react';
import { BookOpen, BookUser, ClipboardCheck, Compass, List, MessageCircle, Plus, ShieldCheck, Undo2, Users, Wand2 } from 'lucide-react';
import { parseScopeKey } from '../../../../src/ledger/scope-key';
import { Button } from '../../components/ui/coss';
import { ScopeField } from '../../components/ScopeField';
import type { ScopeSelection } from '../../lib/use-scope-selection';
import { memoryToolEnabled, type MemoryTool } from '../../navigation';
import { MemoryOverview } from './MemoryOverview';
import { MemoryWorkbench } from './MemoryWorkbench';
import { ProfilePicker } from './ProfilePicker';
import { MemoryLightbox, useMemoryActions } from './MemoryActions';
import { useMemorySelection } from './use-memory-selection';
import { MemoryToolView, type BrowserTool } from './MemoryToolView';
import type { MemoryQuery } from './MemoryQuery';
import './space-lens.css';

const MemoryGraph = React.lazy(() => import('./MemoryGraph').then(m => ({ default: m.MemoryGraph })));
const MemoryReviews = React.lazy(() => import('./MemoryReviews').then(m => ({ default: m.MemoryReviews })));
const MemoryPortraits = React.lazy(() => import('./MemoryPortraits').then(m => ({ default: m.MemoryPortraits })));
const ProfileEditor = React.lazy(() => import('./ProfileEditor').then(m => ({ default: m.ProfileEditor })));
const MemoryGuide = React.lazy(() => import('./MemoryGuide').then(m => ({ default: m.MemoryGuide })));

export type OutsideMemory = 'wm' | 'flow' | 'memory' | 'webchat' | 'chat' | 'models';
interface SpaceProps {
  theme: 'light' | 'dark';
  tool?: MemoryTool;
  onToolChange: (tool?: MemoryTool) => void;
  onNavigate: (id: OutsideMemory) => void;
  onBackup?: () => void;
  onSaved?: () => void;
  onOpenAtom: (id: string) => void;
  proactiveAvailable: boolean;
  webchatAvailable: boolean;
  recallAvailable: boolean;
  scope: ScopeSelection;
  focusAtomId?: string;
  onFocusApplied: () => void;
  distillAvailable: boolean;
  managementAvailable: boolean;
}

const loading = <p role="status" className="memory-empty">正在载入工具…</p>;

export function SpaceLens(props: SpaceProps) {
  const { scope, managementAvailable, distillAvailable, proactiveAvailable, onToolChange } = props;
  const [choosing, setChoosing] = React.useState<'portrait' | 'conversation'>();
  const [openSeq, nextOpen] = React.useReducer(n => n + 1, 0);
  const [retentionFocus, setRetentionFocus] = React.useState<{ key: string; seq: number }>();
  const parsed = parseScopeKey(scope.scopeKey);
  const scopeKey = parsed && parsed.network !== 'persona' ? scope.scopeKey : '';
  const writable = managementAvailable && distillAvailable;
  const tool = props.tool && memoryToolEnabled(props.tool, managementAvailable, proactiveAvailable) ? props.tool : undefined;
  const choose = () => setChoosing('conversation');
  const guide = (id: MemoryTool | OutsideMemory) => {
    if (id === 'wm' || id === 'flow' || id === 'memory' || id === 'webchat' || id === 'chat' || id === 'models') props.onNavigate(id);
    else if (memoryToolEnabled(id, managementAvailable, proactiveAvailable)) onToolChange(id);
  };
  React.useEffect(() => {
    setRetentionFocus(focus => tool === 'retention' && focus?.key === scopeKey ? focus : undefined);
    setChoosing(undefined);
  }, [tool, scopeKey]);
  const session = JSON.stringify([scopeKey, managementAvailable, writable, openSeq]);
  return <div className="memory-space">
    <div className="memory-scope">
      <h2><MessageCircle size={16} />对话空间</h2>
      <ScopeField compact scopes={scope.scopes} value={scope.scopeKey} onChange={scope.setScopeKey}
        loading={scope.loading} error={scope.error} manual={scope.manual} onManualChange={scope.setManual} onReload={scope.reload} />
      {managementAvailable && <Button variant="outline" size="sm" onClick={choose}><BookUser size={14} />按账号选择</Button>}
      {scopeKey && <div className="memory-access">
        <strong><ShieldCheck size={14} />{writable ? '允许长期学习' : managementAvailable ? '长期学习已关闭' : '仅浏览记忆'}</strong>
        <p>{scopeKey} · 不含独立人格记忆</p>
      </div>}
    </div>
    {managementAvailable && choosing && <ProfilePicker conversation={choosing === 'conversation'} close={() => setChoosing(undefined)} choose={key => {
      props.onFocusApplied(); scope.setScopeKey(key); scope.setManual(false); nextOpen(); setChoosing(undefined);
      if (choosing === 'portrait') onToolChange('portraits');
    }} />}
    {!tool && managementAvailable && <React.Suspense fallback={loading}>
      <MemoryGuide key={session} scopeKey={scopeKey} writable={writable} choose={choose} onNavigate={guide}
        onSaved={props.onSaved} webchatAvailable={props.webchatAvailable} />
    </React.Suspense>}
    {tool && tool !== 'portraits' && tool !== 'list' && tool !== 'graph' && tool !== 'reviews' ? <>
      {(tool === 'connection' || tool === 'care' || tool === 'proactive') && <div className="memory-section-links" role="group" aria-label="互动与陪伴">
        {managementAvailable && <Button size="sm" variant={tool === 'connection' ? 'secondary' : 'ghost'} aria-pressed={tool === 'connection'} onClick={() => onToolChange('connection')}>关系与经历</Button>}
        {managementAvailable && <Button size="sm" variant={tool === 'care' ? 'secondary' : 'ghost'} aria-pressed={tool === 'care'} onClick={() => onToolChange('care')}>关心安排</Button>}
        {proactiveAvailable && <Button size="sm" variant={tool === 'proactive' ? 'secondary' : 'ghost'} aria-pressed={tool === 'proactive'} onClick={() => onToolChange('proactive')}>主动回复策略</Button>}
      </div>}
      <React.Suspense fallback={loading}>
        <MemoryToolView key={`${session}:${tool}`} tool={tool} scopeKey={scopeKey} writable={writable} recallAvailable={props.recallAvailable}
          proactiveAvailable={proactiveAvailable} onBackup={props.onBackup} choose={choose} onJump={props.onOpenAtom} navigate={onToolChange}
          initialSeq={retentionFocus?.key === scopeKey ? retentionFocus.seq : undefined}
          onRetention={seq => { setRetentionFocus({ key: scopeKey, seq }); onToolChange('retention'); }} onRefresh={scope.reload} />
      </React.Suspense>
    </> : scopeKey ? <ScopedSpace key={session} {...props} tool={tool} distillAvailable={writable} />
      : scope.loading ? <p role="status" className="memory-empty">正在加载对话空间…</p>
        : <section className="memory-start" aria-label="选择记忆范围">
          <div>
            <BookOpen size={24} />
            <h3>{scope.scopeKey ? '请检查对话空间标识' : tool === 'portraits' ? '想为谁设置画像？' : '选择要查看的对话空间'}</h3>
            <p>{scope.manual ? '按「平台:类型:目标」输入完整标识。群聊使用 group，私聊使用 private，目标填写实际群号或会话 ID。'
              : writable ? '从上方选择已有会话，或按账号查找。没有聊天记录也能填写称呼和偏好。' : '从上方选择已有会话，或手填完整会话标识。当前仅可浏览。'}</p>
            <div className="flex flex-wrap gap-2">
              {managementAvailable && <Button size="sm" variant="brand" onClick={() => setChoosing('portrait')}><BookUser size={14} />按账号找画像</Button>}
              <Button size="sm" variant="outline" onClick={() => scope.setManual(!scope.manual)}>{scope.manual ? '从列表选择' : '手填空间标识'}</Button>
              <Button size="sm" variant="ghost" onClick={scope.reload}>刷新空间列表</Button>
            </div>
          </div>
          <ul>
            {managementAvailable && <li><BookUser size={17} /><div><strong>人物画像</strong><p>记录稳定的习惯、称呼和回复偏好。</p></div></li>}
            <li><List size={17} /><div><strong>记忆清单</strong><p>查找事实、原话和版本，或在星图核对依据。</p></div></li>
            <li><ShieldCheck size={17} /><div><strong>按空间隔离</strong><p>只显示当前会话的共享记忆，不含独立人格记忆。</p></div></li>
          </ul>
        </section>}
  </div>;
}

/** All transient member ids, filters and actions belong to this account and permission generation. */
function ScopedSpace({ scope, theme, tool, distillAvailable, managementAvailable, focusAtomId, onFocusApplied,
  onToolChange, onOpenAtom }: Omit<SpaceProps, 'tool'> & { tool?: BrowserTool }) {
  const { scopeKey } = scope;
  const [reload, refresh] = React.useReducer(n => n + 1, 0);
  const [browse, setBrowse] = React.useState<{ filter?: Partial<MemoryQuery>; key: number }>({ key: 0 });
  const [portraitUid, setPortraitUid] = React.useState<string>();
  const [profileReview, setProfileReview] = React.useState(false);
  const isGroup = parseScopeKey(scopeKey)?.chatType === 'group';
  const showList = tool === 'list' || tool === 'graph' || tool === 'reviews';
  const selection = useMemorySelection(tool === 'list' || tool === 'graph' ? scopeKey : '', reload);
  const { setSelectedId, setLightboxUrl } = selection;
  const actions = useMemoryActions(scopeKey, distillAvailable, managementAvailable, reload, refresh, id => {
    setSelectedId(undefined);
    if (tool === 'graph' && id) onOpenAtom(id);
  });
  const { lastForget, handleRollback, openEditor, setMembersOpen, confirmDistill, distilling, handleForget } = actions;
  React.useEffect(() => {
    if (tool !== 'portraits') setPortraitUid(undefined);
    if (tool !== 'reviews') setProfileReview(false);
    setSelectedId(undefined); setLightboxUrl(null);
  }, [tool, setSelectedId, setLightboxUrl]);
  const openPortrait = (uid: string) => {
    setPortraitUid(isGroup ? uid : undefined);
    onToolChange('portraits');
  };
  return <div className="memory-content">
    <div className="memory-toolbar">
      {showList ? <div role="group" aria-label="记忆视图" className="memory-switch">
        <button type="button" aria-pressed={tool === 'list'} onClick={() => onToolChange('list')}><List size={15} />清单</button>
        <button type="button" aria-pressed={tool === 'graph'} onClick={() => onToolChange('graph')}><Compass size={15} />星图</button>
        {managementAvailable && <button type="button" aria-pressed={tool === 'reviews'} onClick={() => onToolChange('reviews')}><ClipboardCheck size={15} />记忆审核</button>}
      </div> : tool === 'portraits' ? <div className="memory-section-links">
        <strong className="px-2 text-sm">人物画像</strong>
        <Button size="sm" variant="ghost" onClick={() => onToolChange('connection')}>关系与经历</Button>
      </div> : <h3 className="text-sm font-semibold">记忆概览</h3>}
      <div className="flex flex-wrap items-center gap-1.5">
        {lastForget && <Button variant="outline" size="xs" onClick={() => handleRollback(lastForget.linkId)}><Undo2 size={14} />撤销遗忘</Button>}
        {tool === 'portraits' && isGroup && <Button variant="outline" size="sm" onClick={() => setMembersOpen(true)}><Users size={14} />成员授权</Button>}
        {(!tool || tool === 'list') && distillAvailable && <>
          <Button variant="outline" size="sm" loading={distilling} onClick={confirmDistill}><Wand2 size={14} />整理记忆</Button>
          <Button variant="brand" size="sm" onClick={() => openEditor()}><Plus size={14} />录入记忆</Button>
        </>}
        {!tool && managementAvailable && <Button variant="outline" size="sm" onClick={() => onToolChange('reviews')}><ClipboardCheck size={14} />记忆审核</Button>}
      </div>
    </div>
    {!tool && <MemoryOverview scopeKey={scopeKey} revision={reload} health={null}
      managementAvailable={managementAvailable} onJump={onOpenAtom} onRefresh={refresh} onOpen={onToolChange}
      onBrowse={filter => { setBrowse(prev => ({ filter, key: prev.key + 1 })); onToolChange('list'); }} />}
    <React.Suspense fallback={loading}>
      {tool === 'portraits' && <MemoryPortraits scopeKey={scopeKey} revision={reload}
        onRefresh={refresh} onJump={onOpenAtom} initialUid={portraitUid}
        onReviews={() => { setProfileReview(true); onToolChange('reviews'); }}
        renderEditor={target => <ProfileEditor {...target} scopeKey={scopeKey} revision={reload}
          writable={distillAvailable} onRefresh={() => { refresh(); scope.reload(); }} onJump={onOpenAtom} />} />}
      {tool === 'reviews' && <MemoryReviews active scopeKey={scopeKey} onApproved={refresh}
        revision={reload} initialKind={profileReview ? 'core_block_proposal' : undefined} writable={distillAvailable} />}
      {tool === 'graph' && <MemoryGraph theme={theme} scopeKey={scopeKey} focusAtomId={focusAtomId} onFocusApplied={onFocusApplied}
        managementAvailable={managementAvailable} distillAvailable={distillAvailable} selection={selection} actions={actions}
        reload={reload} refresh={refresh} openPortrait={openPortrait} />}
    </React.Suspense>
    <MemoryWorkbench key={browse.key} initialFilter={browse.filter} active={tool === 'list'} scopeKey={scopeKey} revision={reload}
      onPortrait={managementAvailable ? openPortrait : undefined}
      health={selection.health} selectedId={selection.selectedId} evidence={selection.evidence} error={selection.evidenceError}
      mediaSrc={selection.mediaSrc} onPreview={setLightboxUrl} onSelect={setSelectedId} onRefresh={refresh}
      onCreate={distillAvailable ? () => openEditor() : undefined} onCorrect={distillAvailable ? openEditor : undefined}
      onArchive={managementAvailable ? handleForget : undefined} onRollback={managementAvailable ? handleRollback : undefined}
      onJump={onOpenAtom} />
    {tool === 'list' && <MemoryLightbox lightboxUrl={selection.lightboxUrl} setLightboxUrl={setLightboxUrl} />}
    {actions.dialogs}
  </div>;
}
