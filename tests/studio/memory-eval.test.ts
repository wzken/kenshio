import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { Context } from '../../src/contracts.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { readRecallPolicy, updateRecallPolicy } from '../../src/ledger/recall-policy.ts';
import { eligiblePreset, installMemoryEval, memoryEval } from '../../src/studio/memory-eval.ts';
import type { LongMemoryReport } from '../../src/shared/long-memory.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';

const scopeKey = 'qq:private:232';
const path = '/api/cognitive/memory-eval';
const confirm = { scopeKey, revision: 0, confirm: true };
function setup(mode: 'full' | 'readonly' = 'full') {
  const db = openLedgerDb();
  const ctx = new Context();
  const cognitive = createCognitiveLedger(db, () => mode);
  ctx.provide('storage', { db });
  installMemoryEval(ctx);
  onTestFinished(async () => { await ctx.fiber.dispose(); db.close(); });
  const post = (body: Record<string, unknown>) => memoryEval({ db, cognitive }, { method: 'POST', path, body });
  const read = (key?: string) => memoryEval({ db, cognitive }, { method: 'GET', path, query: key ? { scopeKey: key } : {} });
  return { ctx, db, post, read };
}

describe('Isolated benchmark worker and per-scope recall policy', () => {
  it('runs without a conversation and only applies a validated server result by id and revision', async () => {
    const { db, post, read } = setup();
    expect(await read()).toMatchObject({ headers: { 'Cache-Control': 'no-store' }, body: { job: null, policy: null } });
    const started = await post({ action: 'run' });
    expect(started).toMatchObject({ status: 200, body: { job: { state: 'running' } } });
    const { job } = started.body as { job: { id: string } };
    const result = await vi.waitFor(async () => {
      const { body } = await read(scopeKey);
      expect(body).toMatchObject({ policy: { id: 'baseline', revision: 0 }, job: { state: 'completed', id: job.id } });
      return body as { job: { report: LongMemoryReport }; recommended: string };
    }, { timeout: 45000, interval: 150 });
    const report = structuredClone(result.job.report);
    const candidate = eligiblePreset(report);
    expect(candidate?.id).toBe(result.recommended);
    report.strategies.find(row => row.id === result.recommended)!.holdout.leaks++;
    expect(eligiblePreset(report)).toBeUndefined();
    const apply = { action: 'apply', ...confirm, id: job.id };
    expect((await post({ ...apply, limit: 50 })).status).toBe(400);
    expect((await post({ ...apply, id: 'stale' })).status).toBe(409);
    expect(await post(apply)).toMatchObject({ status: 200, body: { policy: { ...candidate, revision: 1, reportId: job.id } } });
    expect((await post(apply)).status).toBe(409);
    expect(readRecallPolicy(db, 'qq-work:private:232').revision).toBe(0);
    expect(await post({ ...confirm, revision: 1, action: 'undo' })).toMatchObject({ body: { policy: { id: 'baseline', revision: 2 } } });
    expect(updateRecallPolicy(db, scopeKey, 1, 'lean', null)).toBeUndefined();
  }, 50000);

  it('rejects concurrent work and cancels automatic application on cancellation or unload', async () => {
    const { db, ctx, post, read } = setup();
    const start = { ...confirm, action: 'optimize' };
    const { job } = (await post(start)).body as { job: { id: string } };
    expect((await post(start)).status).toBe(409);
    expect((await post({ action: 'cancel', id: 'other' })).status).toBe(409);
    expect(await post({ action: 'cancel', id: job.id })).toMatchObject({ body: { job: { state: 'cancelled' } } });
    expect((await post(start)).status).toBe(200);
    await ctx.fiber.dispose();
    expect((await read()).status).toBe(503);
    expect(readRecallPolicy(db, scopeKey).revision).toBe(0);
  });

  it('refuses invalid requests, read-only writes and malformed saved data without repair', async () => {
    const { db, read, post } = setup('readonly');
    expect((await read('persona:private:1')).status).toBe(400);
    expect((await post({ action: 'optimize', ...confirm, confirm: false })).status).toBe(400);
    for (const action of ['apply', 'reset', 'undo', 'optimize']) expect((await post({ ...confirm, action })).status).toBe(403);
    db.prepare(`INSERT INTO memory_policies(scope_key,preset,previous,revision,updated_at,report_id)
      VALUES (?,'lean','baseline',1,1,'broken-report')`).run(scopeKey);
    expect((await read(scopeKey)).status).toBe(500);
    expect(() => updateRecallPolicy(db, scopeKey, 0, 'baseline', null)).toThrow();
    expect(db.prepare('SELECT report_id FROM memory_policies WHERE scope_key=?').pluck().get(scopeKey)).toBe('broken-report');
  });
});
