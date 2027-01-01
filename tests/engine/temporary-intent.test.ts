import { expect, it, onTestFinished } from 'vitest';
import { Context, normalizeProactiveConfig, type PersonaContext, type UnifiedMessageEvent } from '../../src/contracts.ts';
import { ingestAndEnrich } from '../../src/engine/graph.ts';
import { impulseFromEvent, viewerOf } from '../../src/engine/scope.ts';
import { excludedSpeakers, installSocialControl, runSocialControl } from '../../src/engine/social-control.ts';
import { readTemporaryIntent, resolveTemporaryIntent, temporaryIntentSource } from '../../src/engine/temporary-intent.ts';
import { changeMemoryTopic, hidePersonalSources } from '../../src/ledger/memory-consent.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { createProactiveConfigStore } from '../../src/ledger/proactive-config.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import { initLedgerSchema } from '../../src/ledger/schema.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { invalidateRecordedSource } from '../../src/ledger/turn-continuity.ts';
import * as storage from '../../src/plugins/storage-sqlite/index.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const at = Date.parse('2027-01-01T15:50:00Z');
const hour = 3_600_000;
const personaContext: PersonaContext = { personaId: 'main', memoryMode: 'shared' };
const none = { skipMeme: false, skipVoice: false, quiet: false, brief: false };
const event: UnifiedMessageEvent = {
  platform: 'onebot', chatType: 'private', sessionId: 'private:u1', senderId: 'u1', senderName: 'Alice',
  messageId: 'm1', isAtBot: true, isReplyToBot: false, text: '你好', reply: async () => {},
};

function fixture(db = openLedgerDb(), source = event) {
  const privacy = createPrivacyWall(db);
  const viewer = viewerOf(source, at);
  const input = { db, privacy, viewer, personaContext, now: at, adapterId: source.platform,
    senderId: source.senderId, threadId: source.threadId, timezone: 'Asia/Shanghai' };
  const read = (now = at, overrides: Partial<Parameters<typeof readTemporaryIntent>[0]> = {}) =>
    readTemporaryIntent({ ...input, now, ...overrides });
  const turn = (text: string, extra: Partial<UnifiedMessageEvent> = {}) =>
    resolveTemporaryIntent({ ...input, event: { ...source, text, ...extra } });
  let count = 0;
  const say = (text: string, time = at, extra: Partial<UnifiedMessageEvent> = {}, persona = personaContext, learning = true) => {
    const current = { ...source, text, messageId: `m${++count}`, ...extra };
    const impulse = impulseFromEvent(current, time);
    impulse.meta = { ...impulse.meta, ...temporaryIntentSource(current, persona) };
    if (current.chatType === 'group') privacy.grantMembership({ scopeKey: impulse.scopeKey, uid: current.senderId,
      alias: current.senderName, lastSeen: time });
    expect(ingestAndEnrich(db, impulse, persona.memoryMode === 'persona' ? persona.personaId : undefined, [], learning).persisted).toBe(true);
    return impulse.id;
  };
  return { db, privacy, viewer, read, turn, say };
}

function setup() {
  const sample = fixture();
  onTestFinished(() => { sample.db.close(); });
  return sample;
}

it('applies only whole, explicit requests, and never replays a one-turn request', () => {
  const { turn, say, read } = setup();
  expect(turn('这次简单说！')).toEqual({ ...none, brief: true });
  expect(turn('这次，简单说！', { messageId: undefined })).toEqual({ ...none, brief: true });
  expect(temporaryIntentSource({ ...event, text: '这次简单说' }, personaContext)).toBeUndefined();
  expect(turn('这次先别发语音。')).toEqual({ ...none, skipVoice: true });
  expect(turn('请这次简单说，这次先别发语音。')).toEqual({ ...none, brief: true, skipVoice: true });
  say('这次简单说，这次先别发语音。');
  expect(read()).toEqual(none);
  for (const text of ['她说今天别发表情包了', '“今天别发表情包了”', '今天别发表情包了吗？', '如果我正在开会', '我没有在开会',
    '我不是在开会', '我明天开会', '我正在开会，开玩笑的', '这次不要简单说', '这次别不发语音', '这次先别发语音？',
    '不要听他说这次简单说', '假设：今天别发表情包了', '不必取消免打扰', '以后都别发语音', '今天可以发表情包了',
    '未来０小时别打扰我', '这２５小时不要主动找我', '给你举例：\n我正在开会']) {
    expect(turn(text), text).toEqual(none);
  }
});

