import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Context, type UnifiedMessageEvent } from '../../src/contracts.ts';
import * as pipeline from '../../src/engine/pipeline.ts';
import { LlmRouterService } from '../../src/plugins/llm-router.ts';
import * as storage from '../../src/plugins/storage-sqlite/index.ts';
import * as observability from '../../plugins/ext-observability.ts';

describe('管理员私聊 /stats 的被动运行提示', () => {
  let ctx: Context;
  const event = (): UnifiedMessageEvent => ({
    platform: 'onebot', chatType: 'private', sessionId: 'private:admin', senderId: 'admin', senderName: 'Admin',
    isAtBot: false, isReplyToBot: false, text: '/stats', reply: vi.fn(),
  });
  const stats = async (changes: Partial<UnifiedMessageEvent> = {}) => {
    const reply = vi.fn<UnifiedMessageEvent['reply']>();
    expect(await ctx.pipeline.handleControl({ ...event(), ...changes, reply })).toBe(true);
    expect(reply).toHaveBeenCalledOnce();
    return String(reply.mock.calls[0]![0]);
  };
  const fail = (modelUid: string, code?: string) => ctx.emit('llm/attempt', {
    modelUid, success: false, code, latencyMs: 50, sessionId: 'private:do-not-show', callerId: 'private-caller',
  });
  const recover = (modelUid: string) => ctx.emit('llm/attempt', { modelUid, success: true, latencyMs: 20 });

  beforeEach(async () => {
    ctx = new Context();
    ctx.provide('auth', { isAdmin: ({ senderId }: UnifiedMessageEvent) => senderId === 'admin' });
    ctx.provide('webui', { registerRoute: vi.fn() });
    await ctx.plugin(storage, { dataDir: '', dbPath: ':memory:' });
    await ctx.plugin(pipeline);
    await ctx.plugin(observability, { enableTrace: false });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx.root.fiber.dispose();
  });

  it('保留群内原统计，只允许真人管理员私聊读取额外提示，策略不能对模型开放', async () => {
    const connections = vi.fn(() => []);
    ctx.provide('adapterLifecycle', { connections });
    fail('a/chat', 'AUTH');
    ctx.pipeline.setToolPolicy('obs_stats', { adminOnly: false, resident: true, triggers: ['stats'] });
    expect(ctx.pipeline.isSlashOnlyCommand('/stats')).toBe(true);
    expect(ctx.pipeline.selectTools(event(), { decidedBy: {} }, true).tools.map(t => t.name)).not.toContain('obs_stats');
    await expect(ctx.pipeline.invokeTool('obs_stats', {}, event())).rejects.toThrow('human slash');
    expect(await stats({ senderId: 'other', senderRole: 'owner' })).not.toContain('今日统计');
    expect(await stats({ synthetic: true })).not.toContain('今日统计');
    const group = await stats({ chatType: 'group', sessionId: 'group:1' });
    expect(group).toContain('今日统计');
    expect(group).not.toMatch(/运行提示|a\/chat|鉴权/);
    expect(connections).not.toHaveBeenCalled();
    expect(await stats()).toContain('a/chat · 鉴权失败');
    expect(connections).toHaveBeenCalledOnce();
  });

  it('按具体模型和原因合并尝试；备用成功不抹掉主模型，原模型成功立即消除', async () => {
    fail('a/chat', 'RATE_LIMIT');
    fail('b/chat', 'TRANSPORT');
    expect(await stats()).toContain('暂无需要处理');
    fail('a/chat', 'RATE_LIMIT');
    fail('a/chat', 'RATE_LIMIT');
    fail('b/chat', 'TIMEOUT');
    fail('c/chat', 'QUOTA');
    recover('d/chat');
    const result = await stats();
    expect(result.match(/a\/chat/g)).toHaveLength(1);
    expect(result).toMatch(/a\/chat.*上游限流.*3 次/);
    expect(result).toMatch(/b\/chat.*连接失败或超时.*2 次/);
    expect(result).toContain('c/chat · 额度不足');
    expect(result).not.toMatch(/private:do-not-show|private-caller|鉴权失败/);
    recover('a/chat');
    expect(await stats()).not.toContain('a/chat');
    expect(await stats()).toContain('b/chat');
    recover('b/chat');
    recover('c/chat');
    expect(await stats()).toContain('暂无需要处理');
  });

  it('接通路由的真实事件：结构化 403 拒绝、401、429 和网络错误互不混淆，查询不触发额外请求', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: { code: 'content_filter', param: 'prompt' } }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ error: { message: 'canary' } }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({}, { status: 429 }))
      .mockResolvedValueOnce(Response.json({}, { status: 429 }))
      .mockRejectedValue(new Error('canary'));
    const router = new LlmRouterService(ctx, { retryCount: 0, fetchImpl, endpointsConfig: {
      schemaVersion: 3, embedProfiles: {}, overrides: {}, ignoredUids: [],
      endpoints: [{ id: 'ep', protocol: 'openai', baseUrl: 'https://fixture.invalid', apiKey: 'sk-canary' }],
      roles: { chat: { primary: 'ep/main' } },
    } });
    const chat = (uid: string) => router.chat({ task: 'chat', model: { uid }, sessionId: 'canary',
      messages: [{ role: 'user', content: 'canary' }] });
    await expect(chat('ep/main')).rejects.toMatchObject({ code: 'CONTENT_FILTER' });
    const neutral = await stats();
    expect(neutral).toContain('上游内容拒绝');
    expect(neutral).not.toContain('鉴权失败');
    await expect(chat('ep/main')).rejects.toMatchObject({ code: 'AUTH' });
    for (let i = 0; i < 2; i++) await expect(chat('ep/main')).rejects.toMatchObject({ code: 'RATE_LIMIT' });
    for (let i = 0; i < 2; i++) await expect(chat('ep/main')).rejects.toMatchObject({ code: 'TRANSPORT' });
    const result = await stats();
    expect(result).toMatch(/ep\/main.*鉴权失败.*上游限流.*连接失败或超时/);
    expect(result).not.toContain('canary');
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  it('按请求解释拒绝，任意多次单用户拒绝不升级；旧事件、取消、参数和异常文字都不推测', async () => {
    for (const filterStage of ['input', 'input', 'output', 'unknown'] as const) {
      ctx.emit('llm/attempt', { modelUid: 'hidden/chat', sessionId: 'private:only', success: false,
        latencyMs: 4, code: 'CONTENT_FILTER', filterStage });
    }
    for (const code of [undefined, 'ABORTED', 'CONTEXT_OVERFLOW', 'INVALID_REQUEST', 'UNKNOWN', 'constructor', 'AUTH sk-canary']) {
      fail('hidden/chat', code);
      fail('hidden/chat', code);
    }
    ctx.emit('bot/trace', { sessionId: 'private:only', droppedTools: 0, stages: [{ name: 'llm', note: 'timeout 401', ms: 1 }] });
    const result = await stats();
    expect(result).toContain('暂无需要处理');
    expect(result).toContain('上游内容拒绝（输入 2 次、生成 1 次、阶段未明 1 次）');
    expect(result).not.toMatch(/hidden|canary|private:only|401|鉴权失败|连接失败/);
  });

  it('不把过期尝试拼成故障，无新证据时自动淡出，不因统计库读取失败漏掉提示', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    fail('a/chat', 'SERVER');
    clock.mockReturnValue(now + 300_001);
    fail('a/chat', 'SERVER');
    expect(await stats()).toContain('暂无需要处理');
    fail('a/chat', 'SERVER');
    fail('a/chat', 'CONTENT_FILTER');
    ctx.storage.db.exec('DROP TABLE usage_metrics');
    const failure = await stats();
    expect(failure).toContain('统计读取失败');
    expect(failure).toContain('a/chat · 上游服务异常');
    clock.mockReturnValue(now + 600_002);
    expect(await stats()).not.toMatch(/a\/chat|内容拒绝/);
  });

  it('仅用明确离线通知和当前快照交叉确认账号状态；恢复、停用和删除不会留下告警', async () => {
    const rows = [
      { adapter: 'onebot-work', state: 'unavailable', name: 'private-name' },
      { adapter: 'onebot-other', state: 'unavailable', name: 'private-name' },
      { adapter: 'telegram', state: 'retrying', name: 'private-name' },
      { adapter: 'telegram-old', state: 'disabled', name: 'private-name' },
    ];
    const connections = vi.fn(() => rows);
    ctx.provide('adapterLifecycle', { connections });
    const send = vi.fn();
    ctx.provide('platform', { callRawAction: send, deliver: send, deliverToSession: send });
    ctx.provide('llm', { chat: send, judge: send });
    const offline = { platform: 'onebot-work', kind: 'bot_offline', raw: { message: 'private-error' } };
    ctx.emit('bot/platform-event', offline);
    ctx.emit('bot/platform-event', offline);
    expect(connections).not.toHaveBeenCalled();
    const report = await stats();
    expect(report.match(/onebot-work/g)).toHaveLength(1);
    expect(report).toContain('onebot-work 账号上报离线');
    expect(report).toContain('onebot-other 接入未就绪');
    expect(report).toContain('telegram 正在重连');
    expect(report).not.toMatch(/telegram-old|private-|密钥失效/);
    ctx.emit('platform/delivery-ready', 'onebot-work');
    expect(await stats()).not.toContain('上报离线');
    rows.splice(1);
    rows[0]!.state = 'connected';
    expect(await stats()).toContain('暂无需要处理');
    connections.mockImplementationOnce(() => { throw new Error('private-error'); });
    expect(await stats()).toContain('暂时读不到机器人连接状态');
    expect(send).not.toHaveBeenCalled();
  });

  it('限制摘要长度，遮蔽 URL、密钥和可注入的标识，不输出异常原文', async () => {
    for (let i = 0; i < 7; i++) fail(`m${i}/chat`, 'AUTH');
    for (const uid of ['https://login:canary@host/token', 'ep/sk-canary', 'a/chat\ncanary']) fail(uid, 'AUTH');
    const result = await stats();
    expect(result).toContain('另有 4 项');
    expect(result.match(/已隐藏标识/g)).toHaveLength(3);
    expect(result).not.toContain('canary');
  });
});
