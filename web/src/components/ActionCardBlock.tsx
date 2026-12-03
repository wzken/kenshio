import * as React from 'react';
import { ArrowUpRight, CheckCircle2, Clock, ShieldCheck, Sparkles, XCircle } from 'lucide-react';
import type { ApprovalDecisionResult, ApprovalDiffEntry, PendingApproval } from '../types';

export type ActionCardAction =
  | { label: string; kind: 'prompt'; prompt: string }
  | { label: string; kind: 'navigate'; route: string }
  | { label: string; kind: 'approval'; requestId: string; allow: boolean };

export interface ActionCardData {
  title: string;
  description?: string;
  actions: ActionCardAction[];
}

const APPROVAL_REQUEST_ID_RE = /^(?:apr|cfg)-[a-f0-9]{6,16}$/;

const STUDIO_ROUTES: Readonly<Record<string, readonly string[]>> = {
  overview: ['dashboard', 'approvals'],
  chat: ['webchat'],
  config: ['ai', 'platforms', 'access', 'sessions', 'raw-json'],
  models: ['providers', 'routing', 'embedding', 'catalog'],
  cognitive: ['space', 'wm', 'flow', 'media'],
  extensions: ['installed', 'skills', 'mcp', 'commands', 'mcp-skills'],
  observability: ['stats', 'logs', 'trace'],
  system: ['general', 'security', 'maintenance', 'storage'],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || text.length > maxChars) return undefined;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return undefined;
  return text;
}

