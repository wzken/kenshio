import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { UnifiedMessageEvent } from '../../src/contracts.ts';
import { linkedDialogHint } from '../../src/engine/linked-dialog.ts';
import { isDialogControl, runMemoryDialog } from '../../src/engine/memory-dialog.ts';
import { boundOrDefaultPersona, personaContextOf } from '../../src/engine/persona-resolve.ts';
import { impulseFromEvent } from '../../src/engine/scope.ts';
import { registerOwnedTaskReader, verifiedTaskProgress } from '../../src/engine/task-progress.ts';
import { createKernel } from '../../src/kernel.ts';
import { changeMemoryTopic } from '../../src/ledger/memory-consent.ts';
import { hasLink, insertLink, readLink, revokeLink } from '../../src/ledger/linked-dialog.ts';
import { defaultMemoryProfile } from '../../src/memory-profile.ts';
import { normalizeOneBotMessage } from '../../src/plugins/adapter-onebot/normalize.ts';
import { normalizeTelegramMessage } from '../../src/plugins/adapter-telegram/normalize.ts';
import { defaultRuntimeProfile } from '../../src/runtime-profile.ts';
import { createFakeLlm, groupEvent } from './live-harness.ts';

type Side = 'qq' | 'telegram';
let seq = 0;
async function message(side: Side, text: string, uid = side === 'qq' ? 123456 : 7654321) {
  if (side === 'qq') return normalizeOneBotMessage({ replyFn: async () => {}, selfId: '111', raw: {
    post_type: 'message', message_type: 'private', sub_type: 'friend', self_id: 111, user_id: uid,
    message_id: ++seq, message: text, sender: { user_id: uid },
  } });
  return normalizeTelegramMessage({ botId: '222', botUsername: 'test_bot', reply: async () => {}, raw: {
    message_id: ++seq, chat: { id: uid, type: 'private' }, from: { id: uid, is_bot: false }, text,
  } })!.event;
}

