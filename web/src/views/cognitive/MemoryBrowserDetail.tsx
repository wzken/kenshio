import * as React from 'react';
import { ArrowUpRight, Check, Copy, Download, Quote, UserRound } from 'lucide-react';
import { Button, Modal } from '../../components/ui/coss';
import { GRAPH_SOURCE_TRUST_LABELS, type StudioGraphNode } from '../../lib/studio-api';
import { formatVisibility } from '../../lib/humanize';
import { activeClaim, memoryKindLabel, memoryStatus, summarizePage } from './MemoryQuery';
import type { WorkbenchProps } from './MemoryWorkbench';

const time = (value: number) => new Date(value).toLocaleString('zh-CN', { hour12: false });

export function MemoryExport({ page, nodes, scopeKey }: { page: number; nodes: StudioGraphNode[]; scopeKey: string }) {
  const [open, setOpen] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const close = () => { setOpen(false); setFailed(false); };
  function download() {
    try {
      const snapshot = summarizePage(scopeKey, page, nodes, Date.now());
      const file = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(file);
      link.download = `memory-page-${page}-${snapshot.exportedAt}.json`;
      try { link.click(); } finally { window.setTimeout(() => URL.revokeObjectURL(link.href), 1000); }
      close();
    } catch { setFailed(true); }
  }
  return <>
    <Button variant="ghost" size="xs" onClick={() => setOpen(true)}><Download size={14} />导出本页</Button>
    {open && <Modal open onClose={close} title="导出本页摘要" description={`第 ${page} 页 · ${nodes.length} 条`}
      footer={<><Button variant="outline" onClick={close}>取消</Button><Button variant="brand" onClick={download}>下载 JSON</Button></>}>
      <div className="space-y-3 break-all text-sm leading-relaxed">
        <p>仅导出 <strong>{scopeKey}</strong> 共享分区当前页的列表摘要、时间与状态等信息。摘要可能截短，不包含其他页、详情中的证据或媒体原件，不能用于恢复。</p>
        <p>文件含会话标识和可能涉及隐私的文本，请妥善保管。</p>
        {failed && <p role="alert">下载失败，请刷新清单并检查浏览器的下载权限。</p>}
      </div>
    </Modal>}
  </>;
}

function CopyText({ text, label }: { text: string; label: string }) {
  const [result, setResult] = React.useState('');
  React.useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => setResult(''), 3000);
    return () => window.clearTimeout(timer);
  }, [result]);
  async function copy() {
    try { await navigator.clipboard.writeText(text); setResult('已复制'); }
    catch { setResult('请选中文本手动复制'); }
  }
  return <button className="mb-link" type="button" aria-label={`复制${label}`} onClick={copy}>
    {result === '已复制' ? <Check size={13} /> : <Copy size={13} />}<span aria-live="polite">{result || `复制${label}`}</span>
  </button>;
}

function Speaker({ uid, name, onPortrait }: { uid?: string; name?: string; onPortrait?: (uid: string) => void }) {
  const label = name || uid;
  if (!uid || !onPortrait) return <span>{label}</span>;
  return <button type="button" className="mb-link" aria-label={`查看${label}的画像`} title={`查看画像 · ${uid}`} onClick={() => onPortrait(uid)}>
    <UserRound size={13} />{label}<ArrowUpRight size={12} />
  </button>;
}

