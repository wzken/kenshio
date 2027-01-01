import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { checkConnection, readConnection, saveConnection, type ConnectionData } from '../../web/src/views/cognitive/connection.ts';

const scopeKey = 'qq:group:1234';
const snapshot: ConnectionData = {
  scopeKey, uid: '42', generatedAt: 110, version: '0'.repeat(64), page: 1, pageSize: 15, total: 1,
  summary: { messages: 1, speakers: 1, firstAt: 100, lastAt: 100, activity: [...Array<number>(13).fill(0), 1] },
  saved: [], states: [], items: [{ id: 'msg', seq: 8, at: 100, content: '一条发言', uid: '42', name: '小林', truncated: 0, expired: false, allowed: false, careUsed: false }],
};
afterEach(() => { vi.unstubAllGlobals(); });

it('validates the conversation and selected speaker before showing a timeline or accepting a mutation result', async () => {
  expect(() => checkConnection(snapshot, 'qq:group:2', '42')).toThrow();
  expect(() => checkConnection(snapshot, scopeKey, '4')).toThrow();
  expect(() => checkConnection({ ...snapshot, saved: [{ ...snapshot.items[0]!, uid: '421' }] }, scopeKey, '42')).toThrow();
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(snapshot)).mockResolvedValueOnce(Response.json(snapshot))
    .mockResolvedValueOnce(Response.json({ ...snapshot, version: '1'.repeat(64) }));
  vi.stubGlobal('fetch', fetch);
  await readConnection(scopeKey, '42', '花 & 草', 3);
  const url = new URL(fetch.mock.calls[0]![0], 'https://test.invalid');
  expect(Object.fromEntries(url.searchParams)).toEqual({ scopeKey, uid: '42', q: '花 & 草', page: '3' });
  await expect(saveConnection(snapshot, 'msg', 'bookmark', 0, 6)).rejects.toThrow('最新状态');
  await saveConnection(snapshot, 'msg', 'bookmark', 0, 6);
  expect(JSON.parse(fetch.mock.calls[2]![1].body)).toEqual({ scopeKey, uid: '42', sourceId: 'msg', action: 'bookmark', version: snapshot.version, confirm: true });
});

it('keeps private controls out of group views, labels the read-only mode, and never infers state before a response', async () => {
  const path = '../../web/src/views/cognitive/ConnectionPanel.tsx';
  const { ConnectionPanel } = await import(path);
  const render = (key: string, writable: boolean) => renderToStaticMarkup(createElement(ConnectionPanel, {
    scopeKey: key, writable, onJump: vi.fn(), onCare: vi.fn(),
  }));
  const group = render(scopeKey, true);
  expect(group).toContain('共同经历');
  expect(group).toContain('互动时间线');
  expect(group).not.toMatch(/关心设置|短期状态|安排关心/);
  const personal = render('qq:private:42', false);
  expect(personal).toContain('短期状态');
  expect(personal).toContain('当前只读');
  expect(personal).not.toMatch(/确认收藏|活跃度评分|记录状态/);
});
