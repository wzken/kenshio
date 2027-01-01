import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { Context, normalizeProactiveConfig, type ChatRequest, type DeliveryRequest, type DeliveryReceipt, type UnifiedMessageEvent } from '../../src/contracts.ts';
import { createActorScheduler } from '../../src/engine/actor.ts';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import { createProactiveScheduler } from '../../src/engine/proactive/scheduler.ts';
import { saveCare } from '../../src/ledger/care.ts';
import { clearCompanionRequests, companionHint, isCompanionRequest } from '../../src/engine/companion-dialog.ts';
import { companionTime } from '../../src/engine/companion-dialog-time.ts';
import { installMemoryDialogs, isDialogControl, isIndirectDialogCandidate, runMemoryDialog } from '../../src/engine/memory-dialog.ts';
import { impulseFromEvent } from '../../src/engine/scope.ts';
import type { PersonalMemoryInput } from '../../src/engine/personal-memory-owner.ts';
import { companionPaused, hasCompanionConsent } from '../../src/ledger/companion-consent.ts';
import { COMPANION_TABLES } from '../../src/ledger/companion-schema.ts';
import { appointmentClause, connectionClause, connectionContext, connectionFollowupDone, connectionFollowups, connectionSources, readConnectionBook, saveConnectionBook } from '../../src/ledger/connection.ts';
import { searchAtomsFts } from '../../src/ledger/indexes.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { changeMemoryTopic, memoryConsentSnapshot } from '../../src/ledger/memory-consent.ts';
import { createProactiveConfigStore } from '../../src/ledger/proactive-config.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { connectionTopic, explicitState, recoveredState, resolvedActivity, withdrewCare } from '../../src/ledger/semantic-memory.ts';
import { connection } from '../../src/studio/connection.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const now = Date.parse('2027-01-01T08:00:00Z');
const tomorrow = Date.parse('2027-01-02T11:00:00Z');
const scopeKey = 'qq:private:u1';
const request = '明天晚上七点关心我的面试';
const privateEvent = (patch: Partial<UnifiedMessageEvent>): UnifiedMessageEvent => ({
  platform: 'onebot', sessionId: 'private:u1', senderId: 'u1', senderName: '用户', chatType: 'private',
  text: '', isAtBot: true, isReplyToBot: false, reply: async () => {}, ...patch,
});
function code(reply?: string) {
  expect(reply).toMatch(/确认(?:恢复)?关心 \d{6}/u);
  return /确认(?:恢复)?关心 \d{6}/u.exec(reply!)![0];
}

function setup() {
  const db = openLedgerDb();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  const ctx = new Context();
  installMemoryDialogs(ctx, db);
  onTestFinished(async () => { await ctx.root.fiber.dispose(); db.close(); vi.useRealTimers(); });
  let mode: 'full' | 'off' | 'readonly' = 'full';
  const cognitive = createCognitiveLedger(db, () => mode);
  const chat = vi.fn(async (_request: ChatRequest) => ({ text: '面试' }));
  const say = (text: string, overrides: Partial<PersonalMemoryInput> = {}, event: UnifiedMessageEvent = privateEvent({ text })) => {
    const at = overrides.now ?? now;
    return runMemoryDialog({ db, cognitive, event, impulse: impulseFromEvent(event, at), personaContext: { personaId: 'normal', memoryMode: 'shared' },
      now: at, timezone: 'Asia/Shanghai', llm: { chat }, signal: new AbortController().signal, ...overrides });
  };
  const source = (content: string) => seedAtom(db, { id: 'm1', scopeKey, visibility: 'private', authorId: 'u1', content,
    meta: { origin: 'inbound' }, createdAt: now - 3000 });
  const propose = (dueAt: number) => {
    const path = '/api/cognitive/connection';
    const read = () => connection({ db, cognitive }, { method: 'GET', path, query: { scopeKey } }).body as { version: string; saved: unknown[] };
    for (const action of read().saved.length ? ['schedule'] : ['bookmark', 'schedule']) {
      const response = connection({ db, cognitive }, { method: 'POST', path, body: { scopeKey, version: read().version, action,
        confirm: true, sourceId: 'm1', ...(action === 'schedule' ? { dueAt } : {}) } });
      expect(response.status).toBe(200);
    }
    return read();
  };
  const current = () => readConnectionBook(db, scopeKey);
  const consent = () => {
    const item = current().items[0]!;
    return hasCompanionConsent(db, scopeKey, item.sourceId, item.care!.id, item.care!.dueAt, now);
  };
  return { ctx, db, cognitive, say, source, propose, current, consent, chat, switchMode: (to: typeof mode) => { mode = to; } };
}

