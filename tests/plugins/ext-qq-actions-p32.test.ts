import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  Context,
  type PendingApproval,
  type PlatformAdapter,
  type ReplyContent,
  type UnifiedMessageEvent,
  type UtteranceInput,
} from '../../src/contracts.ts';
import * as approvalPlugin from '../../src/plugins/approval/index.ts';
import * as authPlugin from '../../src/plugins/auth.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import { createPlatformManager } from '../../src/runtime/platform-manager.ts';
import * as extQqActions from '../../plugins/ext-qq-actions/index.ts';
import {
  DEFAULT_PACKS,
  PACK_DEFS,
  formatPagedResult,
} from '../../plugins/ext-qq-actions/defs.ts';
import { resolveCallerRole, roleOf as permissionRoleOf } from '../../plugins/ext-qq-actions/permissions.ts';
import {
  assertControlledMedia,
  buildMessage,
  createParamBuilder,
  isSafeStructuredMessage,
  type HostAddressResolver,
} from '../../plugins/ext-qq-actions/params.ts';
import { workspaceDirOf } from '../../plugins/ext-workspace.ts';
import { verifyResultBinding } from '../../plugins/ext-qq-actions/target.ts';

const cleanups: Array<() => Promise<void> | void> = [];
const resolvePublicHost = async (): Promise<readonly string[]> => ['93.184.216.34'];
const resolveLoopbackHost = async (): Promise<readonly string[]> => ['127.0.0.1'];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

type ActionCall = { action: string; params?: Record<string, unknown> };

interface SetupOptions {
  enabledPacks?: string[];
  allowCrossGroup?: boolean;
  allowGroupAdmin?: boolean;
  allowGroupOwner?: boolean;
  botRole?: 'owner' | 'admin' | 'member';
  appName?: string;
  memberRoles?: Record<string, string>;
  resolveHosts?: HostAddressResolver;
  callAction?: (action: string, params?: Record<string, unknown>) => Promise<unknown> | unknown;
}

function makeEvent(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
  const replies: ReplyContent[] = [];
  return {
    platform: 'onebot',
    chatType: 'group',
    sessionId: 'group:888001',
    scopeKey: 'qq:group:888001',
    groupId: '888001',
    messageId: 'msg-1',
    senderId: '20002',
    senderName: '小明',
    senderRole: 'member',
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
  return makeEvent({
    chatType: 'private',
    sessionId: 'private:777',
    scopeKey: 'qq:private:777',
    groupId: undefined,
    senderId: '777',
    senderRole: 'member',
    ...overrides,
  });
}

function adminEvent(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
  return makeEvent({ senderId: '10001', senderRole: 'member', ...overrides });
}

async function setup(options: SetupOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-qq-p32-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'admins.json'), JSON.stringify([{ platform: 'onebot', uid: '10001' }]), 'utf8');

  const ctx = new Context();
  cleanups.push(() => ctx.root.fiber.dispose());
  await ctx.plugin(authPlugin, { adminsPath: path.join(dir, 'admins.json') });
  await ctx.plugin(approvalPlugin, { defaultTimeoutMs: 120_000 });
  await ctx.plugin(pipelinePlugin, {});

  const atoms: UtteranceInput[] = [];
  ctx.provide('cognitive', {
    appendUtterance(input: UtteranceInput) {
      atoms.push(input);
      return { seq: atoms.length, id: `atom-${atoms.length}` };
    },
  } as never);

  const platform = createPlatformManager();
  ctx.provide('platform', platform);
  const actionCalls: ActionCall[] = [];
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
    async send() {},
    async callRawAction(action, params) {
      actionCalls.push({ action, params });
      if (options.callAction) return options.callAction(action, params);
      if (action === 'get_login_info') return { user_id: 10001 };
      if (action === 'get_group_member_info') {
        const uid = String(params?.user_id ?? '');
        if (uid === '10001') return { role: options.botRole ?? 'owner' };
        return { role: options.memberRoles?.[uid] ?? 'member' };
      }
      if (action === 'get_version_info') return { app_name: options.appName ?? 'NapCat.Onebot' };
      if (action === 'get_msg') {
        return { message_type: 'group', group_id: 888001, user_id: '20002', sender: { user_id: '20002' } };
      }
      if (action === 'send_group_msg' || action === 'send_private_msg') return { message_id: 4242 };
      return { ok: true, action };
    },
  };
  cleanups.push(platform.registerAdapter(adapter));

  await ctx.plugin(
    { name: extQqActions.name, inject: extQqActions.inject.required, apply: extQqActions.apply },
    {
      __dataDir: dir,
      enabledPacks: options.enabledPacks ?? DEFAULT_PACKS,
      ...(options.allowCrossGroup !== undefined ? { allowCrossGroup: options.allowCrossGroup } : {}),
      ...(options.allowGroupAdmin !== undefined ? { allowGroupAdmin: options.allowGroupAdmin } : {}),
      ...(options.allowGroupOwner !== undefined ? { allowGroupOwner: options.allowGroupOwner } : {}),
    },
  );

  const business = (): ActionCall[] =>
    actionCalls.filter((call) => !['get_login_info', 'get_group_member_info', 'get_version_info', 'get_msg'].includes(call.action));
  const pending = (): PendingApproval[] => ctx.approval.listPending();
  const build = createParamBuilder(ctx, () => {}, {
    dataDir: dir,
    ...(options.resolveHosts ? { resolveHosts: options.resolveHosts } : {}),
  });

  return { ctx, dir, platform, actionCalls, atoms, business, pending, build };
}

