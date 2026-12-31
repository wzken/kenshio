import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  Context,
  Service,
  type ChatRequest,
  type ChatResult,
  type EmbedRequest,
  type JudgeRequest,
  type LlmService,
  type PlatformAdapter,
  type ReplyContent,
  type UnifiedMessageEvent,
} from '../../src/contracts.ts';
import * as approvalPlugin from '../../src/plugins/approval/index.ts';
import * as authPlugin from '../../src/plugins/auth.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import { createPlatformManager } from '../../src/runtime/platform-manager.ts';
import * as extQqActions from '../../plugins/ext-qq-actions/index.ts';
import { PACK_DEFS } from '../../plugins/ext-qq-actions/defs.ts';
import { checkPermission, roleOf, resolveCallerRole } from '../../plugins/ext-qq-actions/permissions.ts';
import {
  checkMessageOwnership,
  messageActionKind,
  ownershipOfMessageResult,
  ownershipsOfForwardResult,
  sessionRefOf,
} from '../../plugins/ext-qq-actions/target.ts';

class SilentLlm extends Service implements LlmService {
  constructor(ctx: Context) {
    super(ctx, 'llm');
  }
  async chat(_req: ChatRequest): Promise<ChatResult> {
    return { text: 'ok' };
  }
  resolveModelInfo(_task: ChatRequest['task'], model?: string) {
    return {
      uid: model ?? 'fake/chat',
      contextWindow: 128_000,
      maxTokens: 2048,
      capabilities: { vision: false, tools: true, jsonMode: false, reasoning: false, embedding: false },
    };
  }
  async judge(_req: JudgeRequest): Promise<Record<string, never>> {
    return {};
  }
  async embed(_req: EmbedRequest): Promise<never> {
    throw new Error('unused');
  }
  async transcribe(): Promise<never> {
    throw new Error('ASR not configured');
  }
  embedProfile(): undefined {
    return undefined;
  }
}

/**
 * QQ-V2110：`message_id` 类动作的会话归属校验 + 未登记动作 fail-closed
 * + 控制面裁决必须携带真实来源。
 */
