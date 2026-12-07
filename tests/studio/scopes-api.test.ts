import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchScopes } from '../../web/src/lib/studio-api.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Studio scopes loader', () => {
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
