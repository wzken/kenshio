import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchRetention, retentionReasons, saveRetention, type RetentionItem } from '../../web/src/views/cognitive/retention.ts';

const component = '../../web/src/views/cognitive/RetentionPanel.tsx';
const scopeKey = 'web:group:demo';
const item: RetentionItem = {
  id: 'claim-1', scopeKey, seq: 1, createdAt: 10, lastAccessAt: null, expiresAt: 500, expiring: true,
  visibility: 'group_shared', accessCount: 0, confidence: .75, trust: 'model_or_third_party', mode: 'auto',
  automatic: .9, factor: .9, protectedReason: null, label: '周六集合', age: 45, idle: 45, version: 'a'.repeat(64), truncated: false,
};
const result = { scopeKey, page: 1, pageSize: 20, total: 1, generatedAt: 50,
  counts: { all: 1, idle: 1, manual: 0, protected: 0, expiring: 1 }, items: [item] };

afterEach(() => { vi.unstubAllGlobals(); });

it('renders integrated scoring explanations and only permitted controls', async () => {
  const { RetentionDetail, RetentionPanel } = await import(component);
  const show = (row: RetentionItem, writable = true) => renderToStaticMarkup(createElement(RetentionDetail, { item: row, writable, onJump: vi.fn(), choose: vi.fn() }));
  const html = show(item);
  for (const label of ['提高优先级', '降低优先级', '当前倍率', '自动倍率', '已闲置 45 天', '7 天内到期', '为什么是这个倍率', '星图定位', '周六集合']) expect(html).toContain(label);
  expect(show({ ...item, protectedReason: 'trusted', trust: 'admin_explicit' })).not.toContain('降低优先级</button>');
  expect(retentionReasons({ ...item, protectedReason: 'open' }).join('')).toContain('待跟进');
  expect(show(item, false)).not.toMatch(/提高优先级|恢复自动/);
  expect(show({ ...item, mode: 'boost', factor: 1.16 })).toContain('恢复自动');
  const initial = renderToStaticMarkup(createElement(RetentionPanel, { scopeKey, initialSeq: 1, writable: true, onJump: vi.fn(), onRefresh: vi.fn() }));
  expect(initial).toContain('value="#1"');
  expect(initial).toContain('重置筛选');
  expect(initial).not.toContain('确认调整');
});

it('validates the page and each result, and sends only the confirmed preference for that scope', async () => {
  const other = 'web:group:other';
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(result))
    .mockResolvedValueOnce(Response.json({ ...result, items: [{ ...item, scopeKey: other }] }))
    .mockResolvedValueOnce(Response.json({ ...result, items: [{ ...item, visibility: 'private' }] }))
    .mockResolvedValueOnce(Response.json({ ...result, page: 2 }))
    .mockResolvedValueOnce(Response.json({ ok: true, scopeKey, atomId: item.id, mode: 'boost' }))
    .mockResolvedValueOnce(Response.json({ ok: true, scopeKey: other, atomId: item.id, mode: 'boost' }));
  vi.stubGlobal('fetch', fetch);
  expect(await fetchRetention(scopeKey, 'idle', '#1', 1)).toEqual(result);
  expect(fetch.mock.calls[0]![0]).toContain('q=%231');
  for (let i = 0; i < 3; i++) await expect(fetchRetention(scopeKey, 'idle', '#1', 1)).rejects.toThrow('不匹配');
  await expect(saveRetention(other, item, 'boost')).rejects.toThrow('不支持');
  await expect(saveRetention(scopeKey, { ...item, protectedReason: 'trusted' }, 'lower')).rejects.toThrow('不支持');
  expect(fetch).toHaveBeenCalledTimes(4);
  await saveRetention(scopeKey, item, 'boost');
  expect(JSON.parse(fetch.mock.calls[4]![1].body)).toEqual({ scopeKey, atomId: item.id, version: item.version, mode: 'boost', confirm: true });
  await expect(saveRetention(scopeKey, item, 'boost')).rejects.toThrow('未确认');
});
