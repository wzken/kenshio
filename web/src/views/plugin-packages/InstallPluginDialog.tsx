import * as React from 'react';
import { AlertTriangle, ShieldCheck } from 'lucide-react';
import { Badge, Button, Input, Modal } from '../../components/ui/coss';
import { backendErrorCopy } from '../models/format';
import type { PluginsViewProps } from '../PluginsView';
import { confirmPackage, inspectPackage, installedGitHub, sourceError, suggestedRepo, type PackageOperation, type PackagePreview, type PackageSource } from './installation';
import { removalAction, type PluginModule } from './packages';
import { ImpactSummary } from './ImpactSummary';

type Props = Pick<PluginsViewProps, 'showToast' | 'onReload'> & { onClose: () => void; target?: PluginModule; operation?: PackageOperation };

export function InstallPluginDialog({ target, operation, onClose, onReload, showToast }: Props) {
  const previous = target?.lifecycle?.source;
  const github = installedGitHub(previous);
  const changeSource = operation === 'change-source';
  const reinstall = operation === 'reinstall';
  const title = changeSource ? '更换插件源' : reinstall ? '重新安装' : target ? '更新插件' : '安装插件';
  const [source, setSource] = React.useState<'zip' | 'github'>(changeSource || github ? 'github' : 'zip');
  const [file, setFile] = React.useState<File | null>(null);
  const [repo, setRepo] = React.useState(() => changeSource ? '' : github?.repo ?? suggestedRepo(target?.manifest?.repo));
  const [commit, setCommit] = React.useState(() => reinstall && github ? github.commit : '');
  const [preview, setPreview] = React.useState<PackagePreview | null>(null);
  const [trusted, setTrusted] = React.useState(false);
  const [reuse, setReuse] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const input: PackageSource = source === 'zip' ? { source, file } : { source, repo: repo.trim(), commit: commit.trim() };
  const invalidTarget = operation && (!target || removalAction(target) !== 'uninstall') ? '请选择独立安装的插件' :
    target?.enabled && target.status !== 'running' ? '请先停用此插件，再重新打开操作窗口。' : '';
  const invalid = invalidTarget || sourceError(input);

  const resetReview = (message = '') => {
    setPreview(null);
    setTrusted(false);
    setReuse(false);
    setError(message);
  };

  React.useEffect(() => {
    if (!preview || busy) return;
    const timer = window.setTimeout(() => resetReview('预审已过期，请重新预审。'), preview.expiresAt - Date.now());
    return () => window.clearTimeout(timer);
  }, [preview, busy]);

  const inspect = async () => {
    if (busy || invalid || preview) return;
    setBusy(true);
    resetReview();
    try {
      const result = await inspectPackage(input, target?.id, operation);
      if (result.update && !result.impact) throw new Error('缺少更新影响，请核对服务端版本后重新预审');
      setPreview(result);
    } catch (cause) {
      setError(backendErrorCopy('预审失败', '请检查插件来源与包格式后重试', cause));
    } finally {
      setBusy(false);
    }
  };

  const install = async () => {
    if (busy || !preview || !trusted || (preview.reuseConfig && !reuse)) return;
    setBusy(true);
    try {
      const result = await confirmPackage(preview, trusted, reuse);
      try {
        await onReload();
        const message = changeSource ? '已更换插件源' : reinstall ? '已重新安装' : preview.update ? '已更新' : '已安装';
        showToast(`${result.id} ${message}，${result.enabled ? '已重新加载' : '当前停用，可先配置再启用'}`, 'success');
      } catch {
        showToast('插件已安装，请刷新页面核对运行状态。', 'error');
      }
      onClose();
    } catch (cause) {
      resetReview(backendErrorCopy('无法确认安装结果', '请刷新插件列表并重新预审', cause));
      await onReload().catch(() => showToast('插件列表刷新失败，请刷新页面核对安装结果。', 'error'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={onClose} preventClose={busy} size="lg" title={preview ? '确认插件信息' : title}
      description={preview ? '核对来源、版本和权限后再继续。' : changeSource ? '用新来源的同名包替换插件代码并记录来源。保留配置和启停状态。'
        : reinstall ? '重新提供同一插件的发行包。替换前会保存源码快照，保留配置和启停状态。'
        : target ? '仅更新同一插件。保留配置和启停状态，更新前自动保存源码快照。' : '仅支持 Kenshio 原生目录插件，预审不会执行插件代码。'}
      footer={preview ? (
        <>
          <Button variant="outline" disabled={busy} onClick={() => resetReview()}>返回</Button>
          <Button loading={busy} disabled={!trusted || (preview.reuseConfig && !reuse)} onClick={() => void install()}>{changeSource ? '确认更换并安装' : reinstall ? '确认重新安装' : preview.update ? '确认更新' : '确认安装'}</Button>
        </>
      ) : (
        <>
          <Button variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button loading={busy} disabled={Boolean(invalid)} onClick={() => void inspect()}><ShieldCheck className="size-4" />预审插件</Button>
        </>
      )}>
      <fieldset hidden={Boolean(preview)} disabled={busy || Boolean(preview)} className="min-w-0 space-y-4 text-[13px]">
        {target && <div className="space-y-1 break-all">
          <p>当前插件：<strong>{target.id}</strong>{target.manifest?.version && ` · ${target.manifest.version}`} · {target.enabled ? '已启用' : '已停用'}</p>
          <p className="text-[var(--coss-muted)]">当前来源：{previous === 'zip' ? '本地 ZIP' : previous || '未记录'}</p>
        </div>}
        <div className="flex gap-2">
          {(['zip', 'github'] as const).map((option) => (
            <Button key={option} variant={source === option ? 'secondary' : 'ghost'} aria-pressed={source === option}
              onClick={() => { setSource(option); setError(''); }}>
              {option === 'zip' ? '本地 ZIP' : 'GitHub 仓库'}
            </Button>
          ))}
        </div>
        <div hidden={source !== 'zip'}>
          <label className="block space-y-2">
            <span>插件压缩包（不超过 8 MiB）</span>
            <input type="file" accept=".zip,application/zip" className="block w-full rounded-xl border border-dashed border-[var(--coss-border-strong)] p-4 file:mr-3 file:cursor-pointer file:rounded-lg file:bg-[var(--coss-brand-soft)] file:px-3 file:py-2 file:text-[var(--coss-brand-fg)]"
              onChange={(event) => { setFile(event.target.files?.[0] ?? null); setError(''); }} />
          </label>
        </div>
        {source === 'github' && (
          <>
            <label className="block space-y-2"><span>GitHub 仓库名</span>
              <Input value={repo} placeholder="owner/repo" autoComplete="off" onChange={(event) => { setRepo(event.target.value); setError(''); }} />
            </label>
            <label className="block space-y-2"><span>提交 SHA</span>
              <Input value={commit} placeholder="40 位完整提交 SHA，不支持分支或标签" autoComplete="off" onChange={(event) => { setCommit(event.target.value); setError(''); }} />
            </label>
          </>
        )}
        <p className="leading-6 text-[var(--coss-muted)]">插件目录需包含 <code>index.ts</code> 和 <code>plugin.json</code>，可附带 <code>_conf_schema.json</code>。不支持安装额外依赖。</p>
        {invalid && (invalidTarget || (source === 'zip' ? file : repo || commit)) && <p className="text-amber-700 dark:text-amber-300">{invalid}</p>}
        {error && <p role="alert" className="break-all text-red-700 dark:text-red-300">{error}</p>}
      </fieldset>
      {preview && (
        <div className="space-y-4 text-[13px]">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <strong className="break-all text-base">{preview.id}</strong>
              <span className="break-all">{preview.impact && `${preview.impact.currentVersion} → `}{preview.version}</span>
              <Badge variant={preview.update ? 'warning' : 'secondary'}>{operation ? title : preview.update ? '覆盖更新' : preview.reuseConfig ? '保留配置' : '首次安装'}</Badge>
            </div>
            <p className="mt-1 break-words text-[var(--coss-muted)]">{preview.description}</p>
          </div>
          <dl className="grid grid-cols-[5rem_minmax(0,1fr)] gap-2 break-all [&>dt]:text-[var(--coss-muted)]">
            <dt>作者</dt><dd>{preview.author}</dd>
            {changeSource && <><dt>原来源</dt><dd>{previous === 'zip' ? '本地 ZIP' : previous || '未记录'}</dd></>}
            <dt>{changeSource ? '新来源' : '来源'}</dt><dd>{preview.source === 'zip' ? file?.name : preview.source}</dd>
            <dt>内容</dt><dd>{preview.files} 个文件 · {preview.bytes.toLocaleString()} 字节 · {preview.hasConfig ? '含配置表单' : '无配置表单'}</dd>
            <dt>SHA-256</dt><dd className="font-mono text-xs">{preview.sha256}</dd>
            <dt>声明权限</dt><dd>{preview.permissions.length ? preview.permissions.join('、') : '未声明'}</dd>
            <dt>有效期至</dt><dd>{new Date(preview.expiresAt).toLocaleTimeString()}</dd>
          </dl>
          {preview.impact && <ImpactSummary impact={preview.impact} action="update" />}
          <div className="rounded-xl bg-amber-50 p-3 leading-6 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
            <p className="flex items-center gap-2 font-medium"><AlertTriangle className="size-4 shrink-0" />{preview.enabled ? '更新将立即热重载并运行新代码。' : '安装后处于停用状态，需手动启用。'}</p>
            {changeSource && <p>确认会替换原代码并记录新来源，新代码将沿用当前插件的配置与密钥。</p>}
            权限由作者自行声明，不是沙箱限制。插件运行时拥有 Kenshio 进程的全部权限，可读写文件、访问网络和密钥。
          </div>
          {preview.reuseConfig && <label className="flex cursor-pointer items-start gap-2 font-medium text-[var(--coss-warning-fg)]">
            <input type="checkbox" name="reuseConfig" className="mt-0.5 size-4 shrink-0 accent-[var(--coss-brand)]" checked={reuse} disabled={busy} onChange={event => setReuse(event.target.checked)} />
            此 ID 有上次卸载时保留的配置，可能包含密钥。我确认允许此插件继续使用这些配置。
          </label>}
          <label className="flex cursor-pointer items-start gap-2 font-medium">
            <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-[var(--coss-brand)]" checked={trusted} disabled={busy} onChange={(event) => setTrusted(event.target.checked)} />
            我已核对来源与权限，信任此版本在 Kenshio 进程内运行
          </label>
        </div>
      )}
    </Modal>
  );
}
