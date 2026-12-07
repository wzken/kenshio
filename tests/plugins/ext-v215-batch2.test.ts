import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Context,
  type Decision,
  type PipelineRequest,
  type PlatformNoticeEvent,
  type ToolSpec,
  type TurnRule,
  type UnifiedMessageEvent,
  type WebuiRequest,
  type WebuiResponse,
} from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import { createPlatformManager } from '../../src/runtime/platform-manager.ts';
import * as notifyPlugin from '../../plugins/ext-qq-notify.ts';
import * as sensePlugin from '../../plugins/ext-qq-sense/index.ts';
import * as evolvePlugin from '../../plugins/ext-persona-evolve/index.ts';
import * as learnPlugin from '../../plugins/ext-persona-learn/index.ts';
import * as toolOps from '../../plugins/tool-ops.ts';
import { BLOCK_START, writeBlock } from '../../plugins/ext-persona-evolve/block.ts';
import { ADMIN_DIRECT, HIGH_RISK } from '../../plugins/ext-qq-actions/defs.ts';
import { checkPermission, roleOf } from '../../plugins/ext-qq-actions/permissions.ts';
import { createApprovalFlow, sanitizeAuditParams } from '../../plugins/ext-qq-actions/approval.ts';
import { createPersonaStore } from '../../src/ledger/personas.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length) await cleanups.pop()!();
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const toolCall = (event?: UnifiedMessageEvent) => ({ event, signal: new AbortController().signal });

function groupEvent(role: 'member' | 'admin' | 'owner' = 'member'): UnifiedMessageEvent {
  return {
    platform: 'onebot', chatType: 'group', sessionId: 'group:888', groupId: '888',
    senderId: '20002', senderName: 'member', senderRole: role,
    isAtBot: false, isReplyToBot: false, text: '', reply: async () => {},
  } as UnifiedMessageEvent;
}

function webuiHarness(ctx: Context) {
  const routes = new Map<string, (req: WebuiRequest, res?: WebuiResponse) => unknown>();
  ctx.provide('webui', {
    registerPage() { return () => {}; },
    registerRoute(_plugin: string, method: string, sub: string, handler: (req: WebuiRequest, res?: WebuiResponse) => unknown) {
      routes.set(`${method} ${sub}`, handler);
      return () => {};
    },
  } as never);
  return routes;
}

