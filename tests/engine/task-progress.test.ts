import { expect, it, onTestFinished, vi } from 'vitest';
import * as subagent from '../../plugins/ext-subagent/index.ts';
import type { BackgroundTaskRecord } from '../../plugins/ext-subagent/background.ts';
import type { WebuiService } from '../../src/contracts.ts';
import { registerOwnedTaskReader, verifiedTaskProgress } from '../../src/engine/task-progress.ts';
import { createPluginJsonStore } from '../../src/plugin-kit.ts';
import * as jobs from '../../src/plugins/jobs/index.ts';
import { createLiveHarness } from './live-harness.ts';

const now = 1_800_000_000_000;
const tool = 'dispatch_background_task';
const query = { scopeKey: 'qq:private:123', senderId: '123', personaId: 'reader', taskId: 'subagent-17', now } as const;
const completed = '后台任务：已完成，未送达';

function record(patch: Partial<BackgroundTaskRecord> = {}): BackgroundTaskRecord {
  return {
    jobId: query.taskId, requestedBy: query.senderId, ownerPersona: query.personaId, ownerMode: 'shared',
    ownerSessionId: 'private:123', ownerScopeKey: query.scopeKey, ownerAdapterId: 'onebot', ownerBotUid: '456',
    agentId: 'helper', agentName: 'PRIVATE_AGENT', label: 'PRIVATE_LABEL', taskPreview: 'PRIVATE_TASK',
    startedAt: now - 1000, finishedAt: now - 100, status: 'completed', delivery: 'failed', turnsUsed: 2,
    resultPreview: 'PRIVATE_RESULT', deliverablesCount: 1, toolLog: [{ name: 'PRIVATE_TOOL', ok: true, output: 'PRIVATE_OUTPUT' }],
    ...patch,
  };
}

