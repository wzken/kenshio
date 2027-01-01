import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchMemoryReviews, type StudioMemoryReview } from '../../web/src/lib/studio-api.ts';

const component = '../../web/src/views/cognitive/MemoryReviews.tsx';
const detail = '../../web/src/views/cognitive/ReviewDetail.tsx';
const scopeKey = 'web:private:review:scope';
const draft: StudioMemoryReview = {
  id: 'proposal', status: 'pending', kind: 'core_block_proposal', blockKey: 'profile:summary',
  createdAt: 123, content: '常骑车环湖', previous: [{ id: 'current', willReplace: true, content: '曾计划远行' }],
  evidence: [{ id: 'evidence', createdAt: 12, content: '周末去绿道' }], proposedEvidence: [],
};

async function inspect(item: StudioMemoryReview, writable = true) {
  const { ReviewDetail } = await import(detail);
  return renderToStaticMarkup(createElement(ReviewDetail, {
    item, writable, busy: false, partition: '共享分区', onResolve: vi.fn(), onBack: vi.fn(),
  }));
}

describe('记忆审核工作台', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('从画像进入时仅预选画像草稿，支持人格选择和手填，不预设结果', async () => {
    const { MemoryReviews } = await import(component);
    const render = (scope: string) => renderToStaticMarkup(createElement(MemoryReviews, {
      scopeKey: scope, active: true, writable: true, onApproved: vi.fn(), initialKind: 'core_block_proposal',
    }));
    expect(render('')).toBe('');
    const html = render(scopeKey);
    expect(html).toMatch(/待审核.*已批准.*已驳回.*已失效.*审核人格 ID.*手填 ID/s);
    expect(html).toMatch(/<option[^>]*selected=""[^>]*>画像草稿/);
    expect(html).toContain('正在读取审核队列');
    expect(html).not.toContain('没有符合筛选条件');
  });

  it.each(['pending', 'approved', 'rejected', 'stale'] as const)('读取 %s 时按完整会话、人格和状态查询', async status => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ reviews: [{ ...draft, status }] }));
    vi.stubGlobal('fetch', fetch);
    const result = await fetchMemoryReviews(scopeKey, 'reader', status);
    expect(result[0].status).toBe(status);
    const url = new URL(fetch.mock.calls[0][0], 'https://studio.test');
    expect(url.pathname).toBe('/api/cognitive/reviews');
    expect(Object.fromEntries(url.searchParams)).toEqual({ scopeKey, personaId: 'reader', status });
  });

  it('展示三种画像字段、当前内容、拟写入和原话；非学习状态只允许驳回', async () => {
    for (const [key, label] of [['profile:summary', '画像摘要'], ['profile:boundaries', '偏好与边界'], ['procedural:rules', '交互规则']]) {
      const html = await inspect({ ...draft, blockKey: key });
      expect(html).toContain(label);
      expect(html).toMatch(/当前画像内容.*曾计划远行.*拟写入.*常骑车环湖.*画像依据.*周末去绿道/s);
      expect(html).toMatch(/>驳回<.*>批准</s);
      expect(html).not.toContain('确认批准');
    }
    const readonly = await inspect(draft, false);
    expect(readonly).toMatch(/>驳回</);
    expect(readonly).not.toMatch(/>批准</);
  });

  it('历史画像明确区分当前内容与当时提案，从不提供再次处理的按钮', async () => {
    for (const status of ['approved', 'rejected', 'stale'] as const) {
      const html = await inspect({ ...draft, status, resolvedAt: 789 });
      expect(html).toMatch(/处理于.*当前画像内容.*提案内容.*并非当时的版本快照/s);
      expect(html).not.toMatch(/>批准<|>驳回<|确认批准|拟写入/);
    }
  });

  it('记录类型与关键词交叉筛选，涵盖原始和提案证据，保留独立新增语义', async () => {
    const { filterReviews } = await import(detail);
    const conflict: StudioMemoryReview = { ...draft, id: 'conflict', kind: 'trust_conflict', independentAddition: true,
      previous: [{ id: 'old', content: '远行', willReplace: false }], proposedEvidence: [{ id: 'p', content: 'Book Club' }] };
    const rows = [draft, conflict];
    expect(filterReviews(rows, 'trust_conflict', '  book ')).toEqual([conflict]);
    expect(filterReviews(rows, 'core_block_proposal', '绿道')).toEqual([draft]);
    expect(filterReviews(rows, '', '画像摘要')).toEqual([draft]);
    expect(filterReviews(rows, 'cross_subject_merge', '')).toEqual([]);
    expect(await inspect(conflict)).toMatch(/拟保留.*拟新增独立记忆.*原有证据.*提案证据.*Book Club/s);
  });
});