describe('P3.2 permissions & target hierarchy', () => {
  it('derives QQ group roles only from non-synthetic events', () => {
    const ctx = new Context();
    const owner = makeEvent({ senderRole: 'owner' });
    expect(resolveCallerRole(ctx, owner)).toBe('group_owner');
    expect(resolveCallerRole(ctx, { ...owner, synthetic: true })).toBe('none');
  });

  it('locks global list/stranger reads to Bot admins while allowing self lookup', async () => {
    const { ctx, actionCalls } = await setup({ enabledPacks: ['status'] });
    const member = makeEvent({ senderId: '20002' });
    for (const [action, args] of [
      ['get_friend_list', {}],
      ['get_group_list', {}],
      ['get_recent_contact', {}],
      ['get_stranger_info', { user_id: '55555' }],
    ] as const) {
      const out = String(await ctx.pipeline.invokeTool('qq_status', { action, ...args }, member));
      expect(out).toContain('仅限 Bot 管理员');
    }
    expect(actionCalls).toHaveLength(0);

    await ctx.pipeline.invokeTool('qq_status', { action: 'get_stranger_info', user_id: '20002' }, member);
    expect(actionCalls.at(-1)).toEqual({ action: 'get_stranger_info', params: { user_id: 20002 } });

    await ctx.pipeline.invokeTool('qq_status', { action: 'get_friend_list' }, adminEvent());
    expect(actionCalls.at(-1)?.action).toBe('get_friend_list');
  });

  it('keeps account actions Bot-admin only and usable from private chat', async () => {
    const { ctx, pending } = await setup({ enabledPacks: ['account'] });
    const memberPrivate = privateEvent();
    await expect(
      ctx.pipeline.invokeTool('qq_account', { action: 'set_online_status', status: 'busy' }, memberPrivate),
    ).rejects.toThrow(/Bot admin/);

    const adminPrivate = privateEvent({ senderId: '10001' });
    const submitted = String(await ctx.pipeline.invokeTool('qq_account', { action: 'set_online_status', status: 'busy' }, adminPrivate));
    expect(submitted).toContain('已提交审批');
    expect(pending()).toHaveLength(1);
  });

  it('requires group_owner for admin/title and Bot admin for leave-group', async () => {
    const { ctx, pending } = await setup({
      enabledPacks: ['group'],
      allowCrossGroup: true,
      botRole: 'owner',
    });
    const groupAdmin = makeEvent({ senderRole: 'admin' });
    const deniedAdmin = String(
      await ctx.pipeline.invokeTool('qq_group', { action: 'set_group_admin', user_id: '30003', enable: true }, groupAdmin),
    );
    expect(deniedAdmin).toContain('群主');

    const owner = makeEvent({ senderRole: 'owner' });
    const ownerSubmit = String(
      await ctx.pipeline.invokeTool('qq_group', { action: 'set_group_admin', user_id: '30003', enable: true }, owner),
    );
    expect(ownerSubmit).toContain('已提交审批');

    const leaveOwner = String(await ctx.pipeline.invokeTool('qq_group', { action: 'set_group_leave' }, owner));
    expect(leaveOwner).toContain('仅限 Bot 管理员');

    // Bot 管理员可从私聊显式指定 group_id 跨群（allowCrossGroup=true）。
    const cross = String(
      await ctx.pipeline.invokeTool(
        'qq_group',
        { action: 'set_group_admin', group_id: '999999', user_id: '30003', enable: true },
        adminEvent({ chatType: 'private', sessionId: 'private:10001', scopeKey: 'qq:private:10001', groupId: undefined }),
      ),
    );
    expect(cross).toContain('已提交审批');
    expect(pending()).toHaveLength(2);
  });

  it('blocks group admins from acting on same-or-higher target roles', async () => {
    const { ctx, pending } = await setup({
      enabledPacks: ['group'],
      botRole: 'owner',
      memberRoles: { '30003': 'admin', '40004': 'member', '50005': 'owner' },
    });
    const groupAdmin = makeEvent({ senderRole: 'admin' });
    const denyAdminTarget = String(
      await ctx.pipeline.invokeTool('qq_group', { action: 'set_group_ban', user_id: '30003', duration: 60 }, groupAdmin),
    );
    expect(denyAdminTarget).toContain('不能操作同级或更高身份');

    const allowMemberTarget = String(
      await ctx.pipeline.invokeTool('qq_group', { action: 'set_group_ban', user_id: '40004', duration: 60 }, groupAdmin),
    );
    expect(allowMemberTarget).toContain('已提交审批');

    const owner = makeEvent({ senderRole: 'owner' });
    const allowOwnerToAdmin = String(
      await ctx.pipeline.invokeTool('qq_group', { action: 'set_group_ban', user_id: '30003', duration: 60 }, owner),
    );
    expect(allowOwnerToAdmin).toContain('已提交审批');

    // Bot 管理员不受目标层级限制（仍走审批）。
    const botOnOwner = String(
      await ctx.pipeline.invokeTool('qq_group', { action: 'set_group_ban', user_id: '50005', duration: 60 }, adminEvent()),
    );
    expect(botOnOwner).toContain('已提交审批');
    expect(pending()).toHaveLength(3);
  });

  it('allows private self-like but keeps liking others Bot-admin only', async () => {
    const { ctx, business } = await setup({ enabledPacks: ['friend'] });
    const self = privateEvent();
    await ctx.pipeline.invokeTool('qq_friend', { action: 'send_like', user_id: '777', times: 1 }, self);
    expect(business()).toEqual([{ action: 'send_like', params: { user_id: 777, times: 1 } }]);

    const other = String(
      await ctx.pipeline.invokeTool('qq_friend', { action: 'send_like', user_id: '30003' }, makeEvent({ senderRole: 'owner' })),
    );
    expect(other).toContain('仅限 Bot 管理员');
  });

  it('binds private pokes to the current peer while allowing self-poke and Bot admins', async () => {
    const { ctx, business } = await setup({ enabledPacks: ['interact'] });
    const privateMember = privateEvent({ senderId: '111', sessionId: 'private:111', scopeKey: 'qq:private:111' });

    for (const action of ['friend_poke', 'send_poke']) {
      const denied = String(
        await ctx.pipeline.invokeTool('qq_interact', { action, user_id: '222' }, privateMember),
      );
      expect(denied).toContain('只能戳当前会话对象');
    }
    expect(business()).toHaveLength(0);

    await ctx.pipeline.invokeTool('qq_interact', { action: 'friend_poke', user_id: '111' }, privateMember);
    const privateAdmin = privateEvent({
      senderId: '10001',
      sessionId: 'private:10001',
      scopeKey: 'qq:private:10001',
    });
    await ctx.pipeline.invokeTool('qq_interact', { action: 'friend_poke', user_id: '222' }, privateAdmin);
    expect(business()).toEqual([
      { action: 'friend_poke', params: { user_id: 111 } },
      { action: 'friend_poke', params: { user_id: 222 } },
    ]);
  });
});

