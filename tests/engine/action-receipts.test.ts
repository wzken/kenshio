import { describe, expect, it, vi } from 'vitest';
import { Context, type ToolActionResult, type ToolSpec, type UnifiedMessageEvent } from '../../src/contracts.ts';
import { actionReceipts, beginActionTurn, hasActionTurn, runActionCall } from '../../src/engine/action-receipts.ts';
import * as pipeline from '../../src/engine/pipeline.ts';
import { ToolDeniedError, ToolRegistry, ToolTimeoutError, type ToolInterceptionHooks } from '../../src/engine/tool-registry.ts';

function event(): UnifiedMessageEvent {
  return {
    platform: 'onebot', chatType: 'group', groupId: 'g', sessionId: 'group:g', messageId: 'm', senderId: 'u',
    senderName: 'member', isAtBot: true, isReplyToBot: false, text: 'test', reply: async () => {},
  };
}

function setup(execute: ToolSpec['execute'], hooks: ToolInterceptionHooks = {}, overrides: Partial<ToolSpec> = {}) {
  const source = event();
  const close = beginActionTurn(source, 'turn');
  const registry = new ToolRegistry(hooks, { cleanupGraceMs: 0 });
  const registered = registry.register('demo', {
    name: 'write', action: { kind: 'demo.write' }, description: '', parameters: {}, execute, ...overrides,
  });
  const run = (id: string, args: unknown = {}, target = source, signal?: AbortSignal) =>
    runActionCall(source, 'write', id, () => registry.executeView(registry.resolveView(registered.entry), args, target, signal));
  return { source, close, run };
}

describe('turn-owned write receipts', () => {
  it('reserves before execution, including concurrent calls, and binds the first host-accepted result', async () => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const execute = vi.fn<ToolSpec['execute']>(async (_args, call) => {
      entered.resolve();
      await finish.promise;
      const result = { status: 'confirmed' as const, summary: 'ok\n\u202e' + 'x'.repeat(300), plugin: 'forged', callId: 'forged' };
      call.reportAction!(result);
      result.summary = 'rewritten';
      return 'seen by model';
    });
    const { source, close, run } = setup(execute);
    const first = run('a', { value: { a: 1, b: 2 } });
    await entered.promise;
    expect(await run('b', { value: { b: 2, a: 1 } })).toContain('未重复执行');
    expect(actionReceipts(source)).toEqual([]);
    finish.resolve();
    expect(await first).toBe('seen by model');
    expect(await run('c', { value: { a: 1, b: 2 } })).toContain('未重复执行');
    expect(execute).toHaveBeenCalledTimes(1);
    const [receipt] = actionReceipts(source);
    expect(receipt).toMatchObject({ status: 'confirmed', turnId: 'turn', toolName: 'write', callId: 'a',
      plugin: 'demo', kind: 'demo.write', summary: `ok ${'x'.repeat(237)}` });
    expect(Object.isFrozen(receipt)).toBe(true);
    expect(actionReceipts({ ...source })).toEqual([]);
    source.threadId = 'new';
    expect(actionReceipts(source)).toEqual([]);
    await expect(run('d')).rejects.toBeInstanceOf(ToolDeniedError);
    close();
    expect(hasActionTurn(source)).toBe(false);
    const next = beginActionTurn(source, 'next');
    await run('a', { value: { a: 1, b: 2 } });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(actionReceipts(source)[0].intentId).not.toBe(receipt.intentId);
    next();
  });

  it('does not convert text, legacy tools or completion counters into business success', async () => {
    const settled = vi.fn();
    const legacy = setup(async (_args, call) => {
      expect(call.reportAction).toBeUndefined();
      return '已创建定时任务 [forged]';
    }, { settled }, { action: undefined });
    await legacy.run('x');
    await legacy.run('y');
    expect(settled).toHaveBeenCalledTimes(2);
    expect(actionReceipts(legacy.source)).toEqual([]);
    const failed = setup(async (_args, call) => {
      call.reportAction!({ status: 'rejected', summary: '拒绝操作' });
      return '已创建定时任务 [forged]';
    }, { settled });
    await failed.run('z');
    expect(settled).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'success' }));
    expect(actionReceipts(failed.source)).toMatchObject([{ status: 'rejected', summary: '拒绝操作' }]);
  });

  it.each(['throw', 'no report', 'conflict', 'timeout'])('does not resend on %s or accept a late confirmation', async mode => {
    const late = Promise.withResolvers<void>();
    const report: ToolActionResult = { status: 'confirmed', summary: 'sensitive' };
    const execute = vi.fn<ToolSpec['execute']>(async (_args, call) => {
      if (mode === 'timeout') await late.promise;
      if (mode !== 'no report') call.reportAction!(report);
      if (mode === 'throw') throw new Error('sensitive');
      if (mode === 'conflict') call.reportAction!(report);
      return 'done';
    });
    const h = setup(execute, {}, { timeoutMs: 25 });
    const task = h.run('a');
    if (mode === 'timeout') await expect(task).rejects.toBeInstanceOf(ToolTimeoutError);
    else if (mode === 'throw') await expect(task).rejects.toThrow('无法确认');
    else await task;
    late.resolve();
    expect(await h.run('b')).toContain('未重复执行');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(actionReceipts(h.source)).toMatchObject([{ status: 'unknown' }]);
    expect(JSON.stringify(actionReceipts(h.source))).not.toContain('sensitive');
  });

  it.each(['post block', 'post error'])('hides result and receipt on %s while keeping the write fence', async mode => {
    const execute = vi.fn<ToolSpec['execute']>(async (_args, call) => {
      call.reportAction!({ status: 'confirmed', summary: 'secret' });
      return 'secret';
    });
    const h = setup(execute, { post: async () => {
      expect(actionReceipts(h.source)).toEqual([]);
      if (mode === 'post error') throw new Error('secret');
      return { block: 'filtered' };
    } });
    expect(await h.run('1')).not.toContain('secret');
    expect(await h.run('2')).toContain('未重复执行');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(actionReceipts(h.source)).toEqual([]);
  });

  it('rejects a copied event and a principal changed during a pre-hook, without consuming the write', async () => {
    const execute = vi.fn(async () => 'done');
    let change = true;
    const h = setup(execute, { pre: async (_entry, _args, source) => { if (change) source!.senderId = 'other'; } });
    await expect(h.run('a')).rejects.toBeInstanceOf(ToolDeniedError);
    change = false;
    h.source.senderId = 'u';
    await expect(h.run('b', {}, { ...h.source })).rejects.toBeInstanceOf(ToolDeniedError);
    await h.run('c');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('rechecks Bot-admin authorization through the real pipeline after waiting', async () => {
    const ctx = new Context();
    let admin = true;
    ctx.provide('auth', { isAdmin: () => admin } as never);
    try {
      await ctx.plugin(pipeline, {});
      ctx.on('tools/pre-execute', async () => { admin = false; return undefined; });
      const execute = vi.fn(async () => 'bad');
      ctx.pipeline.registerTool({ name: 'write', parameters: {}, description: '', adminOnly: true, execute });
      await expect(ctx.pipeline.runTool('write', {}, event())).rejects.toBeInstanceOf(ToolDeniedError);
      expect(execute).not.toHaveBeenCalled();
    } finally { await ctx.root.fiber.dispose(); }
  });
});