function directory() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-links-'));
  onTestFinished(() => {
    expect(fs.realpathSync(root)).toBe(root);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

async function boot(rootDir = directory(), readonly = false) {
  const dataDir = path.join(rootDir, 'data');
  const profile = defaultMemoryProfile(undefined, name => name === 'memory-system' ? { learningEnabled: false } : {});
  const ctx = await createKernel({ rootDir, safeMode: true, registerSignalHandlers: false, webuiListen: false,
    memoryProfile: readonly ? profile : profile.slice(0, 1),
    runtimeProfile: defaultRuntimeProfile({ dataDir, cacheMaxMb: () => 1, enableProactive: false,
      webuiConfig: { rootDir, dataDir, listen: false },
    }).filter(entry => entry.services.some(key => ['pluginManager', 'platform', 'governance', 'graph', 'media'].includes(key))),
  });
  onTestFinished(async () => { await ctx.root.fiber.dispose(); });
  const db = ctx.storage.db;
  const llm = createFakeLlm();
  vi.spyOn(ctx.llm, 'chat').mockImplementation(llm.service.chat);
  vi.spyOn(ctx.llm, 'resolveModelInfo').mockImplementation(llm.service.resolveModelInfo);
  vi.spyOn(ctx.llm, 'embedProfile').mockReturnValue(undefined);
  const delivered: string[] = [];
  const gate = { accountId: '111', ready: true, signal: new AbortController().signal };
  ctx.on('platform/delivery-gate', id => id === 'onebot' ? gate : undefined);
  const permits = vi.fn((uid: string, bot: string) => !!uid && bot === '222');
  ctx.provide('telegramAdapter', { permitsPrivateChat: permits });
  for (const id of ['onebot', 'telegram']) ctx.platform.registerAdapter({
    id, network: id === 'onebot' ? 'qq' : 'telegram', selfId: id === 'telegram' ? '222' : undefined,
    capabilities: { streaming: false, quote: false, forward: false, segmentedReply: false, richSegments: false, actions: [] },
    async send(_target, content) { delivered.push(content.text ?? ''); },
  });
  ctx.governance.updateConfig({ strangerMaxRepliesPerDay: 0, defaultRateLimitPerMin: 0 });
  ctx.pipeline.updateConfig?.({ debounceMs: 0 });
  const time = { now: Date.now() };
  const input = (event: UnifiedMessageEvent) => {
    const impulse = impulseFromEvent(event, time.now);
    const persona = boundOrDefaultPersona(ctx.cognitive.personas, impulse.scopeKey)!;
    return { db, cognitive: ctx.cognitive, event, impulse, personaContext: personaContextOf(persona),
      signal: new AbortController().signal, now: time.now };
  };
  const say = async (side: Side, text: string) => (await runMemoryDialog(input(await message(side, text))))!;
  const hint = async (side: Side) => linkedDialogHint(input(await message(side, '继续之前的任务')));
  const send = async (side: Side, text: string) => {
    const count = delivered.length;
    await ctx.ingress.submit(await message(side, text));
    expect(delivered).toHaveLength(count + 1);
    return delivered.at(-1)!;
  };
  return { ctx, db, input, say, send, hint, gate, permits, llm, time };
}

function next(text: string) {
  const action = /(?:配对|核对|确认)关联 KS-L[1-4]-[0-9A-F]{32}/u.exec(text)?.[0];
  expect(action, 'expected a local challenge').toBeDefined();
  return action!;
}

async function pending(say: (side: Side, text: string) => Promise<string>, command = '发起关联 称呼 晴子', source: Side = 'qq') {
  const target = source === 'qq' ? 'telegram' : 'qq';
  const start = next(await say(source, command));
  const second = await say(target, start);
  expect(second).not.toMatch(/晴子|123456|7654321|job-17|执行中/u);
  const third = next(await say(target, next(second)));
  return next(await say(source, third));
}

it('isolates controls in actual turns with only conversation-core; restores only confirmed grants, never codes', async () => {
  const root = directory();
  const h = await boot(root);
  expect(h.ctx.cognitive.longTermMode).toBe('off');
  const final = await pending(h.send);
  expect(await h.hint('telegram')).toBeUndefined();
  expect(await h.send('qq', final)).toContain('已关联');
  const grant = readLink(h.db, 'qq:private:123456', '111')!;
  expect(grant).toMatchObject({ source: 'qq', kind: 'name', selection: '晴子' });
  expect(() => insertLink(h.db, grant)).toThrow(/transaction/);
  expect(() => h.db.transaction(() => insertLink(h.db, { ...grant, selection: '不应替换' })).immediate()).toThrow();
  revokeLink(h.db, grant.qq.scope, '222');
  expect(readLink(h.db, grant.telegram.scope, '111')).toBeUndefined();
  expect(readLink(h.db, grant.telegram.scope, '222')).toEqual(grant);
  expect(await h.send('qq', final)).toContain('未完成');
  h.time.now = Date.now();
  expect(await h.hint('qq')).toBeUndefined();
  expect(await h.hint('telegram')).toContain('晴子');
  const misplaced = `转来的码：${final}`;
  await h.ctx.ingress.submit(groupEvent({ text: misplaced }));
  expect(h.llm.calls).toHaveLength(0);
  expect(h.db.prepare('SELECT count(*) FROM atoms').pluck().get()).toBe(0);
  expect(h.db.serialize().includes('KS-L')).toBe(false);
  await h.send('telegram', '你好，请继续刚才的事情');
  expect(JSON.stringify(h.llm.calls)).toContain('晴子');
  expect(JSON.stringify(h.llm.calls)).not.toMatch(/KS-L|123456|发起关联/u);
  const abandoned = next((await runMemoryDialog(h.input(await message('qq', '发起关联 称呼 云雀', 431234))))!);
  await h.ctx.root.fiber.dispose();
  const restored = await boot(root, true);
  expect(restored.ctx.cognitive.longTermMode).toBe('readonly');
  expect(await restored.hint('telegram')).toContain('晴子');
  expect(await runMemoryDialog(restored.input(await message('telegram', abandoned, 876543)))).toContain('未完成');
  expect(await restored.say('telegram', '撤销关联')).toContain('已撤销');
  expect(hasLink(restored.db, grant.qq.scope)).toBe(false);
  expect(await restored.hint('telegram')).toBeUndefined();
  expect(await restored.say('qq', final)).toContain('未完成');
}, 30_000);

it('rechecks both endpoints before dispatch when the sender revokes during generation', async () => {
  const h = await boot();
  const final = await pending(h.say);
  expect(await h.say('qq', final)).toContain('已关联');
  const revoke = await message('qq', '撤销关联');
  const speak = vi.spyOn(h.ctx.platform, 'deliver');
  const model = vi.spyOn(h.ctx.llm, 'chat').mockImplementationOnce(async request => {
    expect(JSON.stringify(request.messages)).toContain('晴子');
    expect(await runMemoryDialog(h.input(revoke))).toContain('撤销');
    return { text: '晴子，你好' };
  });
  await h.ctx.ingress.submit(await message('telegram', '在吗'));
  expect(model).toHaveBeenCalledOnce();
  expect(speak).not.toHaveBeenCalled();
  expect(await h.hint('telegram')).toBeUndefined();
  expect(await h.send('telegram', '刚才没收到，请继续')).toBe('收到啦');
  expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).not.toContain('晴子');
});

it('binds every stage to its side, blocks replays, duplicate grants, stale codes, wrong authors and cancellation', async () => {
  const h = await boot();
  const first = next(await h.say('qq', '发起关联 称呼 晴子'));
  expect(await h.say('qq', first)).toContain('未完成');
  const second = next(await h.say('telegram', first));
  expect(await h.say('telegram', first)).toContain('未完成');
  expect(await runMemoryDialog(h.input(await message('telegram', second, 876543)))).toContain('未完成');
  const third = next(await h.say('telegram', second));
  expect(await h.say('telegram', third)).toContain('未完成');
  const final = next(await h.say('qq', third));
  expect(await h.say('telegram', final)).toContain('未完成');
  expect(await h.say('telegram', '撤销关联')).toContain('已撤销');
  expect(await h.say('qq', final)).toContain('未完成');
  h.time.now += 60_000;
  const expired = await pending(h.say);
  h.time.now += 300_000;
  expect(await h.say('qq', expired)).toContain('未完成');
  expect(await h.say('qq', await pending(h.say))).toContain('已关联');
  expect(await h.say('telegram', '发起关联 称呼 小云')).toContain('先');
  expect(await h.hint('telegram')).toContain('晴子');
  expect(await h.say('qq', '撤销关联')).toContain('已撤销');
  expect(await h.hint('telegram')).toBeUndefined();
});

it('refuses forged origins, media, custom instances, friendless QQ, quotes, synthetic and forwarded messages', async () => {
  const h = await boot();
  const start = next(await h.say('qq', '发起关联 称呼 晴子'));
  const original = await message('telegram', start);
  for (const patch of [{ synthetic: true, humanInput: true as const }, { forwarded: true }, { chatType: 'group' as const },
    { quoted: { text: start } }, { botUid: '9876' }, { botUid: undefined }, { senderId: '123' }, { skipMemory: true },
    { images: [{ url: 'unused' }] }, { threadId: '3' }, { platform: 'tg' },
    { platform: 'telegram-alt', scopeKey: 'telegram-alt:private:7654321' as const, sessionId: 'telegram-alt:private:7654321' }]) {
    expect(await runMemoryDialog(h.input({ ...original, ...patch }))).toContain('未完成');
  }
  const bad = await message('qq', '撤销关联');
  bad.raw = { ...bad.raw as object, sub_type: 'group_temp' };
  expect(await runMemoryDialog(h.input(bad))).toContain('未完成');
  expect(next(await h.say('telegram', start))).toMatch(/^确认关联/u);
  expect(isDialogControl(impulseFromEvent(groupEvent({ text: `注意 ${start.replaceAll('-', ' - ')} !` })))).toBe(true);
});

it('keeps pasted, quoted, forwarded and broadcast tokens out of the model, turn events, outbox and ledger', async () => {
  const h = await boot();
  const observed = vi.fn();
  h.ctx.on('turn/started', observed);
  h.ctx.on('turn/completed', observed);
  h.ctx.on('bot/message-observe', observed);
  const command = next(await h.say('qq', '发起关联 称呼 晴子'));
  const token = command.split(' ')[1]!;
  const resolve = vi.spyOn(h.ctx.platform, 'resolveReplyMessage').mockResolvedValue({ messageId: '777', text: command });
  const forward = vi.spyOn(h.ctx.platform, 'resolveForwardMessage').mockResolvedValue([{ text: token }]);
  const submit = (event: UnifiedMessageEvent) => h.ctx.ingress.submit(event);
  await submit(groupEvent({ text: `@Bot /stop ${token}`, mentionsAll: true }));
  await submit(groupEvent({ text: token.toLowerCase(), isAtBot: false }));
  await submit({ ...await message('telegram', '刚才说了什么'), quoted: { messageId: '777', text: command } });
  await submit({ ...await message('telegram', command), forwarded: true });
  await submit({ ...await message('qq', '帮我复述引用'), replyToId: '777', quoted: { messageId: '777' } });
  await submit({ ...await message('qq', '帮我复述转发'), forwardIds: ['file-id'] });
  expect(resolve).toHaveBeenCalled();
  expect(forward).toHaveBeenCalled();
  expect(/KS-L/iu.test(JSON.stringify(observed.mock.calls))).toBe(false);
  expect(h.db.serialize().includes(token)).toBe(false);
  expect(h.db.serialize().includes(token.toLowerCase())).toBe(false);
  expect(h.llm.calls).toHaveLength(0);
  expect(next(await h.say('telegram', command))).toMatch(/^确认关联/u);
}, 30_000);

it('limits guessing and admits just one claimant; a policy change or cancellation cannot commit a stale grant', async () => {
  const h = await boot();
  const first = next(await h.say('qq', '发起关联 称呼 晴子'));
  const wrong = `配对关联 KS-L1-${'0'.repeat(32)}`;
  const denied = await h.say('telegram', wrong);
  for (let i = 1; i < 10; i++) expect(await h.say('telegram', wrong)).toBe(denied);
  expect(await h.say('telegram', first)).toBe(denied);
  h.time.now += 60_000;
  const claim = await Promise.all([h.say('telegram', first), h.say('telegram', first)]);
  expect(claim.filter(answer => answer.includes('确认关联'))).toHaveLength(1);
  const third = next(await h.say('telegram', next(claim.find(answer => answer.includes('确认关联'))!)));
  const final = next(await h.say('qq', third));
  const input = h.input(await message('qq', final));
  await expect(runMemoryDialog({ ...input, signal: AbortSignal.abort() })).rejects.toThrow();
  expect(await h.hint('telegram')).toBeUndefined();
  h.ctx.governance.updateConfig({ idBlacklist: ['telegram:private:7654321'] });
  expect(await h.say('qq', final)).toBe(denied);
  h.ctx.governance.updateConfig({});
  expect(await h.say('qq', final)).toBe(denied);
  expect(await h.hint('telegram')).toBeUndefined();
});

it('checks both live bot accounts, adapter allow-list, governance, persona and topic restrictions before each use', async () => {
  const h = await boot();
  expect(await h.say('qq', await pending(h.say))).toContain('已关联');
  h.gate.ready = false;
  expect(await h.hint('telegram')).toBeUndefined();
  h.gate.ready = true;
  h.gate.accountId = '333';
  expect(await h.hint('telegram')).toBeUndefined();
  h.gate.accountId = '111';
  h.permits.mockReturnValue(false);
  expect(await h.hint('telegram')).toBeUndefined();
  h.permits.mockReturnValue(true);
  h.ctx.governance.updateConfig({ idWhitelist: ['telegram:private:7654321'] });
  expect(await h.hint('telegram')).toBeUndefined();
  h.ctx.governance.updateConfig({ idBlacklist: ['onebot:private:123456'] });
  expect(await h.hint('telegram')).toBeUndefined();
  h.ctx.governance.updateConfig({});
  expect(await h.hint('telegram')).toContain('晴子');
  const key = 'qq:private:123456';
  h.db.transaction(() => changeMemoryTopic(h.db, key, '称呼', true, h.time.now)).immediate();
  expect(await h.hint('telegram')).toBeUndefined();
  const { personas } = h.ctx.cognitive;
  personas.create({ id: 'private', name: '独立', body: '独立人格', memoryMode: 'persona' });
  personas.bindSession(key, 'private');
  expect(await h.say('qq', '发起关联 称呼 新名')).toContain('未完成');
  expect(await h.say('qq', '撤销关联')).toContain('已撤销');
  expect(await h.say('telegram', '查看关联')).toContain('没有');
});

it('shares one verified task snapshot in reverse, never its id, and stops on progress, permission or owner changes', async () => {
  const h = await boot();
  let status = 'running';
  const read = vi.fn((query: { taskId: string; senderId: string; scopeKey: string; accountId: string }) => {
    if (query.taskId !== 'job-17' || query.senderId !== '7654321' || query.scopeKey !== 'telegram:private:7654321'
      || query.accountId !== '222') return;
    return { status, delivery: 'pending', extra: 'SECRET_RESULT' };
  });
  expect(() => registerOwnedTaskReader(h.ctx, read)).toThrow(/后台委托/);
  await h.ctx.plugin({ name: 'ext-subagent', apply(ctx) { registerOwnedTaskReader(ctx, read); } });
  const query = { scopeKey: 'telegram:private:7654321', senderId: '7654321', taskId: 'job-17',
    personaId: h.ctx.cognitive.personas.getDefault()!.id, now: h.time.now };
  for (const patch of [{ scopeKey: 'telegram:group:7654321' }, { senderId: '876543' }, { taskId: '../job-17' },
    { personaId: 'another' }, { scopeKey: 'telegram-extra:private:7654321' }]) {
    expect(verifiedTaskProgress(h.db, { ...query, ...patch })).toBeUndefined();
  }
  expect(read).not.toHaveBeenCalled();
  expect(verifiedTaskProgress(h.db, query)).toBe('后台任务：执行中');
  expect(await runMemoryDialog(h.input(await message('telegram', '发起关联 任务 job-17', 876543)))).toContain('未完成');
  expect(await h.say('telegram', '发起关联 任务 job-99')).toContain('未完成');
  const stale = await pending(h.say, '发起关联 任务 job-17', 'telegram');
  status = 'completed';
  expect(await h.say('telegram', stale)).toContain('未完成');
  h.time.now += 60_000;
  const latest = await pending(h.say, '发起关联 任务 job-17', 'telegram');
  expect(await h.say('telegram', latest)).toContain('已关联');
  const hint = await h.hint('qq');
  expect(hint).toContain('后台任务：已完成');
  expect(hint).not.toMatch(/job-17|7654321|SECRET_RESULT/u);
  h.ctx.governance.upsertRule({ sessionId: 'telegram:private:7654321', disabledPlugins: ['ext-subagent'] });
  expect(await h.hint('qq')).toBeUndefined();
  h.ctx.governance.deleteRule('telegram:private:7654321');
  status = 'failed';
  expect(await h.hint('qq')).toBeUndefined();
  read.mockReturnValue(undefined);
  expect(await h.hint('qq')).toBeUndefined();
});
