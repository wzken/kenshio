import crypto from 'node:crypto';
import {
  Service,
  type ApprovalAnswerer,
  type ApprovalDecisionResult,
  type ApprovalOutcome,
  type ApprovalPolicy,
  type ApprovalProposalInput,
  type ApprovalProposalRegistration,
  type ApprovalRequest,
  type ApprovalService,
  type Context,
  type PendingApproval,
  type PluginConfigSchema,
} from '../../contracts.ts';
import { approvalDiff, approvalText, approvalValue } from './display.ts';
import { registerApprovalCommands } from './commands.ts';
import { registerApprovalRoutes } from './http-routes.ts';
import { updateWork } from '../../runtime/update-idle.ts';

export { studioRoutes } from './http-routes.ts';

export const name = 'approval';
export const inject: string[] = [];

export const DEFAULT_APPROVAL_TIMEOUT_MS = 60_000;
export const HUMAN_QUEUE_FRESH_MS = 15_000;

export const schema: PluginConfigSchema = {
  title: '高危操作审批',
  fields: {
    defaultTimeoutMs: {
      type: 'number',
      label: '审批默认超时（毫秒）',
      default: DEFAULT_APPROVAL_TIMEOUT_MS,
      slider: { min: 10_000, max: 600_000, step: 10_000 },
    },
    defaultPolicy: {
      type: 'select',
      label: '默认策略',
      options: ['ask', 'never'],
      labels: ['询问应答者', '一律拒绝（无人值守）'],
      default: 'ask',
    },
  },
};

export interface ApprovalPluginConfig {
  defaultTimeoutMs?: number;
  defaultPolicy?: ApprovalPolicy;
}

interface AnswererEntry {
  id: number;
  priority: number;
  fn: ApprovalAnswerer;
}

const MAX_TIMEOUT_MS = 600_000;
const DEFAULT_PROPOSAL_TTL_MS = 300_000;
const MAX_PROPOSAL_TTL_MS = 900_000;
const MAX_PENDING_PROPOSALS = 50;

type QueueEntry = PendingApproval & { expiresAt: number };
type BlockingEntry = {
  item: QueueEntry;
  signal?: AbortSignal;
  settle: (outcome: ApprovalOutcome, reason?: string) => void;
};
type DeferredEntry = { item: QueueEntry; onApprove: ApprovalProposalInput['onApprove'] };

class ApprovalServiceImpl extends Service implements ApprovalService {
  private readonly ownerCtx: Context;
  private readonly answerers: AnswererEntry[] = [];
  private readonly policies = new Map<string, ApprovalPolicy>();
  /** 等待人工裁决的审批：requestId → 结算回调 */
  private readonly pending = new Map<string, BlockingEntry>();
  private readonly proposals = new Map<string, DeferredEntry>();
  /** WebUI 最近一次拉取待决策队列的时间；超过保鲜期即视为通道消失。 */
  private lastListPollAt = 0;
  private defaultTimeoutMs: number;
  private defaultPolicy: ApprovalPolicy;
  private nextId = 1;
  private disposed = false;

  constructor(ctx: Context, config: ApprovalPluginConfig = {}) {
    super(ctx, 'approval');
    this.ownerCtx = ctx;
    this.defaultTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS;
    this.defaultPolicy = 'ask';
    this.updateConfig(config as unknown as Record<string, unknown>);
    ctx.effect(() => () => {
      this.disposed = true;
      for (const entry of this.pending.values()) entry.settle('cancelled', 'unloaded');
      this.pending.clear();
      for (const entry of this.proposals.values()) this.emitProposalDecision(entry, 'cancelled', 'unloaded');
      this.proposals.clear();
      this.answerers.length = 0;
    });
  }

  updateConfig(config: Record<string, unknown>): void {
    const timeout = Number(config.defaultTimeoutMs);
    this.defaultTimeoutMs = Number.isFinite(timeout)
      ? Math.min(MAX_TIMEOUT_MS, Math.max(1000, Math.floor(timeout)))
      : DEFAULT_APPROVAL_TIMEOUT_MS;
    this.defaultPolicy = config.defaultPolicy === 'never' ? 'never' : 'ask';
  }

