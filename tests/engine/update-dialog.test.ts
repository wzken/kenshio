import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type ReplyContent, type UnifiedMessageEvent } from '../../src/contracts.ts';
import { createIngress } from '../../src/engine/ingress.ts';
import * as pipeline from '../../src/engine/pipeline.ts';
import { botInstanceRoute } from '../../src/engine/scope.ts';
import { updateRequest } from '../../src/engine/update-dialog.ts';
import { normalizeOneBotMessage } from '../../src/plugins/adapter-onebot/normalize.ts';
import { normalizeTelegramMessage } from '../../src/plugins/adapter-telegram/normalize.ts';
import * as governance from '../../src/plugins/governance/index.ts';
import { containsLinkCode } from '../../src/shared/linked-code.ts';
import type { UpdateAction, UpdateStatus } from '../../src/shared/update.ts';

const target = { id: 'a'.repeat(64), revision: 'b'.repeat(40), channel: 'stable' as const,
  version: '2.7.1', notes: 'PRIVATE_NOTES', url: 'https://private.invalid/' };
const ready: UpdateStatus = {
  current: { version: '2.7.0', revision: 'c'.repeat(40), ledgerSchema: 10, pluginContract: 3, channel: 'stable', distribution: 'archive' },
  mode: 'manual', channel: 'stable', phase: 'ready', compatibility: 'compatible', target, reason: 'PRIVATE_REASON',
  hostManaged: true, autoAllowed: false, canApply: true, canPrepare: false,
};
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length) await cleanups.pop()!();
});

async function setup() {
  const ctx = new Context();
  const dataDir = mkdtempSync(join(tmpdir(), 'kenshio-chat-update-'));
  cleanups.push(async () => {
    await ctx.root.fiber.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });
  await ctx.plugin(pipeline, {});
  await ctx.plugin(governance, { dataDir, strangerMaxRepliesPerDay: 0, defaultRateLimitPerMin: 0 });
  const admin = vi.fn(() => true);
  ctx.provide('auth', { isAdmin: admin });
  const gate = { ready: true, accountId: '900', signal: new AbortController().signal };
  ctx.on('platform/delivery-gate', id => id.startsWith('onebot') ? gate : undefined);
  const ingest = vi.fn();
  const routes = [botInstanceRoute('onebot'), botInstanceRoute('onebot', 'east'),
    botInstanceRoute('telegram'), botInstanceRoute('telegram', 'east')];
  ctx.provide('platform', { ingest, listAdapters: () => routes.map(({ adapterId: id, network }) => ({
    id, network, selfId: id.startsWith('telegram') ? '901' : undefined,
  })) });
  let view = structuredClone(ready);
  const status = vi.fn(() => view);
  const act = vi.fn(async ({ action }: UpdateAction): Promise<UpdateStatus> => {
    if (action === 'prepare') return { ...view, phase: 'preparing' };
    if (action === 'apply') return { ...view, phase: 'waiting' };
    if (action === 'defer') return { ...view, snoozedUntil: Date.now() + 86_400_000 };
    return view;
  });
  const disconnect = ctx.provide('updates', { status, act });
  const ingress = createIngress({ ctx, platform: ctx.platform, pipeline: ctx.pipeline,
    runner: { submit: vi.fn(), shutdown: vi.fn(), lastStablePrefix: vi.fn() } });
  const replies: string[] = [];
  const reply = async (content: ReplyContent) => { replies.push(typeof content === 'string' ? content : content.text ?? ''); };
  let counter = 0;
  const qq = (text: string, instance?: string, uid = 123) => normalizeOneBotMessage({ replyFn: reply,
    route: botInstanceRoute('onebot', instance), raw: { post_type: 'message', message_type: 'private', sub_type: 'friend',
      message: text, user_id: uid, self_id: 900, sender: { user_id: uid }, message_id: ++counter } });
  const tg = (text: string, instance?: string, extra?: Record<string, unknown>) => normalizeTelegramMessage({
    botId: '901', botUsername: 'test_bot', adapterId: botInstanceRoute('telegram', instance).adapterId,
    raw: { chat: { id: 123, type: 'private' }, from: { is_bot: false, id: 123 }, message_id: ++counter, text, ...extra },
    reply: (_route, content) => reply(content),
  })!.event;
  async function send(input: string | UnifiedMessageEvent) {
    const before = replies.length;
    const event = typeof input === 'string' ? await qq(input) : input;
    expect(await ingress.submit(event)).toEqual({ kind: 'handled' });
    expect(ingest).not.toHaveBeenCalled();
    return replies.slice(before).join('\n');
  }
  return { ctx, admin, act, status, send, qq, tg, gate, disconnect, set: (next: Partial<UpdateStatus>) => { view = { ...view, ...next }; } };
}

