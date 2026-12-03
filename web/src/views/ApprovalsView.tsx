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
  config_propose_change: '对话配置提案',
  'chat_config:proactive': '主动互动配置',
  'chat_config:persona_memory': '角色记忆模式',
  'chat_config:pipeline': '流水线热调参数',
  'chat_config:subagent': '子代理后台委托',
  memory_supersede: '记忆覆写确认',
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

function actionLabel(action: string, category?: string): string {
  if (ACTION_LABELS[action]) return ACTION_LABELS[action];
  if (category === 'chat_config') return '对话配置提案';
  return '需要人工确认的操作';
}

function formatDiffValue(value: unknown): string {
  if (value === undefined) return '（未设置）';
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? '开启' : '关闭';
  if (typeof value === 'string') return value || '（空）';
  if (typeof value === 'number') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function formatRemainingTtl(expiresAt?: number): string | null {
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null;
  const leftSec = Math.ceil((expiresAt - Date.now()) / 1000);
  if (leftSec <= 0) return '即将过期';
  if (leftSec < 60) return `剩余 ${leftSec} 秒`;
  return `剩余 ${Math.ceil(leftSec / 60)} 分钟`;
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
              高危操作与对话配置提案会先停在这里，也支持在聊天内直接发 /approve 或 /reject 处理。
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
                人格修订、群管动作与管理员在聊天中发起的配置变更提案都会在这里等待确认；没有待办说明一切正常。
              </p>
            </div>
          )}

          {approvals.map((item) => {
            const deciding = decidingId === item.requestId;
            const isProposal = item.kind === 'proposal';
            const ttlText = formatRemainingTtl(item.expiresAt);
            return (
              <div
                key={item.requestId}
                className={cn(
                  'flex flex-col gap-3 rounded-xl border border-zinc-200/90 bg-white px-3.5 py-3 shadow-[0_1px_2px_rgba(9,9,11,0.03)] dark:border-zinc-800/90 dark:bg-zinc-900/70',
                  deciding && 'opacity-70',
                )}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Badge
                    variant={isProposal ? 'info' : 'warning'}
                    size="xs"
                    title={item.action ? `原始动作：${item.action}` : '原始动作未记录'}
                  >
                    {actionLabel(item.action || '', item.category)}
                  </Badge>
                  <span className="rounded-md bg-black/[0.05] px-1.5 py-0.5 font-mono text-[11px] text-zinc-600 dark:bg-white/[0.08] dark:text-zinc-300">
                    {item.requestId}
                  </span>
                  <span className="flex items-center gap-1 text-[12px] text-zinc-400">
                    <Clock className="size-3" />
                    {formatApprovalTime(item.createdAt)}
                  </span>
                  {ttlText && (
                    <span className="text-[12px] text-amber-600 dark:text-amber-400">
                      {ttlText}
                    </span>
                  )}
                  {item.sessionId && (
                    <span className="truncate text-[12px] text-zinc-400">
                      <span title={item.sessionId}>会话 {item.sessionId.length > 18 ? `${item.sessionId.slice(0, 18)}…` : item.sessionId}</span>
                    </span>
                  )}
                </div>
                <p className="text-sm leading-relaxed text-zinc-800 dark:text-zinc-100">
                  {item.summary || '（该审批没有填写说明，批准前请先核对来源）'}
                </p>
                {item.diff && item.diff.length > 0 && (
                  <div className="overflow-x-auto rounded-lg border border-black/[0.07] bg-zinc-50/80 dark:border-white/[0.08] dark:bg-black/20">
                    <table className="w-full min-w-[260px] border-collapse text-left text-[12px]">
                      <thead>
                        <tr className="border-b border-black/[0.06] text-zinc-400 dark:border-white/[0.06]">
                          <th className="px-2.5 py-1.5 font-medium">配置项</th>
                          <th className="px-2.5 py-1.5 font-medium">原值</th>
                          <th className="px-2.5 py-1.5 font-medium">新值</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-black/[0.05] dark:divide-white/[0.05]">
                        {item.diff.map((row) => (
                          <tr key={row.field}>
                            <td className="px-2.5 py-1.5 font-mono text-zinc-700 dark:text-zinc-200">{row.field}</td>
                            <td className="px-2.5 py-1.5 font-mono text-rose-600/85 line-through dark:text-rose-400/85">
                              {formatDiffValue(row.before)}
                            </td>
                            <td className="px-2.5 py-1.5 font-mono font-medium text-emerald-700 dark:text-emerald-400">
                              {formatDiffValue(row.after)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    variant="destructive"
                    size="sm"
                    loading={deciding}
                    onClick={() => onDecide(item.requestId, false)}
                  >
                    <XCircle className="size-3.5" />
                    {isProposal ? '拒绝变更' : '拒绝并中止'}
                  </Button>
                  <Button
                    variant="success"
                    size="sm"
                    loading={deciding}
                    onClick={() => onDecide(item.requestId, true)}
                  >
                    <CheckCircle2 className="size-3.5" />
                    {isProposal ? '批准并应用' : '批准一次'}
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
