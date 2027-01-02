import { expect, it, onTestFinished } from 'vitest';
import type { DeliveryReceipt, UnifiedImpulse } from '../../src/contracts.ts';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import { ingestAndEnrich } from '../../src/engine/graph.ts';
import { createProactiveFeedback } from '../../src/engine/proactive/feedback.ts';
import { recordTurnTrace } from '../../src/engine/replay.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import { socialHistory } from '../../src/ledger/social-history.ts';
import { openLedgerDb } from './ledger-test-utils.ts';

const scopeKey = 'qq:group:101';
const now = Date.UTC(2027, 1, 8);
const minute = 60_000, hour = 60 * minute, day = 24 * hour;
const ineligible = ['', '又要更新\n服务器了', '又要更新服务器了'.padEnd(201, '啊')];

function setup() {
  const db = openLedgerDb();
  onTestFinished(() => { db.close(); });
  const privacy = createPrivacyWall(db);
  const feedback = createProactiveFeedback({ db });
  const personaContext = { personaId: 'main', memoryMode: 'shared' } as const;
  const read = (overrides: Partial<Parameters<typeof socialHistory>[0]> = {}) => socialHistory({ db, scopeKey, privacy,
    personaContext, now, text: '该聊点什么', senderId: 'a', ...overrides });
  let seq = 0;
  function say(text: string, at = now - minute, senderId = 'a', meta: UnifiedImpulse['meta'] = {}) {
    const id = `source-${++seq}`;
    const impulse: UnifiedImpulse = { id, scopeKey, adapterId: 'onebot', network: 'qq', chatType: 'group', kind: 'message',
      senderId, text, receivedAt: at, messageId: `in-${seq}`, meta: { origin: 'inbound', socialTarget: 'open', ...meta } };
    expect(ingestAndEnrich(db, impulse).atomsAdded).toBe(1);
    return impulse;
  }
  function trace(impulse: UnifiedImpulse, route: 'chat' | 'pulse', personaId = 'main') {
    recordTurnTrace(db, { id: `turn-${impulse.id}`, impulseId: impulse.id, personaId, scopeKey, route, nodePath: [], segmentTokens: [],
      promptTokens: 0, completionTokens: 0, cachedTokens: 0, gateDecisions: [], effects: [], impulse, outcome: 'committed',
      startedAt: impulse.receivedAt, finishedAt: impulse.receivedAt + 500 });
  }
  async function respond(impulse: UnifiedImpulse, actionTier?: 'short_text' | 'meme') {
    const messageId = `out-${impulse.id}`;
    const deliveredAt = impulse.receivedAt + 300;
    const deliver = async (): Promise<DeliveryReceipt> => ({ ok: true, adapterId: 'onebot', endpoint: 'onebot:group:101',
      scopeKey, degraded: [], latencyMs: 0, messageId });
    const dispatcher = createEffectDispatcher({ db, platform: { deliver }, now: () => deliveredAt });
    const [outcome] = await dispatcher.dispatch([{ type: 'reply.send', scopeKey, adapterId: 'onebot', impulseId: impulse.id,
      content: actionTier === 'meme' ? { text: '', images: ['mock.png'] } : { text: actionTier ? '好耶' : '在呢' } }]);
    expect(outcome?.ok).toBe(true);
    if (actionTier) feedback.recordDelivery({ scopeKey, impulseId: impulse.id, actionTier, deliveredAt });
    trace(impulse, actionTier ? 'pulse' : 'chat');
    return messageId;
  }
  return { db, say, read, trace, respond, feedback };
}

it('uses only a first-person cue, softens it, expires it and accepts a newer recovery without persisting a mood', () => {
  const { db, say, read } = setup();
  for (const text of ['他说我很累', '“我很累”', '我很累？', '如果我很累', '我不累', '我好累，开个玩笑']) say(text);
  expect(read()).toEqual({});
  say('我今天有点累');
  const before = db.serialize();
  expect(read()).toEqual({ toneCue: 'gentle' });
  expect(read({ now: now + 20 * minute })).toEqual({ toneCue: 'ease' });
  expect(read({ now: now + 45 * minute })).toEqual({});
  expect(read({ senderId: 'b' })).toEqual({});
  expect(read({ threadId: 'topic' })).toEqual({});
  expect(read({ excluded: ['a'] })).toEqual({ muted: true });
  expect(db.serialize().equals(before)).toBe(true);
  say('我好多了', now - 5000);
  expect(read()).toEqual({});
  say('我今天特别开心', now - 1000);
  expect(read()).toEqual({ toneCue: 'bright' });
  expect(read({ now: now + 16 * minute })).toEqual({});
});

