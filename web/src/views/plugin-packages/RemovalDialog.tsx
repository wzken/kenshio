import * as React from 'react';
import { AlertTriangle } from 'lucide-react';
import { Button, Modal } from '../../components/ui/coss';
import { backendErrorCopy } from '../models/format';
import type { PluginsViewProps } from '../PluginsView';
import { confirmRemoval, previewRemoval, type RemovalOptions, type RemovalPreview } from './installation';
import { moduleLabel, removalAction, type PluginModule } from './packages';
import { ImpactSummary } from './ImpactSummary';

type Props = Pick<PluginsViewProps, 'showToast' | 'onRemoved'> & {
  target: PluginModule;
  onClose: () => void;
  onRefresh: () => Promise<void>;
};

const keepAll: RemovalOptions = { deleteConfig: false, deleteData: false, deleteSnapshots: false };

export function RemovalDialog({ target, onClose, onRefresh, onRemoved, showToast }: Props) {
  const uninstall = removalAction(target) === 'uninstall';
  const [plan, setPlan] = React.useState<RemovalPreview>();
  const [options, setOptions] = React.useState(keepAll);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [warning, setWarning] = React.useState('');
  const [revision, retry] = React.useReducer(n => n + 1, 0);
  const hasSelection = Object.values(options).some(Boolean);

  React.useEffect(() => {
    let stale = false;
    setPlan(undefined);
    setOptions(keepAll);
    setError('');
    void previewRemoval(target).then(result => {
      if (!result.impact) throw new Error('缺少服务影响，请核对服务端版本后重新检查');
      if (!stale) setPlan(result);
    })
      .catch(cause => { if (!stale) setError(backendErrorCopy('无法检查清理范围', '请刷新插件列表后重试', cause)); });
    return () => { stale = true; };
  }, [target, revision]);

  React.useEffect(() => {
    if (!plan || busy) return;
    const timer = window.setTimeout(() => {
      setPlan(undefined);
      setError('确认已过期，请重新检查清理范围。');
    }, plan.expiresAt - Date.now());
    return () => window.clearTimeout(timer);
  }, [plan, busy]);

  async function submitRemoval() {
    if (!plan || busy || (!uninstall && !hasSelection)) return;
    setBusy(true);
    try {
      const result = await confirmRemoval(plan, options);
      if (result.action === 'uninstall') onRemoved?.(result.id);
      if (result.warning) setWarning(result.warning);
      else showToast(`${result.id} ${uninstall ? '已卸载' : '已清理，当前停用'}`, 'success');
      await onRefresh();
      if (!result.warning) onClose();
    } catch (cause) {
      setError(backendErrorCopy('无法确认操作结果', '请核对插件状态后重新检查', cause));
      await onRefresh();
    } finally {
      setPlan(undefined);
      setBusy(false);
    }
  }

  const choice = (key: keyof RemovalOptions, label: string, hint: React.ReactNode, disabled = false) => (
    <label className={`flex items-start gap-3 py-3 ${disabled ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
      <input type="checkbox" name={key} aria-label={label} checked={options[key]} disabled={disabled || busy}
        className="mt-0.5 size-4 shrink-0 accent-[var(--coss-brand)]"
        onChange={event => setOptions({ ...options, [key]: event.target.checked })} />
      <span className="min-w-0">
        <span className={disabled ? 'text-[var(--coss-muted)]' : 'font-medium'}>{label}</span>
        <span className="mt-1 block text-xs leading-5 text-[var(--coss-muted)] [overflow-wrap:anywhere]">{hint}</span>
      </span>
    </label>
  );

  return <Modal open onClose={onClose} preventClose={busy} title={warning ? '操作已完成，请检查提示' : uninstall ? '删除插件' : '重置与清理'}
    description={<span className="block break-all">{moduleLabel(target)}{moduleLabel(target) !== target.id && ` · ${target.id}`}</span>}
    footer={warning ? <Button variant="outline" disabled={busy} onClick={onClose}>关闭</Button> : <>
      <Button variant="outline" disabled={busy} onClick={onClose}>取消</Button>
      {error ? <Button disabled={busy} onClick={retry}>重新检查</Button> :
        <Button variant="destructive" loading={busy} disabled={!plan || (!uninstall && !hasSelection)} onClick={() => void submitRemoval()}>
          {uninstall ? '确认删除' : '确认清理'}
        </Button>}
    </>}>
    <div className="space-y-3 text-[13px] leading-5">
      {warning ? <p role="alert" className="break-all text-[var(--coss-warning-fg)]">{warning}</p>
        : error ? <p role="alert" className="break-all text-[var(--coss-danger-fg)]">{error}</p>
          : !plan ? <p role="status">正在检查插件和清理范围…</p> : <>
            <p>{plan.enabled ? '将先停用插件。' : '插件已停用。'}{uninstall
              ? <>将删除整个代码目录 <code className="break-all">plugins/{target.id}/</code>，包括放在其中的文件。默认保留目录外的配置、数据和快照。</>
              : '源码随项目保留，不会删除。请至少选择一项要清理的内容。'}</p>
            {plan.impact && <ImpactSummary impact={plan.impact} action={plan.action} />}
            <div className="divide-y divide-[var(--coss-border)] border-y border-[var(--coss-border)]">
              {choice('deleteConfig', uninstall ? '同时删除插件配置' : '重置插件配置', '移除此插件已保存的设置和密钥，不影响其他插件。')}
              {choice('deleteData', uninstall ? '同时删除插件持久化数据' : '清理插件持久化数据', plan.canClearData
                ? <>仅清理此插件的专属缓存和以下私有目录：{plan.dataPaths.map(item => <code key={item} className="block">{item}</code>)}</>
                : '此插件的数据受保护，不能在此清理。', !plan.canClearData)}
              {choice('deleteSnapshots', uninstall ? '同时删除历史快照' : '删除历史快照', '删除后不能再通过这些快照回滚源码。')}
            </div>
            <p className="text-xs leading-5 text-[var(--coss-muted)]">不删除共享数据库、会话工作区、维护备份或其他位置的业务数据。</p>
            {hasSelection && <p className="flex items-start gap-2 text-[var(--coss-danger-fg)]"><AlertTriangle className="mt-0.5 size-4 shrink-0" />勾选的内容将被永久清理，请先备份。</p>}
          </>}
    </div>
  </Modal>;
}
