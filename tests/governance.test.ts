import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context, type UnifiedImpulse, type UnifiedMessageEvent } from '../src/contracts.ts';
import { createKernel } from '../src/kernel.ts';
import * as pipelinePlugin from '../src/engine/pipeline.ts';
import * as authPlugin from '../src/plugins/auth.ts';
import * as governancePlugin from '../src/plugins/governance/index.ts';
import { evaluateGovernanceGate } from '../src/engine/nodes/governance-gate.ts';
import {
  CONTINUOUS_CHAT_WINDOW_MS,
  StrangerLimiter,
  isStrangerPrivate,
  resolveRule,
} from '../src/plugins/governance/policy.ts';
import { GovernanceStore } from '../src/plugins/governance/store.ts';
import { forall, forallAsync } from './helpers/property.ts';

/**
 * 核心 governance：非好友私聊 / 群临时会话的每日回复上限。
 *
 * 对照 qq_enhance 的"临时会话限制"：机器人被拉进群后，任何人都能通过群临时会话反复戳它，
 * 没有限额时既烧 token 也可能被用来骚扰。
 *
 * 分层测试：限额逻辑用 `StrangerLimiter` 纯函数式验证，集成只验"接线是否正确"
 * （filter 拦截 → 不产生回复；只读动作不受影响）。
 */
describe('core governance: 分类与限额逻辑', () => {
  const ev = (over: Partial<UnifiedMessageEvent> & { raw?: Record<string, unknown> } = {}): UnifiedMessageEvent =>
    ({
      platform: 'onebot',
      chatType: 'private',
      sessionId: 'private:30003',
      senderId: '30003',
      senderName: '陌生人',
      isAtBot: true,
      isReplyToBot: false,
      text: '你好',
      ...over,
    }) as unknown as UnifiedMessageEvent;

  it('classifies OneBot private sub_types into friend / stranger', () => {
    expect(isStrangerPrivate(ev({ raw: { post_type: 'message', sub_type: 'friend' } }))).toBe(false);
    expect(isStrangerPrivate(ev({ raw: { post_type: 'message', sub_type: 'group_temp' } }))).toBe(true);
    expect(isStrangerPrivate(ev({ raw: { post_type: 'message', sub_type: 'other' } }))).toBe(true);
    expect(isStrangerPrivate(ev({ raw: { post_type: 'message' } }))).toBe(true);
    // 群消息永远不算（群里有自己的门控）
    expect(isStrangerPrivate(ev({ chatType: 'group', raw: { sub_type: 'group_temp' } }))).toBe(false);
    // 没有协议端事件的合成消息按好友处理，避免误伤内部调用
    expect(isStrangerPrivate(ev())).toBe(false);
  });

  it('allows up to the daily limit, then blocks, and reports the first overflow only once', () => {
    const limiter = new StrangerLimiter(2);
    expect(limiter.note('u1')).toMatchObject({ allowed: true, firstOverflow: false, count: 1 });
    expect(limiter.note('u1')).toMatchObject({ allowed: true, count: 2 });
    expect(limiter.note('u1')).toMatchObject({ allowed: false, firstOverflow: true, count: 3 });
    expect(limiter.note('u1')).toMatchObject({ allowed: false, firstOverflow: false, count: 4 });
    // 其他陌生人独立计数
    expect(limiter.note('u2')).toMatchObject({ allowed: true, count: 1 });
  });

  it('resets counters on a new day and never throttles when maxPerDay is 0', () => {
    const day1 = new Date('2026-11-21T10:00:00+08:00').getTime();
    const day2 = new Date('2026-11-22T10:00:00+08:00').getTime();
    const limiter = new StrangerLimiter(1, 2000, {});
    expect(limiter.note('u1', day1).allowed).toBe(true);
    expect(limiter.note('u1', day1).allowed).toBe(false);
    expect(limiter.note('u1', day2).allowed).toBe(true);

    const unlimited = new StrangerLimiter(0);
    for (let i = 0; i < 10; i++) expect(unlimited.note('u1').allowed).toBe(true);
  });

  it('caps tracked senders so a flood of strangers cannot grow memory unbounded', () => {
    const limiter = new StrangerLimiter(5, 3);
    for (const id of ['a', 'b', 'c', 'd']) limiter.note(id);
    expect(Object.keys(limiter.snapshot()).length).toBeLessThanOrEqual(3);
  });
});

