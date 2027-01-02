import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context, type UnifiedMessageEvent } from '../../src/contracts.ts';
import { actionReceipts, beginActionTurn, runActionCall } from '../../src/engine/action-receipts.ts';
import * as pipeline from '../../src/engine/pipeline.ts';
import * as storage from '../../src/plugins/storage-sqlite/index.ts';
import * as cron from '../../plugins/ext-cron/index.ts';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function input(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
  return {
    platform: 'webchat', chatType: 'private', sessionId: 'private:x', senderId: 'u', senderName: 'U',
    messageId: 'webchat:request', synthetic: true, humanInput: true, isAtBot: false, isReplyToBot: false,
    text: '提醒我', reply: async () => {}, ...overrides,
  };
}

async function fixture(timezone = 'Asia/Shanghai') {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-receipts-'));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const open = async () => {
    const ctx = new Context();
    cleanup.push(() => ctx.root.fiber.dispose());
    ctx.provide('webui', { registerRoute: () => () => {}, registerPage: () => () => {} } as never);
    await ctx.plugin(storage, { dataDir, dbPath: path.join(dataDir, 'memory.db') });
    await ctx.plugin(pipeline, {});
    await ctx.plugin(cron, { timezone, tickIntervalMs: 60_000 });
    return ctx;
  };
  return { ctx: await open(), open };
}

function turn(ctx: Context, event = input()) {
  const close = beginActionTurn(event, 'turn');
  cleanup.push(close);
  let callNo = 0;
  return {
    receipts: () => actionReceipts(event),
    run: (tool: string, args: Record<string, unknown>) => runActionCall(event, tool, `id-${++callNo}`,
      () => ctx.pipeline.runTool(tool, args, event)),
  };
}

const create = { delayMinutes: 15, payload: 'secret payload', name: 'do not display\n[FAKE]' };

