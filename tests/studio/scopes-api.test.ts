import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchScopes } from '../../web/src/lib/studio-api.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Studio scopes loader', () => {
  const access = '../../web/src/views/extensions/WorkspaceAccess.tsx';
  it('offers exact workspace candidates without listing any files or joining distinct sessions', async () => {
    const { recentSessions } = await import(access);
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ scopes: [
      { scopeKey: 'global', lastAt: 105 }, { scopeKey: 'qq:group:*', lastAt: 102 },
      { scopeKey: 'web:private:s1', lastAt: 101 }, { scopeKey: 'qq-work:group:1:2', lastAt: 100 },
      { scopeKey: 'qq:group:1', lastAt: 99 },
    ] })).mockResolvedValueOnce(Response.json({ sessions: [
      { id: 'private:s1', title: '网页测试', updatedAt: new Date(0).toISOString() },
      { id: 'private:s2', title: '第二个会话', updatedAt: new Date(110).toISOString() },
    ] }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await recentSessions(true, true)).toMatchObject({ failed: false, items: [
      { key: 'web:private:s2' }, { key: 'web:private:s1', title: '网页测试', time: 101 },
      { key: 'qq-work:group:1:2' }, { key: 'qq:group:1' },
    ] });
    expect(fetchMock.mock.calls).toEqual([
      ['/api/cognitive/scopes', { method: 'GET', headers: {} }],
      ['/api/ext/ext-webchat/sessions?limit=100', { method: 'GET', headers: {} }],
    ]);
  });

  it('distinguishes missing optional sources from unavailable ones', async () => {
    const { recentSessions } = await import(access);
    const request = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', request);
    expect(await recentSessions(false, false)).toEqual({ failed: false, items: [] });
    expect(request).not.toHaveBeenCalled();
    expect(await recentSessions(false, true)).toEqual({ failed: true, items: [] });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('retains ordered scope metadata and removes entries without a usable scope key', async () => {
    const first = { scopeKey: 'qq:group:123', atoms: 7, lastAt: 120 };
    const second = { scopeKey: 'web:private:user', atoms: 0, lastAt: 0 };
    const fetchMock = vi.fn().mockResolvedValue(Response.json({
      scopes: [null, {}, { scopeKey: '' }, { scopeKey: '  ' }, { scopeKey: 12 }, first, second],
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchScopes()).resolves.toEqual([first, second]);
    expect(fetchMock).toHaveBeenCalledWith('/api/cognitive/scopes', { method: 'GET', headers: {} });
  });

  it('accepts a successful empty list', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ scopes: [] })));
    await expect(fetchScopes()).resolves.toEqual([]);
  });

  it.each([null, {}, { scopes: null }, { scopes: {} }])('rejects an invalid list response %j', async (body) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body)));
    await expect(fetchScopes()).rejects.toThrow('作用域列表响应格式无效');
  });

  it('propagates service errors with the HTTP status for callers and the extension bridge', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'memory unavailable' }, { status: 503 })));
    await expect(fetchScopes()).rejects.toMatchObject({ message: 'memory unavailable', status: 503 });
  });

  it('propagates network failures', async () => {
    const error = new TypeError('fetch failed');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(error));
    await expect(fetchScopes()).rejects.toBe(error);
  });
});
