import * as React from 'react';
import { ArrowLeft, Check, FileText, X } from 'lucide-react';
import { Badge, Button } from '../../components/ui/coss';
import type { StudioMemoryReview } from '../../lib/studio-api';

export const STATUS_LABELS = { pending: '待审核', approved: '已批准', rejected: '已驳回', stale: '已失效' };
export type ReviewStatus = keyof typeof STATUS_LABELS;
export const KIND_LABELS = { core_block_proposal: '画像草稿', trust_conflict: '信源冲突', cross_subject_merge: '跨主题合并' };
const profileFields = new Map([
  ['profile:summary', '画像摘要'], ['profile:boundaries', '偏好与边界'], ['procedural:rules', '交互规则'],
]);

export function reviewTitle(item: StudioMemoryReview) {
  return item.kind === 'core_block_proposal' ? profileFields.get(item.blockKey ?? '') ?? '画像草稿' : KIND_LABELS[item.kind];
}

export function reviewTime(time?: number | null) {
  if (time == null || !Number.isFinite(new Date(time).getTime())) return '时间未知';
  return new Date(time).toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export function filterReviews(rows: StudioMemoryReview[], kind: StudioMemoryReview['kind'] | '', search: string) {
  const term = search.trim().toLowerCase();
  return rows.filter(row => (!kind || row.kind === kind) && (!term || [reviewTitle(row), KIND_LABELS[row.kind], row.content,
    ...row.previous.map(p => p.content), ...row.evidence.map(p => p.content), ...row.proposedEvidence.map(p => p.content),
  ].some(text => text.toLowerCase().includes(term))));
}

interface ReviewDetailProps {
  item: StudioMemoryReview;
  writable: boolean;
  busy: boolean;
  partition: string;
  onBack: () => void;
  onResolve: (id: string, action: 'approve' | 'reject') => void;
}

function ReviewSources({ label, rows }: { label: string; rows: StudioMemoryReview['evidence'] }) {
  if (!rows.length) return null;
  return <details className="review-sources" open={rows.length <= 3}>
    <summary>{label} · {rows.length} 条</summary>
    {rows.map((source, index) => <blockquote key={source.id}>
      <div><FileText size={13} /> 原话 {index + 1} · {reviewTime(source.createdAt)}</div>
      <p>{source.content}</p>
    </blockquote>)}
  </details>;
}

export function ReviewDetail({ item, writable, busy, partition, onBack, onResolve }: ReviewDetailProps) {
  const [decision, setDecision] = React.useState<'approve' | 'reject'>();
  const pending = item.status === 'pending';
  const profile = item.kind === 'core_block_proposal';
  const consequence = profile ? `更新「${reviewTitle(item)}」，之后可用于当前分区的对话。`
    : item.independentAddition ? '新增一条独立记忆，保留原有事实。' : '写入新记忆，标为「拟替换」的旧事实将退出生效清单。';
  return <article className="memory-review-detail">
    <header>
      <Button className="review-back" variant="ghost" size="xs" disabled={busy} onClick={() => { setDecision(undefined); onBack(); }}><ArrowLeft size={14} />返回列表</Button>
      <h3>{reviewTitle(item)}</h3>
      {profile && <span className="text-xs text-[var(--coss-muted)]">画像草稿</span>}
      {item.status && <Badge variant={pending ? 'secondary' : 'outline'}>{STATUS_LABELS[item.status]}</Badge>}
    </header>
    <p className="review-row-meta">提交于 {reviewTime(item.createdAt)}{item.resolvedAt != null && ` · 处理于 ${reviewTime(item.resolvedAt)}`}</p>
    <div className="review-compare">
      <div>
        <strong>{profile ? '当前画像内容' : '原有记忆'}</strong>
        {!item.previous.length && <p className="text-[var(--coss-muted)]">{profile ? '暂无可见内容' : '暂无可对照的记忆'}</p>}
        {item.previous.map(source => <p key={source.id}>
          {!profile && <span className="review-intent">{source.willReplace ? (pending ? '拟替换' : '原拟替换') : (pending ? '拟保留' : '原拟保留')}</span>}
          {source.content || '（内容为空）'}
        </p>)}
      </div>
      <div>
        <strong>{pending ? (item.independentAddition ? '拟新增独立记忆' : '拟写入') : '提案内容'}</strong>
        <p>{item.content || '（内容为空）'}</p>
      </div>
    </div>
    {!pending && profile && <p className="review-row-meta">「当前画像内容」取自本次查询，并非当时的版本快照。</p>}
    <ReviewSources label={profile ? '画像依据' : '原有证据'} rows={item.evidence} />
    <ReviewSources label="提案证据" rows={item.proposedEvidence} />
    {!item.evidence.length && !item.proposedEvidence.length && <p className="review-row-meta">这条提案没有可查看的原话证据。</p>}
    {pending ? <footer className="review-decision">
      {decision ? <>
        <p>{partition} · {decision === 'approve' ? `批准后${consequence}` : '驳回后不写入本次提案，原有记忆不变。'}</p>
        <Button variant="outline" disabled={busy} onClick={() => setDecision(undefined)}>取消</Button>
        <Button variant={decision === 'approve' ? 'brand' : 'destructive'} loading={busy} disabled={decision === 'approve' && !writable}
          onClick={() => onResolve(item.id, decision)}>{decision === 'approve' ? '确认批准' : '确认驳回'}</Button>
      </> : <>
        <p>{writable ? `批准后${consequence}` : '当前未启用学习，只能驳回提案。'}</p>
        <Button variant="outline" disabled={busy} onClick={() => setDecision('reject')}><X size={14} />驳回</Button>
        {writable && <Button variant="brand" disabled={busy || !item.content.trim()} onClick={() => setDecision('approve')}><Check size={14} />批准</Button>}
      </>}
    </footer> : item.status === 'stale' && <p className="review-row-meta">审核依据或目标已发生变化，此提案无法再批准。</p>}
  </article>;
}