it('measures elapsed time from the actual source, with a half-open deadline and no refresh on reads', () => {
  const { say, read, db } = setup();
  say('这１小时别主动打扰我！');
  say('接下来３０分钟请不要发语音');
  const before = db.serialize();
  expect(read(at - 1)).toEqual(none);
  expect(read(at)).toEqual({ ...none, quiet: true, skipVoice: true });
  expect(read(at + hour / 2)).toEqual({ ...none, quiet: true });
  expect(read(at + hour - 1).quiet).toBe(true);
  expect(read(at + hour)).toEqual(none);
  expect(db.serialize().equals(before)).toBe(true);
});

it('ends today at conversation midnight including a 25-hour day; invalid local time does not erase other vetoes', () => {
  const { say, read, db, viewer } = setup();
  say('今天别发表情包了');
  say('这一小时别主动打扰我');
  const midnight = at + 600_000;
  expect(read(midnight - 1).skipMeme).toBe(true);
  expect(read(midnight).skipMeme).toBe(false);
  expect(read(midnight, { timezone: 'invalid' })).toEqual({ ...none, quiet: true });
  const store = createProactiveConfigStore(db);
  store.set(viewer.scopeKey, normalizeProactiveConfig({ timezone: 'America/New_York' }), at);
  expect(read(midnight).skipMeme).toBe(true);
  const start = Date.parse('2027-11-07T04:00Z');
  say('今天别发表情包了', start);
  expect(read(start + 25 * hour - 1).skipMeme).toBe(true);
  expect(read(start + 25 * hour).skipMeme).toBe(false);
});

it('keeps overlapping restrictions independent; only an explicit cancellation can release its own topic', () => {
  const { say, read, turn } = setup();
  say('今天不要发语音');
  say('这一小时别主动打扰我');
  say('我正在开会');
  expect(read()).toEqual({ ...none, quiet: true, brief: true, skipVoice: true });
  expect(turn('取消刚才的临时限制')).toEqual(none);
  expect(turn('取消刚才的临时限制', { forwarded: true })).toEqual(read());
  expect(read(at + hour)).toEqual(none);
  say('我开完会了');
  expect(read()).toEqual({ ...none, quiet: true, skipVoice: true });
  for (const text of ['他让我取消免打扰', '取消免打扰？', '假如可以发语音了', '我没说可以发语音了', '可以发语音了，开玩笑的']) {
    expect(turn(text), text).toEqual(read());
  }
  expect(turn('现在可以发语音了')).toEqual({ ...none, quiet: true });
  say('现在可以发语音了');
  expect(read()).toEqual({ ...none, quiet: true });
  say('取消临时免打扰');
  expect(read()).toEqual(none);
});

it('does not treat forwarded, quoted, synthetic, indirect or misaddressed input as the speaker’s preference', () => {
  const { turn, read, say } = setup();
  const text = '今天别发表情包了';
  const unsafe: Partial<UnifiedMessageEvent>[] = [
    { forwarded: true }, { forwardIds: ['id'] }, { quoted: {} }, { replyToId: 'q' }, { isReplyToBot: true },
    { synthetic: true }, { synthetic: true, humanInput: true }, { callerId: 'cron' }, { observeOnly: true }, { skipMemory: true },
    { segments: [{ type: 'reply', data: {} }] }, { mentionsAll: true }, { botUid: event.senderId },
    { sessionId: 'private:u2', scopeKey: 'qq:private:u1' }, { platform: 'telegram' }, { senderId: 'u2' },
  ];
  for (const extra of unsafe) expect(turn(text, extra), JSON.stringify(extra)).toEqual(none);
  say(text, at, { forwarded: true });
  expect(read()).toEqual(none);
  say(text);
  say('可以发表情包了', at, { quoted: {} });
  expect(turn('可以发表情包了', { forwarded: true }).skipMeme).toBe(true);
  expect(read().skipMeme).toBe(true);
});

it('rechecks edits and recalls on both the original request and a later cancellation', () => {
  const { db, privacy, viewer, read, say } = setup();
  const { scopeKey } = viewer;
  say('今天别发表情包了');
  say('可以发表情包了');
  expect(read()).toEqual(none);
  const notice = { platform: 'onebot', senderId: 'u1', scopeKey };
  expect(invalidateRecordedSource(db, privacy, scopeKey, { ...notice, messageId: 'm2', kind: 'edit' })).toBe(true);
  expect(read().skipMeme).toBe(true);
  expect(invalidateRecordedSource(db, privacy, scopeKey, { ...notice, messageId: 'm1', kind: 'recall' })).toBe(true);
  expect(read()).toEqual(none);
});

