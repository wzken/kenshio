import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadPortrait, portraitUrl, searchMembers, type PortraitPage } from '../../web/src/views/cognitive/portrait-browser.ts';

const scopeKey = 'qq:group:100';
const uid = '23';
const view = '../../web/src/views/cognitive/MemoryPortraits.tsx';
const demo: PortraitPage = {
  scopeKey, uid, name: '小林', summary: { facts: 1, messages: 1, speakers: 1, firstAt: 1, lastAt: 1, activity: [0, 0, 0, 0, 0, 0, 1] },
  total: 1, pageSize: 10, categories: { preference: 1 },
  items: [{ id: 'fact', seq: 8, content: '小林喜欢喝茶', createdAt: 100, expiresAt: null, category: 'preference', sources: 1, source: 'reported',
    evidence: [{ id: 'source', seq: 2, content: '听说小林爱喝茶', name: '小张', uid: '5', createdAt: 1, truncated: 0 }] }],
};

describe('Portrait browsing controls', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it('keeps the selected author when changing tabs, without carrying a previous fact filter', async () => {
    const url = portraitUrl(scopeKey, uid, { page: 2, tab: 'messages', category: 'identity' });
    const parsed = new URL(url, 'https://demo.invalid');
    expect(parsed.pathname).toBe('/api/cognitive/portraits');
    expect(Object.fromEntries(parsed.searchParams)).toEqual({ scopeKey, uid, page: '2', tab: 'messages' });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ ...demo, uid: '234' }))
      .mockResolvedValueOnce(Response.json({ ...demo, scopeKey: 'qq:group:200' }))
      .mockResolvedValueOnce(Response.json({ scopeKey: 'other:group:100', members: [], memberPageSize: 20 }));
    vi.stubGlobal('fetch', fetch);
    await expect(loadPortrait(url, scopeKey, uid)).rejects.toThrow('范围');
    await expect(loadPortrait(url, scopeKey, uid)).rejects.toThrow('范围');
    await expect(searchMembers(scopeKey, '茶 & 咖啡', 2)).rejects.toThrow('目录');
    expect(new URL(fetch.mock.calls[2][0], 'https://demo.invalid').searchParams.get('q')).toBe('茶 & 咖啡');
  });
  it('labels reported evidence, quotes the speaker and exposes graph navigation and seven rolling counts', async () => {
    const { PortraitRecords, PortraitActivity } = await import(view);
    const html = renderToStaticMarkup(createElement(PortraitRecords, { data: demo, query: { page: 1, tab: 'facts' }, setQuery: vi.fn(), onJump: vi.fn() }));
    for (const text of ['关联事实', '发言记录', '偏好习惯', '转述或推断', '小张', '听说小林爱喝茶', '星图定位原话 #2', '星图定位 #8']) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain('本人直述');
    const bars = renderToStaticMarkup(createElement(PortraitActivity, { summary: demo.summary }));
    expect(bars).toContain('最近 7 天');
    expect(bars).toContain('0、0、0、0、0、0、1');
  });
  it('does not mount a member editor before a verified response or show group navigation in private conversations', async () => {
    const { MemoryPortraits } = await import(view);
    const renderEditor = vi.fn();
    const props = { scopeKey, initialUid: '1', revision: 0, renderEditor, onJump: vi.fn(), onReviews: vi.fn(), onRefresh: vi.fn() };
    const group = renderToStaticMarkup(createElement(MemoryPortraits, props));
    const privateView = renderToStaticMarkup(createElement(MemoryPortraits, { ...props, scopeKey: 'qq:private:1' }));
    expect(group).toContain('搜索群成员');
    expect(privateView).not.toContain('搜索群成员');
    expect(privateView).toContain('正在读取画像');
    expect(renderEditor).not.toHaveBeenCalled();
  });
});
