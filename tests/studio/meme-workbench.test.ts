import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { MediaUploadResult, StudioMediaStats } from '../../web/src/lib/studio-api.ts';
import { mediaExportTarget, mediaScope } from '../../web/src/views/media/scope.ts';
import { prepareUploads, processUploads, type UploadQueue } from '../../web/src/views/media/uploads.ts';

const shelfPath = '../../web/src/views/media/CategoryShelf.tsx';
const { CategoryShelf } = await import(shelfPath);

const file = (name: string) => new File(['fixture'], name);
const options = { scopeKey: 'qq:group:12', role: 'meme', autoEnrich: true } as const;
const result: MediaUploadResult = { enriched: false, asset: {
  ...options, sha256: 'a'.repeat(64), ext: 'png', mime: 'image/png', kind: 'image', bytes: 7,
  visibility: 'group_shared', reviewStatus: 'pending', moodTags: [], createdAt: 1,
} };

const stats: StudioMediaStats = {
  total: 150, bytes: 1000, memes: 93, ephemeral: 56, pinned: 1, untagged: 11, pendingReview: 5,
  uncategorized: 17, tagCount: 1,
  tags: [{ tag: '开心', count: 108, coverSha: result.asset.sha256, scopeKey: options.scopeKey }],
};

describe('媒体情绪分类', () => {
  it('requires explicit public or all mode and keeps public exports scoped even for a reused SHA', () => {
    for (const key of ['global', ' all ', ' ', ' global ']) expect(mediaScope('session', key)).toBe('');
    expect(mediaScope('session', options.scopeKey)).toBe(options.scopeKey);
    expect(mediaExportTarget('', 1)).toBeNull();
    expect(mediaExportTarget('global', 0)).toBeNull();
    expect(mediaExportTarget('all', 0)).toBeNull();
    expect(mediaExportTarget(options.scopeKey, 0)).toEqual({ scopeKey: options.scopeKey });
    expect(mediaExportTarget(mediaScope('global', options.scopeKey), 2)).toEqual({ scopeKey: 'global' });
    expect(mediaExportTarget(mediaScope('all', options.scopeKey), 2)).toEqual({ all: true });
  });

  it('keeps the multi-file picker separate from single ZIP import and blocks direct upload without a scope', async () => {
    const path = '../../web/src/views/MediaVaultView.tsx';
    const { MediaVaultView } = await import(path);
    const html = renderToStaticMarkup(createElement(MediaVaultView, { memoryAvailable: false }));
    expect(html.match(/<input[^>]*multiple=""/g)).toHaveLength(1);
    expect(html).toContain('accept="image/*,audio/*"');
    expect(html).toContain('accept=".zip,application/zip"');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="上传图片或音频素材"/);
    expect(html).toContain('选择会话以查看媒体');
    expect(html).toContain('aria-expanded="false" aria-controls="vault-tools"');
    expect(html).toContain('id="vault-tools" hidden=""');
    expect(html).not.toContain('aria-label="搜索媒体资产"');
    expect(html).not.toContain('aria-label="按审核状态筛选"');
    expect(html).not.toContain('确认公开上传');
    expect(html).not.toContain('aria-label="批量操作"');
  });

  it('renders scope totals beyond a page, with a scoped cover and distinct unclassified count', () => {
    const preview = vi.fn(() => null);
    const html = renderToStaticMarkup(createElement(CategoryShelf, {
      stats, category: { tag: '开心' }, select: vi.fn(), preview, dragging: 0,
    }));
    expect(preview).toHaveBeenCalledWith(result.asset.sha256, options.scopeKey);
    expect(html).toContain('未分类');
    expect(html).toContain('>17<');
    expect(html).toContain('>108<');
    expect(html).toContain('aria-pressed="true" title="开心"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('aria-label="查找情绪分类"');
  });

  it('keeps an exact filter visible outside the preview and never requests an unscoped preview', () => {
    const preview = vi.fn(() => null);
    const html = renderToStaticMarkup(createElement(CategoryShelf, {
      stats: { ...stats, tags: [{ tag: '开心', count: 9, coverSha: result.asset.sha256, scopeKey: '' }] },
      category: { tag: '其他表情' }, select: vi.fn(), preview, dragging: 2, drop: vi.fn(),
    }));
    expect(preview).not.toHaveBeenCalled();
    expect(html).toContain('其他表情');
    expect(html).toContain('2 张图片添加标签，保留其他标签');
  });
});

