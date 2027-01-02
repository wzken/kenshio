import * as React from 'react';
import { AlertTriangle, CheckCircle2, DatabaseBackup, Download, HardDrive, KeyRound, RefreshCw, RotateCcw, ShieldCheck, Trash2, Upload } from 'lucide-react';
import { Button, Modal } from '../components/ui/coss';
import { api, authHeaders, cn, errorCopy } from '../lib/utils';
import type { UpdateBuild } from '../../../src/shared/update';

const scopes = { memory: '仅记忆库', config: '仅覆盖备份中的根配置（含机器人）', plugins: '替换整个插件数据目录', all: '全部替换（记忆库、根配置和插件数据）' };
type Scope = keyof typeof scopes;
const statuses = { added: '新增', changed: '覆盖', removed: '移除', same: '相同', unchecked: '未比对' };
type Change = keyof typeof statuses;
interface Compatibility { state: 'matched' | 'blocked' | 'manual'; message: string }
type BackupBuild = Pick<UpdateBuild, 'revision' | 'distribution' | 'pluginContract'> & { ledgerSchema: number | null };
const sources = { source: '源码', archive: '发行包', docker: '容器', unknown: '来源未知' };
function buildLabel(build?: BackupBuild) {
  if (!build) return '无构建记录';
  return `${sources[build.distribution]} · ${build.revision?.slice(0, 12) ?? '提交未知'} · 账本 ${build.ledgerSchema ?? '未知'} · SDK 契约 ${build.pluginContract}`;
}
interface RestorePrecheck {
  stagingDir: string;
  incremental: boolean;
  diff: { totals: Record<Change, number>; items: Array<{ path: string; scope: Scope; status: Change }> };
  sourceLabel: string;
  compatibility: Compatibility;
  manifest: { formatVersion: 2; kenshioVersion: string; createdAt: string; redacted: boolean; build: BackupBuild;
    sqlitePluginVersions?: Record<string, number>;
    coverage: { rootJson: number; pluginFiles: number; pluginDataVersions: Record<string, number>; unversionedPluginFiles: number } };
  files: string[];
  skippedFiles: string[];
  sqliteFiles: string[];
}

function validatePreview(data: RestorePrecheck): void {
  if (data.compatibility?.state !== 'matched' || data.manifest?.formatVersion !== 2 || !data.manifest.build?.revision || !data.manifest.coverage) {
    throw new Error('无法核实构建标识，请保留原安装并人工核对');
  }
  if (!data.stagingDir || !data.diff || !data.manifest.kenshioVersion ||
    !data.manifest.createdAt || typeof data.manifest.redacted !== 'boolean' || !Array.isArray(data.files) || !Array.isArray(data.sqliteFiles)) {
    throw new Error('预检结果缺少当前版本的完整清单或差异预览');
  }
}

interface BackupEntry {
  build?: BackupBuild;
  compatibility?: Compatibility;
  slot: number;
  sha256: string;
  redacted: boolean;
  file: string;
  createdAt: string;
  size: number;
  filesCount: number;
  state?: 'passed' | 'changed' | 'failed' | 'unchecked';
  drill?: { checkedAt: string };
}

interface BackupSummary {
  automatic: boolean;
  lastFullAt?: string;
  attention: string[];
  coverage: string;
  media?: { matched: number; missing: number; mismatch: number; unchecked: number; limited: boolean };
}

function slotHeaders(entry: BackupEntry) {
  return { 'If-Match': `"${entry.sha256}"` };
}

interface Diagnostics {
  env?: { node?: string; platform?: string; arch?: string; uptimeSec?: number; safeMode?: boolean };
  plugins?: unknown[];
  bootState?: unknown;
  endpoints?: unknown;
  pluginConfigs?: Record<string, unknown>;
  system?: unknown;
}

interface Integrity {
  quickCheck?: { ok?: boolean; [key: string]: unknown };
  sizes?: {
    totalBytes: number;
    memory: { bytes: number; share: number };
    pluginData: { bytes: number; share: number };
    backups: { bytes: number; share: number };
    media: { bytes: number; share: number };
  };
}

function fmtBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function SecurityMaintenancePanel({ section, showToast }: { section: 'security' | 'maintenance'; showToast: (text: string, type?: 'info' | 'error' | 'success') => void }) {
  const [totp, setTotp] = React.useState<{ enabled: boolean; hasSecret: boolean; pending: boolean; recoveryCodesRemaining: number }>({ enabled: false, hasSecret: false, pending: false, recoveryCodesRemaining: 0 });
  const [setupData, setSetupData] = React.useState<{ secret?: string; otpauthUrl?: string } | null>(null);
  const [code, setCode] = React.useState('');
  const [recoveryCodes, setRecoveryCodes] = React.useState<string[]>([]);
  const [busy, setBusy] = React.useState('');
  const [restorePreview, setRestorePreview] = React.useState<RestorePrecheck | null>(null);
  const [scope, setScope] = React.useState<Scope | ''>('');
  const restoreInputRef = React.useRef<HTMLInputElement | null>(null);
  const [backups, setBackups] = React.useState<BackupEntry[]>([]);
  const [deleteTarget, setDeleteTarget] = React.useState<BackupEntry | null>(null);
  const [summary, setSummary] = React.useState<BackupSummary>();
  const [maxKeep, setMaxKeep] = React.useState(0);
  const [redact, setRedact] = React.useState(false);
  const [diagnostics, setDiagnostics] = React.useState<Diagnostics | null>(null);
  const [integrity, setIntegrity] = React.useState<Integrity | null>(null);

  const loadTotp = React.useCallback(async () => {
    try {
      const data = await api<{ enabled: boolean; hasSecret: boolean; pending: boolean; recoveryCodesRemaining: number }>('POST', '/api/ext/ext-maintenance/totp/setup', { statusOnly: true });
      setTotp(data);
    } catch (err) {
      showToast(errorCopy('读取 2FA 状态失败', '请刷新页面后重试', err), 'error');
    }
  }, [showToast]);

  const loadBackups = React.useCallback(async () => {
    try {
      const data = await api<{ backups?: BackupEntry[]; maxBackupKeep?: number; summary?: BackupSummary }>('GET', '/api/ext/ext-maintenance/backups');
      setBackups(Array.isArray(data.backups) ? data.backups : []);
      setMaxKeep(data.maxBackupKeep ?? 0);
      setSummary(data.summary);
    } catch (err) {
      setSummary(undefined);
      setBackups([]);
      showToast(errorCopy('读取备份列表失败', '请刷新页面后重试', err), 'error');
    }
  }, [showToast]);

  const diagnosticsRequest = React.useRef(0);
  const loadDiagnostics = React.useCallback(async (sizesOnly = false) => {
    const request = ++diagnosticsRequest.current;
    try {
      const [diag, integ] = await Promise.all([
        api<Diagnostics>('GET', '/api/ext/ext-maintenance/diagnostics'),
        sizesOnly ? undefined : api<Integrity>('POST', '/api/ext/ext-maintenance/integrity-check', {}),
      ]);
      if (request === diagnosticsRequest.current) setDiagnostics(diag);
      if (integ) setIntegrity(integ);
    } catch (err) {
      if (request === diagnosticsRequest.current) showToast(errorCopy('读取诊断信息失败', '请刷新页面后重试', err), 'error');
    }
  }, [showToast]);

  React.useEffect(() => {
    if (section === 'security') void loadTotp();
    else { void loadBackups(); void loadDiagnostics(); }
  }, [section, loadTotp, loadBackups, loadDiagnostics]);

  const setup = async () => {
    setBusy('setup');
    try {
      const data = await api<{ ok?: boolean; secret?: string; otpauthUrl?: string; error?: string }>('POST', '/api/ext/ext-maintenance/totp/setup', {});
      if (data.ok === false) throw new Error(data.error || '生成 2FA 密钥失败');
      setSetupData({ secret: data.secret, otpauthUrl: data.otpauthUrl });
      setRecoveryCodes([]);
    } catch (err) {
      showToast(errorCopy('生成 2FA 密钥失败', '请刷新页面后重试', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const verify = async (disable = false) => {
    setBusy(disable ? 'disable' : 'verify');
    try {
      const data = await api<{ ok?: boolean; enabled?: boolean; recoveryCodes?: string[]; error?: string }>('POST', '/api/ext/ext-maintenance/totp/verify', { code: code.trim(), ...(disable ? { action: 'disable' } : {}) });
      if (data.ok === false) throw new Error(data.error || '验证码无效');
      setRecoveryCodes(Array.isArray(data.recoveryCodes) ? data.recoveryCodes : []);
      setCode('');
      setSetupData(null);
      await loadTotp();
      showToast(disable ? '已关闭 2FA' : '2FA 已启用，请保存恢复码', 'success');
    } catch (err) {
      showToast(errorCopy('2FA 验证失败', '请刷新页面后重试', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const createBackup = async () => {
    setBusy('backup');
    try {
      await api('POST', '/api/ext/ext-maintenance/backup', { redact });
      showToast('备份已创建并通过只读演练', 'success');
      void loadDiagnostics(true);
    } catch (err) {
      showToast(errorCopy('创建备份失败', '请查看演练结果并检查存储空间，已有备份不会被失败的新包替换', err), 'error');
    } finally {
      await loadBackups();
      setBusy('');
    }
  };

  const verifyBackup = async (entry: BackupEntry) => {
    setBusy(`verify:${entry.file}`);
    try {
      const data = await api<{ ok?: boolean; entries?: number; bytes?: number; error?: string; compatibility?: Compatibility }>('POST', `/api/ext/ext-maintenance/backups/${encodeURIComponent(entry.file)}/verify`, {}, slotHeaders(entry));
      if (data.ok === false) throw new Error(data.error || '校验失败');
      showToast(`完整性校验通过：${data.entries ?? 0} 个文件 / ${fmtBytes(data.bytes ?? 0)}。${data.compatibility?.message ?? '构建未核实。'}`, 'info');
    } catch (err) {
      showToast(errorCopy('备份校验未通过', '请检查备份原件与原安装的构建信息', err), 'error');
    } finally {
      await loadBackups();
      setBusy('');
    }
  };

  const downloadBackup = async (entry: BackupEntry, incremental = false) => {
    if (incremental && (!entry.sha256 || redact)) return;
    setBusy('download');
    try {
      const res = incremental ? await fetch('/api/ext/ext-maintenance/backup', {
        method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ baseSha256: entry.sha256 }),
      }) : await fetch(`/api/ext/ext-maintenance/backups/${encodeURIComponent(entry.file)}`, { headers: authHeaders(slotHeaders(entry)) });
      if (res.status === 409) {
        const detail = await res.json().catch(() => ({})) as { error?: string };
        await loadBackups();
        showToast(errorCopy('备份不可用', '请核对已刷新的列表', detail.error), 'error');
        return;
      }
      if (!res.ok || !res.headers.get('Content-Type')?.includes('application/gzip')) throw new Error(`下载失败（HTTP ${res.status}）`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = incremental ? `incremental-${entry.sha256?.slice(0, 12)}-${Date.now()}.tar.gz` : entry.file;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (err) {
      showToast(errorCopy('下载备份失败', '请刷新页面后重试', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const removeBackup = async (entry: BackupEntry) => {
    setBusy(`del:${entry.file}`);
    try {
      await api('DELETE', `/api/ext/ext-maintenance/backups/${encodeURIComponent(entry.file)}`, undefined, slotHeaders(entry));
      showToast('备份已删除', 'success');
      void loadDiagnostics(true);
    } catch (err) {
      showToast(errorCopy('删除备份失败', '请刷新页面后重试', err), 'error');
    } finally {
      setDeleteTarget(null);
      await loadBackups();
      setBusy('');
    }
  };

  const precheckSlotRestore = async (entry: BackupEntry) => {
    setBusy(`precheck:${entry.file}`);
    try {
      const res = await api<RestorePrecheck & { error?: string }>('POST', '/api/maintenance/restore/precheck', { file: entry.file }, slotHeaders(entry));
      validatePreview(res);
      setScope('');
      setRestorePreview({ ...res, sourceLabel: entry.file });
    } catch (err) {
      await loadBackups();
      showToast(errorCopy('恢复预检失败', '请先校验备份完整性后重试', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const precheckUploadedRestore = async (files: File[]) => {
    setBusy('precheck:upload');
    try {
      if (files.length > 2 || files.reduce((sum, f) => sum + f.size, 15) > 2 ** 31) throw new Error('请选择全量包或一对基准及增量包，合计不超过 2 GB');
      const first = files[0]!;
      const size = new DataView(new ArrayBuffer(4));
      size.setUint32(0, first.size);
      // Carrier 仅从已注册的流式插件路径识别二进制上传；JSON 槽位预检仍用控制台别名。
      const res = await fetch('/api/ext/ext-maintenance/restore/precheck', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { ...authHeaders(), 'Content-Type': 'application/octet-stream' },
        body: files.length === 1 ? first : new Blob(['KSH-PAIR-1:', size.buffer, ...files]),
      });
      const data = (await res.json().catch(() => ({}))) as RestorePrecheck & { error?: string };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      validatePreview(data);
      setScope('');
      setRestorePreview({ ...data, sourceLabel: files.map(file => file.name).join(' + ') });
    } catch (err) {
      showToast(errorCopy('上传备份预检失败', '请确认上传的是 Kenshio 生成的 .tar.gz 备份包', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const applyRestoreNow = async () => {
    if (!restorePreview || !scope || !restorePreview.diff) return;
    setBusy('restore:apply');
    try {
      await api('POST', '/api/maintenance/restore/apply', { stagingDir: restorePreview.stagingDir, scope });
      setRestorePreview(null);
      showToast('备份已应用，服务正在自动重启（稍后请重新登录）', 'success');
    } catch (err) {
      setRestorePreview(null);
      showToast(errorCopy('应用恢复失败', '请核对当前构建和日志后重新预检', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const runCleanup = async (target: 'cache' | 'logs' | 'traces' | 'all', label: string) => {
    setBusy(`cleanup:${target}`);
    try {
      const res = await api<{ ok?: boolean; reclaimedBytes?: number; error?: string }>('POST', '/api/ext/ext-maintenance/cleanup', { target });
      if (res.ok === false) throw new Error(res.error || '清理失败');
      await loadDiagnostics();
      showToast(`${label}完成，释放 ${fmtBytes(Number(res.reclaimedBytes ?? 0))}`, 'success');
    } catch (err) {
      showToast(errorCopy(`${label}失败`, '请稍后重试', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const exportDiagnostics = () => {
    if (!diagnostics) return;
    const blob = new Blob([`${JSON.stringify(diagnostics, null, 2)}\n`], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `kenshio-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('脱敏诊断 JSON 已导出', 'success');
  };

  if (section === 'security') {
    return (
      <div className="mx-auto max-w-4xl space-y-4">
        <div className="rounded-2xl border border-zinc-200/90 bg-white p-4 shadow-sm dark:border-zinc-800/90 dark:bg-zinc-950/70">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <span className="flex size-10 items-center justify-center rounded-xl bg-emerald-50 text-emerald-600 dark:bg-emerald-950/50 dark:text-emerald-300"><ShieldCheck className="size-5" /></span>
              <div>
                <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">两步验证</h2>
                <p className="mt-1 text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">为 WebUI 登录增加 6 位动态码；启用后请把恢复码离线保存，丢失将无法登录。</p>
              </div>
            </div>
            <span className={cn('rounded-full px-2 py-0.5 text-[12px]', totp.enabled ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-950/40 dark:text-emerald-300' : 'bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400')}>{totp.enabled ? '已启用' : '未启用'}</span>
          </div>

          {!totp.enabled ? (
            <div className="mt-4 space-y-3">
              {!setupData ? (
                <button type="button" disabled={busy === 'setup'} onClick={() => void setup()} className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-2 text-[13px] text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-950"><KeyRound className="size-3.5" />生成 2FA 密钥</button>
              ) : (
                <div className="space-y-3 rounded-xl border border-zinc-200 bg-zinc-50/60 p-3 dark:border-zinc-800 dark:bg-zinc-900/50">
                  <div className="text-[12px] text-zinc-500 dark:text-zinc-400">在验证器 App 中添加以下密钥，然后输入 6 位动态码完成启用：</div>
                  <code className="block break-all rounded-lg bg-white px-3 py-2 font-mono text-[13px] text-zinc-800 dark:bg-zinc-950 dark:text-zinc-200">{setupData.secret}</code>
                  {setupData.otpauthUrl && <div className="break-all text-[12px] text-zinc-400">{setupData.otpauthUrl}</div>}
                  <div className="flex gap-2">
                    <input value={code} onChange={(event) => setCode(event.target.value.replace(/[^\d]/g, '').slice(0, 6))} placeholder="6 位动态码" className="w-36 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 font-mono text-[13px] tracking-widest outline-none dark:border-zinc-800 dark:bg-zinc-900" />
                    <button type="button" disabled={busy === 'verify' || code.length !== 6} onClick={() => void verify()} className="rounded-lg bg-zinc-900 px-3 py-1.5 text-[13px] text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-950">{busy === 'verify' ? '验证中…' : '启用 2FA'}</button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="mt-4 space-y-3">
              <div className="text-[12px] text-zinc-500 dark:text-zinc-400">剩余恢复码：{totp.recoveryCodesRemaining} 个。轮换密钥或关闭 2FA 需先输入当前动态码。</div>
              <div className="flex flex-wrap gap-2">
                <input value={code} onChange={(event) => setCode(event.target.value.replace(/[^\d]/g, '').slice(0, 6))} placeholder="当前 6 位动态码" className="w-40 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 font-mono text-[13px] outline-none dark:border-zinc-800 dark:bg-zinc-900" />
                <button type="button" disabled={busy === 'disable' || code.length !== 6} onClick={() => void verify(true)} className="inline-flex items-center gap-1 rounded-lg border border-red-200 px-3 py-1.5 text-[13px] text-red-600 disabled:opacity-50 dark:border-red-900 dark:text-red-300"><AlertTriangle className="size-3.5" />关闭 2FA</button>
              </div>
            </div>
          )}

          {recoveryCodes.length > 0 && (
            <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3 dark:border-amber-900 dark:bg-amber-950/30">
              <div className="text-[13px] font-semibold text-amber-800 dark:text-amber-200">恢复码（仅显示一次）</div>
              <div className="mt-2 grid grid-cols-2 gap-1 font-mono text-[12px] text-amber-900 dark:text-amber-100 sm:grid-cols-3">{recoveryCodes.map((item) => <span key={item}>{item}</span>)}</div>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-5xl space-y-4">
      <div className="rounded-2xl border border-zinc-200/90 bg-white p-4 shadow-sm dark:border-zinc-800/90 dark:bg-zinc-950/70">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-1.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100"><DatabaseBackup className="size-4 text-zinc-400" />备份与恢复</h2>
            <p className="mt-1 text-[12px] text-zinc-500 dark:text-zinc-400">{summary && <>{summary.automatic ? '已配置每日自动备份' : '未启用自动备份'} · 最多保留 {maxKeep} 份{summary.lastFullAt && ` · 最近通过演练的全量包：${new Date(summary.lastFullAt).toLocaleString()}`}</>}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={restoreInputRef}
              type="file"
              multiple
              accept=".tar.gz,.tgz,.gz"
              className="hidden"
              onChange={(event) => {
                const files = Array.from(event.target.files ?? []);
                event.target.value = '';
                if (files.length) void precheckUploadedRestore(files);
              }}
            />
            <label className="flex items-center gap-1 text-[12px] text-zinc-500"><input type="checkbox" checked={redact} onChange={(event) => setRedact(event.target.checked)} />脱敏密钥</label>
            <button type="button" disabled={busy === 'precheck:upload'} onClick={() => restoreInputRef.current?.click()} className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-[12px] text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-900"><RotateCcw className="size-3" />上传恢复</button>
            <button type="button" disabled={busy === 'backup'} onClick={() => void createBackup()} className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-[var(--coss-brand)] px-3 py-1.5 text-[12px] text-[var(--coss-brand-btn-fg)] hover:bg-[var(--coss-brand-hover)] disabled:opacity-50"><Upload className="size-3" />立即备份</button>
            <button type="button" onClick={() => void loadBackups()} className="cursor-pointer rounded-lg border border-zinc-200 p-1.5 text-zinc-500 dark:border-zinc-800"><RefreshCw className="size-3.5" /></button>
          </div>
        </div>
        {summary?.attention.length ? <div role="status" className="mt-3 rounded-lg bg-amber-50 p-3 text-xs leading-5 text-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          {summary.attention.map(message => <p key={message}>{message}</p>)}
        </div> : null}
        <p className="mt-3 text-xs leading-5 text-zinc-500">{summary?.coverage ?? '热备不包含工作区目录和媒体原件。'}请另存重要工作文件和媒体原件。未脱敏包可能包含令牌；脱敏只处理 JSON，恢复时只能选记忆库。</p>
        <p className="text-xs leading-5 text-zinc-500">仅显示并轮换当前版本的备份。只读演练检查完整性，不证明来源可信。在线恢复和增量要求版本与构建标识一致。请先下载全量包，再选同一行「导出增量」；恢复时同时上传原始基准和增量包。旧包或提交未知时，请保留原安装、镜像摘要和数据，在隔离副本中人工核对。</p>
        {summary?.media && <p className="text-xs leading-5 text-zinc-500">最近通过演练的备份创建时，仅抽查已审核的独立公共素材：相符 {summary.media.matched}、缺失 {summary.media.missing}、不符 {summary.media.mismatch}、未核实 {summary.media.unchecked}。{summary.media.limited && '已达到抽查上限。'}不含会话素材和群共享副本。</p>}
        <div className="mt-3 space-y-1.5">
          {backups.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-200 py-8 text-center text-[13px] text-zinc-400 dark:border-zinc-800">{!summary || summary.attention.length ? '暂无可显示的备份' : summary.automatic ? '等待首次自动备份，也可立即备份' : '还没有备份；点击「立即备份」生成第一份热备'}</div>
          ) : backups.map((entry) => (
            <div key={entry.file} className="flex flex-wrap items-center gap-2 rounded-xl border border-zinc-200/80 px-3 py-2 text-[12px] dark:border-zinc-800">
              <HardDrive aria-hidden className="size-3.5 shrink-0 text-zinc-400" />
              <span className="min-w-0 basis-[calc(100%-1.5rem)] break-all font-mono text-zinc-700 sm:min-w-48 sm:flex-1 dark:text-zinc-300">{entry.file}</span>
              <span className="text-zinc-400">{new Date(entry.createdAt).toLocaleString()}</span>
              <span title={entry.drill ? `上次演练：${new Date(entry.drill.checkedAt).toLocaleString()}` : undefined} className={entry.state === 'passed' && entry.compatibility?.state === 'matched' ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}>
                {entry.state === 'passed' ? '上次只读演练通过' : entry.state === 'failed' ? '演练失败' : entry.state === 'changed' ? '已变化或缺失' : '未演练'}
              </span>
              <span className="tabular-nums text-zinc-400">{fmtBytes(entry.size)} · {entry.filesCount} 文件</span>
              {entry.redacted ? <span>已脱敏 · 仅记忆</span> : entry.sha256 && <button type="button" disabled={Boolean(busy) || redact || entry.compatibility?.state !== 'matched' || entry.state === 'changed' || entry.state === 'failed'} onClick={() => void downloadBackup(entry, true)} className="rounded border px-1.5 py-0.5 disabled:opacity-50">导出增量</button>}
              <button type="button" disabled={busy === `verify:${entry.file}`} onClick={() => void verifyBackup(entry)} className="cursor-pointer rounded border border-zinc-200 px-1.5 py-0.5 text-[12px] text-zinc-600 dark:border-zinc-800 dark:text-zinc-300"><CheckCircle2 className="inline size-3" /> 校验</button>
              <button type="button" disabled={busy === `precheck:${entry.file}` || entry.compatibility?.state !== 'matched'} onClick={() => void precheckSlotRestore(entry)} className="cursor-pointer rounded border border-amber-300/80 px-1.5 py-0.5 text-[12px] text-amber-700 disabled:opacity-50 dark:border-amber-800 dark:text-amber-300"><RotateCcw className="inline size-3" /> 恢复</button>
              <button type="button" onClick={() => void downloadBackup(entry)} className="cursor-pointer rounded border border-zinc-200 px-1.5 py-0.5 text-[12px] text-zinc-600 dark:border-zinc-800 dark:text-zinc-300"><Download className="inline size-3" /> 下载</button>
              <button type="button" aria-label={`删除备份 ${entry.file}`} disabled={Boolean(busy)} onClick={() => setDeleteTarget(entry)} className="cursor-pointer rounded border border-red-200 px-1.5 py-0.5 text-red-600 disabled:opacity-50 dark:border-red-900 dark:text-red-400"><Trash2 className="inline size-3" /> 删除</button>
              <p className={cn('basis-full break-words', entry.compatibility?.state === 'matched' ? 'text-zinc-500' : 'text-amber-700 dark:text-amber-300')} title={entry.build?.revision ?? undefined}>
                {buildLabel(entry.build)} · {entry.compatibility?.message ?? '构建未核实，请先校验。'}
              </p>
            </div>
          ))}
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-2xl border border-zinc-200/90 bg-white p-4 shadow-sm dark:border-zinc-800/90 dark:bg-zinc-950/70">
          <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-zinc-900 dark:text-zinc-100"><HardDrive className="size-3.5 text-zinc-400" />数据体积</h3>
          {!integrity?.sizes ? (
            <div className="py-8 text-center text-[13px] text-zinc-400">加载中…</div>
          ) : (
            <div className="mt-3 space-y-2 text-[12px]">
              <div className="flex justify-between text-zinc-500"><span>总占用</span><span className="font-mono text-zinc-800 dark:text-zinc-200">{fmtBytes(integrity.sizes.totalBytes)}</span></div>
              {([['memory', '记忆库 memory.db'], ['pluginData', '插件数据'], ['backups', '备份'], ['media', '媒体']] as const).map(([key, label]) => (
                <div key={key}>
                  <div className="flex justify-between"><span className="text-zinc-500">{label}</span><span className="tabular-nums text-zinc-400">{fmtBytes(integrity.sizes![key].bytes)} · {integrity.sizes![key].share}%</span></div>
                  <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800"><div className="h-full rounded-full bg-teal-600/80 dark:bg-teal-400/80" style={{ width: `${Math.max(2, integrity.sizes![key].share)}%` }} /></div>
                </div>
              ))}
              <div className="flex flex-wrap gap-1.5 border-t border-black/[0.06] pt-3 dark:border-white/[0.08]">
                {([
                  ['cache', '清理缓存'],
                  ['logs', '清理旧日志'],
                  ['traces', '清理旧追踪'],
                ] as const).map(([target, label]) => (
                  <button
                    key={target}
                    type="button"
                    disabled={busy === `cleanup:${target}`}
                    onClick={() => void runCleanup(target, label)}
                    className="cursor-pointer rounded-lg border border-zinc-200 px-2 py-1 text-[12px] text-zinc-600 hover:bg-zinc-50 disabled:opacity-40 dark:border-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-900"
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="rounded-2xl border border-zinc-200/90 bg-white p-4 shadow-sm dark:border-zinc-800/90 dark:bg-zinc-950/70">
          <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-zinc-900 dark:text-zinc-100"><DatabaseBackup className="size-3.5 text-zinc-400" />运行诊断</h3>
          {!diagnostics ? (
            <div className="py-8 text-center text-[13px] text-zinc-400">加载中…</div>
          ) : (
            <div className="mt-3 grid grid-cols-2 gap-2 text-[12px] text-zinc-500">
              <div>Node：<span className="font-mono text-zinc-800 dark:text-zinc-200">{diagnostics.env?.node ?? '—'}</span></div>
              <div>平台：<span className="font-mono text-zinc-800 dark:text-zinc-200">{diagnostics.env?.platform ?? '—'}/{diagnostics.env?.arch ?? '—'}</span></div>
              <div>运行：<span className="text-zinc-800 dark:text-zinc-200">{Math.floor((diagnostics.env?.uptimeSec ?? 0) / 60)} 分钟</span></div>
              <div>插件：<span className="text-zinc-800 dark:text-zinc-200">{diagnostics.plugins?.length ?? 0} 个</span></div>
              <div className="col-span-2">安全模式：<span className={diagnostics.env?.safeMode ? 'text-red-500' : 'text-emerald-600 dark:text-emerald-300'}>{diagnostics.env?.safeMode ? '已启用' : '正常'}</span></div>
              <div className="col-span-2 text-[12px] text-zinc-400">诊断数据已自动脱敏密钥，仅展示运行态与配置规模。</div>
            </div>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => void loadDiagnostics()} className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-zinc-200 px-2 py-1 text-[12px] text-zinc-600 dark:border-zinc-800 dark:text-zinc-300"><RefreshCw className="size-3" />刷新诊断</button>
            <button type="button" disabled={!diagnostics} onClick={exportDiagnostics} className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-zinc-200 px-2 py-1 text-[12px] text-zinc-600 disabled:opacity-40 dark:border-zinc-800 dark:text-zinc-300"><Download className="size-3" />导出脱敏 JSON</button>
          </div>
        </div>
      </div>

      <Modal
        open={Boolean(deleteTarget)}
        onOpenChange={open => { if (!open && !busy) setDeleteTarget(null); }}
        title="确认删除备份？"
        description="此操作不能撤销，不会删除在线数据。"
        size="sm"
        footer={<>
          <Button variant="outline" size="sm" disabled={Boolean(busy)} onClick={() => setDeleteTarget(null)}>取消</Button>
          <Button variant="destructive" size="sm" disabled={!deleteTarget || Boolean(busy)} loading={busy.startsWith('del:')}
            onClick={() => { if (deleteTarget && !busy) void removeBackup(deleteTarget); }}>确认删除</Button>
        </>}
      >
        {deleteTarget && <div className="space-y-2 text-[13px]">
          <p className="break-all font-mono">{deleteTarget.file}</p>
          <p>{new Date(deleteTarget.createdAt).toLocaleString()} · {fmtBytes(deleteTarget.size)}</p>
          {!deleteTarget.redacted && <p>依赖这份全量包的增量不能单独恢复。请先确认已另存原包。</p>}
        </div>}
      </Modal>

      <Modal
        open={Boolean(restorePreview)}
        onOpenChange={(open) => { if (!open && busy !== 'restore:apply') setRestorePreview(null); }}
        title="确认恢复备份？"
        description={restorePreview ? `来源：${restorePreview.sourceLabel} · 恢复完成后将自动重启服务并吊销旧会话` : undefined}
        size="md"
        footer={
          <>
            <Button variant="outline" size="sm" disabled={busy === 'restore:apply'} onClick={() => setRestorePreview(null)}>取消</Button>
            <Button variant="destructive" size="sm" disabled={!scope || !restorePreview?.diff} loading={busy === 'restore:apply'} onClick={() => void applyRestoreNow()}>确认恢复并重启</Button>
          </>
        }
      >
        {restorePreview && (
          <div className="space-y-3 text-[13px]">
            <div className="grid grid-cols-2 gap-2 rounded-xl bg-zinc-50 p-3 text-[12px] dark:bg-white/[0.03]">
              <div>备份版本：<span className="font-mono">{restorePreview.manifest.kenshioVersion}</span></div>
              <div>包含文件：<span className="font-mono">{restorePreview.files.length} 个</span></div>
              <div>数据库文件：<span className="font-mono">{restorePreview.sqliteFiles.length} 个</span></div>
              <div>已脱敏密钥：<span className="font-mono">{restorePreview.manifest.redacted ? '是' : '否'}</span></div>
              <div className="col-span-2 break-all">{buildLabel(restorePreview.manifest.build)} · {restorePreview.compatibility.message}</div>
              <div className="col-span-2">根配置 {restorePreview.manifest.coverage.rootJson} 个，插件文件 {restorePreview.manifest.coverage.pluginFiles} 个，其中 {restorePreview.manifest.coverage.unversionedPluginFiles} 个格式版本未知。仅核对文件标记，不保证插件兼容。
                {Object.entries(restorePreview.manifest.coverage.pluginDataVersions).map(([file, version]) => <p key={file} className="break-all">{file} · v{version}</p>)}
                <p className="break-all">插件表版本标记：{Object.entries(restorePreview.manifest.sqlitePluginVersions ?? {}).map(([id, version]) => `${id} v${version}`).join('、') || '未发现可核实标记'}</p>
              </div>
            </div>
            <label className="block">恢复范围{restorePreview.incremental && ' · 已合并增量'}
              <select className="mt-1 w-full rounded-lg border bg-transparent p-2" disabled={busy === 'restore:apply'} value={scope} onChange={event => setScope(event.target.value as Scope | '')}>
                <option value="">请选择范围</option>
                {(Object.keys(scopes) as Scope[]).map(value => <option key={value} value={value} disabled={Boolean(restorePreview.manifest.redacted && value !== 'memory') || (value === 'plugins' && !restorePreview.files.some(f => f.startsWith('plugin-data/'))) || (value === 'config' && !restorePreview.files.some(f => !f.includes('/') && f.endsWith('.json')))}>{scopes[value]}</option>)}
              </select>
            </label>
            <div className="space-y-2 text-xs">
              <p>全量差异：{(Object.keys(statuses) as Change[]).map(key => `${statuses[key]} ${restorePreview.diff.totals[key]}`).join(' · ')}</p>
              <p>以下从前 300 个非相同项按范围筛选。运行中数据库或超出比对预算的文件未比对，选中后仍会覆盖。</p>
              <ul className="max-h-36 overflow-auto rounded-lg bg-zinc-100 p-2 dark:bg-zinc-900">{restorePreview.diff.items.filter(item => !scope || scope === 'all' || (item.scope === scope && !(scope === 'config' && item.status === 'removed'))).map(item => <li key={item.path} className="break-all">{statuses[item.status]} · {item.path}</li>)}</ul>
            </div>
            <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
              后端保留回滚目录。所有范围均会吊销登录与设备信任并重启；全量替换会移除备份中不存在的根配置和插件文件，替换插件目录也会移除多余的插件文件。
            </p>
          </div>
        )}
      </Modal>
    </div>
  );
}