it('requires the same instance, viewer and persona even across shared personas or after a partition change', () => {
  const { say, read, viewer, privacy } = setup();
  const other = { ...personaContext, personaId: 'other' };
  const isolated = { ...personaContext, memoryMode: 'persona' } as const;
  say('今天别发表情包了');
  say('今天别发语音', at, {}, isolated);
  say('可以发表情包了', at, {}, other);
  expect(read()).toEqual({ ...none, skipMeme: true });
  expect(read(at, { personaContext: isolated })).toEqual({ ...none, skipVoice: true });
  expect(read(at, { personaContext: other })).toEqual(none);
  expect(read(at, { viewer: { ...viewer, uid: 'u2' } })).toEqual(none);
  expect(read(at, { adapterId: 'onebot-b' })).toEqual(none);
  expect(read(at, { privacy: { ...privacy, clause: () => ({ sql: '1=0', params: [] }) } })).toEqual(none);
  expect(read(at, { privacy: { ...privacy, clause: () => { throw new Error('unavailable'); } } })).toEqual(none);
});

it('excludes held, ambiguous, unlearnable, quarantined and withdrawn sources, including Unicode topic restrictions', () => {
  const { db, say, read, viewer } = setup();
  const { scopeKey } = viewer;
  const text = '今天别发表情包了';
  const meta: Record<string, unknown>[] = [
    ...['edited', 'recalled', 'blocked', 'pending', 'uncertain', null, false, ''].map(modelUse => ({ modelUse })),
    { intentPersona: undefined }, { observed: true }, { sessionOnly: true }, { replyToMessageId: 'm' },
    { origin: 'synthetic' }, { source: 'reply.send' }, { forwarded: true }, { impulseId: 'other' },
  ];
  for (const [index, fields] of meta.entries()) {
    const id = `bad-${index}`;
    seedAtom(db, { id, adapterId: 'onebot', authorId: 'u1', scopeKey, messageId: id, content: text,
      visibility: 'private', createdAt: at, meta: { origin: 'inbound', impulseId: id, intentPersona: 'main', ...fields } });
  }
  say(text, at, {}, personaContext, false);
  const review = say(text);
  enqueueMemoryReview(db, { scopeKey, visibility: 'private', kind: 'trust_conflict', dedupeKey: 'pending', payload: { proposedSourceIds: [review] } }, at);
  const hidden = say(text);
  db.transaction(() => hidePersonalSources(db, scopeKey, [hidden], at))();
  expect(read()).toEqual(none);
  const good = say(text);
  db.prepare('UPDATE atoms SET enriched_text=? WHERE id=?').run('ＷＯＲＫ', good);
  expect(read().skipMeme).toBe(true);
  db.transaction(() => changeMemoryTopic(db, scopeKey, '工作', true, at))();
  expect(read()).toEqual(none);
});

it('binds Telegram forum wishes to the addressed speaker and thread, and cannot clear a durable group opt-out', async () => {
  const ctx = new Context();
  onTestFinished(() => ctx.root.fiber.dispose());
  await ctx.plugin(storage, { dbPath: ':memory:' });
  const db = ctx.storage.db;
  initLedgerSchema(db);
  ctx.provide('cognitive', createCognitiveLedger(db));
  await ctx.plugin({ name: 'temporary-intent-test', apply(child: Context) { installSocialControl(child, true); } });
  const group: UnifiedMessageEvent = { ...event, platform: 'telegram-west', chatType: 'group', groupId: '-100',
    sessionId: 'telegram-west:group:-100', threadId: '5', senderId: '123' };
  const { say, read, turn, privacy, viewer } = fixture(db, group);
  const { scopeKey } = viewer;
  const text = '这一小时别主动打扰我';
  say(text, at, { isAtBot: false });
  expect(read()).toEqual(none);
  expect(turn(text, { isAtBot: false })).toEqual(none);
  say(text);
  say('取消免打扰', at, { senderId: '456' });
  say('取消免打扰', at, { threadId: '6' });
  expect(read().quiet).toBe(true);
  expect(read(at, { senderId: '456' })).toEqual(none);
  expect(read(at, { threadId: undefined })).toEqual(none);
  expect(read(at, { threadId: '6' })).toEqual(none);
  privacy.revokeMembership('123', scopeKey);
  expect(read()).toEqual(none);
  say(text, at + 1);
  expect(read(at + 1).quiet).toBe(true);
  const stop = { ...group, text: '不要主动跟我互动' };
  runSocialControl({ db, ctx, event: stop, impulse: impulseFromEvent(stop, at + 2), now: at + 2, signal: new AbortController().signal });
  expect(excludedSpeakers(db, scopeKey)).toEqual(['123']);
  expect(read(at + 2)).toEqual(none);
  say('撤销所有临时限制', at + 3);
  expect(read(at + 2 * hour)).toEqual(none);
  expect(excludedSpeakers(db, scopeKey)).toEqual(['123']);
});