describe('多文件上传队列', () => {
  it('rejects absent and all scopes, excessive batches, unsupported, empty and oversized files', () => {
    for (const scopeKey of ['', 'all', '  ']) expect(() => prepareUploads([file('a.png')], { scopeKey })).toThrow('具体会话');
    expect(() => prepareUploads(Array(101).fill(file('a.png')), options)).toThrow('100');
    const files = [file('x.txt'), new File([], 'empty.gif'), new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'big.jpg'), file('ok.ogg')];
    expect(prepareUploads(files, options).items.map(item => item.state)).toEqual(['invalid', 'invalid', 'invalid', 'waiting']);
  });

  it('shows serial progress and retries only transfer failures under the original settings', async () => {
    const original = { ...options, scopeKey: 'global' };
    let queue = prepareUploads([file('a.png'), file('b.gif'), file('c.jpg'), file('x.txt')], original);
    original.scopeKey = 'qq:group:42';
    const snapshots: UploadQueue[] = [];
    const publish = (next: UploadQueue) => { queue = next; snapshots.push(next); };
    const upload = vi.fn(async (_file: File) => result)
      .mockResolvedValueOnce({ ...result, enrichError: '模型不可用' }).mockRejectedValueOnce({ status: 500 });
    await processUploads(queue, upload, publish, () => true);
    expect(queue.items.map(item => item.state)).toEqual(['saved', 'failed', 'saved', 'invalid']);
    expect(queue.items[0]?.message).toContain('AI 打标失败');
    expect(snapshots.every(snapshot => snapshot.items.filter(item => item.state === 'uploading').length <= 1)).toBe(true);
    await processUploads(queue, upload, publish, () => true);
    expect(upload.mock.calls.map(([input]) => input.name)).toEqual(['a.png', 'b.gif', 'c.jpg', 'b.gif']);
    expect(upload).toHaveBeenLastCalledWith(queue.items[1]?.file, { ...options, scopeKey: 'global' });
    expect(queue.items.map(item => item.state)).toEqual(['saved', 'saved', 'saved', 'invalid']);
  });

  it('distinguishes a group copy from an ordinary upload conflict without exposing raw errors', async () => {
    let queue = prepareUploads([file('a.png'), file('b.png')], { ...options, scopeKey: 'global', confirmPublic: true });
    const upload = vi.fn().mockRejectedValueOnce({ status: 409, data: { code: 'MEDIA_SHARED_COPY' } })
      .mockRejectedValueOnce({ status: 409, data: { error: 'internal error' } });
    await processUploads(queue, upload, next => { queue = next; }, () => true);
    expect(queue.items[0]).toMatchObject({ state: 'failed', message: expect.stringMatching(/共享副本.*撤回/) });
    expect(queue.items[1]).toMatchObject({ state: 'failed', message: expect.stringContaining('刷新') });
  });

  it.each([401, 403])('stops before sending subsequent files on HTTP %i', async status => {
    const queue = prepareUploads([file('a.jpg'), file('b.png')], options);
    const upload = vi.fn().mockRejectedValue({ status });
    const publish = vi.fn();
    await processUploads(queue, upload, publish, () => true);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ items: [expect.objectContaining({ state: 'failed' }), expect.objectContaining({ state: 'failed' })] }));
  });

  it('discards late results and stops dispatch after a scope change', async () => {
    let current = true;
    const upload = vi.fn(async () => { current = false; return result; });
    const saved = await processUploads(prepareUploads([file('a.png'), file('b.png')], options), upload, vi.fn(), () => current);
    expect(saved).toHaveLength(0);
    expect(upload).toHaveBeenCalledTimes(1);
  });
});
