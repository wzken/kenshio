import fs from 'node:fs';
import path from 'node:path';
import {
  pluginLogger,
  type Context,
  type PlatformManager,
  type UnifiedMessageEvent,
} from '#kenshio/sdk';
import { fmtRes, toNum, type AuditEntry, type PendingOp } from './defs.ts';
import {
  checkMessageOwnership,
  messageActionKind,
  messageTargetId,
  ownershipOfMessageResult,
  sessionRefOfSessionId,
} from './target.ts';

const AUDIT_MAX_LINES = 2000;
const AUDIT_TEXT_MAX = 300;
const SENSITIVE_KEY_RE = /(?:token|secret|password|passwd|authorization|cookie|api[_-]?key|credential)/i;
const BASE64_RE = /^[A-Za-z0-9+/]{40,}={0,2}$/;

/** 审计/审批摘要脱敏：敏感键遮蔽、长文本截断、base64/token 类值遮蔽。 */
export function sanitizeAuditParams(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[depth-limit]';
  if (typeof value === 'string') {
    if (/^data:[^;]+;base64,/i.test(value) || BASE64_RE.test(value)) return '[base64]';
    return value.length > AUDIT_TEXT_MAX ? `${value.slice(0, AUDIT_TEXT_MAX)}…` : value;
  }
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitizeAuditParams(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 50)) {
      out[key] = SENSITIVE_KEY_RE.test(key) ? '[REDACTED]' : sanitizeAuditParams(item, depth + 1);
    }
    return out;
  }
  return value;
}

/** 同目录临时文件 + rename，避免审计裁剪时读到半截文件。 */
function replaceAuditFile(file: string, lines: string[]): void {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temp, `${lines.join('\n')}\n`, 'utf8');
  fs.renameSync(temp, file);
}

function trimAuditFile(file: string): void {
  try {
    if (!fs.existsSync(file)) return;
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (lines.length <= AUDIT_MAX_LINES) return;
    replaceAuditFile(file, lines.slice(-AUDIT_MAX_LINES));
  } catch {
    // 裁剪是旁路；失败时保留下一次追加，不能阻塞业务
  }
}

/**
 * QQ 高危操作的审批与审计：**唯一审批通道是 `ctx.approval`**。
 *
 * - 发起：请求挂进待决策队列（`waitForHuman`），立即把审批 id 返回给模型/用户；
 * - 裁决：WebUI 审批卡片、`/qq confirm`、`/qq cancel` 三条路径都落到同一个 entry；
 * - 执行：内联确认走 `execute()` 同步返回结果；WebUI 批准由后台续体执行并回报；
 *   `op.settled` 保证两条路径不会重复执行；
 * - 失败：没有 approval 服务时 **fail-closed**，绝不直接放行。
 */