describe('P3.2 params, controlled media & protocol dialect', () => {
  it('keeps qq_message user_id and exposes new file/interact actions', () => {
    const messagePack = PACK_DEFS.find((pack) => pack.pack === 'message');
    expect(messagePack?.props).toHaveProperty('user_id');
    expect(messagePack?.props).toHaveProperty('cursor');
    expect(PACK_DEFS.find((pack) => pack.pack === 'interact')?.actions).toContain('friend_poke');
    expect(PACK_DEFS.find((pack) => pack.pack === 'file')?.actions).toEqual(
      expect.arrayContaining(['create_group_file_folder', 'delete_group_folder', 'move_group_file', 'rename_group_file']),
    );
    expect(PACK_DEFS.find((pack) => pack.pack === 'group')?.actions).not.toContain('send_group_sign');
    expect(PACK_DEFS.find((pack) => pack.pack === 'account')?.props).toHaveProperty('battery_status');
    expect(DEFAULT_PACKS).toContain('friend');
    expect(permissionRoleOf('get_group_list')).toBe('bot_admin');
    expect(permissionRoleOf('get_recent_contact')).toBe('bot_admin');
    expect(permissionRoleOf('set_group_admin')).toBe('group_owner');
    expect(permissionRoleOf('set_group_leave')).toBe('bot_admin');
    expect(permissionRoleOf('upload_private_file')).toBe('bot_admin');
    expect(permissionRoleOf('upload_group_file')).toBe('group_admin');
    expect(permissionRoleOf('set_group_sign')).toBe('group_admin');
    expect(permissionRoleOf('get_unknown_action')).toBe('unknown');
  });

  it('builds dialect-aware friend history, forward, sign, poke and online-status params', async () => {
    const { build } = await setup({
      enabledPacks: ['message', 'group', 'interact', 'account'],
      appName: 'SnowLuma',
    });
    const group = makeEvent();

    expect(await build('get_friend_msg_history', { user_id: '55555', message_id: '2147483649' }, group)).toEqual({
      user_id: 55555,
      count: 20,
      message_id: -2147483647,
    });
    expect(await build('get_forward_msg', { id: 'res_1' }, group)).toEqual({ message_id: 'res_1' });
    expect(await build('set_group_sign', {}, group)).toEqual({ group_id: 888001 });
    expect(await build('friend_poke', { user_id: '30003' }, group)).toEqual({ user_id: 30003, group_id: 888001 });
    expect(await build('send_poke', { user_id: '30003' }, group)).toEqual({ user_id: 30003, group_id: 888001 });
    expect(await build('set_online_status', { status: 'dont_disturb', battery_status: '55' }, group)).toEqual({
      status: 40,
      battery_status: 55,
    });
    await expect(build('set_online_status', { status: 'nope' }, group)).rejects.toThrow(/不支持在线状态/);
  });

  it('rejects uncontrolled local media and private URLs while allowing public/controlled sources', async () => {
    const { dir, build } = await setup({ enabledPacks: ['file', 'account', 'send'] });
    const event = makeEvent();
    const roots = workspaceDirOf(dir, 'qq:group:888001');
    fs.mkdirSync(roots, { recursive: true });
    const local = path.join(roots, 'avatar.png');
    fs.writeFileSync(local, 'png', 'utf8');
    const outside = path.join(dir, 'secret.txt');
    fs.writeFileSync(outside, 'secret', 'utf8');

    expect(await assertControlledMedia(local, roots, resolvePublicHost)).toBe(fs.realpathSync(local));
    expect(await assertControlledMedia('https://example.com/a.png', roots, resolvePublicHost)).toBe('https://example.com/a.png');
    expect(await assertControlledMedia('https://8.8.8.8/a.png', roots, resolveLoopbackHost)).toBe('https://8.8.8.8/a.png');
    await expect(assertControlledMedia('http://8.8.8/a.png', roots, resolvePublicHost)).rejects.toThrow(/公开地址/);
    await expect(assertControlledMedia(outside, roots)).rejects.toThrow(/不在工作区/);
    await expect(assertControlledMedia('http://127.0.0.1/a.png', roots)).rejects.toThrow(/公开地址/);
    await expect(assertControlledMedia('http://localhost/a.png', roots)).rejects.toThrow(/公开地址/);
    await expect(assertControlledMedia('https://x/a.png', roots)).rejects.toThrow(/公开地址/);

    expect(await build('upload_group_file', { group_id: '888001', file: local, name: 'a.png' }, makeEvent())).toEqual({
      group_id: 888001,
      file: fs.realpathSync(local),
      name: 'a.png',
    });
    await expect(build('upload_group_file', { group_id: '888001', file: outside, name: 'x' }, makeEvent())).rejects.toThrow(/不在工作区/);
    await expect(build('upload_group_file', { group_id: '888001', file: local, name: 'a.png' })).rejects.toThrow(/不在工作区/);
    await expect(build('set_qq_avatar', { file: 'https://10.1.2.3/a.png' }, makeEvent())).rejects.toThrow(/公开地址/);

    for (const folder of [workspaceDirOf(dir, 'qq:group:888002'), path.join(dir, 'media'), path.join(dir, 'cache')]) {
      fs.mkdirSync(folder, { recursive: true });
      const unowned = path.join(folder, 'fixture.png');
      fs.writeFileSync(unowned, 'fixture');
      await expect(build('upload_group_file', { file: unowned, name: 'fixture.png' }, event)).rejects.toThrow(/不在工作区/);
    }
    const content = [{ type: 'image', data: { file: local } }];
    const forwarded = await build('send_group_forward_msg', {
      nodes: [{ type: 'node', data: { name: 'Fixture', content } }],
    }, event);
    expect(forwarded.messages).toEqual([
      { type: 'node', data: { name: 'Fixture', content: [{ type: 'image', data: { file: fs.realpathSync(local) } }] } },
    ]);
    await expect(build('get_image', { file: 'fixture.png' }, event)).resolves.toEqual({ file: 'fixture.png' });

    expect(isSafeStructuredMessage({ message: [{ type: 'dice', data: {} }, { type: 'share', data: { url: 'https://example.com' } }] })).toBe(true);
    expect(isSafeStructuredMessage({ message: [{ type: 'text', data: { text: 'hi' } }] })).toBe(false);
    await expect(buildMessage({ image: 'http://127.0.0.1/x.png' }, roots)).rejects.toThrow(/公开地址/);
    await expect(buildMessage({ message: [{ type: 'image', data: { file: outside } }] }, roots)).rejects.toThrow(/不在工作区/);
  });

  it('rejects DNS-resolved private media and link targets, including DNS failures', async () => {
    const roots = undefined;
    const { build } = await setup({ enabledPacks: ['account'], resolveHosts: resolveLoopbackHost });

    await expect(
      assertControlledMedia('https://evil.example/a.png', roots, resolveLoopbackHost),
    ).rejects.toThrow(/公开地址/);
    await expect(
      assertControlledMedia('http://127.0.0.1.nip.io/a.png', roots, resolveLoopbackHost),
    ).rejects.toThrow(/公开地址/);
    await expect(
      assertControlledMedia('http://[::1]/a.png', roots, resolvePublicHost),
    ).rejects.toThrow(/公开地址/);
    await expect(
      assertControlledMedia('https://evil6.example/a.png', roots, async () => ['::1']),
    ).rejects.toThrow(/公开地址/);
    await expect(
      assertControlledMedia('https://dns-failure.example/a.png', roots, async () => {
        throw new Error('NXDOMAIN');
      }),
    ).rejects.toThrow(/公开地址/);
    await expect(
      assertControlledMedia('https://mixed.example/a.png', roots, async () => ['93.184.216.34', '10.0.0.5']),
    ).rejects.toThrow(/公开地址/);
    await expect(
      build('set_qq_avatar', { file: 'https://evil.example/a.png' }, makeEvent()),
    ).rejects.toThrow(/公开地址/);

    for (const type of ['image', 'share', 'music', 'link']) {
      await expect(
        buildMessage(
          { message: [{ type, data: { url: 'https://evil.example/card' } }] },
          roots,
          resolveLoopbackHost,
        ),
      ).rejects.toThrow(/公开地址/);
    }
  });
});

