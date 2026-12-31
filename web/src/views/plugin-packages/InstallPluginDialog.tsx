import * as React from 'react';
import { AlertTriangle, ShieldCheck } from 'lucide-react';
import { Badge, Button, Input, Modal } from '../../components/ui/coss';
import { backendErrorCopy } from '../models/format';
import type { PluginsViewProps } from '../PluginsView';
import { confirmPackage, inspectPackage, sourceError, suggestedRepo, type PackagePreview, type PackageSource } from './installation';
import type { PluginModule } from './packages';

type Props = Pick<PluginsViewProps, 'showToast' | 'onReload'> & { onClose: () => void; target?: PluginModule };

export function InstallPluginDialog({ target, onClose, onReload, showToast }: Props) {
  const [source, setSource] = React.useState<'zip' | 'github'>('zip');
  const [file, setFile] = React.useState<File | null>(null);
  const [repo, setRepo] = React.useState(() => suggestedRepo(target?.manifest?.repo));
  const [commit, setCommit] = React.useState('');
  const [preview, setPreview] = React.useState<PackagePreview | null>(null);
  const [trusted, setTrusted] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const input: PackageSource = source === 'zip' ? { source, file } : { source, repo: repo.trim(), commit: commit.trim() };
  const invalid = sourceError(input);

  const resetReview = (message = '') => {
    setPreview(null);
    setTrusted(false);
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
      setPreview(await inspectPackage(input, target?.id));
    } catch (cause) {
      setError(backendErrorCopy('预审失败', '请检查插件来源与包格式后重试', cause));
    } finally {
      setBusy(false);
    }
  };

  const install = async () => {
    if (busy || !preview || !trusted) return;
    setBusy(true);
    try {
      const result = await confirmPackage(preview, trusted);
      try {
        await onReload();
        showToast(result.enabled ? `${result.id} 已更新并重新加载` : preview.update ? `${result.id} 已更新，保持停用` : `${result.id} 已安装，当前停用，可先配置再启用`, 'success');
      } catch {
        showToast('插件已安装，请刷新页面核对运行状态。', 'error');
      }
      onClose();
    } catch (cause) {
      resetReview(backendErrorCopy('无法确认安装结果', '请刷新插件列表并重新预审', cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={onClose} preventClose={busy} size="lg" title={preview ? '确认插件信息' : target ? '更新插件' : '安装插件'}
      description={preview ? '核对来源、版本和权限后再继续。' : target ? '仅更新同一插件。保留配置和启停状态，更新前自动保存源码快照。' : '仅支持 Kenshio 原生目录插件，预审不会执行插件代码。'}
      footer={preview ? (
        <>
          <Button variant="outline" disabled={busy} onClick={() => resetReview()}>返回</Button>
          <Button loading={busy} disabled={!trusted} onClick={() => void install()}>{preview.update ? '确认更新' : '确认安装'}</Button>
        </>
      ) : (
        <>
          <Button variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button loading={busy} disabled={Boolean(invalid)} onClick={() => void inspect()}><ShieldCheck className="size-4" />预审插件</Button>
        </>
      )}>
      <fieldset hidden={Boolean(preview)} disabled={busy || Boolean(preview)} className="min-w-0 space-y-4 text-[13px]">
        {target && <p className="break-all">当前插件：<strong>{target.id}</strong> · {target.manifest?.version} · {target.enabled ? '已启用' : '已停用'}</p>}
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
        {invalid && (source === 'zip' ? file : repo || commit) && <p className="text-amber-700 dark:text-amber-300">{invalid}</p>}
        {error && <p role="alert" className="break-all text-red-700 dark:text-red-300">{error}</p>}
      </fieldset>
      {preview && (
        <div className="space-y-4 text-[13px]">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <strong className="break-all text-base">{preview.id}</strong>
              <span className="break-all">{target?.manifest?.version && `${target.manifest.version} → `}{preview.version}</span>
              <Badge variant={preview.update ? 'warning' : 'secondary'}>{preview.update ? '覆盖更新' : '首次安装'}</Badge>
            </div>
            <p className="mt-1 break-words text-[var(--coss-muted)]">{preview.description}</p>
          </div>
          <dl className="grid grid-cols-[5rem_minmax(0,1fr)] gap-2 break-all [&>dt]:text-[var(--coss-muted)]">
            <dt>作者</dt><dd>{preview.author}</dd>
            <dt>来源</dt><dd>{preview.source === 'zip' ? file?.name : preview.source}</dd>
            <dt>内容</dt><dd>{preview.files} 个文件 · {preview.bytes.toLocaleString()} 字节 · {preview.hasConfig ? '含配置表单' : '无配置表单'}</dd>
            <dt>SHA-256</dt><dd className="font-mono text-xs">{preview.sha256}</dd>
            <dt>声明权限</dt><dd>{preview.permissions.length ? preview.permissions.join('、') : '未声明'}</dd>
            <dt>有效期至</dt><dd>{new Date(preview.expiresAt).toLocaleTimeString()}</dd>
          </dl>
          <div className="rounded-xl bg-amber-50 p-3 leading-6 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
            <p className="flex items-center gap-2 font-medium"><AlertTriangle className="size-4 shrink-0" />{preview.enabled ? '更新将立即热重载并运行新代码。' : '安装后处于停用状态，需手动启用。'}</p>
            权限由作者自行声明，不是沙箱限制。插件运行时拥有 Kenshio 进程的全部权限，可读写文件、访问网络和密钥。
          </div>
          <label className="flex cursor-pointer items-start gap-2 font-medium">
            <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-[var(--coss-brand)]" checked={trusted} disabled={busy} onChange={(event) => setTrusted(event.target.checked)} />
            我已核对来源与权限，信任此版本在 Kenshio 进程内运行
          </label>
        </div>
      )}
    </Modal>
  );
}
