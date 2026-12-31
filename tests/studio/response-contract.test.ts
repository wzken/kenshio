import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchAssets, fetchMetrics, fetchTopology } from '../../web/src/lib/studio-api.ts';

describe('Studio response contracts', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('uses server totals, never the number of assets on the current page', async () => {
    const stats = { total: 20, bytes: 100, memes: 7, ephemeral: 3, pinned: 1, untagged: 4, pendingReview: 5,
      tags: [{ tag: '高兴', count: 8, coverSha: 'e'.repeat(64), scopeKey: 'qq:group:1' }], tagCount: 1, uncategorized: 7 };
    const page = { assets: [], total: 8, stats };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(page))
      .mockResolvedValueOnce(Response.json({ assets: [], total: 8 }))
      .mockResolvedValueOnce(Response.json({ ...page, stats: { ...stats, bytes: '100' } })));
    const query = { scopeKey: 'qq:group:1', offset: 8 };
    await expect(fetchAssets(query)).resolves.toEqual(page);
    await expect(fetchAssets(query)).rejects.toThrow('响应格式无效');
    await expect(fetchAssets(query)).rejects.toThrow('响应格式无效');
  });

  it('distinguishes valid empty samples and guards from missing fields and network failures', async () => {
    const metrics = { samples: [], totals: { cachedTokens: 0, promptTokens: 0, completionTokens: 0 } };
    const topology = { version: 1, entry: 'start', nodes: [{ id: 'start', index: 1, label: 'Start', description: '', guards: [] }], edges: [], terminals: [] };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(metrics))
      .mockResolvedValueOnce(Response.json({ samples: [] }))
      .mockResolvedValueOnce(Response.json({ topology }))
      .mockResolvedValueOnce(Response.json({ topology: { ...topology, nodes: [{ index: 1 }] } }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch')));
    await expect(fetchMetrics('qq:group:1')).resolves.toEqual(metrics);
    await expect(fetchMetrics('qq:group:1')).rejects.toThrow('响应格式无效');
    await expect(fetchTopology()).resolves.toEqual({ topology });
    await expect(fetchTopology()).rejects.toThrow('响应格式无效');
    await expect(fetchTopology()).rejects.toThrow('Failed to fetch');
  });
});
