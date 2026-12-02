import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context, type UnifiedMessageEvent } from '../../src/contracts.ts';
import * as authPlugin from '../../src/plugins/auth.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import * as toolHelp from '../../plugins/tool-help.ts';

/**
 * `/help` 聚合入口：人机友好性的第一条命令。
 * 关键约束：普通成员看不到 🔒 条目、关键词能过滤、空结果给可操作的提示。
 */
describe('tool-help (/help 能力目录)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!;
  });

  async function setup(helpConfig: Record<string, unknown> = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-help-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const adminsPath = path.join(dir, 'admins.json');
    fs.writeFileSync(adminsPath, JSON.stringify([{ platform: 'onebot', uid: '10001' }]), 'utf8');
    const ctx = new Context();
    await ctx.plugin(authPlugin, { adminsPath });
    await ctx.plugin(pipelinePlugin, {});
    // 造两个能力的"邻居插件"：一个公开、一个管理员专用；插件名决定 /help 里的分组归属。
    await ctx.plugin({
      name: 'ext-demo',
      inject: ['pipeline'],
      apply(subCtx: Context) {
        subCtx.pipeline.registerTool({
          name: 'demo_public', scope: 'all', triggers: ['示例'],
          description: '公开示例能力', parameters: { type: 'object', properties: {} },
          async execute() { return 'ok'; },
        });
        subCtx.pipeline.registerTool({
          name: 'demo_admin', scope: 'all', adminOnly: true, slashCommand: '危险',
          description: '管理员专用示例', parameters: { type: 'object', properties: {} },
          async execute() { return 'ok'; },
        });
        subCtx.pipeline.registerTool({
          name: 'demo_private', scope: 'private', slashCommand: '私密',
          description: '私聊专属示例', parameters: { type: 'object', properties: {} },
          async execute() { return 'ok'; },
        });
        subCtx.pipeline.registerTool({
          name: 'demo_internal', scope: 'all',
          description: '内部桥接示例', parameters: { type: 'object', properties: {} },
          async execute() { return 'ok'; },
        });
      },
    });
    await ctx.plugin({
      name: 'ext-research',
      inject: ['pipeline'],
      apply(subCtx: Context) {
        subCtx.pipeline.registerTool({
          name: 'demo_research', scope: 'all', slashCommand: '研究', triggers: ['调研'],
          description: '联网搜索并返回研究摘要', parameters: { type: 'object', properties: {} },
          async execute() { return 'ok'; },
        });
      },
    });
    await ctx.plugin(toolHelp, helpConfig);
    cleanups.push(() => ctx.root.fiber.dispose());
    const tools = new Map(ctx.pipeline.listTools().map((info) => [info.name, info.spec]));
    return { tools };
  }

  const ev = (senderId: string) =>
    ({ platform: 'onebot', chatType: 'group', sessionId: 'group:1', groupId: '1', senderId, senderName: senderId, isAtBot: true, isReplyToBot: false, text: '/help', async reply() {} }) as unknown as UnifiedMessageEvent;

  it('lists public tools to ordinary members but hides admin-only entries', async () => {
    const { tools } = await setup();
    const out = String(await tools.get('tool_help')!.execute({}, { event: ev('20002'), signal: new AbortController().signal }));
    expect(out).toContain('可用能力');
    expect(out).toContain('公开示例能力');
    expect(out).not.toContain('管理员专用示例');
    expect(out).toContain('/help');
    // 分组用中文能力名：已登记插件走映射表，未知 ext-*/tool-* 去掉内部前缀兜底
    expect(out).toContain('【帮助】');
    expect(out).toContain('【联网研究】');
    expect(out).toContain('【demo】');
    expect(out).not.toContain('私聊专属示例');
    expect(out).not.toContain('内部桥接示例');
    expect(out).not.toContain('【tool-help】');
    expect(out).not.toContain('【ext-research】');
    expect(out).not.toContain('【ext-demo】');
    // QQ 不渲染 Markdown，正文里不能出现会原样显示的反引号
    expect(out).not.toContain('`');
  });

  it('shows admin-only entries to Bot admins with a lock marker', async () => {
    const { tools } = await setup();
    const out = String(await tools.get('tool_help')!.execute({}, { event: ev('10001'), signal: new AbortController().signal }));
    expect(out).toContain('管理员专用示例');
    expect(out).toContain('🔒');
  });

  it('showAdminOnly=false 时对普通成员和管理员都隐藏管理员工具', async () => {
    const { tools } = await setup({ showAdminOnly: false });
    const normal = String(await tools.get('tool_help')!.execute({}, { event: ev('20002'), signal: new AbortController().signal }));
    const admin = String(await tools.get('tool_help')!.execute({}, { event: ev('10001'), signal: new AbortController().signal }));
    expect(normal).not.toContain('管理员专用示例');
    expect(admin).not.toContain('管理员专用示例');
    expect(admin).toContain('公开示例能力');
  });

  it('filters by keyword and gives an actionable empty result', async () => {
    const { tools } = await setup();
    const hit = String(await tools.get('tool_help')!.execute({ keyword: '示例' }, { event: ev('20002'), signal: new AbortController().signal }));
    expect(hit).toContain('公开示例能力');
    const miss = String(await tools.get('tool_help')!.execute({ keyword: '不存在的关键词' }, { event: ev('20002'), signal: new AbortController().signal }));
    expect(miss).toContain('没有匹配');
    expect(miss).toContain('/help');
  });
});
