import { expect, it, onTestFinished, vi } from 'vitest';
import { Context, normalizeProactiveConfig, type ScopeKey, type UnifiedMessageEvent } from '../../src/contracts.ts';
import { sanitizeProactiveConfig } from '../../src/engine/proactive/config.ts';
import { personalMemoryOwner } from '../../src/engine/personal-memory-owner.ts';
import { impulseFromEvent } from '../../src/engine/scope.ts';
import { excludedSpeakers, installSocialControl, isSocialControl, runSocialControl, socialEnabled } from '../../src/engine/social-control.ts';
import { createProactiveConfigStore } from '../../src/ledger/proactive-config.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { assertLedgerLayout, initLedgerSchema } from '../../src/ledger/schema.ts';
import { createConfigTargets } from '../../src/plugins/chat-config/targets.ts';
import { normalizeTelegramMessage } from '../../src/plugins/adapter-telegram/normalize.ts';
import * as storage from '../../src/plugins/storage-sqlite/index.ts';
import { createProactiveApi } from '../../src/studio/proactive-api.ts';
import { newGroupDefaults } from '../../src/shared/group-defaults.ts';
import { createLiveHarness, groupEvent } from './live-harness.ts';

const scopeKey = 'qq:group:100';
const now = Date.parse('2027-01-01T12:00:00Z');
const code = (text: string) => {
  const result = text.match(/确认相处 [A-F0-9]{8}/u)?.[0];
  expect(result, text).toBeTruthy();
  return result!;
};

async function setup(enabled = true) {
  const ctx = new Context();
  onTestFinished(() => ctx.root.fiber.dispose());
  await ctx.plugin(storage, { dbPath: ':memory:' });
  const db = ctx.storage.db;
  initLedgerSchema(db);
  ctx.provide('cognitive', createCognitiveLedger(db));
  const admins = new Set(['onebot:u1', 'onebot:u3']);
  ctx.provide('auth', { isAdmin: ({ platform, senderId }) => admins.has(`${platform}:${senderId}`) });
  const install = (active: boolean) => ctx.plugin({ name: 'social-test', apply(child: Context) { installSocialControl(child, active); } });
  const owner = await install(enabled);
  const store = createProactiveConfigStore(db);
  const api = createProactiveApi(db, ctx.cognitive.privacy, store);
  const path = '/api/cognitive/proactive';
  const read = async (key: ScopeKey = scopeKey) => {
    const result = await api.handle({ path, method: 'GET', query: { scopeKey: key } });
    expect(result.status).toBe(200);
    return result.body as { version: string; runtimeEnabled: boolean; config: unknown };
  };
  const write = (body: Record<string, unknown>) => api.handle({ path, method: 'PUT', body: { scopeKey, ...body } });
  const say = (text: string, extra: Partial<UnifiedMessageEvent> = {}, at = now) => {
    const event = groupEvent({ text, ...extra });
    return runSocialControl({ ctx, db, event, impulse: impulseFromEvent(event, at), now: at, signal: new AbortController().signal });
  };
  return { ctx, db, say, admins, install, owner, store, read, write };
}

it('recognizes whole direct requests only; participation has no default and never accepts guessed values', () => {
  expect(normalizeProactiveConfig({}).participation).toBeUndefined();
  expect(normalizeProactiveConfig({}, { participation: 'called' }).participation).toBe('called');
  for (const value of ['silent', 'auto', '', false, 1, {}, null]) expect(sanitizeProactiveConfig({ participation: value })).toHaveProperty('error');
  for (const line of ['栞汐，这个群平时安静一点。', '请恢复之前的聊天方式', '本群积极参与', '确认相处AB123456', '不要主动@我', '在本群别拿我开玩笑']) {
    expect(isSocialControl(line), line).toBe(true);
  }
  for (const line of ['让他安静一点', '这次我积极参与活动', '帮我把别的群改成叫我再说', '她说：不要主动跟我互动', '解释下确认相处 ABCD1234']) {
    expect(isSocialControl(line), line).toBe(false);
  }
  expect(isSocialControl('小舟[1]，请不要主动跟我互动', '小舟[1]')).toBe(true);
  expect(isSocialControl('小舟1，别拿我开玩笑', '小舟[1]')).toBe(false);
  expect(isSocialControl('小舟号，别拿我开玩笑', '小舟')).toBe(false);
  expect(isSocialControl('栞汐，别拿我开玩笑', '小舟')).toBe(false);
  expect(isSocialControl('确认相处 ABCD1234', '确认相处')).toBe(true);
});

