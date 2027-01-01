import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished, vi } from 'vitest';
import { normalizeProactiveConfig, type ActorScheduler, type DeliveryReceipt, type DeliveryRequest, type UnifiedMessageEvent } from '../../src/contracts.ts';
import { clearCompanionRequests, handleCompanionDialog } from '../../src/engine/companion-dialog.ts';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import { createProactiveDelivery } from '../../src/engine/proactive/delivery.ts';
import { createProactivePlanner } from '../../src/engine/proactive/planning.ts';
import { createProactiveScheduler } from '../../src/engine/proactive/scheduler.ts';
import { impulseFromEvent } from '../../src/engine/scope.ts';
import { saveCare } from '../../src/ledger/care.ts';
import { readConnectionBook, saveConnectionBook } from '../../src/ledger/connection.ts';
import { changeMemoryTopic, hidePersonalSources } from '../../src/ledger/memory-consent.ts';
import { enqueueOpenLoopFollowup } from '../../src/ledger/open-loop-followup.ts';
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
  onTestFinished(() => { clearCompanionRequests(db); db.close(); });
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
  const say = (text: string) => {
    const event: UnifiedMessageEvent = { text, platform: 'onebot', sessionId: 'private:1024', senderId: '1024', senderName: '本人',
      chatType: 'private', isAtBot: true, isReplyToBot: false, reply: async () => {} };
    return handleCompanionDialog({ db, cognitive, event, impulse: impulseFromEvent(event, at), now: at,
      personaContext: { personaId: 'kenshio', memoryMode: 'shared' }, signal: new AbortController().signal });
  };
  const resume = async () => {
    const request = await say('恢复主动关心');
    const code = request?.match(/确认恢复关心 \d{6}/)?.[0];
    expect(code).toBeTruthy();
    return say(code!);
  };
  const state = (key: string) => JSON.parse(db.prepare<[string], string>('SELECT directive_json FROM atoms WHERE id=?').pluck().get(key)!);
  return { db, actor, before, deliver, scheduler, planner, consent, pause, samples, generateReply, schedule, options, cognitive, now, say, resume, state };
}

it.each(['planning', 'actor'])('defers rather than consumes a due follow-up when a meeting is active at %s', async stage => {
  const { db, scheduler, before, deliver, generateReply, state } = setup();
  const id = scheduler.scheduleFollowup({ scopeKey, visibility: 'private', reason: '已约定的提醒', dueAt });
  const meeting = () => seedAtom(db, { id: 'meeting', scopeKey, visibility: 'private', content: '我正在开会',
    authorId: '1024', adapterId: 'onebot', messageId: 'sent', createdAt: at - 120_000,
    meta: { origin: 'inbound', impulseId: 'meeting', intentPersona: 'kenshio' } });
  if (stage === 'planning') meeting();
  else before.mockImplementationOnce(meeting);
  await scheduler.tick();
  expect(before).toHaveBeenCalledTimes(stage === 'planning' ? 0 : 1);
  expect(generateReply).not.toHaveBeenCalled();
  expect(deliver).not.toHaveBeenCalled();
  expect(state(id)).toMatchObject({ status: 'pending' });
});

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
  const { scheduler, pause, before, deliver, generateReply, options, planner, cognitive, now, state } = setup();
  const id = scheduler.scheduleFollowup({ scopeKey, visibility: 'private', reason: '已约定的提醒', dueAt });
  pause();
  expect(scheduler.inspectCare(scopeKey, at)).toMatchObject({ companionPaused: true, reason: 'companion_paused' });
  expect(await scheduler.tick()).toMatchObject({ deferred: 0, enqueued: 0 });
  expect(state(id)).toMatchObject({ status: 'cancelled', dueAt, cancelReason: 'companion_paused' });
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