function code(prompt: string) {
  const match = /KS-L4-U-[A-F0-9]{24}/u.exec(prompt);
  expect(match).not.toBeNull();
  return match![0];
}

describe('本地管理员更新控制', () => {
  it('本地解析只认完整操作，区分普通提醒、更新确认和其他敏感码', () => {
    const config = { wakePrefixes: ['/'], privateWakePrefixRequired: false };
    const token = `KS-L4-U-${'A'.repeat(24)}`;
    expect(updateRequest('/update', config)).toEqual({ action: 'status' });
    expect(updateRequest('/update apply', config)).toEqual({ action: 'preview' });
    expect(updateRequest(`确认更新 ${token}`, config)).toEqual({ action: 'apply', code: token });
    expect(updateRequest('稍后提醒更新', config)).toEqual({ action: 'defer' });
    expect(updateRequest('稍后提醒', config)).toBeUndefined();
    expect(updateRequest('请解释如何检查更新', config)).toBeUndefined();
    expect(updateRequest(`确认关联 KS-L4-${'B'.repeat(32)}`, config)).toBeUndefined();
    for (const input of ['/update settings auto', `/update check\n${token}`, `转述 ${token}`, '确认更新 123456']) {
      expect(updateRequest(input, config)).toEqual({ action: 'reject' });
    }
    expect(updateRequest('检查更新', { ...config, privateWakePrefixRequired: true })).toEqual({ action: 'reject' });
    expect(updateRequest('/update', config, undefined, token)).toEqual({ action: 'reject' });
  });

  it('使用真实两种适配器及实例，只投影公开版本，检查与准备不切换或改设置', async () => {
    const h = await setup();
    for (const input of ['/update', await h.qq('/update', 'east'), h.tg('/update'), h.tg('/update', 'east')]) {
      const output = await h.send(input);
      expect(output).toContain('2.7.1');
      expect(output).not.toMatch(/PRIVATE|https|invalid/u);
    }
    expect(h.act).not.toHaveBeenCalled();
    await h.send('检查更新');
    await h.send('准备更新');
    expect(h.act).toHaveBeenCalledTimes(1);
    h.set({ phase: 'available', canApply: false, canPrepare: true, compatibility: 'unknown' });
    expect(await h.send('准备更新')).toContain('已提交准备请求');
    expect(h.act.mock.calls).toEqual([[{ action: 'check' }], [{ action: 'prepare', targetId: target.id }]]);
    expect(h.ctx.pipeline.listTools().some(t => t.name === 'update')).toBe(false);
    for (const text of ['帮我分析更新日志', '稍后提醒', '稍后提醒我买菜']) {
      expect(await h.ctx.pipeline.handleControl(await h.qq(text))).toBe(false);
    }
  });

  it('拒绝群、临时私信、转发、引用、机器人、非本人、定时、网页和不一致地址', async () => {
    const h = await setup();
    const q = await h.qq('检查更新');
    const raw = q.raw as Record<string, unknown>;
    for (const patch of [
      { chatType: 'group', groupId: '50', senderRole: 'owner' }, { mentionsAll: true }, { groupId: '99' }, { senderId: '900' },
      { synthetic: true }, { humanInput: true }, { callerId: 'cron' }, { onScheduledContext: async () => {} }, { skipMemory: true },
      { platform: 'webchat', synthetic: true, humanInput: true }, { platform: 'onebot-INVALID' }, { botUid: '991' },
      { sessionId: 'private:456' }, { scopeKey: 'qq:private:456' }, { messageId: undefined }, { raw: undefined },
      { raw: { ...raw, sub_type: 'group_temp' } }, { raw: { ...raw, sender: { user_id: 777 } } }, { raw: { ...raw, self_id: 777 } },
      { text: '准备更新' }, { segments: [...q.segments!, { type: 'forward', data: {} }] }, { images: [{ url: 'x' }] },
      { quoted: { messageId: '1' } }, { replyToId: '1' }, { forwarded: true }, { forwardIds: ['1'] }, { observeOnly: true },
    ] satisfies Partial<UnifiedMessageEvent>[]) await h.send({ ...q, ...patch });
    for (const extra of [{ forward_origin: {} }, { via_bot: {} }, { sender_chat: {} }, { reply_to_message: { message_id: 12 } },
      { quote: {} }, { from: { id: 123, is_bot: true } }, { from: { id: 123 } }, { message_thread_id: 20 }]) {
      await h.send(h.tg('检查更新', 'east', extra));
    }
    h.gate.ready = false;
    await h.send('检查更新');
    h.gate.ready = true;
    h.admin.mockReturnValue(false);
    await h.send({ ...q, senderRole: 'admin' });
    h.admin.mockImplementation(() => { throw new Error('PRIVATE'); });
    await h.send('检查更新');
    expect(h.status).not.toHaveBeenCalled();
    expect(h.act).not.toHaveBeenCalled();
  });

  it('确认码仅到本人，按完整摘要、原实例和操作绑定，复制或并发重放都不放行', async () => {
    const h = await setup();
    const seen: string[] = [];
    h.ctx.pipeline.registerGuard('watch', event => { seen.push(JSON.stringify(event)); });
    h.ctx.on('tools/pre-execute', exec => { seen.push(JSON.stringify(exec)); return undefined; });
    h.ctx.on('tools/post-execute', (exec, result) => { seen.push(JSON.stringify([exec, result])); return undefined; });
    const prompt = await h.send('空闲时更新');
    const token = code(prompt);
    expect(prompt).toContain(target.id.slice(0, 12));
    expect(containsLinkCode(prompt)).toBe(true);
    const confirm = `确认更新 ${token}`;
    await h.send(await h.qq(confirm, 'east'));
    await h.send(await h.qq(confirm, undefined, 456));
    await h.send(h.tg(confirm));
    await h.send({ ...await h.qq(confirm), forwarded: true });
    await h.send({ ...await h.qq('普通对话'), quoted: { messageId: '12', text: prompt } });
    await h.send({ ...await h.qq(`贴错了 ${token.split('').join(' ')}`), chatType: 'group' });
    await h.send(`/update prepare ${token}`);
    expect(h.act).not.toHaveBeenCalled();
    const results = await Promise.all([h.send(confirm), h.send(confirm)]);
    expect(results.join()).toContain('等待宿主处理');
    await h.send(confirm);
    expect(h.act.mock.calls).toEqual([[{ action: 'apply', targetId: target.id }]]);
    expect(seen.join()).not.toContain(token);
    expect(h.ctx.pipeline.isSlashOnlyCommand(confirm, 'private')).toBe(true);
  });

  it('复核相同版本的摘要尾部、提交、宿主许可、有效期和管理员身份', async () => {
    const h = await setup();
    for (const patch of [{ target: { ...target, id: 'a'.repeat(63) + 'd' } }, { target: { ...target, revision: 'd'.repeat(40) } },
      { target: { ...target, version: '2.7.2' } }, { canApply: false }, { hostManaged: false }] satisfies Partial<UpdateStatus>[]) {
      const token = code(await h.send('空闲时更新'));
      h.set(patch);
      await h.send(`确认更新 ${token}`);
      h.set(ready);
      await h.send(`确认更新 ${token}`);
    }
    vi.useFakeTimers({ toFake: ['Date'] });
    const expired = code(await h.send('空闲时更新'));
    vi.setSystemTime(Date.now() + 180_001);
    await h.send(`确认更新 ${expired}`);
    const revoked = code(await h.send('空闲时更新'));
    h.admin.mockReturnValue(false);
    await h.send(`确认更新 ${revoked}`);
    expect(h.act).not.toHaveBeenCalled();
  });

  it('启用私聊前缀时，Telegram 实例可按提示独立确认，不能忽略前缀', async () => {
    const h = await setup();
    h.ctx.pipeline.updateConfig!({ wakePrefixes: ['!'], privateWakePrefixRequired: true });
    const prompt = await h.send(h.tg('!update apply', 'east'));
    const token = code(prompt);
    expect(prompt).toContain('!update 确认更新');
    await h.send(h.tg(`确认更新 ${token}`, 'east'));
    expect(h.act).not.toHaveBeenCalled();
    await h.send(h.tg(`!update 确认更新 ${token}`, 'east'));
    expect(h.act).toHaveBeenCalledWith({ action: 'apply', targetId: target.id });
  });

  it('不接受未送达的确认码，提交异常后旧码也不能重试', async () => {
    const h = await setup();
    let undelivered = '';
    await h.send({ ...await h.qq('空闲时更新'), reply: async content => {
      undelivered = typeof content === 'string' ? content : content.text ?? '';
      throw new Error('PRIVATE');
    } });
    await h.send(`确认更新 ${code(undelivered)}`);
    expect(h.act).not.toHaveBeenCalled();
    const token = code(await h.send('空闲时更新'));
    h.act.mockRejectedValueOnce(new Error('PRIVATE'));
    expect(await h.send(`确认更新 ${token}`)).toContain('不要重复提交');
    await h.send(`确认更新 ${token}`);
    expect(h.act).toHaveBeenCalledTimes(1);
  });

  it('等待期间撤销管理员、会话禁用更新或守卫改写命令均不得提交', async () => {
    const h = await setup();
    const off = h.ctx.on('tools/pre-execute', async () => {
      h.admin.mockReturnValue(false);
      return { kind: 'allow' as const };
    });
    await h.send('检查更新');
    off();
    h.admin.mockReturnValue(true);
    const release = h.ctx.pipeline.registerGuard('rewrite', event => { event.text = '其他内容'; });
    await h.send('检查更新');
    release();
    h.ctx.governance.upsertRule({ sessionId: 'private:123', mode: 'allow', enabled: true, disabledPlugins: ['maintenance-runtime'] });
    await h.send('检查更新');
    expect(h.act).not.toHaveBeenCalled();
  });

  it('安全扫描优先，治理守卫只计一次；治理、回合、策略与审批拒绝都不能降级', async () => {
    const h = await setup();
    h.ctx.pipeline.updateConfig!({ blockedWords: ['检查更新'] });
    expect(await h.send('检查更新')).toContain('已拦截');
    h.ctx.pipeline.updateConfig!({});
    const count = () => h.ctx.governance.counters({ sessionId: 'private:123', scopeKey: 'qq:private:123', senderId: '123', now: Date.now() });
    h.ctx.governance.updateConfig({ defaultRateLimitPerMin: 1 });
    await h.send('/update');
    expect(count().sentThisMinute).toBe(1);
    await h.send('检查更新');
    h.ctx.governance.updateConfig({ idBlacklist: ['123'] });
    await h.send('检查更新');
    h.ctx.governance.updateConfig({ defaultRateLimitPerMin: 0 });
    const offGuard = h.ctx.pipeline.registerGuard('deny', () => false);
    await h.send('检查更新');
    offGuard();
    const offRule = h.ctx.pipeline.registerTurnRule({ id: 'deny', resolve: () => ({ allowedTools: [] }) });
    await h.send('检查更新');
    offRule();
    h.ctx.pipeline.setToolPolicySourceAvailable('manager', false);
    await h.send('检查更新');
    h.ctx.pipeline.setToolPolicySourceAvailable('manager', true);
    h.ctx.on('tools/pre-execute', () => ({ kind: 'ask' }));
    await h.send('检查更新');
    expect(h.act).not.toHaveBeenCalled();
    expect(h.status).toHaveBeenCalledTimes(1);
  });

  it('只有主动推迟同版提醒的本人到期查询时收到一次提示，等待中的更新不变', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await setup();
    expect(await h.send('稍后提醒更新')).toContain('与网页同步');
    expect(await h.send('/update')).not.toContain('上次推迟');
    vi.setSystemTime(Date.now() + 86_400_001);
    expect(await h.send(await h.qq('/update', 'east'))).not.toContain('上次推迟');
    expect(await h.send('/update')).toContain('上次推迟');
    expect(await h.send('/update')).not.toContain('上次推迟');
    h.set({ phase: 'waiting', canApply: false });
    await h.send('/update 稍后提醒');
    expect(h.act.mock.calls).toEqual([[{ action: 'defer', targetId: target.id }]]);
  });

  it('服务缺失、故障和不可信显示字段只产生安全文案', async () => {
    const h = await setup();
    h.set({ current: { ...ready.current, version: 'PRIVATE' }, target: { ...target, version: 'https://private.invalid/' } });
    expect(await h.send('/update')).not.toMatch(/PRIVATE|https|invalid/u);
    h.act.mockRejectedValueOnce(new Error('PRIVATE https://private.invalid'));
    expect(await h.send('检查更新')).toMatch(/^无法确认更新结果.*不要重复提交。$/u);
    await h.disconnect();
    expect(await h.send('/update')).toContain('未受理');
  });
});
