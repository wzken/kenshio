import * as React from 'react';
import {
  AlertTriangle,
  Clock,
  Globe,
  HardDrive,
  KeyRound,
  Lock,
  Plus,
  Power,
  Save,
  Shield,
  ShieldAlert,
  Trash2,
  Users,
} from 'lucide-react';
import {
  Badge,
  Button,
  CardDescription,
  CardTitle,
  EmptyState,
  Input,
  Modal,
  PasswordInput,
  Select,
  Switch,
  Textarea,
} from '../components/ui/coss';
import { api, cn, errorCopy, formatUptime, setAuthToken } from '../lib/utils';
import { SECRET_PLACEHOLDER } from '../lib/secret-placeholder';
import { AppearancePanel } from './AppearancePanel';
import { UpdateCard } from '../components/StudioUpdates';
import { SecurityMaintenancePanel } from './SecurityMaintenancePanel';
import type { TextureMode } from '../lib/palettes';
import type {
  AdminEntry,
  StatusData,
  SystemSettings,
} from '../types';

export interface SystemViewProps {
  systemSettings: SystemSettings;
  admins: AdminEntry[];
  status: StatusData;
  onReload: () => Promise<void>;
  onShowUpdates?: () => void;
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
  subTab?: string;
  paletteId?: string;
  theme?: 'light' | 'dark';
  textureMode?: TextureMode;
  onSelectPalette?: (id: string) => void;
  onToggleTheme?: (next: 'light' | 'dark') => void;
  onChangeTextureMode?: (mode: TextureMode) => void;
}

const TIMEZONE_PRESETS = [
  { value: 'Asia/Shanghai', label: 'Asia/Shanghai（北京/上海）' },
  { value: 'UTC', label: 'UTC（协调世界时）' },
  { value: 'America/New_York', label: 'America/New_York（纽约）' },
  { value: 'Europe/London', label: 'Europe/London（伦敦）' },
  { value: 'Asia/Tokyo', label: 'Asia/Tokyo（东京）' },
];

const CACHE_PRESETS = [128, 256, 512, 1024, 2048];

const DEFAULT_PLATFORMS = [
  { value: 'onebot', label: 'QQ · 默认实例' },
  { value: 'telegram', label: 'Telegram · 默认实例' },
  { value: 'webchat', label: '网页测试台' },
];

interface SystemDraft {
  timezone: string;
  cacheMaxMb: number;
  hfMirror: string;
  httpProxy: string;
  noProxyText: string;
  trustProxyHeaders: boolean;
  maxAttempts: number;
  windowSec: number;
  blockSec: number;
}

function buildSystemDraft(s: SystemSettings): SystemDraft {
  const rl = s.authRateLimit;
  const derivedWindowSec =
    typeof rl?.windowSec === 'number' && rl.windowSec > 0
      ? Math.round(rl.windowSec)
      : Math.max(1, Math.round((rl?.windowMs ?? 900_000) / 1000));
  const derivedBlockSec =
    typeof rl?.blockSec === 'number' && rl.blockSec > 0
      ? Math.round(rl.blockSec)
      : derivedWindowSec;
  return {
    timezone: s.timezone || 'Asia/Shanghai',
    cacheMaxMb: typeof s.cacheMaxMb === 'number' && Number.isFinite(s.cacheMaxMb) ? s.cacheMaxMb : 512,
    hfMirror: s.hfMirror ?? '',
    httpProxy: s.httpProxy ?? '',
    noProxyText: Array.isArray(s.noProxy) ? s.noProxy.join('\n') : '',
    trustProxyHeaders: Boolean(s.trustProxyHeaders),
    maxAttempts:
      typeof rl?.maxAttempts === 'number' && rl.maxAttempts >= 1 ? Math.floor(rl.maxAttempts) : 5,
    windowSec: derivedWindowSec,
    blockSec: derivedBlockSec,
  };
}