  registerAnswerer(answerer: ApprovalAnswerer, priority = 0): () => void {
    if (typeof answerer !== 'function') throw new Error('ApprovalAnswerer 必须是函数');
    const entry: AnswererEntry = { id: this.nextId++, priority, fn: answerer };
    return this.ctx.effect(() => {
      this.answerers.push(entry);
      this.answerers.sort((a, b) => b.priority - a.priority || a.id - b.id);
      return () => {
        const idx = this.answerers.findIndex((item) => item.id === entry.id);
        if (idx >= 0) this.answerers.splice(idx, 1);
      };
    });
  }

  effectivePolicy(sessionId?: string): ApprovalPolicy {
    if (!sessionId) return this.defaultPolicy;
    return this.policies.get(sessionId) ?? this.defaultPolicy;
  }

  setPolicy(sessionId: string, policy: ApprovalPolicy): void {
    const key = String(sessionId ?? '').trim();
    if (!key) return;
    this.policies.set(key, policy === 'never' ? 'never' : 'ask');
  }

  async request(req: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalOutcome> {
    const requestId = this.newId('apr', this.pending);
    const requestedTimeout = req?.timeoutMs;
    const timeoutMs = typeof requestedTimeout === 'number' && Number.isFinite(requestedTimeout)
      ? Math.min(MAX_TIMEOUT_MS, Math.max(1000, Math.floor(requestedTimeout)))
      : this.defaultTimeoutMs;
    const normalized: ApprovalRequest = {
      action: String(req?.action ?? 'unknown').slice(0, 120),
      summary: String(req?.summary ?? '').slice(0, 500),
      details: req?.details,
      sessionId: req?.sessionId,
      requesterId: req?.requesterId,
      timeoutMs,
      // 回调与等待语义必须一起搬过来：漏掉会让 onPending 永不触发、waitForHuman 失效
      ...(typeof req?.onPending === 'function' ? { onPending: req.onPending } : {}),
      ...(req?.waitForHuman === true ? { waitForHuman: true } : {}),
    };
    // 审计对：asked → decided，二者共用 requestId
    const createdAt = Date.now();
    const item: QueueEntry = {
      requestId,
      action: approvalText(normalized.action, 120),
      summary: approvalText(normalized.summary),
      details: approvalValue(normalized.details),
      sessionId: normalized.sessionId,
      requesterId: normalized.requesterId,
      kind: 'blocking',
      createdAt,
      expiresAt: createdAt + timeoutMs,
    };
    this.safeEmit('approval/asked', { ...structuredClone(item), timeoutMs: normalized.timeoutMs });

    const settle = (outcome: ApprovalOutcome, reason?: string): ApprovalOutcome => {
      this.safeEmit('approval/decided', {
        requestId,
        outcome,
        action: item.action,
        ...(reason ? { reason } : {}),
      });
      return outcome;
    };

    if (this.disposed || signal?.aborted || updateWork(this.ownerCtx).draining()) return settle('cancelled');
    // 无人值守策略：不打扰任何应答者，确定性拒绝
    if (this.effectivePolicy(normalized.sessionId) === 'never') return settle('rejected');
    // waitForHuman 仅对当前请求有效，其他请求必须看到实际的队列轮询。
    const waitsForHuman = normalized.waitForHuman === true || this.hasHumanChannel();
    if (this.answerers.length === 0 && !waitsForHuman) return settle('unavailable');

    const askOne = async (fn: ApprovalAnswerer): Promise<ApprovalOutcome> => {
      const raw = await Promise.resolve(fn(normalized));
      // 只认白名单值，避免应答者返回垃圾导致 fail-open
      return raw === 'allowed-once' || raw === 'rejected' || raw === 'cancelled' || raw === 'unavailable'
        ? raw
        : 'unavailable';
    };

    let decisionReason: string | undefined;
    let finished = false;
    const expiredOrCancelled = () => this.disposed || signal?.aborted || Date.now() >= item.expiresAt;
    const humanDecision = new Promise<ApprovalOutcome>((resolve) => {
      this.pending.set(requestId, {
        item,
        signal,
        settle: (outcome, reason) => {
          decisionReason = reason;
          resolve(outcome);
        },
      });
      try {
        normalized.onPending?.(requestId);
      } catch {
        // 回调抛错不影响审批流程
      }
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const guards = new Promise<ApprovalOutcome>((resolve) => {
      timer = setTimeout(() => resolve('cancelled'), Math.max(0, item.expiresAt - Date.now()));
      timer.unref?.();
      onAbort = () => resolve('cancelled');
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      if (expiredOrCancelled()) return settle('cancelled');
      // 参与者：人工裁决（pending 队列）+ 超时/取消守卫 + 可选应答者链。
      // 没有应答者时**不能**把"立即 unavailable"的链放进竞速，否则会立刻压过
      // 人工裁决（微任务先于用户点击），让 WebUI 审批形同虚设。
      const racers: Array<Promise<ApprovalOutcome>> = [guards, humanDecision];
      if (this.answerers.length > 0) {
        racers.push(
          (async (): Promise<ApprovalOutcome> => {
            for (const entry of this.answerers) {
              if (finished || expiredOrCancelled()) return 'cancelled';
              const result = await askOne(entry.fn).catch(
                (): ApprovalOutcome => 'unavailable',
              );
              if (finished || expiredOrCancelled()) return 'cancelled';
              if (result === 'allowed-once' || result === 'rejected') return result;
            }
            // `unavailable/cancelled` 不是人工裁决，不能通过 Promise.race 抢答并杀死
            // 仍有效的人工等待；没有人工通道时才把它作为最终结果。
            return waitsForHuman
              ? await new Promise<never>(() => {})
              : 'unavailable';
          })(),
        );
      }
      const outcome = await Promise.race(racers);
      return settle(outcome, decisionReason);
    } finally {
      finished = true;
      this.pending.delete(requestId);
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  // Unlike listPending(), a heartbeat is NOT evidence of an online human.
  isUpdateIdle(): boolean {
    const now = Date.now();
    return !this.disposed && !this.pending.size && [...this.proposals.values()].every(({ item }) => item.expiresAt <= now);
  }

  listPending(): PendingApproval[] {
    const now = Date.now();
    this.lastListPollAt = now;
    this.clearExpiredProposals(now);
    return [
      ...[...this.pending.values()]
        .filter(({ item, signal }) => item.expiresAt > now && !signal?.aborted),
      ...this.proposals.values(),
    ].map(({ item }) => structuredClone(item));
  }

  registerProposal(input: ApprovalProposalInput): ApprovalProposalRegistration {
    if (this.disposed) return { ok: false, error: '审批服务已关闭。' };
    if (updateWork(this.ownerCtx).draining()) return { ok: false, error: '更新排空中，暂不接受新提案。' };
    const now = Date.now();
    this.clearExpiredProposals(now);
    if (this.proposals.size >= MAX_PENDING_PROPOSALS) {
      return { ok: false, error: '待审批提案已满，请先处理现有提案。' };
    }
    const ttl = input.ttlMs ?? DEFAULT_PROPOSAL_TTL_MS;
    if (!Number.isFinite(ttl) || ttl < 1 || typeof input.onApprove !== 'function') {
      return { ok: false, error: '无效的审批提案。' };
    }
    const expiresAt = now + Math.min(Math.floor(ttl), MAX_PROPOSAL_TTL_MS);
    const requestId = this.newId('cfg', this.proposals);
    const item: QueueEntry = {
      requestId,
      action: approvalText(input.action, 120),
      summary: approvalText(input.summary),
      ...(input.category ? { category: approvalText(input.category, 120) } : {}),
      ...(input.diff ? { diff: approvalDiff(input.diff) } : {}),
      sessionId: input.sessionId,
      requesterId: input.requesterId,
      kind: 'proposal',
      createdAt: now,
      expiresAt,
    };
    this.proposals.set(requestId, { item, onApprove: input.onApprove });
    this.safeEmit('approval/asked', structuredClone(item));
    return { ok: true, requestId, expiresAt };
  }

  claimBlocking(requestId: string, allow: boolean, reason?: string): boolean {
    if (typeof allow !== 'boolean') return false;
    const entry = this.pending.get(requestId);
    if (!entry || entry.item.expiresAt <= Date.now() || entry.signal?.aborted) return false;
    this.pending.delete(requestId);
    entry.settle(allow ? 'allowed-once' : 'rejected', typeof reason === 'string' ? approvalText(reason.trim()) || undefined : undefined);
    return true;
  }

  async decideWithResult(requestId: string, allow: boolean, reason?: string): Promise<ApprovalDecisionResult> {
    if (typeof allow !== 'boolean') return { ok: false, allow: false, error: '审批决定必须是布尔值。' };
    const now = Date.now();
    const normalizedReason = typeof reason === 'string' ? approvalText(reason.trim()) || undefined : undefined;
    if (requestId.startsWith('cfg-')) {
      const entry = this.proposals.get(requestId);
      if (!entry) return { ok: false, allow, error: '提案已处理、不存在或已过期。' };
      // Claim before emitting any event or running an asynchronous callback.
      this.proposals.delete(requestId);
      if (entry.item.expiresAt <= now) {
        this.emitProposalDecision(entry, 'cancelled', 'expired');
        return { ok: false, allow, error: '提案已过期。' };
      }
      this.emitProposalDecision(entry, allow ? 'allowed-once' : 'rejected', normalizedReason);
      return allow ? this.applyProposal(entry) : { ok: true, allow, kind: 'proposal' };
    }
    return { ok: this.claimBlocking(requestId, allow, reason), allow, kind: 'blocking' };
  }

  private async applyProposal(entry: DeferredEntry): Promise<ApprovalDecisionResult> {
    const decision = { ok: true, allow: true, kind: 'proposal' as const };
    const finished = updateWork(this.ownerCtx).begin();
    try {
      const result = await entry.onApprove();
      return {
        ...decision,
        applied: result.applied === true,
        ...(result.summary ? { summary: approvalText(result.summary) } : {}),
        ...(typeof result.requiresRestart === 'boolean' ? { requiresRestart: result.requiresRestart } : {}),
        ...(result.error ? { error: approvalText(result.error) } : {}),
      };
    } catch {
      return { ...decision, applied: false, error: '应用提案失败。' };
    } finally {
      finished();
    }
  }

  private emitProposalDecision(entry: DeferredEntry, outcome: ApprovalOutcome, reason?: string): void {
    this.safeEmit('approval/decided', {
      requestId: entry.item.requestId,
      action: entry.item.action,
      outcome,
      ...(reason ? { reason } : {}),
    });
  }

  private clearExpiredProposals(now: number): void {
    for (const [id, entry] of this.proposals) {
      if (entry.item.expiresAt <= now) {
        this.proposals.delete(id);
        this.emitProposalDecision(entry, 'cancelled', 'expired');
      }
    }
  }

  private newId(prefix: 'apr' | 'cfg', entries: ReadonlyMap<string, unknown>): string {
    let id: string;
    do {
      id = `${prefix}-${crypto.randomBytes(4).toString('hex')}`;
    } while (entries.has(id));
    return id;
  }

  private hasHumanChannel(): boolean {
    return this.lastListPollAt > 0 && Date.now() - this.lastListPollAt <= HUMAN_QUEUE_FRESH_MS;
  }

  private safeEmit(name: 'approval/asked' | 'approval/decided', payload: unknown): void {
    try {
      this.ownerCtx.emit(name, payload as never);
    } catch {
      // 审计监听器抛错不影响审批流程
    }
  }
}

export function apply(ctx: Context, config: ApprovalPluginConfig = {}): void {
  const approval = new ApprovalServiceImpl(ctx, config);
  ctx.inject(['pipeline'], (commandCtx) => registerApprovalCommands(commandCtx, approval));
  void ctx.inject(['webui'], (child) => registerApprovalRoutes(child, approval));
}