// Load stored fixtures through the plugin's real startup path. No delegation, collection or replay.
async function setup(records = [record()]) {
  const h = await createLiveHarness({ registerWebchatAdapter: false });
  onTestFinished(() => h.close());
  const { ctx, db, platform } = h;
  const personas = ctx.cognitive.personas;
  personas.create({ id: query.personaId, name: '原人格', body: '测试' });
  personas.setDefault(query.personaId);
  const gate = { ready: true, accountId: '456', signal: new AbortController().signal };
  ctx.on('platform/delivery-gate', id => id === 'onebot' ? gate : undefined);
  const send = vi.fn(async () => {});
  const adapter = (id: 'onebot' | 'telegram', selfId: string) => platform.registerAdapter({
    id, network: id === 'onebot' ? 'qq' : 'telegram', selfId, send,
    capabilities: { streaming: false, quote: false, forward: false, segmentedReply: false, richSegments: false, actions: [] },
  });
  const dispatch = vi.fn(async () => []);
  ctx.provide('effects', { dispatch });
  ctx.provide('webui', {
    registerPage: () => () => {}, registerRoute: () => () => {}, registerAction: () => () => {},
    registerAuthHook: () => () => {}, invalidateSessions() {}, isAuthDisabled: () => false,
  } satisfies WebuiService);
  createPluginJsonStore<subagent.SubAgentConfig[]>(ctx, subagent.name, 'agents.json', { defaultValue: () => [] }).save([
    { id: 'helper', name: 'PRIVATE_AGENT', description: '', prompt: 'PRIVATE_PROMPT', enabled: true, allowedTools: [], triggers: [] },
  ]);
  createPluginJsonStore<BackgroundTaskRecord[]>(ctx, subagent.name, 'background-tasks.json', { defaultValue: () => [] }).save(records);
  const mount = (enableBackgroundDelegation = true) => ctx.plugin(subagent, { enableBackgroundDelegation });
  const read = (patch: Partial<Parameters<typeof verifiedTaskProgress>[1]> = {}) => verifiedTaskProgress(db, { ...query, ...patch });
  expect(read()).toBeUndefined();
  await ctx.plugin(jobs, {});
  const start = vi.spyOn(ctx.jobs, 'start').mockImplementation(() => { throw new Error('read must not start a job'); });
  onTestFinished(() => {
    expect(start).not.toHaveBeenCalled();
    expect(h.llm.calls).toHaveLength(0);
    expect(dispatch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(h.delivered).toHaveLength(0);
  });
  const scope = await mount();
  expect(read()).toBe(completed);
  return { ctx, personas, gate, adapter, scope, mount, read };
}

it('removes the real reader with its plugin and only reinstalls it for enabled delegation', async () => {
  const { scope, mount, read, ctx } = await setup();
  const registered = () => ctx.pipeline.listTools().some(t => t.name === tool && t.plugin === subagent.name);
  expect(registered()).toBe(true);
  await scope.dispose();
  expect(registered()).toBe(false);
  expect(read()).toBeUndefined();
  expect(() => registerOwnedTaskReader(ctx, () => ({ status: 'completed' }))).toThrow();
  const disabled = await mount(false);
  expect(registered()).toBe(false);
  expect(read()).toBeUndefined();
  await disabled.dispose();
  await mount();
  expect(registered()).toBe(true);
  expect(read()).toBe(completed);
});

it('returns only fixed status text, separating execution from delivery and never replaying stored work', async () => {
  const withArgs = { ...record(), args: { task: 'PRIVATE_ARGS' }, progress: 'PRIVATE_PROGRESS' };
  const { read } = await setup([
    withArgs,
    record({ jobId: 'sent', delivery: 'delivered' }),
    record({ jobId: 'failed', status: 'failed', delivery: 'delivered', error: 'PRIVATE_ERROR' }),
    record({ jobId: 'collect', delivery: 'collect' }),
    record({ jobId: 'unconfirmed', delivery: 'pending' }),
    record({ jobId: 'interrupted', status: 'running', delivery: 'pending', finishedAt: undefined }),
  ]);
  expect(read()).toBe('后台任务：已完成，未送达');
  expect(read({ taskId: 'sent' })).toBe('后台任务：已完成，已送达原会话');
  expect(read({ taskId: 'failed' })).toBe('后台任务：执行失败，已送达原会话');
  expect(read({ taskId: 'collect' })).toBe('后台任务：已完成，在原会话领取');
  expect(read({ taskId: 'unconfirmed' })).toBe('后台任务：已完成，送达情况未知');
  expect(read({ taskId: 'interrupted' })).toBe('后台任务：执行中断，未推送');
});

it('requires the original private author, instance, account, thread and shared persona on the stored row', async () => {
  const conflicts: Partial<BackgroundTaskRecord>[] = [
    { requestedBy: '124' }, { ownerScopeKey: 'qq:private:124' }, { ownerSessionId: 'private:124' },
    { ownerAdapterId: 'onebot-extra' }, { ownerScopeKey: 'qq-extra:private:123' }, { ownerBotUid: undefined },
    { ownerThreadId: 'topic' }, { ownerPersona: 'other' }, { ownerMode: 'persona' },
    { agentId: 'removed' }, { dynamic: true },
  ];
  const rows = conflicts.map((patch, i) => record({ ...patch, jobId: `other-${i}` }));
  const { read } = await setup([record(), ...rows]);
  for (const row of rows) expect(read({ taskId: row.jobId }), row.jobId).toBeUndefined();
  for (const patch of [
    { senderId: '124' }, { senderId: '124', scopeKey: 'qq:private:124' }, { scopeKey: 'qq:group:123' },
    { scopeKey: 'qq-extra:private:123' }, { personaId: 'other' }, { taskId: 'missing' },
  ]) expect(read(patch)).toBeUndefined();
});

it('rejects noncanonical transport sessions even when they resolve to the same scope', async () => {
  const { adapter, read } = await setup([
    record(), record({ jobId: 'alias', ownerSessionId: 'onebot:private:123' }),
    record({ jobId: 'tg', ownerAdapterId: 'telegram', ownerScopeKey: 'telegram:private:123', ownerBotUid: '789' }),
  ]);
  adapter('telegram', '789');
  expect(read({ taskId: 'alias' })).toBeUndefined();
  expect(read({ taskId: 'tg', scopeKey: 'telegram:private:123' })).toBeUndefined();
});

it('rechecks active account identities, disconnects and replacements on both networks', async () => {
  const tg = { taskId: 'tg', scopeKey: 'telegram:private:123' } as const;
  const { gate, adapter, read, ctx } = await setup([
    record(), record({ jobId: tg.taskId, ownerAdapterId: 'telegram', ownerScopeKey: tg.scopeKey,
      ownerSessionId: tg.scopeKey, ownerBotUid: '789' }),
  ]);
  const detach = adapter('telegram', '789');
  expect(read(tg)).toBe(completed);
  expect(read({ taskId: tg.taskId })).toBeUndefined();
  detach();
  expect(read(tg)).toBeUndefined();
  adapter('telegram', '790');
  expect(read(tg)).toBeUndefined();
  gate.ready = false;
  expect(read()).toBeUndefined();
  gate.ready = true;
  gate.accountId = '457';
  expect(read()).toBeUndefined();
  gate.accountId = '456';
  expect(read()).toBe(completed);
  await ctx.platform.removeAdapter('onebot');
  expect(read()).toBeUndefined();
  const remove = adapter('onebot', '457');
  expect(read()).toBeUndefined();
  remove();
  adapter('onebot', '456');
  expect(read()).toBe(completed);
  gate.signal = AbortSignal.abort();
  expect(read()).toBeUndefined();
});

it('revalidates governance, tool policy and the current persona rather than trusting the query', async () => {
  const { ctx, personas, read } = await setup();
  const { governance, pipeline } = ctx;
  const sessionId = 'private:123';
  governance.updateConfig({ idBlacklist: ['123'] });
  expect(read()).toBeUndefined();
  governance.updateConfig({ idBlacklist: [] });
  expect(read()).toBe(completed);
  for (const rule of [{ wakeMode: 'command_only' }, { mode: 'deny' }, { disabledPlugins: [subagent.name] }]) {
    governance.upsertRule({ sessionId, ...rule });
    expect(read(), JSON.stringify(rule)).toBeUndefined();
    governance.deleteRule(sessionId);
    expect(read()).toBe(completed);
  }
  pipeline.setToolPolicy(tool, { enabled: false });
  expect(read()).toBeUndefined();
  pipeline.setToolPolicy(tool, null);
  expect(read()).toBe(completed);
  personas.create({ id: 'other', name: '另一人格', body: '测试' });
  personas.bindSession(query.scopeKey, 'other');
  expect(read()).toBeUndefined();
  expect(read({ personaId: 'other' })).toBeUndefined();
  personas.unbindSession(query.scopeKey, 'other');
  expect(read()).toBe(completed);
  personas.update(query.personaId, { toolMode: 'selected', selectedTools: ['list_agents'] });
  expect(read()).toBeUndefined();
  personas.update(query.personaId, { selectedTools: [tool] });
  expect(read()).toBe(completed);
  personas.update(query.personaId, { memoryMode: 'persona' });
  expect(read()).toBeUndefined();
});

it('expires by start time, not finish time, and rejects future or invalid clocks', async () => {
  const { read } = await setup([record(), record({ jobId: 'invalid-start', startedAt: now - 0.5 })]);
  const startedAt = record().startedAt;
  const limit = startedAt + 30 * 86_400_000;
  expect(read({ now: limit })).toBe(completed);
  expect(read({ taskId: 'invalid-start' })).toBeUndefined();
  for (const time of [limit + 1, startedAt - 1, Number.NaN, now + 0.5]) expect(read({ now: time })).toBeUndefined();
});
