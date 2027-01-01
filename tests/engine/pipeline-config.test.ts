import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('pipeline runtime config', () => {
  it('exposes every runtime control in the schema and clamps persisted values', () => {
    const keys = [
      'hookTimeoutMs', 'noPermissionReply', 'blockedWords', 'safetyReplyText',
      'alsoUseInResponse',
      'debounceMs', 'maxToolTurns', 'llmTimeoutMs', 'toolResultMaxChars',
      'wakePrefixes', 'chatWakePrefix', 'privateWakePrefixRequired', 'wakeWords', 'cooldownMs', 'replyPrefix', 'segmentedReply',
      'forwardThreshold', 'replyWithMention', 'displayReasoningText',
      'showToolUseStatus', 'showToolCallResult', 'ignoreAtAll', 'uniqueSession',
      'emptyMentionWaiting', 'emptyMentionWaitingNeedReply',
      'reference', 'segment4', 'emptyReplyFallback',
    ] as const;
    expect(Object.keys(pipelinePlugin.schema.fields).sort()).toEqual([...keys].sort());
    for (const key of keys) {
      expect(pipelinePlugin.schema.fields[key]).toMatchObject({
        label: expect.any(String),
        group: expect.any(String),
      });
    }

    expect(pipelinePlugin.buildRuntimeConfig()).toEqual(pipelinePlugin.DEFAULT_PIPELINE_RUNTIME_CONFIG);
    expect(pipelinePlugin.buildRuntimeConfig()).toMatchObject({
      wakePrefixes: ['/'],
      chatWakePrefix: '',
      privateWakePrefixRequired: false,
      wakeWords: [],
      showToolCallResult: false,
      ignoreAtAll: true,
      uniqueSession: false,
      emptyMentionWaiting: true,
      emptyMentionWaitingNeedReply: false,
      alsoUseInResponse: true,
      reference: {
        maxChainDepth: 4,
        maxForwardDepth: 6,
        maxForwardNodes: 32,
        maxImages: 20,
        warnOnActionFailure: false,
      },
      segment4: {
        datetimeSystemPrompt: true,
        identifier: true,
        groupNameDisplay: true,
        promptPrefix: '{{prompt}}',
      },
    });
    expect(pipelinePlugin.schema.fields.wakePrefixes).toMatchObject({ type: 'string[]', default: ['/'] });
    expect(pipelinePlugin.schema.fields.chatWakePrefix).toMatchObject({ type: 'string', default: '' });
    expect(pipelinePlugin.schema.fields.privateWakePrefixRequired).toMatchObject({ type: 'boolean', default: false });
    expect(pipelinePlugin.schema.fields.alsoUseInResponse).toMatchObject({ type: 'boolean', default: true });
    expect(pipelinePlugin.schema.fields.ignoreAtAll).toMatchObject({ type: 'boolean', default: true });
    expect(pipelinePlugin.schema.fields.emptyMentionWaiting).toMatchObject({ type: 'boolean', default: true });
    expect(pipelinePlugin.schema.fields.emptyMentionWaitingNeedReply).toMatchObject({ type: 'boolean', default: false });
    expect(pipelinePlugin.schema.fields.segment4.help).toContain('昵称与 UID、群名与群号');
    expect(pipelinePlugin.schema.fields.segment4.help).toContain('上游');
    expect(pipelinePlugin.schema.fields.segment4.default).toEqual(pipelinePlugin.buildRuntimeConfig().segment4);
    const malformed = {
      hookTimeoutMs: 0,
      noPermissionReply: 'no',
      blockedWords: [' 敏感词 ', '', '敏感词', 42],
      safetyReplyText: '   ',
      debounceMs: -1,
      maxToolTurns: 99,
      llmTimeoutMs: 0,
      toolResultMaxChars: Number.NaN,
      wakePrefixes: [' ! ', '', '!', 42, ' !! ', '.'],
      chatWakePrefix: ' chat ',
      cooldownMs: -10,
      replyPrefix: '  ',
      segmentedReply: 'false',
      forwardThreshold: 0,
      replyWithMention: 1,
      displayReasoningText: 'true',
      showToolUseStatus: 0,
      emptyReplyFallback: '   ',
    } as unknown as pipelinePlugin.PipelinePluginConfig;
    expect(pipelinePlugin.buildRuntimeConfig(malformed)).toMatchObject({
      hookTimeoutMs: 1,
      noPermissionReply: true,
      blockedWords: ['敏感词', '42'],
      safetyReplyText: '内容不合规，已拦截',
      debounceMs: 0,
      maxToolTurns: 32,
      llmTimeoutMs: 1,
      toolResultMaxChars: 8000,
      wakePrefixes: ['!!', '!', '.'],
      chatWakePrefix: 'chat',
      cooldownMs: 0,
      replyPrefix: '  ',
      segmentedReply: true,
      forwardThreshold: 1,
      replyWithMention: false,
      displayReasoningText: false,
      showToolUseStatus: true,
      emptyReplyFallback: '嗯……我这边没组织好语言，你再说一遍？',
    });
    expect(pipelinePlugin.buildRuntimeConfig({
      hookTimeoutMs: '',
      llmTimeoutMs: null,
      toolResultMaxChars: true,
      wakePrefixes: '/',
      chatWakePrefix: 0,
    } as unknown as pipelinePlugin.PipelinePluginConfig)).toMatchObject({
      hookTimeoutMs: 3000,
      llmTimeoutMs: 120_000,
      toolResultMaxChars: 8000,
      wakePrefixes: ['/'],
      chatWakePrefix: '',
    });
  });

  it('respects explicit privacy choices and ignores malformed opt-ins', () => {
    const controls = { ignoreAtAll: false, alsoUseInResponse: false, emptyMentionWaitingNeedReply: true,
      segment4: { identifier: false, groupNameDisplay: false, datetimeSystemPrompt: false, promptPrefix: '文本：{{prompt}}' } };
    expect(pipelinePlugin.buildRuntimeConfig(controls)).toMatchObject(controls);
    expect(pipelinePlugin.buildRuntimeConfig({ segment4: { identifier: false } }).segment4)
      .toMatchObject({ identifier: false, groupNameDisplay: true });
    expect(pipelinePlugin.buildRuntimeConfig({ segment4: { identifier: 'false', groupNameDisplay: 1 } } as unknown as pipelinePlugin.PipelinePluginConfig).segment4)
      .toMatchObject({ identifier: false, groupNameDisplay: false });
  });

  it('updates the live policy atomically without restarting the pipeline service', async () => {
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pipelinePlugin, {
      blockedWords: ['旧词'],
      replyPrefix: '旧: ',
      debounceMs: 800,
    });

    expect(ctx.pipeline.getSafetyPolicy!()).toEqual({ blockedWords: ['旧词'], replyText: '内容不合规，已拦截' });
    expect(ctx.pipeline.getConfig!()).toMatchObject({ replyPrefix: '旧: ', debounceMs: 800 });

    ctx.pipeline.updateConfig!({
      blockedWords: ['新词'],
      safetyReplyText: '新的拦截文案',
      replyPrefix: '新: ',
      debounceMs: 0,
      wakePrefixes: ['!'],
      chatWakePrefix: 'chat',
      displayReasoningText: true,
    });

    expect(ctx.pipeline.getSafetyPolicy!()).toEqual({ blockedWords: ['新词'], replyText: '新的拦截文案' });
    expect(ctx.pipeline.getConfig!()).toMatchObject({
      blockedWords: ['新词'],
      safetyReplyText: '新的拦截文案',
      replyPrefix: '新: ',
      debounceMs: 0,
      wakePrefixes: ['!'],
      chatWakePrefix: 'chat',
      displayReasoningText: true,
      segmentedReply: true,
    });
    expect(ctx.pipeline.getConfig!().wakePrefixes).not.toBe(ctx.pipeline.getConfig!().wakePrefixes);
  });
});
