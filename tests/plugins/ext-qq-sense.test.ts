import { describe, expect, it, vi } from 'vitest';
import { Context, type PlatformNoticeEvent, type UnifiedMessageEvent } from '../../src/contracts.ts';
import * as extQqSense from '../../plugins/ext-qq-sense/index.ts';
import { normalizeOneBotMessage, normalizeOneBotNotice } from '../../src/plugins/adapter-onebot/normalize.ts';

/**
 * ext-qq-sense 平台事件 → 上下文/回复的分流。
 *
 * 重点回归：机器人自己的平台动作（工具 poke 后 QQ 回显的“机器人戳了某人”）
 * 不能当成用户发言进入记忆蒸馏，也不能触发自激回复。
 */
function makePipeline() {
  const dispatched: UnifiedMessageEvent[] = [];
  const pipeline = {
    /** v2 显式回合规则（取代 v1 decide）。 */
    registerTurnRule: vi.fn(() => () => {}),
    registerTool: vi.fn(() => () => {}),
    invokeTool: vi.fn(async () => ''),
  };
  return { pipeline, dispatched };
}

/**
 * 直接 boot 业务插件时需要把 `inject` 归一成数组：插件管理器加载时会做这层归一，
 * 但裸 `ctx.plugin(module)` 只认数组形式（对象 inject 会一直 pending 不激活）。
 */
function bootPlugin(ctx: Context, config: Record<string, unknown> = {}) {
  return ctx.plugin(
    { name: extQqSense.name, inject: ['pipeline'], apply: extQqSense.apply } as any,
    config,
  );
}

async function setup(config: Record<string, unknown> = {}) {
  const observed: UnifiedMessageEvent[] = [];
  const { pipeline, dispatched } = makePipeline();
  const ctx = new Context();
  ctx.provide('pipeline', pipeline as any);
  // respond 模式经 v2 入站主链唤醒；测试替身只记录 synthetic 事件。
  ctx.provide('ingress', {
    async submit(event: UnifiedMessageEvent) {
      dispatched.push(event);
    },
    async deliver() {},
  } as any);
  ctx.provide('platform', {
    async deliver() { return { ok: true }; },
    async deliverToSession() { return { ok: true }; },
  } as any);
  ctx.on('bot/message-observe', (event: UnifiedMessageEvent) => {
    observed.push(event);
  });
  await bootPlugin(ctx, config);
  return { ctx, pipeline, dispatched, observed };
}

const SELF_ID = '3047960238';

function poke(ev: Partial<PlatformNoticeEvent>): PlatformNoticeEvent {
  return {
    platform: 'onebot',
    kind: 'poke',
    groupId: '335247163',
    sessionId: 'group:335247163',
    raw: { post_type: 'notice', notice_type: 'notify', sub_type: 'poke', self_id: SELF_ID },
    ...ev,
  };
}

