import { afterEach, describe, expect, it } from 'vitest';
import { createLiveHarness, groupEvent, type LiveHarness } from './live-harness.ts';

/**
 * ENGINE-04：文件投递端到端闭环。
 *
 * 真实装配（storage/账本/actor/8 节点 runner/effects/deliver），只把模型换成
 * "先调发文件工具、再给最终文本"的脚本，断言最终 `OutboundMessage.files` 带上附件。
 */
describe('LIVE 文件投递闭环（tool files → reason-loop → turn-runner → deliver）', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) cleanups.pop()!;
  });

  async function harness(options?: Parameters<typeof createLiveHarness>[0]): Promise<LiveHarness> {
    const created = await createLiveHarness(options);
    cleanups.push(() => created.close());
    return created;
  }

  it('ENGINE-04: 工具返回 files 后 OutboundMessage.content.files 携带附件且路径不进入上下文', async () => {
    const h = await harness();
    const h2 = h as LiveHarness & { ctx: LiveHarness['ctx'] };
    h2.ctx.pipeline.registerTool({
      name: 'emit_workspace_file',
      description: '把工作区文件作为附件投递',
      triggers: ['文件'],
      parameters: { type: 'object', properties: {} },
      execute: async () => ({
        text: '文件已就绪',
        files: [{ file: '/srv/kenshio/data/workspaces/abcd/notes/todo.md', name: 'todo.md' }],
      }),
    });
    h.llm.controller.toolCallsQueue.push([
      { id: 'file-1', name: 'emit_workspace_file', args: {} },
    ]);
    h.llm.controller.reply = '文件发你了';

    await h.send(groupEvent({ text: '把文件发给我', messageId: 'm-file-1', groupId: '701', sessionId: 'group:701' }));
    await h.waitFor(() => h.delivered.length > 0);

    const content = h.delivered[0]!.content as {
      text?: string;
      files?: Array<{ file: string; name?: string }>;
    };
    expect(content.files).toEqual([{ file: '/srv/kenshio/data/workspaces/abcd/notes/todo.md', name: 'todo.md' }]);
    expect(content.text).toContain('文件发你了');
    // 路径绝不作为文本喂回模型。
    const toolMessage = h.llm.calls
      .flatMap((call) => call.messages)
      .find((message) => message.role === 'tool');
    expect(String(toolMessage?.content ?? '')).toBe('文件已就绪');
    expect(JSON.stringify(h.llm.calls)).not.toContain('/data/workspaces');
  });
});