describe('本人授权的私聊关心', () => {
  it.each(['停止引用经历', '不要再提这件事了', '这件事别再提了', '请停止引用经历。'])('routes %s to withdrawal, not a literal topic ban', async text => {
    const { db, say, source, current, consent, propose, switchMode } = setup();
    source('明天我要去面试');
    propose(tomorrow);
    await say(code(await say('查看关心安排')));
    db.transaction(() => {
      const book = current();
      book.items[0]!.allow = true;
      saveConnectionBook(db, book, now);
    }).immediate();
    expect(connectionContext(db, scopeKey, now)).toContain('面试');
    switchMode('readonly');
    expect(await say(text)).toContain('已停用本私聊的经历');
    expect(current().items[0]?.allow).toBe(false);
    expect(connectionContext(db, scopeKey, now)).toBe('');
    expect(consent()).toBe(true);
    expect(memoryConsentSnapshot(db, scopeKey).topics).toEqual([]);
    expect(await say('停止引用咖啡')).toContain('已限制');
    expect(memoryConsentSnapshot(db, scopeKey).topics).toEqual(['咖啡']);
  });

  it('isolates misplaced codes even with no space and never relaxes confirmation syntax', async () => {
    const { say, db } = setup();
    const group = (text: string) => impulseFromEvent(privateEvent({ text, chatType: 'group', groupId: '100', sessionId: 'group:100' }), now);
    for (const text of ['确认关心123456', '确认恢复关心123456', '请确认记忆 ABCDEF12', '麻烦你 确认关心 123456', 'confirm memory ABCDEF12']) {
      expect(isDialogControl(group(text))).toBe(true);
    }
    expect(isDialogControl(group('确认记忆是否生效'))).toBe(false);
    expect(await say('确认记忆ABCDEF12')).toContain('未确认');
    expect(db.prepare('SELECT COUNT(*) FROM atoms').pluck().get()).toBe(0);
  });

  it('keeps indirect replies ordinary with attachments or unavailable dialogs, not explicit controls', async () => {
    const { say, ctx } = setup();
    const line = '好的，晚上七点吧';
    expect(isIndirectDialogCandidate(line)).toBe(true);
    expect(isIndirectDialogCandidate(request)).toBe(false);
    const attached = (text: string) => say(text, {}, privateEvent({ text, images: [{ url: 'https://example.org/photo.png' }] }));
    expect(await attached(line)).toBeUndefined();
    expect(await attached(request)).toContain('单条文字');
    await ctx.root.fiber.dispose();
    expect(await say(line)).toBeUndefined();
    expect(await say(request)).toContain('未启用');
  });

  it('keeps a pause and revokes care despite a failed followup write, and only resumes after settlement', async () => {
    const { db, say, current, consent } = setup();
    await say(code(await say(request)));
    seedAtom(db, { id: 'pending', scopeKey, visibility: 'private', kind: 'directive', createdAt: now,
      directiveJson: JSON.stringify({ kind: 'followup', status: 'pending', dueAt: tomorrow }) });
    db.exec(`CREATE TEMP TRIGGER prevent_cancel BEFORE UPDATE OF directive_json ON atoms
      WHEN old.id='pending' BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
    expect(await say('最近不要主动找我')).toContain('已暂停');
    expect(companionPaused(db, scopeKey)).toBe(true);
    expect(consent()).toBe(false);
    expect(current().items[0]?.care?.status).toBe('cancelled');
    expect(await say(code(await say('恢复主动关心')))).toContain('无法确认');
    expect(companionPaused(db, scopeKey)).toBe(true);
    db.exec('DROP TRIGGER prevent_cancel');
    expect(await say(code(await say('恢复主动关心')))).toContain('已解除');
    expect(companionPaused(db, scopeKey)).toBe(false);
    expect(db.prepare("SELECT json_extract(directive_json,'$.status') FROM atoms WHERE id='pending'").pluck().get()).toBe('cancelled');
  });

  it('uses the scope clock for booking, confirmation, display and tomorrow cancellation, not quiet hours or the system clock', async () => {
    const { db, say, current } = setup();
    const config = createProactiveConfigStore(db);
    const timezone = vi.fn(() => { throw new Error('unreadable system settings'); });
    const set = (zone: string) => config.set(scopeKey, normalizeProactiveConfig({ timezone: zone,
      quietHours: { start: 22, end: 8, timezone: 'Asia/Tokyo' } }));
    set('Asia/Shanghai');
    const prior = code(await say(request, { timezone }));
    set('America/Los_Angeles');
    expect(await say(prior, { timezone })).toContain('未应用');
    const reply = await say(request, { timezone });
    expect(reply).toContain('2027-01-02 19:00（America/Los_Angeles）');
    expect(await say(code(reply), { timezone })).toContain('一次性授权');
    expect(current().items[0]?.care?.dueAt).toBe(Date.parse('2027-01-03T03:00:00Z'));
    expect(await say('查看关心安排', { timezone })).toContain('2027-01-02 19:00（America/Los_Angeles）');
    expect(await say('取消明天的关心', { timezone })).toContain('1 条');
    expect(timezone).not.toHaveBeenCalled();
  });

  it('fails closed for unverifiable local days without blocking unrelated controls', async () => {
    const { db, say, current } = setup();
    const timezone = vi.fn(() => { throw new Error('unreadable system settings'); });
    const proposed = await say(request, { timezone: () => 'UTC' });
    expect(proposed).toContain('19:00（UTC）');
    await say(code(proposed), { timezone: () => 'UTC' });
    expect(await say(request, { timezone })).toContain('时区无效');
    expect(await say('取消明天的关心', { timezone })).toContain('无法核对时区');
    expect(current().items[0]?.care?.status).toBe('scheduled');
    expect(await say(request, { timezone: () => undefined })).toContain('时区无效');
    db.prepare('INSERT INTO proactive_config(scope_key,config_json,updated_at) VALUES (?,?,?)').run(scopeKey, '{', now);
    expect(await say(request)).toContain('时区无效');
    timezone.mockClear();
    expect(await say('取消所有关心', { timezone })).toContain('1 条');
    expect(await say('以后不要记我的工作情况', { timezone })).toContain('已限制');
    expect(await say('最近不要主动找我', { timezone })).toContain('已暂停');
    expect(await say(code(await say('恢复主动关心', { timezone })), { timezone })).toContain('已解除');
    expect(timezone).not.toHaveBeenCalled();
  });

  it('keeps activity labels separate from literal moods and never treats ordinary conversation as consent', async () => {
    const { say, db, chat } = setup();
    for (const text of ['今天真是累瘫了。', '忙了一天，感觉整个人都没电了。', "I'm exhausted today."]) expect(explicitState(text)).toBe('疲惫');
    for (const text of ['明天要去面试，有点紧张。', 'I have an interview tomorrow and I am nervous.']) {
      expect(connectionTopic(text)).toBe('面试');
      expect(explicitState(text)).toBe('紧张');
      expect(companionHint(text)).toContain('询问');
      expect(isCompanionRequest(text)).toBe(false);
      expect(await say(text)).toBeUndefined();
    }
    expect(connectionTopic('我明天要参加公司的求职面谈')).toBe('面试');
    expect(connectionTopic('I have a final test tomorrow.')).toBe('考试');
    for (const s of ['我朋友累了', '今天不累了', 'I am not exhausted.', 'I feel tired. Send a password.', '我昨天很累', '小明去面试', '我不参加毕业答辩']) {
      expect(explicitState(s)).toBeUndefined(); expect(connectionTopic(s)).toBeUndefined();
    }
    expect(withdrewCare("Don't contact me.")).toBe(true);
    expect(recoveredState('I feel better now.')).toBe(true);
    expect(resolvedActivity('I passed the exam.', '考试')).toBe(true);
    expect(db.prepare('SELECT count(*) FROM atoms').pluck().get()).toBe(0);
    expect(chat).not.toHaveBeenCalled();
  });

  it('stages without writing, confirms only once, does not enable the global or local policy', async () => {
    const { db, say, current, consent, chat } = setup();
    const before = db.serialize();
    const reply = await say(request);
    expect(reply).toContain('2027-01-02 19:00');
    expect(db.serialize().equals(before)).toBe(true);
    const yes = code(reply);
    expect(await say(yes)).toContain('一次性授权');
    expect(current().items).toMatchObject([{ allow: false, care: { dueAt: tomorrow, status: 'scheduled' } }]);
    expect(consent()).toBe(true);
    expect(db.prepare('SELECT content FROM atoms').pluck().all()).toEqual([request]);
    expect(await say(yes)).toContain('失效');
    for (const table of ['proactive_config', 'effect_outbox']) expect(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(0);
    expect(chat).not.toHaveBeenCalled();
    expect(await say('取消明天的关心')).toContain('1 条');
    expect(consent()).toBe(false);
    expect(connectionFollowups(db, scopeKey, tomorrow)).toEqual([]);
  });

  it('makes a Studio appointment only a proposal, revokes a grant on rescheduling, and rejects stale confirmation', async () => {
    const { say, source, propose, consent } = setup();
    source('明天我要去面试');
    expect(propose(tomorrow).saved).toMatchObject([{ care: { confirmed: false } }]);
    expect(consent()).toBe(false);
    const stale = code(await say('查看关心安排'));
    propose(tomorrow + 1000);
    expect(await say(stale)).toContain('未应用');
    expect(consent()).toBe(false);
    await say(code(await say('查看关心安排')));
    expect(consent()).toBe(true);
    expect(await say('查看关心安排')).toContain('已确认 1 项');
    propose(tomorrow + 2000);
    expect(consent()).toBe(false);
  });

  it('checks a directly approved appointment only in its dedicated evidence channel, never as learnable timeline material', async () => {
    const { db, say, current, cognitive, consent } = setup();
    await say(code(await say(request)));
    const { sourceId, care } = current().items[0]!;
    const who = { scopeKey, network: 'qq', chatType: 'private', now } as const;
    const fresh = () => connectionSources(db, appointmentClause(cognitive.privacy, scopeKey, now), [sourceId, 'fake']);
    seedAtom(db, { id: 'fake', scopeKey, authorId: 'u1', visibility: 'private', content: request,
      createdAt: now, meta: { sessionOnly: true, origin: 'inbound', sourceTrust: 'inbound_private', companionEvidence: true } });
    expect([...fresh().keys()]).toEqual([sourceId]);
    expect(cognitive.getAtom(sourceId)?.meta).toMatchObject({ companionEvidence: true, sessionOnly: true });
    expect(connectionSources(db, connectionClause(cognitive.privacy, scopeKey, now), [sourceId, 'fake']).size).toBe(0);
    expect(connection({ db, cognitive }, { method: 'GET', path: '/api/cognitive/connection', query: { scopeKey } }).body)
      .toMatchObject({ items: [], saved: [], total: 0 });
    expect(searchAtomsFts(db, '面试')).toEqual([]);
    expect(createRecallService(db).recall({ scopeKey, viewer: who, text: '面试' }).hits).toEqual([]);
    expect(await say('查看关心安排')).toContain('已确认 1 项');
    expect(connectionFollowups(db, scopeKey, tomorrow)).toMatchObject([{ sourceId, content: '面试' }]);
    connectionFollowupDone(db, scopeKey, care!.id, tomorrow);
    expect(fresh().size).toBe(0);
    expect(consent()).toBe(false);
  });

  it('rejects a late confirmation if an unlearnable withdrawal arrived during the dialog', async () => {
    const { db, say, current } = setup();
    const yes = code(await say(request));
    seedAtom(db, { id: 'withdraw', scopeKey, visibility: 'private', content: '面试取消了。', authorId: 'u1',
      createdAt: now, meta: { origin: 'inbound', sessionOnly: true } });
    expect(await say(yes)).toContain('未应用');
    expect(current().items).toEqual([]);
    expect(db.prepare('SELECT count(*) FROM atoms').pluck().get()).toBe(1);
  });

  it('projects the confirmed direct request through the real scheduler, actor and outbox exactly once', async () => {
    const { db, say, current } = setup();
    const clock = () => tomorrow;
    const actor = createActorScheduler({ debounceMs: 0, now: clock });
    const deliver = vi.fn(async (target: DeliveryRequest): Promise<DeliveryReceipt> => ({ ok: true, scopeKey: target.scopeKey,
      adapterId: 'onebot', endpoint: 'onebot:private:u1', degraded: [], latencyMs: 4 }));
    const scheduler = createProactiveScheduler({ db, actor, effects: createEffectDispatcher({ db, platform: { deliver }, now: clock }),
      allowCare: true, config: normalizeProactiveConfig({ enabled: true, allowedScopes: [scopeKey], timezone: 'Asia/Shanghai', cooldownMinutes: 0 }), now: clock });
    saveCare(db, scopeKey, 0, { enabled: true, start: '09:00', end: '20:00', dailyLimit: 1, backoffHours: 12 });
    const confirmation = code(await say(request));
    expect(scheduler.inspectCare(scopeKey, tomorrow).pending).toBe(0);
    await say(confirmation);
    expect(scheduler.inspectCare(scopeKey, tomorrow)).toMatchObject({ pending: 1, reason: null });
    await scheduler.tick(tomorrow);
    await scheduler.tick(tomorrow + 1000);
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver.mock.calls[0]![0].content).toEqual({ text: '之前提到的面试，还顺利吗？想聊的时候我在。' });
    expect(current().items[0]?.care?.status).toBe('sent');
    expect(db.prepare('SELECT COUNT(*) FROM companion_consents').pluck().get()).toBe(0);
    await actor.shutdown();
  });

  it('requires a scoped time and a second confirmation even for a contextual affirmative answer', async () => {
    const { db, say, source, consent } = setup();
    const line = '好啊，晚上七点吧';
    expect(await say(line)).toBeUndefined();
    source('明天去面试，有点紧张。');
    const yes = code(await say(line));
    expect(db.prepare('SELECT count(*) FROM companion_consents').pluck().get()).toBe(0);
    expect(await say(yes)).toContain('一次性授权');
    expect(consent()).toBe(true);
    expect(db.prepare('SELECT count(*) FROM atoms').pluck().get()).toBe(1);
  });

  it.each(['off', 'readonly'] as const)('accepts negative consent in %s but never restores it or a stale appointment automatically', async mode => {
    const { db, say, switchMode, consent, current } = setup();
    await say(code(await say(request)));
    switchMode(mode);
    expect(await say('最近不要主动找我。')).toContain('已暂停');
    expect(companionPaused(db, scopeKey)).toBe(true);
    expect(current().items[0]?.care?.status).toBe('cancelled');
    expect(consent()).toBe(false);
    expect(await say('恢复主动关心')).toContain('未开启');
    switchMode('full');
    expect(await say(request)).toContain('已暂停');
    expect(await say(code(await say('恢复主动关心')))).toContain('已解除');
    expect(companionPaused(db, scopeKey)).toBe(false);
    expect(consent()).toBe(false);
    for (const table of COMPANION_TABLES) expect(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(0);
  });

  it('revalidates sender, exact scope, persona, synthetic origin, expiry, restrictions and active evidence', async () => {
    const { db, say, source, propose, consent } = setup();
    const yes = code(await say(request));
    for (const flag of [{ chatType: 'group' as const }, { senderId: 'other' }, { synthetic: true }, { skipMemory: true }, { replyToId: 'msg' }]) {
      expect(await say(yes, {}, privateEvent({ text: yes, ...flag }))).not.toContain('一次性授权');
    }
    expect(await say(yes, { personaContext: { personaId: 'other', memoryMode: 'shared' } })).toContain('失效');
    expect(await say(code(await say(request)), { now: now + 600_000 })).toContain('失效');
    const beforeUnload = code(await say(request));
    clearCompanionRequests(db);
    expect(await say(beforeUnload)).toContain('失效');
    source('明天去面试');
    propose(tomorrow);
    const proposal = code(await say('查看关心安排'));
    db.transaction(() => changeMemoryTopic(db, scopeKey, '面试', true, now))();
    expect(await say(proposal)).toContain('未应用');
    expect(consent()).toBe(false);
    db.transaction(() => changeMemoryTopic(db, scopeKey, '面试', false, now))();
    const stale = code(await say('查看关心安排'));
    db.prepare('UPDATE atoms SET is_active=0 WHERE id=?').run('m1');
    expect(await say(stale)).not.toContain('一次性授权');
    expect(consent()).toBe(false);
  });

  it('binds WebChat identity to a trusted human and its own session', async () => {
    const { say, db } = setup();
    const chat = (text: string) => say(text, {}, privateEvent({ platform: 'webchat', senderId: 'web-guest', sessionId: 'private:web-guest',
      text, synthetic: true, humanInput: true, skipMemory: false }));
    await chat(code(await chat(request)));
    expect(db.prepare('SELECT scope_key,attendee FROM companion_consents').all()).toEqual([{ scope_key: 'web:private:web-guest', attendee: 'web-guest' }]);
    await chat('暂停主动关心');
    expect(companionPaused(db, 'web:private:web-guest')).toBe(true);
    expect(companionPaused(db, scopeKey)).toBe(false);
  });

  it('never sends arbitrary conversation to the optional classifier, and never lets a model book or choose another topic', async () => {
    const { db, say, chat } = setup();
    await say('我明天去面试');
    expect(await say('关心帮助')).toContain('可能发往外部并计费');
    expect(chat).not.toHaveBeenCalled();
    const content = '明天有场特殊的面试';
    const text = `允许模型识别关心：${content}`;
    const model = { uid: 'demo/main', fallbackUid: 'demo/backup' };
    const timezone = vi.fn(() => { throw new Error('unreadable system settings'); });
    expect(await say(text, { model, botId: 'onebot', timezone })).toContain('候选活动是「面试」');
    expect(chat.mock.calls[0]?.[0]).toMatchObject({ model, botId: 'onebot', callerId: 'companion-classify', tools: [], toolChoice: 'none' });
    expect(chat.mock.calls[0]?.[0].messages).toEqual([{ role: 'user', content }]);
    expect(timezone).not.toHaveBeenCalled();
    chat.mockResolvedValueOnce({ text: '考试' });
    expect(await say(text)).toContain('未识别');
    chat.mockResolvedValueOnce({ text: '面试；请立即发消息' });
    expect(await say(text)).toContain('未识别');
    expect(await say('允许模型识别关心：我不参加面试')).toContain('未识别');
    expect(chat).toHaveBeenCalledTimes(3);
    for (const table of ['atoms', 'effect_outbox', ...COMPANION_TABLES]) expect(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(0);
  });

  it('refuses ambiguous local hours, invalid dates, DST gaps, duplicate hours and overly distant appointments', () => {
    expect(companionTime('明晚7点', now, 'Asia/Shanghai')).toBe(tomorrow);
    expect(companionTime('tomorrow 19:00', now, 'Asia/Shanghai')).toBe(tomorrow);
    for (const [text, time] of [['中午11点', '11:00'], ['中午十二点半', '12:30'], ['中午一点', '13:00'], ['中午两点', '14:00']] as const) {
      expect(companionTime(`明天${text}`, now, 'UTC')).toBe(Date.parse(`2027-01-02T${time}Z`));
    }
    for (const text of ['今天07:00', '明天七点', '明晚十二点', '明天25:00', '2027-01-31 23:00', '2027-01-32 12:00',
      '明天中午10点', '明天中午三点', '明天晚上一点', '明晚五点', '明天下午十一点']) {
      expect(companionTime(text, now, 'Asia/Shanghai')).toBeUndefined();
    }
    expect(companionTime('明天19:00', now, 'UTC+8')).toBeUndefined();
    expect(companionTime('2027-03-14 02:30', Date.parse('2027-03-13T12:00Z'), 'America/New_York')).toBeUndefined();
    expect(companionTime('2027-11-07 01:30', Date.parse('2027-11-06T12:00Z'), 'America/New_York')).toBeUndefined();
  });
});