it('only lets an affirmative change veto a settled cue, without refreshing it from the pending turn', () => {
  const { say, read } = setup();
  say('我今天有点累', now);
  for (const [minutes, toneCue] of [[14, 'gentle'], [15, 'ease'], [44, 'ease']] as const) {
    const at = now + minutes * minute;
    for (const text of ['我今天有点累', '我好多了？', '我今天很开心？', '我好多了?', '“我好多了”', '他说我今天很开心', '我好\n多了']) {
      expect(read({ text, now: at }), text).toEqual({ toneCue });
    }
    for (const text of ['我好多了。', '我今天很开心！']) expect(read({ text, now: at })).toEqual({});
  }
  expect(read({ text: '我今天有点累', now: now + 45 * minute })).toEqual({});
});

it('drops ineligible, quarantined, future, stale, ambiguous or untrusted self-reports before deriving tone', () => {
  const { db, say, read } = setup();
  for (const meta of [{ modelUse: 'pending' }, { modelUse: 'uncertain' }, { modelUse: 'blocked' }, { modelUse: null },
    { sessionOnly: true }, { sourceTrust: 'inbound_private' }, { socialTarget: 'other' }, { threadId: 'ops' }, { replyToMessageId: 'someone' },
    { source: 'import' }, { socialAt: now - day }, { socialAt: now + 50 }]) say('我今天很开心', now - 1000, 'a', meta);
  say('我今天很开心', now + 1000);
  const held = say('我今天很开心');
  enqueueMemoryReview(db, { scopeKey, visibility: 'group_shared', kind: 'trust_conflict', dedupeKey: 'hold',
    payload: { proposedSourceIds: [held.id] } }, now);
  expect(read()).toEqual({});
});

it('requires distinct delivered turns, attributes appreciation to the respondent only and lets familiarity fade', async () => {
  const { db, read, say, respond } = setup();
  const call = (at: number) => say('晚上好', at, 'a', { socialTarget: 'bot' });
  await respond(call(now - 2 * day));
  for (let n = 2; n >= 1; n--) {
    const at = now - n * minute;
    const replyToMessageId = await respond(call(at));
    const meta = { socialTarget: 'bot', replyToMessageId };
    say('接得好', at + 1000, 'b', meta);
    say('哈哈哈', at + 2000, 'b', meta);
    say('有意思？', at + 3000, 'a', meta);
    if (n === 2) expect(read({ senderId: 'b' })).toEqual({});
  }
  expect(read()).toEqual({ familiar: true });
  expect(read({ senderId: 'b' })).toEqual({ adjustment: 0.08 });
  expect(read({ senderId: 'b', now: now + 4 * hour })).toEqual({ adjustment: 0.04 });
  expect(read({ senderId: 'b', now: now + day })).toEqual({ adjustment: 0.02 });
  expect(read({ senderId: 'b', now: now + 2 * day })).toEqual({});
  expect(read({ boundary: { floorSeq: 2, excludedSeqs: [] } })).toEqual({});
  expect(read({ senderId: 'b', boundary: { floorSeq: 0, excludedSeqs: [4] } })).toEqual({});
  expect(read({ now: now + 8 * day })).toEqual({ distant: true });
  expect(read({ now: now + 15 * day })).toEqual({});
  expect(read({ senderId: 'b', excluded: ['a'] })).toEqual({});
  db.prepare("UPDATE effect_outbox SET message_id='unrelated'").run();
  expect(read({ senderId: 'b' })).toEqual({});
  db.prepare("UPDATE effect_outbox SET status='delivery_unknown'").run();
  expect(read()).toEqual({});
  expect(read({ senderId: 'b' })).toEqual({});
});