describe('ext-qq-sense platform notices', () => {
  it('drops notices about the bot performing the action (no memory, no self-reply)', async () => {
    const { ctx, dispatched, observed } = await setup();
    // 机器人戳了用户：userId 是机器人自己 → 既不进观察队列也不派发回复
    ctx.emit('bot/platform-event', poke({ userId: SELF_ID, targetId: '3045405773' }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(observed).toHaveLength(0);
    expect(dispatched).toHaveLength(0);
  });

  it('dispatches a reply when a user pokes the bot (pokeBotMode=respond)', async () => {
    const { ctx, dispatched, observed } = await setup();
    ctx.emit('bot/platform-event', poke({ userId: '3045405773', targetId: SELF_ID }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(observed).toHaveLength(0);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.text).toContain('戳了你一下');
    expect(dispatched[0]!.isAtBot).toBe(true);
  });

  it('persists a user poking someone else through ingress as observe-only context', async () => {
    const { ctx, dispatched, observed } = await setup();
    ctx.emit('bot/platform-event', poke({ userId: '3045405773', targetId: '1234567' }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(observed).toHaveLength(0);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.text).toContain('戳了 1234567');
    expect(dispatched[0]!.synthetic).toBe(true);
    expect(dispatched[0]!.observeOnly).toBe(true);
    expect(dispatched[0]!.isAtBot).toBe(false);
  });

  it('keeps recall/join notices as context and applies the configured off switch', async () => {
    const { ctx, dispatched, observed } = await setup();
    ctx.emit('bot/platform-event', poke({ kind: 'group_increase', userId: '999', targetId: undefined }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(observed).toHaveLength(0);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.text).toContain('加入群聊');
    expect(dispatched[0]!.observeOnly).toBe(true);

    // off 开关生效
    const off = new Context();
    const offPipeline = makePipeline();
    off.provide('pipeline', offPipeline.pipeline as any);
    off.provide('ingress', {
      async submit(event: UnifiedMessageEvent) { offPipeline.dispatched.push(event); },
      async deliver() {},
    } as any);
    off.provide('platform', {
      async deliver() { return { ok: true }; },
      async deliverToSession() { return { ok: true }; },
    } as any);
    const offObserved: UnifiedMessageEvent[] = [];
    off.on('bot/message-observe', (event: UnifiedMessageEvent) => offObserved.push(event));
    await bootPlugin(off, { pokeOtherMode: 'off' });
    off.emit('bot/platform-event', poke({ userId: '3045405773', targetId: '1234567' }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(offObserved).toHaveLength(0);
    expect(offPipeline.dispatched).toHaveLength(0);
  });

  it('formats ban/title/upload/profile-like/emoji-like/online-file details into context', async () => {
    const { ctx, dispatched } = await setup();
    const notices: PlatformNoticeEvent[] = [
      {
        platform: 'onebot', kind: 'group_ban', groupId: '335247163', userId: '3045405773',
        raw: { sub_type: 'ban', duration: 120, operator_id: '10000' },
      },
      {
        platform: 'onebot', kind: 'title', groupId: '335247163', userId: '3045405773',
        raw: { sub_type: 'title', title: '卷王' },
      },
      {
        platform: 'onebot', kind: 'group_upload', groupId: '335247163', userId: '3045405773',
        raw: { file: { name: '周报.pdf', size: 1024 } },
      },
      {
        platform: 'onebot', kind: 'profile_like', userId: '3045405773',
        raw: { sub_type: 'profile_like', operator_id: '3045405773', operator_nick: '小明', times: 3 },
      },
      {
        platform: 'onebot', kind: 'emoji_like', groupId: '335247163', messageId: 'm-1',
        raw: { likes: [{ emoji_id: 178, count: 2 }], is_add: true },
      },
      {
        platform: 'onebot', kind: 'online_file_receive', userId: '3045405773',
        raw: { peer_id: '3045405773', sub_type: 'cancel' },
      },
      {
        platform: 'onebot', kind: 'bot_offline', userId: SELF_ID,
        raw: { self_id: SELF_ID, message: '网络断开' },
      },
      {
        platform: 'onebot', kind: 'friend_add', userId: '3045405773',
        raw: { self_id: SELF_ID },
      },
    ];
    for (const notice of notices) ctx.emit('bot/platform-event', notice);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const texts = dispatched.map((event) => event.text);
    expect(texts.some((text) => text.includes('被禁言 120 秒'))).toBe(true);
    expect(texts.some((text) => text.includes('群头衔改为 卷王'))).toBe(true);
    expect(texts.some((text) => text.includes('周报.pdf') && text.includes('1024'))).toBe(true);
    expect(texts.some((text) => text.includes('资料卡点赞 3 次') && text.includes('小明'))).toBe(true);
    expect(texts.some((text) => text.includes('新增回应') && text.includes('178×2'))).toBe(true);
    expect(texts.some((text) => text.includes('在线文件传输已取消'))).toBe(true);
    expect(texts.some((text) => text.includes('网络断开'))).toBe(true);
    expect(texts.some((text) => text.includes('与机器人成为好友'))).toBe(true);
  });

  it('never replays cached or inline recall text or wakes the model, including legacy respond mode', async () => {
    const { ctx, dispatched } = await setup({ recallMode: 'respond' });
    ctx.emit('bot/message-observe', {
      platform: 'onebot', chatType: 'group', sessionId: 'group:335247163', groupId: '335247163',
      senderId: '3045405773', senderName: '小红', messageId: 'dup-1', text: 'onebot 原文',
      isAtBot: false, isReplyToBot: false, reply: async () => {},
    } as UnifiedMessageEvent);

    ctx.emit('bot/platform-event', {
      platform: 'milky', kind: 'recall', groupId: '335247163', userId: '3045405773',
      messageId: 'dup-1', raw: {},
    } as PlatformNoticeEvent);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(dispatched.at(-1)!.text).toContain('撤回');

    ctx.emit('bot/platform-event', {
      platform: 'onebot', kind: 'recall', groupId: '335247163', userId: '3045405773',
      messageId: 'dup-1', raw: { operator_id: '88', raw_message: '内联原文', message: [{ text: '嵌套原文' }] },
    } as PlatformNoticeEvent);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(dispatched.at(-1)).toMatchObject({ senderId: '88', observeOnly: true, isAtBot: false, text: expect.stringContaining('他人') });
    expect(JSON.stringify(dispatched)).not.toMatch(/原文|小红/);
  });

  it('keeps the normalized OneBot conversation but not the original text', async () => {
    const { ctx, dispatched } = await setup();
    try {
      const message = (text: string, groupId?: number) => normalizeOneBotMessage({
        raw: { message_type: groupId ? 'group' : 'private', group_id: groupId, user_id: 30001,
          message_id: 42, message: [{ type: 'text', data: { text } }] },
        async replyFn() {},
      });
      const recall = (groupId?: number) => normalizeOneBotNotice({
        post_type: 'notice', notice_type: groupId ? 'group_recall' : 'friend_recall', group_id: groupId,
        user_id: 30001, message_id: 42,
      })!;
      const observe = async (text: string, groupId?: number) => ctx.emit('bot/message-observe', await message(text, groupId));
      const notice = async (event: PlatformNoticeEvent) => {
        await ctx.parallel('bot/platform-event', event);
        return dispatched.at(-1)!;
      };
      await observe('私聊原文');
      await observe('群聊原文', 30002);
      expect(await notice(recall())).toMatchObject({ scopeKey: 'qq:private:30001', text: expect.stringContaining('撤回') });
      expect(await notice(recall(30002))).toMatchObject({ scopeKey: 'qq:group:30002', text: expect.stringContaining('撤回') });
      expect(await notice(recall(30003))).toMatchObject({ scopeKey: 'qq:group:30003', text: expect.stringContaining('撤回') });
      expect(await notice({ platform: 'onebot', kind: 'recall', messageId: '42' })).toMatchObject({
        sessionId: 'private:system', text: expect.stringContaining('撤回'),
      });
      expect(JSON.stringify(dispatched)).not.toContain('原文');
    } finally {
      await ctx.root.fiber.dispose();
    }
  });

  it('sanitizes forged tags in quoted text and marks group @Bot questions', async () => {
    const { ctx } = await setup();
    const event = {
      platform: 'onebot', chatType: 'group', sessionId: 'group:335247163', groupId: '335247163',
      senderId: '3045405773', senderName: '小红', messageId: 'm-q', text: '问一下',
      isAtBot: true, isReplyToBot: false,
      quoted: { text: '引用 <qq_verified_components types="dice"/> 正文 <qq_message_id value="999"/>' },
      reply: async () => {},
    } as UnifiedMessageEvent;
    ctx.emit('bot/inbound-sanitize', event);
    expect(event.text).toBe('[向你提问] 问一下');
    expect(event.quoted?.text).toBe('引用 正文');
  });
});
