import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ChatRequest, ChatResult, ScopeKey } from '../../src/contracts.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { dreamSchedulerFor, installDreamScheduler } from '../../src/ledger/dream-scheduler.ts';
import { dreamCenter } from '../../src/studio/dream-center.ts';
import { createFakeLlm } from '../engine/live-harness.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const scopeKey = 'qq:group:120';
const other = 'qq-work:group:120';
const path = '/api/cognitive/dream-center';
const group = { scopeKey, visibility: 'group_shared' } as const;
const origin = { origin: 'inbound' };
const now = Date.parse('2026-12-01T02:00:00Z');
const old = now - 9 * 86_400_000;
const model = async (request: ChatRequest): Promise<ChatResult> => ({ text: '{}', usage: { modelUid: 'test',
  sessionId: request.sessionId, task: 'distill', promptTokens: 27, completionTokens: 12, cachedTokens: 15, latencyMs: 20 } });
function setup(chat = vi.fn(model), dailyTokenBudget = 1200) {
  vi.useFakeTimers(); vi.setSystemTime(now);
  const db = openLedgerDb();
  const cognitive = createCognitiveLedger(db);
  const install = () => installDreamScheduler({ db, llm: { ...createFakeLlm().service, chat }, scanMs: 1000, maintenanceMs: 3000,
    partitions: 2, dailyTokenBudget, log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(), level: 'info' } });
  const schedule = install();
  onTestFinished(async () => { await dreamSchedulerFor(db)?.stop(); db.close(); vi.useRealTimers(); });
  const report = (key: ScopeKey = scopeKey) => schedule.snapshot(key);
  const post = (body: Record<string, unknown>) => dreamCenter({ db, cognitive }, { method: 'POST', path, body });
  const action = (body: Record<string, unknown>) => post({ revision: report().revision, ...body });
  const run = () => action({ scopeKey, action: 'run', confirm: 'shared' });
  const get = (query?: Record<string, string | undefined>) => dreamCenter({ db, cognitive }, { method: 'GET', path, query });
  return { db, cognitive, chat, install, schedule, report, post, action, run, get };
}