describe('P3.2 pagination, qq_send safety & cross-session narration', () => {
  it('formats list/history results with compact summaries and cursor pagination', async () => {
    const { ctx, actionCalls } = await setup({
      enabledPacks: ['status', 'message'],
      callAction: async (action) => {
        if (action === 'get_group_member_list') {
          return [
            { user_id: 1, nickname: '甲', role: 'owner' },
            { user_id: 2, nickname: '乙', role: 'admin' },
            { user_id: 3, nickname: '丙', role: 'member' },
          ];
        }
        if (action === 'get_group_msg_history') {
          return {
            messages: [
              { message_id: 101, sender: { nickname: '甲' }, message: [{ type: 'text', data: { text: '第一' } }] },
              { message_id: 102, sender: { nickname: '乙' }, message: [{ type: 'text', data: { text: '第二' } }] },
              { message_id: 103, sender: { nickname: '丙' }, message: [{ type: 'text', data: { text: '第三' } }] },
            ],
          };
        }
        return { ok: true, action };
      },
    });
    const member = makeEvent();
    const members = String(
      await ctx.pipeline.invokeTool('qq_status', { action: 'get_group_member_list', cursor: '1', page_size: 1 }, member),
    );
    expect(members).toContain('共 3 条');
    expect(members).toContain('乙');
    expect(members).not.toContain('甲 (1)');
    expect(members).toContain('next_cursor=2');

    const history = String(
      await ctx.pipeline.invokeTool('qq_message', { action: 'get_group_msg_history', cursor: '1', page_size: 1 }, member),
    );
    expect(history).toContain('共 3 条');
    expect(history).toContain('#102');
    expect(history).not.toContain('#101');
    expect(history).toContain('next_cursor=2');
    expect(actionCalls.find((call) => call.action === 'get_group_msg_history')?.params).toMatchObject({ count: 2 });

    expect(formatPagedResult('get_group_list', [{ group_id: 1, group_name: '群一', member_count: 9 }], {})).toContain('成员=9');
  });

  it('lets ordinary members send safe segments only in the current session and echoes dice results', async () => {
    const { ctx, actionCalls } = await setup({
      enabledPacks: ['send'],
      allowCrossGroup: true,
      callAction: async (action) => {
        if (action === 'send_group_msg') return { message_id: 9001 };
        if (action === 'get_msg') return { message: [{ type: 'dice', data: { result: 6 } }] };
        return { ok: true, action };
      },
    });
    const member = makeEvent();
    const blocked = String(await ctx.pipeline.invokeTool('qq_send', { action: 'send_group_msg', text: '越权文本' }, member));
    expect(blocked).toContain('dice/rps/face/share/music');

    const sent = String(
      await ctx.pipeline.invokeTool(
        'qq_send',
        { action: 'send_group_msg', message: [{ type: 'dice', data: {} }] },
        member,
      ),
    );
    expect(sent).toContain('骰子点数：6');
    expect(actionCalls.map((call) => call.action)).toEqual(['send_group_msg', 'get_msg']);

    const cross = String(
      await ctx.pipeline.invokeTool(
        'qq_send',
        { action: 'send_group_msg', group_id: '999999', message: [{ type: 'dice', data: {} }] },
        member,
      ),
    );
    expect(cross).toContain('只能作用于当前群');
  });

  it('writes a target-scope <cross_session_origin> atom without waking the target session', async () => {
    const { ctx, atoms } = await setup({ enabledPacks: ['send'], allowCrossGroup: true });
    const admin = adminEvent();

    await ctx.pipeline.invokeTool('qq_send', { action: 'send_group_msg', group_id: '888001', text: '当前群' }, admin);
    expect(atoms).toHaveLength(0);

    await ctx.pipeline.invokeTool('qq_send', { action: 'send_group_msg', group_id: '999999', text: '跨群通知' }, admin);
    expect(atoms).toHaveLength(1);
    expect(atoms[0]).toMatchObject({
      scopeKey: 'qq:group:999999',
      visibility: 'group_shared',
      authorId: 'kenshio',
      meta: { crossSessionOrigin: true, originScopeKey: 'qq:group:888001' },
    });
    expect(atoms[0].content).toContain('<cross_session_origin>');
    expect(atoms[0].content).toContain('跨群通知');

    await ctx.pipeline.invokeTool('qq_send', { action: 'send_private_msg', user_id: '30003', text: '私聊通知' }, admin);
    expect(atoms).toHaveLength(2);
    expect(atoms[1]).toMatchObject({ scopeKey: 'qq:private:30003', visibility: 'private' });
  });
});