it.each([
  ['natural', '按人格自然参与', 4, 20, 5],
  ['lively', '积极参与', 8, 40, 2],
] as const)('uses the same protected initial %s limits in chat and Studio without granting permission', async (mode, text, hourlyQuota, dailyQuota, cooldownMinutes) => {
  const { read, write, say, store } = await setup();
  const other = 'qq:group:200';
  const preview = say(text);
  expect(preview).toContain(`每小时最多 ${hourlyQuota} 次`);
  expect(preview).toContain('23:00–08:00');
  expect(store.get(scopeKey).stored).toBeNull();
  expect(say(code(preview))).toContain('已将本群');
  const expected = { hourlyQuota, dailyQuota, cooldownMinutes, participation: mode, enabled: false, allowedScopes: [],
    hush: { enabled: true, windowSec: 180, cooldownMinutes: 180 }, rhythm: { enabled: true, minPauseSec: 60, busyMsgsPerMin: 6 },
    quietHours: { start: '23:00', end: '08:00' }, actions: { allowMeme: false, allowReact: false }, judge: { enabled: false } };
  expect(store.get(scopeKey).stored).toMatchObject(expected);
  const response = await write({ config: { participation: mode }, version: (await read(other)).version, scopeKey: other, confirmParticipation: true });
  expect(response.status).toBe(200);
  expect(store.get(other).stored).toEqual(store.get(scopeKey).stored);
  expect(newGroupDefaults('called')).toBeUndefined();
  expect(newGroupDefaults(undefined)).toBeUndefined();
});

it('preserves explicit choices on initial save, sparse changes, chat adjustments, and a return to timed mode', async () => {
  const { read, write, say, store } = await setup();
  const custom = { dailyQuota: 0, hourlyQuota: 1, cooldownMinutes: 60, timezone: 'UTC',
    quietHours: { start: '20:00', end: '09:00' }, suppressedUntil: now + 10_000,
    hush: { enabled: false, keywords: ['请暂停'] }, rhythm: { enabled: true, busyAction: 'silent' } };
  const save = async (config: Record<string, unknown>, extra = {}) => write({ version: (await read()).version, confirmParticipation: true, config, ...extra });
  expect((await save({ participation: 'natural', ...custom })).status).toBe(200);
  expect(store.get(scopeKey).stored).toMatchObject(custom);
  expect((await save({ participation: 'lively' })).status).toBe(200);
  expect(store.get(scopeKey).stored).toMatchObject({ ...custom, participation: 'lively' });
  const proposal = say('按人格自然参与');
  expect(proposal).toContain('保留原来的频率');
  expect(say(code(proposal))).toContain('已将本群');
  expect(store.get(scopeKey).stored).toMatchObject({ ...custom, participation: 'natural' });
  expect((await save({ participation: 'lively', timezone: 'UTC' }, { resetTimezone: true })).status).toBe(400);
  expect((await save({ enabled: false })).status).toBe(200);
  expect(store.get(scopeKey).stored).toMatchObject(custom);
  expect(store.get(scopeKey).stored?.participation).toBeUndefined();
  expect((await save({ participation: 'natural' }, { resetTimezone: true })).status).toBe(200);
  expect(store.get(scopeKey).stored?.timezone).toBeUndefined();
});

it('does not infer a new participation style when reading partial, timed or private config', async () => {
  const { db, write, read, store } = await setup();
  const partial = JSON.stringify({ participation: 'natural', hourlyQuota: 1 });
  db.prepare('INSERT INTO proactive_config VALUES(?,?,?)').run(scopeKey, partial, now);
  expect((await read()).config).toMatchObject({ hourlyQuota: 1, dailyQuota: 12, cooldownMinutes: 30, rhythm: { enabled: false } });
  expect(store.get(scopeKey).version?.config_json).toBe(partial);
  for (const key of ['qq:group:200', 'qq:private:u2'] as const) {
    expect((await write({ scopeKey: key, config: { enabled: false } })).status).toBe(200);
    expect((await read(key)).config).toEqual(normalizeProactiveConfig({}));
  }
});

