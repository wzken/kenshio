import { randomUUID } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { Context } from '../../src/contracts.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { changeMemoryTopic } from '../../src/ledger/memory-consent.ts';
import { QUALITY_TABLES } from '../../src/ledger/quality-schema.ts';
import { beginQualitySample, changeQualityPolicy, finishQualitySample, installQualityRetention,
  QUALITY_DAY, qualityConsent, setQualityConsent } from '../../src/ledger/quality.ts';
import { qualityChecks, type QualityReport } from '../../src/shared/memory-quality.ts';
import { memoryQuality } from '../../src/studio/memory-quality.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const scopeKey = 'qq:private:99945556';
const peer = 'qq-other:private:99945556';
const at = Date.UTC(2026, 11, 25, 9);
const path = '/api/cognitive/memory-quality';
const ui = '../../web/src/views/cognitive/MemoryQuality.tsx';
function setup() {
  const db = openLedgerDb();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
  const ctx = new Context(); ctx.provide('storage', { db });
  onTestFinished(async () => { await ctx.fiber.dispose(); clock.mockRestore(); db.close(); });
  let mode: 'full' | 'readonly' | 'off' = 'full';
  const cognitive = createCognitiveLedger(db, () => mode);
  const get = (options = {}) => memoryQuality({ db, cognitive }, { path, method: 'GET', query: { scopeKey, ...options } });
  const report = (options = {}) => {
    const result = get(options);
    expect(result).toMatchObject({ status: 200, headers: { 'Cache-Control': 'no-store' } });
    return result.body as QualityReport;
  };
  const post = (action: string, revision: number, extra = {}) => memoryQuality({ db, cognitive }, {
    path, method: 'POST', body: { action, revision, scopeKey, confirm: true, ...extra },
  });
  const arm = () => {
    expect(post('arm', 0).status).toBe(200);
    expect(setQualityConsent(db, scopeKey, 1, true)).toBe(true);
  };
  const seed = (kind: 'chat' | 'care' = 'chat', start = at, question = '只在显式复核中显示的问题') => {
    const impulse = (kind === 'chat' ? 'impulse-' : 'care-attempt:') + randomUUID();
    const traceId = kind === 'chat' ? `trace-${randomUUID()}` : `pulse-trace-${impulse}`;
    const receipt = randomUUID();
    const reply = randomUUID();
    if (kind === 'chat') seedAtom(db, { id: impulse, scopeKey, visibility: 'private', authorId: '99945556', content: question,
      meta: { origin: 'inbound' }, createdAt: start });
    seedAtom(db, { id: reply, scopeKey, visibility: 'private', content: '仅当前私聊的回复', createdAt: start,
      meta: { source: 'reply.send', impulseId: impulse, idempotencyKey: receipt } });
    db.prepare("INSERT INTO effect_outbox(scope_key,idempotency_key,atom_id,created_at,updated_at,status) VALUES(?,?,?,?,?,'delivered')")
      .run(scopeKey, receipt, reply, start, start);
    db.prepare(`INSERT INTO turn_traces(id,impulse_id,scope_key,route,effects,impulse_json,outcome,started_at,finished_at)
      VALUES(?,?,?,?,?,'{"text":"不应显示的跟踪正文"}','committed',?,?)`)
      .run(traceId, impulse, scopeKey, kind === 'chat' ? 'chat' : 'pulse', JSON.stringify([{ type: 'reply.send', ok: true }]), start, start);
    const ticket = beginQualitySample(db, scopeKey, start);
    const record = (patch = {}) => finishQualitySample(db, ticket, { traceId, kind, finishedAt: start, latencyMs: 321,
      ...(kind === 'chat' ? { estimatedTokens: 34, recallMs: 3.5 } : {}), ...patch });
    return { impulse, traceId, record, reply };
  };
  return { db, ctx, clock, seed, arm, get, post, report, setMode: (next: typeof mode) => { mode = next; } };
}

