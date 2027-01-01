import { ArrowUpRight, Expand, Layers, Trash2, X } from 'lucide-react';
import { GRAPH_SOURCE_TRUST_LABELS } from '../../lib/studio-api';
import { formatRelativeTime, formatScopeKey, formatVisibility } from '../../lib/humanize';
import { cn } from '../../lib/utils';
import type { MemoryActions } from './MemoryActions';
import { scopedMediaUrl, type MemorySelection } from './use-memory-selection';
import { formatTime, KIND_META, relationLabel, speakerLabel, type StarNode } from './star-model';

interface GraphDrawerProps {
  scopeKey: string;
  selection: MemorySelection;
  actions: MemoryActions;
  selectedNode: StarNode;
  nodeById: Map<string, StarNode>;
  selectedNeighbors: { targetId: string; relation: string; linkId: string }[];
  isStarmap: boolean;
  fullscreen: boolean;
  managementAvailable: boolean;
  distillAvailable: boolean;
  openPortrait: (uid: string) => void;
  flyToNode: (id: string, options: { select: boolean }) => boolean;
  onFocusApplied: () => void;
}

export function MemoryGraphDrawer({ scopeKey, selectedNode, selectedNeighbors, nodeById, actions, selection,
  isStarmap, fullscreen, managementAvailable, distillAvailable, flyToNode, openPortrait, onFocusApplied }: GraphDrawerProps) {
  const { handleRollback, handleForget, openEditor } = actions;
  const { setSelectedId, evidence, evidenceLoading, evidenceError, setLightboxUrl, imageCacheRef } = selection;
  const memberTarget = evidence?.atom.meta?.portrait === true ? evidence.atom.subjectKey?.match(/^user:([A-Za-z0-9_.@-]{1,128}):portrait\./)?.[1] : undefined;
  const selectedMediaSha = selectedNode?.mediaSha256 ?? evidence?.atom?.mediaSha256;
  const selectedMediaUrl = selectedMediaSha ? scopedMediaUrl(selectedMediaSha, selectedNode?.scopeKey ?? scopeKey) : '';
  const selectedMediaSrc = imageCacheRef.current.get(selectedMediaUrl)?.objectUrl ?? selectedMediaUrl;
  return (
    <aside
      className={cn(
        'absolute bottom-3 right-3 top-3 z-20 flex w-[min(22rem,calc(100%-1.5rem))] flex-col overflow-hidden rounded-[16px]',
        isStarmap ? 'starmap-drawer' : 'classic-drawer text-zinc-800 dark:text-zinc-100',
      )}
    >
      {/* 抽屉头部 */}
      <div className="flex items-center justify-between gap-2 border-b border-current/10 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              'shrink-0 rounded-md px-2 py-0.5 text-[12px] font-medium',
              isStarmap ? KIND_META[selectedNode.kind].badgeStarmap : KIND_META[selectedNode.kind].badgeClassic,
            )}
          >
            {isStarmap ? KIND_META[selectedNode.kind].starTitle : KIND_META[selectedNode.kind].label}
          </span>
          <span className="truncate font-mono text-[12px] opacity-55">#{selectedNode.seq}</span>
        </div>
        <button
          type="button"
          onClick={() => { onFocusApplied(); setSelectedId(undefined); }}
          aria-label="关闭详情抽屉"
          className="cursor-pointer rounded-lg p-1 opacity-70 transition-opacity hover:bg-current/10 hover:opacity-100"
        >
          <X className="size-4" />
        </button>
      </div>

      {/* 抽屉主体：高清原图 + 正文 + 关联飞跃 + 证据溯源 */}
      <div className="flex-1 space-y-4 overflow-y-auto p-4 text-[13px]">
        {/* 顶部高清原图预览（点击看大图） */}
        {selectedMediaSha && selectedMediaSrc && (
          <button
            type="button"
            onClick={() => setLightboxUrl(selectedMediaSrc)}
            className="group relative block w-full cursor-pointer overflow-hidden rounded-xl border border-current/10 bg-black/25"
            title="点击查看高清原图"
          >
            <img
              src={selectedMediaSrc}
              alt={selectedNode.fullLabel}
              className="max-h-52 w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
            />
            <span className="absolute bottom-2 right-2 inline-flex items-center gap-1 rounded-md bg-black/65 px-2 py-0.5 text-[12px] text-white backdrop-blur-sm">
              <Expand className="size-2.5" />
              查看大图
            </span>
          </button>
        )}

        {/* 记忆正文 */}
        <div className="space-y-1.5">
          <p className="text-[13px] font-medium leading-relaxed whitespace-pre-wrap break-words">
            {evidence?.atom.content || selectedNode.fullLabel}
          </p>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12px] opacity-65">
            {selectedNode.kind === 'utterance' && (
              <>
                <span
                  className={cn(
                    'rounded px-1.5 py-0.5 font-medium',
                    selectedNode.authorRole === 'bot'
                      ? 'bg-zinc-300/20 text-inherit'
                      : 'bg-teal-500/15 text-[#2dd4bf]',
                  )}
                >
                  {speakerLabel(selectedNode)}
                </span>
                <span>·</span>
              </>
            )}
            <span>{formatRelativeTime(selectedNode.createdAt)}</span>
            {evidence?.atom.temporal === 'plan' && <span>计划 · 未证实完成</span>}
            {evidence?.atom.temporal === 'past' && <span>过去的情况</span>}
            {evidence?.atom.basis === 'reported' && <span>转述或推断</span>}
            {selectedNode.expiresAt !== undefined && <span>· {selectedNode.expiresAt <= Date.now() ? "已过期" : "有效至"} {formatTime(selectedNode.expiresAt)}</span>}
            {selectedNode.rawKind === 'claim' && selectedNode.accessCount !== undefined && <span>· 访问 {selectedNode.accessCount} 次</span>}
            <span>·</span>
            <span>{formatVisibility(selectedNode.visibility)}</span>
            {selectedNode.subjectName && (
              <>
                <span>·</span>
                <span>对象：{selectedNode.subjectName}</span>
              </>
            )}
            {typeof evidence?.atom.confidence === 'number' && (
              <>
                <span>·</span>
                <span className="font-mono">置信 {Math.round(evidence.atom.confidence * 100)}%</span>
              </>
            )}
          </div>
        </div>

        {(selectedNode.episode || selectedNode.openLoop || selectedNode.sourceTrust) && (
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-[12px]">
            {selectedNode.episode && (
              <>
                <dt className="opacity-65">情景区间</dt>
                <dd>{formatTime(selectedNode.episode.validFrom)} 至 {formatTime(selectedNode.episode.validUntil)}</dd>
              </>
            )}
            {selectedNode.openLoop && (
              <>
                <dt className="opacity-65">承诺</dt>
                <dd>
                  {selectedNode.openLoop.status === 'resolved' ? '已结案' : '待闭环'} · 到期 {formatTime(selectedNode.openLoop.dueAt)}
                  {selectedNode.openLoop.resolvedAt !== undefined && ` · 结案 ${formatTime(selectedNode.openLoop.resolvedAt)}`}
                </dd>
              </>
            )}
            {selectedNode.sourceTrust && (
              <>
                <dt className="opacity-65">信源</dt>
                <dd>{GRAPH_SOURCE_TRUST_LABELS[selectedNode.sourceTrust]}</dd>
              </>
            )}
          </dl>
        )}

        {/* 关联节点一键飞跃跳转 */}
        {selectedNeighbors.length > 0 && (
          <div className="space-y-2 border-t border-current/10 pt-3">
            <div className="flex items-center justify-between text-[12px] font-medium opacity-75">
              <span>关联记忆（点击飞跃）</span>
              <span className="font-mono text-[12px]">{selectedNeighbors.length}</span>
            </div>
            <div className="space-y-1.5">
              {selectedNeighbors.slice(0, 10).map((edge) => {
                const target = nodeById.get(edge.targetId);
                if (!target) return null;
                return (
                  <button
                    key={`${edge.linkId}-${edge.targetId}`}
                    type="button"
                    onClick={() => flyToNode(target.id, { select: true })}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-[10px] border border-current/10 bg-current/[0.04] px-2.5 py-2 text-left transition-colors hover:border-[var(--coss-brand-border)] hover:bg-[var(--coss-brand-soft)]"
                  >
                    <span className={cn('size-2 shrink-0 rounded-full', KIND_META[target.kind].dotClass)} />
                    <span className="min-w-0 flex-1 truncate text-[12px] font-medium">{target.label}</span>
                    <span className="shrink-0 rounded bg-current/10 px-1.5 py-0.5 text-[11px] opacity-75">
                      {relationLabel(edge.relation)}
                    </span>
                    <ArrowUpRight className="size-3 shrink-0 opacity-60" />
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* 证据溯源 */}
        <div className="space-y-2 border-t border-current/10 pt-3">
          <div className="flex items-center gap-1.5 text-[12px] font-medium opacity-75">
            <Layers className="size-3.5" />
            <span>证据溯源与版本演进</span>
          </div>
          {evidenceError ? <p role="alert">{evidenceError}</p> : evidenceLoading ? (
            <div className="space-y-1.5">
              <div className="h-8 animate-pulse rounded-lg bg-current/10" />
              <div className="h-8 animate-pulse rounded-lg bg-current/10" />
            </div>
          ) : (
            <>
              {evidence?.evidence && evidence.evidence.length > 0 ? (
                <div className="space-y-1.5">
                  {evidence.evidence.map((ev) => (
                    <div
                      key={ev.linkId}
                      className="rounded-[10px] border border-current/10 bg-current/[0.03] px-2.5 py-2 text-[12px] leading-relaxed"
                    >
                      <div className="mb-0.5 flex items-center justify-between text-[12px] opacity-60">
                        <span>{relationLabel(ev.relation)}</span>
                        {nodeById.has(ev.atomId) && (
                          <button
                            type="button"
                            onClick={() => flyToNode(ev.atomId, { select: true })}
                            className="cursor-pointer text-[var(--coss-brand-fg)] hover:underline"
                          >
                            定位节点 →
                          </button>
                        )}
                      </div>
                      <p className="opacity-90">{ev.content}</p>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-[12px] opacity-55">暂无衍生证据记录</p>
              )}

              {!evidence?.atom.memberField && evidence?.supersedes && evidence.supersedes.length > 0 && (
                <div className="space-y-1.5 pt-1">
                  {evidence.supersedes.map((sup) => (
                    <div
                      key={sup.linkId}
                      className="flex items-center justify-between gap-2 rounded-[10px] border border-amber-400/30 bg-amber-500/10 px-2.5 py-2 text-[12px]"
                    >
                      <span className="truncate opacity-90">已被新版本更新替代</span>
                      {managementAvailable && <button
                        type="button"
                        onClick={() => handleRollback(sup.linkId, sup.mergeBatch ? sup.src : undefined)}
                        className="shrink-0 cursor-pointer rounded-md bg-amber-500/20 px-2 py-0.5 text-[12px] font-medium text-amber-300 hover:bg-amber-500/30"
                      >
                        {sup.mergeBatch ? '撤销整批合并' : '回滚此版本'}
                      </button>}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* 抽屉底部操作 */}
      <div className="flex items-center justify-between gap-2 border-t border-current/10 px-4 py-2.5 text-[12px]">
        <span className="truncate font-mono text-[12px] opacity-55" title={formatTime(selectedNode.createdAt)}>
          {formatScopeKey(scopeKey).label}
        </span>
        {distillAvailable && selectedNode.isActive && !selectedNode.entityAnchor && selectedNode.rawKind === 'claim' && evidence
          && (memberTarget || (!evidence.atom.memberField && evidence.atom.meta?.portrait !== true)) && (
          <button type="button" className="shrink-0 underline" onClick={() => {
            if (!memberTarget) return openEditor(evidence.atom);
            if (fullscreen) void document.exitFullscreen().catch(() => {});
            openPortrait(memberTarget);
          }}>{memberTarget ? '编辑画像' : '修正'}</button>
        )}
        {managementAvailable && selectedNode.isActive && selectedNode.rawKind === 'claim' && evidence && !evidence.atom.memberField && (
          <button
            type="button"
            onClick={() => handleForget(selectedNode.id, selectedNode.seq)}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-red-400/30 px-2.5 py-1 text-[12px] text-red-400 transition-colors hover:bg-red-500/15"
          >
            <Trash2 className="size-3" />
            归档
          </button>
        )}
      </div>
    </aside>
  );
}
