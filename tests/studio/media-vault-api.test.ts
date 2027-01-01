import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import {
  MEDIA_BUNDLE_MANIFEST,
  type MediaAsset,
  type MediaRole,
  type MediaVault,
  type MediaVaultOptions,
  type ScopeKey,
  type Visibility,
} from '../../src/contracts.ts';
import { createMediaVault } from '../../src/runtime/media-vault.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { createMediaApi, MEDIA_ROUTES } from '../../src/studio/media-api.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const SCOPE = 'qq:group:100' as ScopeKey;
const OTHER_SCOPE = 'qq:group:200' as ScopeKey;
const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function png(tag: number): Uint8Array {
  const bytes = new Uint8Array(PNG_HEADER.length + 1);
  bytes.set(PNG_HEADER);
  bytes[PNG_HEADER.length] = tag;
  return bytes;
}

/** 指定总字节数的 PNG（用于 bytes 排序 / 体积上限）。 */
function pngSized(tag: number, size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(PNG_HEADER);
  bytes[PNG_HEADER.length] = tag;
  return bytes;
}

function wav(tag: number): Uint8Array {
  const bytes = new Uint8Array(17);
  bytes.set(new TextEncoder().encode('RIFF'), 0);
  bytes.set(new TextEncoder().encode('WAVE'), 8);
  bytes[16] = tag;
  return bytes;
}

