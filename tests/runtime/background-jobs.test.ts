import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from 'better-sqlite3';
import type {
  MediaVault,
  ScopeKey,
} from '../../src/contracts.ts';
import { startBackgroundJobs, startPeriodicJob, type BackgroundJobs } from '../../src/runtime/background-jobs.ts';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

/**
 * 波次 3 · P0-4：后台定时四件套的调度、互斥、停止与容错。
 */
const SCOPE = 'qq:group:100' as ScopeKey;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('W3-04 后台定时四件套', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function makeDb(): Database {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    return db;
  }

  function fakes() {
    const prune = vi.fn(async () => ({ deleted: 0 }));
    const media = { prune } as unknown as MediaVault;
    return { prune, media };
  }

  function start(db: Database, deps: ReturnType<typeof fakes>, extra: Partial<Parameters<typeof startBackgroundJobs>[0]> = {}): BackgroundJobs {
    const jobs = startBackgroundJobs({ db, media: deps.media, intervals: { pruneMs: 20 }, ...extra });
    cleanups.push(() => { void jobs.stop(); });
    return jobs;
  }

  it('periodic work skips overlapping rounds and drains on stop', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const task = vi.fn(async () => { await gate; });
    const job = startPeriodicJob(task, 20);
    await sleep(100);
    expect(task).toHaveBeenCalledTimes(1);
    expect(job.running).toBe(true);
    const settled = vi.fn();
    const stopping = job.stop().then(settled);
    await sleep(80);
    expect(settled).not.toHaveBeenCalled();
    expect(task).toHaveBeenCalledTimes(1);
    release();
    await stopping;
    await job.run();
    expect(task).toHaveBeenCalledTimes(1);
    expect(job.running).toBe(false);
  });

  it('GC fires periodically and stops', async () => {
    const db = makeDb();
    const deps = fakes();
    const jobs = start(db, deps);
    await sleep(100);
    expect(deps.prune).toHaveBeenCalled();
    await jobs.stop();
    const count = deps.prune.mock.calls.length;
    await sleep(80);
    expect(deps.prune).toHaveBeenCalledTimes(count);
    expect(jobs.running).toBe(false);
  });

  it('W3-04b: 6h GC 顺带清理 30 天前的已投递 outbox，在途/新记录保留', async () => {
    const db = makeDb();
    const deps = fakes();
    const nowMs = Date.UTC(2026, 0, 31, 0, 0, 0);
    const jobs = startBackgroundJobs({
      db,
      media: deps.media,
      now: () => nowMs,
      intervals: { pruneMs: 10_000 },
    });
    cleanups.push(() => { void jobs.stop(); });

    const insert = db.prepare(
      `INSERT INTO effect_outbox (scope_key, idempotency_key, status, message_id, atom_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const day = 24 * 60 * 60_000;
    insert.run(SCOPE, 'old-delivered', 'delivered', 'm1', 'a1', nowMs - 40 * day, nowMs - 40 * day);
    insert.run(SCOPE, 'old-unrecorded-reply', 'delivered', 'm3', null, nowMs - 40 * day, nowMs - 40 * day);
    insert.run(SCOPE, 'old-uncertain-reply', 'delivery_unknown', null, null, nowMs - 40 * day, nowMs - 40 * day);
    insert.run(SCOPE, 'fresh-delivered', 'delivered', 'm2', 'a2', nowMs - day, nowMs - day);
    insert.run(SCOPE, 'old-sending', 'sending', null, null, nowMs - 40 * day, nowMs - 40 * day);

    await jobs.runPrune();

    const remaining = (
      db.prepare('SELECT idempotency_key FROM effect_outbox ORDER BY idempotency_key').all() as Array<{ idempotency_key: string }>
    ).map((row) => row.idempotency_key);
    expect(remaining).toEqual(['fresh-delivered', 'old-sending', 'old-uncertain-reply', 'old-unrecorded-reply']);
    expect(deps.prune).toHaveBeenCalledTimes(1);
  });

  it('expires orphaned and uncertain transport claims, preserving active sends and reply compensation', async () => {
    const db = makeDb();
    let now = 1_000;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const effects = createEffectDispatcher({
      db, now: () => now,
      platform: { async deliver({ scopeKey, content }) {
        if (content.text === 'active') await gate;
        return {
          ok: false, scopeKey, adapterId: 'onebot', endpoint: 'onebot:group:100',
          degraded: [], latencyMs: 0, deliveryUnknown: true,
        };
      } },
    });
    const jobs = start(db, fakes(), {
      now: () => now, outboxRetentionMs: 100,
      intervals: { pruneMs: 10_000 },
    });
    const insert = db.prepare(`INSERT INTO effect_outbox(scope_key, idempotency_key, status, created_at, updated_at)
      VALUES (?, ?, 'sending', ?, ?)`);
    insert.run(SCOPE, 'ordinary-reply', now, now);
    insert.run(SCOPE, 'message.deliver:orphan', now, now);
    const transport = (idempotencyKey: string) => ({
      type: 'message.deliver' as const, scopeKey: SCOPE, idempotencyKey, content: { text: idempotencyKey },
    });
    await effects.dispatch([transport('uncertain')]);
    const pending = effects.dispatch([transport('active')]);
    const states = db.prepare('SELECT status FROM effect_outbox ORDER BY status').pluck();
    now += 50;
    await jobs.runPrune();
    expect(states.all()).toEqual(['delivery_unknown', 'sending', 'sending', 'sending']);

    now += 51;
    await jobs.runPrune();
    expect(states.all()).toEqual(['sending', 'sending']);
    expect((await effects.dispatch([transport('active')]))[0]).toMatchObject({ error: 'effect_in_flight' });

    release();
    await pending;
    await jobs.runPrune();
    expect(states.all()).toEqual(['delivery_unknown', 'sending']);
    now += 101;
    await jobs.runPrune();
    expect(db.prepare('SELECT idempotency_key FROM effect_outbox').pluck().all()).toEqual(['ordinary-reply']);
  });

  it('P5.2: runPrune 三表裁剪（turn_traces 行数上限、proactive_feedback 与 inbound_dedupe TTL）', async () => {
    const db = makeDb();
    const deps = fakes();
    const nowMs = Date.UTC(2026, 1, 1, 0, 0, 0);
    const jobs = startBackgroundJobs({
      db,
      media: deps.media,
      now: () => nowMs,
      intervals: { pruneMs: 10_000 },
      turnTraceRetentionMs: 60_000,
      turnTraceMaxRows: 3,
      proactiveFeedbackRetentionMs: 60_000,
      inboundDedupeRetentionMs: 60_000,
    });
    cleanups.push(() => { void jobs.stop(); });

    const insertTrace = db.prepare(
      `INSERT INTO turn_traces (
         id, impulse_id, scope_key, route, impulse_json, outcome, started_at, finished_at
       ) VALUES (?, ?, 'qq:group:1', 'chat', '{}', 'committed', ?, ?)`,
    );
    insertTrace.run('trace-expired', 'i-expired', nowMs - 120_000, nowMs - 120_000);
    for (let index = 1; index <= 5; index += 1) {
      insertTrace.run(`trace-${index}`, `i-${index}`, nowMs - index * 1_000, nowMs - index * 1_000);
    }

    const insertFeedback = db.prepare(
      `INSERT INTO proactive_feedback (impulse_id, scope_key, status, value_multiplier, delivered_at)
       VALUES (?, ?, 'sent', 1, ?)`,
    );
    insertFeedback.run('feedback-expired', SCOPE, nowMs - 120_000);
    insertFeedback.run('feedback-fresh', SCOPE, nowMs - 1_000);

    const insertInbound = db.prepare(
      'INSERT INTO inbound_dedupe (adapter_id, message_id, received_at) VALUES (?, ?, ?)',
    );
    insertInbound.run('onebot', 'm-expired', nowMs - 120_000);
    insertInbound.run('onebot', 'm-fresh', nowMs - 1_000);
    const oldUtteranceSeq = seedAtom(db, {
      id: 'old-distilled-utterance',
      kind: 'utterance',
      scopeKey: SCOPE,
      content: '已经被蒸馏过的旧流水',
      createdAt: nowMs - 8 * 24 * 60 * 60_000,
    });
    db.prepare('INSERT INTO distill_cursor (scope_key, last_seq, updated_at) VALUES (?, ?, ?)')
      .run(SCOPE, oldUtteranceSeq, nowMs);

    await jobs.runPrune();

    expect(
      (db.prepare('SELECT id FROM turn_traces ORDER BY started_at DESC').all() as Array<{ id: string }>)
        .map((row) => row.id),
    ).toEqual(['trace-1', 'trace-2', 'trace-3']);
    expect(
      (db.prepare('SELECT impulse_id FROM proactive_feedback').all() as Array<{ impulse_id: string }>)
        .map((row) => row.impulse_id),
    ).toEqual(['feedback-fresh']);
    expect(
      (db.prepare('SELECT message_id FROM inbound_dedupe').all() as Array<{ message_id: string }>)
        .map((row) => row.message_id),
    ).toEqual(['m-fresh']);
    expect(
      (db.prepare('SELECT is_active FROM atoms WHERE seq = ?').get(oldUtteranceSeq) as { is_active: number }).is_active,
    ).toBe(1);
  });

  it('W3-04: cacheMaxMb 驱动 data/cache 按 mtime 从旧到新清理', async () => {
    const db = makeDb();
    const deps = fakes();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-cache-gc-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const cacheDir = path.join(dataDir, 'cache');
    fs.mkdirSync(path.join(cacheDir, 'nested'), { recursive: true });
    const oldFile = path.join(cacheDir, 'old.bin');
    const newFile = path.join(cacheDir, 'nested', 'new.bin');
    fs.writeFileSync(oldFile, Buffer.alloc(10 * 1024 * 1024, 1));
    fs.writeFileSync(newFile, Buffer.alloc(10 * 1024 * 1024, 2));
    const old = Date.now() - 2 * 60 * 60_000;
    fs.utimesSync(oldFile, old / 1000, old / 1000);

    const jobs = start(db, deps, { dataDir, cacheMaxMb: 16 });
    await jobs.runPrune();

    expect(fs.existsSync(oldFile)).toBe(false);
    expect(fs.existsSync(newFile)).toBe(true);
    expect(fs.statSync(newFile).size).toBeLessThanOrEqual(16 * 1024 * 1024);
  });
});
