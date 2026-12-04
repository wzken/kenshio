import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ChatRequest, ChatResult, LlmService, PipelineService, UnifiedMessageEvent } from '../../src/contracts.ts';
import { runReasonLoop } from '../../src/engine/reason-loop.ts';

function makeEvent(): UnifiedMessageEvent {
  return {
    platform: 'onebot',
    chatType: 'group',
    sessionId: 'group:100',
    groupId: '100',
    senderId: 'u1',
    senderName: 'Alice',
    isAtBot: true,
    isReplyToBot: false,
    text: '查一下',
    reply: async () => {},
  };
}

function makeLlm(results: ChatResult[]): { service: LlmService; calls: ChatRequest[] } {
  const calls: ChatRequest[] = [];
  const service = {
    async chat(req: ChatRequest): Promise<ChatResult> {
      calls.push(req);
      const next = results.shift();
      if (!next) throw new Error('no more scripted results');
      return next;
    },
    async judge() { return {}; },
    async embed() { throw new Error('unused'); },
    embedProfile() { return undefined; },
  } as unknown as LlmService;
  return { service, calls };
}

describe('reason-loop（v2 主线推理）', () => {
  it('systemPrompt 只放稳定前缀；动态内容只在 user 消息里', async () => {
    const { service, calls } = makeLlm([{ text: '好的' }]);
    const pipeline = { async runTool() { return ''; } } as unknown as PipelineService;
    const result = await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent(),
      systemPrompt: '### 稳态锚点\n## 人格\n你是栞汐',
      userText: '### 自动工作记忆\n召回内容\n\n### 当前刺激\n查一下',
      tools: [],
    });
    expect(result.text).toBe('好的');
    expect(calls[0]!.systemPrompt).toBe('### 稳态锚点\n## 人格\n你是栞汐');
    expect(calls[0]!.messages.filter((message) => message.role === 'system')).toHaveLength(0);
    expect(String(calls[0]!.messages[0]!.content)).toContain('查一下');
  });

  it('S2 作为第一条 user 历史消息，S3/S4 紧随其后，systemBlocks 与 systemPrompt 同源', async () => {
    const { service, calls } = makeLlm([{ text: '好的' }]);
    const pipeline = { async runTool() { return ''; } } as unknown as PipelineService;
    const systemBlocks = [{ text: '### 稳态锚点', cache: true }];
    await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent(),
      systemPrompt: '### 稳态锚点',
      systemBlocks,
      historyText: '### 近期现场窗\nHISTORY',
      userText: '### 当前刺激\n查一下',
      tools: [],
    });

    expect(calls[0]!.systemBlocks).toEqual(systemBlocks);
    expect(calls[0]!.messages.map((message) => message.role)).toEqual(['user', 'user']);
    expect(String(calls[0]!.messages[0]!.content)).toContain('HISTORY');
    expect(String(calls[0]!.messages[1]!.content)).toContain('查一下');
  });

  it('末轮保留 tools 只传 toolChoice=none，并拒绝执行末轮 tool call', async () => {
    const { service, calls } = makeLlm([
      { text: '', toolCalls: [{ id: 'c1', name: 'calc', args: { x: 1 } }] },
      { text: '', toolCalls: [{ id: 'c2', name: 'calc', args: { x: 2 } }] },
    ]);
    const runTool = vi.fn(async () => '2');
    const pipeline = { runTool } as unknown as PipelineService;
    const result = await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent(),
      systemPrompt: 'sys',
      userText: 'user',
      tools: [{
        name: 'calc',
        description: '计算',
        parameters: { type: 'object' },
        execute: async () => '',
      }],
      maxToolTurns: 1,
    });

    expect(result.toolTurns).toBe(1);
    expect(runTool).toHaveBeenCalledTimes(1);
    expect(calls[1]!.tools).toHaveLength(1);
    expect(calls[1]!.toolChoice).toBe('none');
  });

  it('工具轮次：执行 → 回填 tool 消息 → 继续直到给出最终文本', async () => {
    const { service, calls } = makeLlm([
      { text: '', toolCalls: [{ id: 'call-1', name: 'memory_recall', args: { query: '猫' } }] },
      { text: '它叫团子' },
    ]);
    const runTool = vi.fn(async () => '团子');
    const pipeline = { runTool } as unknown as PipelineService;
    const progress: string[] = [];

    const result = await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent(),
      systemPrompt: 'sys',
      userText: 'user',
      tools: [{
        name: 'memory_recall',
        description: '检索',
        parameters: { type: 'object' },
        execute: async () => '',
      }],
      onToolProgress: (kind, tool) => progress.push(`${kind}:${tool}`),
    });

    expect(runTool).toHaveBeenCalledWith('memory_recall', { query: '猫' }, expect.anything(), undefined);
    expect(result.text).toBe('它叫团子');
    expect(result.toolTurns).toBe(1);
    expect(progress).toEqual(['tool_start:memory_recall', 'tool_end:memory_recall']);
    expect(calls[1]!.messages.some((message) => message.role === 'tool' && message.content === '团子')).toBe(true);
  });

  it('按 displayReasoningText / showToolUseStatus 过滤思考与工具进度事件', async () => {
    const run = async (displayReasoningText: boolean, showToolUseStatus: boolean) => {
      let call = 0;
      const service = {
        async chat(req: ChatRequest): Promise<ChatResult> {
          req.onDelta?.({ reasoning: '内部思考' });
          req.onDelta?.({ text: '可见增量' });
          call += 1;
          return call === 1
            ? { text: '', toolCalls: [{ id: 'progress', name: 'calc', args: {} }] }
            : { text: '最终回复' };
        },
        async judge() { return {}; },
        async embed() { throw new Error('unused'); },
        embedProfile() { return undefined; },
      } as unknown as LlmService;
      const progress: Array<{ kind: string; tool?: string }> = [];
      const event: UnifiedMessageEvent = {
        ...makeEvent(),
        onProgress: (update) => progress.push(update),
      };
      await runReasonLoop({
        llm: service,
        pipeline: { async runTool() { return 'ok'; } } as unknown as PipelineService,
        event,
        systemPrompt: 'sys',
        userText: 'user',
        tools: [{
          name: 'calc',
          description: '计算',
          parameters: { type: 'object' },
          execute: async () => '',
        }],
        displayReasoningText,
        showToolUseStatus,
      });
      return progress;
    };

    const hidden = await run(false, false);
    expect(hidden.map((update) => update.kind)).toEqual(['delta', 'delta']);
    expect(hidden.some((update) => update.kind === 'reasoning')).toBe(false);
    expect(hidden.some((update) => update.kind === 'tool_start' || update.kind === 'tool_end')).toBe(false);

    const visible = await run(true, true);
    expect(visible.map((update) => update.kind)).toEqual([
      'reasoning', 'delta', 'tool_start', 'tool_end', 'reasoning', 'delta',
    ]);
  });

  it('showToolCallResult 默认不展示结果，开启后先脱敏再截断', async () => {
    const secretOutput = 'Authorization: Bearer super-secret-token\n' + 'x'.repeat(500);
    const run = async (showToolCallResult: boolean) => {
      const { service } = makeLlm([
        { text: '', toolCalls: [{ id: 'visible-result', name: 'calc', args: {} }] },
        { text: '最终回复' },
      ]);
      const progress: Array<{ kind: string; tool?: string; text?: string }> = [];
      await runReasonLoop({
        llm: service,
        pipeline: { async runTool() { return secretOutput; } } as unknown as PipelineService,
        event: {
          ...makeEvent(),
          onProgress: (update) => progress.push(update),
        },
        systemPrompt: 'sys',
        userText: 'user',
        tools: [{
          name: 'calc',
          description: '计算',
          parameters: { type: 'object' },
          execute: async () => '',
        }],
        showToolUseStatus: true,
        showToolCallResult,
      });
      return progress;
    };

    const hidden = await run(false);
    expect(hidden.find((update) => update.kind === 'tool_end')?.text).toBeUndefined();

    const visible = await run(true);
    const result = visible.find((update) => update.kind === 'tool_end')?.text ?? '';
    expect(result).toContain('Authorization: [REDACTED] [REDACTED]');
    expect(result).not.toContain('super-secret-token');
    expect(result).toContain('结果过长已截断');
    expect(result.length).toBeLessThan(secretOutput.length);
  });

  it('未授权工具不执行；上游异常返回 error 而不是抛出', async () => {
    const { service } = makeLlm([{ text: '', toolCalls: [{ id: 'c1', name: 'outer_tool', args: {} }] }]);
    const runTool = vi.fn(async () => '不应执行');
    const pipeline = { runTool } as unknown as PipelineService;
    const result = await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent(),
      systemPrompt: 'sys',
      userText: 'user',
      tools: [],
      maxToolTurns: 1,
    });
    expect(runTool).not.toHaveBeenCalled();
    expect(result.text).toBe('');

    const failing = makeLlm([]);
    const failed = await runReasonLoop({
      llm: failing.service,
      pipeline,
      event: makeEvent(),
      systemPrompt: 'sys',
      userText: 'user',
      tools: [],
    });
    expect(failed.error).toBeTruthy();
    expect(failed.aborted).toBe(false);
  });

  it('外部取消立即返回 aborted', async () => {
    const { service } = makeLlm([]);
    const pipeline = { async runTool() { return ''; } } as unknown as PipelineService;
    const controller = new AbortController();
    controller.abort();
    const result = await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent(),
      systemPrompt: 'sys',
      userText: 'user',
      tools: [],
      signal: controller.signal,
    });
    expect(result.aborted).toBe(true);
  });

  it('ENGINE-04: send_meme 产出的本地图片收进 outboundImages，只把自然语言确认喂回模型', async () => {
    const { service, calls } = makeLlm([
      { text: '', toolCalls: [{ id: 'c1', name: 'send_meme', args: { mood: '开心' } }] },
      { text: '好耶' },
    ]);
    const blobPath = '/repo/data/media/blobs/ab/' + 'a'.repeat(64) + '.png';
    const runTool = vi.fn(async () => ({
      text: '已选定表情包「猫猫」',
      images: [blobPath],
    }));
    const pipeline = { runTool } as unknown as PipelineService;

    const result = await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent(),
      systemPrompt: 'sys',
      userText: 'user',
      tools: [{
        name: 'send_meme',
        description: '发表情包',
        parameters: { type: 'object' },
        execute: async () => '',
      }],
    });

    expect(result.outboundImages).toEqual([blobPath]);
    expect(result.text).toBe('好耶');
    // 模型只看到自然语言确认：绝不能把本地路径或 JSON 灌回上下文。
    const toolMessage = calls[1]!.messages.find((message) => message.role === 'tool');
    expect(String(toolMessage?.content)).toBe('已选定表情包「猫猫」');
    expect(String(toolMessage?.content)).not.toContain('/data/media/blobs');
  });

  it('ENGINE-04: 工具声明的 files 收进 outboundFiles，只把自然语言确认喂回模型', async () => {
    const { service, calls } = makeLlm([
      { text: '', toolCalls: [{ id: 'f1', name: 'workspace_send_file', args: { path: 'notes/todo.md' } }] },
      { text: '文件给你了' },
    ]);
    const file = '/repo/data/workspaces/abc123/notes/todo.md';
    const runTool = vi.fn(async () => ({
      text: '已把会话工作区里的「todo.md」作为附件发送。',
      files: [{ file, name: 'todo.md' }],
    }));
    const pipeline = { runTool } as unknown as PipelineService;

    const result = await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent(),
      systemPrompt: 'sys',
      userText: '把待办发给我',
      tools: [{
        name: 'workspace_send_file',
        description: '发文件',
        parameters: { type: 'object' },
        execute: async () => '',
      }],
    });

    expect(result.outboundFiles).toEqual([{ file, name: 'todo.md' }]);
    expect(result.text).toBe('文件给你了');
    const toolMessage = calls[1]!.messages.find((message) => message.role === 'tool');
    expect(String(toolMessage?.content)).toBe('已把会话工作区里的「todo.md」作为附件发送。');
    expect(String(toolMessage?.content)).not.toContain('/data/workspaces');
  });

  it('ENGINE-04: outboundFiles 去重且单轮最多 3 个文件', async () => {
    const { service } = makeLlm([
      { text: '', toolCalls: [{ id: 'f2', name: 'multi_file', args: {} }] },
      { text: '都发你了' },
    ]);
    const runTool = vi.fn(async () => ({
      text: '附件已准备',
      files: [
        { file: '/w/a.md', name: 'a.md' },
        { file: '/w/a.md', name: 'dup.md' },
        { file: '/w/b.md' },
        { file: '/w/c.md' },
        { file: '/w/d.md' },
      ],
    }));
    const pipeline = { runTool } as unknown as PipelineService;

    const result = await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent(),
      systemPrompt: 'sys',
      userText: 'user',
      tools: [{
        name: 'multi_file',
        description: '多附件',
        parameters: { type: 'object' },
        execute: async () => '',
      }],
    });

    expect(result.outboundFiles).toEqual([
      { file: '/w/a.md', name: 'a.md' },
      { file: '/w/b.md' },
      { file: '/w/c.md' },
    ]);
  });

  it('ENGINE-04: 单轮最多收 1 张图，多余的图片被丢弃', async () => {
    const { service } = makeLlm([
      {
        text: '',
        toolCalls: [
          { id: 'c1', name: 'send_meme', args: { mood: '开心' } },
          { id: 'c2', name: 'send_meme', args: { mood: '无语' } },
        ],
      },
      { text: '好' },
    ]);
    const first = '/blobs/' + '1'.repeat(64) + '.png';
    const second = '/blobs/' + '2'.repeat(64) + '.png';
    let call = 0;
    const runTool = vi.fn(async () => {
      call += 1;
      return { text: '已选定', images: [call === 1 ? first : second] };
    });
    const pipeline = { runTool } as unknown as PipelineService;

    const result = await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent(),
      systemPrompt: 'sys',
      userText: 'user',
      tools: [{
        name: 'send_meme',
        description: '发表情包',
        parameters: { type: 'object' },
        execute: async () => '',
      }],
    });

    expect(result.outboundImages).toEqual([first]);
  });

  it('finishReason=length 直接剥离残缺 toolCalls，绝不执行', async () => {
    const { service } = makeLlm([
      {
        text: '写到一半',
        finishReason: 'length',
        toolCalls: [{ id: 'c1', name: 'calc', args: { x: 1 } }],
      },
    ]);
    const runTool = vi.fn(async () => '2');
    const pipeline = { runTool } as unknown as PipelineService;
    const result = await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent(),
      systemPrompt: 'sys',
      userText: 'user',
      tools: [{
        name: 'calc',
        description: '计算',
        parameters: { type: 'object' },
        execute: async () => '',
      }],
    });

    expect(result.text).toBe('写到一半');
    expect(result.toolTurns).toBe(0);
    expect(runTool).not.toHaveBeenCalled();
  });

  it('parseError 的参数不执行，回传结构化纠错让模型自纠', async () => {
    const { service, calls } = makeLlm([
      {
        text: '',
        toolCalls: [{
          id: 'bad',
          name: 'calc',
          args: {},
          parseError: '参数不是合法 JSON',
        }],
      },
      { text: '已修正' },
    ]);
    const runTool = vi.fn(async () => '2');
    const pipeline = { runTool } as unknown as PipelineService;
    const result = await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent(),
      systemPrompt: 'sys',
      userText: 'user',
      tools: [{
        name: 'calc',
        description: '计算',
        parameters: { type: 'object' },
        execute: async () => '',
      }],
    });

    expect(runTool).not.toHaveBeenCalled();
    expect(result.text).toBe('已修正');
    const toolMessage = calls[1]!.messages.find((message) => message.role === 'tool');
    expect(String(toolMessage?.content)).toContain('未执行');
    expect(String(toolMessage?.content)).toContain('合法 JSON 对象');
  });

  it('同轮 assistant 消息保留 reasoning', async () => {
    const { service, calls } = makeLlm([
      {
        text: '',
        reasoning: '先查一下',
        toolCalls: [{ id: 'c1', name: 'calc', args: { x: 1 } }],
      },
      { text: '结果 2' },
    ]);
    const pipeline = { async runTool() { return '2'; } } as unknown as PipelineService;
    await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent(),
      systemPrompt: 'sys',
      userText: 'user',
      tools: [{
        name: 'calc',
        description: '计算',
        parameters: { type: 'object' },
        execute: async () => '',
      }],
    });

    const assistant = calls[1]!.messages.find((message) => message.role === 'assistant');
    expect(assistant?.reasoning).toBe('先查一下');
    expect(assistant?.toolCalls?.[0]?.id).toBe('c1');
  });

  it('超长工具输出落盘并保留首尾', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-reason-spill-'));
    try {
      const head = 'A'.repeat(600);
      const tail = 'C'.repeat(400);
      const output = `${head}${'B'.repeat(8000)}${tail}`;
      const { service, calls } = makeLlm([
        { text: '', toolCalls: [{ id: 'spill-1', name: 'dump', args: {} }] },
        { text: '看完了' },
      ]);
      const pipeline = { async runTool() { return output; } } as unknown as PipelineService;
      const result = await runReasonLoop({
        llm: service,
        pipeline,
        event: { ...makeEvent(), messageId: 'turn-1' },
        scopeKey: 'web:private:tool-spill-test',
        systemPrompt: 'sys',
        userText: 'user',
        tools: [{
          name: 'dump',
          description: 'dump',
          parameters: { type: 'object' },
          execute: async () => '',
        }],
        dataDir,
        toolResultMaxChars: 1000,
      });

      expect(result.text).toBe('看完了');
      const toolMessage = calls[1]!.messages.find((message) => message.role === 'tool');
      const content = String(toolMessage?.content);
      expect(content.startsWith(head)).toBe(true);
      expect(content).toContain(tail);
      const spillName = fs.readdirSync(path.join(dataDir, 'cache', 'tool-spill'))[0];
      expect(spillName).toMatch(/^(?:[a-f0-9]{32}-){2}[a-f0-9]{32}\.txt$/);
      expect(content).toContain(`data/cache/tool-spill/${spillName}`);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('CONTEXT_OVERFLOW 强制裁剪后自动重试 1 次', async () => {
    const calls: ChatRequest[] = [];
    const service = {
      async chat(req: ChatRequest): Promise<ChatResult> {
        calls.push(req);
        if (calls.length === 1) {
          return { text: '', toolCalls: [{ id: 't1', name: 'dump', args: {} }] };
        }
        if (calls.length === 2) {
          return { text: '', toolCalls: [{ id: 't2', name: 'dump', args: {} }] };
        }
        if (calls.length === 3) {
          throw Object.assign(new Error('overflow'), { code: 'CONTEXT_OVERFLOW' });
        }
        return { text: '恢复了' };
      },
      async judge() { return {}; },
      async embed() { throw new Error('unused'); },
      embedProfile() { return undefined; },
    } as unknown as LlmService;
    const pipeline = { async runTool() { return 'Z'.repeat(2000); } } as unknown as PipelineService;

    const result = await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent(),
      systemPrompt: 'sys',
      userText: 'user',
      tools: [{
        name: 'dump',
        description: 'dump',
        parameters: { type: 'object' },
        execute: async () => '',
      }],
      contextWindow: 100_000,
    });

    expect(result.text).toBe('恢复了');
    expect(calls).toHaveLength(4);
    const toolMessages = calls[3]!.messages.filter((message) => message.role === 'tool');
    expect(String(toolMessages[0]?.content)).toContain('历史工具输出已压缩');
    expect(String(toolMessages[1]?.content)).toBe('Z'.repeat(2000));
  });

  it('maxToolTurns 倒数第二轮追加软着陆提示', async () => {
    const { service, calls } = makeLlm([
      { text: '', toolCalls: [{ id: 'c1', name: 'calc', args: { step: 1 } }] },
      { text: '', toolCalls: [{ id: 'c2', name: 'calc', args: { step: 2 } }] },
      { text: '', toolCalls: [{ id: 'c3', name: 'calc', args: { step: 3 } }] },
      { text: '收尾' },
    ]);
    const pipeline = { async runTool() { return 'ok'; } } as unknown as PipelineService;

    const result = await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent(),
      systemPrompt: 'sys',
      userText: 'user',
      tools: [{
        name: 'calc',
        description: '计算',
        parameters: { type: 'object' },
        execute: async () => '',
      }],
      maxToolTurns: 4,
    });

    expect(result.text).toBe('收尾');
    expect(calls[3]!.messages.some((message) => String(message.content).includes('接近上限'))).toBe(true);
  });

  it('P3.4: 工具批次边界消费 steer，先 commit 再以 [同用户追问] 注入下一步', async () => {
    const { service, calls } = makeLlm([
      { text: '', toolCalls: [{ id: 'c1', name: 'calc', args: { step: 1 } }] },
      { text: '收到补充' },
    ]);
    const pipeline = { async runTool() { return 'ok'; } } as unknown as PipelineService;
    const commit = vi.fn((_signal: AbortSignal | undefined, inject: (isAdmin: boolean) => void) => inject(false));
    const resolve = vi.fn();
    const result = await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent(),
      systemPrompt: 'sys',
      userText: 'user',
      tools: [{
        name: 'calc',
        description: '计算',
        parameters: { type: 'object' },
        execute: async () => '',
      }],
      drainSteer: () => [{
        id: 's1',
        text: '还有一点',
        senderId: 'u1',
        targetActorUid: 'u1',
        receivedAt: 1,
        commit,
        resolve,
      }],
    });
    expect(result.text).toBe('收到补充');
    expect(commit).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(true);
    expect(calls[1]!.messages).toContainEqual({ role: 'user', content: '[同用户追问] "还有一点"' });
  });

  it('P3.4: 支持 vision 时引用图最多 3 张以续轮消息注入，非 http 图直接忽略', async () => {
    const calls: ChatRequest[] = [];
    const service = {
      async chat(req: ChatRequest): Promise<ChatResult> {
        calls.push(req);
        return { text: '看到了' };
      },
      async judge() { return {}; },
      async embed() { throw new Error('unused'); },
      embedProfile() { return undefined; },
      resolveModelInfo() {
        return { contextWindow: 128_000, capabilities: { vision: true, tools: true } };
      },
    } as unknown as LlmService;
    const pipeline = { async runTool() { return ''; } } as unknown as PipelineService;
    await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent(),
      systemPrompt: 'sys',
      userText: 'user',
      tools: [],
      referenceImages: [
        'https://img.example/1.png',
        'https://img.example/2.png',
        'https://img.example/3.png',
        'https://img.example/4.png',
        '/private/local.png',
      ],
    });
    const imageParts = calls[0]!.messages.flatMap((message) =>
      Array.isArray(message.content) ? message.content.filter((part) => part.type === 'image') : [],
    );
    expect(imageParts).toEqual([
      { type: 'image', url: 'https://img.example/1.png' },
      { type: 'image', url: 'https://img.example/2.png' },
      { type: 'image', url: 'https://img.example/3.png' },
    ]);
  });
});
