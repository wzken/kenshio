import * as React from 'react';
import { X } from 'lucide-react';
import { Button, Modal } from '../../components/ui/coss';
import { createClaim, distillScope, fetchMembers, forgetClaim, revokeMember, rollbackSupersede, rollbackSupersedeBatch,
  type StudioEvidence, type StudioGraphClaimMetadata, type StudioMember } from '../../lib/studio-api';
import { defaultClaimVisibility, type ClaimVisibility } from '../../lib/claim-visibility';
import { friendlyError } from '../../lib/ui-errors';
import { emitToast as showToast } from '../../lib/use-toast';

interface ConfirmState {
  title: string;
  message: string;
  confirmText: string;
  danger: boolean;
  run: () => Promise<void> | void;
}


export type MemoryActions = ReturnType<typeof useMemoryActions>;

/** Dialog callbacks are owned by a single scope. Never carry a pending edit to a different account. */
export function useMemoryActions(scopeKey: string, distillAvailable: boolean, managementAvailable: boolean,
  reload: number, refresh: () => void, onSelect: (id?: string) => void) {
  const [members, setMembers] = React.useState<StudioMember[]>([]);
  const [membersOpen, setMembersOpen] = React.useState(false);
  const [claimOpen, setClaimOpen] = React.useState(false);
  const [correction, setCorrection] = React.useState<StudioEvidence['atom']>();
  const [claimDraft, setClaimDraft] = React.useState<{
    content: string;
    subjectKey: string;
    visibility: ClaimVisibility;
    temporal?: StudioGraphClaimMetadata['temporal'];
  }>(() => ({ content: '', subjectKey: '', visibility: defaultClaimVisibility(scopeKey) }));
  const [claiming, setClaiming] = React.useState(false);
  const [distilling, setDistilling] = React.useState(false);
  const [lastForget, setLastForget] = React.useState<{ atomId: string; linkId: string } | null>(null);
  const [confirmState, setConfirmState] = React.useState<ConfirmState | null>(null);
  const [confirming, setConfirming] = React.useState(false);
  const active = React.useRef(false);
  React.useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  // 拉取群成员别名（弹窗展开时）
  React.useEffect(() => {
    if (!membersOpen || !scopeKey) return;
    let cancelled = false;
    fetchMembers(scopeKey)
      .then((next) => {
        if (!cancelled) setMembers(next);
      })
      .catch((err: unknown) => {
        if (!cancelled) showToast(`${friendlyError(err)} 请稍后重试或刷新页面。`, 'error');
      });
    return () => {
      cancelled = true;
    };
  }, [membersOpen, scopeKey, reload, showToast]);

  // 业务操作：手动录入记忆、触发整理、回滚版本、遗忘记忆、收权成员
  const openEditor = (target?: StudioEvidence['atom']) => {
    if (!distillAvailable || (target && (target.kind !== 'claim' || target.memberField || target.meta?.portrait === true))) return;
    setCorrection(target);
    setClaimDraft({ content: target?.content ?? '', subjectKey: '', visibility: defaultClaimVisibility(scopeKey), temporal: target?.temporal });
    setClaimOpen(true);
  };
  const handleCreateClaim = async () => {
    if (!distillAvailable || claiming || !claimDraft.content.trim() || claimDraft.content.length > 4000
      || (correction?.content.trim() === claimDraft.content.trim() && correction.temporal === claimDraft.temporal)) return;
    setClaiming(true);
    try {
      const res = await createClaim({
        scopeKey,
        content: claimDraft.content.trim(),
        temporal: claimDraft.temporal,
        ...(correction ? { supersedeAtomId: correction.id } : {
          subjectKey: claimDraft.subjectKey.trim() || undefined, visibility: claimDraft.visibility,
        }),
      });
      if (!active.current) return;
      setClaimOpen(false);
      setClaimDraft({ content: '', subjectKey: '', visibility: defaultClaimVisibility(scopeKey) });
      showToast(correction ? '已追加新版本，原记忆保留在历史中' : '已录入长期记忆', 'success');
      refresh();
      onSelect(res.atom.id);
    } catch (err) {
      showToast(`${friendlyError(err)} 请检查内容后重试。`, 'error');
    } finally {
      setClaiming(false);
    }
  };

  const handleDistill = async () => {
    if (!distillAvailable || distilling) return;
    setDistilling(true);
    try {
      const res = await distillScope(scopeKey);
      showToast(res.message || (res.ok ? '记忆整理已完成' : '本次没有完成整理'), res.ok ? 'success' : 'info');
      refresh();
    } catch (err) {
      showToast(`${friendlyError(err)} 请稍后重试或检查模型路由。`, 'error');
    } finally {
      setDistilling(false);
    }
  };

  const confirmDistill = () => setConfirmState({
    title: '整理当前空间的记忆？', message: '将调用蒸馏模型处理待整理的消息，可能新增或更替长期事实，并消耗模型预算。',
    confirmText: '开始整理', danger: false, run: handleDistill,
  });

  const handleRollback = (linkId: string, mergedAtomId?: string) => {
    if (!managementAvailable) return;
    setConfirmState({
      title: mergedAtomId ? '撤销整个合并批次？' : '撤销这次记忆更新？',
      message: mergedAtomId ? '撤销合并后将恢复这一批次的旧记忆。' : '撤销后将恢复上一版本的记忆为当前生效状态，历史留痕仍完整保留。',
      confirmText: '确认撤销',
      danger: false,
      run: async () => {
        try {
          if (mergedAtomId) await rollbackSupersedeBatch(mergedAtomId, scopeKey);
          else await rollbackSupersede(linkId, scopeKey);
          showToast('已撤销该次记忆更新', 'success');
          setLastForget(null);
          refresh();
        } catch (err) {
          showToast(`${friendlyError(err)} 请刷新页面后重试。`, 'error');
        }
      },
    });
  };

  const handleForget = (atomId: string, seq: number) => {
    if (!managementAvailable) return;
    setConfirmState({
      title: `归档记忆 #${seq}？`,
      message: '归档会让这条记忆停止参与召回，保留原文和版本记录。可通过撤销遗忘恢复。',
      confirmText: '确认归档',
      danger: true,
      run: async () => {
        try {
          const res = await forgetClaim(atomId, scopeKey, '用户手动遗忘');
          setLastForget({ atomId, linkId: res.linkId });
          onSelect();
          showToast('已遗忘该条记忆（可点击顶部撤销按钮恢复）', 'info');
          refresh();
        } catch (err) {
          showToast(`${friendlyError(err)} 请稍后重试。`, 'error');
        }
      },
    });
  };

  const handleRevokeMember = (member: StudioMember) => {
    setConfirmState({
      title: `移除成员「${member.alias || member.uid}」别名？`,
      message: '撤销此成员凭群成员记录从私聊召回本群共享信息的授权。不会删除画像或聊天原话，新的有效成员事件可重新建立授权。',
      confirmText: '确认移除',
      danger: true,
      run: async () => {
        try {
          await revokeMember(scopeKey, member.uid);
          setMembers((prev) => prev.filter((item) => item.uid !== member.uid));
          showToast('已收回该成员别名记录', 'success');
          refresh();
        } catch (err) {
          showToast(`${friendlyError(err)} 请稍后重试。`, 'error');
        }
      },
    });
  };


  const dialogs = <>
      {/* 手动录入记忆弹窗 */}
      <Modal
        open={claimOpen}
        onClose={() => !claiming && setClaimOpen(false)}
        preventClose={claiming}
        size="sm"
        className="[overflow-wrap:anywhere]"
        title={correction ? `修正记忆 #${correction.seq}` : '录入长期记忆'}
        description={`共享分区 · ${scopeKey}`}
        footer={
          <>
            <Button variant="outline" size="sm" disabled={claiming} onClick={() => setClaimOpen(false)}>
              取消
            </Button>
            <Button
              variant="brand"
              size="sm"
              loading={claiming}
              disabled={!claimDraft.content.trim() || claimDraft.content.length > 4000 || (correction?.content.trim() === claimDraft.content.trim() && correction.temporal === claimDraft.temporal)}
              onClick={() => void handleCreateClaim()}
            >
              {correction ? '确认修正' : '确认录入'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          {correction && <div className="text-xs">
            <p>追加新版本，沿用原主题、可见范围和有效期。旧版停止生效，原文与来源保留在历史中。</p>
            <blockquote className="mt-2 max-h-28 overflow-auto whitespace-pre-wrap break-words border-l-2 pl-2 opacity-75">{correction.content}</blockquote>
          </div>}
          <div className="space-y-1">
            <label className="text-[13px] font-medium text-zinc-700 dark:text-zinc-300">记忆正文</label>
            <textarea
              rows={3}
              aria-label="记忆正文"
              maxLength={4000}
              required
              value={claimDraft.content}
              onChange={(e) => setClaimDraft((d) => ({ ...d, content: e.target.value }))}
              placeholder="例如：阿明周末喜欢去海边拍日落，最常带胶片相机"
              className="w-full rounded-[10px] border border-[var(--coss-border-strong)] bg-transparent p-2.5 text-[13px] outline-none focus:border-[var(--coss-brand)]"
            />
          </div>
          <label className="block space-y-1 text-[13px] font-medium">时间性质
            <select aria-label="时间性质" className="block h-9 w-full rounded-lg border border-[var(--coss-border-strong)] bg-[var(--coss-surface)] px-2"
              value={claimDraft.temporal ?? ''} onChange={event => setClaimDraft({ ...claimDraft, temporal: (event.target.value || undefined) as StudioGraphClaimMetadata['temporal'] })}>
              <option value="">根据表述识别</option><option value="current" disabled={!!correction?.temporal && correction.temporal !== 'current'}>一般陈述</option>
              <option value="plan" disabled={!!correction?.temporal && correction.temporal !== 'plan'}>计划或意向</option>
              <option value="past" disabled={!!correction?.temporal && correction.temporal !== 'past'}>过去的情况</option>
            </select>
          </label>
          <p className="text-xs text-[var(--coss-muted)]">计划到期不代表已完成。{correction ? '修正时需保持时间性质一致，其他情况请单独录入。' : '明确的计划、历史措辞优先于一般陈述。'}</p>
          {!correction && <div className="grid gap-2.5 sm:grid-cols-2">
            <div className="space-y-1">
              <label className="text-[13px] font-medium text-zinc-700 dark:text-zinc-300">关联主题（可选）</label>
              <input
                type="text"
                aria-label="关联主题"
                value={claimDraft.subjectKey}
                onChange={(e) => setClaimDraft((d) => ({ ...d, subjectKey: e.target.value }))}
                placeholder="例如：阿明 / 摄影"
                className="h-8 w-full rounded-[10px] border border-[var(--coss-border-strong)] bg-transparent px-2.5 text-[13px] outline-none focus:border-[var(--coss-brand)]"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[13px] font-medium text-zinc-700 dark:text-zinc-300">可见范围</label>
              <select
                aria-label="可见范围"
                value={claimDraft.visibility}
                onChange={(e) => setClaimDraft((d) => ({ ...d, visibility: e.target.value as ClaimVisibility }))}
                className="h-8 w-full rounded-[10px] border border-black/[0.1] bg-white px-2 text-[13px] outline-none dark:border-white/[0.12] dark:bg-[#14161a]"
              >
                {defaultClaimVisibility(scopeKey) === 'private'
                  ? <option value="private">仅当前私聊可见</option>
                  : <option value="group_shared">当前群共享</option>}
                <option value="public">公开记忆</option>
              </select>
            </div>
          </div>}
          {!correction && claimDraft.visibility === 'public' && <p className="text-xs text-amber-600">公开记忆可能在其他对话空间被召回，请勿写入私密信息。</p>}
        </div>
      </Modal>

      {/* 群成员别名管理弹窗 */}
      <Modal
        open={membersOpen}
        onClose={() => setMembersOpen(false)}
        size="sm"
        title="本群成员授权与别名"
        description="记录用于识别群内别名和私聊跨群召回授权，不是实时成员名单。移除不会清空画像或原话。"
      >
        {members.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-zinc-400">暂无已记录的群成员别名</p>
        ) : (
          <div className="max-h-72 divide-y divide-black/[0.06] overflow-y-auto dark:divide-white/[0.06]">
            {members.map((m) => (
              <div key={m.uid} className="flex items-center justify-between gap-2 py-2.5 text-[13px]">
                <div className="min-w-0">
                  <div className="truncate font-medium text-zinc-900 dark:text-zinc-100">{m.alias || m.uid}</div>
                  <div className="truncate font-mono text-[12px] text-zinc-400">{m.uid}</div>
                </div>
                <Button variant="ghost" size="xs" onClick={() => handleRevokeMember(m)}>
                  移除
                </Button>
              </div>
            ))}
          </div>
        )}
      </Modal>

      {/* 通用二次确认弹窗 */}
      <Modal
        open={Boolean(confirmState)}
        onClose={() => !confirming && setConfirmState(null)}
        preventClose={confirming}
        size="sm"
        title={confirmState?.title}
        description={confirmState?.message}
        footer={
          <>
            <Button variant="outline" size="sm" disabled={confirming} onClick={() => setConfirmState(null)}>
              取消
            </Button>
            <Button
              variant={confirmState?.danger ? 'destructive' : 'brand'}
              loading={confirming}
              size="sm"
              onClick={async () => {
                if (!confirmState || confirming) return;
                setConfirming(true);
                try { await confirmState.run(); }
                finally { setConfirming(false); setConfirmState(null); }
              }}
            >
              {confirmState?.confirmText ?? '确认'}
            </Button>
          </>
        }
      >
        <p className="break-all text-[13px] text-zinc-500 dark:text-zinc-400">对话空间：{scopeKey}</p>
      </Modal>
  </>;
  return { dialogs, modalOpen: !!(claimOpen || confirmState || membersOpen), lastForget, distilling,
    openEditor, confirmDistill, handleForget, handleRollback, setMembersOpen };
}

export function MemoryLightbox({ lightboxUrl, setLightboxUrl }: { lightboxUrl: string | null; setLightboxUrl: (url: null) => void }) {
  return <>
      {/* 原图大图灯箱 */}
      {lightboxUrl && (
        <div
          className="fixed inset-0 z-[75] flex items-center justify-center bg-black/82 p-5 backdrop-blur-sm"
          onClick={() => setLightboxUrl(null)}
        >
          <button
            type="button"
            aria-label="关闭原图预览"
            onClick={() => setLightboxUrl(null)}
            className="absolute right-5 top-5 cursor-pointer rounded-full bg-white/15 p-2 text-white hover:bg-white/25"
          >
            <X className="size-5" />
          </button>
          <img
            src={lightboxUrl}
            alt="记忆原图"
            onClick={(e) => e.stopPropagation()}
            className="max-h-[88vh] max-w-[92vw] rounded-2xl object-contain shadow-2xl"
          />
        </div>
      )}

  </>;
}