describe('core governance: 规则层级与场景预设', () => {
  const rule = (
    sessionId: string,
    mode: 'allow' | 'deny',
    wakeMode: 'inherit' | 'always' | 'at_only' | 'command_only',
    rateLimitPerMin?: number,
  ) => ({
    id: sessionId,
    sessionId,
    enabled: true,
    mode,
    wakeMode,
    ...(rateLimitPerMin === undefined ? {} : { rateLimitPerMin }),
  });

  it('resolves exact session > chat-type wildcard > global preset, then falls back after restoring inherit', () => {
    const rules = {
      '*': rule('*', 'allow', 'at_only', 12),
      'group:*': rule('group:*', 'allow', 'command_only', 15),
      'private:*': rule('private:*', 'allow', 'inherit', 20),
      'group:100': rule('group:100', 'allow', 'always', 20),
    };

    expect(resolveRule(rules, 'group:100', 'group')).toMatchObject({
      sessionId: 'group:100',
      wakeMode: 'always',
      rateLimitPerMin: 20,
    });
    expect(resolveRule(rules, 'group:200', 'group')).toMatchObject({
      sessionId: 'group:*',
      wakeMode: 'command_only',
    });
    expect(resolveRule(rules, 'private:u1', 'private')).toMatchObject({
      sessionId: 'private:*',
      wakeMode: 'inherit',
    });

    delete (rules as Partial<typeof rules>)['group:100'];
    expect(resolveRule(rules, 'group:100', 'group')?.sessionId).toBe('group:*');
    delete (rules as Partial<typeof rules>)['group:*'];
    expect(resolveRule(rules, 'group:100', 'group')).toMatchObject({
      sessionId: '*',
      mode: 'allow',
      wakeMode: 'at_only',
      rateLimitPerMin: 12,
    });
  });

  it('skips disabled overrides without blocking lower-priority global defaults', () => {
    const rules = {
      '*': rule('*', 'deny', 'inherit'),
      'group:*': rule('group:*', 'allow', 'always', 20),
      'group:100': { ...rule('group:100', 'allow', 'at_only', 12), enabled: false },
    };

    expect(resolveRule(rules, 'group:100', 'group')?.sessionId).toBe('group:*');
    expect(resolveRule(rules, 'private:u1', 'private')?.sessionId).toBe('*');
  });
});

describe('P1.4 governance gate: same-sender window cannot bypass hard limits', () => {
  function gateImpulse(overrides: Partial<UnifiedImpulse> = {}): UnifiedImpulse {
    return {
      id: 'p14-governance',
      kind: 'message',
      scopeKey: 'qq:group:100' as UnifiedImpulse['scopeKey'],
      chatType: 'group',
      network: 'qq',
      senderId: 'u1',
      text: '继续聊',
      isAtBot: false,
      isReplyToBot: false,
      receivedAt: 100_000,
      ...overrides,
    };
  }

  const warmWindow = { lastSenderId: 'u1', lastSenderAt: 90_000 };

  it('still blocks denied sessions, command-only mode, rate limits, and stranger limits', () => {
    expect(
      evaluateGovernanceGate({
        impulse: gateImpulse(),
        config: { deniedSessions: ['qq:group:100'], sameSenderWindowMs: 45_000 },
        state: warmWindow,
      }).reason,
    ).toBe('session_denied');

    expect(
      evaluateGovernanceGate({
        impulse: gateImpulse(),
        config: { wakeMode: 'command_only', sameSenderWindowMs: 45_000 },
        state: warmWindow,
      }).reason,
    ).toBe('wake_mode_command_only');

    expect(
      evaluateGovernanceGate({
        impulse: gateImpulse(),
        config: { rateLimitPerMin: 1, sameSenderWindowMs: 45_000 },
        state: { ...warmWindow, sentThisMinute: 1 },
      }).route,
    ).toBe('wait');

    expect(
      evaluateGovernanceGate({
        impulse: gateImpulse({
          chatType: 'private',
          scopeKey: 'qq:private:u1' as UnifiedImpulse['scopeKey'],
        }),
        config: { strangerPrivateDailyLimit: 1, sameSenderWindowMs: 45_000 },
        state: { ...warmWindow, privateMessagesToday: 1 },
        isKnownUser: false,
      }).reason,
    ).toBe('stranger_private_daily_limit');
  });
});