it.each(['qq:group:1024', scopeKey] as const)('checks followup sources even at revision zero: %s', async key => {
  const { db, options, planner, deliver, generateReply, cognitive } = setup();
  const scheduler = createProactiveScheduler({ ...options, config: { ...config, allowedScopes: [key] } });
  const visibility = key === scopeKey ? 'private' : 'group_shared';
  const schedule = (id: string) => scheduler.scheduleFollowup({ scopeKey: key, visibility, reason: '跟进', dueAt, sourceAtomId: id });
  expect(planner.permission(key)).toBe(0);
  seedAtom(db, { id: 'inactive', scopeKey: key, visibility, kind: 'claim', subjectKey: 'old', createdAt: at - 5000 });
  schedule('inactive');
  db.prepare("UPDATE atoms SET is_active=0 WHERE id='inactive'").run();
  expect(await scheduler.tick()).toMatchObject({ deferred: 1, enqueued: 0 });
  cognitive.appendClaim({ id: 'expired', scopeKey: key, visibility, subjectKey: 'temp', content: '上次事项', createdAt: at - 5000, expiresAt: at });
  schedule('expired');
  expect(await scheduler.tick()).toMatchObject({ deferred: 1, enqueued: 0 });
  expect(generateReply).not.toHaveBeenCalled(); expect(deliver).not.toHaveBeenCalled();
  seedAtom(db, { id: 'active', scopeKey: key, visibility, kind: 'claim', subjectKey: 'new', createdAt: at - 5000 });
  schedule('active');
  await scheduler.tick();
  expect(generateReply).toHaveBeenCalledOnce(); expect(deliver).toHaveBeenCalledOnce();
});

it.each(['queue', 'generation'])('rechecks the source after %s without relying on consent changes', async step => {
  const { db, scheduler, before, generateReply, deliver } = setup();
  seedAtom(db, { id: sourceId, scopeKey, visibility: 'private', kind: 'claim', subjectKey: 'plan' });
  scheduler.scheduleFollowup({ scopeKey, visibility: 'private', reason: '秘密活动', sourceAtomId: sourceId, dueAt });
  const retire = () => { db.prepare('UPDATE atoms SET is_active=0 WHERE id=?').run(sourceId); };
  if (step === 'queue') before.mockImplementationOnce(retire);
  else generateReply.mockImplementationOnce(() => { retire(); return { text: '候选回复' }; });
  expect(await scheduler.tick()).toMatchObject({ enqueued: 1, deferred: 1 });
  expect(generateReply).toHaveBeenCalledTimes(step === 'queue' ? 0 : 1);
  expect(deliver).not.toHaveBeenCalled();
  expect(JSON.stringify(db.prepare('SELECT * FROM turn_traces').all())).not.toContain('秘密活动');
});

it('vetoes session-only and normalized restricted evidence before consulting a judge', async () => {
  const { db, options, deliver, generateReply } = setup();
  const judge = vi.fn(async () => ({}));
  const scheduler = createProactiveScheduler({ ...options, llm: { judge, embed: vi.fn(), embedProfile: vi.fn() },
    config: normalizeProactiveConfig({ ...config, judge: { enabled: true } }) });
  db.transaction(() => changeMemoryTopic(db, scopeKey, '工作', true, at)).immediate();
  for (const id of ['session', 'enriched']) {
    seedAtom(db, { id, scopeKey, visibility: 'private', kind: 'utterance', content: '提醒一下', createdAt: at - 3000,
      meta: { sessionOnly: id === 'session' }, enrichedText: id === 'enriched' ? 'ＷＯＲＫ' : null });
    scheduler.scheduleFollowup({ scopeKey, visibility: 'private', reason: '提醒', sourceAtomId: id, dueAt });
    expect(await scheduler.tick()).toMatchObject({ enqueued: 0, deferred: 1 });
  }
  expect(judge).not.toHaveBeenCalled(); expect(generateReply).not.toHaveBeenCalled(); expect(deliver).not.toHaveBeenCalled();
});