describe('P3.2 result binding', () => {
  it('allows cross-session reads only when the caller opted in and gates unowned nodes on proven source', () => {
    const group = makeEvent({ forwardIds: ['f-1'] });
    expect(
      verifyResultBinding(
        'get_msg',
        { message_type: 'group', group_id: 999999, sender: { user_id: '30003' } },
        group,
        { allowCrossGroup: true },
      ),
    ).toBeUndefined();
    expect(
      verifyResultBinding(
        'get_msg',
        { message_type: 'group', group_id: 999999, sender: { user_id: '30003' } },
        group,
        { allowCrossGroup: false },
      ),
    ).toContain('其他群');
    expect(
      verifyResultBinding('get_forward_msg', { messages: [{ data: { content: '无 group_id 节点' } }] }, group),
    ).toContain('无法确认目标消息');
    expect(
      verifyResultBinding(
        'get_forward_msg',
        { messages: [{ data: { content: '无 group_id 节点' } }] },
        group,
        { allowUnownedNodes: true },
      ),
    ).toBeUndefined();
    expect(
      verifyResultBinding(
        'get_forward_msg',
        { messages: [{ message_type: 'group', group_id: 999999 }, { data: { content: '无 group_id 节点' } }] },
        group,
        { allowUnownedNodes: true },
      ),
    ).toContain('其他群');
  });

  it('rejects non-admin forward ids outside forwardIds even when cross-group is enabled', async () => {
    const { ctx, business } = await setup({
      enabledPacks: ['message'],
      allowCrossGroup: true,
      callAction: async (action) => {
        if (action === 'get_forward_msg') {
          return { messages: [{ data: { content: '无 group_id 节点' } }] };
        }
        return { ok: true, action };
      },
    });
    const event = makeEvent({ forwardIds: ['f-1'] });

    const denied = String(
      await ctx.pipeline.invokeTool('qq_message', { action: 'get_forward_msg', id: 'f-9' }, event),
    );
    expect(denied).toContain('forwardIds');
    expect(business()).toHaveLength(0);

    await ctx.pipeline.invokeTool('qq_message', { action: 'get_forward_msg', id: 'f-1' }, event);
    expect(business()).toEqual([{ action: 'get_forward_msg', params: { message_id: 'f-1' } }]);
  });

  it('rejects arbitrary forward ids for Bot admins when cross-group is disabled', async () => {
    const { ctx, actionCalls } = await setup({
      enabledPacks: ['message'],
      allowCrossGroup: false,
    });
    const denied = String(
      await ctx.pipeline.invokeTool(
        'qq_message',
        { action: 'get_forward_msg', id: 'f-arbitrary' },
        adminEvent({ forwardIds: [] }),
      ),
    );
    expect(denied).toContain('未开启 Bot 管理员跨群操作');
    expect(actionCalls).toHaveLength(0);
  });

  it('allows Bot-admin arbitrary forward reads only with cross-group enabled, while private nodes remain rejected', async () => {
    let round = 0;
    const { ctx, business } = await setup({
      enabledPacks: ['message'],
      allowCrossGroup: true,
      callAction: async (action) => {
        if (action === 'get_forward_msg') {
          round += 1;
          return round === 1
            ? { messages: [{ data: { content: '无 group_id 节点' } }] }
            : { messages: [{ message_type: 'private', sender: { user_id: '30003' } }] };
        }
        return { ok: true, action };
      },
    });
    const admin = adminEvent({ forwardIds: [] });

    const allowed = String(
      await ctx.pipeline.invokeTool('qq_message', { action: 'get_forward_msg', id: 'f-admin' }, admin),
    );
    expect(allowed).not.toContain('拒绝 get_forward_msg');
    expect(business()).toHaveLength(1);

    const denied = String(
      await ctx.pipeline.invokeTool('qq_message', { action: 'get_forward_msg', id: 'f-private' }, admin),
    );
    expect(denied).toContain('私聊消息');
    expect(business()).toHaveLength(2);
  });
});
