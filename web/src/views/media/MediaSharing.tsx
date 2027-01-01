import * as React from 'react';
import { Globe2, LockKeyhole, ShieldCheck } from 'lucide-react';
import { Modal } from '../../components/ui/coss';
import { mediaSharingAction, type MediaSharingAction, type StudioAsset } from '../../lib/studio-api';
import { formatScopeKey } from '../../lib/humanize';
import { parseScopeKey } from '../../../../src/ledger/scope-key';

export const isSharedCopy = (asset: StudioAsset) => asset.scopeKey === 'global' && asset.sharing?.state === 'shared';

export function sharingLabel(asset: StudioAsset): string {
  if (asset.scopeKey === 'global') return isSharedCopy(asset) ? '共享副本' : '公共库';
  const type = parseScopeKey(asset.scopeKey)?.chatType;
  if (type === 'private') return '仅此私聊';
  if (type !== 'group') return '仅此会话';
  if (asset.sharing?.state === 'shared') return '已共享';
  if (mediaSharingAction(asset) === 'publish') return '通用候选';
  return '仅本群';
}

export function PublicConfirmation({ checked, onChange, children, disabled }: {
  checked: boolean; onChange: (checked: boolean) => void; children: React.ReactNode; disabled?: boolean;
}) {
  return <label className="vault-permission">
    <input type="checkbox" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />
    <span>{children}</span>
  </label>;
}

/** Only the server can designate a candidate. The parent keys this panel by
 * scope, digest and version to discard stale confirmations on a list refresh. */
export function MediaSharing({ asset, preview, busy, dirty, onConfirm }: {
  asset: StudioAsset; preview: string; busy: boolean; dirty: boolean;
  onConfirm: (action: MediaSharingAction) => Promise<void>;
}) {
  const [open, setOpen] = React.useState(false);
  const [checked, setChecked] = React.useState(false);
  const [loaded, setLoaded] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const action = mediaSharingAction(asset);
  const publish = action === 'publish';
  const label = sharingLabel(asset);
  const copy = isSharedCopy(asset);
  const shared = asset.sharing?.state === 'shared';
  const disabled = busy || (publish && dirty);
  const canConfirm = !disabled && !!action && (!publish || (loaded && !failed && checked));
  const Icon = shared || asset.scopeKey === 'global' ? Globe2 : publish ? ShieldCheck : LockKeyhole;
  return <div className="vault-sharing" data-action={action}>
    <div><Icon size={15} /><strong>{label}</strong>
      {action && <button className="vault-btn" type="button" disabled={disabled} onClick={() => {
        setLoaded(false); setFailed(false); setChecked(false); setOpen(true);
      }}>{publish ? '核对并共享' : '撤回共享'}</button>}
    </div>
    <p>{asset.sharing?.reason || '未能核对共享状态，请刷新后重试。'}</p>
    {copy ? <p>副本不能编辑或导出；如需修改，请撤回后在原群操作。</p>
      : shared && <p>修改原图信息、改角色、重新打标或拒绝审核会撤回共享。</p>}
    {publish && dirty && <p>请先保存编辑内容，再重新核对共享条件。</p>}
    {action && <Modal open={open} onOpenChange={setOpen} size="sm" preventClose={submitting}
      title={publish ? '共享到公共表情库？' : '撤回这张表情的共享？'}
      description={`${formatScopeKey(asset.scopeKey).label} · ${asset.sha256.slice(0, 8)}`}
      footer={<>
        <button className="vault-btn" type="button" disabled={submitting} onClick={() => setOpen(false)}>取消</button>
        <button className="vault-btn vault-primary" type="button" disabled={!canConfirm} onClick={async () => {
          if (!canConfirm) return;
          setSubmitting(true);
          try { await onConfirm(action); }
          finally { setSubmitting(false); setOpen(false); }
        }}>{publish ? '确认共享' : '确认撤回'}</button>
      </>}>
      <div className="vault-share-preview">
        {failed ? <p role="alert">图片无法预览，请关闭弹窗后刷新重试。</p> : <img src={preview} alt="核对这张表情"
          onLoad={() => setLoaded(true)} onError={() => setFailed(true)} />}
        {publish ? <>
          <p>其他群可以使用这张表情，私聊不可用。原图保留在本群。请检查图片本身，包括角落的头像、昵称和文字。</p>
          <p>为支持语义搜索，已配置的向量服务可能收到通用描述和标签；启用图文向量时还会收到图片。</p>
          <PublicConfirmation checked={checked} disabled={busy || failed || !loaded} onChange={setChecked}>
            我已核实这是通用表情，不含群内梗、截图、人像或私人信息，并有权跨群共享。
          </PublicConfirmation>
        </> : <p>公共副本将移除，原群素材保留。已发送或另行保存的图片无法收回。</p>}
      </div>
    </Modal>}
  </div>;
}
