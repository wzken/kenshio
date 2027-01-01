import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActorScheduler, PipelineService, ScopeKey, TurnTraceRecord, UnifiedMessageEvent } from '../../src/contracts.ts';
import type { ControlledSteerScheduler } from '../../src/engine/actor.ts';
import type { TurnRunnerConfig } from '../../src/engine/turn-runner.ts';
import { restrictPersonaTools } from '../../src/engine/persona-tool-policy.ts';
import { snapshotToolEvent } from '../../src/engine/persona-resolve.ts';
import {
  createFakeLlm,
  createLiveHarness,
  groupEvent,
  type LiveHarness,
  type LiveHarnessOptions,
} from './live-harness.ts';

const SCOPE = 'qq:group:100' as ScopeKey;
const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const WAV_BYTES = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
  0x57, 0x41, 0x56, 0x45, 1,
]);
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()!();
});

describe('TurnRunner persona policy', () => {
  it('keeps persona context and the tool ceiling when reviewing streamed output', async () => {
    const name = 'inspect_turn_context';
    const llm = createFakeLlm({ toolCallsQueue: [[{ id: 'inspect-context', name, args: {} }]] });
    const h = await createLiveHarness({ llm, runnerConfig: { alsoUseInResponse: true } });
    cleanups.push(() => h.close());
    h.ctx.cognitive.personas.create({
      id: 'isolated', name: 'Isolated', body: 'Isolated memory', memoryMode: 'persona',
      toolMode: 'selected', selectedTools: [name],
    });
    h.ctx.cognitive.personas.bindSession(SCOPE, 'isolated');
    const inspect = vi.fn(snapshotToolEvent);
    h.ctx.pipeline.registerTool({
      name, description: 'Inspect the current turn', resident: true, parameters: { type: 'object', properties: {} },
      async execute(_input, call) {
        if (call.event) inspect(call.event);
        return 'done';
      },
    });
    const onProgress = vi.fn();
    await h.send(groupEvent({ onProgress }));

    expect(inspect).toHaveBeenCalledOnce();
    expect(inspect.mock.results[0]?.value).toMatchObject({
      personaContext: { personaId: 'isolated', memoryMode: 'persona' }, allowedTools: [name],
    });
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ kind: 'tool_end', tool: name }));
  });

  it('copies a selected whitelist and preserves an unrestricted prior whitelist', () => {
    const selectedTools = ['policy_first'];
    expect(restrictPersonaTools({ toolMode: 'selected', selectedTools })).toEqual(selectedTools);
    expect(restrictPersonaTools({ toolMode: 'selected', selectedTools })).not.toBe(selectedTools);
    const prior = ['policy_second'];
    expect(restrictPersonaTools({ toolMode: 'all', selectedTools }, prior)).toBe(prior);
  });

  it.each([
    { mode: 'none' as const, prior: undefined, expected: [] },
    { mode: 'none' as const, prior: ['policy_first'], expected: [] },
    { mode: 'selected' as const, prior: undefined, expected: ['policy_first'] },
    { mode: 'selected' as const, prior: ['policy_first', 'policy_second'], expected: ['policy_first'] },
    { mode: 'selected' as const, prior: ['policy_second'], expected: [] },
    { mode: 'selected' as const, prior: [], expected: [] },
    { mode: 'all' as const, prior: [], expected: [] },
    { mode: 'all' as const, prior: ['policy_second'], expected: ['policy_second'] },
  ])('applies $mode with prior $prior before context hooks and chat', async ({ mode, prior, expected }) => {
    const h = await createLiveHarness();
    cleanups.push(() => h.close());
    const personas = h.ctx.cognitive.personas;
    personas.create({ id: 'restricted', name: 'Restricted', body: 'Test persona', toolMode: mode, selectedTools: ['policy_first'] });
    personas.create({ id: 'bound', name: 'Bound', body: 'Bound persona', toolMode: 'all' });
    personas.bindSession(SCOPE, 'bound');
    h.ctx.pipeline.registerTurnRule({
      id: 'persona-policy',
      resolve: () => ({ personaId: 'restricted', ...(prior === undefined ? {} : { allowedTools: prior }) }),
    });
    for (const name of ['policy_first', 'policy_second']) {
      h.ctx.pipeline.registerTool({
        name, description: name, resident: true,
        parameters: { type: 'object', properties: {} },
        execute: async () => 'done',
      });
    }
    let hookTools: string[] | undefined;
    h.ctx.on('bot/prepare-context', (request) => { hookTools = request.tools.map((tool) => tool.name); });

    await h.send(groupEvent());

    expect(hookTools).toEqual(expected);
    expect(h.llm.calls).toHaveLength(1);
    expect((h.llm.calls[0]!.tools ?? []).map((tool) => tool.name)).toEqual(expected);
  });

  it.each([
    { custom: ' rule failure ', personaReply: ' persona failure ', expected: 'rule failure' },
    { custom: '   ', personaReply: ' persona failure ', expected: 'persona failure' },
    { custom: undefined, personaReply: ' persona failure ', expected: 'persona failure' },
    { custom: undefined, personaReply: '   ', expected: '刚才模型那边没接上，要不再说一遍，或者过会儿再叫我？' },
  ])('uses error reply precedence for $custom and $personaReply', async ({ custom, personaReply, expected }) => {
    const h = await createLiveHarness({ llm: createFakeLlm({ failChat: true }) });
    cleanups.push(() => h.close());
    h.ctx.cognitive.personas.create({ id: 'errors', name: 'Errors', body: 'Test persona', errorReply: personaReply });
    h.ctx.cognitive.personas.bindSession(SCOPE, 'errors');
    h.ctx.pipeline.registerTurnRule({
      id: 'custom-error',
      resolve(request) {
        request.decision.customErrorMessage = custom;
        return {};
      },
    });

    await h.send(groupEvent());
    expect(h.delivered).toHaveLength(1);
    const content = h.delivered[0]!.content;
    expect(typeof content === 'string' ? content : content.text).toBe(expected);
  });
});

