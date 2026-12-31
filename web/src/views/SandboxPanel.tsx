import * as React from 'react';
import { Boxes, RefreshCw, Save, ShieldCheck, ShieldAlert } from 'lucide-react';
import { Button, Input, Switch } from '../components/ui/coss';
import { api, cn, configActivationFailure, errorCopy, savePluginConfig } from '../lib/utils';
import type { DraftControls } from './config-drafts';

type Toast = (text: string, type?: 'info' | 'error' | 'success') => void;

interface RolePermission {
  group: boolean;
  private: boolean;
}

interface SandboxPolicyResponse {
  ok?: boolean;
  enabled?: boolean;
  policy?: { admin: RolePermission; member: RolePermission };
}

interface WorkspacePolicyResponse {
  ok?: boolean;
  enabled?: boolean;
  isolation?: string;
  policy?: { admin: RolePermission; member: RolePermission };
}

interface SandboxStatus {
  configured: boolean;
  reachable: boolean;
  allowGroupUsers: boolean;
  allowPrivateUsers: boolean;
  timeoutSec: number;
  maxFileSizeMb: number;
  workspaceCount: number;
  driver: 'local' | 'sidecar-http';
  isolation: { seccomp: boolean; landlock: boolean; bwrap: boolean };
  reason?: string;
}

const driverModes = {
  auto: '自动选择',
  local: '单容器内置沙盒',
  sidecar: '独立 Sidecar 容器',
} as const;

interface SandboxConfig {
  enabled?: boolean;
  driverMode?: keyof typeof driverModes;
  allowGroupUsers?: boolean;
  allowPrivateUsers?: boolean;
  defaultTimeoutSec?: number;
  maxFileSizeMb?: number;
  [key: string]: unknown;
}

interface SandboxPanelProps extends DraftControls {
  showToast: Toast;
}

const DEFAULTS: Required<Pick<SandboxConfig, 'enabled' | 'allowGroupUsers' | 'allowPrivateUsers' | 'defaultTimeoutSec' | 'maxFileSizeMb'>> = {
  enabled: true,
  allowGroupUsers: false,
  allowPrivateUsers: false,
  defaultTimeoutSec: 30,
  maxFileSizeMb: 20,
};

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function sandboxIssue(status: SandboxStatus): string {
  if (status.driver === 'local') {
    return status.reason
      ? `内置沙箱当前不可用：${status.reason}。`
      : '内置沙箱当前不可用。请检查 Linux 隔离支持，或配置独立 Sidecar。';
  }
  if (!status.configured) return '请为 Sidecar 配置沙箱地址和令牌。';
  return '连接 Sidecar 失败，请检查容器状态和网络。';
}

/**
 * 「配置中心 → AI 与流水线」的隔离沙箱入口。
 *
 * 状态来自只读 `/api/system/sandbox-status`，
 * 开关写 ext-sandbox 现有插件配置；不复制任何密钥，也不在前端推断在线状态。
 */