describe('core governance: 流水线接线', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it('refuses obsolete restrictions rather than ignoring, merging or replacing them', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-governance-store-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const oldDir = path.join(dataDir, 'plugin-data', 'ext-session-rules');
    fs.mkdirSync(oldDir, { recursive: true });
    const oldFile = path.join(oldDir, 'rules.json');
    const oldRules = JSON.stringify([{ sessionId: 'onebot:group:100', mode: 'deny' }]);
    fs.writeFileSync(oldFile, oldRules, 'utf8');

    expect(() => new GovernanceStore(dataDir)).toThrow(/ext-session-rules/);
    expect(fs.existsSync(path.join(dataDir, 'governance.json'))).toBe(false);
    expect(fs.readFileSync(oldFile, 'utf8')).toBe(oldRules);
  });

  it.each(['{', '[]', '{"version":1,"rules":{},"counters":{},"idBlacklist":["888001"]}', '{"version":1,"rules":{"*":{"sessionId":"*","enabled":true,"mode":"denny","wakeMode":"inherit"}},"counters":{}}'])(
    'rejects an invalid governance snapshot during kernel startup (%j)', async (corrupt) => {
      const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-governance-invalid-'));
      cleanups.push(() => fs.rmSync(rootDir, { recursive: true, force: true }));
      const dataDir = path.join(rootDir, 'data');
      fs.mkdirSync(dataDir);
      const file = path.join(dataDir, 'governance.json');
      fs.writeFileSync(file, corrupt);
      const options = { rootDir, loadUserPlugins: false, registerSignalHandlers: false, webuiListen: false };
      await expect(createKernel(options).then((ctx) => ctx.root.fiber.dispose())).rejects.toThrow(/governance\.json/);
      expect(fs.readFileSync(file, 'utf8')).toBe(corrupt);
    },
  );

  it('publishes the new rule snapshot only after persistence succeeds', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-governance-store-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const store = new GovernanceStore(dataDir);
    try {
      forall('governance-persist-before-publish', (rng) => ({
        scope: rng.pick(['*', 'group:*', 'private:*']),
        rate: rng.int(1, 200),
        replace: rng.bool(),
      }), ({ scope, rate, replace }) => {
        const current = { [scope]: {
          sessionId: scope, enabled: true, mode: 'deny', wakeMode: 'at_only', rateLimitPerMin: rate,
        } } as const;
        const next = replace ? { [scope]: { ...current[scope]!, rateLimitPerMin: rate + 1 } } : {};
        store.replaceRules(current);
        const saved = fs.readFileSync(store.file, 'utf8');
        fs.unlinkSync(store.file);
        expect(() => store.replaceRules(next)).toThrow(/governance\.json/);
        fs.mkdirSync(store.file);
        try {
          expect(() => store.replaceRules(next)).toThrow();
          expect(store.rules).toEqual(current);
        } finally {
          fs.rmdirSync(store.file);
          fs.writeFileSync(store.file, saved);
        }
        store.replaceRules(next);
        expect(store.rules).toEqual(next);
        expect(new GovernanceStore(dataDir).rules).toEqual(next);
      }, { runs: 16 });
    } finally {
      store.dispose();
    }
  });

  function makeEvent(subType: string, chatType: 'private' | 'group' = 'private'): UnifiedMessageEvent {
    return {
      platform: 'onebot',
      chatType,
      sessionId: `${chatType}:30003`,
      groupId: chatType === 'group' ? '888001' : undefined,
      senderId: '30003',
      senderName: '陌生人',
      isAtBot: true,
      isReplyToBot: false,
      text: '你好',
      raw: { post_type: 'message', sub_type: subType },
      async reply() {},
    } as unknown as UnifiedMessageEvent;
  }

  async function setup(
    config: Record<string, unknown> = {},
    pluginConfigs?: Record<string, { config: Record<string, unknown> }>,
  ) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-stranger-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dataDir, 'admins.json'), JSON.stringify([{ platform: 'onebot', uid: '10001' }]), 'utf8');
    if (pluginConfigs) {
      fs.writeFileSync(
        path.join(dataDir, 'plugin-configs.json'),
        JSON.stringify(pluginConfigs),
        'utf8',
      );
    }
    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    await ctx.plugin(authPlugin, { adminsPath: path.join(dataDir, 'admins.json') });
    await ctx.plugin(governancePlugin, { dataDir, ...config });
    cleanups.push(() => ctx.root.fiber.dispose());
    return { ctx, dataDir };
  }

  it('preserves active governance restrictions when configuration reload encounters an invalid snapshot', async () => {
    const { ctx, dataDir } = await setup({ idBlacklist: ['888001'] });
    ctx.governance.upsertRule({ sessionId: 'private:30003', mode: 'deny' });
    const file = path.join(dataDir, 'governance.json');
    const valid = fs.readFileSync(file, 'utf8');
    const corrupt = '{"version":1,"rules":[],"counters":{}}';
    fs.writeFileSync(file, corrupt);
    expect(() => ctx.governance.updateConfig({ idBlacklist: [] })).toThrow(/governance\.json/);
    expect(await ctx.pipeline.runGuards(makeEvent('friend', 'group'))).toBe('governance');
    expect(await ctx.pipeline.runGuards(makeEvent('friend'))).toBe('governance');
    expect(() => ctx.governance.upsertRule({ sessionId: 'private:30003', mode: 'allow' })).toThrow(/governance\.json/);
    expect(fs.readFileSync(file, 'utf8')).toBe(corrupt);
    fs.writeFileSync(file, valid);
    expect(() => ctx.governance.updateConfig({ idBlacklist: [] })).not.toThrow();
    expect(await ctx.pipeline.runGuards(makeEvent('friend', 'group'))).toBeUndefined();
    expect(await ctx.pipeline.runGuards(makeEvent('friend'))).toBe('governance');
  });

  /**
   * 是否被治理守卫放行。
   *
   * v2.1.11 起 governance 的 filter 通过 `pipeline.registerGuard` 挂在
   * TurnRunner 的 governance 节点之后（v1 dispatch 已删除），因此这里直接断言
   * 真实接线点 `pipeline.runGuards()` —— 返回 undefined 才表示会进入后续节点。
   */
  async function admitted(ctx: Context, ev: UnifiedMessageEvent): Promise<boolean> {
    return (await ctx.pipeline.runGuards(ev)) === undefined;
  }

  /** 群聊事件：默认不 @ bot（普通群友发言），由调用方按需覆盖。 */
  function groupEvent(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
    return {
      platform: 'onebot',
      chatType: 'group',
      sessionId: 'group:888001',
      groupId: '888001',
      senderId: '30003',
      senderName: '群友',
      isAtBot: false,
      isReplyToBot: false,
      text: '随便说说',
      raw: { post_type: 'message' },
      async reply() {},
      ...overrides,
    } as unknown as UnifiedMessageEvent;
  }



  it('counts group messages admitted by the 45s continuous-chat window toward the rate limit', async () => {
    const { ctx } = await setup({ defaultRateLimitPerMin: 2 });
    // @ 触发既有限流计数，同时开启与 chat-gate 对齐的 45s 连聊窗口。
    expect(await admitted(ctx, groupEvent({ isAtBot: true, text: '@bot 在吗' }))).toBe(true);
    // 窗口内的普通群消息会被 chat-gate 放行进模型：旧实现完全绕过 rateWindows，连聊阶段等于无限触发。
    expect(await admitted(ctx, groupEvent({ text: '接着说' }))).toBe(true);
    expect(await admitted(ctx, groupEvent({ text: '继续聊' }))).toBe(false);
  });

  it('updates the current session without modifying its inherited governance rule', async () => {
    const { ctx } = await setup();
    let group = 888_001;
    await forallAsync('governance-session-metadata-inheritance', (rng) => ({
      rate: rng.int(1, 200),
      label: `群-${rng.string('abcdef012345', 2, 25)}`,
      model: `model-${rng.string('abcdef012345', 2, 25)}`,
    }), async ({ rate, label, model }) => {
      for (const wildcard of ['*', 'group:*']) {
        const groupId = String(group++);
        const event = groupEvent({ groupId, sessionId: `group:${groupId}`, senderId: '10001' });
        const sessionId = event.sessionId;
        const initial = { mode: 'allow', wakeMode: 'at_only', rateLimitPerMin: rate } as const;
        const inherited = ctx.governance.upsertRule({ sessionId: wildcard, ...initial });

        expect(await ctx.pipeline.runTool('session_name', { _raw: label }, event)).toContain(label);
        expect(await ctx.pipeline.runTool('session_set', { _raw: `topic ${label}` }, event)).toContain('topic');
        expect(await ctx.pipeline.runTool('session_provider', { _raw: model }, event)).toContain(model);
        const metadata = { id: sessionId, sessionId, name: label, modelOverride: { uid: model } };
        expect(ctx.governance.getRule(sessionId, 'group')).toMatchObject({
          ...metadata, ...initial, variables: { topic: label },
        });
        expect(ctx.governance.getRule('group:other', 'group')).toEqual(inherited);

        expect(await ctx.pipeline.runTool('session_unset', { _raw: 'topic' }, event)).toContain('topic');
        const updated = { mode: 'deny', wakeMode: 'command_only', rateLimitPerMin: rate - 1 } as const;
        const updatedWildcard = ctx.governance.upsertRule({ sessionId: wildcard, ...updated });
        expect(ctx.governance.getRule(sessionId, 'group')).toMatchObject({ ...metadata, ...updated });
        expect(ctx.governance.getRule(sessionId, 'group')?.variables).toBeUndefined();
        expect(ctx.governance.getRule('group:other', 'group')).toEqual(updatedWildcard);
        expect(ctx.governance.deleteRule(wildcard)).toBe(true);
      }
    }, { runs: 12 });
  });

  it('opens the continuous-chat window after a real reply even when governance sees no explicit @ (wake-word path)', async () => {
    let now = 1_000_000;
    const { ctx } = await setup({ defaultRateLimitPerMin: 1, now: () => now });
    // 第一条普通群消息不计数（旧语义：无窗口时不限流），但 bot 回复后 chat-gate 连聊窗口生效。
    expect(await admitted(ctx, groupEvent({ text: '来聊天' }))).toBe(true);
    // v2：TurnRunner 在投递成功后广播 turn/completed，作为"真的回复过"的唯一信号。
    ctx.emit('turn/completed', {
      event: groupEvent({ text: '来聊天' }),
      scopeKey: 'qq:group:888001',
      outcome: 'committed',
      content: '收到',
      committedAt: now,
    });
    now += CONTINUOUS_CHAT_WINDOW_MS; // 恰好落在窗口边界
    expect(await admitted(ctx, groupEvent({ text: '窗口内消息' }))).toBe(true);
    now += 1000;
    expect(await admitted(ctx, groupEvent({ text: '继续' }))).toBe(false);
  });

  it('keeps slash/@ counting unchanged and does not count ambient group messages outside any window', async () => {
    let now = 2_000_000;
    const { ctx } = await setup({ defaultRateLimitPerMin: 1, now: () => now });
    // slash 一直是限流目标：第一条通过并计数，第二条被拦。
    expect(await admitted(ctx, groupEvent({ text: '/help' }))).toBe(true);
    expect(await admitted(ctx, groupEvent({ text: '/help again' }))).toBe(false);
    // 回复开启的 45s 连聊窗口过期后，普通群消息回到既有语义：不消耗配额、不被治理提前拦掉。
    now += CONTINUOUS_CHAT_WINDOW_MS + 1000;
    expect(await admitted(ctx, groupEvent({ text: '路人闲聊' }))).toBe(true);
  });

  it('blocks a stranger private message outright in block-all mode, but leaves friends/groups alone', async () => {
    const { ctx } = await setup({ strangerBlockAll: true });
    expect(await admitted(ctx, makeEvent('group_temp'))).toBe(false);
    // 好友私聊与群消息不受影响（能走到正常回复）
    expect(await admitted(ctx, makeEvent('friend'))).toBe(true);
    expect(await admitted(ctx, makeEvent('group_temp', 'group'))).toBe(true);
  });

  it('lets the first N stranger messages through and blocks the next one', async () => {
    const { ctx } = await setup({ strangerMaxRepliesPerDay: 1 });
    expect(await admitted(ctx, makeEvent('other'))).toBe(true);
    expect(await admitted(ctx, makeEvent('other'))).toBe(false);
  });

  it('keeps stranger quotas distinct when QQ and Telegram have the same sender ID', async () => {
    const now = Date.now();
    const { ctx } = await setup({ strangerMaxRepliesPerDay: 1, now: () => now });
    const qq = makeEvent('other');
    const telegram = { ...qq, platform: 'telegram', sessionId: 'telegram:private:30003', raw: undefined };
    const count = (event: UnifiedMessageEvent, scopeKey: 'qq:private:30003' | 'telegram:private:30003') =>
      ctx.governance.counters!({ sessionId: event.sessionId, scopeKey, senderId: event.senderId, now }).privateMessagesToday;

    expect(await admitted(ctx, qq)).toBe(true);
    expect(await admitted(ctx, qq)).toBe(false);
    expect(count(qq, 'qq:private:30003')).toBe(2);
    expect(count(telegram, 'telegram:private:30003')).toBe(0);
    expect(await admitted(ctx, telegram)).toBe(true);
    expect(await admitted(ctx, telegram)).toBe(false);
    expect(count(telegram, 'telegram:private:30003')).toBe(2);
  });

  it('lets an empty ID whitelist pass everything but enforces a non-empty list', async () => {
    const empty = await setup({ idWhitelist: [] });
    expect(await admitted(empty.ctx, groupEvent())).toBe(true);

    const filtered = await setup({ idWhitelist: ['999999'] });
    expect(await admitted(filtered.ctx, groupEvent())).toBe(false);
    expect(await admitted(filtered.ctx, groupEvent({ groupId: '999999', sessionId: 'group:999999' }))).toBe(true);
  });

  it('honors admin exemption toggles and keeps the blacklist above admin privileges', async () => {
    const exempt = await setup({ idWhitelist: ['allowed-chat'] });
    expect(await admitted(exempt.ctx, groupEvent({
      senderId: '10001',
      senderName: 'Admin',
    }))).toBe(true);

    const noExempt = await setup({
      idWhitelist: ['allowed-chat'],
      wlIgnoreAdminOnGroup: false,
      wlIgnoreAdminOnFriend: false,
    });
    expect(await admitted(noExempt.ctx, groupEvent({ senderId: '10001', senderName: 'Admin' }))).toBe(false);
    expect(await admitted(noExempt.ctx, {
      ...makeEvent('friend'),
      senderId: '10001',
      senderName: 'Admin',
    })).toBe(false);

    const blacklisted = await setup({
      idWhitelist: ['allowed-chat'],
      idBlacklist: ['10001'],
    });
    expect(await admitted(blacklisted.ctx, groupEvent({ senderId: '10001', senderName: 'Admin' }))).toBe(false);
  });

  it('keeps transport, plugin and bundle lists out of the central policy', async () => {
    const { ctx, dataDir } = await setup({ idWhitelist: ['888001'] }, {
      'adapter-telegram': { config: { allowedChatIds: '-100200' } },
      'ext-qq-sense': { config: { ignoredGroups: ['888001'] } },
      'bundle-telegram': { config: { allowedChatIds: '-100999' } },
      'ext-qq-sense-extra': { config: { ignoredGroups: ['888001'] } },
    });
    const file = path.join(dataDir, 'plugin-configs.json');
    const before = fs.readFileSync(file, 'utf8');
    expect(await admitted(ctx, groupEvent())).toBe(true);
    for (const groupId of ['-100200', '-100999']) {
      expect(await admitted(ctx, groupEvent({ platform: 'telegram', groupId, sessionId: `telegram:group:${groupId}` }))).toBe(false);
    }
    expect(fs.readFileSync(file, 'utf8')).toEqual(before);
  });

  it.each([
    { idWhitelist: '888001' }, { idBlacklist: [888001] }, { idWhitelist: [''] },
    { allowedChatIds: '-100200' }, { ignoredGroups: ['888001'] }, { enableIdWhitelist: 'true' },
  ])('refuses invalid governance updates without weakening the active policy: %j', async invalid => {
    const { ctx } = await setup({ idWhitelist: ['999999'], idBlacklist: ['888001'] });
    expect(() => ctx.governance.updateConfig({ enableIdWhitelist: false, ...invalid })).toThrow(/治理配置/);
    expect(await admitted(ctx, groupEvent())).toBe(false);
    expect(await admitted(ctx, groupEvent({ groupId: '777777' }))).toBe(false);
    expect(await admitted(ctx, groupEvent({ groupId: '999999' }))).toBe(true);
  });

  it('lets WebChat bypass the global whitelist but still enforces the blacklist', async () => {
    const { ctx } = await setup({
      idWhitelist: ['qq-only-group'],
      idBlacklist: ['blocked-web-user'],
    });
    const webchat = {
      ...groupEvent(),
      platform: 'webchat',
      sessionId: 'webchat:group:local',
      groupId: 'local',
      senderId: 'local-debug-user',
    };

    expect(await admitted(ctx, webchat)).toBe(true);
    expect(await admitted(ctx, { ...webchat, senderId: 'blocked-web-user' })).toBe(false);
  });

  it('hot-reloads the central allow/deny lists without recreating the pipeline', async () => {
    const { ctx } = await setup({ idWhitelist: [] });
    expect(await admitted(ctx, groupEvent())).toBe(true);

    ctx.governance.updateConfig({ idWhitelist: ['999999'] });
    expect(await admitted(ctx, groupEvent({ sessionId: 'group:888001', groupId: '888001' }))).toBe(false);
    expect(await admitted(ctx, groupEvent({ sessionId: 'group:999999', groupId: '999999' }))).toBe(true);

    ctx.governance.updateConfig({
      idWhitelist: [],
      enableIdWhitelist: false,
      idBlacklist: ['888001'],
    });
    expect(await admitted(ctx, groupEvent({ sessionId: 'group:888001', groupId: '888001' }))).toBe(false);
    expect(await admitted(ctx, groupEvent({ sessionId: 'group:777777', groupId: '777777' }))).toBe(true);
  });
});