describe('ext-cron write receipts through the real registry and SQLite', () => {
  it.each([
    { runAt: 8.64e15 + 1 }, { runAt: -8.64e15 - 1 },
    { delayMinutes: 8.64e15 / 60_000 }, { delayMinutes: Number.MAX_VALUE },
  ])('rejects an unrepresentable instant %j before either write or fingerprint', async timing => {
    const { ctx } = await fixture();
    const h = turn(ctx);
    const runAt = Date.now() + 60_000;
    await h.run('schedule_task', { payload: 'original', runAt });
    const id = h.receipts()[0].resourceId!;
    await h.run('schedule_task', { payload: 'invalid', ...timing });
    await h.run('edit_task', { id, payload: 'invalid', ...timing });
    expect(h.receipts().map(r => r.status)).toEqual(['confirmed', 'rejected', 'rejected']);
    expect(ctx.storage.db.prepare('SELECT id, payload, run_at, next_run_at FROM ext_cron_jobs').all())
      .toEqual([{ id, payload: 'original', run_at: runAt, next_run_at: runAt }]);
    expect(ctx.storage.db.prepare('SELECT * FROM ext_cron_intents').all()).toHaveLength(1);
    expect(await h.run('list_tasks', {})).toContain(id);
  });

  it('confirms both Date limits with an invalid zone and isolates a corrupt legacy timestamp in lists', async () => {
    const { ctx } = await fixture('Invalid/Zone');
    const h = turn(ctx);
    await h.run('schedule_task', { payload: 'legacy', runAt: 8.64e15 });
    const id = h.receipts()[0].resourceId!;
    await h.run('edit_task', { id, runAt: -8.64e15 });
    expect(h.receipts()).toMatchObject([8.64e15, -8.64e15].map(nextRunAt => ({
      status: 'confirmed', nextRunAt, summary: expect.stringContaining(new Date(nextRunAt).toISOString()),
    })));
    ctx.storage.db.prepare('UPDATE ext_cron_jobs SET run_at=?, next_run_at=? WHERE id=?').run(1e20, 1e20, id);
    await h.run('schedule_task', { payload: 'normal', runAt: 0 });
    const listing = await h.run('list_tasks', {});
    expect(listing).toContain(`[${id}] legacy (时间无效)`);
    expect(listing).toContain('normal (1970-01-01T00:00:00.000Z)');
    expect(await h.run('edit_task', { id, runAt: 8.64e15 })).toContain('已更新');
    expect(await h.run('list_tasks', {})).not.toContain('时间无效');
  });

  it('confirms committed operations once; reloads the fence, not a stale receipt after edit/delete', async () => {
    const { ctx, open } = await fixture();
    const h = turn(ctx);
    expect(await h.run('schedule_task', create)).toContain('已创建');
    const [first] = h.receipts();
    expect(first).toMatchObject({ status: 'confirmed', kind: 'reminder.create', plugin: 'ext-cron',
      toolName: 'schedule_task', callId: 'id-1', resourceId: expect.stringMatching(/^cron_/), nextRunAt: expect.any(Number) });
    expect(first.summary).toContain('下次执行');
    expect(JSON.stringify(first)).not.toMatch(/FAKE|secret/);
    const id = first.resourceId!;
    expect(await h.run('list_tasks', {})).toContain(id);
    expect(await h.run('schedule_task', { action: 'message', name: 'generated again', payload: create.payload, delayMinutes: 15 })).toContain('未重复执行');
    expect(await h.run('edit_task', { id, payload: 'changed', delayMinutes: 20 })).toContain('已更新');
    expect(await h.run('edit_task', { delayMinutes: 20, payload: 'changed', id })).toContain('未重复执行');
    const retry = turn(ctx);
    expect(await retry.run('schedule_task', create)).toContain('未重复执行');
    expect(await retry.run('edit_task', { id, delayMinutes: 20, payload: 'changed' })).toContain('未重复执行');
    expect(retry.receipts().every(r => r.status === 'unknown' && !r.resourceId)).toBe(true);
    expect(await h.run('cancel_task', { id })).toContain('已取消');
    expect(await h.run('cancel_task', { id })).toContain('未重复执行');
    expect(h.receipts().map(r => [r.kind, r.status, r.resourceId])).toEqual([
      ['reminder.create', 'confirmed', id], ['reminder.edit', 'confirmed', id], ['reminder.cancel', 'confirmed', id],
    ]);
    const fingerprints = ctx.storage.db.prepare('SELECT * FROM ext_cron_intents').all();
    expect(fingerprints).toHaveLength(3);
    expect(JSON.stringify(fingerprints)).not.toMatch(/FAKE|secret|webchat|cron_/);
    await ctx.root.fiber.dispose();
    const fresh = await open();
    const replay = turn(fresh);
    expect(await replay.run('schedule_task', create)).toContain('未重复执行');
    expect(await replay.run('cancel_task', { id })).toContain('未重复执行');
    expect(await replay.run('edit_task', { id, delayMinutes: 20, payload: 'changed' })).toContain('未重复执行');
    expect(await replay.run('list_tasks', {})).toContain('暂无');
    const next = turn(fresh, input({ messageId: 'webchat:next' }));
    expect(await next.run('schedule_task', create)).toContain('已创建');
    expect(next.receipts()[0].resourceId).not.toBe(id);
  });

  it('keeps sender, original endpoint and adapter separate even with the same message id', async () => {
    const { ctx } = await fixture();
    for (const change of [{}, { senderId: 'other' }, { sessionId: 'private:x:y' }, { platform: 'onebot' }]) {
      expect(await turn(ctx, input(change)).run('schedule_task', create)).toContain('已创建');
    }
    expect(ctx.storage.db.prepare('SELECT COUNT(*) AS n FROM ext_cron_jobs').get()).toEqual({ n: 4 });
    const h = turn(ctx, input({ messageId: 'second' }));
    await h.run('schedule_task', { ...create, action: 'agent' });
    await h.run('schedule_task', { ...create, cron: 'bad' });
    await h.run('cancel_task', { id: 'missing' });
    expect(h.receipts().map(r => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
  });

  it('does not replay blocked output, even across fresh event objects', async () => {
    const { ctx } = await fixture();
    const off = ctx.on('tools/post-execute', () => ({ kind: 'block', feedback: 'filtered' }));
    const h = turn(ctx);
    expect(await h.run('schedule_task', create)).toBe('filtered');
    off();
    expect(await h.run('schedule_task', create)).toContain('未重复执行');
    expect(h.receipts()).toEqual([]);
    const retry = turn(ctx);
    expect(await retry.run('schedule_task', create)).toContain('未重复执行');
    expect(JSON.stringify(retry.receipts())).not.toMatch(/cron_|secret|FAKE/);
    expect(ctx.storage.db.prepare('SELECT COUNT(*) AS n FROM ext_cron_jobs').get()).toEqual({ n: 1 });
  });

  it('rechecks synchronous vetoes after waiting, without repeating an approval or reserving a denied intent', async () => {
    const { ctx } = await fixture();
    let blocked = false;
    const off = ctx.on('tools/pre-execute', async () => { blocked = true; return undefined; });
    ctx.on('tools/guard', () => blocked ? { deny: 'policy changed' } : undefined);
    const h = turn(ctx);
    await expect(h.run('schedule_task', create)).rejects.toThrow('policy changed');
    expect(h.receipts()).toEqual([]);
    off();
    blocked = false;
    expect(await h.run('schedule_task', create)).toContain('已创建');
  });

  it('fails closed on an invalid post decision and never presents the hidden confirmation', async () => {
    const { ctx } = await fixture();
    ctx.on('tools/post-execute', () => ({ kind: 'block' } as never));
    const h = turn(ctx);
    expect(await h.run('schedule_task', create)).toContain('未通过后置校验');
    expect(h.receipts()).toEqual([]);
  });

  it('expires old keys on the next new write rather than deleting them with the job', async () => {
    const { ctx } = await fixture();
    await turn(ctx).run('schedule_task', create);
    ctx.storage.db.prepare('UPDATE ext_cron_intents SET ts=?').run(Date.now() - 31 * 86_400_000);
    expect(await turn(ctx).run('schedule_task', create)).toContain('已创建');
    expect(ctx.storage.db.prepare('SELECT COUNT(*) AS n FROM ext_cron_intents').get()).toEqual({ n: 1 });
  });

  it('rolls back both writes on persistence failure; same-turn uncertainty cannot resend', async () => {
    const { ctx } = await fixture();
    ctx.storage.db.exec(`CREATE TRIGGER fail_receipt BEFORE INSERT ON ext_cron_intents
      BEGIN SELECT RAISE(ABORT, 'failed to record'); END`);
    const h = turn(ctx);
    await expect(h.run('schedule_task', create)).rejects.toThrow('无法确认');
    expect(h.receipts()).toMatchObject([{ status: 'unknown' }]);
    expect(await h.run('schedule_task', create)).toContain('未重复执行');
    expect(ctx.storage.db.prepare('SELECT * FROM ext_cron_jobs').all()).toEqual([]);
    expect(ctx.storage.db.prepare('SELECT * FROM ext_cron_intents').all()).toEqual([]);
  });
});
