import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type ChatRequest, type ChatResult, type ScopeKey } from '../../src/contracts.ts';
import * as pipeline from '../../src/engine/pipeline.ts';
import * as conversation from '../../src/plugins/conversation-core.ts';
import { createFakeLlm } from '../engine/live-harness.ts';
import { installMemoryDistill } from '../../src/plugins/memory-distill.ts';
import { installLongTermProvider, readMemorySystemConfig } from '../../src/plugins/memory-system.ts';
import { seedAtom, insertFtsContent, ftsContentOf } from '../ledger/ledger-test-utils.ts';
import * as storage from '../../src/plugins/storage-sqlite/index.ts';

const scope = 'qq:group:100' as ScopeKey;

async function createHost(chat: (request: ChatRequest) => Promise<ChatResult>) {
  const ctx = new Context();
  await ctx.plugin(storage, { dbPath: ':memory:' });
  const { db } = ctx.storage;
  ctx.provide('llm', { ...createFakeLlm().service, chat });
  await ctx.plugin(pipeline);
  await ctx.plugin(conversation);
  installLongTermProvider(ctx, db, 'full');
  return { db, ctx };
}

function response(): ChatResult {
  return { text: JSON.stringify({ claims: [{ ref: 'new:1', content: '用户喜欢拿铁', subjectKey: 'u1:drink', category: 'preference', confidence: 0.9 }] }) };
}