describe('v2.1.5 qq-actions 权限与审计边界', () => {
  it('把 _del_group_notice 纳入高危与群管角色，并移除 ADMIN_DIRECT 的重复口径', async () => {
    expect(HIGH_RISK.has('_del_group_notice')).toBe(true);
    expect(roleOf('_del_group_notice')).toBe('group_admin');
    expect(ADMIN_DIRECT.size).toBe(0);
    const ctx = new Context();
    const config = { allowGroupAdmin: true, allowGroupOwner: true, allowCrossGroup: false };
    const member = await checkPermission({
      ctx, action: '_del_group_notice', event: groupEvent('member'), config,
      botRoleIn: async () => 'group_owner', target: { groupId: '888' },
    });
    expect(member.ok).toBe(false);
    expect(member.reason).toContain('权限不足');
    const admin = await checkPermission({
      ctx, action: '_del_group_notice', event: groupEvent('admin'), config,
      botRoleIn: async () => 'group_owner', target: { groupId: '888' },
    });
    expect(admin.ok).toBe(true);
  });

  it('审计参数脱敏、长文本截断，并把 audit.jsonl 裁剪到 2000 行', () => {
    const dir = tempDir('kenshio-v215-audit-');
    const flow = createApprovalFlow(new Context(), { storeDir: dir, ttlMs: 1000 });
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 2005; i++) {
      fs.appendFileSync(path.join(dir, 'audit.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), id: `old-${i}`, action: 'x', status: 'executed' })}\n`);
    }
    const op = {
      id: 'apr-v215', action: 'set_group_ban', sessionId: 'group:888', requesterId: '20002',
      createdAt: Date.now(), expiresAt: Date.now() + 1000,
      params: { text: '长'.repeat(400), token: 'super-secret', avatar: 'data:image/png;base64,AAAA' },
    };
    flow.writeAudit(op, '10001', 'executed');
    const lines = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').split('\n').filter(Boolean);
    expect(lines).toHaveLength(2000);
    const last = JSON.parse(lines.at(-1)!) as { params: Record<string, unknown> };
    expect(String(last.params.text)).toHaveLength(301);
    expect(last.params.token).toBe('[REDACTED]');
    expect(last.params.avatar).toBe('[base64]');
    expect(sanitizeAuditParams({ nested: { secret: 'x' } })).toEqual({ nested: { secret: '[REDACTED]' } });
  });
});

describe('v2.1.5 qq-notify 并发、retcode 与去重', () => {
  async function setup() {
    const dir = tempDir('kenshio-v215-notify-');
    fs.writeFileSync(path.join(dir, 'admins.json'), JSON.stringify([{ platform: 'onebot', uid: '9001' }]), 'utf8');
    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    const calls: Array<{ action: string; params?: Record<string, unknown> }> = [];
    let reply: unknown = { retcode: 0 };
    let gate: Promise<void> | undefined;
    // v2 统一接入枢纽：动作走白名单，管理员通知走 deliverToSession。
    const platform = createPlatformManager();
    ctx.provide('platform', platform);
    platform.registerAdapter({
      id: 'onebot', network: 'qq', selfId: '10001',
      capabilities: {
        streaming: false, quote: true, forward: true, segmentedReply: true, richSegments: true,
        actions: ['set_friend_add_request', 'set_group_add_request'],
      },
      async send() { /* 管理员通知旁路：本测试只断言审批动作回包 */ },
      async callRawAction(action, params) {
        calls.push({ action, params });
        if (gate) await gate;
        return reply;
      },
    });
    const routes = webuiHarness(ctx);
    await ctx.plugin(notifyPlugin, { __dataDir: dir });
    cleanups.push(() => { void ctx.root.fiber.dispose(); });
    return { ctx, dir, calls, routes, setReply: (value: unknown) => { reply = value; }, setGate: (value: Promise<void>) => { gate = value; } };
  }

  it('单飞处理、非零 retcode 不误标成功，成功时记录 remark/handledBy', async () => {
    const h = await setup();
    h.ctx.emit('bot/platform-event', {
      platform: 'onebot', kind: 'friend_request', userId: '30003', messageId: 'm1',
      raw: { comment: 'x'.repeat(600), flag: 'f1', nickname: '小明' },
    } as PlatformNoticeEvent);
    const listed = await h.routes.get('GET /requests')!({}, {});
    expect((listed as { requests: Array<{ comment: string }> }).requests[0]!.comment.length).toBe(500);

    h.setReply({ retcode: 1200, message: '拒绝' });
    const failed = await h.routes.get('POST /requests/:id/handle')!(
      { params: { id: 'friend_request:m1' }, body: { action: 'approve' } }, {},
    );
    expect((failed as { ok: boolean }).ok).toBe(false);
    const still = await h.routes.get('GET /requests')!({}, {});
    expect((still as { requests: Array<{ status: string }> }).requests[0]!.status).toBe('pending');

    h.setReply({ retcode: 0 });
    const ok = await h.routes.get('POST /requests/:id/handle')!(
      { params: { id: 'friend_request:m1' }, body: { action: 'approve', remark: '欢迎', handledBy: 'unit-test' } }, {},
    );
    expect((ok as { ok: boolean }).ok).toBe(true);
    expect(h.calls.at(-1)?.params).toMatchObject({ flag: 'f1', approve: true, remark: '欢迎' });
    const after = await h.routes.get('GET /requests')!({}, {});
    expect((after as { requests: Array<{ status: string; handledBy: string }> }).requests[0]).toMatchObject({
      status: 'approved', handledBy: 'unit-test',
    });

    h.setGate(new Promise<void>((resolve) => { setTimeout(resolve, 30); }));
    h.ctx.emit('bot/platform-event', {
      platform: 'onebot', kind: 'group_request', userId: '30004', groupId: '777',
      raw: { comment: '并发', flag: 'g1', sub_type: 'add' },
    } as PlatformNoticeEvent);
    const first = h.routes.get('POST /requests/:id/handle')!(
      { params: { id: 'group_request:g1' }, body: { action: 'approve' } }, {},
    );
    const second = await h.routes.get('POST /requests/:id/handle')!(
      { params: { id: 'group_request:g1' }, body: { action: 'approve' } }, {},
    );
    expect((second as { ok: boolean }).ok).toBe(false);
    expect((second as { error: string }).error).toContain('正在处理');
    expect((await first as { ok: boolean }).ok).toBe(true);
  });

  it('启动预热 pending 去重键，重启后不会再通知一次', async () => {
    const dir = tempDir('kenshio-v215-notify-restart-');
    fs.writeFileSync(path.join(dir, 'admins.json'), JSON.stringify([{ platform: 'onebot', uid: '9001' }]), 'utf8');
    const event: PlatformNoticeEvent = {
      platform: 'onebot', kind: 'friend_request', userId: '30003', messageId: 'm-restart',
      raw: { comment: '申请', flag: 'f-restart' },
    };
    const make = async () => {
      const ctx = new Context();
      await ctx.plugin(pipelinePlugin, {});
      const sent: unknown[] = [];
      const platform = createPlatformManager();
      ctx.provide('platform', platform);
      platform.registerAdapter({
        id: 'onebot', network: 'qq',
        capabilities: {
          streaming: false, quote: true, forward: true, segmentedReply: true, richSegments: true,
          actions: [],
        },
        async send(target) { sent.push(target); },
      });
      await ctx.plugin(notifyPlugin, { __dataDir: dir });
      return { ctx, sent };
    };
    const first = await make();
    first.ctx.emit('bot/platform-event', event);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(first.sent).toHaveLength(1);
    await first.ctx.root.fiber.dispose();
    const second = await make();
    cleanups.push(() => { void second.ctx.root.fiber.dispose(); });
    second.ctx.emit('bot/platform-event', event);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(second.sent).toHaveLength(0);
  });
});

describe('v2.1.5 qq-sense 注入、冷却与 Milky 一致性', () => {
  async function setupSense(config: Record<string, unknown> = {}) {
    const dir = tempDir('kenshio-v215-sense-');
    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    const routes = webuiHarness(ctx);
    // v2：回合规则统一走 `registerTurnRule`；捕获注册结果并用公共 `runTurnRules` 驱动。
    const rules: TurnRule[] = [];
    const registerRule = ctx.pipeline.registerTurnRule.bind(ctx.pipeline);
    (ctx.pipeline as unknown as { registerTurnRule: typeof ctx.pipeline.registerTurnRule }).registerTurnRule = ((rule: TurnRule) => {
      rules.push(rule);
      return registerRule(rule);
    }) as typeof ctx.pipeline.registerTurnRule;
    // respond 必须走 `ctx.ingress.submit`（v2 唯一入站主链）；测试用桩记录/改写投递。
    const ingress = { async submit(_event: UnifiedMessageEvent): Promise<void> {} };
    ctx.provide('ingress', ingress as never);
    await ctx.plugin({ name: sensePlugin.name, inject: sensePlugin.inject.required, apply: sensePlugin.apply }, { __dataDir: dir, ...config });
    cleanups.push(() => { void ctx.root.fiber.dispose(); });
    return { ctx, routes, rules, ingress };
  }

  it('仅对被戳唤醒放行社交/记忆工具，其余 synthetic 平台通知清空 allowedTools', async () => {
    const { ctx, rules } = await setupSense();
    expect(rules.length).toBeGreaterThan(0);
    for (const kind of ['recall', 'group_card', 'group_increase', 'friend_request', 'emoji_like']) {
      const decision: Decision = { allowedTools: ['qq_group'], decidedBy: {} };
      await ctx.pipeline.runTurnRules({
        event: { synthetic: true, platform: 'onebot', raw: { __qqNoticeKind: kind } } as unknown as UnifiedMessageEvent,
        decision,
        contextSlots: {},
        tools: [],
        history: [],
      } as PipelineRequest);
      expect(decision.allowedTools, kind).toEqual([]);
      expect(decision.decidedBy.allowedTools).toBe('ext-qq-sense');
    }

    const pokeDecision: Decision = { decidedBy: {} };
    await ctx.pipeline.runTurnRules({
      event: { synthetic: true, platform: 'onebot', raw: { __qqNoticeKind: 'poke' } } as unknown as UnifiedMessageEvent,
      decision: pokeDecision,
      contextSlots: {},
      tools: [],
      history: [],
    } as PipelineRequest);
    expect(pokeDecision.allowedTools).toEqual(['qq_interact', 'send_meme', 'memory_recall']);
    expect(pokeDecision.decidedBy.allowedTools).toBe('ext-qq-sense');
  });

  it('respond 异常记 error、同群 10 秒冷却，且忽略群不投递', async () => {
    const first = await setupSense({ pokeBotMode: 'respond' });
    let dispatches = 0;
    first.ingress.submit = async () => {
      dispatches += 1;
      throw new Error('模型不可用');
    };
    const event = {
      platform: 'onebot', kind: 'poke', groupId: '777', userId: '222', targetId: '123',
      raw: { self_id: '123' },
    } as PlatformNoticeEvent;
    first.ctx.emit('bot/platform-event', event);
    await new Promise((resolve) => setTimeout(resolve, 20));
    let state = await first.routes.get('GET /state')!({}, {});
    expect((state as { events: Array<{ action: string }> }).events[0]!.action).toBe('error');
    first.ctx.emit('bot/platform-event', event);
    await new Promise((resolve) => setTimeout(resolve, 20));
    state = await first.routes.get('GET /state')!({}, {});
    expect((state as { events: Array<{ action: string }> }).events[0]!.action).toBe('cooldown');
    expect(dispatches).toBe(1);

    const ignored = await setupSense({ pokeBotMode: 'respond', ignoredGroups: ['777'] });
    let ignoredDispatch = 0;
    ignored.ingress.submit = async () => {
      ignoredDispatch += 1;
    };
    ignored.ctx.emit('bot/platform-event', event);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const ignoredState = await ignored.routes.get('GET /state')!({}, {});
    const rows = (ignoredState as { events: Array<{ action: string; groupId: string; platform: string }> }).events;
    expect(rows[0]).toMatchObject({ action: 'ignored_group', groupId: '777', platform: 'onebot' });
    expect(ignoredDispatch).toBe(0);
  });

  it('Milky 也能 observe/prepare-context，撤回可读取缓存原文', async () => {
    const { ctx, routes } = await setupSense({ recallMode: 'context' });
    const event = {
      platform: 'milky', chatType: 'group', sessionId: 'group:777', groupId: '777',
      senderId: '222', senderName: '用户', messageId: 'm-milky', text: 'Milky 原消息',
      isAtBot: false, isReplyToBot: false, reply: async () => {},
    } as unknown as UnifiedMessageEvent;
    ctx.emit('bot/message-observe', event);
    const prep = { event: { ...event, messageId: 'm-prep' }, contextSlots: {} as Record<string, string> };
    ctx.emit('bot/prepare-context', prep as never);
    expect(prep.contextSlots['ext-qq-sense']).toContain('qq_verified_components');
    ctx.emit('bot/platform-event', {
      platform: 'milky', kind: 'recall', groupId: '777', userId: '222', messageId: 'm-milky', raw: {},
    } as PlatformNoticeEvent);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const state = await routes.get('GET /state')!({}, {});
    const rows = (state as { events: Array<{ summary: string; groupId: string; platform: string }> }).events;
    expect(rows[0]!.summary).toContain('Milky 原消息');
    expect(rows[0]).toMatchObject({ groupId: '777', platform: 'milky' });
  });
});

describe('v2.1.5 persona learn/evolve 权限与闭环', () => {
  it('三个 learn Tool 显式 adminOnly，evolve/learn 控制事件已注册', async () => {
    const dir = tempDir('kenshio-v215-learn-');
    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    await ctx.plugin(learnPlugin, { __dataDir: dir });
    cleanups.push(() => { void ctx.root.fiber.dispose(); });
    for (const name of ['persona_learn_summary', 'persona_learn_run', 'persona_learn_propose']) {
      const tool = ctx.pipeline.listTools().find((item) => item.name === name);
      expect(tool?.spec.adminOnly, name).toBe(true);
    }
    expect(fs.readFileSync(path.resolve('src/contracts.ts'), 'utf8')).toContain('persona/learn-control');
    expect(fs.readFileSync(path.resolve('plugins/ext-persona-learn/index.ts'), 'utf8')).toContain("ctx.on('persona/learn-control'");
  });

  it('block.ts 对重复/乱序 marker 明确失败，不静默追加', () => {
    const body = `before\n${BLOCK_START}\na\n<!-- IRIS_EVOLUTION_END -->\n${BLOCK_START}\nb\n<!-- IRIS_EVOLUTION_END -->\nafter`;
    expect(() => writeBlock(body, 'new')).toThrow(/畸形|重复/);
    const normal = writeBlock(`before\n${BLOCK_START}\nold\n<!-- IRIS_EVOLUTION_END -->\nafter`, 'new');
    expect(normal).toContain('new');
    expect(normal).not.toContain('old');
  });

  it.each(['人工编辑', '后续提案', '改回相同正文'])('旧提案回滚保留%s后的版本', async (change) => {
    const dir = tempDir('kenshio-rollback-');
    const db = openLedgerDb();
    cleanups.push(() => { db.close(); });
    const personas = createPersonaStore(db);
    personas.create({ id: 'target', name: '测试', body: '最初正文' });
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pipelinePlugin, {});
    ctx.provide('cognitive', { personas } as never);
    const routes = webuiHarness(ctx);
    await ctx.plugin(evolvePlugin, { __dataDir: dir });
    const approve = async (block: string) => {
      const result = await routes.get('POST /proposals')!({ body: { personaId: 'target', block } }, {});
      const { id } = (result as { proposal: { id: string } }).proposal;
      expect(await routes.get('POST /proposals/:id/decide')!({ params: { id }, body: { decision: 'approve' } }, {})).toMatchObject({ ok: true });
      return id;
    };
    const id = await approve('首个提案');
    const approvedBody = personas.get('target')!.body;
    if (change === '后续提案') {
      await approve('后续规则');
    } else {
      personas.update('target', { body: `${approvedBody}\n人工编辑` });
      if (change === '改回相同正文') personas.update('target', { body: approvedBody });
    }
    const beforeRollback = personas.get('target');
    const res = { writeHead: vi.fn(), end: vi.fn() };
    await routes.get('POST /proposals/:id/rollback')!({ params: { id } }, res);
    expect(res.writeHead).toHaveBeenCalledWith(409, expect.anything());
    expect(personas.get('target')).toEqual(beforeRollback);
  });

  it('人格 CRUD/绑定、提案分页、批准快照与一键回滚', async () => {
    const dir = tempDir('kenshio-v215-evolve-');
    const db = openLedgerDb();
    cleanups.push(() => { db.close(); });
    const personas = createPersonaStore(db);
    personas.create({ id: 'base', name: '基线', body: '原始人格正文。' });
    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    ctx.provide('cognitive', { personas } as never);
    ctx.provide('approval', { request: async () => 'unavailable' } as never);
    const routes = webuiHarness(ctx);
    await ctx.plugin(evolvePlugin, { __dataDir: dir });
    cleanups.push(() => { void ctx.root.fiber.dispose(); });

    const created = await routes.get('POST /personas')!({ body: { id: 'second', name: '第二人格', body: '第二正文' } }, {});
    expect((created as { ok: boolean }).ok).toBe(true);
    const bind = await routes.get('POST /personas/bind')!({ body: { scopeKey: 'qq:group:777', personaId: 'second' } }, {});
    expect((bind as { ok: boolean }).ok).toBe(true);
    expect(personas.personaForSession('qq:group:777')?.id).toBe('second');
    const list = await routes.get('GET /personas')!({ query: { scopeKey: 'qq:group:777' } }, {});
    expect((list as { personas: unknown[]; bindings: unknown[]; boundPersona: { id: string } }).personas).toHaveLength(2);
    expect((list as { bindings: Array<{ scopeKey: string }> }).bindings[0]!.scopeKey).toBe('qq:group:777');
    expect((list as { boundPersona: { id: string } }).boundPersona.id).toBe('second');

    const proposed = await routes.get('POST /proposals')!({ body: { personaId: 'second', block: '新规则' } }, {});
    expect((proposed as { ok: boolean }).ok).toBe(true);
    const evolution = (proposed as { proposal: { id: string } }).proposal;
    const approved = await routes.get('POST /proposals/:id/decide')!(
      { params: { id: evolution.id }, body: { decision: 'approve', decidedBy: 'unit-test' } }, {},
    );
    expect((approved as { ok: boolean }).ok).toBe(true);
    expect(personas.get('second')!.body).toContain('新规则');
    expect(fs.existsSync(path.join(dir, 'plugin-data', 'ext-persona-evolve', 'evolution-snapshots.json'))).toBe(true);
    const page = await routes.get('GET /proposals')!({ query: { q: 'second', limit: '1', offset: '0' } }, {});
    expect((page as { total: number; limit: number; counts: { approved: number } }).total).toBe(1);
    expect((page as { counts: { approved: number } }).counts.approved).toBe(1);
    const rolled = await routes.get('POST /proposals/:id/rollback')!({ params: { id: evolution.id } }, {});
    expect((rolled as { ok: boolean }).ok).toBe(true);
    expect(personas.get('second')!.body).toBe('第二正文');

    const pending = personas.proposeEvolution({ personaId: 'base', proposedBody: '不应应用' });
    const text = await evolvePlugin.decideCognitive(personas, pending.id, ctx, undefined, 'approve');
    expect(text).toContain('不可用');
    expect(personas.listEvolutions('base', 'pending')).toHaveLength(1);
  });
});

