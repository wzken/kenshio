import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished, vi } from 'vitest';
import { normalizeProactiveConfig, type ActorScheduler, type DeliveryReceipt, type DeliveryRequest } from '../../src/contracts.ts';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import { createProactiveDelivery } from '../../src/engine/proactive/delivery.ts';
import { createProactivePlanner } from '../../src/engine/proactive/planning.ts';
import { createProactiveScheduler } from '../../src/engine/proactive/scheduler.ts';
import { saveCare } from '../../src/ledger/care.ts';
import { readConnectionBook, saveConnectionBook } from '../../src/ledger/connection.ts';
import { changeMemoryTopic, hidePersonalSources } from '../../src/ledger/memory-consent.ts';
import { changeQualityPolicy, setQualityConsent } from '../../src/ledger/quality.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const scopeKey = 'qq:private:1024';
const at = Date.UTC(2027, 0, 5, 11);
const dueAt = at - 1000;
const sourceId = 'private-source';
const config = normalizeProactiveConfig({ enabled: true, allowedScopes: [scopeKey], timezone: 'UTC', cooldownMinutes: 0 });

function setup() {
  const db = openLedgerDb();
  onTestFinished(() => { db.close(); });
  const cognitive = createCognitiveLedger(db);
  const before = vi.fn(() => {});
  const actor: ActorScheduler = {
    async submit(job, run) {
      before();
      await run({ jobs: [job], signal: new AbortController().signal });
      return { ids: [job.id], status: 'completed', startedAt: at, finishedAt: at };
    },
    async flush() {}, stop: () => 0, pending: () => 0, running: () => undefined,
  };
  const deliver = vi.fn(async (request: DeliveryRequest): Promise<DeliveryReceipt> => ({ ok: true,
    adapterId: 'onebot', endpoint: 'onebot:private:1024', scopeKey: request.scopeKey, degraded: [], latencyMs: 0 }));
  const now = () => at;
  const effects = createEffectDispatcher({ db, platform: { deliver }, now });
  const generateReply = vi.fn(() => ({ text: '普通跟进' }));
  const options = { db, actor, effects, config, allowCare: true, now, generateReply };
  const scheduler = createProactiveScheduler(options);
  const planner = createProactivePlanner(options, cognitive.privacy, cognitive.personas);
  const id = randomUUID();
  function schedule() {
    seedAtom(db, { id: sourceId, scopeKey, visibility: 'private', content: '我明天去面试。',
      authorId: '1024', createdAt: at - 7_200_000, meta: { origin: 'inbound' } });
    db.transaction(() => {
      const book = readConnectionBook(db, scopeKey);
      book.items.push({ sourceId, savedAt: at - 3_600_000, allow: false, care: { id, dueAt, status: 'scheduled', expiresAt: dueAt + 86_400_000 } });
      saveConnectionBook(db, book, at - 3_600_000);
      saveCare(db, scopeKey, 0, { enabled: true, start: '09:00', end: '20:00', dailyLimit: 1, backoffHours: 12 });
    }).immediate();
  }
  const consent = (time = dueAt) => db.prepare('INSERT OR REPLACE INTO companion_consents VALUES (?,?,?,?,?,?)')
    .run(scopeKey, sourceId, '1024', id, time, at - 3_600_000);
  const pause = () => { db.prepare('INSERT INTO companion_pauses VALUES(?,?,?)').run(scopeKey, '1024', at); };
  const samples = () => db.prepare('SELECT * FROM quality_samples').all();
  return { db, actor, before, deliver, scheduler, planner, consent, pause, samples, generateReply, schedule, options, cognitive, now };
}

it('requires personal consent for the exact schedule and revokes it even after planning', async () => {
  const { db, schedule, planner, scheduler, consent, before, deliver } = setup();
  schedule();
  expect(planner.careProbe(scopeKey, at, config).view).toMatchObject({ reason: 'awaiting_consent', pending: 0, awaitingConsent: 1, appointments: [] });
  await scheduler.tick();
  consent(dueAt + 1);
  await scheduler.tick();
  expect(before).not.toHaveBeenCalled();
  consent();
  before.mockImplementationOnce(() => { db.prepare('DELETE FROM companion_consents WHERE scope_key=?').run(scopeKey); });
  await scheduler.tick();
  expect(before).toHaveBeenCalledOnce();
  expect(deliver).not.toHaveBeenCalled();
});