function expectAborted(h: LiveHarness): void {
  const trace = h.db.prepare('SELECT outcome, error, node_path FROM turn_traces ORDER BY rowid DESC LIMIT 1').get() as {
    outcome: TurnTraceRecord['outcome']; error: string; node_path: string;
  };
  expect(trace).toMatchObject({ outcome: 'aborted', error: 'aborted' });
  expect(JSON.parse(trace.node_path)).not.toContain('atomic_commit');
  expect(h.delivered).toHaveLength(0);
  expect(h.db.prepare('SELECT count(*) AS n FROM atoms').get()).toMatchObject({ n: 1 });
}

interface ActiveFollowupCase {
  name: string;
  overrides: Partial<UnifiedMessageEvent>;
  options?: Omit<LiveHarnessOptions, 'llm'>;
  context: string;
  mediaKind?: 'audio' | 'file';
  referenceCalls?: { reply: number; forward: number };
  verify?: (event: UnifiedMessageEvent) => void;
}

async function runActiveFollowupCase(testCase: ActiveFollowupCase) {
  let toolStarted!: () => void;
  const started = new Promise<void>((resolve) => { toolStarted = resolve; });
  let releaseTool!: () => void;
  const gate = new Promise<void>((resolve) => { releaseTool = resolve; });
  const llm = createFakeLlm({
    toolCallsQueue: [[{ id: `wait-${testCase.name}`, name: 'wait_tool', args: {} }]],
  });
  const h = await createLiveHarness({ ...testCase.options, llm });
  cleanups.push(() => h.close());
  const observed: UnifiedMessageEvent[] = [];
  h.ctx.on('bot/message-observe', (event) => { observed.push(event as UnifiedMessageEvent); });
  h.ctx.pipeline.registerTool({
    name: 'wait_tool',
    description: 'wait for active followup fixture',
    resident: true,
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      toolStarted();
      await gate;
      return 'ready';
    },
  });
  const activeActor = h.ctx.actor as ActorScheduler & ControlledSteerScheduler;
  const steerSpy = vi.spyOn(activeActor, 'steer');
  const followupId = `followup-${testCase.name}`;

  const first = h.send(groupEvent({ messageId: `first-${testCase.name}`, text: '先等一下' }));
  let second!: Promise<void>;
  try {
    await started;
    second = h.send(groupEvent({
      messageId: followupId,
      text: '后续上下文',
      ...testCase.overrides,
    }));
    await h.waitFor(() => steerSpy.mock.calls.length > 0 || activeActor.pending(SCOPE) > 0);
  } finally {
    releaseTool();
  }
  await Promise.all([first, second]);
  return { h, steerSpy, observed, followupId };
}

const activeFollowupCases: ActiveFollowupCase[] = [
  {
    name: 'another-thread',
    overrides: { text: '补充：这是另一个话题', threadId: 'thread-b' },
    context: '补充：这是另一个话题',
  },
  {
    name: 'audios',
    overrides: {
      text: '听这段语音',
      audios: [{ data: WAV_BYTES, mime: 'audio/wav' }],
    },
    context: '[语音转写] 明天下午三点开会',
    mediaKind: 'audio',
    verify: (event) => { expect(event.audios).toHaveLength(1); },
  },
  {
    name: 'files',
    overrides: {
      text: '看这个文件',
      files: [{ name: '上下文.txt', data: new TextEncoder().encode('attachment'), mime: 'text/plain' }],
    },
    context: '上下文.txt',
    mediaKind: 'file',
    verify: (event) => { expect(event.files).toHaveLength(1); },
  },
  {
    name: 'forwardIds',
    overrides: {
      text: '看这段转发',
      forwardIds: ['forward-context'],
    },
    options: {
      references: {
        forwards: {
          'forward-context': [{ senderName: 'Carol', text: '转发上下文完整保留' }],
        },
      },
    },
    context: '转发上下文完整保留',
    referenceCalls: { reply: 0, forward: 1 },
    verify: (event) => { expect(event.forwardIds).toEqual(['forward-context']); },
  },
  {
    name: 'quoted',
    overrides: {
      text: '看这段内联引用',
      quoted: { senderName: 'Bob', text: '内联引用上下文完整保留' },
    },
    context: '内联引用上下文完整保留',
    referenceCalls: { reply: 0, forward: 0 },
    verify: (event) => { expect(event.quoted?.text).toBe('内联引用上下文完整保留'); },
  },
  {
    name: 'non-text segments',
    overrides: {
      text: '非文本段上下文完整保留',
      segments: [{ type: 'json', data: { data: '{"marker":"segment-context"}' } }],
    },
    context: '非文本段上下文完整保留',
    verify: (event) => { expect(event.segments?.[0]?.type).toBe('json'); },
  },
];