it('reports live cooldown from active sends, not ordinary replies, emoji reactions or reminders’ silence windows', async () => {
  const { db, write, read } = await setup();
  const at = Date.now();
  expect((await write({ version: (await read()).version, confirmParticipation: true,
    config: { enabled: true, allowedScopes: [scopeKey], participation: 'natural' } })).status).toBe(200);
  const record = db.prepare(`INSERT INTO proactive_feedback(impulse_id,scope_key,status,action_tier,delivered_at)
    VALUES(?,?,'sent',?,?)`);
  record.run('chime', scopeKey, 'short_text', at - 60_000);
  record.run('emoji', scopeKey, 'react', at);
  record.run('other', 'qq:group:200', 'short_text', at);
  db.prepare(`INSERT INTO atoms(id,scope_key,kind,visibility,author_id,content,created_at) VALUES(?,?,'utterance','group_shared',?,?,?)`)
    .run('input', scopeKey, 'u1', '刚说过话', at);
  db.prepare(`INSERT INTO atoms(id,scope_key,kind,visibility,content,meta,created_at) VALUES(?,?,'utterance','group_shared',?,?,?)`)
    .run('reply', scopeKey, '普通回复', '{"source":"reply.send"}', at);
  expect(await read()).toMatchObject({ telemetry: { nextAllowedAt: at + 4 * 60_000, lastBotAt: at, lastHumanAt: at, sentLast24h: 1, reactSentLast24h: 1 } });
});

it('binds admin confirmation to sender, group, platform, thread and live admin status; no implicit scope or feature grant', async () => {
  const { db, say, admins, store } = await setup(false);
  expect(socialEnabled(db)).toBe(false);
  expect(say('查看本群相处方式', { senderId: 'u2', senderRole: 'owner' })).toContain('只有 Bot 管理员');
  expect(say('本群积极参与', { senderId: 'u2', senderRole: 'admin' })).toContain('只有 Bot 管理员');
  const proposed = say('按人格自然参与');
  expect(proposed).toContain('主动总开关未开');
  const request = code(proposed);
  expect(store.get(scopeKey).stored).toBeNull();
  for (const override of [{ groupId: '200', sessionId: 'group:200' }, { threadId: '7' }, { senderId: 'u3' },
    { platform: 'telegram', sessionId: 'telegram:group:100' }]) expect(say(request, override)).toContain('失效');
  admins.clear();
  expect(say(request)).toContain('只有 Bot 管理员');
  admins.add('onebot:u1');
  expect(say(request)).toContain('失效');
  expect(say(code(say('按人格自然参与')))).toContain('已将本群');
  expect(store.get(scopeKey).stored).toMatchObject({ participation: 'natural', enabled: false, allowedScopes: [], actions: { allowMeme: false, allowReact: false } });
  expect(say('查看本群相处方式')).toContain('按人格自然参与');
  expect(say(code(say('恢复之前的聊天方式')))).toContain('原有定时策略');
  expect(store.get(scopeKey).stored?.participation).toBeUndefined();
  expect(store.get('qq:group:200').stored).toBeNull();
  expect(socialEnabled(db)).toBe(false);
});

