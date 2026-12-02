import crypto from 'node:crypto';
import {
  Service,
  type ApprovalAnswerer,
  type ApprovalOutcome,
  type ApprovalPolicy,
  type ApprovalRequest,
  type ApprovalService,
  type Context,
  type PendingApproval,
  type PluginConfigSchema,
} from '../../contracts.ts';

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

class ApprovalServiceImpl extends Service implements ApprovalService {
  private readonly ownerCtx: Context;
  private readonly answerers: AnswererEntry[] = [];
  private readonly policies = new Map<string, ApprovalPolicy>();
  /** 等待人工裁决的审批：requestId → 结算回调 */
  private readonly pending = new Map<
    string,
    PendingApproval & { settle: (outcome: ApprovalOutcome, reason?: string) => void }
  >();
  /** 当前明确在等待人工裁决的请求数。 */
  private activeWatchers = 0;
  /** WebUI 最近一次拉取待决策队列的时间；超过保鲜期即视为通道消失。 */
  private lastListPollAt = 0;
  private readonly defaultTimeoutMs: number;
  private readonly defaultPolicy: ApprovalPolicy;
  private nextId = 1;

  constructor(ctx: Context, config: ApprovalPluginConfig = {}) {
    super(ctx, 'approval');
    this.ownerCtx = ctx;
    this.defaultTimeoutMs = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(1000, Math.floor(config.defaultTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS)),
    );
    this.defaultPolicy = config.defaultPolicy === 'never' ? 'never' : 'ask';
  }

  registerAnswerer(answerer: ApprovalAnswerer, priority = 0): () => void {
    if (typeof answerer !== 'function') throw new Error('ApprovalAnswerer 必须是函数');
    const entry: AnswererEntry = { id: this.nextId++, priority, fn: answerer };
    this.answerers.push(entry);
    this.answerers.sort((a, b) => b.priority - a.priority || a.id - b.id);
    return () => {
      const idx = this.answerers.findIndex((item) => item.id === entry.id);
      if (idx >= 0) this.answerers.splice(idx, 1);
    };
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
    const requestId = `apr-${crypto.randomBytes(4).toString('hex')}`;
    const normalized: ApprovalRequest = {
      action: String(req?.action ?? 'unknown').slice(0, 120),
      summary: String(req?.summary ?? '').slice(0, 500),
      details: req?.details,
      sessionId: req?.sessionId,
      requesterId: req?.requesterId,
      timeoutMs: Math.min(
        MAX_TIMEOUT_MS,
        Math.max(1000, Math.floor(req?.timeoutMs ?? this.defaultTimeoutMs)),
      ),
      // 回调与等待语义必须一起搬过来：漏掉会让 onPending 永不触发、waitForHuman 失效
      ...(typeof req?.onPending === 'function' ? { onPending: req.onPending } : {}),
      ...(req?.waitForHuman === true ? { waitForHuman: true } : {}),
    };
    // 审计对：asked → decided，二者共用 requestId
    this.safeEmit('approval/asked', { ...normalized, requestId });

    const settle = (outcome: ApprovalOutcome, reason?: string): ApprovalOutcome => {
      this.safeEmit('approval/decided', {
        requestId,
        outcome,
        action: normalized.action,
        ...(reason ? { reason } : {}),
      });
      return outcome;
    };

    if (signal?.aborted) return settle('cancelled');
    // 无人值守策略：不打扰任何应答者，确定性拒绝
    if (this.effectivePolicy(normalized.sessionId) === 'never') return settle('rejected');

    const timeoutMs = normalized.timeoutMs ?? this.defaultTimeoutMs;
    const askOne = async (fn: ApprovalAnswerer): Promise<ApprovalOutcome> => {
      const raw = await Promise.resolve(fn(normalized));
      // 只认白名单值，避免应答者返回垃圾导致 fail-open
      return raw === 'allowed-once' || raw === 'rejected' || raw === 'cancelled' || raw === 'unavailable'
        ? raw
        : 'unavailable';
    };

    let decisionReason: string | undefined;
    const humanDecision = new Promise<ApprovalOutcome>((resolve) => {
      this.pending.set(requestId, {
        ...normalized,
        requestId,
        createdAt: Date.now(),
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
      timer = setTimeout(() => resolve('cancelled'), timeoutMs);
      onAbort = () => resolve('cancelled');
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    let countedWatcher = false;

    try {
      // 参与者：人工裁决（pending 队列）+ 超时/取消守卫 + 可选应答者链。
      // 没有应答者时**不能**把"立即 unavailable"的链放进竞速，否则会立刻压过
      // 人工裁决（微任务先于用户点击），让 WebUI 审批形同虚设。
      // 没有活跃人工通道（waitForHuman / 15s 内轮询过队列 / 已有等待者）时
      // 立即 fail-closed，不把人肉审批的微任务误当成“立刻不可用”。
      const waitsForHuman = normalized.waitForHuman === true || this.hasHumanChannel();
      if (this.answerers.length === 0 && !waitsForHuman) {
        return settle('unavailable');
      }
      if (waitsForHuman) {
        this.activeWatchers += 1;
        countedWatcher = true;
      }
      const racers: Array<Promise<ApprovalOutcome>> = [guards];
      if (waitsForHuman) racers.push(humanDecision);
      if (this.answerers.length > 0) {
        racers.push(
          (async (): Promise<ApprovalOutcome> => {
            for (const entry of this.answerers) {
              const result = await askOne(entry.fn).catch(
                (): ApprovalOutcome => 'unavailable',
              );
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
      this.pending.delete(requestId);
      if (countedWatcher && this.activeWatchers > 0) this.activeWatchers -= 1;
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  listPending(): PendingApproval[] {
    this.lastListPollAt = Date.now();
    return [...this.pending.values()].map(({ settle: _settle, ...rest }) => rest);
  }

  decide(requestId: string, allow: boolean, reason?: string): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    this.pending.delete(requestId);
    const normalizedReason = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
    entry.settle(allow ? 'allowed-once' : 'rejected', normalizedReason || undefined);
    return true;
  }

  private hasHumanChannel(): boolean {
    return this.activeWatchers > 0 ||
      (this.lastListPollAt > 0 && Date.now() - this.lastListPollAt <= HUMAN_QUEUE_FRESH_MS);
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
  new ApprovalServiceImpl(ctx, config);
}