describe('TurnRunner cancellation boundaries', () => {
  it.each(['throws', 'invalid words'] as const)('blocks normal turns and observation sampling when live safety %s', async (failure) => {
    const h = await createLiveHarness();
    cleanups.push(() => h.close());
    vi.spyOn(h.ctx.pipeline as Required<PipelineService>, 'getSafetyPolicy').mockImplementation(() => {
      if (failure === 'throws') throw new Error('policy unavailable');
      return { blockedWords: [1] as unknown as string[], replyText: 'blocked' };
    });
    const observed = vi.fn();
    h.ctx.on('turn/observed', observed);
    const turn = await h.runner.submit(groupEvent({ text: 'hey' }));
    const passive = await h.runner.submit(groupEvent({ text: 'passive', isAtBot: false, observeOnly: true }));
    expect(turn.outcome).toBe('blocked');
    expect(passive.outcome).toBe('observed');
    expect(observed).not.toHaveBeenCalled();
    expect(h.llm.calls).toHaveLength(0);
    expect(h.delivered).toHaveLength(0);
    expect(h.db.prepare("SELECT error FROM turn_traces WHERE outcome = 'blocked'").get())
      .toEqual({ error: 'safety_policy_unavailable' });
  });

  it.each([false, true])('carries turn cancellation to delivery with skipMemory=%s', async (skipMemory) => {
    const h = await createLiveHarness({ llm: createFakeLlm({ reply: 'First! Second!' }) });
    cleanups.push(() => h.close());
    const firstSent = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const sent: string[] = [];
    await h.platform.removeAdapter('onebot');
    h.platform.registerAdapter({
      id: 'onebot',
      network: 'qq',
      capabilities: { streaming: false, quote: true, forward: true, segmentedReply: true, richSegments: true, actions: [] },
      async send(target, content) {
        for (const segment of content.segments ?? []) {
          target.signal?.throwIfAborted();
          sent.push(segment);
          firstSent.resolve();
          await resume.promise;
        }
      },
    });
    const controller = new AbortController();
    const result = h.runner.submit(groupEvent({ skipMemory }), undefined, controller.signal);
    try {
      await firstSent.promise;
      controller.abort();
    } finally {
      resume.resolve();
    }
    expect(await result).toMatchObject({ status: 'aborted', outcome: 'aborted' });
    expect(sent).toEqual(['First!']);
  });

  it.each(['observe', 'denied', 'counter failure', 'body safety', 'quote safety'] as const)(
    'does not fetch media or references for %s',
    async (scenario) => {
      const fetchImpl = vi.fn<typeof fetch>();
      const h = await createLiveHarness({ governance: {}, blockedWords: ['blocked phrase'], fetchImpl });
      cleanups.push(() => h.close());
      if (scenario === 'denied') {
        vi.spyOn(h.ctx.governance, 'getRule').mockReturnValue({
          sessionId: 'group:100', enabled: true, mode: 'deny', wakeMode: 'inherit',
        });
      }
      if (scenario === 'counter failure') {
        vi.spyOn(h.ctx.governance as Required<typeof h.ctx.governance>, 'counters').mockImplementation(() => {
          throw new Error('counter storage failed');
        });
      }
      const observed = vi.fn();
      h.ctx.on('turn/observed', observed);
      const event = groupEvent({
        messageId: 'guarded-media',
        isAtBot: scenario !== 'observe',
        text: scenario === 'body safety' ? 'blocked phrase' : 'look at this',
        ...(scenario === 'quote safety' ? { quoted: { text: 'blocked phrase' } } : {}),
        replyToId: 'ref', images: [{ url: 'https://8.8.8.8/input.png' }],
      });
      if (scenario === 'body safety' || scenario === 'quote safety') {
        // Submit directly to exercise the runner's safety gate as well as the ingress gate.
        const inbound = {
          adapterId: 'onebot', endpoint: h.platform.endpointFor('onebot', SCOPE), scopeKey: SCOPE,
          chatType: 'group' as const, targetId: '100', messageId: 'guarded-media', senderId: event.senderId,
          text: event.text, receivedAt: Date.now(), media: [{ url: 'https://8.8.8.8/input.png' }],
        };
        await h.runner.submit(event, inbound);
      } else {
        await h.send(event);
      }
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(h.referenceCalls.reply).toBe(0);
      expect(h.llm.calls).toHaveLength(0);
      expect(observed).toHaveBeenCalledTimes(scenario === 'observe' ? 1 : 0);
      const outcomes = {
        observe: { outcome: 'observed', error: 'unwoken_group_observe' },
        denied: { outcome: 'blocked', error: 'session_denied' },
        'counter failure': { outcome: 'blocked', error: 'governance_counters_unavailable' },
        'body safety': { outcome: 'blocked', error: 'sensitive_word' },
        'quote safety': { outcome: 'blocked', error: 'sensitive_word' },
      };
      expect(h.db.prepare('SELECT outcome, error FROM turn_traces').all()).toEqual([outcomes[scenario]]);
    },
  );

  it('blocks enriched caption text before reference fetching or recall', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response(PNG_BYTES, {
      headers: { 'content-type': 'image/png' },
    }));
    const h = await createLiveHarness({
      fetchImpl, blockedWords: ['blocked phrase'], visionEnricher: async () => ({ caption: 'blocked phrase' }),
    });
    cleanups.push(() => h.close());
    await h.send(groupEvent({
      messageId: 'unsafe-caption', text: 'look at this', replyToId: 'ref',
      images: [{ url: 'https://8.8.8.8/input.png' }],
    }));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(h.referenceCalls.reply).toBe(0);
    expect(h.llm.calls).toHaveLength(0);
    expect(h.db.prepare('SELECT outcome, error FROM turn_traces').all())
      .toEqual([{ outcome: 'blocked', error: 'sensitive_word' }]);
    expect(h.db.prepare("SELECT enriched_text FROM atoms WHERE message_id = 'unsafe-caption'").get())
      .toEqual({ enriched_text: null });
  });

  it('aborts a media download with the targeted turn signal', async () => {
    const downloadStarted = Promise.withResolvers<AbortSignal>();
    const h = await createLiveHarness({
      fetchImpl: async (_url, init) => {
        const signal = init?.signal;
        if (!signal) throw new Error('download lacked cancellation');
        downloadStarted.resolve(signal);
        signal.throwIfAborted();
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      },
    });
    cleanups.push(() => h.close());
    const controller = new AbortController();
    const event = groupEvent({ messageId: 'media', text: 'look at this' });
    const result = h.runner.submit(event, {
      adapterId: 'onebot', endpoint: h.platform.endpointFor('onebot', SCOPE), scopeKey: SCOPE,
      chatType: 'group', targetId: '100', messageId: 'media', senderId: event.senderId,
      text: event.text, receivedAt: Date.now(), media: [{ url: 'https://8.8.8.8/input.png' }],
    }, controller.signal);
    const downloadSignal = await downloadStarted.promise;
    controller.abort();
    expect(downloadSignal.aborted).toBe(true);
    expect(await result).toMatchObject({ status: 'aborted' });
    expectAborted(h);
  });

  it('stops before turn rules when reference expansion is cancelled', async () => {
    const h = await createLiveHarness();
    cleanups.push(() => h.close());
    const resolveRule = vi.fn(() => ({}));
    h.ctx.pipeline.registerTurnRule({ id: 'after-reference', resolve: resolveRule });
    vi.spyOn(h.platform, 'resolveReplyMessage').mockImplementation(async () => {
      h.ctx.actor!.stop(SCOPE);
      return { messageId: 'quoted-message', text: 'quoted text' };
    });
    await h.send(groupEvent({ replyToId: 'quoted-message' }));
    expectAborted(h);
    expect(resolveRule).not.toHaveBeenCalled();
    expect(h.llm.calls).toHaveLength(0);
  });

  it.each(['before_compile', 'turn_rule', 'prepare_context', 'embedding', 'llm_result', 'after_llm'] as const)(
    'settles as aborted without committing messages after cancellation at %s', async (stage) => {
      const h = await createLiveHarness();
      cleanups.push(() => h.close());
      const stop = (): void => { h.ctx.actor!.stop(SCOPE); };
      if (stage === 'before_compile') h.ctx.on('turn/started', stop);
      if (stage === 'turn_rule') h.ctx.pipeline.registerTurnRule({ id: 'cancel', resolve: () => { stop(); return {}; } });
      if (stage === 'prepare_context') h.ctx.on('bot/prepare-context', stop);
      if (stage === 'embedding') {
        vi.spyOn(h.llm.service, 'embed').mockImplementation(async () => {
          stop();
          throw new Error('cancelled embedding');
        });
      }
      if (stage === 'llm_result') {
        vi.spyOn(h.llm.service, 'chat').mockImplementation(async () => { stop(); return { text: 'must not deliver' }; });
      }
      if (stage === 'after_llm') h.ctx.on('bot/after-llm', () => { stop(); return { text: 'must not deliver' }; });
      await h.send(groupEvent({ text: '我们的望远镜放在哪里？' }));
      expectAborted(h);
      if (stage !== 'after_llm' && stage !== 'llm_result') expect(h.llm.calls).toHaveLength(0);
    },
  );

  it('interrupts a non-cooperative LLM and emits no error reply', async () => {
    const h = await createLiveHarness();
    cleanups.push(() => h.close());
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    vi.spyOn(h.llm.service, 'chat').mockImplementation(() => {
      started();
      return new Promise(() => {});
    });
    const turn = h.send(groupEvent());
    await ready;
    h.ctx.actor!.stop(SCOPE);
    await turn;
    expectAborted(h);
  });

  it('commits the turn when cancellation arrives with a successful delivery receipt', async () => {
    const h = await createLiveHarness();
    cleanups.push(() => h.close());
    const deliver = h.platform.deliver.bind(h.platform);
    vi.spyOn(h.platform, 'deliver').mockImplementation(async (request) => {
      const receipt = await deliver(request);
      h.ctx.actor!.stop(SCOPE);
      return receipt;
    });
    await expect(h.runner.submit(groupEvent())).resolves.toMatchObject({ status: 'completed', outcome: 'committed' });

    expect(h.delivered).toHaveLength(1);
    expect(h.db.prepare('SELECT outcome FROM turn_traces ORDER BY rowid DESC LIMIT 1').get())
      .toMatchObject({ outcome: 'committed' });
  });

  it('does not report a false tool_end error when a tool is cancelled', async () => {
    const llm = createFakeLlm({ toolCallsQueue: [[{ id: 'cancel-call', name: 'cancel_tool', args: {} }]] });
    const h = await createLiveHarness({ llm });
    cleanups.push(() => h.close());
    h.ctx.pipeline.registerTool({
      name: 'cancel_tool', description: 'cancel fixture', resident: true,
      parameters: { type: 'object', properties: {} }, execute: async () => 'unused',
    });
    vi.spyOn(h.ctx.pipeline, 'runTool').mockImplementation(async () => {
      h.ctx.actor!.stop(SCOPE);
      throw new Error('tool aborted');
    });
    const progress = vi.fn();
    await h.send(groupEvent({ onProgress: progress }));
    expectAborted(h);
    expect(progress.mock.calls.some(([update]) => update.kind === 'tool_start')).toBe(true);
    expect(progress.mock.calls.some(([update]) => update.kind === 'tool_end')).toBe(false);
  });

  it('attributes an LLM call deadline as failure rather than user cancellation', async () => {
    const h = await createLiveHarness({ runnerConfig: { llmTimeoutMs: 10 } });
    cleanups.push(() => h.close());
    vi.spyOn(h.llm.service, 'chat').mockImplementation(() => new Promise(() => {}));
    await h.send(groupEvent());
    expect(h.db.prepare('SELECT outcome, error FROM turn_traces').get()).toMatchObject({ outcome: 'failed', error: 'timeout:10ms' });
    expect(h.delivered).toHaveLength(1);
  });

  it('P5.2: exposes a running turn_traces skeleton at turn/started and settles the same row', async () => {
    const h = await createLiveHarness();
    cleanups.push(() => h.close());
    let duringStart: { outcome: string; finished_at: number } | undefined;
    h.ctx.on('turn/started', () => {
      duringStart = h.db
        .prepare('SELECT outcome, finished_at FROM turn_traces ORDER BY started_at DESC LIMIT 1')
        .get() as { outcome: string; finished_at: number };
    });

    await h.send(groupEvent());

    expect(duringStart).toMatchObject({ outcome: 'running', finished_at: 0 });
    expect(h.db.prepare('SELECT outcome FROM turn_traces').get()).toMatchObject({ outcome: 'committed' });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM turn_traces').get()).toMatchObject({ n: 1 });
  });

  it('P3.4: 同 actorUid 防抖真合并，逐条写 atoms 且只跑一次 reason-loop', async () => {
    const h = await createLiveHarness({ actorDebounceMs: 50 });
    cleanups.push(() => h.close());

    const first = h.send(groupEvent({ messageId: 'merge-1', text: '第一句' }));
    const second = h.send(groupEvent({ messageId: 'merge-2', text: '第二句' }));
    await Promise.all([first, second]);

    expect(h.llm.calls).toHaveLength(1);
    expect(h.delivered).toHaveLength(1);
    expect(JSON.stringify(h.llm.calls[0]!.messages)).toContain('第一句');
    expect(JSON.stringify(h.llm.calls[0]!.messages)).toContain('第二句');
    expect(
      h.db.prepare("SELECT COUNT(*) AS n FROM atoms WHERE content IN ('第一句', '第二句')").get(),
    ).toMatchObject({ n: 2 });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM atoms').get()).toMatchObject({ n: 3 });
    const trace = h.db
      .prepare('SELECT parameters_json FROM turn_traces')
      .get() as { parameters_json: string };
    expect((JSON.parse(trace.parameters_json) as { mergedImpulseIds?: string[] }).mergedImpulseIds).toHaveLength(2);
  });

  it('P3.4: 活跃回合内的纯文本同用户追问在工具边界注入，不另起一轮生成', async () => {
    let toolStarted!: () => void;
    const started = new Promise<void>((resolve) => { toolStarted = resolve; });
    let releaseTool!: () => void;
    const gate = new Promise<void>((resolve) => { releaseTool = resolve; });
    const llm = createFakeLlm({
      toolCallsQueue: [[{ id: 'wait-call', name: 'wait_tool', args: {} }]],
    });
    const h = await createLiveHarness({ llm });
    cleanups.push(() => h.close());
    h.ctx.pipeline.registerTool({
      name: 'wait_tool',
      description: 'wait for steer fixture',
      resident: true,
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        toolStarted();
        await gate;
        return 'ready';
      },
    });
    const activeActor = h.ctx.actor as ActorScheduler & ControlledSteerScheduler;
    const steerSpy = vi.spyOn(activeActor, 'steer');

    const first = h.send(groupEvent({ messageId: 'steer-1', text: '先做点事' }));
    await started;
    const second = h.send(groupEvent({ messageId: 'steer-2', text: '补充一句' }));
    await h.waitFor(() => steerSpy.mock.calls.length > 0);
    releaseTool();
    await Promise.all([first, second]);

    expect(h.llm.calls).toHaveLength(2);
    expect(h.llm.calls[1]!.messages).toContainEqual({ role: 'user', content: '[同用户追问] "补充一句"' });
    expect(steerSpy).toHaveBeenCalledTimes(1);
    expect(h.delivered).toHaveLength(1);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM atoms').get()).toMatchObject({ n: 3 });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM turn_traces').get()).toMatchObject({ n: 1 });
  });

  it.each(['safety', 'policy failure', 'governance', 'counter failure', 'guard exception', 'revoked admin', 'stop during guard'] as const)(
    'checks %s before consuming a steer and awaits the actual separate result',
    async (caseName) => {
      const toolStarted = Promise.withResolvers<void>();
      const toolRelease = Promise.withResolvers<void>();
      const guardStarted = Promise.withResolvers<void>();
      const guardRelease = Promise.withResolvers<void>();
      const h = await createLiveHarness({
        admins: ['200'],
        governance: {},
        llm: createFakeLlm({ toolCallsQueue: [[{ id: 'wait-call', name: 'wait_tool', args: {} }]] }),
      });
      cleanups.push(() => h.close());
      h.ctx.pipeline.registerTool({
        name: 'wait_tool', description: 'wait', resident: true, parameters: { type: 'object' },
        execute: async () => { toolStarted.resolve(); await toolRelease.promise; return 'done'; },
      });
      const activeActor = h.ctx.actor as ActorScheduler & ControlledSteerScheduler;
      const steerSpy = vi.spyOn(activeActor, 'steer');
      const submitSpy = vi.spyOn(activeActor, 'submit');
      const policy = vi.spyOn(h.ctx.pipeline as Required<PipelineService>, 'getSafetyPolicy');
      const rule = vi.spyOn(h.ctx.governance, 'getRule');
      const auth = vi.spyOn(h.ctx.auth, 'isAdmin');
      const throwingGuard = vi.fn((event: UnifiedMessageEvent) => {
        if (event.messageId === 'guarded') throw new Error('guard unavailable');
      });
      if (caseName === 'guard exception') h.ctx.pipeline.registerGuard('broken-guard', throwingGuard);
      if (caseName === 'stop during guard') {
        let calls = 0;
        h.ctx.pipeline.registerGuard('pause-steer', async (event) => {
          if (event.messageId !== 'guarded' || calls++ > 0) return;
          guardStarted.resolve();
          await guardRelease.promise;
        });
      }
      const first = h.runner.submit(groupEvent({ messageId: 'active', text: 'first turn' }));
      await toolStarted.promise;
      const second = h.runner.submit(groupEvent({
        messageId: 'guarded', text: 'guarded phrase',
        ...(caseName === 'revoked admin' ? { senderId: '200', senderRole: 'admin' } : {}),
      }));
      expect(steerSpy.mock.results[0]?.value).toMatchObject({ accepted: true });
      if (caseName === 'safety') policy.mockReturnValue({ blockedWords: ['guarded'], replyText: 'blocked' });
      if (caseName === 'policy failure') policy.mockImplementation(() => { throw new Error('policy unavailable'); });
      if (caseName === 'governance') {
        rule.mockReturnValue({ sessionId: 'group:100', enabled: false, mode: 'deny', wakeMode: 'inherit' });
      }
      if (caseName === 'counter failure') {
        vi.spyOn(h.ctx.governance as Required<typeof h.ctx.governance>, 'counters').mockImplementation(() => {
          throw new Error('counter storage failed');
        });
      }
      if (caseName === 'revoked admin') auth.mockReturnValue(false);
      toolRelease.resolve();
      if (caseName === 'stop during guard') {
        await guardStarted.promise;
        activeActor.stop(SCOPE);
        guardRelease.resolve();
      }
      const [, result] = await Promise.all([first, second]);
      expect(await steerSpy.mock.results[0]?.value.consumed).toBe(false);
      expect(submitSpy).toHaveBeenCalledTimes(2);
      const secondRun = submitSpy.mock.results[1]?.value;
      expect(result).toMatchObject(await secondRun);
      const blocked = ['safety', 'policy failure', 'governance', 'counter failure', 'guard exception'].includes(caseName);
      expect(result.outcome).toBe(blocked ? 'blocked' : 'committed');
      if (caseName === 'guard exception') {
        expect(throwingGuard.mock.calls.filter(([event]) => event.messageId === 'guarded')).toHaveLength(2);
        expect(h.db.prepare("SELECT error FROM turn_traces WHERE outcome = 'blocked'").get())
          .toEqual({ error: 'guard:broken-guard' });
      }
      expect(JSON.stringify(h.llm.calls[1]?.messages ?? [])).not.toContain('[同用户追问]');
      expect(JSON.stringify(h.llm.calls[1]?.messages ?? [])).not.toContain('[管理员插话]');
      expect(h.db.prepare("SELECT COUNT(*) AS n FROM atoms WHERE message_id = 'guarded'").get()).toEqual({ n: 1 });
    },
  );

  it('P5.3: uniqueSession checks steer governance against the platform scope', async () => {
    const toolStarted = Promise.withResolvers<void>();
    const toolRelease = Promise.withResolvers<void>();
    const h = await createLiveHarness({
      governance: {},
      runnerConfig: { uniqueSession: true },
      llm: createFakeLlm({ toolCallsQueue: [[{ id: 'wait-call', name: 'wait_tool', args: {} }]] }),
    });
    cleanups.push(() => h.close());
    h.ctx.pipeline.registerTool({
      name: 'wait_tool',
      description: 'wait',
      resident: true,
      parameters: { type: 'object' },
      execute: async () => {
        toolStarted.resolve();
        await toolRelease.promise;
        return 'done';
      },
    });
    const activeActor = h.ctx.actor as ActorScheduler & ControlledSteerScheduler;
    const steerSpy = vi.spyOn(activeActor, 'steer');

    const first = h.runner.submit(groupEvent({ messageId: 'active-unique', senderId: 'u1', text: 'first turn' }));
    await toolStarted.promise;
    h.ctx.get('governance')!.upsertRule({
      sessionId: 'group:100',
      enabled: true,
      mode: 'deny',
      wakeMode: 'inherit',
    });
    vi.spyOn(h.ctx.pipeline, 'runGuards').mockResolvedValue(undefined);
    const second = h.runner.submit(groupEvent({
      messageId: 'steer-unique',
      senderId: 'u1',
      text: 'sneak phrase',
    }));
    expect(steerSpy.mock.results[0]?.value).toMatchObject({ accepted: true });

    toolRelease.resolve();
    await first;
    const result = await second;

    expect(await steerSpy.mock.results[0]?.value.consumed).toBe(false);
    expect(result).toMatchObject({ outcome: 'blocked' });
    expect(JSON.stringify(h.llm.calls[1]?.messages ?? [])).not.toContain('sneak phrase');
  });

  it('marks every atom in a merged observation and emits only safety-approved events', async () => {
    const h = await createLiveHarness({ actorDebounceMs: 50, blockedWords: ['blocked phrase'] });
    cleanups.push(() => h.close());
    const observations: Array<{ messageId?: string; text: string; scopeKey: ScopeKey }> = [];
    h.ctx.on('turn/observed', ({ event, scopeKey }) => {
      observations.push({ ...(event.messageId ? { messageId: event.messageId } : {}), text: event.text, scopeKey });
    });
    await Promise.all([
      h.runner.submit(groupEvent({ messageId: 'obs1', text: 'safe phrase', isAtBot: false })),
      h.runner.submit(groupEvent({ messageId: 'obs2', text: 'blocked phrase', isAtBot: false })),
    ]);
    expect(h.db.prepare(`SELECT message_id FROM atoms WHERE json_extract(meta, '$.observed') = 1 ORDER BY seq`).all())
      .toEqual([{ message_id: 'obs1' }, { message_id: 'obs2' }]);
    expect(observations).toEqual([{ messageId: 'obs1', text: 'safe phrase', scopeKey: SCOPE }]);
    expect(h.llm.calls).toHaveLength(0);
  });

  it('blocks unsafe quoted text on a non-leading message in a merged turn', async () => {
    const h = await createLiveHarness({ actorDebounceMs: 50, blockedWords: ['blocked phrase'] });
    cleanups.push(() => h.close());
    await Promise.all([
      h.runner.submit(groupEvent({ messageId: 'lead', text: 'start' })),
      h.runner.submit(groupEvent({ messageId: 'later', text: 'later', quoted: { text: 'blocked phrase' } })),
    ]);
    expect(h.llm.calls).toHaveLength(0);
    expect(h.db.prepare('SELECT outcome, error FROM turn_traces').all())
      .toEqual([{ outcome: 'blocked', error: 'sensitive_word' }]);
  });

  it('blocks unsafe text fetched during reference expansion before using the model', async () => {
    const h = await createLiveHarness({
      blockedWords: ['blocked phrase'],
      references: { forwards: { ref: [{ senderName: 'Carol', text: 'blocked phrase' }] } },
    });
    cleanups.push(() => h.close());
    await h.runner.submit(groupEvent({ text: 'look at the forward', forwardIds: ['ref'] }));
    expect(h.referenceCalls.forward).toBe(1);
    expect(h.llm.calls).toHaveLength(0);
    expect(h.db.prepare('SELECT outcome, error FROM turn_traces').all())
      .toEqual([{ outcome: 'blocked', error: 'sensitive_word' }]);
  });

  it('expands references attached to a later debounced message', async () => {
    const h = await createLiveHarness({
      actorDebounceMs: 50,
      references: { forwards: { ref: [{ senderName: 'Carol', text: 'forward from second message' }] } },
    });
    cleanups.push(() => h.close());
    await Promise.all([
      h.runner.submit(groupEvent({ messageId: 'lead', text: 'first message' })),
      h.runner.submit(groupEvent({ messageId: 'later', text: 'read this', forwardIds: ['ref'] })),
    ]);
    expect(h.referenceCalls.forward).toBe(1);
    expect(h.llm.calls).toHaveLength(2);
    expect(JSON.stringify(h.llm.calls[1]?.messages)).toContain('forward from second message');
  });

  it('includes a later inline quote in dynamic context when messages merge', async () => {
    const h = await createLiveHarness({ actorDebounceMs: 50 });
    cleanups.push(() => h.close());
    await Promise.all([
      h.runner.submit(groupEvent({ messageId: 'lead', text: 'first message' })),
      h.runner.submit(groupEvent({ messageId: 'later', text: 'read this', quoted: { text: 'inline quote from second message' } })),
    ]);
    expect(h.llm.calls).toHaveLength(1);
    expect(JSON.stringify(h.llm.calls[0]?.messages)).toContain('inline quote from second message');
    expect(h.llm.calls[0]?.systemPrompt).not.toContain('inline quote from second message');
  });

  it.each([false, true])('delivers the reply prefix with attachment=%s', async (attachment) => {
    const image = 'https://example.test/output.png';
    const llm = createFakeLlm({
      reply: attachment ? 'First! Second!' : 'Reply',
      toolCallsQueue: attachment ? [[{ id: 'image', name: 'send_meme', args: {} }]] : [],
    });
    const h = await createLiveHarness({ llm, runnerConfig: { replyPrefix: 'Bot: ' } });
    cleanups.push(() => h.close());
    h.ctx.pipeline.registerTool({
      name: 'send_meme', description: 'send image', resident: true, parameters: { type: 'object', properties: {} },
      execute: async () => ({ text: 'done', images: [image] }),
    });
    if (attachment) vi.spyOn(h.ctx.pipeline, 'runTool').mockResolvedValue({ text: 'done', images: [image] });
    await h.runner.submit(groupEvent());
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]?.content).toMatchObject(attachment
      ? { text: 'Bot: First! Second!', images: [image] }
      : { text: 'Bot: Reply' });
    expect(h.delivered[0]?.content).not.toHaveProperty('segments');
  });

  it('retains the reply prefix in the group forward node', async () => {
    const h = await createLiveHarness({
      llm: createFakeLlm({ reply: 'Long response' }),
      runnerConfig: { replyPrefix: 'Bot: ', forwardThreshold: 10 },
    });
    cleanups.push(() => h.close());
    await h.runner.submit(groupEvent());
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]?.content).toMatchObject({
      forward: true,
      forwardNodes: [{ name: '合并转发', text: 'Bot: Long response' }],
    });
  });

  it('reads live wakePrefixes and cooldownMs for every turn', async () => {
    const live: TurnRunnerConfig = { wakePrefixes: ['小汐'], cooldownMs: 60_000 };
    const h = await createLiveHarness({
      llm: createFakeLlm({ reply: '在呢' }),
      runnerGetConfig: () => live,
    });
    cleanups.push(() => h.close());

    const first = await h.runner.submit(groupEvent({ messageId: 'wake-1', text: '小汐在吗', isAtBot: false }));
    expect(first.outcome).toBe('committed');
    expect(h.llm.calls).toHaveLength(1);

    const cooling = await h.runner.submit(groupEvent({ messageId: 'wake-2', text: '小汐还在吗', isAtBot: false }));
    expect(cooling.outcome).toBe('blocked');
    expect(h.db.prepare('SELECT error FROM turn_traces ORDER BY rowid DESC LIMIT 1').get())
      .toEqual({ error: 'cooldown' });
    expect(h.llm.calls).toHaveLength(1);

    live.cooldownMs = 0;
    live.wakePrefixes = ['新称呼'];
    const renamed = await h.runner.submit(groupEvent({ messageId: 'wake-3', text: '新称呼在吗', isAtBot: false }));
    expect(renamed.outcome).toBe('committed');
    expect(h.llm.calls).toHaveLength(2);
  });

  it('reads live replyPrefix, segmentedReply and replyWithMention for every turn', async () => {
    const live: TurnRunnerConfig = {
      replyPrefix: '[Bot] ',
      segmentedReply: false,
      replyWithMention: false,
    };
    const h = await createLiveHarness({
      llm: createFakeLlm({ reply: 'First! Second!' }),
      runnerGetConfig: () => live,
    });
    cleanups.push(() => h.close());

    await h.runner.submit(groupEvent({ messageId: 'shape-1' }));
    expect(h.delivered[0]?.content).toMatchObject({ text: '[Bot] First! Second!' });
    expect(h.delivered[0]?.content).not.toHaveProperty('segments');
    expect(h.delivered[0]?.content).not.toHaveProperty('ats');

    live.replyPrefix = '[Bot] ';
    live.segmentedReply = true;
    live.replyWithMention = true;
    await h.runner.submit(groupEvent({ messageId: 'shape-2' }));
    expect(h.delivered[1]?.content).toMatchObject({
      text: '[Bot] First! Second!',
      segments: ['[Bot] First!', 'Second!'],
      ats: ['u1'],
    });
  });

  it('reads live emptyReplyFallback when the model returns no content', async () => {
    const live: TurnRunnerConfig = { emptyReplyFallback: '第一版兜底' };
    const h = await createLiveHarness({
      llm: createFakeLlm({ reply: '' }),
      runnerGetConfig: () => live,
    });
    cleanups.push(() => h.close());

    await h.runner.submit(groupEvent({ messageId: 'empty-1' }));
    expect(h.delivered[0]?.content).toMatchObject({ text: '第一版兜底' });

    live.emptyReplyFallback = '第二版兜底';
    await h.runner.submit(groupEvent({ messageId: 'empty-2' }));
    expect(h.delivered[1]?.content).toMatchObject({ text: '第二版兜底' });
  });

  it.each(activeFollowupCases)(
    'P3.4: 活跃回合内的 $name 消息不 steer，完整进入 followup',
    async (testCase) => {
      const { h, steerSpy, observed, followupId } = await runActiveFollowupCase(testCase);

      expect(steerSpy).not.toHaveBeenCalled();
      expect(h.llm.calls).toHaveLength(3);
      expect(h.delivered).toHaveLength(2);
      expect(h.db.prepare('SELECT COUNT(*) AS n FROM turn_traces').get()).toMatchObject({ n: 2 });
      expect(JSON.stringify(h.llm.calls[2]!.messages)).toContain(testCase.context);

      const followupEvent = observed.find((event) => event.messageId === followupId);
      expect(followupEvent).toBeDefined();
      testCase.verify?.(followupEvent!);
      if (testCase.referenceCalls) expect(h.referenceCalls).toEqual(testCase.referenceCalls);
      if (testCase.mediaKind) {
        const asset = h.db
          .prepare('SELECT kind, source_atom_id FROM media_assets')
          .get() as { kind: string; source_atom_id: string | null };
        expect(asset.kind).toBe(testCase.mediaKind);
        const source = h.db
          .prepare('SELECT content FROM atoms WHERE id = ?')
          .get(asset.source_atom_id) as { content: string };
        expect(source.content).toBe(testCase.overrides.text);
      }
    },
  );

  it('P3.4: 活跃回合内的同用户图片消息排队为 followup 并保留媒体', async () => {
    let toolStarted!: () => void;
    const started = new Promise<void>((resolve) => { toolStarted = resolve; });
    let releaseTool!: () => void;
    const gate = new Promise<void>((resolve) => { releaseTool = resolve; });
    const llm = createFakeLlm({
      toolCallsQueue: [[{ id: 'wait-media', name: 'wait_tool', args: {} }]],
    });
    const h = await createLiveHarness({
      llm,
      visionEnricher: async () => ({ caption: '测试图', moodTags: [] }),
    });
    cleanups.push(() => h.close());
    h.ctx.pipeline.registerTool({
      name: 'wait_tool',
      description: 'wait for media followup fixture',
      resident: true,
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        toolStarted();
        await gate;
        return 'ready';
      },
    });
    const activeActor = h.ctx.actor as ActorScheduler & ControlledSteerScheduler;
    const steerSpy = vi.spyOn(activeActor, 'steer');

    const first = h.send(groupEvent({ messageId: 'media-1', text: '先等一下' }));
    await started;
    const second = h.send(groupEvent({
      messageId: 'media-2',
      text: '看这张图',
      images: [{ data: PNG_BYTES, mime: 'image/png' }],
    }));
    await h.waitFor(() => steerSpy.mock.calls.length > 0 || activeActor.pending(SCOPE) > 0);
    releaseTool();
    await Promise.all([first, second]);

    expect(steerSpy).not.toHaveBeenCalled();
    expect(h.llm.calls).toHaveLength(3);
    expect(h.delivered).toHaveLength(2);
    const asset = h.db
      .prepare('SELECT kind, source_atom_id FROM media_assets')
      .get() as { kind: string; source_atom_id: string | null };
    expect(asset.kind).toBe('image');
    const source = h.db
      .prepare('SELECT content FROM atoms WHERE id = ?')
      .get(asset.source_atom_id) as { content: string };
    expect(source.content).toBe('看这张图');
  });

  it('P3.4: 活跃回合内的同用户引用消息排队为 followup 并展开引用', async () => {
    let toolStarted!: () => void;
    const started = new Promise<void>((resolve) => { toolStarted = resolve; });
    let releaseTool!: () => void;
    const gate = new Promise<void>((resolve) => { releaseTool = resolve; });
    const llm = createFakeLlm({
      toolCallsQueue: [[{ id: 'wait-reference', name: 'wait_tool', args: {} }]],
    });
    const h = await createLiveHarness({
      llm,
      references: {
        replies: {
          'quoted-1': {
            messageId: 'quoted-1',
            senderName: 'Bob',
            text: '被引用的上下文',
          },
        },
      },
    });
    cleanups.push(() => h.close());
    h.ctx.pipeline.registerTool({
      name: 'wait_tool',
      description: 'wait for reference followup fixture',
      resident: true,
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        toolStarted();
        await gate;
        return 'ready';
      },
    });
    const activeActor = h.ctx.actor as ActorScheduler & ControlledSteerScheduler;
    const steerSpy = vi.spyOn(activeActor, 'steer');

    const first = h.send(groupEvent({ messageId: 'reference-1', text: '先等一下' }));
    await started;
    const second = h.send(groupEvent({
      messageId: 'reference-2',
      text: '总结一下',
      replyToId: 'quoted-1',
    }));
    await h.waitFor(() => steerSpy.mock.calls.length > 0 || activeActor.pending(SCOPE) > 0);
    releaseTool();
    await Promise.all([first, second]);

    expect(steerSpy).not.toHaveBeenCalled();
    expect(h.referenceCalls.reply).toBe(1);
    expect(h.llm.calls).toHaveLength(3);
    expect(JSON.stringify(h.llm.calls[2]!.messages)).toContain('被引用的上下文');
  });

  it('P3.4: 引用图片 {text, images} 以 vision 续轮消息透传', async () => {
    const h = await createLiveHarness({
      references: {
        replies: {
          'quoted-image': {
            messageId: 'quoted-image',
            senderName: 'Alice',
            text: '看这张原图',
            images: ['https://img.example/ref.png'],
          },
        },
      },
    });
    cleanups.push(() => h.close());

    await h.send(groupEvent({ text: '这张是什么', replyToId: 'quoted-image' }));

    expect(h.llm.calls).toHaveLength(1);
    const payload = JSON.stringify(h.llm.calls[0]!.messages);
    expect(payload).toContain('看这张原图');
    expect(payload).toContain('https://img.example/ref.png');
    expect(h.delivered).toHaveLength(1);
  });
});
