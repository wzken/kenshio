import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Context, ReplyContent, UnifiedMessageEvent } from '../src/contracts.ts';
import { sanitizeActionCards } from '../src/engine/action-card.ts';
import { turnPersonaContexts } from '../src/engine/persona-resolve.ts';
import { sanitizeProactiveConfig } from '../src/engine/proactive/config.ts';
import { createKernel } from '../src/kernel.ts';
import { createProactiveConfigStore } from '../src/ledger/proactive-config.ts';
import { configDiff, mergePatch } from '../src/plugins/chat-config/diff.ts';
import { createProactiveApi } from '../src/studio/proactive-api.ts';

it('uses the shared proactive validator to normalize a merged patch and reject unknown fields', () => {
  const base = sanitizeProactiveConfig({ quietHours: { start: 22, end: 8 }, suppressedUntil: 3600 });
  if ('error' in base) throw new Error(base.error);
  const changed = sanitizeProactiveConfig(mergePatch({ ...base.config }, {
    quietHours: { end: 9 }, suppressedUntil: null,
  }));
  if ('error' in changed) throw new Error(changed.error);
  expect(configDiff({ ...base.config }, { ...changed.config })).toEqual([
    { field: 'quietHours.end', before: '08:00', after: '09:00' },
    { field: 'suppressedUntil', before: 3600, after: null },
  ]);
  for (const patch of [{ mode: 'local' }, { motivations: {} }, { minSilenceMinutes: 10 }]) {
    expect(sanitizeProactiveConfig(mergePatch({ ...base.config }, patch))).toEqual({ error: 'config contains unsupported fields' });
  }
});

