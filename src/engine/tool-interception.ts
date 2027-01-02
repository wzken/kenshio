import type { Context, ReplyContent, ToolDecision, ToolExecution, UnifiedMessageEvent } from '../contracts.ts';
import { HookTimeoutError } from './reply-format.ts';
import type { RegisteredToolEntry } from './tool-registry.ts';
import { isReceiptRead } from './action-receipts.ts';

/**
 * 工具拦截链的事件桥。`tools/guard` 通过宿主 bail 收集首个同步拒绝，
 * 通过后才进入支持异步审批的 `tools/pre-execute`。
 *
 * 由宿主按注册顺序提供回调，执行器负责超时、取消和策略：
 * - 前置：任何 `deny` 都拒绝。`ask` 只有获得一次性审批才可继续；
 * - 后置：`block` 用纠错反馈替换结果，模型不会看到原始输出；
 * - 前置监听器抛错/超时：fail-closed；后置异常时动作工具隐藏结果，旧工具保持原行为；
 * - 前置、审批、后置都接受调用方 signal，`/stop` 等取消可立即打断等待。
 */

function cancellationError(): Error {
  const error = new Error('工具执行已取消');
  error.name = 'AbortError';
  return error;
}

function withAbortableTimeout<T>(
  label: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fn: () => T | Promise<T>,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(cancellationError());
  return new Promise<T>((resolve, reject) => {
    const startedAt = performance.now();
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      action();
    };
    const onAbort = (): void => finish(() => reject(cancellationError()));
    const timer = setTimeout(
      () => finish(() => reject(new HookTimeoutError(label, timeoutMs))),
      timeoutMs,
    );
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(() => {
        if (settled) throw cancellationError();
        return fn();
      })
      .then(
        (value) => finish(() => {
          if (performance.now() - startedAt >= timeoutMs) reject(new HookTimeoutError(label, timeoutMs));
          else resolve(value);
        }),
        (error: unknown) => finish(() => reject(error)),
      );
  });
}

/** Synchronous and monotone: safe to repeat after a wait without asking for approval twice. */
export function runToolGuard(ctx: Context, hookTimeoutMs: number, exec: ToolExecution) {
  if (exec.signal?.aborted) throw cancellationError();
  const startedAt = performance.now();
  const veto = ctx.bail('tools/guard', exec);
  if (veto !== undefined && typeof veto.deny !== 'string') {
    // The host veto hook is synchronous. A Promise from a JavaScript plugin must not
    // conceal subsequent guards, including when it eventually abstains.
    void Promise.resolve(veto).catch(() => {});
    throw new Error('tools/guard 必须同步返回拒绝或 undefined');
  }
  if (performance.now() - startedAt >= hookTimeoutMs) {
    throw new HookTimeoutError('tools/guard', hookTimeoutMs);
  }
  if (exec.signal?.aborted) throw cancellationError();
  return veto;
}

export async function runToolPreHooks(
  ctx: Context,
  hookTimeoutMs: number,
  entry: RegisteredToolEntry,
  args: unknown,
  event?: UnifiedMessageEvent,
  signal?: AbortSignal,
): Promise<{ deny?: string } | void> {
  const exec = { toolName: entry.exposedName, plugin: entry.plugin, args, event, signal };
  const veto = runToolGuard(ctx, hookTimeoutMs, exec);
  if (veto) return veto;

  const callbacks = ctx.events.dispatch('serial', ['tools/pre-execute', exec]);
  for (const cb of callbacks) {
    const decision: ToolDecision | undefined = await withAbortableTimeout(
      'tools/pre-execute',
      hookTimeoutMs,
      signal,
      () => cb(exec),
    );
    if (decision === undefined || decision?.kind === 'allow') continue;
    if (decision?.kind === 'deny' && typeof decision.reason === 'string') return { deny: decision.reason };
    if (decision?.kind !== 'ask' || (decision.reason !== undefined && typeof decision.reason !== 'string')) {
      throw new Error('tools/pre-execute 返回无效决策');
    }
    if (entry.spec.slashOnly) return { deny: '真人控制指令不能发起递归审批' };
    // ask：交给审批 seam；只有 allowed-once 才继续，其余一律拒绝（fail-closed）
    const approval = ctx.get('approval');
    if (!approval) {
      return { deny: decision.reason ?? '该工具需要审批，但当前没有可用的审批通道' };
    }
    const outcome = await approval.request({
      action: `tool:${entry.exposedName}`,
      summary: decision.reason ?? `工具 ${entry.exposedName} 需要人工确认`,
      details: { args, chatType: event?.chatType, senderId: event?.senderId },
      sessionId: event?.sessionId,
      requesterId: event?.senderId,
    }, signal);
    if (outcome === 'allowed-once') continue;
    const reasonMap: Record<string, string> = {
      rejected: '审批被拒绝',
      cancelled: '审批超时或被撤回',
      unavailable: '没有可用的审批通道',
    };
    return { deny: `${decision.reason ?? '该工具需要审批'}（${reasonMap[outcome] ?? '未获批准'}）` };
  }
}

export async function runToolPostHooks(
  ctx: Context,
  hookTimeoutMs: number,
  entry: RegisteredToolEntry,
  args: unknown,
  result: string | ReplyContent | null | undefined,
  event?: UnifiedMessageEvent,
  signal?: AbortSignal,
): Promise<{ block?: string } | void> {
  const value = result ?? '';
  const exec = { toolName: entry.exposedName, plugin: entry.plugin, args, event, signal };
  const callbacks = ctx.events.dispatch('serial', ['tools/post-execute', exec, value]);
  for (const cb of callbacks) {
    const decision = await withAbortableTimeout(
      'tools/post-execute',
      hookTimeoutMs,
      signal,
      () => cb(exec, value),
    );
    if (decision === undefined || decision?.kind === 'accept') continue;
    if (decision?.kind === 'block' && typeof decision.feedback === 'string') return { block: decision.feedback };
    if (entry.spec.action || isReceiptRead(entry, event)) throw new Error('tools/post-execute 返回无效决策');
  }
}
