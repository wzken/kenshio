import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const workingMemory = '../../web/src/views/cognitive/WorkingMemoryLens.tsx';
const flow = '../../web/src/views/cognitive/FlowLens.tsx';
const scope = { scopeKey: '', manual: false, setScopeKey: vi.fn(), setManual: vi.fn(), loading: false, error: '', reload: vi.fn(), scopes: [] };

describe('诊断工作台', () => {
  it('没有会话时保留入口，不绘制虚假的零值图或展示写操作', async () => {
    const { WorkingMemoryLens } = await import(workingMemory);
    const html = renderToStaticMarkup(createElement(WorkingMemoryLens, {
      scope, writable: false, recallAvailable: false, managementAvailable: false, proactiveAvailable: false,
    }));
    expect(html).toContain('选择对话空间');
    expect(html).toContain('先在「聊天」里发一条消息');
    expect(html).not.toMatch(/wm-gauge|wm-trend-chart|新建画像卡|测试回忆/);
  });

  it('只有显式选择全部才会省略会话范围，空键保留为禁止请求的状态', async () => {
    const { traceScope } = await import(flow);
    expect(traceScope('current', '   ')).toBe('');
    expect(traceScope('current', ' web:private:room:42 ')).toBe('web:private:room:42');
    expect(traceScope('all', 'web:private:room:42')).toBeUndefined();
  });

  it('未选择会话时允许查看流程，不能对不存在的记录运行推演', async () => {
    const { FlowLens } = await import(flow);
    const html = renderToStaticMarkup(createElement(FlowLens, { scope, theme: 'dark' }));
    expect(html).toContain('尚未选择会话');
    expect(html).toContain('当前对话空间');
    expect(html).toContain('搜索决策记录');
    expect(html).toContain('流程图');
    expect(html).not.toMatch(/运行假设推演|flow-timeline/);
  });
});