export function createApprovalFlow(
  ctx: Context,
  opts: { storeDir: string; ttlMs: number },
) {
  const auditPath = path.join(opts.storeDir, 'audit.jsonl');
  const log = pluginLogger(ctx, 'ext-qq-actions');
  type PendingApproval = PendingOp & { recheckRequester: (adapterId: string) => Promise<void> };
  const pending = new Map<string, PendingApproval>();
  const lifetime = new AbortController();
  const { signal } = lifetime;

  const prune = (now = Date.now()): void => {
    for (const [id, op] of pending) if (now > op.expiresAt) pending.delete(id);
  };
  const dispose = (): void => {
    lifetime.abort(new Error('QQ 动作插件已卸载'));
    pending.clear();
  };

  const writeAudit = (op: PendingOp, actorId: string, status: AuditEntry['status'], error?: string): void => {
    try {
      fs.mkdirSync(opts.storeDir, { recursive: true });
      const entry: AuditEntry = {
        ts: new Date().toISOString(),
        id: op.id,
        action: op.action,
        params: sanitizeAuditParams(op.params) as Record<string, unknown>,
        sessionId: op.sessionId,
        requesterId: op.requesterId,
        actorId,
        status,
        ...(error ? { error } : {}),
      };
      fs.appendFileSync(auditPath, `${JSON.stringify(entry)}\n`, 'utf8');
      trimAuditFile(auditPath);
    } catch (err) {
      log.error('写审计日志失败', err instanceof Error ? err.message : err);
    }
  };

  type DecisionResult = { ok: boolean; message: string };
  const execute = async (op: PendingApproval, actorId: string, authorized?: () => boolean): Promise<DecisionResult> => {
    try {
      const platform = ctx.get('platform') as PlatformManager | undefined;
      const network = op.adapterId ?? 'onebot';
      const adapterId = platform?.listAdapters().find((item) => item.id === network)?.id
        ?? platform?.listAdapters().find((item) => item.network === 'qq')?.id
        ?? network;
      const callRaw = async (targetAction: string, params: Record<string, unknown>, readOnly = false): Promise<unknown> => {
        signal.throwIfAborted();
        if (!platform) throw new Error('平台枢纽未装配，拒绝执行高危动作');
        return platform.callRawAction(adapterId, targetAction, params, readOnly ? { signal } : undefined);
      };
      // 审批通过 ≠ 归属仍然成立：真正执行前再反查一次 message_id（v2.1.10）。
      if (messageActionKind(op.action) === 'write') {
        const targetId = messageTargetId(op.action, op.params);
        if (!targetId) throw new Error('缺少 message_id');
        const ownership = ownershipOfMessageResult(
          await callRaw('get_msg', { message_id: toNum(targetId) ?? targetId }, true),
        );
        const deny = checkMessageOwnership({
          action: op.action,
          ownerships: ownership ? [ownership] : [],
          session: sessionRefOfSessionId(op.sessionId),
          allowCrossGroup: op.allowCrossSession === true,
          allowCrossSession: op.allowCrossSession === true,
        });
        if (deny) throw new Error(deny);
      }
      await op.recheckRequester(adapterId);
      if (authorized && !authorized()) throw new Error('操作者已失去 Bot 管理员权限');
      const res = await callRaw(op.action, op.params);
      writeAudit(op, actorId, 'executed');
      return { ok: true, message: `已确认执行 ${op.action} (${op.id})：${fmtRes(res)}` };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      if (signal.aborted) {
        writeAudit(op, actorId, 'cancelled', error);
        return { ok: false, message: `已取消 ${op.action} (${op.id})：QQ 动作插件已卸载。` };
      }
      writeAudit(op, actorId, 'failed', error);
      // 内部异常原文只进日志/审计，不直接回给聊天用户
      log.error(`高危操作 ${op.action} 执行失败`, error);
      return { ok: false, message: `执行失败 ${op.action} (${op.id})，详情已记录到审计日志。` };
    }
  };

  const request = (
    action: string,
    params: Record<string, unknown>,
    event: UnifiedMessageEvent | undefined,
    options: { allowCrossSession?: boolean; recheckRequester: (adapterId: string) => Promise<void> },
  ): string => {
    if (signal.aborted) return `高危操作 [${action}] 未执行：QQ 动作插件已卸载。`;
    const approval = ctx.get('approval');
    if (!approval) {
      return `高危操作 [${action}] 未执行：当前没有可用的审批通道（ctx.approval 未加载）。`;
    }
    const now = Date.now();
    const op: PendingApproval = {
      id: 'pending',
      action,
      params,
      sessionId: event?.sessionId ?? '',
      requesterId: event?.senderId ?? '',
      adapterId: event?.platform === 'onebot' || event?.platform === 'milky' || event?.platform === 'qq'
        ? event?.platform
        : undefined,
      ...(options.allowCrossSession === true ? { allowCrossSession: true } : {}),
      recheckRequester: options.recheckRequester,
      createdAt: now,
      expiresAt: now + opts.ttlMs,
    };
    let approvalId = '';
    let pendingSeen = false;
    const safeParams = sanitizeAuditParams(params);
    const promise = approval.request({
      action: `qq:${action}`,
      summary: `QQ 高危操作 ${action}，参数 ${JSON.stringify(safeParams)}`,
      details: safeParams,
      sessionId: op.sessionId || undefined,
      requesterId: op.requesterId || undefined,
      timeoutMs: opts.ttlMs,
      waitForHuman: true,
      onPending: (id) => {
        pendingSeen = true;
        approvalId = id;
        op.id = id;
        pending.set(id, op);
      },
    }, signal);
    // 后台续体：处理"在 WebUI 上批准"这条路径（/qq confirm 会先 settled，不会双执行）
    void promise
      .then(async (outcome) => {
        if (op.settled) return;
        op.settled = true;
        pending.delete(op.id);
        if (outcome === 'allowed-once' && !signal.aborted) {
          const { message } = await execute(op, 'approval');
          if (op.sessionId && !signal.aborted) {
            const platform = ctx.get('platform');
            if (platform) {
              await platform
                .deliverToSession(op.adapterId ?? 'onebot', op.sessionId, message)
                .catch(() => {});
            }
          }
        } else {
          writeAudit(op, 'approval', 'cancelled', signal.aborted ? 'QQ 动作插件已卸载' : outcome);
        }
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log.error('审批续体失败', message);
        writeAudit(op, 'approval', 'failed', message);
      });
    if (!pendingSeen || !approvalId) {
      return `高危操作 [${action}] 未执行：审批请求已提交，但审批服务未返回可确认的 id（${Math.round(opts.ttlMs / 1000)}s 内有效）。请到 WebUI 审批队列处理；当前无法使用「/qq confirm」确认。`;
    }
    return `高危操作 [${action}] 未执行，已提交审批（id：${approvalId}，${Math.round(opts.ttlMs / 1000)}s 内有效）。参数：${JSON.stringify(safeParams)}。请真人在 WebUI 审批，或用「/qq confirm ${approvalId}」执行、「/qq cancel ${approvalId}」取消。`;
  };

  /** 取待确认操作（含过期清理）；非本会话且非管理员不可见。 */
  const get = (id: string, actorIsAdmin: boolean, sessionId: string): PendingApproval | undefined => {
    prune();
    const op = pending.get(String(id ?? '').toUpperCase()) ?? pending.get(String(id ?? ''));
    if (!op) return undefined;
    if (!(op.sessionId === sessionId || actorIsAdmin)) return undefined;
    return op;
  };

  const settleLocally = (op: PendingOp, allow: boolean): boolean => {
    if (signal.aborted || op.settled || pending.get(op.id) !== op) return false;
    if (!ctx.get('approval')?.decide(op.id, allow, allow ? 'QQ 指令确认' : 'QQ 指令取消')) return false;
    op.settled = true;
    pending.delete(op.id);
    return true;
  };

  const staleDecision = (op: PendingOp): DecisionResult => ({ ok: false, message: `待审批操作 ${op.id} 已处理或已过期。` });

  const confirm = async (op: PendingApproval, actorId: string, authorized?: () => boolean): Promise<DecisionResult> => {
    if (!settleLocally(op, true)) return staleDecision(op);
    return execute(op, actorId, authorized);
  };

  const cancel = (op: PendingOp, actorId: string): DecisionResult => {
    if (!settleLocally(op, false)) return staleDecision(op);
    writeAudit(op, actorId, 'cancelled');
    return { ok: true, message: `已取消待确认操作 ${op.action} (${op.id})。` };
  };

  const list = (): PendingOp[] => {
    prune();
    return [...pending.values()];
  };

  const audit = (
    limit = 20,
    offset = 0,
    filters: { action?: string; groupId?: string } = {},
  ): { total: number; items: AuditEntry[] } => {
    try {
      if (!fs.existsSync(auditPath)) return { total: 0, items: [] };
      const lines = fs.readFileSync(auditPath, 'utf8').split('\n').filter(Boolean).slice(-AUDIT_MAX_LINES);
      const rows: AuditEntry[] = [];
      for (const line of lines) {
        try {
          const entry = JSON.parse(line) as AuditEntry;
          if (filters.action && entry.action !== filters.action) continue;
          if (filters.groupId) {
            const rawGroup = entry.params?.group_id;
            const group = rawGroup === undefined ? '' : String(rawGroup);
            if (group !== filters.groupId && !entry.sessionId.includes(filters.groupId)) continue;
          }
          rows.push(entry);
        } catch {
          // 坏行跳过
        }
      }
      rows.reverse();
      const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
      const safeOffset = Math.max(0, Number(offset) || 0);
      return { total: rows.length, items: rows.slice(safeOffset, safeOffset + safeLimit) };
    } catch {
      return { total: 0, items: [] };
    }
  };

  return { auditPath, request, get, confirm, cancel, list, audit, prune, dispose, writeAudit };
}