describe('memory-distill lifecycle', () => {
  const memoryDistill = { inject: ['storage', 'cognitive', 'llm', 'pipeline'], apply: installMemoryDistill };
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
    vi.useRealTimers();
  });

  it('defaults only absent settings and rejects invalid intervals or learning flags', () => {
    expect(readMemorySystemConfig({ distillIntervalMs: 4000 }).distillIntervalMs).toBe(4000);
    expect(readMemorySystemConfig({})).toEqual({ distillIntervalMs: 300_000, learningEnabled: true, longTermEnabled: true });
    for (const value of ['4000', NaN, 999, 1000.5, 3_600_001, null]) {
      expect(() => readMemorySystemConfig({ distillIntervalMs: value })).toThrow(/distillIntervalMs/);
    }
    for (const value of ['false', 1, null]) {
      expect(() => readMemorySystemConfig({ learningEnabled: value })).toThrow(/布尔/);
      expect(() => readMemorySystemConfig({ longTermEnabled: value })).toThrow(/布尔/);
    }
  });

  it('drains older pending scopes across capped rounds while recent scopes keep receiving messages', async () => {
    vi.useFakeTimers();
    const chat = vi.fn(async (_request: ChatRequest) => ({ text: '{}' }));
    const { db, ctx } = await createHost(chat);
    cleanups.push(async () => { await ctx.root.fiber.dispose(); });
    const scopes = Array.from({ length: 22 }, (_, i) => `qq:group:${i}`);
    for (const scopeKey of scopes) {
      seedAtom(db, { id: `${scopeKey}:first`, scopeKey, content: '这是第一条需要蒸馏的原话' });
    }
    await ctx.plugin(memoryDistill, { distillIntervalMs: 1_000, batchSize: 1 });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(chat.mock.calls.map(([request]) => request.sessionId)).toEqual(scopes.slice(0, 20).map((key) => `distill:${key}`));

    for (const scopeKey of scopes.slice(2)) {
      seedAtom(db, { id: `${scopeKey}:next`, scopeKey, content: '这是新收到的另一条原话' });
    }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(chat.mock.calls.slice(20).map(([request]) => request.sessionId)).toEqual([
      ...scopes.slice(20), ...scopes.slice(2, 20),
    ].map((key) => `distill:${key}`));

    await vi.advanceTimersByTimeAsync(2_000);
    expect(chat.mock.calls.slice(40).map(([request]) => request.sessionId)).toEqual(scopes.slice(20).map((key) => `distill:${key}`));
  });

  it('skips drained and backed-off partitions while keeping persona prompts and cursors separate', async () => {
    vi.useFakeTimers();
    const chat = vi.fn(async (_request: ChatRequest) => ({ text: '{}' }));
    const { db, ctx } = await createHost(chat);
    cleanups.push(async () => { await ctx.root.fiber.dispose(); });
    const blockedPersona = 'blocked';
    const readyPersona = 'ready';
    const blockedKey = JSON.stringify([scope, blockedPersona]);
    const readyKey = JSON.stringify([scope, readyPersona]);
    const blocked = seedAtom(db, { id: 'blocked', scopeKey: scope, personaId: blockedPersona, content: '退避的人格原话' });
    const drained = seedAtom(db, { id: 'drained', scopeKey: scope, content: '已经蒸馏的共享原话' });
    seedAtom(db, { id: 'wrong-visibility', scopeKey: scope, visibility: 'private', content: '可见性不匹配的原话' });
    const ready = seedAtom(db, { id: 'ready', scopeKey: scope, personaId: readyPersona, content: '可蒸馏的人格原话' });
    const nextAt = Date.now() + 3_000;
    db.prepare('INSERT INTO distill_cursor (scope_key, last_seq, updated_at) VALUES (?, ?, ?)').run(scope, drained, Date.now());
    db.prepare('INSERT INTO distill_backoff (scope_key, attempts, next_at, updated_at) VALUES (?, 1, ?, ?)').run(blockedKey, nextAt, Date.now());
    await ctx.plugin(memoryDistill, { distillIntervalMs: 1_000, scopesPerRound: 1 });
    const cursor = db.prepare('SELECT last_seq FROM distill_cursor WHERE scope_key = ?').pluck();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(chat).toHaveBeenCalledTimes(1);
    const request = chat.mock.calls[0]![0];
    expect(request.sessionId).toBe(`distill:${readyKey}`);
    expect(request.messages[1]?.content).toContain('可蒸馏的人格原话');
    expect(request.messages[1]?.content).not.toContain('退避的人格原话');
    expect(cursor.get(readyKey)).toBe(ready);
    expect(cursor.get(scope)).toBe(drained);
    expect(cursor.get(blockedKey)).toBeUndefined();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(chat.mock.calls.map(([call]) => call.sessionId)).toEqual([`distill:${readyKey}`, `distill:${blockedKey}`]);
    expect(cursor.get(blockedKey)).toBe(blocked);
  });

  it('owns scheduling and pruning, drains non-cooperative requests and prevents writes after disposal', async () => {
    vi.useFakeTimers();
    let finish!: (value: ChatResult) => void;
    const chat = vi.fn((_request: ChatRequest) => new Promise<ChatResult>((resolve) => { finish = resolve; }));
    const { db, ctx } = await createHost(chat);
    cleanups.push(async () => { await ctx.root.fiber.dispose(); });
    seedAtom(db, { id: 'source', scopeKey: scope, kind: 'utterance', authorId: 'u1', content: '用户长期喜欢喝拿铁' });
    const hostTimers = vi.getTimerCount(); // conversation-core also owns expiring local challenges.
    const fiber = await ctx.plugin(memoryDistill, { distillIntervalMs: 10, pruneIntervalMs: 10 });
    const service = ctx.get('distiller')!;
    await vi.advanceTimersByTimeAsync(10);
    expect(chat).toHaveBeenCalledTimes(1);
    const signal = chat.mock.calls[0]![0].signal!;
    await fiber.dispose();
    expect(signal.aborted).toBe(true);
    expect(ctx.get('distiller')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(hostTimers);
    const before = JSON.stringify(db.serialize());
    finish(response());
    await vi.advanceTimersByTimeAsync(100);
    expect(JSON.stringify(db.serialize())).toBe(before);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(() => service.distill(scope)).toThrow('memory-system unloaded');
  });

  it('registers fresh schedules once on every reload and only its prune timer removes distilled source indexes', async () => {
    vi.useFakeTimers();
    const chat = vi.fn(async () => ({ text: '{}' }));
    const { db, ctx } = await createHost(chat);
    cleanups.push(async () => { await ctx.root.fiber.dispose(); });
    const now = Date.now();
    const oldSeq = seedAtom(db, { id: 'old', scopeKey: scope, kind: 'utterance', content: '已经蒸馏过的旧原话', createdAt: now - 8 * 24 * 60 * 60_000 });
    insertFtsContent(db, oldSeq, '旧 原话');
    db.prepare('INSERT INTO distill_cursor (scope_key, last_seq, updated_at) VALUES (?, ?, ?)').run(scope, oldSeq, now);
    const hostTimers = vi.getTimerCount();
    for (let cycle = 0; cycle < 3; cycle += 1) {
      const fiber = await ctx.plugin(memoryDistill, { now: () => now, pruneIntervalMs: 10, distillIntervalMs: 1_000 });
      expect(vi.getTimerCount()).toBe(hostTimers + 2);
      await vi.advanceTimersByTimeAsync(10);
      expect(ftsContentOf(db, oldSeq)).toBeUndefined();
      await fiber.dispose();
      expect(vi.getTimerCount()).toBe(hostTimers);
    }
    expect(db.prepare('SELECT content FROM atoms WHERE seq = ?').get(oldSeq)).toEqual({ content: '已经蒸馏过的旧原话' });
  });

  it('runs profile synthesis after prune failure and cancels it on disposal', async () => {
    vi.useFakeTimers();
    const provider = Promise.withResolvers<ChatResult>();
    const chat = vi.fn((_request: ChatRequest) => provider.promise);
    const { db, ctx } = await createHost(chat);
    cleanups.push(async () => { await ctx.root.fiber.dispose(); });
    const now = Date.now();
    const old = seedAtom(db, { id: 'old', scopeKey: scope, content: '旧原话', createdAt: now - 8 * 86_400_000 });
    db.prepare('INSERT INTO distill_cursor (scope_key, last_seq, updated_at) VALUES (?, ?, ?)').run(scope, old, now);
    db.exec(`CREATE TRIGGER test_prune_failure BEFORE UPDATE OF is_active ON atoms WHEN OLD.id = 'old'
      BEGIN SELECT RAISE(ABORT, 'prune failure'); END;`);
    for (let i = 0; i < 5; i += 1) {
      seedAtom(db, { id: `claim-${i}`, kind: 'claim', subjectKey: `claim-${i}`, content: `可信记录 ${i}`,
        scopeKey: scope, meta: { sourceTrust: 'admin_explicit', confidence: 0.9 } });
    }
    const fiber = await ctx.plugin(memoryDistill, { now: () => now, pruneIntervalMs: 10, distillIntervalMs: 1_000 });
    await vi.advanceTimersByTimeAsync(10);
    expect(chat).toHaveBeenCalledTimes(1);
    const request = chat.mock.calls[0]![0];
    expect(request.sessionId).toContain('profile-synthesis:');
    await fiber.dispose();
    expect(request.signal?.aborted).toBe(true);
    provider.resolve({ text: JSON.stringify({ 'profile:summary': { content: '可信摘要', claimIds: ['claim-0'] } }) });
    await vi.advanceTimersByTimeAsync(1000);
    expect(db.prepare('SELECT count(*) FROM memory_review_queue').pluck().get()).toBe(0);
    expect(chat).toHaveBeenCalledTimes(1);
  });
});
