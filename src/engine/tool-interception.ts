import type { Context, ReplyContent, UnifiedMessageEvent } from '../contracts.ts';
import { HookTimeoutError } from './reply-format.ts';
import type { RegisteredToolEntry } from './tool-registry.ts';

/**
 * 工具拦截链的事件桥：把 `tools/pre-execute` / `tools/post-execute` 事件转成
 * ToolRegistry 需要的钩子。
 *
 * 语义（与 DSH 的拦截 waterfall 对齐，但保持 Cordis `dispatch('serial')` 的既有写法）：
 * - 按注册顺序询问监听器，**首个非空决策生效**；
 * - 前置：`allow` 放行、`deny` 拒绝并把 reason 回填给模型、`ask` 在无审批通道时按拒绝处理（fail-closed）；
 * - 后置：`block` 用纠错反馈替换结果，模型不会看到原始输出；
 * - 前置监听器抛错/超时：fail-closed；后置监听器抛错：保留原结果并记录日志；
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
      .then(fn)
      .then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(error)),
      );
  });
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
  const callbacks = ctx.events.dispatch('serial', ['tools/pre-execute', exec]);
  for (const cb of callbacks) {
    const decision = await withAbortableTimeout(
      'tools/pre-execute',
      hookTimeoutMs,
      signal,
      () => cb(exec),
    );
    if (!decision) continue;
    if (decision.kind === 'allow') return;
    if (decision.kind === 'deny') return { deny: decision.reason };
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
    if (outcome === 'allowed-once') return;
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
    if (!decision) continue;
    if (decision.kind === 'block') return { block: decision.feedback };
  }
}