function sha256(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

interface PutImageOptions {
  role?: MediaRole;
  caption?: string;
  ocrText?: string;
  moodTags?: string[];
  now?: number;
  scopeKey?: ScopeKey;
  visibility?: Visibility;
}

describe('STUDIO-05 Media Vault API 契约', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup(overrides: Partial<MediaVaultOptions> = {}) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-m5-media-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const db = openLedgerDb();
    cleanups.push(() => {
      db.close();
    });
    const media = createMediaVault({
      db,
      dataDir,
      privacy: createPrivacyWall(db),
      now: () => NOW,
      ...overrides,
    });
    return { db, dataDir, media, api: createMediaApi({ db, media, now: () => NOW }) };
  }

  async function putImage(
    media: MediaVault,
    bytes: Uint8Array,
    extra: PutImageOptions = {},
  ): Promise<MediaAsset> {
    return media.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE,
      visibility: 'group_shared',
      ...extra,
    });
  }

  it('STUDIO-05: /api/media 路由无重复，新增三条规格正确', () => {
    expect(MEDIA_ROUTES.length).toBeGreaterThan(0);
    const byKey = new Map(MEDIA_ROUTES.map((route) => [`${route.method} ${route.path}`, route]));
    expect(byKey.size).toBe(MEDIA_ROUTES.length);
    expect(byKey.get('POST /api/media/upload')).toMatchObject({
      auth: 'session',
      csrf: 'same-origin',
      bodyLimit: 20 * 1024 * 1024,
      streamUpload: true,
    });
    expect(byKey.get('PATCH /api/media/assets/:sha256')).toMatchObject({ auth: 'session', csrf: 'same-origin' });
    expect(byKey.get('POST /api/media/batch')).toMatchObject({ auth: 'session', csrf: 'same-origin' });
    // 原有 7 条顺序不变
    expect(MEDIA_ROUTES.slice(0, 7).map((route) => `${route.method} ${route.path}`)).toEqual([
      'GET /api/media/assets',
      'GET /api/media/blobs/:sha256',
      'POST /api/media/assets/:sha256/role',
      'POST /api/media/assets/:sha256/review',
      'POST /api/media/prune',
      'GET /api/media/export',
      'POST /api/media/import',
    ]);
  });

  it('STUDIO-05: assets 支持 role/reviewStatus/q 语义检索', async () => {
    const { media, api } = setup();
    const approved = await media.put({
      data: png(1), mime: 'image/png', ext: 'png', scopeKey: SCOPE, visibility: 'group_shared',
      role: 'meme', caption: '开心猫咪', moodTags: ['开心'], now: NOW,
    } as never);
    await media.put({
      data: png(2), mime: 'image/png', ext: 'png', scopeKey: SCOPE, visibility: 'group_shared',
      role: 'ephemeral', caption: '随手截图', now: NOW,
    } as never);
    if (approved.reviewStatus !== 'approved') {
      await media.review(approved.sha256, 'approved', 'tester');
    }
    const response = await api.handle({
      method: 'GET',
      path: '/api/media/assets',
      query: { scopeKey: SCOPE, role: 'meme', reviewStatus: 'approved', q: '开心' },
    });
    expect(response.status).toBe(200);
    const body = response.body as {
      assets: Array<{ sha256: string; role: string; reviewStatus: string; caption?: string }>;
      total: number;
      stats: Record<string, number>;
    };
    expect(body.total).toBe(1);
    expect(body.assets[0]).toMatchObject({ sha256: approved.sha256, role: 'meme', reviewStatus: 'approved' });
    expect(body.assets[0]?.caption).toContain('开心');
    // stats 只吃 scope，不吃 role/reviewStatus/q
    expect(body.stats).toMatchObject({ total: 2, memes: 1, ephemeral: 1, pendingReview: 0 });
  });

  it('STUDIO-05: assets 支持 all/global/untagged/sort/limit/offset 与独立 stats', async () => {
    const { media, api } = setup();
    const untagged = await putImage(media, pngSized(1, 16), { now: NOW - 40 * DAY, moodTags: [] });
    const tagged = await putImage(media, pngSized(2, 64), {
      caption: '开心猫咪',
      moodTags: ['开心'],
      now: NOW - 30 * DAY,
    });
    const meme = await putImage(media, pngSized(3, 128), { caption: '表情', role: 'meme', now: NOW - 20 * DAY });
    const other = await putImage(media, pngSized(4, 256), { scopeKey: OTHER_SCOPE, caption: '别的群', now: NOW - 10 * DAY });
    const globalAsset = await putImage(media, pngSized(5, 512), {
      scopeKey: 'global' as ScopeKey,
      visibility: 'public',
      now: NOW - 5 * DAY,
    });

    const scoped = await api.handle({ method: 'GET', path: '/api/media/assets', query: { scopeKey: SCOPE } });
    expect(scoped.status).toBe(200);
    const scopedBody = scoped.body as {
      assets: Array<{ sha256: string }>;
      total: number;
      stats: Record<string, number>;
    };
    expect(scopedBody.total).toBe(3);
    expect(scopedBody.assets.map((asset) => asset.sha256).sort()).toEqual(
      [untagged.sha256, tagged.sha256, meme.sha256].sort(),
    );
    expect(scopedBody.stats).toMatchObject({
      total: 3,
      bytes: 16 + 64 + 128,
      memes: 1,
      ephemeral: 2,
      pinned: 0,
      untagged: 1,
      pendingReview: 1,
    });

    const all = await api.handle({ method: 'GET', path: '/api/media/assets', query: { scopeKey: 'all' } });
    expect((all.body as { total: number }).total).toBe(5);
    const allEmpty = await api.handle({ method: 'GET', path: '/api/media/assets' });
    expect((allEmpty.body as { total: number }).total).toBe(5);
    const globalList = await api.handle({ method: 'GET', path: '/api/media/assets', query: { scopeKey: 'global' } });
    expect((globalList.body as { assets: Array<{ sha256: string }> }).assets.map((asset) => asset.sha256))
      .toEqual([globalAsset.sha256]);
    expect((globalList.body as { total: number }).total).toBe(1);

    const untaggedOnly = await api.handle({
      method: 'GET',
      path: '/api/media/assets',
      query: { scopeKey: SCOPE, untagged: '1' },
    });
    const untaggedBody = untaggedOnly.body as {
      assets: Array<{ sha256: string }>;
      total: number;
      stats: Record<string, number>;
    };
    expect(untaggedBody.assets.map((asset) => asset.sha256)).toEqual([untagged.sha256]);
    expect(untaggedBody.total).toBe(1);
    // 筛选不影响 stats（Bento 概览口径）
    expect(untaggedBody.stats.total).toBe(3);

    const byBytes = await api.handle({
      method: 'GET',
      path: '/api/media/assets',
      query: { scopeKey: SCOPE, sort: 'bytes_desc' },
    });
    expect((byBytes.body as { assets: Array<{ sha256: string }> }).assets.map((asset) => asset.sha256))
      .toEqual([meme.sha256, tagged.sha256, untagged.sha256]);
    // 非法 sort 回落 created_desc
    const fallback = await api.handle({
      method: 'GET',
      path: '/api/media/assets',
      query: { scopeKey: SCOPE, sort: 'nonsense' },
    });
    expect((fallback.body as { assets: Array<{ sha256: string }> }).assets.map((asset) => asset.sha256))
      .toEqual([meme.sha256, tagged.sha256, untagged.sha256]);

    const paged = await api.handle({
      method: 'GET',
      path: '/api/media/assets',
      query: { scopeKey: SCOPE, sort: 'created_desc', limit: '1', offset: '1' },
    });
    const pagedBody = paged.body as { assets: Array<{ sha256: string }>; total: number };
    expect(pagedBody.assets.map((asset) => asset.sha256)).toEqual([tagged.sha256]);
    expect(pagedBody.total).toBe(3);

    const clamped = await api.handle({
      method: 'GET',
      path: '/api/media/assets',
      query: { scopeKey: SCOPE, limit: '9999', offset: '-5' },
    });
    expect((clamped.body as { assets: unknown[] }).assets).toHaveLength(3);

    // last_access_desc：touch 过的排最前
    media.touch(untagged.sha256, NOW + 1000);
    const byAccess = await api.handle({
      method: 'GET',
      path: '/api/media/assets',
      query: { scopeKey: SCOPE, sort: 'last_access_desc' },
    });
    expect((byAccess.body as { assets: Array<{ sha256: string }> }).assets.map((asset) => asset.sha256))
      .toEqual([untagged.sha256, meme.sha256, tagged.sha256]);

    // 分页不影响 stats/total
    expect((byAccess.body as { total: number }).total).toBe(3);
    expect((byAccess.body as { stats: { total: number } }).stats.total).toBe(3);

    // 所有作用域内的资产都能在 all 视图里看到（含 global 与其它 scope）
    expect(
      (all.body as { assets: Array<{ sha256: string }> }).assets.map((asset) => asset.sha256),
    ).toEqual(expect.arrayContaining([other.sha256, globalAsset.sha256]));
  });

  it('STUDIO-05: blob 严格校验 64 位 hex，并带 nosniff/sandbox 头', async () => {
    const { media, api } = setup();
    const asset = await putImage(media, png(3));
    const valid = await api.handle({ method: 'GET', path: `/api/media/blobs/${asset.sha256}` });
    expect(valid.status).toBe(200);
    expect(valid.headers?.['X-Content-Type-Options']).toBe('nosniff');
    expect(valid.headers?.['Content-Security-Policy']).toBe('sandbox');
    expect(valid.headers?.['Content-Type']).toContain('image/png');
    expect(valid.body).toBeInstanceOf(Uint8Array);

    for (const bad of ['abc', 'g'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), '../etc/passwd']) {
      const response = await api.handle({ method: 'GET', path: `/api/media/blobs/${bad}` });
      expect(response.status, bad).toBe(400);
    }
  });

  it('V2110-MEDIA-04: 带 q 的群视图不会把私聊图片的 caption/OCR 混进 LIKE 兜底', async () => {
    const { db, media, api } = setup();
    const groupImage = await putImage(media, png(31), { caption: '开心群图', now: NOW });
    const privateImage = await putImage(media, png(32), {
      scopeKey: 'qq:private:555' as ScopeKey,
      visibility: 'private',
      caption: '开心私聊图',
      ocrText: '开心私聊 OCR',
      now: NOW,
    });
    const otherGroupImage = await putImage(media, png(33), {
      scopeKey: OTHER_SCOPE,
      caption: '开心别群图',
      now: NOW,
    });
    // 同作用域但行级 visibility=private（历史数据/迁移可能出现）：群视图必须按
    // `scope_key + visibility` 双条件排除，而不是只看 scope_key。
    await expect(putImage(media, png(37), { visibility: 'private' })).rejects.toThrow(/可见性/);
    const privateRowInGroup = await putImage(media, png(37), { caption: '开心但不可共享', now: NOW });
    db.prepare("UPDATE media_assets SET visibility='private' WHERE sha256=? AND scope_key=?").run(privateRowInGroup.sha256, SCOPE);

    const scoped = await api.handle({
      method: 'GET',
      path: '/api/media/assets',
      query: { scopeKey: SCOPE, q: '开心' },
    });
    expect(scoped.status).toBe(200);
    const body = scoped.body as { assets: Array<{ sha256: string }>; total: number };
    // 只允许本群命中：私聊与其它群的 LIKE 命中都不得混入。
    expect(body.assets.map((asset) => asset.sha256)).toEqual([groupImage.sha256]);
    expect(body.assets.map((asset) => asset.sha256)).not.toContain(privateImage.sha256);
    expect(body.assets.map((asset) => asset.sha256)).not.toContain(otherGroupImage.sha256);
    expect(body.assets.map((asset) => asset.sha256)).not.toContain(privateRowInGroup.sha256);

    // 无 q 的列表同样必须排除本群里的 private 行（双条件口径一致）。
    const listed = await api.handle({
      method: 'GET',
      path: '/api/media/assets',
      query: { scopeKey: SCOPE },
    });
    expect((listed.body as { assets: Array<{ sha256: string }> }).assets.map((asset) => asset.sha256)).toEqual([
      groupImage.sha256,
    ]);

    // 私聊自己的视图能看到自己的图，但看不到群图。
    const privateView = await api.handle({
      method: 'GET',
      path: '/api/media/assets',
      query: { scopeKey: 'qq:private:555', q: '开心' },
    });
    const privateBody = privateView.body as { assets: Array<{ sha256: string }> };
    expect(privateBody.assets.map((asset) => asset.sha256)).toEqual([privateImage.sha256]);
  });

  it('V2110-MEDIA-05: blob 支持并校验 scopeKey，不可读的作用域返回 404', async () => {
    const { media, api } = setup();
    const groupAsset = await putImage(media, png(34));
    const privateAsset = await putImage(media, png(35), {
      scopeKey: 'qq:private:555' as ScopeKey,
      visibility: 'private',
    });
    const globalAsset = await putImage(media, png(36), {
      scopeKey: 'global' as ScopeKey,
      visibility: 'public',
    });

    const own = await api.handle({
      method: 'GET',
      path: `/api/media/blobs/${groupAsset.sha256}`,
      query: { scopeKey: SCOPE },
    });
    expect(own.status).toBe(200);
    const cross = await api.handle({
      method: 'GET',
      path: `/api/media/blobs/${groupAsset.sha256}`,
      query: { scopeKey: OTHER_SCOPE },
    });
    expect(cross.status).toBe(404);
    const privateLeak = await api.handle({
      method: 'GET',
      path: `/api/media/blobs/${privateAsset.sha256}`,
      query: { scopeKey: SCOPE },
    });
    expect(privateLeak.status).toBe(404);
    const globalReadable = await api.handle({
      method: 'GET',
      path: `/api/media/blobs/${globalAsset.sha256}`,
      query: { scopeKey: SCOPE },
    });
    expect(globalReadable.status).toBe(200);
    const invalid = await api.handle({
      method: 'GET',
      path: `/api/media/blobs/${groupAsset.sha256}`,
      query: { scopeKey: '../../etc' },
    });
    expect(invalid.status).toBe(400);
  });

  it('STUDIO-05: blob ENOENT → 404，?touch=1 刷新 lastAccessAt', async () => {
    const { media, api } = setup();
    const asset = await putImage(media, png(9));
    const plain = await api.handle({ method: 'GET', path: `/api/media/blobs/${asset.sha256}` });
    expect(plain.status).toBe(200);
    // 默认不记录最近使用
    expect(media.get(asset.sha256)?.lastAccessAt).toBeUndefined();

    const touched = await api.handle({
      method: 'GET',
      path: `/api/media/blobs/${asset.sha256}`,
      query: { touch: '1' },
    });
    expect(touched.status).toBe(200);
    expect(media.get(asset.sha256)?.lastAccessAt).toBe(NOW);

    // 元数据在、文件丢失 → 404，而不是 500
    fs.rmSync(media.blobPath(asset.sha256, 'png'));
    const missing = await api.handle({ method: 'GET', path: `/api/media/blobs/${asset.sha256}` });
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ error: 'asset file missing' });
  });

  it('STUDIO-05: role/review 写入经过资产状态机', async () => {
    const { media, api } = setup();
    const asset = await putImage(media, png(4));
    const role = await api.handle({
      method: 'POST',
      path: `/api/media/assets/${asset.sha256}/role`,
      query: { scopeKey: SCOPE },
      body: { role: 'meme' },
    });
    expect(role.status).toBe(200);
    expect((role.body as { asset: { role: string } }).asset.role).toBe('meme');

    const review = await api.handle({
      method: 'POST',
      path: `/api/media/assets/${asset.sha256}/review`,
      query: { scopeKey: SCOPE },
      body: { reviewStatus: 'approved' },
    });
    expect(review.status).toBe(200);
    expect((review.body as { asset: { reviewStatus: string } }).asset.reviewStatus).toBe('approved');
  });

  it('STUDIO-05: PATCH 编辑 caption/ocrText/moodTags，非法输入 400', async () => {
    const { media, api } = setup();
    const asset = await putImage(media, png(10), { caption: 'oldcaption' });

    const ok = await api.handle({
      method: 'PATCH',
      path: `/api/media/assets/${asset.sha256}`,
      query: { scopeKey: SCOPE },
      body: { caption: 'newcaption', ocrText: 'OCR-1', moodTags: [' 开心 ', '开心', '', '  '] },
    });
    expect(ok.status).toBe(200);
    const body = ok.body as {
      asset: { caption: string; ocrText: string; moodTags: string[] };
      reEnriched: boolean;
      enrichError?: string;
    };
    expect(body.asset).toMatchObject({ caption: 'newcaption', ocrText: 'OCR-1', moodTags: ['开心'] });
    expect(body.reEnriched).toBe(false);
    expect(body.enrichError).toBeUndefined();

    const invalidBodies: Array<{ body: Record<string, unknown>; label: string }> = [
      { body: { caption: 'x'.repeat(2001) }, label: 'caption 超长' },
      { body: { ocrText: 'x'.repeat(4001) }, label: 'ocrText 超长' },
      { body: { moodTags: 'nope' }, label: 'moodTags 非数组' },
      { body: { moodTags: Array.from({ length: 13 }, (_, index) => `t${index}`) }, label: 'moodTags 超 12 个' },
      { body: { moodTags: ['x'.repeat(33)] }, label: '单个 tag 超 32 字符' },
      { body: { moodTags: [1] }, label: 'moodTags 含非字符串' },
      { body: { caption: 42 }, label: 'caption 非字符串' },
    ];
    for (const item of invalidBodies) {
      const response = await api.handle({
        method: 'PATCH',
        path: `/api/media/assets/${asset.sha256}`,
        query: { scopeKey: SCOPE },
        body: item.body,
      });
      expect(response.status, item.label).toBe(400);
    }

    const missing = await api.handle({
      method: 'PATCH',
      path: `/api/media/assets/${'a'.repeat(64)}`,
      query: { scopeKey: SCOPE },
      body: { caption: 'x' },
    });
    expect(missing.status).toBe(404);
    const badSha = await api.handle({
      method: 'PATCH',
      path: '/api/media/assets/nope',
      query: { scopeKey: SCOPE },
      body: { caption: 'x' },
    });
    expect(badSha.status).toBe(400);
    const noScope = await api.handle({
      method: 'PATCH',
      path: `/api/media/assets/${asset.sha256}`,
      body: { caption: 'x' },
    });
    expect(noScope.status).toBe(400);
  });

  it('STUDIO-05: PATCH reEnrich 走注入富化器，失败只回 enrichError', async () => {
    const vision = vi.fn(async () => ({
      caption: '重新富化',
      moodTags: ['新情绪'],
      ocrText: 'NEW-OCR',
    }));
    const okSetup = setup({ enrichers: { vision } });
    const asset = await putImage(okSetup.media, png(11));
    const response = await okSetup.api.handle({
      method: 'PATCH',
      path: `/api/media/assets/${asset.sha256}`,
      query: { scopeKey: SCOPE },
      body: { caption: '手动描述', reEnrich: true },
    });
    expect(response.status).toBe(200);
    const body = response.body as {
      asset: { caption: string; moodTags: string[] };
      reEnriched: boolean;
      enrichError?: string;
    };
    expect(body.reEnriched).toBe(true);
    expect(body.asset.caption).toBe('重新富化');
    expect(body.asset.moodTags).toContain('新情绪');
    expect(body.enrichError).toBeUndefined();
    expect(vision).toHaveBeenCalledTimes(1);

    const failingSetup = setup({
      enrichers: {
        vision: async () => {
          throw new Error('模型超时');
        },
      },
    });
    const other = await putImage(failingSetup.media, png(12));
    const failed = await failingSetup.api.handle({
      method: 'PATCH',
      path: `/api/media/assets/${other.sha256}`,
      query: { scopeKey: SCOPE },
      body: { caption: '保留手动编辑', reEnrich: true },
    });
    expect(failed.status).toBe(200);
    const failedBody = failed.body as {
      asset: { caption: string };
      reEnriched: boolean;
      enrichError?: string;
    };
    expect(failedBody.reEnriched).toBe(false);
    expect(failedBody.asset.caption).toBe('保留手动编辑');
    expect(failedBody.enrichError).toContain('模型超时');
  });

  it('STUDIO-05: 拒绝通过普通编辑合并晋升和打标，不改变原范围', async () => {
    const vision = vi.fn(async () => ({ caption: '公共库新描述' }));
    const { media, api } = setup({ enrichers: { vision } });
    const asset = await putImage(media, png(61));
    const response = await api.handle({
      method: 'PATCH',
      path: `/api/media/assets/${asset.sha256}`,
      query: { scopeKey: SCOPE },
      body: { scopeKey: 'global', reEnrich: true },
    });
    expect(response.status).toBe(400);
    expect(media.get(asset.sha256, SCOPE)).toBeDefined();
    expect(media.get(asset.sha256, 'global')).toBeUndefined();
    expect(vision).not.toHaveBeenCalled();
  });

  it('STUDIO-05: upload 直传 PNG、415/413、scopeKey=global 强制 public', async () => {
    const { media, api } = setup();
    const bytes = png(13);
    const upload = await api.handle({
      method: 'POST',
      path: '/api/media/upload',
      query: { scopeKey: SCOPE, autoEnrich: '0' },
      rawBody: bytes,
    });
    expect(upload.status).toBe(200);
    const body = upload.body as { asset: MediaAsset; enriched: boolean };
    expect(body.asset).toMatchObject({
      sha256: sha256(bytes),
      ext: 'png',
      mime: 'image/png',
      kind: 'image',
      role: 'ephemeral',
      scopeKey: SCOPE,
      visibility: 'group_shared',
      reviewStatus: 'approved',
    });
    expect(body.enriched).toBe(false);
    expect(fs.existsSync(media.blobPath(body.asset.sha256, 'png'))).toBe(true);

    const empty = await api.handle({
      method: 'POST',
      path: '/api/media/upload',
      query: { scopeKey: SCOPE },
      rawBody: new Uint8Array(0),
    });
    expect(empty.status).toBe(400);
    const noScope = await api.handle({ method: 'POST', path: '/api/media/upload', rawBody: png(14) });
    expect(noScope.status).toBe(400);
    const badScope = await api.handle({
      method: 'POST',
      path: '/api/media/upload',
      query: { scopeKey: '../../etc' },
      rawBody: png(15),
    });
    expect(badScope.status).toBe(400);

    const badRole = await api.handle({
      method: 'POST',
      path: '/api/media/upload',
      query: { scopeKey: SCOPE, role: 'root' },
      rawBody: png(16),
    });
    expect(badRole.status).toBe(400);
    const badVisibility = await api.handle({
      method: 'POST',
      path: '/api/media/upload',
      query: { scopeKey: SCOPE, visibility: 'everyone' },
      rawBody: png(17),
    });
    expect(badVisibility.status).toBe(400);

    const unknown = await api.handle({
      method: 'POST',
      path: '/api/media/upload',
      query: { scopeKey: SCOPE },
      rawBody: new TextEncoder().encode('plain text, not media'),
    });
    expect(unknown.status).toBe(415);
    expect((unknown.body as { error: string }).error).toBe('无法识别的媒体编码');

    const oversizedImage = new Uint8Array(10 * 1024 * 1024 + 1);
    oversizedImage.set(PNG_HEADER);
    const imageTooBig = await api.handle({
      method: 'POST',
      path: '/api/media/upload',
      query: { scopeKey: SCOPE },
      rawBody: oversizedImage,
    });
    expect(imageTooBig.status).toBe(413);
    expect((imageTooBig.body as { error: string }).error).toContain('图片超过 10MB');

    const oversizedAudio = new Uint8Array(15 * 1024 * 1024 + 1);
    oversizedAudio.set(new TextEncoder().encode('RIFF'), 0);
    oversizedAudio.set(new TextEncoder().encode('WAVE'), 8);
    const audioTooBig = await api.handle({
      method: 'POST',
      path: '/api/media/upload',
      query: { scopeKey: SCOPE },
      rawBody: oversizedAudio,
    });
    expect(audioTooBig.status).toBe(413);
    expect((audioTooBig.body as { error: string }).error).toContain('音频超过 15MB');

    for (const query of [{ scopeKey: 'global' }, { scopeKey: 'global', visibility: 'private', confirmPublic: '1' },
      { scopeKey: SCOPE, visibility: 'public' }]) {
      expect((await api.handle({ method: 'POST', path: '/api/media/upload', query, rawBody: png(18) })).status).toBe(400);
    }
    const globalUpload = await api.handle({
      method: 'POST',
      path: '/api/media/upload',
      query: { scopeKey: 'global', confirmPublic: '1', autoEnrich: '0' },
      rawBody: png(18),
    });
    expect(globalUpload.status).toBe(200);
    expect((globalUpload.body as { asset: MediaAsset }).asset).toMatchObject({
      scopeKey: 'global',
      visibility: 'public',
    });

    // 管理员显式直传 role=meme 视为已审核（成员投稿/入站图片仍走 pending 待审）
    const memeUpload = await api.handle({
      method: 'POST',
      path: '/api/media/upload',
      query: { scopeKey: SCOPE, role: 'meme', autoEnrich: '0' },
      rawBody: png(19),
    });
    expect(memeUpload.status).toBe(200);
    expect((memeUpload.body as { asset: MediaAsset }).asset).toMatchObject({
      role: 'meme',
      reviewStatus: 'approved',
    });
  });

  it('STUDIO-05: private 作用域未显式传 visibility 时默认 private', async () => {
    const { api } = setup();
    const privateScope = 'qq:private:777';
    const response = await api.handle({
      method: 'POST',
      path: '/api/media/upload',
      query: { scopeKey: privateScope, autoEnrich: '0' },
      rawBody: png(26),
    });
    expect(response.status).toBe(200);
    expect((response.body as { asset: MediaAsset }).asset).toMatchObject({
      scopeKey: privateScope,
      visibility: 'private',
    });
  });

  it('STUDIO-05: 同 sha 多作用域时，role/review 可按 scopeKey 精确落到目标元数据', async () => {
    const { db, media, api } = setup();
    const bytes = png(30);
    const digest = sha256(bytes);
    const privateScope = 'qq:private:779';
    await media.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE,
      visibility: 'group_shared',
    });
    await media.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      scopeKey: privateScope as ScopeKey,
      visibility: 'private',
    });

    const response = await api.handle({
      method: 'POST',
      path: `/api/media/assets/${digest}/role`,
      query: { scopeKey: SCOPE },
      body: { role: 'meme' },
    });
    expect(response.status).toBe(200);
    const rows = db
      .prepare('SELECT scope_key, role FROM media_assets WHERE sha256 = ? ORDER BY scope_key')
      .all(digest) as Array<{ scope_key: string; role: string }>;
    expect(rows).toEqual([
      { scope_key: SCOPE, role: 'meme' },
      { scope_key: privateScope, role: 'ephemeral' },
    ]);
  });

  it('STUDIO-05: 非法 URL 编码返回 400，global 可作为导出作用域', async () => {
    const { media, api } = setup();
    const invalid = await api.handle({
      method: 'POST',
      path: '/api/media/assets/%E0%A4%A/role',
      body: { role: 'meme' },
    });
    expect(invalid.status).toBe(400);

    await media.put({
      data: png(27),
      mime: 'image/png',
      ext: 'png',
      scopeKey: 'global' as ScopeKey,
      visibility: 'public',
    });
    const exported = await api.handle({
      method: 'GET',
      path: '/api/media/export',
      query: { scopeKey: 'global' },
    });
    expect(exported.status).toBe(200);
    expect(exported.body).toBeInstanceOf(Uint8Array);
  });

  it.each([true, false])('STUDIO-05: 全库搜索只嵌入一次并覆盖多作用域（有查询向量：%s）', async (hasVector) => {
    const vector = new Float32Array([1, 0, 0, 0]);
    const embedder = vi.fn(async (_query: string) => hasVector ? vector : null);
    const { media, api } = setup({
      embedder,
      documentEmbedder: async () => vector,
      dimension: 4,
    });
    const privateAsset = await media.put({
      data: png(28),
      mime: 'image/png',
      ext: 'png',
      scopeKey: 'qq:private:778' as ScopeKey,
      visibility: 'private',
      caption: '无双关词私有素材',
    });
    const groupAsset = await media.put({
      data: png(29),
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE,
      visibility: 'group_shared',
      caption: '无双关词组素材',
    });

    embedder.mockClear();
    const query = hasVector ? '纯语义查询词' : '无双关词';
    const response = await api.handle({
      method: 'GET',
      path: '/api/media/assets',
      query: { scopeKey: 'all', q: query },
    });
    expect(response.status).toBe(200);
    const shas = (response.body as { assets: Array<{ sha256: string }> }).assets.map(
      (asset) => asset.sha256,
    );
    expect(shas).toEqual(expect.arrayContaining([privateAsset.sha256, groupAsset.sha256]));
    expect(embedder).toHaveBeenCalledExactlyOnceWith(query);
  });

  it('STUDIO-05: upload autoEnrich=1 富化成功，缺富化器只降级 enrichError', async () => {
    const vision = vi.fn(async () => ({ caption: '上传即富化', moodTags: ['新鲜'] }));
    const enrichedSetup = setup({ enrichers: { vision } });
    const enriched = await enrichedSetup.api.handle({
      method: 'POST',
      path: '/api/media/upload',
      query: { scopeKey: SCOPE, autoEnrich: '1' },
      rawBody: png(19),
    });
    expect(enriched.status).toBe(200);
    const enrichedBody = enriched.body as { asset: { caption?: string }; enriched: boolean };
    expect(enrichedBody.enriched).toBe(true);
    expect(enrichedBody.asset.caption).toBe('上传即富化');
    expect(vision).toHaveBeenCalledTimes(1);

    const bare = setup();
    const degraded = await bare.api.handle({
      method: 'POST',
      path: '/api/media/upload',
      query: { scopeKey: SCOPE, autoEnrich: '1' },
      rawBody: png(20),
    });
    expect(degraded.status).toBe(200);
    const degradedBody = degraded.body as { enriched: boolean; enrichError?: string };
    expect(degradedBody.enriched).toBe(false);
    expect(degradedBody.enrichError).toContain('no vision enricher');
  });

  it('上传图片可直接加入所选分类，保留自动标签，同图再次上传不会重复添加或改变审核', async () => {
    const { api, db } = setup({ enrichers: { vision: async () => ({ caption: '猫', moodTags: ['猫'] }) } });
    const send = (tag: string) => api.handle({ method: 'POST', path: '/api/media/upload', rawBody: png(12),
      query: { scopeKey: SCOPE, role: 'meme', autoEnrich: '1', tag } });
    expect((await send('  ')).status).toBe(400);
    expect(db.prepare('SELECT count(*) FROM media_assets').pluck().get()).toBe(0);
    for (let n = 0; n < 2; n++) {
      expect((await send('开心')).body).toMatchObject({ asset: { moodTags: ['猫', '开心'], reviewStatus: 'approved', scopeKey: SCOPE } });
    }
    expect(db.prepare('SELECT count(*) FROM media_assets').pluck().get()).toBe(1);
  });

  it('分类汇总独立于分页和搜索，精确区分标签、未分类和未打标，限本范围的图片', async () => {
    const { api, db, media } = setup();
    const tagged = await putImage(media, png(1), { moodTags: ['开心', '猫'] });
    const newer = await putImage(media, png(2), { moodTags: ['开心', '猫咪'] });
    const unclassified = await putImage(media, png(3), { caption: '有描述但未分类' });
    await putImage(media, png(1), { scopeKey: OTHER_SCOPE, moodTags: ['别处'] });
    const hidden = await putImage(media, png(4), { moodTags: ['错误可见性'] });
    db.prepare("UPDATE media_assets SET visibility='private' WHERE sha256=? AND scope_key=?").run(hidden.sha256, SCOPE);
    await media.put({ data: wav(6), mime: 'audio/wav', ext: 'wav', scopeKey: SCOPE, visibility: 'group_shared', moodTags: ['音频'] });
    const list = (params: Record<string, string>) => api.handle({ method: 'GET', path: '/api/media/assets', query: { scopeKey: SCOPE, ...params } });
    const stats = { uncategorized: 1, tagCount: 3, tags: [
      { tag: '开心', count: 2, coverSha: newer.sha256, scopeKey: SCOPE },
      { tag: '猫', count: 1, coverSha: tagged.sha256, scopeKey: SCOPE },
      { tag: '猫咪', count: 1, coverSha: newer.sha256, scopeKey: SCOPE },
    ] };
    expect((await list({ tag: '猫', limit: '1' })).body).toMatchObject({ total: 1, assets: [{ sha256: tagged.sha256 }], stats });
    expect((await list({ q: '完全不存在' })).body).toMatchObject({ total: 0, assets: [], stats });
    expect((await list({ uncategorized: '1' })).body).toMatchObject({ total: 1, assets: [{ sha256: unclassified.sha256 }], stats });
    expect((await list({ tag: '开心', uncategorized: '1' })).status).toBe(400);
    expect((await list({ tag: '   ' })).status).toBe(400);
  });

  it('批量加减标签仅改同范围图片并保留其他标签、审核与全文索引，超限不挤掉已有标签', async () => {
    const { api, db, media } = setup();
    const original = await putImage(media, png(1), { moodTags: ['猫'], role: 'meme' });
    const other = await putImage(media, png(1), { scopeKey: OTHER_SCOPE, moodTags: ['狗'] });
    const full = await putImage(media, png(2), { moodTags: Array.from({ length: 12 }, (_, n) => `t${n}`) });
    const hidden = await putImage(media, png(3));
    db.prepare("UPDATE media_assets SET visibility='private' WHERE sha256=? AND scope_key=?").run(hidden.sha256, SCOPE);
    const audio = await media.put({ data: wav(6), mime: 'audio/wav', ext: 'wav', scopeKey: SCOPE, visibility: 'group_shared' });
    const batch = (action: string, tag: string, sha256s = [original.sha256], scopeKey: string = SCOPE) => api.handle({
      method: 'POST', path: '/api/media/batch', body: { scopeKey, action, tag, sha256s },
    });
    const rows = () => db.prepare('SELECT scope_key, mood_tags, review_status FROM media_assets WHERE sha256=? ORDER BY scope_key').all(original.sha256);
    expect((await batch('add_tag', '快乐', [original.sha256, original.sha256, full.sha256, hidden.sha256, audio.sha256])).body).toMatchObject({ ok: 1, failed: 3 });
    expect((await batch('add_tag', '快乐')).body).toEqual({ ok: 1, failed: 0, errors: [] });
    expect(rows()).toEqual([
      { scope_key: SCOPE, mood_tags: '["猫","快乐"]', review_status: original.reviewStatus },
      { scope_key: OTHER_SCOPE, mood_tags: '["狗"]', review_status: other.reviewStatus },
    ]);
    expect(media.get(full.sha256)?.moodTags).toHaveLength(12);
    const indexed = () => db.prepare('SELECT content_seg FROM fts_media WHERE rowid=(SELECT seq FROM media_assets WHERE sha256=? AND scope_key=?)').get(original.sha256, SCOPE);
    expect(indexed()).toMatchObject({ content_seg: expect.stringContaining('快乐') });
    expect((await batch('remove_tag', '快乐')).body).toMatchObject({ ok: 1 });
    expect(rows()[0]).toMatchObject({ mood_tags: '["猫"]' });
    expect(indexed()).not.toMatchObject({ content_seg: expect.stringContaining('快乐') });
    expect((await batch('add_tag', 'x'.repeat(33))).status).toBe(400);
    expect((await batch('remove_tag', '猫', [original.sha256], 'all')).status).toBe(400);
  });

  it('STUDIO-05: batch 四种 action、100 条上限、单条失败只进 errors', async () => {
    const vision = vi.fn(async () => ({ caption: '批量富化' }));
    const asr = vi.fn(async () => ({ transcript: '批量转写' }));
    const { media, api } = setup({ enrichers: { vision, asr } });
    const pending = await putImage(media, png(21), { role: 'meme' });
    const rejectMe = await putImage(media, png(22));
    const promote = await putImage(media, png(23));
    const image = await putImage(media, png(24));
    const audio = await media.put({
      data: wav(25),
      mime: 'audio/wav',
      ext: 'wav',
      scopeKey: SCOPE,
      visibility: 'group_shared',
    });

    const approve = await api.handle({
      method: 'POST',
      path: '/api/media/batch',
      body: { scopeKey: SCOPE, action: 'approve', sha256s: [pending.sha256] },
    });
    expect(approve.status).toBe(200);
    expect(approve.body).toEqual({ ok: 1, failed: 0, errors: [] });
    expect(media.get(pending.sha256)?.reviewStatus).toBe('approved');

    const rejected = await api.handle({
      method: 'POST',
      path: '/api/media/batch',
      body: { scopeKey: SCOPE, action: 'reject', sha256s: [rejectMe.sha256] },
    });
    expect(rejected.body).toMatchObject({ ok: 1, failed: 0 });
    expect(media.get(rejectMe.sha256)?.reviewStatus).toBe('rejected');

    const setRole = await api.handle({
      method: 'POST',
      path: '/api/media/batch',
      body: { scopeKey: SCOPE, action: 'set_role', sha256s: [promote.sha256], role: 'pinned' },
    });
    expect(setRole.body).toMatchObject({ ok: 1, failed: 0 });
    expect(media.get(promote.sha256)?.role).toBe('pinned');

    // 去重后计数
    const deduped = await api.handle({
      method: 'POST',
      path: '/api/media/batch',
      body: { scopeKey: SCOPE, action: 'approve', sha256s: [pending.sha256, pending.sha256] },
    });
    expect(deduped.body).toMatchObject({ ok: 1, failed: 0 });

    // enrich：图片走 vision、音频走 asr，限并发 2
    const enriched = await api.handle({
      method: 'POST',
      path: '/api/media/batch',
      body: { scopeKey: SCOPE, action: 'enrich', sha256s: [image.sha256, audio.sha256] },
    });
    expect(enriched.body).toMatchObject({ ok: 2, failed: 0 });
    expect(vision).toHaveBeenCalledTimes(1);
    expect(asr).toHaveBeenCalledTimes(1);

    // 单条失败只进 errors，整体仍是 200
    const missingSha = 'a'.repeat(64);
    const partial = await api.handle({
      method: 'POST',
      path: '/api/media/batch',
      body: { scopeKey: SCOPE, action: 'approve', sha256s: [pending.sha256, missingSha] },
    });
    expect(partial.status).toBe(200);
    const partialBody = partial.body as {
      ok: number;
      failed: number;
      errors: Array<{ name: string; reason: string }>;
    };
    expect(partialBody.ok).toBe(1);
    expect(partialBody.failed).toBe(1);
    expect(partialBody.errors).toHaveLength(1);
    expect(partialBody.errors[0]?.name).toBe(missingSha);
    expect(partialBody.errors[0]?.reason).toBeTruthy();

    // 入参校验
    const badAction = await api.handle({
      method: 'POST',
      path: '/api/media/batch',
      body: { scopeKey: SCOPE, action: 'nuke', sha256s: [pending.sha256] },
    });
    expect(badAction.status).toBe(400);
    const notArray = await api.handle({
      method: 'POST',
      path: '/api/media/batch',
      body: { scopeKey: SCOPE, action: 'approve', sha256s: 'nope' },
    });
    expect(notArray.status).toBe(400);
    const emptyList = await api.handle({
      method: 'POST',
      path: '/api/media/batch',
      body: { scopeKey: SCOPE, action: 'approve', sha256s: [] },
    });
    expect(emptyList.status).toBe(400);
    const badSha = await api.handle({
      method: 'POST',
      path: '/api/media/batch',
      body: { scopeKey: SCOPE, action: 'approve', sha256s: ['bogus'] },
    });
    expect(badSha.status).toBe(400);
    const tooMany = Array.from({ length: 101 }, (_, index) => index.toString(16).padStart(64, '0'));
    const overLimit = await api.handle({
      method: 'POST',
      path: '/api/media/batch',
      body: { scopeKey: SCOPE, action: 'approve', sha256s: tooMany },
    });
    expect(overLimit.status).toBe(400);
    const tooManyEnrich = Array.from({ length: 21 }, (_, index) => `f${index.toString(16).padStart(63, '0')}`);
    const overEnrich = await api.handle({
      method: 'POST',
      path: '/api/media/batch',
      body: { scopeKey: SCOPE, action: 'enrich', sha256s: tooManyEnrich },
    });
    expect(overEnrich.status).toBe(400);
    const missingRole = await api.handle({
      method: 'POST',
      path: '/api/media/batch',
      body: { scopeKey: SCOPE, action: 'set_role', sha256s: [promote.sha256] },
    });
    expect(missingRole.status).toBe(400);
    const missingScope = await api.handle({
      method: 'POST',
      path: '/api/media/batch',
      body: { action: 'approve', sha256s: [pending.sha256] },
    });
    expect(missingScope.status).toBe(400);
  });

  it('STUDIO-05: prune dryRun 预演、0/越界龄期 400、缺省 30 天', async () => {
    const { media, api } = setup();
    const expired = await putImage(media, png(30), { now: NOW - 40 * DAY });
    const recent = await putImage(media, png(31), { now: NOW - 20 * DAY });

    const zero = await api.handle({
      method: 'POST',
      path: '/api/media/prune',
      body: { ephemeralMaxAgeMs: 0 },
    });
    expect(zero.status).toBe(400);
    expect((zero.body as { error: string }).error).toContain('必须 ≥ 1 天');
    expect(media.get(expired.sha256)).toBeTruthy();

    const notInteger = await api.handle({
      method: 'POST',
      path: '/api/media/prune',
      body: { ephemeralMaxAgeMs: 1.5 },
    });
    expect(notInteger.status).toBe(400);
    const tooLong = await api.handle({
      method: 'POST',
      path: '/api/media/prune',
      body: { ephemeralMaxAgeMs: 366 * DAY },
    });
    expect(tooLong.status).toBe(400);
    const badDryRun = await api.handle({
      method: 'POST',
      path: '/api/media/prune',
      body: { dryRun: '1' },
    });
    expect(badDryRun.status).toBe(400);

    const dry = await api.handle({
      method: 'POST',
      path: '/api/media/prune',
      body: { dryRun: true },
    });
    expect(dry.status).toBe(200);
    const dryBody = dry.body as { deleted: number; bytes: number; dryRun: boolean };
    // 缺省龄期 30 天：只命中 40 天前那条
    expect(dryBody).toMatchObject({ deleted: 1, dryRun: true });
    expect(dryBody.bytes).toBeGreaterThan(0);
    expect(media.get(expired.sha256)).toBeTruthy();
    expect(media.get(recent.sha256)).toBeTruthy();

    const real = await api.handle({ method: 'POST', path: '/api/media/prune', body: {} });
    expect(real.status).toBe(200);
    const realBody = real.body as { deleted: number; bytes: number; dryRun: boolean };
    expect(realBody.deleted).toBe(dryBody.deleted);
    expect(realBody.bytes).toBe(dryBody.bytes);
    expect(realBody.dryRun).toBe(false);
    expect(media.get(expired.sha256)).toBeUndefined();
    expect(media.get(recent.sha256)).toBeTruthy();
  });

  it('STUDIO-05: prune/export/import 与 415/上传上限校验', async () => {
    const { media, api } = setup();
    const asset = await putImage(media, png(5), { now: NOW - 10 * DAY });
    // 导出必须限定作用域，或由操作者对"全库导出"显式确认（all=1）
    const unscoped = await api.handle({
      method: 'GET',
      path: '/api/media/export',
      query: { sha256: asset.sha256 },
    });
    expect(unscoped.status).toBe(400);

    for (const sha256 of ['', 'invalid', `${asset.sha256},invalid`]) {
      const badFilter = await api.handle({
        method: 'GET',
        path: '/api/media/export',
        query: { sha256, scopeKey: SCOPE },
      });
      expect(badFilter).toMatchObject({ status: 400, body: { error: 'invalid sha256 filter' } });
    }

    const badScope = await api.handle({
      method: 'GET',
      path: '/api/media/export',
      query: { scopeKey: '../../etc' },
    });
    expect(badScope.status).toBe(400);

    const exported = await api.handle({
      method: 'GET',
      path: '/api/media/export',
      query: { sha256: asset.sha256.toUpperCase(), scopeKey: SCOPE },
    });
    expect(exported.status).toBe(200);
    expect(exported.headers?.['Content-Type']).toContain('application/zip');
    expect(exported.body).toBeInstanceOf(Uint8Array);

    // 全库导出（未给 sha256 清单）必须带 confirmAll=1 二次确认（v2.1.10）。
    const exportAllUnconfirmed = await api.handle({
      method: 'GET',
      path: '/api/media/export',
      query: { all: '1' },
    });
    expect(exportAllUnconfirmed.status).toBe(400);
    const exportAll = await api.handle({
      method: 'GET',
      path: '/api/media/export',
      query: { all: '1', confirmAll: '1' },
    });
    expect(exportAll.status).toBe(200);

    const nonJson = await api.handle({
      method: 'POST',
      path: '/api/media/import',
      headers: { 'content-type': 'text/plain' },
      rawBody: new Uint8Array([1, 2, 3]),
    });
    expect(nonJson.status).toBe(415);
    const accepted = await api.handle({
      method: 'POST',
      path: '/api/media/import',
      headers: { 'content-type': 'application/zip' },
      rawBody: exported.body as Uint8Array,
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      imported: expect.any(Number),
      skipped: expect.any(Number),
      rejected: expect.any(Array),
      rejectedDetails: expect.any(Array),
    });
    const importSpec = MEDIA_ROUTES.find((route) => route.path === '/api/media/import')!;
    expect(importSpec.bodyLimit).toBe(64 * 1024 * 1024);
    expect(importSpec.streamUpload).toBe(true);

    const pruned = await api.handle({
      method: 'POST',
      path: '/api/media/prune',
      body: { ephemeralMaxAgeMs: DAY },
    });
    expect(pruned.status).toBe(200);
    expect((pruned.body as { deleted: number; bytes: number; dryRun: boolean }).deleted)
      .toBeGreaterThanOrEqual(1);
  });

  it('STUDIO-05: import 透传 rejectedDetails，单飞冲突返回 409', async () => {
    const { api } = setup();
    const goodBytes = png(40);
    const badBytes = png(41);
    const goodSha = sha256(goodBytes);
    const badSha = sha256(badBytes);
    const manifest = {
      version: 1,
      assets: [
        {
          sha256: goodSha, ext: 'png', mime: 'image/png', kind: 'image', bytes: goodBytes.byteLength,
          role: 'ephemeral', scopeKey: SCOPE, visibility: 'group_shared', reviewStatus: 'approved',
          moodTags: [], createdAt: NOW,
        },
        {
          sha256: badSha, ext: 'png', mime: 'image/png', kind: 'image', bytes: badBytes.byteLength,
          role: 'ephemeral', scopeKey: '../../etc', visibility: 'group_shared', reviewStatus: 'approved',
          moodTags: [], createdAt: NOW,
        },
      ],
    };
    const bundle = zipSync({
      [MEDIA_BUNDLE_MANIFEST]: strToU8(JSON.stringify(manifest)),
      [`blobs/${goodSha.slice(0, 2)}/${goodSha}.png`]: goodBytes,
      [`blobs/${badSha.slice(0, 2)}/${badSha}.png`]: badBytes,
    });
    const imported = await api.handle({
      method: 'POST',
      path: '/api/media/import',
      headers: { 'content-type': 'application/zip' },
      rawBody: bundle,
    });
    expect(imported.status).toBe(200);
    const importedBody = imported.body as {
      imported: number;
      skipped: number;
      rejected: string[];
      rejectedDetails: Array<{ name: string; reason: string }>;
    };
    expect(importedBody.imported).toBe(1);
    expect(importedBody.rejected).toEqual([badSha]);
    expect(importedBody.rejectedDetails).toEqual([{ name: badSha, reason: 'scopeKey 非法' }]);

    // 单飞锁：同一瞬间第二次导入 → 409（中文提示）
    const emptyBundle = zipSync({
      [MEDIA_BUNDLE_MANIFEST]: strToU8(JSON.stringify({ version: 1, assets: [] })),
    });
    const request = {
      method: 'POST' as const,
      path: '/api/media/import',
      headers: { 'content-type': 'application/zip' },
      rawBody: emptyBundle,
    };
    const first = api.handle(request);
    const second = api.handle(request);
    const results = await Promise.all([first, second]);
    expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
    const conflict = results.find((response) => response.status === 409)!;
    expect((conflict.body as { error: string }).error).toContain('已有导入任务在进行');
  });

  it('V220: backfill-embeddings 为存量图片补建向量且可重复调用', async () => {
    const embedder = vi.fn(async () => new Float32Array(8).fill(0.1));
    const { media, api } = setup({ embedder, dimension: 8 });
    await putImage(media, png(61), { caption: '橘猫表情包' });
    await putImage(media, png(62), { caption: '摸鱼表情包' });

    const first = await api.handle({ method: 'POST', path: '/api/media/backfill-embeddings', body: { limit: 10 } });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ scanned: 2, embedded: 2, skipped: 0 });

    const second = await api.handle({ method: 'POST', path: '/api/media/backfill-embeddings', body: { limit: 10 } });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ scanned: 0, embedded: 0, skipped: 0 });
    expect(embedder).toHaveBeenCalled();
  });
});
