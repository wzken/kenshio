import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Context,
  type ToolCallContext,
  type ToolSpec,
  type UnifiedMessageEvent,
} from '../../src/contracts.ts';
import * as approvalPlugin from '../../src/plugins/approval/index.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import {
  ToolDeniedError,
  ToolRegistry,
  ToolTimeoutError,
} from '../../src/engine/tool-registry.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function event(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
  return {
    platform: 'onebot',
    chatType: 'group',
    sessionId: 'group:p14',
    groupId: 'p14',
    senderId: 'u1',
    senderName: 'U1',
    isAtBot: true,
    isReplyToBot: false,
    text: 'run',
    reply: async () => {},
    ...overrides,
  };
}

function tool(
  execute: (args: Record<string, unknown>, call: ToolCallContext) => Promise<string>,
  overrides: Partial<ToolSpec> = {},
): ToolSpec {
  return {
    name: 'p14_tool',
    description: 'P1.4 tool',
    parameters: { type: 'object', properties: {} },
    execute,
    ...overrides,
  };
}

describe('P1.4 ToolRegistry cancellation and timeout boundary', () => {
  it.each(['policy source', 'disabled tool', 'changed scope', 'admin-only policy', 'disposed registration'])(
    'rechecks %s after an asynchronous pre-execution guard', async (change) => {
      const entered = Promise.withResolvers<void>();
      const guard = Promise.withResolvers<void>();
      const registry = new ToolRegistry({ pre: () => { entered.resolve(); return guard.promise; } });
      const execute = vi.fn(async () => 'ran');
      const registered = registry.register('demo', tool(execute));
      const pending = registry.executeView(registry.resolveView(registered.entry), {}, event());
      await entered.promise;
      if (change === 'policy source') registry.setPolicySourceAvailable('policy-manager', false);
      else if (change === 'disabled tool') registry.setPolicy('p14_tool', { enabled: false });
      else if (change === 'changed scope') registry.setPolicy('p14_tool', { scope: 'private' });
      else if (change === 'admin-only policy') registry.setPolicy('p14_tool', { adminOnly: true });
      else {
        registered.dispose();
        registry.register('demo', tool(execute));
      }
      guard.resolve();
      await expect(pending).rejects.toBeInstanceOf(ToolDeniedError);
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it('short-circuits a pre-cancelled call before pre or execute', async () => {
    const pre = vi.fn(async () => {});
    const execute = vi.fn(async () => 'ran');
    const registry = new ToolRegistry({ pre });
    const registered = registry.register('demo', tool(execute));
    const controller = new AbortController();
    controller.abort();

    await expect(
      registry.executeView(registry.resolveView(registered.entry), {}, undefined, controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError', message: '工具执行已取消' });
    expect(pre).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('fails closed when a pre hook throws', async () => {
    const registry = new ToolRegistry({
      pre: async () => {
        throw new Error('policy backend offline');
      },
    });
    const registered = registry.register('demo', tool(async () => 'ran'));

    await expect(
      registry.executeView(registry.resolveView(registered.entry), {}),
    ).rejects.toBeInstanceOf(ToolDeniedError);
  });

  it('does not count a slow pre hook against the execute timeout', async () => {
    const registry = new ToolRegistry({
      pre: async () => {
        await new Promise((resolve) => setTimeout(resolve, 180));
      },
    });
    const registered = registry.register(
      'demo',
      tool(async () => 'executed', { timeoutMs: 60 }),
    );

    const startedAt = Date.now();
    await expect(
      registry.executeView(registry.resolveView(registered.entry), {}),
    ).resolves.toBe('executed');
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(160);
  });

  it('interrupts a pending pre hook through the caller signal', async () => {
    const registry = new ToolRegistry({
      pre: async (_entry, _args, _event, signal) => {
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('pre aborted')), { once: true });
        });
      },
    });
    const execute = vi.fn(async () => 'should-not-run');
    const registered = registry.register('demo', tool(execute));
    const controller = new AbortController();
    const pending = registry.executeView(
      registry.resolveView(registered.entry),
      {},
      undefined,
      controller.signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('gives even a 0ms cleanup grace one event-loop turn before rejecting', async () => {
    let cleaned = false;
    const registry = new ToolRegistry({}, { cleanupGraceMs: 0 });
    const registered = registry.register(
      'demo',
      tool(
        (_args, call) => new Promise<string>((_resolve, reject) => {
          call.signal.addEventListener(
            'abort',
            () => {
              setTimeout(() => {
                cleaned = true;
                reject(new Error('late cleanup'));
              }, 0);
            },
            { once: true },
          );
        }),
        { timeoutMs: 20 },
      ),
    );

    await expect(
      registry.executeView(registry.resolveView(registered.entry), {}),
    ).rejects.toBeInstanceOf(ToolTimeoutError);
    expect(cleaned).toBe(true);
  });

  it('races cooperative cleanup against the grace period and reports one cancellation', async () => {
    vi.useFakeTimers();
    try {
      const settled = vi.fn();
      const registry = new ToolRegistry({ settled });
      const controller = new AbortController();
      const registered = registry.register('demo', tool((_args, call) => new Promise<string>((resolve) => {
        call.signal.addEventListener('abort', () => setTimeout(() => resolve('cleaned'), 10), { once: true });
      })));
      const pending = registry.executeView(registry.resolveView(registered.entry), {}, undefined, controller.signal);
      const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await vi.advanceTimersByTimeAsync(10);
      expect(settled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: 'cancelled' }));
      await rejected;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps cleanup for a non-cooperative tool at 1500ms', async () => {
    vi.useFakeTimers();
    try {
      const settled = vi.fn();
      const registry = new ToolRegistry({ settled }, { cleanupGraceMs: 20_000 });
      const controller = new AbortController();
      const registered = registry.register('demo', tool(() => new Promise(() => {})));
      const pending = registry.executeView(registry.resolveView(registered.entry), {}, undefined, controller.signal);
      const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await vi.advanceTimersByTimeAsync(1499);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await rejected;
      expect(settled).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('interrupts a hanging post hook and a pending human approval', async () => {
    let postStarted!: () => void;
    const postSeen = new Promise<void>((resolve) => { postStarted = resolve; });
    const registry = new ToolRegistry({
      post: async () => {
        postStarted();
        await new Promise(() => {});
      },
    });
    const registered = registry.register('demo', tool(async () => 'done'));
    const postController = new AbortController();
    const postPending = registry.executeView(
      registry.resolveView(registered.entry),
      {},
      undefined,
      postController.signal,
    );
    await postSeen;
    postController.abort();
    await expect(postPending).rejects.toMatchObject({ name: 'AbortError' });

    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pipelinePlugin, {});
    await ctx.plugin(approvalPlugin, { defaultTimeoutMs: 5_000 });
    ctx.on('tools/pre-execute', () => ({ kind: 'ask', reason: '需要人工确认' }));
    const execute = vi.fn(async () => 'approved');
    ctx.pipeline.registerTool(tool(execute));

    const approvalController = new AbortController();
    const approvalPending = ctx.pipeline.runTool(
      'p14_tool',
      {},
      event(),
      approvalController.signal,
    );
    await vi.waitFor(() => expect(ctx.approval.listPending()).toHaveLength(1));
    approvalController.abort();

    await expect(approvalPending).rejects.toMatchObject({ name: 'AbortError' });
    expect(execute).not.toHaveBeenCalled();
    expect(ctx.approval.listPending()).toHaveLength(0);
  });

  it('turns a pre-hook timeout into ToolDeniedError through the pipeline bridge', async () => {
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pipelinePlugin, { hookTimeoutMs: 20 });
    ctx.on('tools/pre-execute', () => new Promise(() => {}));
    ctx.pipeline.registerTool(tool(async () => 'should-not-run'));

    await expect(ctx.pipeline.invokeTool('p14_tool', {}, event())).rejects.toBeInstanceOf(
      ToolDeniedError,
    );
  });
});