it('refuses non-human, spoofed, indirect, forwarded and non-text commands even by an administrator', async () => {
  const { db, store, say } = await setup();
  const denied: Partial<UnifiedMessageEvent>[] = [
    { chatType: 'private', sessionId: 'private:u1', groupId: undefined }, { sessionId: 'group:200' }, { scopeKey: 'qq:group:200' },
    { synthetic: true }, { humanInput: true }, { platform: 'webchat' }, { callerId: 'cron' }, { skipMemory: true }, { isAtBot: false },
    { senderId: '' }, { senderId: 'unknown' }, { botUid: 'u1' }, { observeOnly: true }, { mentionsAll: true }, { isReplyToBot: true }, { replyToId: 'q' },
    { quoted: { text: '测试' } }, { forwardIds: ['f'] }, { images: [{ url: 'https://example.org' }] },
    { botUid: '7', segments: [{ type: 'at', data: { qq: '8' } }] }, { segments: [{ type: 'file', data: {} }] },
  ];
  for (const override of denied) {
    expect(say('本群积极参与', override)).toContain('请由本人');
    expect(say('别拿我开玩笑', override)).toContain('请由本人');
  }
  expect(excludedSpeakers(db, scopeKey)).toEqual([]);
  expect(store.get(scopeKey).stored).toBeNull();
  const mention = { botUid: '7', segments: [{ type: 'at', data: { qq: '7' } }, { type: 'text', data: { text: '本群积极参与' } }] };
  expect(say(code(say('本群积极参与', mention)))).toContain('已将本群');
});

it('drops consumed, cancelled, expired, conflicting and unloaded requests without overwriting policy changes', async () => {
  const { store, say, db, owner, install } = await setup();
  store.set(scopeKey, normalizeProactiveConfig({ enabled: true, allowedScopes: [scopeKey], cooldownMinutes: 25, suppressedUntil: now + 100 }));
  const expired = code(say('这个群安静一点'));
  expect(say(expired, {}, now + 120_000)).toContain('失效');
  const old = code(say('这个群安静一点'));
  expect(say('取消相处确认')).toContain('已取消');
  expect(say(old)).toContain('失效');
  const conflicting = code(say('按人格自然参与'));
  store.set(scopeKey, { ...store.get(scopeKey).effective, hourlyQuota: 1 });
  expect(say(conflicting)).toContain('失效');
  expect(store.get(scopeKey).stored?.participation).toBeUndefined();
  const ok = code(say('本群积极参与'));
  expect(say(ok)).toContain('已将本群');
  expect(say(ok)).toContain('失效');
  expect(store.get(scopeKey).stored).toMatchObject({ participation: 'lively', enabled: true, allowedScopes: [scopeKey],
    cooldownMinutes: 25, suppressedUntil: now + 100, hourlyQuota: 1 });
  store.set(scopeKey, { ...store.get(scopeKey).effective, enabled: false });
  expect(say('恢复之前的聊天方式')).toContain('没有可恢复');
  const pending = code(say('按人格自然参与'));
  await owner.dispose();
  expect(socialEnabled(db)).toBe(false);
  expect(say(pending)).toContain('未启用');
  await install(true);
  expect(say(pending)).toContain('失效');
});

it('refuses a relayed group confirmation and a forwarded private memory request from otherwise valid Telegram users', async () => {
  const { db, ctx, admins, say, store } = await setup();
  admins.add('telegram:11');
  const message = (text: string, direct: boolean, forwarded: boolean) => normalizeTelegramMessage({
    botUsername: 'KenshioBot', botId: '42', reply: async () => {}, raw: {
      from: { id: 11, first_name: 'Tao' }, chat: direct ? { type: 'private', id: 11 } : { type: 'group', id: -15 },
      text: direct ? text : `@KenshioBot ${text}`, message_id: 2, ...(forwarded ? { forward_origin: { type: 'user' } } : {}),
    },
  })!.event;
  const change = message('按人格自然参与', false, false);
  const token = code(say(change.text, change));
  expect(say(token, message(token, false, true))).toContain('请由本人');
  expect(store.get('telegram:group:-15').stored).toBeNull();
  expect(say(token, message(token, false, false))).toContain('已将本群');
  const owner = (event: UnifiedMessageEvent) => personalMemoryOwner({ db, cognitive: ctx.cognitive, event,
    impulse: impulseFromEvent(event, now), personaContext: { personaId: 'main', memoryMode: 'shared' }, now, signal: new AbortController().signal });
  expect(owner(message('记住，我喜欢红茶', true, false))).toBe('11');
  expect(owner(message('记住，我喜欢红茶', true, true))).toBeUndefined();
});

