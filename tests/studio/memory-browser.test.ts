import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { changeQuery, initialQuery, memoryKindLabel, memoryStatus, pageOptions, recentDates, summarizePage } from '../../web/src/views/cognitive/MemoryQuery.ts';

const workbench = '../../web/src/views/cognitive/MemoryWorkbench.tsx';
const scopeKey = 'qq:group:room';
const node = {
  id: 'fact-2', atomId: 'fact-2', kind: 'claim', scopeKey, seq: 2, category: 'preference', label: '摘要',
  visibility: 'group_shared', confidence: 0.87, accessCount: 0, createdAt: 100, isActive: true,
};
const evidence = {
  atom: { ...node, content: '正文', anchors: ['骑行', '雨天'] },
  evidence: [{ atomId: 'quote-1', linkId: '3', seq: 1, createdAt: 90, authorId: 'u42', authorName: '小林', content: '喜欢骑行', relation: 'DERIVED_FROM' }], supersedes: [],
};
async function detail(patch: Record<string, unknown> = {}) {
  const { MemoryDetail } = await import(workbench);
  return renderToStaticMarkup(createElement(MemoryDetail, {
    node, evidence, selectedId: node.id, scopeKey, onPortrait: vi.fn(), onCorrect: vi.fn(), onArchive: vi.fn(), ...patch,
  }));
}

describe('记忆浏览与来源', () => {
  it('跨年近七个自然日包含今天，可与其他筛选叠加', () => {
    const dates = recentDates(new Date(2026, 0, 2, 0, 5));
    expect(dates).toEqual({ start: '2025-12-27', end: '2026-01-02' });
    const query = changeQuery({ ...initialQuery, q: '李', kind: 'utterance', page: 4 }, { ...dates, access: 'unaccessed', category: 'open' });
    expect(pageOptions(query)).toMatchObject({ q: '李', page: 1, access: 'unaccessed', category: 'open', kind: 'claim',
      from: new Date(2025, 11, 27).getTime(), to: new Date(2026, 0, 3).getTime() });
  });

  it('详情和清单都区分有效期、历史更替与待跟进时间', () => {
    expect(memoryKindLabel(node)).toBe('偏好习惯');
    expect(memoryKindLabel({ ...node, category: 'constructor' })).toBe('长期事实');
    expect(memoryKindLabel({ ...node, entityAnchor: true })).toBe('核心主题');
    expect(memoryStatus({ ...node, expiresAt: 400, isActive: false }, 400)).toBe('已过期');
    expect(memoryStatus({ ...node, isActive: false }, 400)).toBe('已失效');
    const loop = { ...node, openLoop: { status: 'open' as const, dueAt: 200 } };
    expect(memoryStatus(loop, 199)).toBe('待跟进');
    expect(memoryStatus(loop, 200)).toBe('跟进已到期');
    expect(memoryStatus({ ...loop, expiresAt: 300 }, 300)).toBe('已过期');
  });

  it('单页导出只含授权范围内的摘要字段，拒绝混合空间和空白清单', () => {
    const input = { ...node, meta: { secret: 'no-export' }, mediaSha256: 'no-export', content: 'no-export', evidence };
    const result = summarizePage(scopeKey, 2, [input], 190);
    expect(result.summaries).toHaveLength(1);
    expect(result.summaries[0]).toMatchObject({ summary: '摘要', status: '生效中', accessCount: 0 });
    expect(JSON.stringify(result)).not.toMatch(/no-export|喜欢骑行|小林|quote-1/);
    expect(() => summarizePage(scopeKey, 1, [node, { ...node, scopeKey: 'qq:private:u42' }], 190)).toThrow();
    expect(() => summarizePage(scopeKey, 1, [], 190)).toThrow();
  });

  it('清单能接收外部筛选并呈现快捷条件，空响应不导出', async () => {
    const { MemoryWorkbench } = await import(workbench);
    const html = renderToStaticMarkup(createElement(MemoryWorkbench, {
      active: true, revision: 0, scopeKey, initialFilter: { category: 'episode', q: '骑行' },
    }));
    expect(html).toMatch(/aria-pressed="true"[^>]*><svg[^>]+lucide-sparkles/);
    for (const text of ['骑行', '历史版本', '待跟进', '近 7 天', '未访问', '更多筛选']) expect(html).toContain(text);
    expect(html).not.toContain('导出本页');
  });

  it('只给有发言人 ID 且允许跳转的证据提供画像操作', async () => {
    const html = await detail();
    for (const text of ['偏好习惯', '置信度', '87%', '访问次数', '小林', '查看小林的画像', '骑行', '雨天', '查看来源 #1', '复制正文', '复制ID', '修正']) expect(html).toContain(text);
    expect(await detail({ onPortrait: undefined })).not.toContain('查看小林的画像');
    expect(await detail({ evidence: { ...evidence, evidence: [{ ...evidence.evidence[0], authorId: undefined }] } })).not.toContain('查看小林的画像');
    expect(await detail({ scopeKey: 'qq:group:other' })).not.toMatch(/小林|编辑画像|正文|骑行/);
  });

  it('人工画像跳转专门编辑页；拒绝将普通修正当作画像编辑，保留管理权限限制', async () => {
    const portrait = { ...evidence, atom: { ...evidence.atom, meta: { portrait: true }, subjectKey: 'user:u42:portrait.hobby' } };
    const html = await detail({ evidence: portrait });
    expect(html).toContain('编辑画像');
    expect(html).not.toContain('修正');
    expect(html).toContain('归档');
    expect(await detail({ evidence: portrait, onCorrect: undefined })).not.toMatch(/修正|编辑画像/);
    expect(await detail({ evidence: { ...portrait, atom: { ...portrait.atom, subjectKey: 'user:*:portrait.hobby' } } })).not.toMatch(/修正|编辑画像/);
  });

  it('成员保留键即便缺少画像标记，也不能作为普通事实修正、回滚或归档', async () => {
    const atom = { ...evidence.atom, memberField: true, subjectKey: 'user:u42:portrait.interests' };
    const supersedes = [{ linkId: 'previous', src: atom.id, dst: 'old', mergeBatch: false, relation: 'SUPERSEDES' }];
    const html = await detail({ evidence: { ...evidence, atom, supersedes }, onRollback: vi.fn() });
    expect(html).not.toMatch(/修正|编辑画像|回滚此版本|归档/);
    expect(html).toContain('画像管理');
    expect(await detail({ evidence: { ...evidence, atom: { ...atom, meta: { portrait: true } } } })).toContain('编辑画像');
  });
});