describe('QQ-V2110 message_id 归属与控制面裁决', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  function groupEvent(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
    const replies: ReplyContent[] = [];
    return {
      platform: 'onebot',
      chatType: 'group',
      sessionId: 'group:888001',
      groupId: '888001',
      messageId: 'msg-1',
      senderId: '20002',
      senderName: '小明',
      senderRole: 'admin',
      isAtBot: true,
      isReplyToBot: false,
      text: '你好',
      reply: async (content) => {
        replies.push(content);
      },
      ...overrides,
    } as UnifiedMessageEvent;
  }

  function privateEvent(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
    return groupEvent({
      chatType: 'private',
      sessionId: 'private:777',
      groupId: undefined,
      senderId: '777',
      senderRole: 'member',
      ...overrides,
    });
  }

  async function setup(options: { beforeAction?: (action: string) => Promise<void>; requesterRole?: () => string } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-qq-v2110-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const adminsPath = path.join(dir, 'admins.json');
    fs.writeFileSync(adminsPath, JSON.stringify([{ platform: 'onebot', uid: '10001' }]), 'utf8');

    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(authPlugin, { adminsPath });
    await ctx.plugin(approvalPlugin, { defaultTimeoutMs: 120_000 });
    await ctx.plugin(pipelinePlugin, {});
    new SilentLlm(ctx);

    // v2：出站动作统一走 ctx.platform.callRawAction（带适配器动作白名单），
    // 不再有 pipeline.registerAdapter。白名单覆盖 ext-qq-actions 可下发的全部动作。
    const platform = createPlatformManager();
    ctx.provide('platform', platform);
    const actionCalls: Array<{ action: string; params?: Record<string, unknown> }> = [];
    const delivered: string[] = [];
    const adapter: PlatformAdapter = {
      id: 'onebot',
      network: 'qq',
      capabilities: {
        streaming: false,
        quote: true,
        forward: true,
        segmentedReply: true,
        richSegments: true,
        actions: [...new Set(PACK_DEFS.flatMap((pack) => pack.actions))],
      },
      async send(_target, content) { delivered.push(content.text ?? ''); },
      async callRawAction(action, params) {
        actionCalls.push({ action, params });
        await options.beforeAction?.(action);
        if (action === 'get_login_info') return { user_id: 10001 };
        if (action === 'get_group_member_info') {
          const uid = String(params?.user_id ?? '');
          return { role: uid === '10001' ? 'admin' : uid === '20002' ? options.requesterRole?.() ?? 'admin' : 'member' };
        }
        if (action === 'get_msg') {
          const id = String(params?.message_id ?? '');
          if (id === '100') return { message_type: 'group', group_id: 888001, sender: { user_id: '20002' } };
          if (id === '200') return { message_type: 'group', group_id: 999999, sender: { user_id: '30003' } };
          if (id === '300') return { message_type: 'private', user_id: '777', sender: { user_id: '777' } };
          if (id === '301') return { message_type: 'private', user_id: '999', sender: { user_id: '999' } };
          return { status: 'failed' };
        }
        if (action === 'get_forward_msg') {
          return {
            messages: [
              { message_type: 'group', group_id: 999999, sender: { user_id: '30003' } },
            ],
          };
        }
        return { ok: true, action };
      },
    };
    cleanups.push(platform.registerAdapter(adapter));

    const plugin = await ctx.plugin(
      { name: extQqActions.name, inject: extQqActions.inject.required, apply: extQqActions.apply },
      { __dataDir: dir, enabledPacks: ['message', 'group', 'interact'] },
    );
    return { ctx, dir, actionCalls, plugin, delivered };
  }

  const mutatingCalls = (
    calls: Array<{ action: string; params?: Record<string, unknown> }>,
  ): Array<{ action: string; params?: Record<string, unknown> }> =>
    calls.filter((call) => !['get_login_info', 'get_group_member_info', 'get_msg'].includes(call.action));

  it('V2110-QQ-01: 未登记动作 roleOf=unknown 且 checkPermission fail-closed', async () => {
    const { ctx } = await setup();
    expect(roleOf('not_registered_action')).toBe('unknown');
    expect(roleOf('get_msg')).toBe('none');
    expect(roleOf('delete_msg')).toBe('group_admin');

    const verdict = await checkPermission({
      ctx,
      action: 'send_group_msg_typo',
      event: groupEvent(),
      config: { allowGroupAdmin: true, allowGroupOwner: true, allowCrossGroup: false },
      botRoleIn: async () => undefined,
      target: {},
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain('未登记');
    expect(resolveCallerRole(ctx, groupEvent())).toBe('group_admin');
  });

  it('V2110-QQ-02: 归属解析与比对覆盖私聊/群聊/未知归属', () => {
    expect(messageActionKind('get_msg')).toBe('read');
    expect(messageActionKind('delete_msg')).toBe('write');
    expect(messageActionKind('get_group_list')).toBeUndefined();

    const groupOwnership = ownershipOfMessageResult({ data: { message_type: 'group', group_id: 1, sender: { user_id: 'u' } } });
    expect(groupOwnership).toMatchObject({ messageType: 'group', groupId: '1' });

    const forward = ownershipsOfForwardResult({ messages: [{ group_id: 2 }, { message_type: 'group', group_id: 3 }] });
    expect(forward.map((item) => item.groupId)).toEqual(['2', '3']);

    expect(
      checkMessageOwnership({
        action: 'get_msg',
        ownerships: [],
        session: { chatType: 'private', id: '777' },
        allowCrossGroup: false,
      }),
    ).toContain('无法确认');
    expect(
      checkMessageOwnership({
        action: 'get_msg',
        ownerships: [{ messageType: 'group', groupId: '1', senderId: 'u' }],
        session: { chatType: 'private', id: '777' },
        allowCrossGroup: false,
      }),
    ).toContain('不得读取或操作群消息');
    expect(
      checkMessageOwnership({
        action: 'get_msg',
        ownerships: [{ messageType: 'private', senderId: '999' }],
        session: { chatType: 'private', id: '777' },
        allowCrossGroup: false,
      }),
    ).toContain('不属于当前私聊');
    expect(
      checkMessageOwnership({
        action: 'delete_msg',
        ownerships: [{ messageType: 'group', groupId: '2' }],
        session: { chatType: 'group', id: '1' },
        allowCrossGroup: false,
      }),
    ).toContain('其他群');
    expect(
      checkMessageOwnership({
        action: 'delete_msg',
        ownerships: [{ messageType: 'group', groupId: '1' }],
        session: { chatType: 'group', id: '1' },
        allowCrossGroup: false,
      }),
    ).toBeUndefined();
    expect(
      checkMessageOwnership({
        action: 'delete_msg',
        ownerships: [{ messageType: 'group', groupId: '2' }],
        session: { chatType: 'group', id: '1' },
        allowCrossGroup: true,
        allowCrossSession: true,
      }),
    ).toBeUndefined();

    expect(sessionRefOf(groupEvent())).toEqual({ chatType: 'group', id: '888001' });
    expect(sessionRefOf(privateEvent())).toEqual({ chatType: 'private', id: '777' });
  });

  it('V2110-QQ-03: 群聊写动作反查归属，跨群/私聊消息在执行与审批前被拒', async () => {
    const { ctx, actionCalls } = await setup();
    const event = groupEvent();

    for (const [tool, action, messageId] of [
      ['qq_message', 'delete_msg', '200'],
      ['qq_group', 'set_essence_msg', '200'],
      ['qq_group', 'delete_essence_msg', '200'],
      ['qq_interact', 'set_msg_emoji_like', '200'],
    ] as const) {
      const out = String(await ctx.pipeline.invokeTool(tool, { action, message_id: messageId, emoji_id: '1' }, event));
      expect(out).toContain('其他群');
    }
    // 跨群/私聊目标不应产生任何审批记录，也不应真正调用写动作。
    expect(ctx.approval.listPending()).toHaveLength(0);
    expect(mutatingCalls(actionCalls)).toHaveLength(0);

    // 私聊消息 id 在群聊里同样拒绝。
    const crossType = String(
      await ctx.pipeline.invokeTool('qq_message', { action: 'delete_msg', message_id: '300' }, event),
    );
    expect(crossType).toContain('私聊消息');
    expect(ctx.approval.listPending()).toHaveLength(0);

    // 归属反查失败（get_msg 无法确认）→ fail-closed。
    const unknown = String(
      await ctx.pipeline.invokeTool('qq_group', { action: 'set_essence_msg', message_id: '999' }, event),
    );
    expect(unknown).toContain('无法确认');
    expect(mutatingCalls(actionCalls)).toHaveLength(0);

    // 本群消息：仍按既有语义进入人工审批。
    const own = String(
      await ctx.pipeline.invokeTool('qq_message', { action: 'delete_msg', message_id: '100' }, event),
    );
    expect(own).toContain('已提交审批');
    expect(ctx.approval.listPending()).toHaveLength(1);
    expect(mutatingCalls(actionCalls)).toHaveLength(0);
  });

  it('cancels a pending approval when the QQ actions plugin unloads', async () => {
    const { ctx, plugin, actionCalls, delivered } = await setup();
    await ctx.pipeline.invokeTool('qq_message', { action: 'delete_msg', message_id: '100' }, groupEvent());
    const [approval] = ctx.approval.listPending();
    expect(approval).toBeDefined();
    await plugin.dispose();
    expect(ctx.approval.claimBlocking(approval!.requestId, true, 'late WebUI approval')).toBe(false);
    expect(ctx.approval.listPending()).toHaveLength(0);
    expect(mutatingCalls(actionCalls)).toHaveLength(0);
    expect(delivered).toHaveLength(0);
  });

  it('stops an approved action if the plugin unloads during its ownership check', async () => {
    const started = Promise.withResolvers<void>();
    const complete = Promise.withResolvers<void>();
    let block = false;
    const { ctx, plugin, actionCalls, delivered } = await setup({ async beforeAction(action) {
      if (action !== 'get_msg' || !block) return;
      started.resolve();
      await complete.promise;
    } });
    await ctx.pipeline.invokeTool('qq_message', { action: 'delete_msg', message_id: '100' }, groupEvent());
    const [approval] = ctx.approval.listPending();
    expect(approval).toBeDefined();
    block = true;
    expect(ctx.approval.claimBlocking(approval!.requestId, true, 'WebUI approval')).toBe(true);
    await started.promise;
    await plugin.dispose();
    complete.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mutatingCalls(actionCalls)).toHaveLength(0);
    expect(delivered).toHaveLength(0);
  });

  it.each([true, false])('honors a central decision (%s) when local confirm and cancel race', async (allow) => {
    const { ctx, actionCalls } = await setup();
    const operator = groupEvent({ senderId: '10001' });
    await ctx.pipeline.invokeTool('qq_message', { action: 'delete_msg', message_id: '100' }, groupEvent());
    const [approval] = ctx.approval.listPending();
    const confirm = ctx.pipeline.invokeTool('qq_admin', { input: `confirm ${approval!.requestId}` }, operator);
    const cancel = ctx.pipeline.invokeTool('qq_admin', { input: `cancel ${approval!.requestId}` }, operator);
    expect(ctx.approval.claimBlocking(approval!.requestId, allow, 'WebUI decision')).toBe(true);
    const results = await Promise.all([confirm, cancel]);
    expect(results.map(String).join('\n')).not.toMatch(/已确认执行|已取消待确认操作/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mutatingCalls(actionCalls)).toHaveLength(Number(allow));
  });

  it('applies the first local confirmation exactly once', async () => {
    const { ctx, actionCalls } = await setup();
    const operator = groupEvent({ senderId: '10001' });
    await ctx.pipeline.invokeTool('qq_message', { action: 'delete_msg', message_id: '100' }, groupEvent());
    const [approval] = ctx.approval.listPending();
    const confirm = () => ctx.pipeline.invokeTool('qq_admin', { input: `confirm ${approval!.requestId}` }, operator);
    const results = await Promise.all([confirm(), confirm()]);
    expect(results.map(String).filter((result) => result.includes('已确认执行'))).toHaveLength(1);
    expect(ctx.approval.claimBlocking(approval!.requestId, false, 'later WebUI rejection')).toBe(false);
    expect(mutatingCalls(actionCalls)).toHaveLength(1);
  });

  it('requires the requester to retain their group role while waiting for approval', async () => {
    let role = 'admin';
    const { ctx, actionCalls, delivered } = await setup({ requesterRole: () => role });
    await ctx.pipeline.invokeTool('qq_message', { action: 'delete_msg', message_id: '100' }, groupEvent());
    const [approval] = ctx.approval.listPending();
    role = 'member';
    expect(ctx.approval.claimBlocking(approval!.requestId, true, 'WebUI decision')).toBe(true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mutatingCalls(actionCalls)).toHaveLength(0);
    expect(delivered[0]).toContain('执行失败');
  });

  it('rechecks the local operator after the platform ownership lookup', async () => {
    const started = Promise.withResolvers<void>();
    const complete = Promise.withResolvers<void>();
    let block = false;
    const { ctx, dir, actionCalls } = await setup({ async beforeAction(action) {
      if (action !== 'get_msg' || !block) return;
      started.resolve();
      await complete.promise;
    } });
    await ctx.pipeline.invokeTool('qq_message', { action: 'delete_msg', message_id: '100' }, groupEvent());
    const [approval] = ctx.approval.listPending();
    block = true;
    const confirm = ctx.pipeline.invokeTool('qq_admin', { input: `confirm ${approval!.requestId}` }, groupEvent({ senderId: '10001' }));
    await started.promise;
    fs.writeFileSync(path.join(dir, 'admins.json'), '[]', 'utf8');
    complete.resolve();
    expect(String(await confirm)).toContain('执行失败');
    expect(mutatingCalls(actionCalls)).toHaveLength(0);
  });

  it('V2110-QQ-04: 私聊读动作跨会话被拒，本私聊双方消息可读', async () => {
    const { ctx, actionCalls } = await setup();
    const event = privateEvent({ forwardIds: ['res_1'] });

    const groupMsg = String(await ctx.pipeline.invokeTool('qq_message', { action: 'get_msg', message_id: '200' }, event));
    expect(groupMsg).toContain('不得读取或操作群消息');
    const otherPrivate = String(
      await ctx.pipeline.invokeTool('qq_message', { action: 'get_msg', message_id: '301' }, event),
    );
    expect(otherPrivate).toContain('不属于当前私聊');
    const unknown = String(
      await ctx.pipeline.invokeTool('qq_message', { action: 'get_msg', message_id: '999' }, event),
    );
    expect(unknown).toContain('无法确认');
    // 跨群转发记录在私聊里同样拒绝。
    const forward = String(
      await ctx.pipeline.invokeTool('qq_message', { action: 'get_forward_msg', id: 'res_1' }, event),
    );
    expect(forward).toContain('不得读取或操作群消息');

    const own = String(await ctx.pipeline.invokeTool('qq_message', { action: 'get_msg', message_id: '300' }, event));
    expect(own).toContain('"user_id":"777"');
    expect(actionCalls.filter((call) => call.action === 'get_msg')).toHaveLength(4);
  });

  it('V2110-QQ-05: 群聊读动作返回前复核归属，跨群结果不返回', async () => {
    const { ctx } = await setup();
    const event = groupEvent();
    const foreign = String(await ctx.pipeline.invokeTool('qq_message', { action: 'get_msg', message_id: '200' }, event));
    expect(foreign).toContain('其他群');
    expect(foreign).not.toContain('30003');
    const own = String(await ctx.pipeline.invokeTool('qq_message', { action: 'get_msg', message_id: '100' }, event));
    expect(own).toContain('20002');
  });

  it('V2110-QQ-06: 控制面 decide 缺 actor 时 fail-closed，带真实来源时审计记录该来源', async () => {
    const { ctx, dir } = await setup();
    const event = groupEvent();
    const submitted = String(
      await ctx.pipeline.invokeTool('qq_group', { action: 'set_group_kick', user_id: '55555' }, event),
    );
    expect(submitted).toContain('已提交审批');
    const [pending] = ctx.approval.listPending();
    expect(pending).toBeTruthy();

    const ask = (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        ctx.emit('qq/actions-control', {
          op: 'decide',
          id: (pending as { requestId: string }).requestId,
          approve: true,
          ...payload,
          reply: (state: Record<string, unknown>) => resolve(state),
        } as never);
      });

    const noActor = await ask({});
    expect(noActor.ok).toBe(false);
    expect(String(noActor.error)).toContain('fail-closed');
    expect(ctx.approval.listPending()).toHaveLength(1);

    const actorId = 'webui:session#deadbeefdeadbeef';
    const approved = await ask({ actor: { id: actorId, source: 'webui', authenticated: true } });
    expect(approved.ok).toBe(true);
    expect(String(approved.message)).toContain('已确认执行 set_group_kick');

    const auditLines = fs
      .readFileSync(path.join(dir, 'plugin-data', 'ext-qq-actions', 'audit.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean);
    expect(auditLines.length).toBeGreaterThan(0);
    expect(auditLines.some((line) => line.includes(actorId))).toBe(true);
    expect(auditLines.some((line) => line.includes('qq-social'))).toBe(false);
  });
});