it('lets only the speaker restrict immediately and confirm restoration; restrictions outlive the runtime and corrupt policies', async () => {
  const { db, say, owner, install } = await setup(false);
  const member = { senderId: 'u2' };
  db.prepare('INSERT INTO proactive_config VALUES (?,?,?)').run(scopeKey, '{', now);
  expect(say('不要主动跟我互动', member)).toContain('已在本群停止');
  expect(excludedSpeakers(db, scopeKey)).toEqual(['u2']);
  expect(excludedSpeakers(db, 'qq:group:200')).toEqual([]);
  expect(excludedSpeakers(db, 'qq-alt:group:100')).toEqual([]);
  const restore = code(say('恢复和我互动', member));
  expect(say(restore)).toContain('失效');
  expect(say('别拿我开玩笑', { ...member, threadId: '2' })).toContain('已在本群停止');
  expect(say(restore, member)).toContain('失效');
  await owner.dispose();
  expect(() => excludedSpeakers(db, scopeKey)).toThrow();
  await install(true);
  expect(assertLedgerLayout(db)).toBe('current');
  expect(excludedSpeakers(db, scopeKey)).toEqual(['u2']);
  expect(say(code(say('恢复和我互动', member)), member)).toContain('已解除');
  expect(excludedSpeakers(db, scopeKey)).toEqual([]);
  expect(() => excludedSpeakers(db, 'qq:private:100')).toThrow();
  db.exec('DROP TABLE social_member_boundaries');
  expect(() => excludedSpeakers(db, scopeKey)).toThrow();
  expect(say('别拿我开玩笑', member)).toContain('无法核实');
});

it('requires a scope-bound version and confirmation for changes, including stale Studio edits after chat', async () => {
  const { db, say, read, write, store } = await setup();
  const initial = await read();
  expect(initial).toMatchObject({ config: null, runtimeEnabled: true, version: expect.any(String) });
  const config = { participation: 'natural' };
  const version = initial.version;
  const confirmed = { confirmParticipation: true };
  expect((await write({ config, ...confirmed })).status).toBe(409);
  expect((await write({ config, version })).status).toBe(400);
  expect((await write({ config, version, scopeKey: 'qq:group:200', ...confirmed })).status).toBe(409);
  expect((await write({ config, version, scopeKey: 'qq:private:u1', ...confirmed })).status).toBe(400);
  expect((await write({ config, version, ...confirmed })).status).toBe(200);
  expect(store.get(scopeKey).stored).toMatchObject({ ...config, enabled: false, allowedScopes: [] });
  const current = await read();
  const active = { ...config, enabled: true, allowedScopes: [scopeKey] };
  expect((await write({ config: active, version: current.version })).status).toBe(400);
  expect((await write({ config: active, version: current.version, ...confirmed })).status).toBe(200);
  const fresh = await read();
  expect(say(code(say('这个群安静一点')))).toContain('叫我再说');
  expect((await write({ config: active, version: fresh.version, ...confirmed })).status).toBe(409);
  expect((await write({ config: { enabled: false } })).status).toBe(409);
  expect((await write({ config: { enabled: false }, version: (await read()).version })).status).toBe(400);
  expect(store.get(scopeKey).stored?.participation).toBe('called');
  expect(socialEnabled(db)).toBe(true);
});

it('rejects model-proposed participation grants, preserves explicit modes on unrelated edits and cannot overwrite later changes', async () => {
  const { ctx, db, store, say } = await setup();
  const target = () => createConfigTargets(ctx)({ target: 'proactive', scopeKey }, groupEvent());
  store.set(scopeKey, normalizeProactiveConfig({ timezone: 'UTC' }));
  expect(() => target().propose({ participation: 'lively' })).toThrow('单独确认');
  expect(say(code(say('本群积极参与')))).toContain('已将本群');
  expect(() => target().propose({ allowedScopes: [scopeKey], enabled: true })).toThrow('单独确认');
  expect(target().propose({ hourlyQuota: 1 }).apply()).toMatchObject({ applied: true });
  expect(store.get(scopeKey).stored).toMatchObject({ hourlyQuota: 1, participation: 'lively' });
  const before = target().propose({ cooldownMinutes: 15 });
  say(code(say('这个群安静一点')));
  expect(before.apply()).toMatchObject({ applied: false });
  expect(db.prepare('SELECT COUNT(*) FROM atoms').pluck().get()).toBe(0);
});