it('cancels outstanding and newly created private followups even without a tick before resume', async () => {
  const { db, scheduler, cognitive, deliver, say, resume, state } = setup();
  const reminder = { scopeKey, visibility: 'private', dueAt, reason: '跟进' } as const;
  const pending = scheduler.scheduleFollowup(reminder);
  const foreign = scheduler.scheduleFollowup({ ...reminder, scopeKey: 'qq:private:2048', dueAt: at + 86400_000 });
  const inactive = scheduler.scheduleFollowup({ ...reminder, personaContext: { personaId: 'a', memoryMode: 'persona' } });
  seedAtom(db, { id: 'unrelated', scopeKey, visibility: 'private', kind: 'directive', directiveJson: '{"kind":"other","status":"pending"}' });
  cognitive.appendClaim({ id: 'loop', scopeKey, visibility: 'private', subjectKey: 'exam', content: '考试', createdAt: at - 5000,
    expiresAt: at + 3600_000, meta: { openLoop: { status: 'open', dueAt } } });
  enqueueOpenLoopFollowup(db, 'loop', dueAt, at - 5000);
  expect(await say('最近不要主动找我')).toContain('已暂停');
  for (const id of [pending, inactive, 'followup:loop']) expect(state(id)).toMatchObject({ status: 'cancelled', cancelledAt: at });
  expect(cognitive.getAtom('loop')).toMatchObject({ isActive: true, meta: { openLoop: { status: 'open' } } });
  const added = scheduler.scheduleFollowup(reminder);
  expect(await resume()).toContain('已解除');
  expect(state(added).status).toBe('cancelled');
  for (const id of [foreign, 'unrelated']) expect(state(id).status).toBe('pending');
  expect((await scheduler.tick(at + 600_000)).due).toBe(0);
  expect(deliver).not.toHaveBeenCalled();
  scheduler.scheduleFollowup(reminder);
  await scheduler.tick();
  expect(deliver).toHaveBeenCalledOnce();
});

it('does not lift the pause if a newly queued reminder cannot be cancelled', async () => {
  const { db, scheduler, state, say, resume, deliver } = setup();
  expect(await say('最近不要主动找我')).toContain('已暂停');
  const id = scheduler.scheduleFollowup({ scopeKey, visibility: 'private', dueAt, reason: '晚到提醒' });
  db.exec(`CREATE TEMP TRIGGER fail_cancel BEFORE UPDATE OF directive_json ON atoms
    WHEN json_extract(NEW.directive_json,'$.status')='cancelled' BEGIN SELECT RAISE(ABORT,'busy'); END`);
  expect(await resume()).toContain('无法确认');
  expect(scheduler.inspectCare(scopeKey, at)).toMatchObject({ companionPaused: true });
  expect((await scheduler.tick()).enqueued).toBe(0);
  expect(state(id)).toMatchObject({ status: 'pending', dueAt });
  db.exec('DROP TRIGGER fail_cancel');
  expect(await resume()).toContain('已解除');
  expect(state(id).status).toBe('cancelled');
  expect((await scheduler.tick(at + 600_000)).due).toBe(0);
  expect(deliver).not.toHaveBeenCalled();
});

it.each(['queued', 'failed'])('does not revive a %s claim across a pause/resume cycle', async step => {
  const { options, say, resume, state, deliver, generateReply } = setup();
  const cycle = async () => {
    expect(await say('最近不要主动找我')).toContain('已暂停');
    expect(await resume()).toContain('已解除');
  };
  const scheduler = createProactiveScheduler({ ...options,
    actor: { ...options.actor, async submit(job, run) {
      if (step === 'queued') await cycle();
      return options.actor.submit(job, run);
    } },
    generateReply: async () => {
      generateReply();
      if (step === 'failed') await cycle();
      return { text: '' };
    },
  });
  const id = scheduler.scheduleFollowup({ scopeKey, visibility: 'private', reason: '普通跟进', dueAt });
  expect((await scheduler.tick()).enqueued).toBe(1);
  expect((await scheduler.tick(at + 600_000)).due).toBe(0);
  expect(state(id)).toMatchObject({ status: 'cancelled', attempts: 0 });
  expect(JSON.stringify(options.db.prepare('SELECT * FROM turn_traces').all())).not.toContain('普通跟进');
  expect(generateReply).toHaveBeenCalledTimes(step === 'failed' ? 1 : 0);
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
