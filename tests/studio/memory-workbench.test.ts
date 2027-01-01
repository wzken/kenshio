import { createElement } from 'react';
import { renderToReadableStream, renderToStaticMarkup } from 'react-dom/server';
import { cognitiveTabs, resolveRoute } from '../../web/src/navigation.ts';
import { describe, expect, it, vi } from 'vitest';
import { changeQuery, initialQuery, pageOptions } from '../../web/src/views/cognitive/MemoryQuery.ts';

vi.mock('react-force-graph-2d', () => ({ default: () => null }));
const spaceView = '../../web/src/views/cognitive/SpaceLens.tsx';
const workbench = '../../web/src/views/cognitive/MemoryWorkbench.tsx';
const reviews = '../../web/src/views/cognitive/MemoryReviews.tsx';
const scopeKey = 'web:private:room:42';
const node = { id: 'a', atomId: 'a', label: '截短', kind: 'claim', scopeKey, visibility: 'private', seq: 34, createdAt: 10, isActive: true };
const evidence = { atom: { ...node, content: '完整记忆原文' }, evidence: [{ linkId: '1', content: '直接来源原话', atomId: 'b', relation: 'DERIVED_FROM' }], supersedes: [] };
async function detail(patch: Record<string, unknown> = {}) {
  const { MemoryDetail } = await import(workbench);
  return renderToStaticMarkup(createElement(MemoryDetail, { node, scopeKey, selectedId: node.id, evidence, onJump: vi.fn(),
    onArchive: vi.fn(), onCorrect: vi.fn(), ...patch }));
}
async function overview(managementAvailable: boolean, distillAvailable: boolean, key = scopeKey, focusAtomId?: string, manual = true, tool?: string) {
  const { SpaceLens } = await import(spaceView);
  const stream = await renderToReadableStream(createElement(SpaceLens, {
    theme: 'light', managementAvailable, distillAvailable, focusAtomId, tool: focusAtomId ? 'graph' : tool,
    scope: { scopeKey: key, manual, setScopeKey: vi.fn(), setManual: vi.fn(), loading: false, error: '', reload: vi.fn(), scopes: [] },
  }));
  await stream.allReady;
  return new Response(stream).text();
}

