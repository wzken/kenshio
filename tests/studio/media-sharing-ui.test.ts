import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { importMedia, mediaSharingAction, patchAsset, setMediaSharing, uploadMedia, type StudioAsset } from '../../web/src/lib/studio-api.ts';

const panel = '../../web/src/views/media/MediaSharing.tsx';
const { MediaSharing, PublicConfirmation, sharingLabel, isSharedCopy } = await import(panel);
const candidate: StudioAsset = {
  kind: 'image', scopeKey: 'qq:group:123', sha256: 'b'.repeat(64), visibility: 'group_shared', role: 'meme',
  ext: 'png', mime: 'image/png', bytes: 17, moodTags: ['笑哭'], reviewStatus: 'approved', createdAt: 10,
  sharing: { state: 'candidate', reason: '核对通用表情', version: '1'.repeat(64), canPublish: true, canWithdraw: false },
};
const shared: StudioAsset = { ...candidate, sharing: {
  state: 'shared', reason: '共享中', version: '2'.repeat(64), canPublish: false, canWithdraw: true,
} };
const copy: StudioAsset = { ...shared, scopeKey: 'global', visibility: 'public' };
const renderPanel = (asset: StudioAsset, dirty = false) => renderToStaticMarkup(createElement(MediaSharing, {
  asset, dirty, busy: false, preview: 'about:blank', onConfirm: vi.fn(),
}));
afterEach(() => vi.unstubAllGlobals());

describe('群表情共享授权', () => {
  it('does not infer sharing from labels, approval, scope or an invalid response', () => {
    const local: StudioAsset = { ...candidate, sharing: { ...candidate.sharing!, state: 'local', reason: '群内图片', canPublish: false } };
    const personal: StudioAsset = { ...candidate, scopeKey: 'qq:private:123', visibility: 'private' };
    for (const asset of [local, personal, { ...candidate, sharing: undefined }, { ...candidate, sharing: { ...candidate.sharing!, version: '' } },
      { ...candidate, reviewStatus: 'pending' }, { ...candidate, reviewStatus: 'rejected' }, { ...candidate, role: 'ephemeral' },
      { ...candidate, scopeKey: 'global' }, { ...candidate, scopeKey: 'all' }] satisfies StudioAsset[]) {
      expect(mediaSharingAction(asset)).toBeUndefined();
      expect(renderPanel(asset)).not.toContain('核对并共享');
    }
    expect(sharingLabel(personal)).toBe('仅此私聊');
    expect(renderPanel(local)).toContain('群内图片');
    expect(sharingLabel(local)).toBe('仅本群');
    expect(renderPanel(candidate)).toContain('通用候选');
    expect(renderPanel(candidate, true)).toMatch(/<button[^>]*disabled=""[^>]*>核对并共享/);
    expect(renderPanel(shared)).toContain('撤回共享');
    expect(renderPanel(copy)).toContain('副本不能编辑或导出');
    expect(isSharedCopy(copy)).toBe(true);
    expect(isSharedCopy(shared)).toBe(false);
    expect(isSharedCopy({ ...copy, sharing: { ...copy.sharing!, state: 'public' } })).toBe(false);
    expect(renderToStaticMarkup(createElement(PublicConfirmation, { checked: false, onChange: vi.fn(), children: '明确同意' }))).not.toContain('checked=');
  });

  it('sends an exact single-purpose scoped confirmation, never implicit approval or a stale edit', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ asset: shared }))
      .mockResolvedValueOnce(Response.json({ withdrawn: true }))
      .mockResolvedValueOnce(Response.json({ error: '版本过期' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ asset: candidate }));
    vi.stubGlobal('fetch', fetch);
    await expect(setMediaSharing(candidate, 'publish', false)).rejects.toThrow(/确认/);
    await expect(setMediaSharing(copy, 'publish', true)).rejects.toThrow(/确认/);
    await expect(setMediaSharing({ ...candidate, reviewStatus: 'rejected' }, 'publish', true)).rejects.toThrow(/确认/);
    expect(fetch).not.toHaveBeenCalled();
    await setMediaSharing(candidate, 'publish', true);
    await setMediaSharing(copy, 'withdraw', true);
    await expect(setMediaSharing(shared, 'withdraw', true)).rejects.toMatchObject({ status: 409 });
    await patchAsset(candidate.sha256, { caption: '描述更新' }, candidate.scopeKey);
    expect(fetch).toHaveBeenCalledTimes(4);
    const calls = fetch.mock.calls.map(([url, init]) => [url, init.method, JSON.parse(init.body)]);
    const url = `/api/media/assets/${candidate.sha256}?scopeKey=`;
    const group = url + encodeURIComponent(candidate.scopeKey);
    expect(calls).toEqual([
      [group, 'PATCH', { sharing: 'publish', shareVersion: '1'.repeat(64), confirm: true }],
      [url + 'global', 'PATCH', { sharing: 'withdraw', shareVersion: '2'.repeat(64), confirm: true }],
      [group, 'PATCH', { sharing: 'withdraw', shareVersion: '2'.repeat(64), confirm: true }],
      [group, 'PATCH', { caption: '描述更新' }],
    ]);
  });

  it('requires public upload permission and keeps ZIP permission independent of AI labelling', async () => {
    const fetch = vi.fn(async () => Response.json({ asset: candidate, imported: 0, skipped: 0, rejected: [] }));
    vi.stubGlobal('fetch', fetch);
    const file = new Blob(['example']);
    await expect(uploadMedia(file, { scopeKey: 'global', autoEnrich: true })).rejects.toThrow(/确认公开上传/);
    expect(fetch).not.toHaveBeenCalled();
    await uploadMedia(file, { scopeKey: 'global', confirmPublic: true, role: 'meme' });
    await uploadMedia(file, { scopeKey: 'qq:private:7', confirmPublic: true, role: 'meme' });
    await importMedia(file, { autoEnrich: true });
    await importMedia(file, { confirmPublic: true });
    expect(vi.mocked(globalThis.fetch).mock.calls.map(([path]) => new URL(String(path), 'https://example.org').searchParams.get('confirmPublic')))
      .toEqual(['1', null, null, '1']);
  });
});