export function SandboxPanel({ showToast, onDirtyChange, editorRef, onSave, saving }: SandboxPanelProps) {
  const [status, setStatus] = React.useState<SandboxStatus | null>(null);
  const [sandboxPolicy, setSandboxPolicy] = React.useState<SandboxPolicyResponse | null>(null);
  const [workspacePolicy, setWorkspacePolicy] = React.useState<WorkspacePolicyResponse | null>(null);
  const [statusError, setStatusError] = React.useState<string | null>(null);
  const [config, setConfig] = React.useState<SandboxConfig>({});
  const [draft, setDraft] = React.useState<SandboxConfig>(DEFAULTS);
  const [timeoutInput, setTimeoutInput] = React.useState(String(DEFAULTS.defaultTimeoutSec));
  const [maxFileInput, setMaxFileInput] = React.useState(String(DEFAULTS.maxFileSizeMb));
  const [dirty, setDirty] = React.useState(false);
  const [loaded, setLoaded] = React.useState(false);
  React.useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  const [probing, setProbing] = React.useState(false);

  const load = React.useCallback(async () => {
    setStatusError(null);
    try {
      const [next, sPol, wPol] = await Promise.all([
        api<SandboxStatus>('GET', '/api/system/sandbox-status'),
        api<SandboxPolicyResponse>('GET', '/api/ext/ext-sandbox/policy').catch(() => null),
        api<WorkspacePolicyResponse>('GET', '/api/ext/ext-workspace/policy').catch(() => null),
      ]);
      setStatus(next);
      setSandboxPolicy(sPol);
      setWorkspacePolicy(wPol);
    } catch (err) {
      setStatus(null);
      setStatusError(errorCopy('读取沙箱状态失败', '请检查后端是否已更新并重启', err));
    }
    try {
      const cfg = await api<{ data?: SandboxConfig }>('GET', '/api/configs/plugin:ext-sandbox');
      const data = cfg?.data ?? {};
      const nextTimeout = clampInt(data.defaultTimeoutSec, DEFAULTS.defaultTimeoutSec, 5, 60);
      const nextMaxFile = clampInt(data.maxFileSizeMb, DEFAULTS.maxFileSizeMb, 1, 100);
      setConfig(data);
      setDraft({
        ...DEFAULTS,
        ...data,
        enabled: data.enabled !== false,
        defaultTimeoutSec: nextTimeout,
        maxFileSizeMb: nextMaxFile,
      });
      setTimeoutInput(String(nextTimeout));
      setMaxFileInput(String(nextMaxFile));
      setDirty(false);
      setLoaded(true);
    } catch {
      setLoaded(false);
      setStatusError('读取沙箱配置失败，请刷新页面后重试。');
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const update = <K extends keyof SandboxConfig>(key: K, value: SandboxConfig[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setDirty(true);
  };

  const commitTimeoutInput = () => {
    const clamped = clampInt(timeoutInput, DEFAULTS.defaultTimeoutSec, 5, 60);
    setTimeoutInput(String(clamped));
    setDraft((prev) => ({ ...prev, defaultTimeoutSec: clamped }));
  };

  const commitMaxFileInput = () => {
    const clamped = clampInt(maxFileInput, DEFAULTS.maxFileSizeMb, 1, 100);
    setMaxFileInput(String(clamped));
    setDraft((prev) => ({ ...prev, maxFileSizeMb: clamped }));
  };

  const probe = async () => {
    setProbing(true);
    try {
      const next = await api<SandboxStatus>('GET', '/api/system/sandbox-status');
      setStatus(next);
      showToast(next.reachable ? '沙箱就绪' : sandboxIssue(next), next.reachable ? 'success' : 'info');
    } catch (err) {
      showToast(errorCopy('测试连通性失败', '请确认后端已启动后重试', err), 'error');
    } finally {
      setProbing(false);
    }
  };

  React.useImperativeHandle(editorRef, () => ({
    discard: () => {
      setDraft({ ...DEFAULTS, ...config });
      setTimeoutInput(String(config.defaultTimeoutSec ?? DEFAULTS.defaultTimeoutSec));
      setMaxFileInput(String(config.maxFileSizeMb ?? DEFAULTS.maxFileSizeMb));
      setDirty(false);
    },
    save: async () => {
      if (!loaded) throw new Error('沙箱配置尚未就绪');
      const nextTimeout = clampInt(timeoutInput, DEFAULTS.defaultTimeoutSec, 5, 60);
      const nextMaxFile = clampInt(maxFileInput, DEFAULTS.maxFileSizeMb, 1, 100);
      setTimeoutInput(String(nextTimeout));
      setMaxFileInput(String(nextMaxFile));
      const payload: SandboxConfig = {
        ...config,
        enabled: draft.enabled !== false,
        driverMode: draft.driverMode ?? 'auto',
        allowGroupUsers: Boolean(draft.allowGroupUsers),
        allowPrivateUsers: Boolean(draft.allowPrivateUsers),
        defaultTimeoutSec: nextTimeout,
        maxFileSizeMb: nextMaxFile,
      };
      const res = await savePluginConfig('PUT', '/api/configs/plugin:ext-sandbox', { data: payload });
      if (res.activationFailed) throw new Error(configActivationFailure(res));
      setConfig(payload);
      setDraft(payload);
      setDirty(false);
      return { requiresRestart: res.requiresRestart };
    },
  }));

  const configured = status?.configured ?? false;
  const reachable = status?.reachable ?? false;
  const statusText = !status ? '状态未知' : reachable ? '就绪' : '不可用';
  const tone = !status ? 'zinc' : reachable ? 'emerald' : 'amber';
  const activeMode = status ? driverModes[status.driver === 'local' ? 'local' : 'sidecar'] : undefined;
  const isolation = status?.isolation;

  return (
    <fieldset disabled={saving || !loaded} data-config-dirty={dirty} className="min-w-0 border-y border-black/[0.08] py-4 dark:border-white/[0.08]">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex items-start gap-2.5">
          <Boxes className="mt-0.5 size-4 shrink-0 text-zinc-400" />
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              <h2 className="text-[15px] font-semibold tracking-tight text-zinc-950 dark:text-zinc-50">
                隔离沙箱与工作区
              </h2>
              <span className="inline-flex items-center gap-1.5 text-[12px] text-zinc-600 dark:text-zinc-300">
                <span
                  className={cn(
                    'size-1.5 rounded-full',
                    tone === 'emerald' && 'bg-emerald-500',
                    tone === 'amber' && 'bg-amber-500',
                    tone === 'zinc' && 'bg-zinc-300 dark:bg-zinc-600',
                  )}
                />
                {statusText}
              </span>
              {status && status.workspaceCount >= 0 && (
                <span className="text-[12px] tabular-nums text-zinc-500 dark:text-zinc-400">
                  · 已建 {status.workspaceCount} 个工作区
                </span>
              )}
            </div>
            <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
              {activeMode ?? '当前模式待检测'} · Python 和 Bash 在会话工作区内隔离执行
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button variant="outline" size="xs" loading={probing} onClick={() => void probe()}>
            <RefreshCw className="size-3" />
            检查状态
          </Button>
          {dirty && (
            <Button variant="brand" size="xs" loading={saving} onClick={onSave}>
              <Save className="size-3" />
              保存
            </Button>
          )}
        </div>
      </div>

      {statusError && (
        <p className="mt-2 rounded-lg bg-amber-50/80 px-3 py-2 text-[12px] text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
          {statusError}
        </p>
      )}

      {status && (!configured || !reachable) && (
        <div className="mt-2.5 flex items-start gap-2 rounded-lg bg-zinc-500/[0.06] px-3 py-2 text-[12px] leading-relaxed text-zinc-600 dark:bg-white/[0.05] dark:text-zinc-300">
          <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
          <span>{sandboxIssue(status)}</span>
        </div>
      )}

      {reachable && isolation && (
        <p className="mt-2 flex items-center gap-1.5 text-[12px] text-emerald-700 dark:text-emerald-400">
          <ShieldCheck className="size-3.5" />
          {[
            isolation.seccomp && 'seccomp 禁网',
            isolation.landlock && 'Landlock 工作区隔离',
            isolation.bwrap && 'bubblewrap 隔离',
          ].filter(Boolean).join(' · ')}
        </p>
      )}

      {(sandboxPolicy?.policy || workspacePolicy?.policy) && (
        <div className="mt-3 overflow-hidden rounded-lg border border-black/[0.08] bg-white/70 dark:border-white/[0.08] dark:bg-zinc-950/50">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.06] bg-zinc-50/80 px-3 py-2 text-[12px] text-zinc-500 dark:border-white/[0.07] dark:bg-zinc-900/60 dark:text-zinc-400">
            <span className="font-medium text-zinc-800 dark:text-zinc-200">身份权限矩阵</span>
            <span className="font-mono">
              {activeMode ?? '状态待检测'}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-[12px]">
              <thead>
                <tr className="border-b border-black/[0.06] text-zinc-500 dark:border-white/[0.06] dark:text-zinc-400">
                  <th className="px-3 py-1.5 font-medium">身份与场景</th>
                  <th className="px-3 py-1.5 font-medium">工作区文件访问</th>
                  <th className="px-3 py-1.5 font-medium">断网沙箱执行代码</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-black/[0.05] dark:divide-white/[0.06]">
                {[
                  {
                    label: '普通成员 · 群聊',
                    ws: workspacePolicy?.policy?.member.group,
                    sb: sandboxPolicy?.policy?.member.group,
                  },
                  {
                    label: '普通成员 · 私聊',
                    ws: workspacePolicy?.policy?.member.private,
                    sb: sandboxPolicy?.policy?.member.private,
                  },
                  {
                    label: '管理员 · 群聊 / 私聊',
                    ws: workspacePolicy?.policy ? (workspacePolicy.policy.admin.group && workspacePolicy.policy.admin.private) : undefined,
                    sb: sandboxPolicy?.policy ? (sandboxPolicy.policy.admin.group && sandboxPolicy.policy.admin.private) : undefined,
                  },
                ].map((row) => (
                  <tr key={row.label}>
                    <td className="px-3 py-1.5 font-medium text-zinc-800 dark:text-zinc-200">{row.label}</td>
                    <td className="px-3 py-1.5">
                      {row.ws === undefined ? '—' : row.ws ? (
                        <span className="text-emerald-700 dark:text-emerald-400">仅当前会话工作区</span>
                      ) : (
                        <span className="text-zinc-400">禁止</span>
                      )}
                    </td>
                    <td className="px-3 py-1.5">
                      {row.sb === undefined ? '—' : row.sb ? (
                        <span className="text-emerald-700 dark:text-emerald-400">允许</span>
                      ) : (
                        <span className="text-zinc-400">禁止</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="mt-3.5 divide-y divide-black/[0.06] border-t border-black/[0.06] dark:divide-white/[0.06] dark:border-white/[0.06]">
        <label className="flex items-center justify-between gap-4 py-2.5 text-[13px] text-zinc-800 dark:text-zinc-200">
          <span>执行模式</span>
          <select
            className="rounded-md border border-black/10 bg-white px-2 py-1 dark:border-white/10 dark:bg-zinc-900"
            value={draft.driverMode ?? 'auto'}
            onChange={(event) => {
              const value = event.target.value;
              update('driverMode', value === 'local' || value === 'sidecar' ? value : 'auto');
            }}
          >
            <option value="auto">{driverModes.auto}</option>
            <option value="local">{driverModes.local}</option>
            <option value="sidecar">{driverModes.sidecar}</option>
          </select>
        </label>
        <label className="flex cursor-pointer items-center justify-between gap-4 py-2.5">
          <span className="text-[13px] text-zinc-800 dark:text-zinc-200">启用沙箱</span>
          <Switch checked={draft.enabled !== false} onCheckedChange={(v) => update('enabled', v)} aria-label="启用沙箱" />
        </label>
        <label className="flex cursor-pointer items-center justify-between gap-4 py-2.5">
          <span className="text-[13px] text-zinc-800 dark:text-zinc-200">允许群聊普通成员调用</span>
          <Switch
            checked={Boolean(draft.allowGroupUsers)}
            onCheckedChange={(v) => update('allowGroupUsers', v)}
            aria-label="允许群聊普通成员调用"
          />
        </label>
        <label className="flex cursor-pointer items-center justify-between gap-4 py-2.5">
          <span className="text-[13px] text-zinc-800 dark:text-zinc-200">允许非管理员私聊调用</span>
          <Switch
            checked={Boolean(draft.allowPrivateUsers)}
            onCheckedChange={(v) => update('allowPrivateUsers', v)}
            aria-label="允许非管理员私聊调用"
          />
        </label>
        <div className="grid grid-cols-1 gap-3 pt-3 sm:grid-cols-2">
          <label className="space-y-1">
            <span className="block text-[12px] text-zinc-500 dark:text-zinc-400">执行超时（5–60 秒）</span>
            <Input
              type="number"
              inputSize="sm"
              min={5}
              max={60}
              value={timeoutInput}
              onChange={(e) => {
                setTimeoutInput(e.target.value);
                setDirty(true);
              }}
              onBlur={commitTimeoutInput}
              className="font-mono"
            />
          </label>
          <label className="space-y-1">
            <span className="block text-[12px] text-zinc-500 dark:text-zinc-400">单文件上限（1–100 MB）</span>
            <Input
              type="number"
              inputSize="sm"
              min={1}
              max={100}
              value={maxFileInput}
              onChange={(e) => {
                setMaxFileInput(e.target.value);
                setDirty(true);
              }}
              onBlur={commitMaxFileInput}
              className="font-mono"
            />
          </label>
        </div>
      </div>
    </fieldset>
  );
}