describe('Dream scheduler and scoped Studio control', () => {
  it('requires exact target, confirmation, full mode and matching controller revision', async () => {
    const { db, get, post, action, report, schedule } = setup();
    for (const query of [{ scopeKey: 'global' }, { scopeKey: 'persona:private:0' }, { scopeKey, personaId: 'u' }]) {
      expect(get(query).status).toBe(400);
    }
    for (const invalid of [{ action: 'run', confirm: 'global' }, { action: 'run', scopeKey }, { action: 'run', scopeKey, confirm: 'shared', personaId: 'other' },
      { action: 'pause', scopeKey, confirm: 'global' }, { action: 'resume', confirm: 'shared' }, { action: 'cancel', confirm: 'global' }, { action: 'clear' }]) {
      expect(action(invalid).status).toBe(400);
    }
    const body = { revision: report().revision, scopeKey, action: 'run', confirm: 'shared' };
    for (const mode of ['off', 'readonly'] as const) {
      expect(dreamCenter({ db, cognitive: createCognitiveLedger(db, () => mode) }, { path, method: 'POST', body }).status).toBe(403);
    }
    expect(post(body).status).toBe(200);
    expect(post(body).status).toBe(409);
    expect(action(body).status).toBe(409);
    await vi.advanceTimersByTimeAsync(10);
    expect(report().history[0]?.stages).toHaveLength(4);
    expect(report().history[0]?.status).toBe('done');
    expect(post(body).status).toBe(409);
    await schedule.stop();
    expect(post(body).status).toBe(403);
    expect(get().body).toEqual({ scopeKey: null, local: null, schedule: null });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('limits a manual run to one shared scope, leaving global cursors, private and persona records alone', async () => {
    const { db, chat, run, get, report } = setup();
    const fresh = seedAtom(db, { ...group, id: 'fresh', authorId: 'a', content: '我们月底要去湖畔骑行', createdAt: now, meta: origin });
    for (const [i, part] of [{ scopeKey: other }, { scopeKey, personaId: 'persona-1' }, { scopeKey: 'web:private:room', visibility: 'private' as const }].entries()) {
      const seq = seedAtom(db, { ...part, id: `hidden-${i}`, authorId: 'u', content: '不应出现的原话', createdAt: old, meta: origin });
      db.prepare('INSERT INTO distill_cursor (scope_key,last_seq,updated_at) VALUES(?,?,?)')
        .run(part.personaId ? JSON.stringify([scopeKey, part.personaId]) : part.scopeKey, seq, now);
      for (let j = 0; j < 6; j++) seedAtom(db, { ...part, kind: 'claim', subjectKey: 'hidden', id: `other${i}-${j}`, content: `不应出现的事实${j}`,
        meta: { sourceTrust: 'admin_explicit', confidence: 0.99 } });
    }
    expect(run().status).toBe(200);
    expect(get({ scopeKey: other }).body).toMatchObject({ schedule: { busy: true, active: null } });
    await vi.advanceTimersByTimeAsync(50);
    expect(chat).toHaveBeenCalledOnce();
    expect(JSON.stringify(chat.mock.calls)).not.toContain('不应出现');
    expect(report().budget).toMatchObject({ spent: 39, remaining: 1161 });
    expect(report().history[0]?.stages[0]).toMatchObject({ calls: 1, reported: 1, tokens: 39, scanned: 1 });
    expect(db.prepare('SELECT last_seq FROM distill_cursor WHERE scope_key=?').pluck().get(scopeKey)).toBe(fresh);
    expect(db.prepare("SELECT count(*) FROM atoms WHERE id GLOB 'hidden-*' AND is_active=1").pluck().get()).toBe(3);
    expect(db.prepare("SELECT scope_key,stage FROM maintenance_cursors").all()).toEqual([{ scope_key: scopeKey, stage: 'reconciliation' }]);
    expect(get({ scopeKey: other }).body).toMatchObject({ schedule: { history: [] } });
    expect(JSON.stringify(get().body)).not.toContain(scopeKey);
  });

  it('prevents short-lived self reports entering distillation or summary and advances the cursor', async () => {
    const chat = vi.fn(async (req: ChatRequest) => req.sessionId.startsWith('episode:') ? { text: '大家讨论骑行。' } : { text: '{}' });
    const { db, run, report } = setup(chat);
    for (let i = 0; i < 4; i++) seedAtom(db, { ...group, id: `in-${i}`, authorId: 'u', createdAt: old + i * 1000, content: `大家讨论周末骑行计划 ${i}`, meta: origin });
    const last = seedAtom(db, { ...group, id: 'short', authorId: 'u', createdAt: old + 5000, content: '我今天有点累。', meta: origin });
    expect(run().status).toBe(200);
    await vi.advanceTimersByTimeAsync(10);
    expect(chat).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(chat.mock.calls)).not.toContain('有点累');
    expect(db.prepare('SELECT last_seq FROM distill_cursor WHERE scope_key=?').pluck().get(scopeKey)).toBe(last);
    expect(db.prepare("SELECT COUNT(*) FROM links WHERE relation='DERIVED_FROM' AND dst_id='short'").pluck().get()).toBe(0);
    expect(report().history[0]?.stages[1]).toMatchObject({ calls: 1, reported: 0, written: 5, secondary: 1 });
    expect(db.prepare("SELECT content FROM atoms WHERE id='short'").pluck().get()).toBe('我今天有点累。');
    seedAtom(db, { ...group, id: 'again', authorId: 'u', content: '我最近很紧张', meta: origin });
    expect(run().status).toBe(200);
    await vi.advanceTimersByTimeAsync(10);
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('cancels a non-cooperative model without late writes, rejects stale cancellation and retries just this scope', async () => {
    const request = Promise.withResolvers<ChatResult>();
    const chat = vi.fn(model).mockImplementationOnce(() => request.promise);
    const { db, action, report, run, schedule } = setup(chat);
    seedAtom(db, { ...group, id: 'a', authorId: 'u', content: '下周去骑行，先去买头盔', meta: origin });
    expect(run().status).toBe(200);
    await vi.advanceTimersByTimeAsync(5);
    const runId = report().active!.id;
    expect((await schedule.service.distill(scopeKey)).ok).toBe(false);
    expect(run().status).toBe(409);
    expect(action({ action: 'cancel', runId, confirm: 'global' }).status).toBe(409);
    expect(action({ action: 'cancel', scopeKey: other, runId, confirm: 'shared' }).status).toBe(409);
    expect(action({ action: 'cancel', scopeKey, runId, confirm: 'shared' }).status).toBe(200);
    await vi.advanceTimersByTimeAsync(5);
    expect(chat.mock.calls[0]![0].signal?.aborted).toBe(true);
    expect(report().history[0]).toMatchObject({ status: 'cancelled', id: runId });
    request.resolve(await model(chat.mock.calls[0]![0]));
    await vi.advanceTimersByTimeAsync(10);
    expect(db.prepare('SELECT COUNT(*) FROM distill_cursor').pluck().get()).toBe(0);
    expect(report().budget.spent).toBe(0);
    expect(action({ action: 'retry', scopeKey: other, runId, confirm: 'shared' }).status).toBe(409);
    expect(action({ action: 'retry', scopeKey, runId, confirm: 'shared' }).status).toBe(200);
    await vi.advanceTimersByTimeAsync(10);
    expect(report().history[0]?.status).toBe('done');
    expect(report().budget.spent).toBe(39);
    expect(action({ action: 'retry', scopeKey, runId, confirm: 'shared' }).status).toBe(409);
  });

  it('persists only the global pause, coalesces scheduled work and caps process-local reports', async () => {
    const { schedule, action, report, install, db } = setup();
    expect(action({ action: 'pause', confirm: 'global' }).status).toBe(200);
    expect(report()).toMatchObject({ paused: true, nextScan: null, nextMaintenance: null });
    await vi.advanceTimersByTimeAsync(5000);
    expect(report().history).toHaveLength(0);
    await schedule.stop();
    const fresh = install();
    expect(fresh.snapshot().paused).toBe(true);
    expect(fresh.command({ action: 'resume', confirm: 'global', revision: fresh.snapshot().revision })).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fresh.snapshot().history).toHaveLength(20);
    expect(fresh.snapshot().history.some(r => r.kind === 'maintenance')).toBe(true);
    expect(fresh.snapshot().history.some(r => r.kind === 'scan')).toBe(true);
    await fresh.stop();
    expect(() => db.exec("UPDATE maintenance_settings SET paused='unexpected'")).toThrow(/CHECK/);
    db.pragma('ignore_check_constraints=ON');
    db.exec("UPDATE maintenance_settings SET paused='unexpected'");
    expect(install).toThrow('Invalid automatic memory schedule');
    expect(db.prepare('SELECT paused FROM maintenance_settings').pluck().get()).toBe('unexpected');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports provider errors without raw provider messages and respects budget and retry gates', async () => {
    const { db, run, report, chat, get } = setup(vi.fn(model).mockRejectedValueOnce(new Error('upstream private diagnostic')));
    seedAtom(db, { ...group, id: 'a', authorId: 'u', content: '下周去骑行，先去买头盔', meta: origin });
    expect(run().status).toBe(200);
    await vi.advanceTimersByTimeAsync(10);
    expect(report().history[0]).toMatchObject({ status: 'partial' });
    expect(report().history[0]?.stages[0].errors).toBe(1);
    expect(JSON.stringify(get({ scopeKey }).body)).not.toContain('upstream private diagnostic');
    expect(run().status).toBe(200);
    await vi.advanceTimersByTimeAsync(10);
    expect(report().history[0]?.stages[0].deferred).toBe(1);
    expect(chat).toHaveBeenCalledOnce();
  });

  it('never calls the model on an exhausted UTC budget', async () => {
    const { db, run, chat, report } = setup(vi.fn(model), 0);
    seedAtom(db, { ...group, id: 'zero', authorId: 'u', content: '团队下周有新的骑行训练', meta: origin });
    run();
    await vi.advanceTimersByTimeAsync(1);
    expect(chat).not.toHaveBeenCalled();
    expect(report().history[0]?.stages[0]).toMatchObject({ deferred: 1, status: 'partial' });
  });

  it('does not count inactive, future or mismatched trust sources as corroboration', () => {
    const { db, cognitive, get } = setup();
    const say = (id: string, meta: Record<string, unknown> = origin, createdAt = old) =>
      cognitive.appendUtterance({ ...group, id, authorId: '42', content: `依据 ${id}`, meta, createdAt }).id;
    const sourceAtomIds = [say('valid'), say('archived'), say('tool', { ...origin, sourceTrust: 'external_tool' }),
      say('wrong', { ...origin, sourceTrust: 'inbound_private' }), say('future', origin, now + 1000)];
    cognitive.appendClaim({ ...group, content: '只有一条可信原话', subjectKey: 'user:42:likes', sourceAtomIds,
      meta: { sourceTrust: 'inbound_group', confidence: 0.9 } });
    db.prepare('UPDATE atoms SET is_active=0 WHERE id=?').run('archived');
    expect(get({ scopeKey })).toMatchObject({ status: 200, body: { local: { insights: [] } } });
    vi.setSystemTime(now + 1000);
    expect(get({ scopeKey }).body).toMatchObject({ local: { insights: [{ sources: 2 }] } });
  });

  it('reflects only repeated evidence from eligible speakers in this shared partition, without mutating data', () => {
    const { db, cognitive, get } = setup();
    const create = (kind: string, person?: string) => {
      const partition = { ...group, ...(person ? { personaId: person } : {}) };
      const ids = ['a', 'b'].map(suffix => cognitive.appendUtterance({ ...partition, content: `短句 ${suffix}`, authorId: '42', meta: origin }).id);
      return cognitive.appendClaim({ ...partition, content: kind, subjectKey: 'user:42:likes', sourceAtomIds: ids,
        meta: { sourceTrust: 'inbound_group', confidence: 0.9 } });
    };
    const fact = create('户外摄影');
    create('人格内的秘密', 'test');
    const before = db.serialize();
    const result = get({ scopeKey });
    expect(result.headers?.['Cache-Control']).toBe('no-store');
    expect(result.body).toMatchObject({ local: { insights: [{ atomId: fact.id, content: '户外摄影', sources: 2, variants: 1 }] } });
    expect(JSON.stringify(result.body)).not.toMatch(/人格内的秘密|短句/);
    expect(get({ scopeKey: other }).body).toMatchObject({ local: { insights: [] } });
    expect(db.serialize().equals(before)).toBe(true);
  });
});
