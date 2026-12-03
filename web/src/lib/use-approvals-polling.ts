import * as React from 'react';
import type { ApprovalDecisionResult, PendingApproval } from '../types';
import { api, errorCopy } from './utils';

export interface ApprovalsPollingState {
  approvals: PendingApproval[];
  approvalsError: string | null;
  approvalsLoading: boolean;
  decidingApprovalId: string | null;
  loadApprovals: (opts?: { silent?: boolean }) => Promise<void>;
  decideApproval: (requestId: string, allow: boolean) => Promise<ApprovalDecisionResult | undefined>;
}

export function useApprovalsPolling({
  authenticated,
  showToast,
}: {
  authenticated: boolean;
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
}): ApprovalsPollingState {
  const [approvals, setApprovals] = React.useState<PendingApproval[]>([]);
  const [approvalsError, setApprovalsError] = React.useState<string | null>(null);
  const [approvalsLoading, setApprovalsLoading] = React.useState(false);
  const [decidingApprovalId, setDecidingApprovalId] = React.useState<string | null>(null);

  const loadApprovals = React.useCallback(async (opts?: { silent?: boolean }) => {
    const silent = opts?.silent === true;
    if (!silent) setApprovalsLoading(true);
    try {
      const data = await api<{ approvals?: PendingApproval[] }>('GET', '/api/approvals');
      setApprovals(Array.isArray(data.approvals) ? data.approvals : []);
      setApprovalsError(null);
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      if (status === 503) {
        setApprovalsError('审批服务未启用：请在「插件与模块」里启用审批插件并热重载，然后点「刷新」重试。');
      } else if (status === 401) {
        setApprovalsError('登录已过期，无法拉取待审批列表；请重新登录后点「刷新」重试。');
      } else {
        setApprovalsError(
          errorCopy(
            '待审批列表加载失败',
            '请检查控制台网络与服务状态后点「刷新」重试；若持续失败，查看「实时日志」或重启 Bot',
            err,
          ),
        );
      }
    } finally {
      if (!silent) setApprovalsLoading(false);
    }
  }, []);

  const decideApproval = React.useCallback(
    async (requestId: string, allow: boolean): Promise<ApprovalDecisionResult | undefined> => {
      if (!requestId || decidingApprovalId) return undefined;
      setDecidingApprovalId(requestId);
      try {
        const res = await api<ApprovalDecisionResult>(
          'POST',
          `/api/approvals/${encodeURIComponent(requestId)}/decide`,
          { allow },
        );
        if (res.ok === false) {
          showToast(
            res.error
              ? errorCopy('审批未生效', '请刷新待审批列表并核对最新配置后重试', res.error)
              : '该审批已超时或已被处理，列表已自动刷新',
            res.error ? 'error' : 'info',
          );
        } else if (res.kind === 'proposal' && allow) {
          if (res.applied === false) {
            showToast(
              errorCopy('配置变更未生效', '请检查当前配置是否已被修改后重新发起提案', res.error),
              'error',
            );
          } else if (res.requiresRestart) {
            showToast(`${res.summary || '配置变更已保存'}，请重启 Bot 使新配置生效`, 'info');
          } else {
            showToast(res.summary || '配置变更已批准并热生效', 'success');
          }
        } else {
          showToast(
            allow ? '已批准一次，操作即将执行' : '已拒绝，本次操作已中止',
            'success',
          );
        }
        return res;
      } catch (err) {
        const status = (err as { status?: number } | null)?.status;
        showToast(
          status === 503
            ? '审批服务未启用，请先到「插件与模块」启用审批插件后重试'
            : errorCopy('审批操作失败', '列表会自动刷新，请稍后重试', err),
          'error',
        );
        return undefined;
      } finally {
        setDecidingApprovalId(null);
        await loadApprovals({ silent: true });
      }
    },
    [decidingApprovalId, loadApprovals, showToast],
  );

  React.useEffect(() => {
    if (!authenticated) {
      setApprovals([]);
      setApprovalsError(null);
      setApprovalsLoading(false);
      setDecidingApprovalId(null);
      return;
    }
    let cancelled = false;
    const tick = () => {
      if (cancelled || document.hidden) return;
      void loadApprovals({ silent: true });
    };
    tick();
    const timer = window.setInterval(tick, 5000);
    const onVisibilityChange = () => {
      if (!document.hidden) tick();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [authenticated, loadApprovals]);

  return {
    approvals,
    approvalsError,
    approvalsLoading,
    decidingApprovalId,
    loadApprovals,
    decideApproval,
  };
}
