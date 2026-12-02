import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActorScheduler, ScopeKey, TurnTraceRecord, UnifiedMessageEvent } from '../../src/contracts.ts';
import type { ControlledSteerScheduler } from '../../src/engine/actor.ts';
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
      await h.send(groupEvent());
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
    expect(JSON.stringify(h.llm.calls[1]!.messages)).toContain('[同用户追问] 补充一句');
    expect(steerSpy).toHaveBeenCalledTimes(1);
    expect(h.delivered).toHaveLength(1);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM atoms').get()).toMatchObject({ n: 3 });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM turn_traces').get()).toMatchObject({ n: 1 });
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