describe('Opt-in private quality observations', () => {
  it('requires two separate authorizations and rejects hidden, synthetic, failed or superseded in-flight samples', () => {
    const { db, get, report, post, seed } = setup();
    const unchanged = db.serialize();
    expect(report().consent).toEqual({ armed: false, enabled: false, revision: 0, paused: false, since: null });
    expect(beginQualitySample(db, scopeKey, at)).toBeUndefined();
    expect(db.serialize().equals(unchanged)).toBe(true);
    expect(setQualityConsent(db, scopeKey, 0, true)).toBe(false);
    for (const key of ['qq:group:100', '', 'persona:private:42', 'unknown']) {
      expect(get({ scopeKey: key }).status).toBe(400);
      expect(post('arm', 0, { scopeKey: key }).status).toBe(400);
    }
    for (const patch of [{ confirm: false }, { enabled: true }, { revision: '0' }]) expect(post('arm', 0, patch).status).toBe(400);
    expect(post('arm', 0).status).toBe(200);
    expect(beginQualitySample(db, scopeKey, at)).toBeUndefined();
    expect(post('accept', 1).status).not.toBe(200);
    const prior = seed();
    expect(setQualityConsent(db, scopeKey, 1, true)).toBe(true);
    expect(beginQualitySample(db, peer, at)).toBeUndefined();
    expect(beginQualitySample(db, scopeKey, at - 1)).toBeUndefined();
    prior.record();
    for (const meta of [{ origin: 'synthetic' }, { origin: 'inbound', sessionOnly: true }]) {
      const invalid = seed();
      db.prepare('UPDATE atoms SET meta=? WHERE id=?').run(JSON.stringify(meta), invalid.impulse);
      invalid.record();
    }
    const failed = seed();
    db.prepare("UPDATE turn_traces SET outcome='failed' WHERE id=?").run(failed.traceId);
    failed.record();
    const late = seed();
    expect(post('pause', 2).status).toBe(200);
    expect(post('resume', 2).status).toBe(409);
    expect(post('resume', 3).status).toBe(200);
    late.record();
    expect(report().summary.total).toBe(0);
    const good = seed(); good.record(); good.record();
    expect(report().summary).toMatchObject({ total: 1, chat: 1, annotated: 0 });
  });

  it('reads only authorized evidence, never exports text or identifiers and uses explicit denominators', () => {
    const { db, arm, seed, report, post, setMode } = setup();
    arm();
    const source = (id: string, patch = {}) => seedAtom(db, { kind: 'claim', id, subjectKey: 'topic', scopeKey, visibility: 'private',
      createdAt: at, content: `原始-${id}`, ...patch });
    const hitSeqs = [source('eligible'), source('preconsent', { createdAt: at - 1 }), source('foreign', { scopeKey: peer }),
      source('persona', { personaId: 'other' }), source('session', { meta: { sessionOnly: true } }), source('public', { visibility: 'public' })];
    const chat = seed(); chat.record({ hitSeqs }); seed('care').record();
    const snapshot = report();
    const sensitive = /原始-|私聊的回复|跟踪正文|复核中显示|trace-|impulse-/;
    expect(JSON.stringify(snapshot)).not.toMatch(sensitive);
    for (const table of QUALITY_TABLES) expect(JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all())).not.toMatch(/原始-|私聊的回复|跟踪正文|复核中显示|qq:private:99945556/);
    expect(snapshot.summary).toMatchObject({ total: 2, matched: 1, chat: 1, care: 1, tokenCount: 1, estimatedTokens: 34, recallMs: 3.5 });
    const target = { id: snapshot.items.find(i => i.kind === 'chat')!.id, sampleRevision: 0 };
    const other = { id: snapshot.items.find(i => i.kind === 'care')!.id, sampleRevision: 0 };
    expect(post('review', 2, { ...target, scopeKey: peer }).status).toBe(409);
    expect(post('review', 2, target)).toMatchObject({ status: 200, body: { question: '只在显式复核中显示的问题', reply: '仅当前私聊的回复', evidence: ['原始-eligible'] } });
    for (const labels of [{ freeform: true }, { correct: 'yes' }, { disturbing: true }]) expect(post('rate', 2, { ...target, labels }).status).toBe(400);
    const rated = { ...target, labels: { correct: false, misused: true, corrected: true } };
    expect(post('rate', 2, rated).status).toBe(200);
    expect(post('rate', 2, rated).status).toBe(409);
    expect(post('rate', 2, { ...other, labels: { correct: false } }).status).toBe(400);
    expect(post('rate', 2, { ...other, labels: { disturbing: false } }).status).toBe(200);
    const data = report();
    expect(Object.keys(data.summary.metrics)).toEqual(qualityChecks.map(([key]) => key));
    expect(data.summary.metrics).toMatchObject({ correct: { yes: 0, rated: 1 }, misused: { yes: 1, rated: 1 }, natural: { yes: 0, rated: 0 }, disturbing: { yes: 0, rated: 1 } });
    expect(data.trend.at(-1)).toMatchObject({ total: 2, annotated: 2 });
    const exported = post('export', 2, { days: '30' });
    expect(exported.status).toBe(200);
    expect(JSON.stringify(exported.body)).not.toMatch(/scopeKey|private|trace|sampled_at|items|owner_hash|原始-|私聊的回复|跟踪正文|复核中显示/);
    expect(JSON.stringify(exported.body)).not.toContain(target.id);
    db.prepare('UPDATE atoms SET is_active=0 WHERE id=?').run('eligible');
    expect(post('review', 2, { ...target, sampleRevision: 1 }).body).toMatchObject({ evidence: [] });
    db.prepare('UPDATE atoms SET is_active=0 WHERE id=?').run(chat.impulse);
    expect(post('review', 2, { ...target, sampleRevision: 1 }).status).toBe(410);
    setMode('readonly');
    expect(post('review', 2, { ...other, sampleRevision: 1 }).status).toBe(403);
    expect(post('pause', 2).status).toBe(200);
    expect(post('resume', 3).status).toBe(403);
    expect(post('clear', 3).status).toBe(200);
    expect(report().summary.total).toBe(0);
    expect(post('disable', 4).status).toBe(200);
    expect(post('arm', 5).status).toBe(403);
  });

  it('applies topic restrictions at measurement and again before revealing a review', () => {
    const { arm, seed, db, report, post } = setup(); arm();
    seed('chat', at, '今天的 ＷＯＲＫ 如何？').record();
    const id = report().items[0]!.id;
    db.transaction(() => changeMemoryTopic(db, scopeKey, '工作', true, at)).immediate();
    expect(post('review', 2, { id, sampleRevision: 0 }).status).toBe(410);
    seed('chat', at, 'ＷＯＲＫ 和工作').record();
    expect(report().summary.total).toBe(1);
  });

  it('deletes only this scope on withdrawal and expires samples without requiring a new turn', async () => {
    const { db, arm, ctx, seed, clock, report, post } = setup(); arm();
    seed().record(); const late = seed();
    expect(setQualityConsent(db, scopeKey, 2, false)).toBe(true);
    expect(qualityConsent(db, scopeKey)).toMatchObject({ revision: 3, enabled: false, since: null });
    expect(post('export', 2).status).toBe(409);
    expect(setQualityConsent(db, scopeKey, 3, true)).toBe(true);
    late.record(); expect(report().items).toEqual([]);
    seed().record();
    const count = () => db.prepare('SELECT COUNT(*) FROM quality_samples').pluck().get();
    expect(count()).toBe(1);
    clock.mockReturnValue(at + 7 * QUALITY_DAY);
    expect(report().items).toEqual([]);
    expect(report({ days: '30' }).items).toHaveLength(1);
    clock.mockReturnValue(at + 30 * QUALITY_DAY);
    expect(report({ days: '30' }).items).toEqual([]);
    installQualityRetention(ctx);
    expect(count()).toBe(0);
    expect(db.prepare('SELECT count(*) FROM atoms').pluck().get()).toBe(6);
    expect(changeQualityPolicy(db, scopeKey, 4, 'disable')).toBe(true);
  });

  it('renders empty vs negative marks and does not mount real controls in a group', async () => {
    const { arm, seed, report, post } = setup(); arm(); seed().record();
    const { QualityChart, MemoryQuality } = await import(ui);
    const group = renderToStaticMarkup(createElement(MemoryQuality, { scopeKey: 'qq:group:100', writable: true }));
    expect(group).toContain('仅限本人授权'); expect(group).not.toContain('导出汇总');
    const id = report().items[0]!.id;
    expect(post('rate', 2, { id, sampleRevision: 0, labels: { correct: false } }).status).toBe(200);
    const chart = renderToStaticMarkup(createElement(QualityChart, { report: report() }));
    expect(chart).toContain('0.0%'); expect(chart).toContain('—'); expect(chart).toContain('召回 token');
  });
});