describe('记忆工作台', () => {
  it('只按浏览器本地日期查询，包含结束日而不包含次日', () => {
    const query = { ...initialQuery, start: '2025-03-09', end: '2025-03-09', q: '  偏好  ' };
    expect(pageOptions(query)).toEqual({ page: 1, pageSize: 20, sort: 'newest', status: 'active', kind: 'claim', q: '偏好',
      from: new Date(2025, 2, 9).getTime(), to: new Date(2025, 2, 10).getTime() });
    expect(pageOptions({ ...query, start: '2025-03-10' })).toBeNull();
    expect(pageOptions({ ...query, start: 'invalid' })).toBeNull();
    expect(pageOptions({ ...initialQuery, start: '1969-01-01' })).toBeNull();
    expect(pageOptions({ ...initialQuery, end: '1969-01-01' })).toBeNull();
  });

  it('浏览器没有提供时区时，概览发送合法的 UTC 而非空值', async () => {
    const component = '../../web/src/views/cognitive/MemoryOverview.tsx';
    const { fetchMemoryOverview } = await import(component);
    const fmt = Intl.DateTimeFormat().resolvedOptions();
    const timezone = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ ...fmt, timeZone: '' });
    const fetch = vi.fn().mockResolvedValue(Response.json({ scopeKey, days: 7,
      counts: { claim: 0, entity: 0, directive: 0, utterance: 0 }, inactive: 0, open: 0, expiring: 0, accessed: 0,
      edges: { evidence: 0, related: 0 }, latest: [], popular: [], upcoming: [], sources: [],
      trend: Array.from({ length: 7 }, (_, i) => ({ date: `2026-01-0${i + 1}`, claim: 0, utterance: 0 })),
    }));
    vi.stubGlobal('fetch', fetch);
    try {
      await fetchMemoryOverview(scopeKey, 7);
      expect(new URL(fetch.mock.calls[0]![0], 'https://test.invalid').searchParams.get('timezone')).toBe('UTC');
    } finally { timezone.mockRestore(); vi.unstubAllGlobals(); }
  });

  it('切换分类重置页码并清除仅事实可用的条件，翻页保留搜索、状态和排序', () => {
    const filtered = changeQuery(initialQuery, { access: 'accessed', category: 'episode', sourceTrust: 'admin_explicit', q: '记忆', status: 'inactive', sort: 'oldest' });
    const next = changeQuery(filtered, { page: 3 });
    expect(next).toEqual({ ...filtered, page: 3 });
    const messages = changeQuery(next, { kind: 'utterance' });
    expect(messages).toEqual({ ...initialQuery, kind: 'utterance', q: '记忆', status: 'inactive', sort: 'oldest' });
    expect(changeQuery(messages, { access: 'unaccessed' }).kind).toBe('claim');
  });

  it('默认展示范围概览，可切换清单、画像和审核，外部聚焦直接进入星图', async () => {
    const nav = '../../web/src/components/MemoryNavigation.tsx';
    const { MemoryNavigation } = await import(nav);
    const render = (...owners: string[]) => renderToStaticMarkup(createElement(MemoryNavigation, {
      items: cognitiveTabs(owners), route: resolveRoute('cognitive'), select: vi.fn(), proactive: true,
    }));
    const header = render('conversation-core', 'memory-system', 'turn-runtime', 'media-studio');
    for (const name of ['记忆首页', '人物画像', '记忆清单', '主动陪伴', '记忆设置', '高级工具']) expect(header).toContain(name);
    expect(header.match(/<button/g)).toHaveLength(6);
    expect(header).not.toMatch(/召回实验室|记忆成本|长期评测|工作记忆|决策链路/);
    expect(render('conversation-core')).not.toMatch(/人物画像|主动陪伴|记忆设置/);
    const first = await overview(true, true);
    for (const name of ['记忆体检', '记忆概览', '记忆审核', '正在汇总当前空间']) expect(first).toContain(name);
    expect(first).not.toMatch(/space-canvas|搜索记忆节点/);
    expect(await overview(false, false)).not.toContain('记忆体检');
    expect(await overview(true, true, scopeKey, undefined, true, 'portraits')).toContain('画像管理');
    const html = await overview(true, true, scopeKey, undefined, true, 'list');
    for (const label of [scopeKey, '不含独立人格记忆', '记忆清单', '搜索记忆', '创建开始日期', '排序方式', '记忆审核', '录入记忆', '整理记忆']) expect(html).toContain(label);
    expect(html).not.toContain('space-canvas');
    const graph = await overview(true, true, scopeKey, node.id);
    expect(graph).toContain('space-canvas');
    expect(graph).toContain('搜索记忆节点');
  });

  it('空或非法空间不挂载查询或审核；缺失管理或学习能力不显示新增入口', async () => {
    for (const key of ['', 'unknown', 'persona:other']) expect(await overview(true, true, key)).not.toMatch(/搜索记忆|记忆审核|录入记忆/);
    expect(await overview(false, true)).not.toMatch(/记忆审核|录入记忆|整理记忆/);
    const readonly = await overview(true, false);
    expect(readonly).toContain('记忆审核');
    expect(readonly).not.toMatch(/录入记忆|整理记忆/);
  });

  it('空库可直接找画像，手动定位不混用群号、附加账号和私聊键', async () => {
    const picker = '../../web/src/views/cognitive/ProfilePicker.tsx';
    const { portraitTarget } = await import(picker);
    const empty = await overview(true, true, '', undefined, false);
    expect(empty).toContain('按账号找画像');
    expect(empty).toContain('开始设置');
    expect(portraitTarget('private', '1024')).toBe('qq:private:1024');
    expect(portraitTarget('group', '1024')).toBe('qq:group:1024');
    expect(portraitTarget('key', 'qq-work:group:12:34')).toBe('qq-work:group:12:34');
    expect(portraitTarget('web', 'private:room:42')).toBe('web:private:room:42');
    for (const key of ['global', 'all', 'persona:private:1', 'qq:private:']) expect(portraitTarget('key', key)).toBe('');
    for (const value of ['1:23', 'qq:group:1', '1 2', '0']) expect(portraitTarget('group', value)).toBe('');
  });

  it('无会话时可手填或刷新，不展示未授权统计；有效空间可按需展开筛选', async () => {
    const empty = await overview(true, true, '', undefined, false);
    expect(empty).toContain('手填空间标识');
    expect(empty).toContain('刷新空间列表');
    expect(empty).not.toMatch(/生效事实|待审队列|记忆视图/);
    const list = await overview(true, true, scopeKey, undefined, true, 'list');
    expect(list).toContain('共享分区概况');
    expect(list).toContain('更多筛选');
    expect(list).not.toContain('审核人格 ID');
  });

  it('仅进入审核后展示独立分区选择；初次读取不假定队列为空', async () => {
    const { MemoryReviews } = await import(reviews);
    const props = { scopeKey, writable: false, onApproved: vi.fn() };
    expect(renderToStaticMarkup(createElement(MemoryReviews, { ...props, active: false }))).toBe('');
    const queue = renderToStaticMarkup(createElement(MemoryReviews, { ...props, active: true }));
    expect(queue).toContain('审核人格 ID');
    expect(queue).toContain('正在读取审核队列');
    expect(queue).not.toMatch(/暂无待审核|确认批准|确认驳回/);
  });

  it('详情只显示匹配当前选择的原文与证据，且可以飞跃星图', async () => {
    expect(await detail()).toMatch(/完整记忆原文.*直接来源原话.*星图定位.*修正.*归档/s);
    for (const patch of [{ scopeKey: 'qq:group:2' }, { selectedId: 'b' }, { evidence: { ...evidence, atom: { ...evidence.atom, id: 'b' } } },
      { evidence: { ...evidence, atom: { ...evidence.atom, scopeKey: 'qq:group:2' } } },
      { evidence: { ...evidence, atom: { ...evidence.atom, scopeKey: undefined } } }]) {
      expect(await detail(patch)).not.toMatch(/完整记忆原文|直接来源原话|修正|归档/);
    }
  });

  it('已失效、到期、原话、无管理权限均不得提供修正或归档', async () => {
    for (const patch of [{ node: { ...node, expiresAt: 1 } }, { node: { ...node, isActive: false } }, { node: { ...node, kind: 'utterance' } }, { onCorrect: undefined, onArchive: undefined }]) {
      expect(await detail(patch)).not.toMatch(/修正|归档/);
    }
    const readonly = await detail({ onCorrect: undefined });
    expect(readonly).not.toContain('修正');
    expect(readonly).toContain('归档');
  });
});