describe('v2.1.5 tool-ops 可读错误、两步重启与审计', () => {
  async function setupOps() {
    const dir = tempDir('kenshio-v215-ops-');
    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    ctx.provide('storage', { dataDir: dir } as never);
    const tools = new Map<string, ToolSpec>();
    const original = ctx.pipeline.registerTool.bind(ctx.pipeline);
    ctx.pipeline.registerTool = ((spec: ToolSpec) => {
      tools.set(spec.name, spec);
      return original(spec);
    }) as typeof ctx.pipeline.registerTool;
    const reloaded: string[] = [];
    let restarts = 0;
    ctx.provide('pluginManager', {
      list: () => [{ file: 'ext-cron/index.ts', status: 'running', enabled: true }],
      reload: async (file: string) => { reloaded.push(file); },
    } as never);
    ctx.provide('lifecycle', {
      restartBot: async () => { restarts += 1; },
    } as never);
    await ctx.plugin({ name: toolOps.name, inject: toolOps.inject.required, apply: toolOps.apply });
    cleanups.push(() => { void ctx.root.fiber.dispose(); });
    return { ctx, dir, tools, reloaded, restarts: () => restarts };
  }

  it('未知目标可读失败、已知目标重载、/reload audit 可查看审计', async () => {
    const h = await setupOps();
    const reload = h.tools.get('ops_reload_plugin')!;
    const unknown = String(await reload.execute({ target: 'no-such-plugin' }, toolCall(groupEvent('admin'))));
    expect(unknown).toContain('未找到业务插件');
    const ok = String(await reload.execute({ target: 'ext-cron/index.ts' }, toolCall(groupEvent('admin'))));
    expect(ok).toContain('已热重载插件');
    expect(h.reloaded).toEqual(['ext-cron/index.ts']);
    const audit = String(await reload.execute({ target: 'audit' }, toolCall(groupEvent('admin'))));
    expect(audit).toContain('reload');
    expect(fs.readFileSync(path.join(h.dir, 'plugin-data', 'tool-ops', 'audit.jsonl'), 'utf8')).toContain('ext-cron/index.ts');
  });

  it('reboot 首步只发确认码，confirm 后才触发；冷却生效', async () => {
    const h = await setupOps();
    const reboot = h.tools.get('ops_reboot_bot')!;
    const first = String(await reboot.execute({ reason: '维护' }, toolCall(groupEvent('admin'))));
    const code = /confirm\s+([A-Z0-9]+)/i.exec(first)?.[1] ?? '';
    expect(first).toContain('二次确认');
    expect(code).toBeTruthy();
    expect(h.restarts()).toBe(0);
    const confirmed = String(await reboot.execute({ reason: `confirm ${code}` }, toolCall(groupEvent('admin'))));
    expect(confirmed).toBe('');
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(h.restarts()).toBe(1);
    const cooling = String(await reboot.execute({ reason: '再次' }, toolCall(groupEvent('admin'))));
    expect(cooling).toContain('冷却');
  });
});

