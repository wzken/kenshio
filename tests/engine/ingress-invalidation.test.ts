import { describe, expect, it, vi } from 'vitest';
import {
  Context, type InboundMessage, type InboundMessageInput, type PipelineService,
  type PlatformManager, type UnifiedMessageEvent,
} from '../../src/contracts.ts';
import type { SourceInvalidation } from '../../src/engine/contracts.ts';
import { createIngress } from '../../src/engine/ingress.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import { networkOfPlatform } from '../../src/engine/scope.ts';
import type { TurnRunner } from '../../src/engine/turn-runner.ts';

const recall: SourceInvalidation = {
  platform: 'onebot', kind: 'recall', scopeKey: 'qq:group:17', senderId: '23', messageId: '31',
};
const edit: SourceInvalidation = {
  ...recall, platform: 'telegram-blue', kind: 'edit', scopeKey: 'telegram-blue:group:17', threadId: '8',
};
const rejected = { kind: 'rejected', reason: 'source-invalidated' };
const result = { ids: [], status: 'completed' as const, startedAt: 0, finishedAt: 1 };

function event(source = recall): UnifiedMessageEvent {
  return {
    platform: source.platform, chatType: 'group', groupId: '17',
    sessionId: source.platform === 'onebot' ? 'group:17' : source.scopeKey,
    ...(source.platform === 'onebot' ? {} : { scopeKey: source.scopeKey }),
    senderId: source.senderId, senderName: 'A', messageId: source.messageId, threadId: source.threadId,
    isAtBot: true, isReplyToBot: false, text: '你好', reply: vi.fn(async () => {}),
  };
}

function inbound(input: InboundMessageInput): InboundMessage {
  const { adapterId, chatType, targetId } = input;
  return {
    ...input, endpoint: `${adapterId}:${chatType}:${targetId}`,
    scopeKey: `${networkOfPlatform(adapterId)}:${chatType}:${targetId}`,
    text: input.text ?? '', media: input.media ?? [], receivedAt: 1,
  };
}

function setup(ctx = new Context()) {
  const submit = vi.fn<TurnRunner['submit']>(async () => result);
  const invalidateSource = vi.fn((_notice: SourceInvalidation) => false);
  const handleControl = vi.fn<PipelineService['handleControl']>(async () => false);
  const ingest = vi.fn<PlatformManager['ingest']>();
  const ingress = createIngress({
    ctx, pipeline: ctx.get('pipeline') ?? { handleControl } as unknown as PipelineService,
    platform: { ingest } as unknown as PlatformManager,
    runner: { submit, invalidateSource, async shutdown() {}, lastStablePrefix: () => undefined },
  });
  ingest.mockImplementation(async input => {
    await ingress.deliver(inbound(input));
    return { accepted: true };
  });
  return { ingress, submit, invalidateSource, handleControl, ingest };
}

