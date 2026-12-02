import * as React from 'react';
import { AlertTriangle, CheckCircle2, DatabaseBackup, Download, HardDrive, KeyRound, RefreshCw, ShieldCheck, Trash2, Upload } from 'lucide-react';
import { api, authHeaders, cn, errorCopy } from '../lib/utils';

interface BackupEntry {
  slot: number;
  file: string;
  createdAt: string;
  size: number;
  filesCount: number;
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
  const [backups, setBackups] = React.useState<BackupEntry[]>([]);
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
      const data = await api<{ backups?: BackupEntry[]; maxBackupKeep?: number }>('GET', '/api/ext/ext-maintenance/backups');
      setBackups(Array.isArray(data.backups) ? data.backups : []);
      setMaxKeep(data.maxBackupKeep ?? 0);
    } catch (err) {
      showToast(errorCopy('读取备份列表失败', '请刷新页面后重试', err), 'error');
    }
  }, [showToast]);

  const loadDiagnostics = React.useCallback(async () => {
    try {
      const [diag, integ] = await Promise.all([
        api<Diagnostics>('GET', '/api/ext/ext-maintenance/diagnostics'),
        api<Integrity>('POST', '/api/ext/ext-maintenance/integrity-check', {}),
      ]);
      setDiagnostics(diag);
      setIntegrity(integ);
    } catch (err) {
      showToast(errorCopy('读取诊断信息失败', '请刷新页面后重试', err), 'error');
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
      await loadBackups();
      showToast('备份已创建', 'success');
    } catch (err) {
      showToast(errorCopy('创建备份失败', '请刷新页面后重试', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const verifyBackup = async (entry: BackupEntry) => {
    setBusy(`verify:${entry.file}`);
    try {
      const data = await api<{ ok?: boolean; entries?: number; bytes?: number; matchesManifest?: boolean | null; error?: string }>('POST', `/api/ext/ext-maintenance/backups/${encodeURIComponent(entry.file)}/verify`, {});
      if (data.ok === false) throw new Error(data.error || '校验失败');
      showToast(`校验通过：${data.entries ?? 0} 个文件 / ${fmtBytes(data.bytes ?? 0)}${data.matchesManifest === false ? '（清单数量不一致）' : ''}`, 'success');
    } catch (err) {
      showToast(errorCopy('备份校验失败', '请刷新页面后重试', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const downloadBackup = async (entry: BackupEntry) => {
    try {
      const res = await fetch(`/api/ext/ext-maintenance/backups/${encodeURIComponent(entry.file)}`, { headers: authHeaders() });
      if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = entry.file;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (err) {
      showToast(errorCopy('下载备份失败', '请刷新页面后重试', err), 'error');
    }
  };

  const removeBackup = async (entry: BackupEntry) => {
    setBusy(`del:${entry.file}`);
    try {
      await api('DELETE', `/api/ext/ext-maintenance/backups/${encodeURIComponent(entry.file)}`);
      await loadBackups();
      showToast('备份已删除', 'success');
    } catch (err) {
      showToast(errorCopy('删除备份失败', '请刷新页面后重试', err), 'error');
    } finally {
      setBusy('');
    }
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
            <p className="mt-1 text-[12px] text-zinc-500 dark:text-zinc-400">热备包含 memory.db 与 plugin-data，不含媒体大文件；保留最近 {maxKeep} 份。</p>
          </div>
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1 text-[12px] text-zinc-500"><input type="checkbox" checked={redact} onChange={(event) => setRedact(event.target.checked)} />脱敏密钥</label>
            <button type="button" disabled={busy === 'backup'} onClick={() => void createBackup()} className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-3 py-1.5 text-[12px] text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-950"><Upload className="size-3" />立即备份</button>
            <button type="button" onClick={() => void loadBackups()} className="rounded-lg border border-zinc-200 p-1.5 text-zinc-500 dark:border-zinc-800"><RefreshCw className="size-3.5" /></button>
          </div>
        </div>
        <div className="mt-3 space-y-1.5">
          {backups.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-200 py-8 text-center text-[13px] text-zinc-400 dark:border-zinc-800">还没有备份；点击「立即备份」生成第一份热备</div>
          ) : backups.map((entry) => (
            <div key={entry.file} className="flex flex-wrap items-center gap-2 rounded-xl border border-zinc-200/80 px-3 py-2 text-[12px] dark:border-zinc-800">
              <HardDrive className="size-3.5 text-zinc-400" />
              <span className="min-w-0 flex-1 truncate font-mono text-zinc-700 dark:text-zinc-300">{entry.file}</span>
              <span className="text-zinc-400">{new Date(entry.createdAt).toLocaleString()}</span>
              <span className="text-zinc-400">{fmtBytes(entry.size)} · {entry.filesCount} 文件</span>
              <button type="button" disabled={busy === `verify:${entry.file}`} onClick={() => void verifyBackup(entry)} className="rounded border border-zinc-200 px-1.5 py-0.5 text-[12px] text-zinc-600 dark:border-zinc-800 dark:text-zinc-300"><CheckCircle2 className="inline size-3" /> 校验</button>
              <button type="button" onClick={() => void downloadBackup(entry)} className="rounded border border-zinc-200 px-1.5 py-0.5 text-[12px] text-zinc-600 dark:border-zinc-800 dark:text-zinc-300"><Download className="inline size-3" /> 下载</button>
              <button type="button" disabled={busy === `del:${entry.file}`} onClick={() => void removeBackup(entry)} className="rounded border border-red-200 px-1.5 py-0.5 text-red-500 dark:border-red-900"><Trash2 className="inline size-3" /></button>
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
                  <div className="flex justify-between"><span className="text-zinc-500">{label}</span><span className="text-zinc-400">{fmtBytes(integrity.sizes![key].bytes)} · {integrity.sizes![key].share}%</span></div>
                  <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800"><div className="h-full rounded-full bg-sky-500/80" style={{ width: `${Math.max(2, integrity.sizes![key].share)}%` }} /></div>
                </div>
              ))}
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
          <button type="button" onClick={() => void loadDiagnostics()} className="mt-3 inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2 py-1 text-[12px] text-zinc-500 dark:border-zinc-800"><RefreshCw className="size-3" />刷新诊断</button>
        </div>
      </div>
    </div>
  );
}