export function SystemView({
  systemSettings,
  admins,
  status,
  onReload,
  onShowUpdates,
  showToast,
  subTab,
  paletteId = 'graphite',
  theme = 'light',
  textureMode = 'subtle',
  onSelectPalette,
  onToggleTheme,
  onChangeTextureMode,
}: SystemViewProps) {
  const adminPlatforms = [...DEFAULT_PLATFORMS, ...(status.connections ?? [])
    .filter(c => !DEFAULT_PLATFORMS.some(item => item.value === c.adapter))
    .map(c => ({ value: c.adapter, label: `${c.name} · ${c.adapter}` }))];
  const [draft, setDraft] = React.useState<SystemDraft>(() => buildSystemDraft(systemSettings));
  const [systemDirty, setSystemDirty] = React.useState(false);
  const [newPassword, setNewPassword] = React.useState('');
  const [confirmPassword, setConfirmPassword] = React.useState('');
  const [savingSystem, setSavingSystem] = React.useState(false);

  const [adminsDraft, setAdminsDraft] = React.useState<AdminEntry[]>(() =>
    admins.map((a) => ({ ...a })),
  );
  const [adminsDirty, setAdminsDirty] = React.useState(false);
  const [savingAdmins, setSavingAdmins] = React.useState(false);
  const [restarting, setRestarting] = React.useState(false);
  const [confirmRestartOpen, setConfirmRestartOpen] = React.useState(false);

  React.useEffect(() => {
    if (!systemDirty) {
      setDraft(buildSystemDraft(systemSettings));
    }
  }, [systemSettings, systemDirty]);

  React.useEffect(() => {
    if (!adminsDirty) {
      setAdminsDraft(admins.map((a) => ({ ...a })));
    }
  }, [admins, adminsDirty]);

  const updateDraft = <K extends keyof SystemDraft>(key: K, val: SystemDraft[K]) => {
    setDraft((prev) => ({ ...prev, [key]: val }));
    setSystemDirty(true);
  };

  const saveSystem = async () => {
    const trimmedPass = newPassword.trim();
    if (trimmedPass && adminsDirty) {
      showToast('修改密码会退出登录，请先保存管理员白名单', 'error');
      return;
    }
    if (trimmedPass) {
      if (trimmedPass.length < 4) {
        showToast('新管理员密码太短，请至少输入 4 位字符后再保存', 'error');
        return;
      }
      if (confirmPassword && confirmPassword.trim() !== trimmedPass) {
        showToast('两次输入的新密码不一致，请重新输入后再保存', 'error');
        return;
      }
    }
    if (!Number.isFinite(draft.cacheMaxMb) || draft.cacheMaxMb < 16) {
      showToast('缓存体积上限不能小于 16 MB，请调大后再保存', 'error');
      return;
    }
    if (!Number.isFinite(draft.maxAttempts) || draft.maxAttempts < 1) {
      showToast('最大失败次数至少为 1，请修改后再保存', 'error');
      return;
    }
    if (!Number.isFinite(draft.windowSec) || draft.windowSec < 1) {
      showToast('时间窗口至少为 1 秒，请修改后再保存', 'error');
      return;
    }
    if (!Number.isFinite(draft.blockSec) || draft.blockSec < 1) {
      showToast('封禁时长至少为 1 秒，请修改后再保存', 'error');
      return;
    }
    const proxy = draft.httpProxy.trim();
    if (proxy && proxy !== SECRET_PLACEHOLDER) {
      try {
        const url = new URL(proxy);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('proxy protocol');
      } catch {
        showToast('HTTP 代理需填写完整的 http:// 或 https:// 地址', 'error');
        return;
      }
    }

    setSavingSystem(true);
    try {
      const effectiveWindowSec = Math.max(1, Math.floor(draft.windowSec));
      const effectiveBlockSec = Math.max(1, Math.floor(draft.blockSec));
      const payload: Record<string, unknown> = {
        timezone: draft.timezone.trim() || 'Asia/Shanghai',
        cacheMaxMb: Math.floor(draft.cacheMaxMb),
        hfMirror: draft.hfMirror.trim(),
        httpProxy: proxy,
        noProxy: draft.noProxyText
          .split(/[\n,，]+/)
          .map((item) => item.trim())
          .filter(Boolean),
        trustProxyHeaders: draft.trustProxyHeaders,
        authRateLimit: {
          maxAttempts: Math.floor(draft.maxAttempts),
          windowMs: Math.max(1000, effectiveWindowSec * 1000),
          windowSec: effectiveWindowSec,
          blockSec: effectiveBlockSec,
        },
      };
      if (trimmedPass) {
        payload.newPassword = trimmedPass;
      }

      await api('PUT', '/api/system', payload);
      setNewPassword('');
      setConfirmPassword('');

      if (trimmedPass) {
        setAuthToken('');
        showToast('控制台密码已修改，旧会话已吊销，请重新登录', 'success');
        window.dispatchEvent(new CustomEvent('kenshio:unauthorized'));
        return;
      }

      try {
        await onReload();
      } catch {
        showToast('系统设置已保存，但刷新失败，请刷新页面核对', 'error');
        return;
      }
      setSystemDirty(false);
      showToast('系统设置已保存', 'success');
    } catch (err) {
      showToast(
        errorCopy('保存系统设置失败', '请检查填写项后重试；若仍失败，查看「实时日志」', err),
        'error',
      );
    } finally {
      setSavingSystem(false);
    }
  };

  const addAdminRow = (platform = 'onebot', uid = '') => {
    setAdminsDraft((prev) => [...prev, { platform, uid }]);
    setAdminsDirty(true);
  };

  const updateAdminRow = (idx: number, patch: Partial<AdminEntry>) => {
    setAdminsDraft((prev) => {
      const next = [...prev];
      next[idx] = { ...next[idx], ...patch };
      return next;
    });
    setAdminsDirty(true);
  };

  const removeAdminRow = (idx: number) => {
    setAdminsDraft((prev) => prev.filter((_, i) => i !== idx));
    setAdminsDirty(true);
  };

  const saveAdmins = async () => {
    setSavingAdmins(true);
    try {
      const cleaned = adminsDraft
        .map((a) => ({ platform: a.platform.trim(), uid: a.uid.trim() }))
        .filter((a) => a.platform && a.uid);
      await api('PUT', '/api/admins', { admins: cleaned });
      try {
        await onReload();
      } catch {
        showToast('管理员白名单已保存，但刷新失败，请刷新页面核对', 'error');
        return;
      }
      setAdminsDirty(false);
      showToast(`管理员白名单已保存（共 ${cleaned.length} 项）`, 'success');
    } catch (err) {
      showToast(errorCopy('保存管理员白名单失败', '请检查平台与用户 ID 后重试', err), 'error');
    } finally {
      setSavingAdmins(false);
    }
  };

  const triggerRestart = () => {
    setConfirmRestartOpen(true);
  };

  const confirmRestart = async () => {
    setConfirmRestartOpen(false);
    setRestarting(true);
    try {
      await api('POST', '/api/system/restart');
      showToast('已发送重启指令，服务会在数十秒内恢复', 'success');
    } catch (err) {
      showToast(errorCopy('重启请求发送失败', '请稍后重试，或查看「实时日志」了解原因', err), 'error');
    } finally {
      setRestarting(false);
    }
  };

  const hasWebAdmin = adminsDraft.some(
    (a) => a.platform.trim() === 'webchat' && a.uid.trim() === 'web-admin',
  );

  if (subTab === 'appearance') {
    return (
      <AppearancePanel
        paletteId={paletteId}
        theme={theme}
        textureMode={textureMode}
        onSelectPalette={(id) => onSelectPalette?.(id)}
        onToggleTheme={(next) => onToggleTheme?.(next)}
        onChangeTextureMode={(mode) => onChangeTextureMode?.(mode)}
      />
    );
  }
  if (subTab === 'security') {
    return <SecurityMaintenancePanel section="security" showToast={showToast} />;
  }
  if (subTab === 'maintenance') {
    return <div className="mx-auto max-w-5xl space-y-4">
      <UpdateCard />
      {status.routeOwners.includes('ext-maintenance') && <SecurityMaintenancePanel section="maintenance" showToast={showToast} />}
    </div>;
  }

  return (
    <fieldset disabled={savingSystem || savingAdmins} data-config-dirty={systemDirty || adminsDirty || Boolean(newPassword || confirmPassword) || savingSystem || savingAdmins} className="mx-auto min-w-0 max-w-5xl space-y-5 pb-16">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <h1 className="text-[20px] font-semibold tracking-[-0.02em] text-[var(--coss-text)]">
              系统设置
            </h1>
            {(systemDirty || Boolean(newPassword.trim())) && (
              <Badge variant="warning" size="xs">
                系统配置待保存
              </Badge>
            )}
          </div>
          <p className="mt-1 text-[13px] text-[var(--coss-muted)]">
            时区、缓存、网络代理与管理员安全设置
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button variant="default" size="sm" loading={savingSystem} onClick={() => void saveSystem()}>
            <Save className="size-3.5" />
            保存系统设置
          </Button>
        </div>
      </div>

      {/* Card 1: Basic & Storage */}
      <section className="rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-5 shadow-[var(--coss-shadow-xs)] space-y-4">
        <div>
          <CardTitle className="flex items-center gap-2">
            <Clock className="size-4 text-[var(--coss-brand-fg)]" />
            基础与存储治理
          </CardTitle>
          <CardDescription>
            时间感知与日志显示使用这个时区；定时任务、主动回复等可在各自的扩展页单独设置
          </CardDescription>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          {/* Timezone */}
          <div className="space-y-2">
            <label className="text-[13px] font-medium text-[var(--coss-text)]" title="配置键：timezone">
              时间感知时区
            </label>
            <div className="flex flex-wrap gap-1.5">
              {TIMEZONE_PRESETS.map((tz) => {
                const active = draft.timezone === tz.value;
                return (
                  <button
                    key={tz.value}
                    type="button"
                    onClick={() => updateDraft('timezone', tz.value)}
                    className={cn(
                      'rounded-lg border px-2 py-1 text-[12px] font-medium transition-colors cursor-pointer',
                      active
                        ? 'border-[var(--coss-brand)] bg-[var(--coss-brand)] text-[var(--coss-brand-btn-fg)]'
                        : 'border-[var(--coss-border)] bg-[var(--coss-surface-subtle)] text-[var(--coss-muted)] hover:border-[var(--coss-brand-border)] hover:text-[var(--coss-text)]',
                    )}
                  >
                    {tz.value}
                  </button>
                );
              })}
            </div>
            <Input
              inputSize="sm"
              value={draft.timezone}
              onChange={(e) => updateDraft('timezone', e.target.value)}
              placeholder="自定义 IANA 时区，如 Asia/Shanghai"
              className="font-mono"
            />
          </div>

          {/* Cache Max MB */}
          <div className="space-y-2">
            <label className="text-[13px] font-medium text-[var(--coss-text)] flex items-center gap-1.5" title="配置键：cacheMaxMb">
              <HardDrive className="size-3.5 text-[var(--coss-muted)]" />
              缓存体积上限 (MB)
            </label>
            <div className="flex flex-wrap gap-1.5">
              {CACHE_PRESETS.map((mb) => (
                <button
                  key={mb}
                  type="button"
                  onClick={() => updateDraft('cacheMaxMb', mb)}
                  className={cn(
                    'rounded-lg border px-2 py-1 font-mono text-[12px] transition-colors cursor-pointer',
                    draft.cacheMaxMb === mb
                      ? 'border-[var(--coss-brand)] bg-[var(--coss-brand)] text-[var(--coss-brand-btn-fg)]'
                      : 'border-[var(--coss-border)] bg-[var(--coss-surface-subtle)] text-[var(--coss-muted)] hover:border-[var(--coss-brand-border)] hover:text-[var(--coss-text)]',
                  )}
                >
                  {mb} MB
                </button>
              ))}
            </div>
            <Input
              type="number"
              inputSize="sm"
              min={16}
              step={32}
              value={draft.cacheMaxMb}
              onChange={(e) => updateDraft('cacheMaxMb', Number(e.target.value))}
              className="max-w-xs font-mono"
            />
            <p className="text-[12px] text-[var(--coss-muted)]">
              超出上限后核心自动按 LRU 清理插件可丢弃缓存文件（最小值 16 MB）
            </p>
          </div>
        </div>
      </section>

      {/* Card 2: Network Mirror */}
      <section className="rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-5 shadow-[var(--coss-shadow-xs)] space-y-4">
        <div>
          <CardTitle className="flex items-center gap-2">
            <Globe className="size-4 text-[var(--coss-brand-fg)]" />
            网络与模型镜像
          </CardTitle>
          <CardDescription>
            统一配置内置模型下载镜像，以及模型请求和联网搜索使用的 HTTP 代理
          </CardDescription>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label className="text-[13px] font-medium text-[var(--coss-text)]" title="配置键：hfMirror">
              HuggingFace 模型镜像
            </label>
            <Input
              inputSize="sm"
              value={draft.hfMirror}
              onChange={(e) => updateDraft('hfMirror', e.target.value)}
              placeholder="例如 https://hf-mirror.com（加速内置向量模型下载）"
              className="font-mono"
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-[13px] font-medium text-[var(--coss-text)]" title="配置键：httpProxy">
              HTTP 代理
            </label>
            <PasswordInput
              inputSize="sm"
              aria-label="HTTP 代理"
              value={draft.httpProxy === SECRET_PLACEHOLDER ? '' : draft.httpProxy}
              onChange={(e) => updateDraft('httpProxy', e.target.value)}
              placeholder={draft.httpProxy === SECRET_PLACEHOLDER ? '已设置，输入新地址可替换' : '例如 http://127.0.0.1:7890'}
              className="font-mono"
            />
            {draft.httpProxy && (
              <Button type="button" variant="ghost" size="sm" onClick={() => updateDraft('httpProxy', '')}>清除代理</Button>
            )}
            <p className="text-[12px] text-[var(--coss-muted)]">
              仅支持 http:// 或 https://（不支持 SOCKS）；模型请求与联网搜索共用，保存后立即应用
            </p>
          </div>
          <div className="space-y-1.5 md:col-span-2">
            <label className="text-[13px] font-medium text-[var(--coss-text)]" title="配置键：noProxy">
              不走代理的地址
            </label>
            <Textarea
              rows={3}
              value={draft.noProxyText}
              onChange={(e) => updateDraft('noProxyText', e.target.value)}
              placeholder={'每行或逗号分隔，例如：\nlocalhost\n127.0.0.1\n10.*\n192.168.*'}
              className="text-[13px] font-mono"
            />
          </div>
        </div>
      </section>

      {/* Card 3: Security & Brute-force Protection */}
      <section className="rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-5 shadow-[var(--coss-shadow-xs)] space-y-5">
        <div>
          <CardTitle className="flex items-center gap-2">
            <Shield className="size-4 text-[var(--coss-brand-fg)]" />
            控制台安全与登录保护
          </CardTitle>
          <CardDescription>
            管理管理员密码、来源 IP 识别与登录频率保护
          </CardDescription>
        </div>

        <div className="space-y-5">
          {/* Password Change */}
          <div className="space-y-3 border-t border-[var(--coss-border)] pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--coss-text)]">
                <KeyRound className="size-3.5 text-[var(--coss-muted)]" />
                修改控制台管理员密码
              </div>
              <Badge variant={systemSettings.hasPassword ? 'success' : 'secondary'} size="xs">
                <Lock className="size-2.5" />
                {systemSettings.hasPassword ? '已设置管理员密码' : '未设置密码'}
              </Badge>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-[12px] text-[var(--coss-muted)]">新密码（留空则不修改）</label>
                <PasswordInput
                  inputSize="sm"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="至少 4 位字符"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[12px] text-[var(--coss-muted)]">确认新密码</label>
                <PasswordInput
                  inputSize="sm"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="再次输入新密码"
                />
              </div>
            </div>
            <p className="text-[12px] text-amber-600 dark:text-amber-400 flex items-center gap-1.5">
              <AlertTriangle className="size-3.5 shrink-0" />
              安全提示：修改密码并保存后，所有已登录的会话都会失效，需要重新登录。
            </p>
          </div>

          {/* Trust Proxy Headers */}
          <div className="flex items-start justify-between gap-4 rounded-[12px] bg-[var(--coss-surface-subtle)] px-4 py-3">
            <div className="space-y-0.5">
              <div className="text-[13px] font-medium text-[var(--coss-text)]" title="配置键：trustProxyHeaders">
                信任反向代理来源 IP 头（X-Forwarded-For）
              </div>
              <p className="text-[12px] text-[var(--coss-muted)]">
                仅在通过 Nginx / Caddy / Cloudflare 等可信代理暴露控制台时开启，用于准确识别访问来源。直连公网时请保持关闭。
              </p>
            </div>
            <Switch
              checked={draft.trustProxyHeaders}
              onCheckedChange={(v) => updateDraft('trustProxyHeaders', v)}
            />
          </div>

          {/* Auth Rate Limit */}
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--coss-text)]" title="配置键：authRateLimit">
              <ShieldAlert className="size-3.5 text-[var(--coss-muted)]" />
              登录防爆破策略
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="space-y-1">
                <label className="text-[12px] text-[var(--coss-muted)]" title="配置键：windowSec">
                  统计时间窗口（秒）
                </label>
                <Input
                  type="number"
                  inputSize="sm"
                  min={1}
                  value={draft.windowSec}
                  onChange={(e) => {
                    const nextSec = Number(e.target.value) || 1;
                    setDraft((prev) => ({
                      ...prev,
                      windowSec: nextSec,
                      blockSec: prev.blockSec === prev.windowSec ? nextSec : prev.blockSec,
                    }));
                    setSystemDirty(true);
                  }}
                  className="font-mono"
                />
                <p className="text-[12px] text-[var(--coss-muted)]">
                  约 {Math.round((draft.windowSec / 60) * 10) / 10} 分钟内统计连续失败次数
                </p>
              </div>

              <div className="space-y-1">
                <label className="text-[12px] text-[var(--coss-muted)]" title="配置键：maxAttempts">
                  最大允许失败次数
                </label>
                <Input
                  type="number"
                  inputSize="sm"
                  min={1}
                  value={draft.maxAttempts}
                  onChange={(e) => updateDraft('maxAttempts', Number(e.target.value) || 1)}
                  className="font-mono"
                />
                <p className="text-[12px] text-[var(--coss-muted)]">窗口内连续失败达到此次数后暂时锁定</p>
              </div>

              <div className="space-y-1">
                <label className="text-[12px] text-[var(--coss-muted)]" title="配置键：blockSec">
                  冷却封禁时长（秒）
                </label>
                <Input
                  type="number"
                  inputSize="sm"
                  min={1}
                  value={draft.blockSec}
                  onChange={(e) => updateDraft('blockSec', Number(e.target.value) || 1)}
                  className="font-mono"
                />
                <p className="text-[12px] text-[var(--coss-muted)]">触发防爆破限制后的冷却时长</p>
              </div>
            </div>
          </div>

          <div className="flex justify-end pt-3 border-t border-[var(--coss-border)]">
            <Button variant="default" size="sm" loading={savingSystem} onClick={() => void saveSystem()}>
              <Save className="size-3.5" />
              保存全部系统设置
            </Button>
          </div>
        </div>
      </section>

      {/* Card 4: Bot Admins Whitelist */}
      <section className="rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-5 shadow-[var(--coss-shadow-xs)] space-y-4">
        <div>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <CardTitle className="flex items-center gap-2">
                <Users className="size-4 text-[var(--coss-brand-fg)]" />
                机器人管理员
                <Badge variant="secondary" size="xs" className="font-mono">
                  {adminsDraft.length}
                </Badge>
              </CardTitle>
              <CardDescription>
                管理员按机器人实例和用户 ID 授权。不同账号不共用授权，QQ 群主或群管不会自动获得权限。
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {!hasWebAdmin && (
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => addAdminRow('webchat', 'web-admin')}
                >
                  <Plus className="size-3.5" />
                  快捷添加 web-admin
                </Button>
              )}
              <Button variant="outline" size="xs" onClick={() => addAdminRow('onebot', '')}>
                <Plus className="size-3.5" />
                添加管理员
              </Button>
              <Button
                variant="default"
                size="xs"
                loading={savingAdmins}
                onClick={() => void saveAdmins()}
              >
                <Save className="size-3.5" />
                保存白名单
              </Button>
            </div>
          </div>
        </div>

        <div className="space-y-2.5">
          {adminsDraft.length === 0 ? (
            <EmptyState
              icon={<Users className="size-5" />}
              title="尚未配置 Bot 管理员"
              description="选择机器人，再填写对应用户 ID。网页测试台可填写 web-admin。"
              action={
                <div className="flex items-center gap-2">
                  <Button variant="outline" size="xs" onClick={() => addAdminRow('onebot', '')}>
                    + 添加管理员
                  </Button>
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => addAdminRow('webchat', 'web-admin')}
                  >
                    + 添加 webchat/web-admin
                  </Button>
                </div>
              }
            />
          ) : (
            adminsDraft.map((item, idx) => {
              const isKnown = adminPlatforms.some(option => option.value === item.platform);
              const selectVal = isKnown ? item.platform : '__custom__';

              return (
                <div
                  key={idx}
                  className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 rounded-[10px] bg-[var(--coss-surface-subtle)] p-2.5"
                >
                  <Select
                    selectSize="sm"
                    wrapperClassName="sm:w-48"
                    value={selectVal}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === '__custom__') {
                        updateAdminRow(idx, { platform: isKnown ? '' : item.platform });
                      } else {
                        updateAdminRow(idx, { platform: val });
                      }
                    }}
                    options={[
                      ...adminPlatforms,
                      { value: '__custom__', label: '自定义平台...' },
                    ]}
                  />

                  {!isKnown && (
                    <Input
                      inputSize="sm"
                      value={item.platform}
                      onChange={(e) => updateAdminRow(idx, { platform: e.target.value })}
                      placeholder="输入平台标识，如 telegram"
                      className="sm:w-40 font-mono"
                    />
                  )}

                  <Input
                    inputSize="sm"
                    value={item.uid}
                    onChange={(e) => updateAdminRow(idx, { uid: e.target.value })}
                    placeholder={
                      item.platform === 'onebot'
                        ? '输入 QQ 号，例如 123456789'
                        : item.platform === 'webchat'
                          ? '网页测试台 UID，例如 web-admin'
                          : '输入用户 UID'
                    }
                    className="flex-1 font-mono"
                  />

                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => removeAdminRow(idx)}
                    title="移除该管理员"
                    className="h-8 w-8 self-end sm:self-auto text-zinc-400 hover:text-red-600 dark:hover:text-red-400"
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Runtime information and manual restart are separate from version updates. */}
      <section className="rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-5 shadow-[var(--coss-shadow-xs)] space-y-4">
        <div>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <CardTitle className="flex items-center gap-2">
                运行环境
              </CardTitle>
              {onShowUpdates && <button type="button" onClick={onShowUpdates} className="mt-1 cursor-pointer text-[13px] text-[var(--coss-brand-fg)] hover:underline">
                前往「备份与诊断」查看版本与更新
              </button>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="xs"
                loading={restarting}
                onClick={() => void triggerRestart()}
              >
                <Power className="size-3.5" />
                整机重启
              </Button>
            </div>
          </div>
        </div>

        <div className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="rounded-[10px] bg-[var(--coss-surface-subtle)] p-3">
              <div className="text-[12px] text-[var(--coss-muted)]">当前核心版本</div>
              <div className="mt-1 font-mono text-sm font-semibold text-[var(--coss-text)]">
                v{status.version}
              </div>
            </div>
            <div className="rounded-[10px] bg-[var(--coss-surface-subtle)] p-3">
              <div className="text-[12px] text-[var(--coss-muted)]">Node.js 运行时</div>
              <div className="mt-1 font-mono text-sm font-semibold text-[var(--coss-text)]">
                {status.nodeVersion || '—'}
              </div>
            </div>
            <div className="rounded-[10px] bg-[var(--coss-surface-subtle)] p-3">
              <div className="text-[12px] text-[var(--coss-muted)]">连续在线时长</div>
              <div className="mt-1 text-sm font-semibold text-[var(--coss-text)]">
                {formatUptime(status.uptimeSec)}
              </div>
            </div>
            <div className="rounded-[10px] bg-[var(--coss-surface-subtle)] p-3">
              <div className="text-[12px] text-[var(--coss-muted)]">运行模式</div>
              <div className="mt-1 flex items-center gap-1.5 text-sm font-semibold">
                {status.safeMode ? (
                  <Badge variant="destructive">安全模式</Badge>
                ) : (
                  <Badge variant="success">正常模式</Badge>
                )}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 底部悬浮未保存提醒条 */}
      {(systemDirty || Boolean(newPassword.trim())) && (
        <div className="fixed bottom-5 left-1/2 z-40 flex w-[min(30rem,calc(100%-2rem))] -translate-x-1/2 items-center justify-between gap-3 rounded-[14px] border border-[var(--coss-border-strong)] bg-[var(--coss-surface)]/95 px-4 py-2.5 text-[13px] shadow-[var(--coss-shadow-md)] backdrop-blur-xl">
          <div className="flex items-center gap-2 text-[var(--coss-text)]">
            <span className="size-2 animate-pulse rounded-full bg-amber-500" />
            <span className="font-medium">系统设置尚未保存</span>
          </div>
          <Button variant="brand" size="xs" loading={savingSystem} onClick={() => void saveSystem()}>
            <Save className="size-3" />
            保存设置
          </Button>
        </div>
      )}

      <Modal
        open={confirmRestartOpen}
        onClose={() => setConfirmRestartOpen(false)}
        size="sm"
        title="确认重启整机？"
        description="控制台与聊天服务将短暂中断约数十秒，随后自动恢复运行。"
        footer={
          <>
            <Button variant="outline" size="xs" onClick={() => setConfirmRestartOpen(false)}>
              取消
            </Button>
            <Button variant="destructive" size="xs" loading={restarting} onClick={() => void confirmRestart()}>
              确认重启
            </Button>
          </>
        }
      >
        <p className="text-[13px] leading-relaxed text-zinc-500 dark:text-zinc-400">
          未保存的表单修改可能会在页面重连后丢失，建议先保存配置再执行重启。
        </p>
      </Modal>
    </fieldset>
  );
}
