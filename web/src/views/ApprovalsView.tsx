import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import {
  Badge,
  Button,
} from '../components/ui/coss';
import { cn } from '../lib/utils';
import type { PendingApproval } from '../types';

const ACTION_LABELS: Record<string, string> = {
  persona_evolve_decide: '人格演化审批',
  persona_evolve_propose: '人格演化提议',
  qq_send: 'QQ 消息发送',
  qq_admin: 'QQ 群管操作',
  delete_msg: '撤回消息',
  set_group_kick: '移出群成员',
  set_group_ban: '群成员禁言',
  upload_group_file: '上传群文件',
  delete_group_file: '删除群文件',
  send_group_msg: '发送群消息',
  send_private_msg: '发送私聊消息',
};

function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? '需要人工确认的操作';
}

export interface ApprovalsViewProps {
  approvals: PendingApproval[];
  error: string | null;
  loading: boolean;
  decidingId: string | null;
  onRefresh: () => void;
  onDecide: (requestId: string, allow: boolean) => void;
}

/** 把入队时间显示成"本地时间 + 距今多久"，看不到绝对时间时也能判断新鲜度。 */
export function formatApprovalTime(createdAt: unknown): string {
  const ts = typeof createdAt === 'number' ? createdAt : Number.NaN;
  if (!Number.isFinite(ts) || ts <= 0) return '时间未知';
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '时间未知';
  const absolute = date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const elapsedSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  let relative: string;
  if (elapsedSec < 60) relative = '刚刚';
  else if (elapsedSec < 3600) relative = `${Math.floor(elapsedSec / 60)} 分钟前`;
  else if (elapsedSec < 86400) relative = `${Math.floor(elapsedSec / 3600)} 小时前`;
  else relative = `${Math.floor(elapsedSec / 86400)} 天前`;
  return `${absolute}（${relative}）`;
}

/**
 * 待审批面板：WebUI 侧消费 `ctx.approval` 的唯一入口。
 *
 * 高危操作（人格修订应用、QQ 群管动作、需要人工确认的工具调用）会挂在审批队列里，
 * 管理员在这里批准（allowed-once）或拒绝（rejected）后，发起方才会继续或中止。
 */
export function ApprovalsView({
  approvals,
  error,
  loading,
  decidingId,
  onRefresh,
  onDecide,
}: ApprovalsViewProps) {
  const pendingCount = approvals.length;
  return (
    <div className="space-y-4">
      <div className="space-y-3 border-b border-black/[0.08] pb-3 dark:border-white/[0.08]">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="flex items-center gap-2 text-[17px] font-semibold tracking-[-0.01em] text-zinc-950 dark:text-zinc-50">
              待审批
              {pendingCount > 0 && (
                <span className="font-mono text-[12px] font-normal text-amber-600 dark:text-amber-400">
                  {pendingCount} 项
                </span>
              )}
            </h1>
            <p className="mt-1 text-[12.5px] text-zinc-500 dark:text-zinc-400">
              高危操作会先停在这里，等你批准或拒绝后才执行。列表每 5 秒自动刷新。
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            loading={loading}
            onClick={onRefresh}
            title="立即刷新待审批列表"
          >
            <RefreshCw className="size-3.5" />
            刷新
          </Button>
        </div>
        <div className="space-y-3">
          {error && (
            <div className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-[13px] text-red-700 dark:border-red-900/70 dark:bg-red-950/40 dark:text-red-300">
              <span className="flex min-w-0 items-start gap-2">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span className="leading-relaxed">{error}</span>
              </span>
              <Button variant="outline" size="xs" onClick={onRefresh}>
                重试
              </Button>
            </div>
          )}

          {pendingCount === 0 && !error && (
            <div className="py-8">
              <p className="text-[13px] text-zinc-600 dark:text-zinc-300">当前没有待审批事项</p>
              <p className="mt-1 text-[12.5px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                人格修订、群管动作等不可逆操作会在这里等你批准或拒绝。没有待办说明一切正常。
              </p>
            </div>
          )}

          {approvals.map((item) => {
            const deciding = decidingId === item.requestId;
            return (
              <div
                key={item.requestId}
                className={cn(
                  'flex flex-col gap-3 rounded-xl border border-zinc-200/90 bg-white px-3.5 py-3 shadow-[0_1px_2px_rgba(9,9,11,0.03)] dark:border-zinc-800/90 dark:bg-zinc-900/70',
                  deciding && 'opacity-70',
                )}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="warning" size="xs" title={item.action ? `原始动作：${item.action}` : '原始动作未记录'}>
                    {actionLabel(item.action || '')}
                  </Badge>
                  <span className="flex items-center gap-1 text-[12px] text-zinc-400">
                    <Clock className="size-3" />
                    {formatApprovalTime(item.createdAt)}
                  </span>
                  {item.sessionId && (
                    <span className="truncate text-[12px] text-zinc-400">
                      <span title={item.sessionId}>会话 {item.sessionId.length > 18 ? `${item.sessionId.slice(0, 18)}…` : item.sessionId}</span>
                    </span>
                  )}
                </div>
                <p className="text-sm leading-relaxed text-zinc-800 dark:text-zinc-100">
                  {item.summary || '（该审批没有填写说明，批准前请先核对来源）'}
                </p>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    variant="destructive"
                    size="sm"
                    loading={deciding}
                    onClick={() => onDecide(item.requestId, false)}
                  >
                    <XCircle className="size-3.5" />
                    拒绝并中止
                  </Button>
                  <Button
                    variant="success"
                    size="sm"
                    loading={deciding}
                    onClick={() => onDecide(item.requestId, true)}
                  >
                    <CheckCircle2 className="size-3.5" />
                    批准一次
                  </Button>
                </div>
              </div>
            );
          })}

          {pendingCount > 0 && (
            <p className="text-[12px] leading-relaxed text-zinc-400">
              审批只对本次操作生效（批准一次），超时未处理会按拒绝结算；陌生的操作请先拒绝。
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