describe('ingress 来源失效与 runner 交接', () => {
  it.each([recall, edit])('$kind：等候真实斜杠规则时取消，不执行工具或回放替换正文', async source => {
    const ctx = new Context();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      await ctx.plugin(pipelinePlugin, {});
      const execute = vi.fn(async () => 'done');
      ctx.pipeline.registerTool({ name: 'test_cancel', slashCommand: 'slow', slashOnly: true, description: 'test', parameters: {}, execute });
      ctx.pipeline.registerTurnRule({ id: 'wait', resolve() { started.resolve(); return release.promise; } });
      const { ingress, ingest, submit } = setup(ctx);
      const upstream = new AbortController();
      const input = event(source);
      const job = ingress.submit({ ...input, text: '/slow' }, upstream.signal, { controlOnly: true });
      await started.promise;
      expect(ingress.invalidateSource?.(source)).toBe(true);
      release.resolve();
      await expect(job).resolves.toEqual(rejected);
      expect(upstream.signal.aborted).toBe(false);
      expect(execute).not.toHaveBeenCalled();
      expect(input.reply).not.toHaveBeenCalled();
      expect(ingest).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
      expect(ingress.invalidateSource?.(source)).toBe(false);
    } finally {
      release.resolve();
      await ctx.root.fiber.dispose();
    }
  });

  it.each([recall, edit])('$kind：平台校验中失效，延迟和重复 deliver 均不能绕道进入 runner', async source => {
    const { ingress, ingest, submit, handleControl } = setup();
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    ingest.mockImplementationOnce(async input => {
      waiting.resolve();
      await release.promise;
      await ingress.deliver(inbound(input));
      await ingress.deliver(inbound(input));
      return { accepted: true };
    });
    const job = ingress.submit(event(source));
    await waiting.promise;
    expect(ingress.invalidateSource?.(source)).toBe(true);
    release.resolve();
    await expect(job).resolves.toEqual(rejected);
    expect(handleControl).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();
    expect(ingress.invalidateSource?.(source)).toBe(false);
  });

  it('按实例、作用域、作者、话题、消息号及事件种类精确匹配；并发重复不覆盖在途登记', async () => {
    const { ingress, handleControl, submit } = setup();
    const gate = Promise.withResolvers<boolean>();
    handleControl.mockImplementation(() => gate.promise);
    const job = ingress.submit(event(edit));
    const peer = ingress.submit({ ...event(edit), senderId: '24', messageId: '32' });
    const otherThread = ingress.submit({ ...event(edit), threadId: '9', messageId: '33' });
    await expect(ingress.submit(event(edit))).resolves.toEqual({ kind: 'rejected', reason: 'duplicate' });
    const mismatches: Partial<SourceInvalidation>[] = [
      { platform: 'telegram' }, { platform: 'telegram', scopeKey: 'telegram:group:17' },
      { scopeKey: 'telegram-blue:group:18' }, { kind: 'recall' }, { senderId: '24' },
      { messageId: '32' }, { threadId: '9' }, { threadId: undefined },
    ];
    for (const change of mismatches) expect(ingress.invalidateSource?.({ ...edit, ...change })).toBe(false);
    expect(handleControl.mock.calls[0]?.[1]?.aborted).toBe(false);
    expect(ingress.invalidateSource?.(edit)).toBe(true);
    expect(handleControl.mock.calls.map(([, signal]) => signal?.aborted)).toEqual([true, false, false]);
    gate.resolve(false);
    await expect(job).resolves.toEqual(rejected);
    await expect(Promise.all([peer, otherThread])).resolves.toEqual([{ kind: 'turn', result }, { kind: 'turn', result }]);
    expect(submit.mock.calls.map(call => call.length)).toEqual([2, 2]);
  });

  it('附加实例私聊只接受原作者的无话题撤回；不协作的控制面返回后仍拒绝交接', async () => {
    const { ingress, handleControl, ingest } = setup();
    const source: SourceInvalidation = { ...recall, platform: 'onebot-blue', scopeKey: 'qq-blue:private:23' };
    const gate = Promise.withResolvers<boolean>();
    handleControl.mockImplementationOnce(() => gate.promise);
    const job = ingress.submit({ ...event(source), chatType: 'private', groupId: undefined });
    expect(ingress.invalidateSource?.({ ...source, threadId: '8' })).toBe(false);
    expect(ingress.invalidateSource?.({ ...source, senderId: '24' })).toBe(false);
    expect(ingress.invalidateSource?.({ ...source, platform: 'onebot' })).toBe(false);
    expect(ingress.invalidateSource?.(source)).toBe(true);
    gate.resolve(false);
    await expect(job).resolves.toEqual(rejected);
    expect(ingest).not.toHaveBeenCalled();
  });

  it('平台不匹配的回调不能借用真实事件；上游在交接前退出也不启动 runner', async () => {
    const { ingress, ingest, submit } = setup();
    const upstream = new AbortController();
    ingest.mockImplementationOnce(async input => {
      const message = inbound(input);
      await ingress.deliver({ ...message, senderId: '24' });
      await ingress.deliver({ ...message, scopeKey: 'qq:group:18' });
      upstream.abort();
      await ingress.deliver(message);
      return { accepted: true };
    });
    await expect(ingress.submit(event(), upstream.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(submit).not.toHaveBeenCalled();
    expect(ingress.invalidateSource?.(recall)).toBe(false);
  });

  it('净化钩子同步重入时已登记来源；异常与上游取消均释放登记', async () => {
    const ctx = new Context();
    const { ingress, handleControl, ingest } = setup(ctx);
    ctx.once('bot/inbound-sanitize', () => { ingress.invalidateSource?.(recall); });
    await expect(ingress.submit(event())).resolves.toEqual(rejected);
    expect(handleControl).not.toHaveBeenCalled();
    handleControl.mockRejectedValueOnce(new Error('control failed'));
    await expect(ingress.submit(event())).rejects.toThrow('control failed');
    ingest.mockRejectedValueOnce(new Error('ingest failed'));
    await expect(ingress.submit(event())).rejects.toThrow('ingest failed');
    const upstream = new AbortController();
    const aborted = ingress.submit(event(), upstream.signal);
    upstream.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    await expect(ingress.submit(event())).resolves.toEqual({ kind: 'turn', result });
    await ctx.root.fiber.dispose();
  });

  it('runner 同步重入后仅由 runner 处理，保持调用参数且不重复提交', async () => {
    const { ingress, invalidateSource, submit, handleControl } = setup();
    const signal = new AbortController().signal;
    const onTurnStart = vi.fn();
    invalidateSource.mockReturnValue(true);
    submit.mockImplementationOnce(async (_event, message) => {
      ingress.invalidateSource?.(edit);
      await ingress.deliver(message!);
      return result;
    });
    const input = event(edit);
    await expect(ingress.submit(input, signal, { onTurnStart })).resolves.toEqual({ kind: 'turn', result });
    expect(invalidateSource).toHaveBeenCalledWith(edit);
    expect(handleControl.mock.calls[0]?.[1]?.aborted).toBe(false);
    expect(submit).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledWith(input, expect.objectContaining({ messageId: '31' }), signal, onTurnStart);
  });

  it('拒绝不合法回执；合成事件与无原事件的备用入站不能提供真人 @ 证明', async () => {
    const { ingress, invalidateSource, submit } = setup();
    expect(ingress.invalidateSource?.({ ...recall, kind: 'edit' })).toBe(false);
    expect(ingress.invalidateSource?.({ ...recall, scopeKey: 'qq:private:17' })).toBe(false);
    expect(ingress.invalidateSource?.({ ...recall, messageId: ' ' })).toBe(false);
    expect(ingress.invalidateSource?.({ ...recall, platform: 'webchat' })).toBe(false);
    expect(invalidateSource).not.toHaveBeenCalled();
    const job = ingress.submit({ ...event(), synthetic: true, humanInput: true });
    expect(ingress.invalidateSource?.(recall)).toBe(false);
    await expect(job).resolves.toEqual({ kind: 'turn', result });
    await ingress.deliver(inbound({
      adapterId: 'onebot', chatType: 'group', targetId: '17', senderId: '23', messageId: '32',
      text: '换个话题', raw: { isAtBot: true, humanInput: true },
    }));
    expect(submit.mock.calls[1]?.[0]).toMatchObject({ isAtBot: false, synthetic: true, isReplyToBot: false });
    expect(submit.mock.calls[1]?.[0].humanInput).toBeUndefined();
  });
});