describe('v2.1.5 QQ 联合控制代理', () => {
  it('qq-notify 暴露 actions snapshot/audit/decide 代理，并原样转发 ext-qq-actions 的回包', async () => {
    const dir = tempDir('kenshio-v215-actions-proxy-');
    fs.writeFileSync(path.join(dir, 'admins.json'), JSON.stringify([{ platform: 'onebot', uid: '9001' }]), 'utf8');
    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    const routes = webuiHarness(ctx);
    await ctx.plugin(notifyPlugin, { __dataDir: dir });
    ctx.on('qq/actions-control', (req) => {
      if (req.op === 'snapshot') req.reply({ ok: true, enabledPacks: ['group'], pending: [{ id: 'p1' }] });
      else if (req.op === 'audit') req.reply({ ok: true, total: 1, items: [{ id: 'a1', action: 'set_group_ban' }] });
      else req.reply({ ok: true, message: `decided:${req.id}:${String(req.approve)}` });
    });
    cleanups.push(() => { void ctx.root.fiber.dispose(); });
    const snap = await routes.get('GET /actions/snapshot')!({}, {});
    expect(snap).toMatchObject({ ok: true, enabledPacks: ['group'] });
    const audit = await routes.get('GET /actions/audit')!({ query: { action: 'set_group_ban', groupId: '777' } }, {});
    expect(audit).toMatchObject({ ok: true, total: 1 });
    const decided = await routes.get('POST /actions/pending/:id/decide')!({ params: { id: 'p1' }, body: { approve: true } }, {});
    expect(decided).toMatchObject({ ok: true, message: 'decided:p1:true' });
  });
});
