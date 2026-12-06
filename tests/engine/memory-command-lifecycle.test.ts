import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type UnifiedMessageEvent } from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import {
  registerMemoryCommand,
  registerMemoryDistillCommand,
  registerMemoryRecallCommand,
} from '../../src/engine/memory-command.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';

describe('memory slash contribution lifecycle', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup() {
    const ctx = new Context();
    const db = openLedgerDb();
    const cognitive = createCognitiveLedger(db);
    ctx.provide('cognitive', cognitive);
    ctx.provide('recall', createRecallService(db));
    await ctx.plugin(pipelinePlugin, {});
    await ctx.plugin({ name: 'memory-ledger-command', inject: ['pipeline', 'cognitive'], apply: registerMemoryCommand });
    cleanups.push(async () => {
      await ctx.root.fiber.dispose();
      db.close();
    });
    const command = async (text: string) => {
      const replies: string[] = [];
      const event: UnifiedMessageEvent = {
        platform: 'onebot', chatType: 'group', sessionId: 'group:100', groupId: '100',
        senderId: 'user-1', senderName: 'user-1', text, isAtBot: true, isReplyToBot: false,
        reply: async (reply) => { replies.push(typeof reply === 'string' ? reply : reply.text ?? ''); },
      };
      expect(await ctx.pipeline.handleControl(event)).toBe(true);
      return replies.join('\n');
    };
    return { ctx, cognitive, command };
  }

  it('registers search only while its owner is mounted and preserves ledger writes after unload', async () => {
    const { ctx, command } = await setup();
    expect(await command('/记忆 help')).not.toContain('/记忆 查');
    expect(await command('/记忆 记 喜欢乌龙茶')).toContain('已记住');
    for (let index = 0; index < 2; index++) {
      const owner = await ctx.plugin({ name: 'memory-recall-command', apply: registerMemoryRecallCommand });
      expect(await command('/记忆 help')).toContain('/记忆 查');
      expect(await command('/记忆 查 乌龙茶')).toContain('喜欢乌龙茶');
      await owner.dispose();
      const help = await command('/记忆 查 乌龙茶');
      expect(help).toContain('用法');
      expect(help).not.toContain('/记忆 查');
    }
    expect(await command('/记忆 记 喜欢龙井茶')).toContain('已记住');
  });

  it('removes the distill action on unload even when the service remains available', async () => {
    const { ctx, command } = await setup();
    ctx.provide('auth', { isAdmin: () => true });
    const distill = vi.fn(async () => ({
      ok: true, processed: 1, claims: 0, relations: 0, supersedes: 0, coreBlocks: 0,
      tokensUsed: 0, budget: { day: '2026-12-06', limit: 10, spent: 0, remaining: 10 },
    }));
    ctx.provide('distiller', { distill });
    const owner = await ctx.plugin({ name: 'memory-distill-command', apply: registerMemoryDistillCommand });
    expect(await command('/记忆 蒸馏')).toContain('蒸馏完成');
    expect(distill).toHaveBeenCalledTimes(1);
    await owner.dispose();
    expect(await command('/记忆 蒸馏')).not.toContain('/记忆 蒸馏');
    expect(distill).toHaveBeenCalledTimes(1);
  });

  it('keeps contribution discovery separate between application roots', async () => {
    const first = await setup();
    const second = await setup();
    await first.ctx.plugin({ name: 'memory-recall-command', apply: registerMemoryRecallCommand });
    expect(await first.command('/记忆 help')).toContain('/记忆 查');
    expect(await second.command('/记忆 help')).not.toContain('/记忆 查');
  });
});