export function normalizeStudioRoute(raw: unknown): string | undefined {
  const value = boundedText(raw, 80);
  if (!value) return undefined;
  const route = value.replace(/^#/, '').replace(/^\/+/, '');
  if (!route || /[\\?#%\s]/.test(route)) return undefined;
  const segments = route.split('/');
  if (segments.length > 2) return undefined;
  const nav = segments[0] ?? '';
  const subTab = segments[1];
  const allowed = STUDIO_ROUTES[nav];
  if (!allowed) return undefined;
  if (subTab !== undefined && !allowed.includes(subTab)) return undefined;
  return subTab ? `${nav}/${subTab}` : nav;
}

function parseAction(value: unknown): ActionCardAction | undefined {
  if (!isRecord(value)) return undefined;
  const label = boundedText(value.label, 40);
  if (!label) return undefined;
  if (value.kind === 'prompt') {
    const prompt = boundedText(value.prompt, 4000);
    return prompt ? { label, kind: 'prompt', prompt } : undefined;
  }
  if (value.kind === 'navigate') {
    const route = normalizeStudioRoute(value.route);
    return route ? { label, kind: 'navigate', route } : undefined;
  }
  if (value.kind === 'approval') {
    const requestId = boundedText(value.requestId, 32);
    if (!requestId || !APPROVAL_REQUEST_ID_RE.test(requestId)) return undefined;
    if (typeof value.allow !== 'boolean') return undefined;
    return { label, kind: 'approval', requestId, allow: value.allow };
  }
  return undefined;
}

/** 严格解析；任何字段非法都返回 undefined，由调用方降级成普通代码块。 */
export function parseActionCard(raw: string): ActionCardData | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const title = boundedText(value.title, 80);
  if (!title) return undefined;
  const descriptionRaw = value.description;
  const description = descriptionRaw === undefined ? undefined : boundedText(descriptionRaw, 400);
  if (descriptionRaw !== undefined && description === undefined) return undefined;
  if (!Array.isArray(value.actions) || value.actions.length === 0 || value.actions.length > 8) {
    return undefined;
  }
  const actions: ActionCardAction[] = [];
  for (const item of value.actions) {
    const action = parseAction(item);
    if (!action) return undefined;
    actions.push(action);
  }
  return { title, ...(description ? { description } : {}), actions };
}

function formatDiffVal(value: unknown): string {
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

function ApprovalDiffList({ diff }: { diff: readonly ApprovalDiffEntry[] }) {
  if (diff.length === 0) return null;
  return (
    <div className="mt-2 overflow-x-auto rounded-lg border border-black/[0.07] bg-white/80 dark:border-white/[0.08] dark:bg-black/20">
      <table className="w-full min-w-[240px] border-collapse text-left text-[11.5px]">
        <thead>
          <tr className="border-b border-black/[0.06] text-zinc-400 dark:border-white/[0.06]">
            <th className="px-2.5 py-1 font-medium">配置项</th>
            <th className="px-2.5 py-1 font-medium">原值</th>
            <th className="px-2.5 py-1 font-medium">新值</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-black/[0.05] dark:divide-white/[0.05]">
          {diff.map((row) => (
            <tr key={row.field}>
              <td className="px-2.5 py-1 font-mono text-zinc-700 dark:text-zinc-200">{row.field}</td>
              <td className="px-2.5 py-1 font-mono text-rose-600/85 line-through dark:text-rose-400/85">
                {formatDiffVal(row.before)}
              </td>
              <td className="px-2.5 py-1 font-mono font-medium text-emerald-700 dark:text-emerald-400">
                {formatDiffVal(row.after)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export interface ActionCardBlockProps {
  raw: string;
  onPrompt?: (prompt: string) => void;
  onNavigate?: (route: string) => void;
  approvals?: PendingApproval[];
  decidingApprovalId?: string | null;
  onDecideApproval?: (requestId: string, allow: boolean) => Promise<ApprovalDecisionResult | undefined>;
  onRefreshApprovals?: () => void;
  disabled?: boolean;
}

/**
 * 零副作用动作卡片：渲染阶段只解析 JSON，不执行任何写操作。
 * 审批类按钮以服务端 `GET /api/approvals` 队列为唯一事实源，展示真实摘要与前后变更对比。
 */
export function ActionCardBlock({
  raw,
  onPrompt,
  onNavigate,
  approvals,
  decidingApprovalId,
  onDecideApproval,
  onRefreshApprovals,
  disabled,
}: ActionCardBlockProps) {
  const card = React.useMemo(() => parseActionCard(raw), [raw]);
  const [settled, setSettled] = React.useState<ApprovalDecisionResult | null>(null);
  const refreshedIdRef = React.useRef<string | null>(null);

  const approvalIds = React.useMemo(() => {
    if (!card) return [];
    const ids = new Set<string>();
    for (const action of card.actions) {
      if (action.kind === 'approval') ids.add(action.requestId);
    }
    return [...ids];
  }, [card]);

  const primaryApprovalId = approvalIds[0];
  const liveApproval = React.useMemo(
    () => (primaryApprovalId ? approvals?.find((item) => item.requestId === primaryApprovalId) : undefined),
    [approvals, primaryApprovalId],
  );

  React.useEffect(() => {
    if (!primaryApprovalId || liveApproval || settled || !onRefreshApprovals) return;
    if (refreshedIdRef.current === primaryApprovalId) return;
    refreshedIdRef.current = primaryApprovalId;
    onRefreshApprovals();
  }, [primaryApprovalId, liveApproval, settled, onRefreshApprovals]);

  if (!card) return null;

  const hasApproval = approvalIds.length > 0;
  const ttlText = formatRemainingTtl(liveApproval?.expiresAt);

  return (
    <div className="my-2 overflow-hidden rounded-2xl border border-teal-200/80 bg-gradient-to-br from-teal-50/80 to-white p-3.5 dark:border-teal-900/60 dark:from-teal-950/35 dark:to-[#14161a]">
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-teal-600/10 text-teal-700 dark:bg-teal-400/10 dark:text-teal-300">
          {hasApproval ? <ShieldCheck className="size-3.5" /> : <Sparkles className="size-3.5" />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-50">{card.title}</p>
            {primaryApprovalId && (
              <span className="rounded-md bg-black/[0.05] px-1.5 py-0.5 font-mono text-[11px] text-zinc-600 dark:bg-white/[0.08] dark:text-zinc-300">
                {primaryApprovalId}
              </span>
            )}
            {ttlText && !settled && (
              <span className="inline-flex items-center gap-1 text-[11px] text-zinc-400">
                <Clock className="size-3" />
                {ttlText}
              </span>
            )}
          </div>
          {card.description && (
            <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
              {card.description}
            </p>
          )}
        </div>
      </div>

      {hasApproval && liveApproval && !settled && (
        <div className="mt-2.5 rounded-xl border border-teal-600/15 bg-white/70 p-2.5 text-[12px] dark:border-teal-400/15 dark:bg-black/20">
          <p className="font-medium text-zinc-800 dark:text-zinc-100">
            服务端核验摘要：{liveApproval.summary}
          </p>
          {liveApproval.diff && liveApproval.diff.length > 0 && (
            <ApprovalDiffList diff={liveApproval.diff} />
          )}
        </div>
      )}

      {hasApproval && !liveApproval && !settled && (
        <p className="mt-2.5 text-[12px] text-zinc-500 dark:text-zinc-400">
          该审批项已处理、已过期或不在当前待审批队列中，按钮已自动锁定。
        </p>
      )}

      {settled && (
        <div
          className={`mt-2.5 flex items-center gap-1.5 rounded-xl px-2.5 py-2 text-[12px] font-medium ${
            settled.ok && settled.allow && settled.applied !== false
              ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'
              : settled.ok && !settled.allow
                ? 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800/70 dark:text-zinc-300'
                : 'bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300'
          }`}
        >
          {settled.ok && settled.allow && settled.applied !== false ? (
            <CheckCircle2 className="size-3.5 shrink-0" />
          ) : (
            <XCircle className="size-3.5 shrink-0" />
          )}
          <span>
            {settled.ok
              ? settled.allow
                ? settled.applied === false
                  ? `变更未生效：${settled.error || '请检查配置状态后重试'}`
                  : settled.requiresRestart
                    ? `${settled.summary || '已批准并保存'}（重启后生效）`
                    : settled.summary || '已批准并生效'
                : '已拒绝，本次变更已取消'
              : settled.error || '该审批已失效或已被处理'}
          </span>
        </div>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        {card.actions.map((action, index) => {
          if (action.kind === 'approval') {
            const targetPending = approvals?.find((item) => item.requestId === action.requestId);
            const busy = decidingApprovalId === action.requestId;
            const actionDisabled = Boolean(
              disabled || !onDecideApproval || !targetPending || settled || Boolean(decidingApprovalId),
            );
            return (
              <button
                key={`approval-${action.requestId}-${String(action.allow)}-${index}`}
                type="button"
                disabled={actionDisabled}
                onClick={() => {
                  if (!onDecideApproval) return;
                  void onDecideApproval(action.requestId, action.allow).then((res) => {
                    if (res) setSettled(res);
                  });
                }}
                className={
                  action.allow
                    ? 'inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-emerald-600/25 bg-emerald-600 px-3 py-1.5 text-[12.5px] font-medium text-white shadow-2xs transition-colors hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-45 dark:border-emerald-400/25 dark:bg-emerald-600 dark:hover:bg-emerald-500'
                    : 'inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-rose-500/25 bg-white px-3 py-1.5 text-[12.5px] font-medium text-rose-700 shadow-2xs transition-colors hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-45 dark:border-rose-400/25 dark:bg-[#181b21] dark:text-rose-300 dark:hover:bg-rose-950/35'
                }
              >
                {action.allow ? <CheckCircle2 className="size-3.5" /> : <XCircle className="size-3.5" />}
                {busy ? '处理中…' : action.label}
              </button>
            );
          }

          return (
            <button
              key={`${action.kind}-${action.label}-${index}`}
              type="button"
              disabled={disabled || !(action.kind === 'prompt' ? onPrompt : onNavigate)}
              onClick={() => {
                if (action.kind === 'prompt') onPrompt?.(action.prompt);
                else onNavigate?.(action.route);
              }}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-teal-600/20 bg-white px-3 py-1.5 text-[12.5px] font-medium text-teal-800 shadow-2xs transition-colors hover:border-teal-500/40 hover:bg-teal-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-teal-400/20 dark:bg-[#181b21] dark:text-teal-200 dark:hover:bg-teal-950/40"
            >
              {action.label}
              {action.kind === 'navigate' && <ArrowUpRight className="size-3" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}