it('keeps addressed group changes and confirmation codes local through the real runner, including a mandatory prefix', async () => {
  const h = await createLiveHarness({ admins: ['u1'], runnerConfig: { wakePrefixes: ['!'], chatWakePrefix: 'chat' } });
  onTestFinished(() => h.close());
  installSocialControl(h.ctx, false);
  const store = createProactiveConfigStore(h.db);
  const observed = vi.fn();
  h.ctx.on('bot/message-observe', observed);
  h.ctx.on('turn/observed', observed);
  const ask = async (text: string, extra: Partial<UnifiedMessageEvent> = {}) => {
    const count = h.delivered.length;
    await h.send(groupEvent({ text: `@Bot !chat ${text}`, ...extra }));
    expect(h.delivered).toHaveLength(count + 1);
    const message = h.delivered.at(-1)!.content;
    return typeof message === 'string' ? message : message.text ?? '';
  };
  const token = code(await ask('按人格自然参与'));
  expect(store.get(scopeKey).stored).toBeNull();
  expect(await ask(token, { senderId: 'u2' })).toContain('失效');
  expect(await ask(token)).toContain('已将本群');
  expect(store.get(scopeKey).stored).toMatchObject({ participation: 'natural', enabled: false, allowedScopes: [] });
  const remove = h.ctx.pipeline.registerTurnRule({ id: 'deny-participation', resolve: () => ({ halt: 'deny' }) });
  await h.send(groupEvent({ text: '@Bot !chat 本群积极参与' }));
  remove();
  expect(h.delivered).toHaveLength(3);
  expect(await ask('别拿我开玩笑', { senderId: 'u2' })).toContain('已在本群停止');
  expect(excludedSpeakers(h.db, scopeKey)).toEqual(['u2']);
  expect(observed).not.toHaveBeenCalled();
  expect(h.llm.calls).toHaveLength(0);
  expect(h.db.prepare('SELECT COUNT(*) FROM atoms').pluck().get()).toBe(0);
  expect(JSON.stringify(h.db.prepare('SELECT * FROM turn_traces').all())).not.toContain(token.slice(-8));
  expect(h.db.prepare('SELECT COUNT(*) FROM effect_outbox WHERE reply_snapshot IS NOT NULL').pluck().get()).toBe(0);
});

it('accepts a bound persona salutation after a genuine @ without treating it as an alias or admin grant', async () => {
  const h = await createLiveHarness({ admins: ['u1'], runnerConfig: { wakeWords: ['小灯'] } });
  onTestFinished(() => h.close());
  installSocialControl(h.ctx, false);
  const people = h.ctx.cognitive.personas;
  for (const [id, name] of [['global', '小星'], ['robot', '小月'], ['room', '小舟']] as const) people.create({ id, name, body: name });
  people.setDefault('global');
  people.bindSession('bot:qq', 'robot');
  people.bindSession(scopeKey, 'room');
  const store = createProactiveConfigStore(h.db);
  const send = async (text: string, extra: Partial<UnifiedMessageEvent> = {}) => {
    await h.send(groupEvent({ text, ...extra }));
    const message = h.delivered.at(-1)?.content;
    return typeof message === 'string' ? message : message?.text ?? '';
  };
  expect(await send('@Bot 小舟，麻烦你不要主动跟我互动', { senderId: 'u2' })).toContain('已在本群停止');
  expect(excludedSpeakers(h.db, scopeKey)).toEqual(['u2']);
  expect(await send('小舟，本群积极参与', { senderId: 'u2', senderRole: 'owner' })).toContain('只有 Bot 管理员');
  const token = code(await send('@Bot 小舟，本群积极参与'));
  await send(`小舟，${token}`, { isAtBot: false });
  expect(store.get(scopeKey).stored).toBeNull();
  expect(await send(`小舟：${token}`)).toContain('已将本群');
  people.unbindSession(scopeKey, 'room');
  expect(await send('小月，查看本群相处方式')).toContain('本群相处方式：积极参与');
  people.unbindSession('bot:qq', 'robot');
  expect(await send('小星，查看本群相处方式')).toContain('本群相处方式：积极参与');
  expect(h.llm.calls).toHaveLength(0);
  expect(h.db.prepare('SELECT COUNT(*) FROM atoms').pluck().get()).toBe(0);
  expect(JSON.stringify(h.db.prepare('SELECT * FROM turn_traces').all())).not.toContain(token.slice(-8));
});