it('does not turn an unanswered post into disapproval; a verified criticism eases only for its author', async () => {
  const { db, say, read, respond, feedback } = setup();
  const source = say('开饭啦', now - hour);
  const replyToMessageId = await respond(source, 'short_text');
  feedback.sweep(now);
  expect(feedback.list(scopeKey)[0]?.status).toBe('ignored');
  say('不好笑', now - 59 * minute, 'b', { socialTarget: 'open' });
  say('不好笑', now - 59 * minute, 'b', { socialTarget: 'bot', replyToMessageId: 'unknown' });
  expect(read({ senderId: 'b' })).toEqual({});
  say('这不好笑', now - 58 * minute, 'b', { socialTarget: 'bot', replyToMessageId });
  expect(read({ senderId: 'b' })).toEqual({ adjustment: -0.2 });
  expect(read({ senderId: 'b', now: now + 4 * hour })).toEqual({ adjustment: -0.12 });
  expect(read({ senderId: 'b', now: now + day })).toEqual({ adjustment: -0.06 });
  expect(read({ senderId: 'b', now: now + 2 * day })).toEqual({});
  expect(read()).toEqual({});
  db.prepare("UPDATE atoms SET meta=json_set(meta,'$.modelUse','uncertain') WHERE id=?").run(source.id);
  expect(read({ senderId: 'b' })).toEqual({});
});

it('checks exclusions and verified group stops even when the current text is unusable', async () => {
  const { say, read, respond } = setup();
  const replyToMessageId = await respond(say('晚上好', now - 2 * minute));
  say('别插嘴', now - minute, 'b', { socialTarget: 'bot', replyToMessageId });
  for (const text of ineligible) {
    expect(read({ text, excluded: ['a'] })).toEqual({ muted: true });
    expect(read({ text })).toEqual({ adjustment: -0.25 });
    expect(read({ text, excluded: ['b'] })).toEqual({});
  }
});

it.each(['short_text', 'meme', 'react'] as const)('only rests after a verified %s with a still-authorized source', async tier => {
  const { db, say, read, respond, feedback, trace } = setup();
  const source = say('好耶', now - minute, 'b');
  if (tier === 'react') {
    feedback.recordDelivery({ scopeKey, impulseId: source.id, deliveredAt: now - minute + 300, actionTier: 'react' });
    expect(read()).toEqual({});
    trace(source, 'pulse');
  } else await respond(source, tier);
  for (const text of ['该聊点什么', ...ineligible]) {
    expect(read({ text })).toEqual({ rest: tier === 'short_text' ? 'play' : 'media' });
  }
  expect(read({ excluded: ['b'] })).toEqual({});
  expect(read({ threadId: 'other' })).toEqual({});
  expect(read({ personaContext: { memoryMode: 'shared', personaId: 'other' } })).toEqual({});
  expect(read({ now: now + 11 * minute })).toEqual({});
  if (tier === 'short_text') expect(read({ text: '好耶！', now: now + 11 * minute })).toEqual({ rest: 'play' });
  if (tier === 'react') db.prepare("UPDATE atoms SET meta=json_set(meta,'$.modelUse','pending') WHERE id=?").run(source.id);
  else db.prepare("UPDATE effect_outbox SET status='delivery_unknown'").run();
  expect(read()).toEqual({});
});

it('lets a shared callback become background and then disappear without replaying original messages', () => {
  const { say, read } = setup();
  say('今天服务器更新', now - hour);
  say('稳得很', now - hour + 1000, 'a');
  say('稳得很', now - hour + 2000, 'b');
  const text = '又要更新服务器了';
  expect(read({ text }).callback).toBe('这次也稳得很吗');
  expect(read({ text: text.padEnd(200, '啊') }).callback).toBe('这次也稳得很吗');
  for (const line of ineligible) expect(read({ text: line })).toEqual({});
  const old = read({ text, now: now + 4 * day });
  expect(old.callback).toBeUndefined();
  expect(old.hint).toContain('不主动翻旧梗');
  expect(old.hint).not.toContain('稳得很');
  expect(read({ text, now: now + 8 * day })).toEqual({});
});
