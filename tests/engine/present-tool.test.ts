import { spillToolOutput } from '../../src/engine/tool-spill.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  Context,
  type ChatRequest,
  type ChatResult,
  type Deliverable,
  type LlmService,
  type PipelineService,
  type ReplyContent,
  type ScopeKey,
  type UnifiedMessageEvent,
} from '../../src/contracts.ts';
import { parseActionCard, sanitizeActionCards } from '../../src/engine/action-card.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import { runReasonLoop } from '../../src/engine/reason-loop.ts';
import * as extWorkspace from '../../plugins/ext-workspace.ts';

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const tempDirs: string[] = [];

function makeDataDir(): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-present-'));
  tempDirs.push(base);
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  return dataDir;
}

afterAll(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeEvent(scopeKey: string, messageId?: string): UnifiedMessageEvent {
  const [network, chatType, ...rest] = scopeKey.split(':');
  return {
    platform: network === 'web' ? 'webchat' : 'onebot',
    chatType: chatType === 'private' ? 'private' : 'group',
    sessionId: `${chatType}:${rest.join(':')}`,
    groupId: chatType === 'group' ? rest.join(':') : undefined,
    scopeKey: scopeKey as ScopeKey,
    ...(messageId ? { messageId } : {}),
    senderId: 'u-1',
    senderName: 'Tester',
    isAtBot: true,
    isReplyToBot: false,
    text: '交稿',
    reply: async () => {},
  } as UnifiedMessageEvent;
}

async function createEnv() {
  const dataDir = makeDataDir();
  const ctx = new Context();
  await ctx.plugin(pipelinePlugin, {});
  await ctx.plugin(
    { name: extWorkspace.name, inject: extWorkspace.inject.required, apply: extWorkspace.apply },
    { __dataDir: dataDir },
  );
  const pipeline = ctx.get('pipeline') as unknown as {
    listTools(): Array<{ name: string; plugin: string; spec: { resident?: boolean; triggers?: string[] } }>;
    invokeTool(name: string, args: unknown, event?: UnifiedMessageEvent): Promise<string | ReplyContent>;
  };
  return { ctx, dataDir, pipeline };
}

interface PresentedContent {
  text?: string;
  deliverables?: Deliverable[];
  files?: Array<{ file?: string; name?: string }>;
}

function presented(content: string | ReplyContent): PresentedContent {
  expect(typeof content).toBe('object');
  return content as unknown as PresentedContent;
}

describe('present_artifact 显式交稿', () => {
  it('注册为非常驻工具，且返回结构化 deliverables + IM 附件降级', async () => {
    const { ctx, dataDir, pipeline } = await createEnv();
    const event = makeEvent('qq:group:6001');
    const tools = pipeline.listTools().filter((tool) => tool.plugin === 'ext-workspace');
    const present = tools.find((tool) => tool.name === 'present_artifact');
    expect(present).toBeTruthy();
    expect(present?.spec.resident ?? false).toBe(false);
    expect(present?.spec.triggers?.length ?? 0).toBeGreaterThan(0);

    await pipeline.invokeTool('workspace_write', { path: 'reports/2026.md', content: '# 年度报告' }, event);
    const writeResult = presented(await pipeline.invokeTool('present_artifact', {
      path: 'reports/2026.md',
      title: '2026 报告',
      summary: '包含年度总结与图表',
    }, event));
    const expected = fs.realpathSync(path.join(extWorkspace.workspaceDirOf(dataDir, 'qq:group:6001'), 'reports', '2026.md'));
    expect(writeResult.deliverables).toEqual([{
      path: expected,
      title: '2026 报告',
      mime: 'text/markdown',
      kind: 'markdown',
    }]);
    expect(writeResult.files).toEqual([{ file: expected, name: '2026.md' }]);
    expect(String(writeResult.text)).toContain('2026 报告');
    expect(String(writeResult.text)).not.toContain(expected);
    await ctx.root.fiber.dispose();
  });

  it('按 magic bytes 识别图片，并拒绝后缀与内容不一致', async () => {
    const { ctx, dataDir, pipeline } = await createEnv();
    const event = makeEvent('web:private:u1');
    const root = extWorkspace.workspaceDirOf(dataDir, 'web:private:u1');
    fs.mkdirSync(path.join(root, 'charts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'charts', 'trend.png'), PNG_BYTES);
    fs.writeFileSync(path.join(root, 'charts', 'fake.png'), 'not a png', 'utf8');

    const image = presented(await pipeline.invokeTool('present_artifact', { path: 'charts/trend.png' }, event));
    expect(image.deliverables?.[0]?.kind).toBe('image');
    expect(image.deliverables?.[0]?.mime).toBe('image/png');
    expect(image.deliverables?.[0]?.title).toBe('trend.png');

    const fake = await pipeline.invokeTool('present_artifact', { path: 'charts/fake.png' }, event);
    expect(String(fake)).toContain('magic bytes');
    await ctx.root.fiber.dispose();
  });

  it('拒绝路径穿越、绝对路径、符号链接逃逸与 SVG', async () => {
    const { ctx, dataDir, pipeline } = await createEnv();
    const event = makeEvent('qq:group:6002');
    const root = extWorkspace.workspaceDirOf(dataDir, 'qq:group:6002');
    fs.mkdirSync(root, { recursive: true });
    const outside = path.join(dataDir, 'outside.md');
    fs.writeFileSync(outside, 'secret', 'utf8');
    fs.symlinkSync(outside, path.join(root, 'link.md'));
    fs.writeFileSync(path.join(root, 'evil.svg'), '<svg onload="alert(1)"></svg>', 'utf8');

    for (const hostile of ['../outside.md', '/etc/passwd', 'C:/Windows/win.ini']) {
      expect(String(await pipeline.invokeTool('present_artifact', { path: hostile }, event))).toMatch(/非法文件路径|路径越出/);
    }
    expect(String(await pipeline.invokeTool('present_artifact', { path: 'link.md' }, event))).toMatch(/符号链接/);
    expect(String(await pipeline.invokeTool('present_artifact', { path: 'evil.svg' }, event))).toContain('SVG');
    await ctx.root.fiber.dispose();
  });

  it('超过 20MB 的产物直接拒绝', async () => {
    const { ctx, dataDir, pipeline } = await createEnv();
    const event = makeEvent('qq:group:6003');
    const root = extWorkspace.workspaceDirOf(dataDir, 'qq:group:6003');
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, 'huge.bin');
    const fd = fs.openSync(file, 'w');
    fs.ftruncateSync(fd, 20 * 1024 * 1024 + 1);
    fs.closeSync(fd);

    expect(String(await pipeline.invokeTool('present_artifact', { path: 'huge.bin' }, event))).toContain('超过交稿上限');
    await ctx.root.fiber.dispose();
  });

  it('受控 spill 目录只允许本轮文件', async () => {
    const { ctx, dataDir, pipeline } = await createEnv();
    const event = makeEvent('qq:group:6004', 'turn-1');
    const spill = (turnId: string) => spillToolOutput('long output', {
      dataDir, scopeKey: 'qq:group:6004', turnId, callId: 'call-1', maxChars: 4,
    }).match(/data\/cache\/tool-spill\/[\w.-]+\.txt/)![0];

    const ok = presented(await pipeline.invokeTool('present_artifact', {
      path: spill('turn-1'),
    }, event));
    expect(ok.deliverables?.[0]?.kind).toBe('code');
    expect(ok.deliverables?.[0]?.mime).toBe('text/plain');

    const denied = await pipeline.invokeTool('present_artifact', {
      path: spill('turn-2'),
    }, event);
    expect(String(denied)).toContain('其他会话');
    await ctx.root.fiber.dispose();
  });
});

describe('action-card 零副作用协议', () => {
  it.each(['apr-abcdef', 'cfg-1234abcd'])('保留合法审批卡片 %s', (requestId) => {
    const actions = [{ label: '批准', kind: 'approval', requestId, allow: true },
      { label: '拒绝', kind: 'approval', requestId, allow: false }];
    const payload = { title: '审批', actions };
    const block = ['```action-card', JSON.stringify(payload), '```'].join('\n');
    expect(parseActionCard(payload)).toEqual(payload);
    expect(sanitizeActionCards(block)).toBe(block);
  });

  it.each([{ requestId: 'apr-ABCDEF', allow: true }, { requestId: 'cfg-1234abcd', allow: 'true' },
    { requestId: 'cfg-12345', allow: false }, { requestId: '../cfg-1234abcd', allow: false }])('整块降级非法审批卡片 %j', (input) => {
    const payload = { title: '审批', actions: [{ label: '确认', kind: 'approval', ...input }] };
    const json = JSON.stringify(payload);
    expect(parseActionCard(payload)).toBeUndefined();
    expect(sanitizeActionCards(['```action-card', json, '```'].join('\n'))).toBe(['```json', json, '```'].join('\n'));
  });

  it('合法 prompt/navigate 白名单保留原块', () => {
    const block = [
      '```action-card',
      JSON.stringify({
        title: '下一步',
        description: '需要我继续吗',
        actions: [
          { label: '打开星图', kind: 'navigate', route: '#cognitive/space' },
          { label: '继续', kind: 'prompt', prompt: '继续生成图表' },
        ],
      }),
      '```',
    ].join('\n');
    expect(sanitizeActionCards(block)).toBe(block);
    expect(parseActionCard(JSON.parse(block.split('\n')[1]!))).toBeTruthy();
  });

  it('非法 JSON、未知动作与外链路由整块降级为普通代码块', () => {
    const broken = '```action-card\n{"title":}\n```';
    expect(sanitizeActionCards(broken)).toBe('```json\n{"title":}\n```');

    const badKind = '```action-card\n{"title":"x","actions":[{"label":"跑","kind":"shell","prompt":"rm -rf /"}]}\n```';
    expect(sanitizeActionCards(badKind).startsWith('```json')).toBe(true);

    const external = '```action-card\n{"title":"x","actions":[{"label":"外链","kind":"navigate","route":"https://evil.test"}]}\n```';
    expect(sanitizeActionCards(external).startsWith('```json')).toBe(true);
  });
});

function makeLlm(results: ChatResult[], vision: boolean): {
  service: LlmService;
  calls: ChatRequest[];
} {
  const calls: ChatRequest[] = [];
  const service = {
    async chat(req: ChatRequest): Promise<ChatResult> {
      calls.push(req);
      const next = results.shift();
      if (!next) throw new Error('no more scripted results');
      return next;
    },
    resolveModelInfo() {
      return { uid: 'mock/model', capabilities: { vision, tools: true, jsonMode: false, reasoning: false, embedding: false } };
    },
    async judge() { return {}; },
    async embed() { throw new Error('unused'); },
    embedProfile() { return undefined; },
  } as unknown as LlmService;
  return { service, calls };
}

describe('reason-loop 交稿与视觉自检', () => {
  it('收集 deliverables；vision=true 时至多注入 1 张 reviewImages，且不混入盲发图片', async () => {
    const { service, calls } = makeLlm([
      { text: '', toolCalls: [{ id: 'p1', name: 'present_artifact', args: { path: 'a.md' } }] },
      { text: '交稿完成' },
    ], true);
    const deliverable: Deliverable = { path: '/tmp/report.md', title: '报告', mime: 'text/markdown', kind: 'markdown' };
    const runTool = vi.fn(async () => ({
      text: '已交稿「报告」',
      images: ['/tmp/blind.png'],
      deliverables: [deliverable, deliverable, { path: '/tmp/bad.txt', kind: 'nope' }],
      reviewImages: ['/tmp/generated.png', '/tmp/second.png'],
      files: [{ file: '/tmp/report.md', name: 'report.md' }],
    }));
    const pipeline = { runTool } as unknown as PipelineService;

    const result = await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent('qq:group:6005'),
      systemPrompt: 'sys',
      userText: '生成报告',
      tools: [{
        name: 'present_artifact',
        description: '交稿',
        parameters: { type: 'object' },
        execute: async () => '',
      }],
    });

    expect(result.deliverables).toEqual([deliverable]);
    expect(result.reviewImages).toEqual(['/tmp/generated.png']);
    expect(result.outboundImages).toEqual(['/tmp/blind.png']);
    const toolMessage = calls[1]!.messages.find((message) => message.role === 'tool');
    expect(String(toolMessage?.content)).toBe('已交稿「报告」');
    expect(String(toolMessage?.content)).not.toContain('/tmp/report.md');
    const reviewMessage = calls[1]!.messages.at(-1);
    expect(reviewMessage?.role).toBe('user');
    expect(Array.isArray(reviewMessage?.content)).toBe(true);
    expect(reviewMessage?.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'image', path: '/tmp/generated.png' }),
    ]));
  });

  it('vision=false 时不注入 reviewImages，但保留 images 盲发队列', async () => {
    const { service, calls } = makeLlm([
      { text: '', toolCalls: [{ id: 'p2', name: 'present_artifact', args: {} }] },
      { text: '完成' },
    ], false);
    const pipeline = {
      async runTool() {
        return {
          text: '已生成',
          images: ['/tmp/blind.png'],
          reviewImages: ['/tmp/generated.png'],
        };
      },
    } as unknown as PipelineService;

    const result = await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent('qq:group:6006'),
      systemPrompt: 'sys',
      userText: '画图',
      tools: [{
        name: 'present_artifact',
        description: '交稿',
        parameters: { type: 'object' },
        execute: async () => '',
      }],
    });

    expect(result.reviewImages).toBeUndefined();
    expect(result.outboundImages).toEqual(['/tmp/blind.png']);
    const hasImagePart = calls[1]!.messages.some((message) =>
      Array.isArray(message.content) && message.content.some((part) => part.type === 'image'),
    );
    expect(hasImagePart).toBe(false);
  });

  it('最终文本中的非法 action-card 自动降级', async () => {
    const { service } = makeLlm([
      { text: '```action-card\n{"title":"x","actions":[{"label":"外链","kind":"navigate","route":"https://evil.test"}]}\n```' },
    ], false);
    const pipeline = { async runTool() { return ''; } } as unknown as PipelineService;
    const result = await runReasonLoop({
      llm: service,
      pipeline,
      event: makeEvent('qq:group:6007'),
      systemPrompt: 'sys',
      userText: 'user',
      tools: [],
    });
    expect(result.text.startsWith('```json')).toBe(true);
  });
});
