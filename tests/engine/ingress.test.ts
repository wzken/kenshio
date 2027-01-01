import { describe, expect, it, vi } from 'vitest';
import type {
  Context,
  InboundMessage,
  InboundMessageInput,
  PipelineService,
  PlatformManager,
  ScopeKey,
  UnifiedMessageEvent,
} from '../../src/contracts.ts';
import { createIngress } from '../../src/engine/ingress.ts';
import type { TurnRunner } from '../../src/engine/turn-runner.ts';

function makePlatform(): { platform: PlatformManager; ingested: InboundMessageInput[] } {
  const ingested: InboundMessageInput[] = [];
  const platform = {
    async ingest(input: InboundMessageInput) {
      ingested.push(input);
      return { accepted: true };
    },
    async deliver() {
      return { ok: true };
    },
  } as unknown as PlatformManager;
  return { platform, ingested };
}

function makeEvent(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
  return {
    platform: 'onebot',
    chatType: 'group',
    sessionId: 'group:100',
    groupId: '100',
    messageId: 'm1',
    senderId: 'u1',
    senderName: 'Alice',
    isAtBot: true,
    isReplyToBot: false,
    text: '看文件',
    files: [{
      name: '..\\reports\\季度报告.txt',
      data: new TextEncoder().encode('quarterly'),
      mime: 'text/plain',
    }],
    async reply() {},
    ...overrides,
  };
}

function makeInbound(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    adapterId: 'onebot',
    endpoint: 'onebot:group:100' as InboundMessage['endpoint'],
    scopeKey: 'qq:group:100' as ScopeKey,
    chatType: 'group',
    targetId: '100',
    messageId: 'm2',
    senderId: 'u1',
    text: '看文件',
    media: [],
    receivedAt: Date.UTC(2026, 0, 1),
    ...overrides,
  };
}

describe('P3.4 ingress 文件入站', () => {
  it('passes the cancellation signal only to the originating turn', async () => {
    const signal = new AbortController().signal;
    const submit = vi.fn(async () => ({ ids: [], status: 'completed' as const, startedAt: 0, finishedAt: 0 }));
    const handleControl = vi.fn(async () => false);
    const platform = {
      async ingest(input: InboundMessageInput) {
        await ingress.deliver(makeInbound({ messageId: input.messageId }));
        return { accepted: true };
      },
    } as unknown as PlatformManager;
    const ingress = createIngress({
      ctx: { emit: vi.fn() } as unknown as Context,
      platform,
      pipeline: { handleControl } as unknown as PipelineService,
      runner: { submit } as unknown as TurnRunner,
    });
    const event = makeEvent({ synthetic: true });
    await ingress.submit(event, signal);
    expect(handleControl).toHaveBeenCalledWith(event, signal);
    expect(submit).toHaveBeenCalledWith(event, expect.objectContaining({ messageId: event.messageId }), signal);
    await expect(ingress.submit(event, AbortSignal.abort())).rejects.toThrow();
    expect(handleControl).toHaveBeenCalledTimes(1);

    const neighbor = makeEvent({ messageId: 'm2' });
    await ingress.submit(neighbor);
    expect(submit).toHaveBeenLastCalledWith(neighbor, expect.objectContaining({ messageId: neighbor.messageId }));
  });

  it('keeps bypassed events out of the actor when control does not recognize them', async () => {
    const { platform, ingested } = makePlatform();
    const handleControl = vi.fn(async () => false);
    const emit = vi.fn((_name: string, event: UnifiedMessageEvent) => { event.text = 'rewritten'; });
    const ingress = createIngress({
      ctx: { emit } as unknown as Context,
      platform,
      pipeline: { handleControl } as unknown as PipelineService,
      runner: {} as TurnRunner,
    });
    await expect(ingress.submit(makeEvent({ text: '/approve apr-123456' }), undefined, { controlOnly: true }))
      .resolves.toEqual({ kind: 'rejected', reason: 'unhandled-control' });
    expect(handleControl).toHaveBeenCalledWith(expect.objectContaining({ text: 'rewritten' }), expect.any(AbortSignal));
    expect(ingested).toHaveLength(0);
  });

  it('event.files 映射为 kind=file，并清洗文件名', async () => {
    const { platform, ingested } = makePlatform();
    const handleControl = vi.fn(async () => false);
    const ingress = createIngress({
      ctx: { emit: vi.fn() } as unknown as Context,
      platform,
      pipeline: { handleControl } as unknown as PipelineService,
      runner: {
        async submit() { return { ids: [], status: 'completed', startedAt: 0, finishedAt: 0 }; },
        async shutdown() {},
        lastStablePrefix() { return undefined; },
      } as TurnRunner,
    });

    await ingress.submit(makeEvent());

    expect(handleControl).toHaveBeenCalledOnce();
    expect(ingested).toHaveLength(1);
    expect(ingested[0]!.media).toHaveLength(1);
    expect(ingested[0]!.media?.[0]).toMatchObject({
      kind: 'file',
      name: '季度报告.txt',
      mime: 'text/plain',
    });
  });

  it('deliver 兜底重建事件时保留文件，且不把文件误判为图片/语音', async () => {
    const { platform } = makePlatform();
    let received: UnifiedMessageEvent | undefined;
    const ingress = createIngress({
      ctx: { emit: vi.fn() } as unknown as Context,
      platform,
      pipeline: { handleControl: vi.fn(async () => false) } as unknown as PipelineService,
      runner: {
        async submit(event) {
          received = event;
          return { ids: [], status: 'completed', startedAt: 0, finishedAt: 0 };
        },
        async shutdown() {},
        lastStablePrefix() { return undefined; },
      } as TurnRunner,
    });

    await ingress.deliver(makeInbound({
      media: [
        { url: 'https://cdn.example.com/a.png', mime: 'image/png' },
        { url: 'https://cdn.example.com/a.wav', mime: 'audio/wav', ext: 'wav' },
        {
          data: new TextEncoder().encode('hello'),
          mime: 'text/plain',
          ext: 'txt',
          kind: 'file',
          name: '..\\inbox\\notes.txt',
        },
      ] as InboundMessage['media'],
    }));

    expect(received?.images).toEqual([{ url: 'https://cdn.example.com/a.png' }]);
    expect(received?.audios).toHaveLength(1);
    expect(received?.files).toHaveLength(1);
    expect(received?.files?.[0]).toMatchObject({
      name: 'notes.txt',
      mime: 'text/plain',
    });
  });

  it('runner 失败只 warn，且告警包含 messageId', async () => {
    const { platform } = makePlatform();
    const warn = vi.fn();
    const ingress = createIngress({
      ctx: { emit: vi.fn() } as unknown as Context,
      platform,
      pipeline: { handleControl: vi.fn(async () => false) } as unknown as PipelineService,
      runner: {
        async submit() { throw new Error('runner boom'); },
        async shutdown() {},
        lastStablePrefix() { return undefined; },
      } as TurnRunner,
      log: { info: vi.fn(), warn },
    });

    await expect(ingress.deliver(makeInbound({ messageId: 'failed-42' }))).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('failed-42'),
      expect.any(Error),
    );
  });
});