it.each(['prefix', 'binding', 'relaxed', 'rule'])('retains group-control isolation but refuses stale instructions after queued %s changes', async change => {
  let chatWakePrefix = 'chat';
  const h = await createLiveHarness({ admins: ['u1'], runnerGetConfig: () => ({ wakePrefixes: ['!'], chatWakePrefix }) });
  onTestFinished(() => h.close());
  installSocialControl(h.ctx, false);
  const people = h.ctx.cognitive.personas;
  people.create({ id: 'boat', name: '小舟', body: '小舟' });
  people.bindSession(scopeKey, 'boat');
  const observe = vi.fn();
  h.ctx.on('bot/message-observe', observe);
  h.ctx.on('turn/observed', observe);
  const text = change === 'relaxed' ? '@Bot 小舟，不要主动跟我互动' : '@Bot !chat 小舟，不要主动跟我互动';
  if (change === 'rule') h.ctx.pipeline.registerTurnRule({ id: 'change-prefix', resolve: () => {
    chatWakePrefix = 'new';
    return {};
  } });
  await h.runner.submit(groupEvent({ text }), undefined, undefined, () => {
    if (change === 'prefix' || change === 'relaxed') chatWakePrefix = '';
    if (change === 'binding') people.update('boat', { name: '小月' });
  });
  expect(excludedSpeakers(h.db, scopeKey)).toEqual([]);
  expect(h.delivered).toHaveLength(1);
  expect(h.delivered[0]?.content).toMatchObject({ text: expect.stringContaining('原群直接 @我') });
  expect(observe).not.toHaveBeenCalled();
  expect(h.llm.calls).toHaveLength(0);
  expect(h.db.prepare('SELECT COUNT(*) FROM atoms').pluck().get()).toBe(0);
  expect(JSON.stringify(h.db.prepare('SELECT * FROM turn_traces').all())).not.toContain('不要主动跟我互动');
});

it('consumes registered forwarded slash commands before tools and ordinary chat without swallowing unrelated forwards', async () => {
  const h = await createLiveHarness({ admins: [{ platform: 'telegram', uid: '11' }] });
  onTestFinished(() => h.close());
  const execute = vi.fn(async () => 'done');
  h.ctx.pipeline.registerTool({ name: 'internal_check', slashCommand: 'checkmode', adminOnly: true, slashOnly: true,
    description: 'test only', scope: 'all', parameters: {}, execute });
  const normalize = (text: string, forwarded = true) => normalizeTelegramMessage({ botUsername: 'KenshioBot', botId: '42', reply: async () => {},
    raw: { text, message_id: 3, chat: { type: 'private', id: 11 }, from: { id: 11 }, ...(forwarded ? { forward_origin: { type: 'user' } } : {}) },
  })!.event;
  expect(await h.ingress.submit(normalize('/checkmode@KenshioBot 参数'))).toEqual({ kind: 'handled' });
  expect(await h.ingress.submit(normalize('checkmode 参数'))).toEqual({ kind: 'handled' });
  expect(execute).not.toHaveBeenCalled();
  expect(h.llm.calls).toHaveLength(0);
  expect(h.db.prepare('SELECT COUNT(*) FROM atoms').pluck().get()).toBe(0);
  expect(await h.ctx.pipeline.handleControl(normalize('普通转发'))).toBe(false);
  expect(await h.ingress.submit(normalize('/checkmode', false))).toEqual({ kind: 'handled' });
  expect(execute).toHaveBeenCalledOnce();
});