export function MemoryDetail({ node, ...props }: WorkbenchProps & { node: StudioGraphNode }) {
  const { evidence, onCorrect, onArchive, onRollback, mediaSrc, onPortrait } = props;
  if (node.scopeKey !== props.scopeKey || props.selectedId !== node.id) return null;
  if (props.error) return <p role="alert">{props.error} <Button size="xs" onClick={props.onRefresh}>重试</Button></p>;
  if (!evidence || evidence.atom.id !== node.id || evidence.atom.scopeKey !== props.scopeKey) return <p role="status">正在读取原文与证据…</p>;
  const { atom } = evidence;
  const now = Date.now();
  const editable = activeClaim(node, now) && atom.kind === 'claim';
  const confidence = atom.confidence ?? node.confidence;
  const category = typeof atom.meta?.category === 'string' ? atom.meta.category : node.category;
  const isPortrait = atom.meta?.portrait === true;
  const portraitUid = isPortrait && atom.subjectKey?.match(/^user:([A-Za-z0-9_.@-]{1,128}):portrait\./)?.[1];
  const facts = node.kind === 'claim';
  const status = memoryStatus(node, now);
  return <div className="memory-detail">
    <div className="mb-line">
      <strong>{isPortrait ? '成员画像' : memoryKindLabel(node, category)} · {status}</strong>
      {atom.content && <CopyText label="正文" text={atom.content} />}
    </div>
    {mediaSrc && <button type="button" onClick={() => props.onPreview(mediaSrc)}><img className="max-h-36 rounded-lg" src={mediaSrc} alt="查看记忆原图" /></button>}
    <p className="whitespace-pre-wrap select-text text-sm font-medium">{atom.content || '（暂无正文）'}</p>
    {!!atom.anchors?.length && <div className="mb-anchors" aria-label="话题锚点">{atom.anchors.map((tag, index) => <span key={index}>#{tag}</span>)}</div>}
    <dl className="mb-fields">
      {node.kind === 'utterance' && <><dt>发言者</dt><dd><Speaker uid={node.authorId} name={node.authorName || (node.authorRole === 'bot' ? '助手' : undefined)} onPortrait={onPortrait} /></dd></>}
      {atom.subjectKey && <><dt className="mb-wide">主题键</dt><dd className="font-mono">{atom.subjectKey}</dd></>}
      <dt>可见范围</dt><dd>{formatVisibility(node.visibility)}</dd>
      {node.sourceTrust && <><dt>信源</dt><dd>{GRAPH_SOURCE_TRUST_LABELS[node.sourceTrust]}</dd></>}
      {facts && node.temporal && <><dt className="mb-wide">时间性质</dt><dd>{node.temporal === 'plan' ? '计划或意向 · 未证实完成' : node.temporal === 'past' ? '过去的情况 · 不代表现在' : '一般陈述'}</dd></>}
      {node.basis === 'reported' && <><dt className="mb-wide">依据</dt><dd>转述或推断，不能视为本人已确认</dd></>}
      {node.eventWindow && <><dt className="mb-wide">所指时间</dt><dd>{time(node.eventWindow.from)} — {time(node.eventWindow.until)}</dd></>}
      {node.temporalSourceAt != null && <><dt className="mb-wide">原话时间</dt><dd>{time(node.temporalSourceAt)}</dd></>}
      {facts && typeof confidence === 'number' && confidence >= 0 && confidence <= 1 && <><dt>置信度</dt><dd>{Math.round(confidence * 100)}%</dd></>}
      {facts && node.accessCount !== undefined && <><dt>访问次数</dt><dd>{node.accessCount} 次</dd></>}
      <dt className="mb-wide">创建时间</dt><dd>{time(node.createdAt)}</dd>
      {facts && node.lastAccessedAt !== undefined && <><dt className="mb-wide">最近访问</dt><dd>{time(node.lastAccessedAt)}</dd></>}
      {node.expiresAt !== undefined && <><dt className="mb-wide">有效至</dt><dd>{time(node.expiresAt)}</dd></>}
      {node.episode && <><dt className="mb-wide">情景时间</dt><dd>{time(node.episode.validFrom)} — {time(node.episode.validUntil)}</dd></>}
      {node.openLoop && <><dt className="mb-wide">跟进时间</dt><dd>{time(node.openLoop.dueAt)}</dd></>}
      {node.openLoop?.resolvedAt !== undefined && <><dt className="mb-wide">结案时间</dt><dd>{time(node.openLoop.resolvedAt)}</dd></>}
    </dl>
    {evidence.timeline && evidence.timeline.length > 1 && <details className="mb-timeline">
      <summary>同一主题的变化 · {evidence.timeline.length} 条</summary>
      <p>按记录时间倒序，最多 30 条。计划到期不表示事情已发生。</p>
      <ol>{evidence.timeline.map(item => <li key={item.id} data-selected={item.id === atom.id}>
        <div><strong>{item.temporal === 'plan' ? '计划' : item.temporal === 'past' ? '过去' : '陈述'}</strong>
          {item.basis === 'reported' && <span>转述或推断</span>}
          {!item.isActive && <span>已失效</span>}<time>{time(item.createdAt)}</time></div>
        <span>{item.content}</span>
        {item.id === atom.id ? <small>当前查看</small> : <button type="button" className="mb-link" onClick={() => props.onJump(item.id)}>星图定位 #{item.seq}</button>}
      </li>)}</ol>
    </details>}
    <details className="mb-id">
      <summary>记录 ID</summary>
      <div className="mb-line"><code className="select-all">{atom.id}</code><CopyText label="ID" text={atom.id} /></div>
    </details>
    <section className="mb-sources">
      <h4><Quote size={14} />来源证据 · {evidence.evidence.length}</h4>
      {!evidence.evidence.length && <p className="text-xs text-[var(--coss-muted)]">没有可查看的直接来源。</p>}
      {evidence.evidence.map(source => <blockquote key={source.linkId}>
        <div className="mb-line">
          <Speaker uid={source.authorId} name={source.authorName} onPortrait={onPortrait} />
          {source.createdAt !== undefined && <span>{time(source.createdAt)}</span>}
        </div>
        <p className="whitespace-pre-wrap select-text">{source.content || '（来源原文为空）'}</p>
        <button type="button" className="mb-link" title={source.atomId} onClick={() => props.onJump(source.atomId)}>
          查看来源{source.seq !== undefined ? ` #${source.seq}` : ''}<ArrowUpRight size={13} />
        </button>
      </blockquote>)}
    </section>
    <div className="mb-actions">
      <Button size="sm" variant="outline" onClick={() => props.onJump(node.id)}>星图定位 <ArrowUpRight className="size-3" /></Button>
      {editable && !atom.memberField && !isPortrait && !node.entityAnchor && onCorrect && <Button size="sm" variant="brand" onClick={() => onCorrect(atom)}>修正</Button>}
      {editable && portraitUid && onPortrait && <Button size="sm" variant="brand" onClick={() => onPortrait(portraitUid)}>{onCorrect ? '编辑画像' : '查看画像'}</Button>}
      {editable && !atom.memberField && onArchive && <Button size="sm" variant="outline" onClick={() => onArchive(node.id, node.seq)}>归档（遗忘）</Button>}
      {atom.memberField && <p className="text-xs text-[var(--coss-muted)]">清空与恢复请到画像管理核对字段版本。</p>}
      {!atom.memberField && onRollback && evidence.supersedes.map(link => <Button key={link.linkId} size="sm" variant="outline"
        onClick={() => onRollback(link.linkId, link.mergeBatch ? link.src : undefined)}>{link.mergeBatch ? '撤销整批合并' : '回滚此版本'}</Button>)}
    </div>
  </div>;
}