it('owner pause prevents ordinary private reminders and rechecks the Actor-side gate', async () => {
  const { scheduler, pause, before, deliver, generateReply, options, planner, cognitive, now } = setup();
  scheduler.scheduleFollowup({ scopeKey, visibility: 'private', reason: '已约定的提醒', dueAt });
  pause();
  expect(scheduler.inspectCare(scopeKey, at)).toMatchObject({ companionPaused: true, reason: 'companion_paused' });
  expect(await scheduler.tick()).toMatchObject({ deferred: 1, enqueued: 0 });
  expect(before).not.toHaveBeenCalled();
  const run = createProactiveDelivery({ options, now, planner, privacy: cognitive.privacy, personas: cognitive.personas,
    samePersona: () => true, scopeConfig: () => config });
  const signal = new AbortController().signal;
  const { report } = planner.careProbe(scopeKey, at, config);
  expect(await run({ signal, lifetime: signal, scopeKey, at, report, config, consentRevision: 0, motive: 'follow_up', plan: { tier: 'full_text', reasons: [] },
    impulse: { id: 'queued', kind: 'proactive', scopeKey, text: '', chatType: 'private', network: 'qq', receivedAt: at },
    idempotencyKey: 'private-queued', directives: [], personaContext: { memoryMode: 'shared', personaId: 'test' } }))
    .toMatchObject({ ok: false, deferReason: 'companion_paused' });
  expect(generateReply).not.toHaveBeenCalled();
  expect(deliver).not.toHaveBeenCalled();
});

it('does not derive private signals from hidden sources, topic restrictions or session-only controls', async () => {
  const { db, planner, scheduler, deliver, generateReply } = setup();
  const put = (id: string, content: string, sessionOnly = false) => seedAtom(db, { id, scopeKey, authorId: '1024',
    visibility: 'private', content, createdAt: at - 7200_000, meta: { origin: 'inbound', sessionOnly } });
  put('other', '周末快乐'); put('forgotten', '还记得那件事吗？');
  db.transaction(() => {
    hidePersonalSources(db, scopeKey, ['forgotten'], at);
    changeMemoryTopic(db, scopeKey, '工作', true, at);
  }).immediate();
  for (const [id, text] of [['hidden', '工作要怎么处理？'], ['wide', 'ＷＯＲＫ？'], ['control', '我明天去面试。']] as const) {
    put(id, text, id === 'control');
    const report = await planner.signalsFor(scopeKey, config, at, { personaId: 'test', memoryMode: 'shared' });
    expect(report).toMatchObject({ hasSignal: false, latestHumanText: '', lastHumanAt: at - 7200_000 });
  }
  scheduler.scheduleFollowup({ scopeKey, visibility: 'private', reason: '提醒', sourceAtomId: 'forgotten', dueAt });
  expect(await scheduler.tick()).toMatchObject({ enqueued: 0, deferred: 1 });
  expect(generateReply).not.toHaveBeenCalled(); expect(deliver).not.toHaveBeenCalled();
});

it('rechecks native private signal permissions after joining the actor queue', async () => {
  const { db, scheduler, before, generateReply, deliver } = setup();
  seedAtom(db, { id: 'q', scopeKey, visibility: 'private', authorId: '1024', content: '工作顺利吗？',
    createdAt: at - 7200_000, meta: { origin: 'inbound' } });
  before.mockImplementationOnce(() => { db.transaction(() => changeMemoryTopic(db, scopeKey, '工作', true, at)).immediate(); });
  await scheduler.tick();
  expect(before).toHaveBeenCalledOnce();
  expect(generateReply).not.toHaveBeenCalled(); expect(deliver).not.toHaveBeenCalled();
  expect(JSON.stringify(db.prepare('SELECT * FROM turn_traces').all())).not.toContain('工作顺利');
});

it.each(['granted', 'unconfirmed', 'withdrawn', 'unknown'])('samples only an authorized and committed appointment: %s', async kind => {
  const { db, schedule, scheduler, consent, deliver, samples } = setup();
  schedule(); consent();
  expect(changeQualityPolicy(db, scopeKey, 0, 'arm', at - 5000)).toBe(true);
  if (kind !== 'unconfirmed') expect(setQualityConsent(db, scopeKey, 1, true, at - 4000)).toBe(true);
  if (kind === 'withdrawn') deliver.mockImplementationOnce(async request => {
    expect(setQualityConsent(db, scopeKey, 2, false, at)).toBe(true);
    return { ok: true, adapterId: 'onebot', endpoint: 'onebot:private:1024', scopeKey: request.scopeKey, degraded: [], latencyMs: 1 };
  });
  if (kind === 'unknown') deliver.mockResolvedValueOnce({ ok: false, deliveryUnknown: true, adapterId: 'onebot',
    endpoint: 'onebot:private:1024', scopeKey, degraded: [], latencyMs: 1 });
  await scheduler.tick(); await scheduler.tick();
  expect(deliver).toHaveBeenCalledOnce();
  if (kind !== 'granted') expect(samples()).toEqual([]);
  else {
    expect(samples()).toMatchObject([{ kind: 'care', trace_id: expect.stringMatching(/^pulse-trace-care-attempt:/), hits: 0, estimated_tokens: null }]);
    expect(JSON.stringify(samples())).not.toMatch(/qq:private|面试|private-source/);
  }
});