describe('Chat-to-Config approval', () => {
  const repo = fileURLToPath(new URL('../', import.meta.url));
  const tempParent = path.join(repo, 'data', 'cache');
  let root: string;
  let configsPath: string;
  let adminsPath: string;
  let ctx: Context;

  const admins = [
    { platform: 'onebot', uid: 'qq-admin' },
    { platform: 'telegram', uid: 'tg-admin' },
    { platform: 'webchat', uid: 'web-admin' },
  ];

  function makeEvent(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
    return {
      platform: 'onebot', chatType: 'group', sessionId: 'group:700', groupId: '700',
      senderId: 'qq-admin', senderName: 'Admin', text: '配置调优', senderRole: 'member',
      isAtBot: true, isReplyToBot: false, reply: async () => {}, ...overrides,
    };
  }

  beforeAll(async () => {
    fs.mkdirSync(tempParent, { recursive: true });
    root = fs.mkdtempSync(path.join(tempParent, 'chat-config-'));
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir);
    const extDir = path.join(root, 'plugins', 'ext-subagent');
    fs.mkdirSync(path.dirname(extDir));
    fs.cpSync(path.join(repo, 'plugins', 'ext-subagent'), extDir, { recursive: true });
    adminsPath = path.join(dataDir, 'admins.json');
    fs.writeFileSync(adminsPath, JSON.stringify(admins));
    configsPath = path.join(dataDir, 'plugin-configs.json');
    fs.writeFileSync(configsPath, JSON.stringify({
      pipeline: { config: { blockedWords: ['unrelated-private-setting'], debounceMs: 800 } },
      'ext-subagent': { config: { timeoutMs: 40_000 } },
    }));
    ctx = await createKernel({ rootDir: root, registerSignalHandlers: false, webuiListen: false, loadUserPlugins: true });
  });

  afterAll(async () => {
    await ctx?.root.fiber.dispose();
    if (root && path.dirname(path.resolve(root)) === path.resolve(tempParent)) fs.rmSync(root, { recursive: true, force: true });
  });

  async function inspect(target: string, args: Record<string, unknown> = {}, event = makeEvent()) {
    const result = await ctx.pipeline.invokeTool('config_inspect', { target, ...args }, event);
    expect(typeof result).toBe('string');
    return JSON.parse(String(result)) as unknown;
  }

  async function propose(target: string, patch: Record<string, unknown>, event = makeEvent(), args: Record<string, unknown> = {}) {
    const result = String(await ctx.pipeline.invokeTool('config_propose_change', { target, patch, ...args }, event));
    const match = /\/approve (cfg-[a-f0-9]{8})/.exec(result);
    expect(match, result).not.toBeNull();
    const id = match![1]!;
    expect(result).toContain(`/reject ${id}`);
    const approval = ctx.approval.listPending().find((entry) => entry.requestId === id);
    expect(approval).toMatchObject({ kind: 'proposal', category: target, expiresAt: expect.any(Number) });
    return { id, result, approval };
  }

  async function control(text: string, overrides: Partial<UnifiedMessageEvent> = {}) {
    const reply = vi.fn<(_: ReplyContent) => Promise<void>>(async () => {});
    const event = makeEvent({ ...overrides, text, reply });
    expect(await ctx.ingress.submit(event)).toEqual({ kind: 'handled' });
    return String(reply.mock.calls.at(-1)?.[0]);
  }

  it('shows only admin non-resident tools and blocks malformed, secret and unchanged patches', async () => {
    const tuningTools = ctx.pipeline.listTools().filter(({ name }) => name.startsWith('config_'));
    expect(tuningTools.map(({ name, spec }) => [name, spec.adminOnly, spec.resident])).toEqual([
      ['config_inspect', true, false], ['config_propose_change', true, false],
    ]);
    await expect(ctx.pipeline.invokeTool('config_inspect', { target: 'pipeline' }, makeEvent({ senderId: 'unlisted', senderRole: 'owner' }))).rejects.toThrow();
    const invalid = [
      { target: 'credentials', patch: { enabled: true } },
      { target: 'proactive', scopeKey: '../private', patch: { enabled: true } },
      { target: 'proactive', patch: { token: 'never-show-me' } },
      { target: 'proactive', patch: { judge: { api_key: 'never-show-me' } } },
      { target: 'proactive', patch: { quietHours: { start: 22, end: 6, password: 'never-show-me' } } },
      { target: 'proactive', patch: { rhythm: { minPauseSec: 700 } } },
      { target: 'proactive', patch: { dailyQuota: 10_001 } },
      { target: 'proactive', patch: { enabled: 'true' } },
      { target: 'proactive', patch: { enabled: false } },
      { target: 'persona_memory', personaId: 'missing-persona', patch: { memoryMode: 'persona' } },
      { target: 'pipeline', patch: { debounceMs: 800 } },
      { target: 'pipeline', patch: { debounceMs: 5001 } },
      { target: 'pipeline', patch: { maxToolRounds: 3.5 } },
      { target: 'pipeline', patch: { displayReasoningText: true } },
      { target: 'pipeline', patch: { wakePrefixes: [false] } },
      { target: 'pipeline', patch: {} },
      { target: 'subagent', patch: { enableBackgroundDelegation: 'true' } },
      { target: 'subagent', patch: { backgroundTimeoutMs: 14_999 } },
      { target: 'subagent', patch: { maxBackgroundPerSession: 6 } },
      { target: 'subagent', patch: { allowPrivilegedTools: true } },
    ];
    const before = fs.readFileSync(configsPath, 'utf8');
    for (const args of invalid) {
      const response = await ctx.pipeline.invokeTool('config_propose_change', args, makeEvent());
      expect(response, JSON.stringify(args)).toMatch(/^配置请求已拒绝/);
      expect(response).not.toContain('never-show-me');
    }
    expect(ctx.approval.listPending()).toEqual([]);
    expect(fs.readFileSync(configsPath, 'utf8')).toBe(before);
  });

  it('deep-merges and approves proactive config using the same validation and storage as Studio', async () => {
    const scopeKey = 'qq:group:700';
    const store = createProactiveConfigStore(ctx.storage.db);
    const api = createProactiveApi(ctx.storage.db, ctx.cognitive.privacy, store);
    const response = await api.handle({
      method: 'PUT', path: '/api/cognitive/proactive', body: { scopeKey, config: { judge: { token: 'never-show-me' } } },
    });
    expect(response.status).toBe(400);
    expect(await inspect('proactive')).toMatchObject({ scopeKey, config: { enabled: false, rhythm: { windowSec: 180, busyMsgsPerMin: 6 } } });
    const proposal = await propose('proactive', { rhythm: { windowSec: 360 } });
    expect(proposal.approval?.diff).toEqual([{ field: 'rhythm.windowSec', before: 180, after: 360 }]);
    expect(proposal.result).toContain('180 → 360');
    expect(store.get(scopeKey).stored).toBeNull();
    const list = await control('/approvals', { platform: 'telegram', senderId: 'tg-admin' });
    expect(list).toContain(proposal.id);
    expect(list).toContain('rhythm.windowSec：180 → 360');
    expect(await control(`/approve ${proposal.id}`)).toContain('已批准并应用');
    expect(store.get(scopeKey).stored?.rhythm).toMatchObject({ windowSec: 360, busyMsgsPerMin: 6 });
    expect(await inspect('proactive')).toMatchObject({ config: { rhythm: { windowSec: 360 } } });
  });

  it('inherits live system timezone for new and saved scopes and preserves explicit timezone overrides', async () => {
    const systemPath = path.join(ctx.storage.dataDir, 'system.json');
    const scopeKey = 'qq:group:799';
    const store = createProactiveConfigStore(ctx.storage.db);
    try {
      fs.writeFileSync(systemPath, JSON.stringify({ timezone: 'UTC' }));
      expect(await inspect('proactive', { scopeKey })).toMatchObject({ config: { timezone: 'UTC' } });
      const inherited = await propose('proactive', { dailyQuota: 4 }, makeEvent(), { scopeKey });
      expect(await control(`/approve ${inherited.id}`)).toContain('已批准并应用');
      expect(store.get(scopeKey).stored?.timezone).toBeUndefined();
      fs.writeFileSync(systemPath, JSON.stringify({ timezone: 'Asia/Tokyo' }));
      expect(await inspect('proactive', { scopeKey })).toMatchObject({ config: { timezone: 'Asia/Tokyo', dailyQuota: 4 } });

      const fixed = await propose('proactive', { timezone: 'Asia/Tokyo' }, makeEvent(), { scopeKey });
      expect(await control(`/approve ${fixed.id}`)).toContain('已批准并应用');
      fs.writeFileSync(systemPath, JSON.stringify({ timezone: 'UTC' }));
      expect(await inspect('proactive', { scopeKey })).toMatchObject({ config: { timezone: 'Asia/Tokyo' } });
    } finally {
      fs.rmSync(systemPath, { force: true });
    }
  });

  it('uses the current turn persona and applies only the approved memory mode', async () => {
    const event = makeEvent();
    const store = ctx.cognitive.personas;
    store.create({ id: 'chatcfg-base', name: '基准', body: 'base secret body' });
    store.create({ id: 'chatcfg-turn', name: '本轮', body: 'turn secret body' });
    store.bindSession('qq:group:700', 'chatcfg-base');
    store.setDefault('chatcfg-turn');
    expect(await inspect('persona_memory', {}, makeEvent({ sessionId: 'group:701', groupId: '701' })))
      .toMatchObject({ personaId: 'chatcfg-turn' });
    expect(await inspect('persona_memory', {}, event)).toMatchObject({ personaId: 'chatcfg-base' });
    turnPersonaContexts.set(event, { personaId: 'chatcfg-turn', memoryMode: 'shared' });
    expect(await inspect('persona_memory', {}, event)).toEqual({ personaId: 'chatcfg-turn', name: '本轮', memoryMode: 'shared' });
    expect(await inspect('persona_memory', { personaId: 'chatcfg-base' })).toMatchObject({ personaId: 'chatcfg-base' });
    const proposal = await propose('persona_memory', { memoryMode: 'persona' }, event);
    expect(proposal.approval?.diff).toEqual([{ field: 'memoryMode', before: 'shared', after: 'persona' }]);
    expect(store.get('chatcfg-turn')?.memoryMode).toBe('shared');
    expect(await control(`/approve ${proposal.id}`, { platform: 'telegram', senderId: 'tg-admin' })).toContain('已批准并应用');
    expect(store.get('chatcfg-turn')).toMatchObject({ body: 'turn secret body', memoryMode: 'persona', revision: 2 });
    expect(store.get('chatcfg-base')?.memoryMode).toBe('shared');
  });

  it('writes only approved pipeline fields, hot-applies them and delivers a valid WebChat approval card', async () => {
    const event = makeEvent({ platform: 'webchat', senderId: 'web-admin', synthetic: true, humanInput: true, reply: vi.fn(async () => {}) });
    expect(await inspect('pipeline', {}, event)).toEqual({
      wakePrefixes: ['/'], chatWakePrefix: '', privateWakePrefixRequired: false, debounceMs: 800, segmentedReply: true, replyPrefix: '', maxToolRounds: 8, showThinking: false,
    });
    const before = fs.readFileSync(configsPath, 'utf8');
    const proposal = await propose('pipeline', { debounceMs: 150, maxToolRounds: 4, showThinking: true }, event);
    expect(event.reply).toHaveBeenCalledExactlyOnceWith(proposal.result);
    expect(sanitizeActionCards(proposal.result)).toBe(proposal.result);
    const card = JSON.parse(/```action-card\n([\s\S]+?)\n```/.exec(proposal.result)![1]!) as unknown;
    expect(card).toMatchObject({ actions: [
      { label: '批准并应用', kind: 'approval', requestId: proposal.id, allow: true },
      { label: '拒绝变更', kind: 'approval', requestId: proposal.id, allow: false },
    ] });
    expect(proposal.result).not.toContain('unrelated-private-setting');
    expect(fs.readFileSync(configsPath, 'utf8')).toBe(before);
    expect(ctx.pipeline.getConfig?.()).toMatchObject({ debounceMs: 800, maxToolTurns: 8, displayReasoningText: false });
    const result = await control(`/approve ${proposal.id}`, event);
    expect(result).toContain('已批准并应用');
    expect(result).not.toContain('需要重启');
    const changed = { debounceMs: 150, maxToolTurns: 4, displayReasoningText: true, blockedWords: ['unrelated-private-setting'] };
    expect(ctx.pipeline.getConfig?.()).toMatchObject(changed);
    expect(JSON.parse(fs.readFileSync(configsPath, 'utf8'))).toMatchObject({ pipeline: { config: changed } });
  });

  it('persists subagent changes through the plugin manager and reloads the plugin', async () => {
    const reloaded = vi.fn();
    const detach = ctx.on('plugin/reloaded', reloaded);
    try {
      expect(await inspect('subagent')).toEqual({ enableBackgroundDelegation: false, backgroundTimeoutMs: 180_000, maxBackgroundPerSession: 2 });
      const before = fs.readFileSync(configsPath, 'utf8');
      const proposal = await propose('subagent', { enableBackgroundDelegation: true, backgroundTimeoutMs: 30_000, maxBackgroundPerSession: 3 });
      expect(proposal.approval?.diff).toEqual([
        { field: 'enableBackgroundDelegation', before: false, after: true },
        { field: 'backgroundTimeoutMs', before: 180_000, after: 30_000 },
        { field: 'maxBackgroundPerSession', before: 2, after: 3 },
      ]);
      expect(fs.readFileSync(configsPath, 'utf8')).toBe(before);
      expect(await control(`/approve ${proposal.id}`)).toContain('已批准并应用');
      const changed = { enableBackgroundDelegation: true, backgroundTimeoutMs: 30_000, maxBackgroundPerSession: 3 };
      expect(await inspect('subagent')).toEqual(changed);
      expect(JSON.parse(fs.readFileSync(configsPath, 'utf8'))).toMatchObject({ 'ext-subagent': { config: { ...changed, timeoutMs: 40_000 } } });
      expect(reloaded).toHaveBeenCalledWith('ext-subagent/index.ts');
    } finally {
      detach();
    }
  });

  it('rejects without side effects, refuses stale values and rechecks the proposer admin identity', async () => {
    const before = fs.readFileSync(configsPath, 'utf8');
    const rejected = await propose('pipeline', { replyPrefix: 'discard' });
    expect(await control(`/reject ${rejected.id}`)).toContain('已拒绝');
    expect(fs.readFileSync(configsPath, 'utf8')).toBe(before);

    const first = await propose('pipeline', { replyPrefix: 'first' });
    const stale = await propose('pipeline', { replyPrefix: 'stale' });
    expect(await control(`/approve ${first.id}`)).toContain('已批准并应用');
    expect(await control(`/approve ${stale.id}`)).toContain('变更未应用');
    expect(ctx.pipeline.getConfig?.().replyPrefix).toBe('first');

    const revoked = await propose('pipeline', { replyPrefix: 'revoked' });
    fs.writeFileSync(adminsPath, JSON.stringify(admins.slice(1)));
    try {
      expect(await control(`/approve ${revoked.id}`, { platform: 'telegram', senderId: 'tg-admin' })).toContain('提案发起人已不具备管理员权限');
      expect(ctx.pipeline.getConfig?.().replyPrefix).toBe('first');
    } finally {
      fs.writeFileSync(adminsPath, JSON.stringify(admins));
    }
  });
});
