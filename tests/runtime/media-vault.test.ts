import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from 'better-sqlite3';
import { strToU8, unzipSync, zipSync } from 'fflate';
import {
  MEDIA_BUNDLE_MANIFEST,
  type MediaVault,
  type MediaVaultOptions,
  type PrivacyViewer,
} from '../../src/contracts.ts';
import {
  createMediaVault,
  ensureMediaVectorIndex,
} from '../../src/runtime/media-vault.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { searchAtomsFts } from '../../src/ledger/indexes.ts';
import { openLedgerDb, seedAtom, tableExists, vectorBuffer } from '../ledger/ledger-test-utils.ts';

/**
 * MEDIA-01..04：内容寻址资产库、一次富化全局复用、隐私墙与 GC、导出/导入。
 */
const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const SCOPE = 'qq:group:100';
const OTHER_SCOPE = 'qq:group:200';

const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function png(tag = 0): Uint8Array {
  const bytes = new Uint8Array(PNG_HEADER.length + 1);
  bytes.set(PNG_HEADER);
  bytes[PNG_HEADER.length] = tag;
  return bytes;
}

function wav(tag = 0): Uint8Array {
  const bytes = new Uint8Array(17);
  bytes.set(strToU8('RIFF'), 0);
  bytes.set(strToU8('WAVE'), 8);
  bytes[16] = tag;
  return bytes;
}

function sha256(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function viewer(scopeKey = SCOPE): PrivacyViewer {
  return {
    scopeKey: scopeKey as PrivacyViewer['scopeKey'],
    network: 'qq',
    chatType: scopeKey.includes(':private:') ? 'private' : 'group',
    now: NOW,
  };
}

function listFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(dir);
  return out;
}

describe('MEDIA-01 内容寻址统一存储', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup(overrides: Partial<MediaVaultOptions> = {}): {
    db: Database;
    dataDir: string;
    vault: MediaVault;
  } {
    const db = openLedgerDb();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-media-'));
    cleanups.push(() => {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const vault = createMediaVault({ db, dataDir, now: () => NOW, dimension: 4, ...overrides });
    return { db, dataDir, vault };
  }

  it('MEDIA-01: blob 按 sha256 共享，元数据按 (sha256, scope_key) 隔离', async () => {
    const { db, dataDir, vault } = setup();
    const bytes = png(1);
    const digest = sha256(bytes);

    const first = await vault.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      role: 'ephemeral',
    });
    expect(first.sha256).toBe(digest);
    const blob = path.join(dataDir, 'media', 'blobs', digest.slice(0, 2), `${digest}.png`);
    expect(fs.existsSync(blob)).toBe(true);
    expect(vault.blobPath(digest, 'png')).toBe(blob);

    const second = await vault.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      scopeKey: OTHER_SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
    });
    expect(second.sha256).toBe(digest);
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM media_assets').get() as { c: number }).c,
    ).toBe(2);
    expect(
      db
        .prepare('SELECT scope_key FROM media_assets WHERE sha256 = ? ORDER BY scope_key')
        .all(digest) as Array<{ scope_key: string }>,
    ).toEqual([{ scope_key: SCOPE }, { scope_key: OTHER_SCOPE }]);
    expect(listFiles(path.join(dataDir, 'media', 'blobs'))).toHaveLength(1);
  });

  it('MEDIA-01: 同一图片在不同 scope 的 caption 独立，私聊描述不会进入群检索', async () => {
    const { db, vault } = setup();
    const bytes = png(101);
    const digest = sha256(bytes);
    const privateScope = 'qq:private:u1';
    await vault.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      scopeKey: privateScope as PrivacyViewer['scopeKey'],
      visibility: 'private',
      caption: 'zephyrix',
    });
    await vault.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      caption: 'marigold',
    });

    const rows = db
      .prepare('SELECT scope_key, caption FROM media_assets WHERE sha256 = ? ORDER BY scope_key')
      .all(digest) as Array<{ scope_key: string; caption: string }>;
    expect(rows).toEqual([
      { scope_key: SCOPE, caption: 'marigold' },
      { scope_key: privateScope, caption: 'zephyrix' },
    ]);

    const groupHits = vault.search({
      text: 'zephyrix',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      viewer: viewer(SCOPE),
    });
    expect(groupHits).toEqual([]);
    const privateHits = vault.search({
      text: 'zephyrix',
      scopeKey: privateScope as PrivacyViewer['scopeKey'],
      visibility: 'private',
      viewer: {
        scopeKey: privateScope as PrivacyViewer['scopeKey'],
        network: 'qq',
        chatType: 'private',
        uid: 'u1',
        now: NOW,
      },
    });
    expect(privateHits).toEqual([
      expect.objectContaining({ sha256: digest, scopeKey: privateScope }),
    ]);
  });

  it('MEDIA-01: media_assets 使用显式 seq 主键，fts_media/vec_media 统一映射 seq', async () => {
    const { db, vault } = setup();
    ensureMediaVectorIndex({ db, dimension: 4 });
    const bytes = png(16);
    const digest = sha256(bytes);
    await vault.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      caption: '主键映射',
    });

    const row = db.prepare('SELECT seq FROM media_assets WHERE sha256 = ?').get(digest) as {
      seq: number;
    };
    const implicitRowid = db
      .prepare('SELECT rowid FROM media_assets WHERE sha256 = ?')
      .pluck()
      .get(digest) as number;
    expect(row.seq).toBeGreaterThan(0);
    expect(Number(implicitRowid)).toBe(row.seq);
    const columns = db.prepare('PRAGMA table_info(media_assets)').all() as Array<{
      name: string;
      pk: number;
      notnull: number;
    }>;
    expect(columns.find((column) => column.name === 'seq')).toMatchObject({ pk: 1 });
    expect(columns.find((column) => column.name === 'sha256')).toMatchObject({ notnull: 1 });
    expect(
      db.prepare('SELECT rowid FROM fts_media WHERE rowid = ?').get(row.seq),
    ).toBeTruthy();

    db.prepare('INSERT INTO vec_media (rowid, embedding) VALUES (CAST(? AS INTEGER), ?)').run(
      row.seq,
      vectorBuffer([1, 0, 0, 0]),
    );
    expect(db.prepare('SELECT rowid FROM vec_media WHERE rowid = ?').get(row.seq)).toBeTruthy();
  });

  it('MEDIA-01: vec_media 建表/重建严格在事务外，事务内调用明确拒绝', () => {
    const db = openLedgerDb();
    cleanups.push(() => db.close());

    const status = ensureMediaVectorIndex({ db, dimension: 4 });
    expect(status.available).toBe(true);
    expect(status.created).toBe(true);
    expect(tableExists(db, 'vec_media')).toBe(true);
    const ddl = db
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'vec_media'")
      .pluck()
      .get() as string;
    expect(ddl).toContain('float[4]');

    expect(() => db.transaction(() => ensureMediaVectorIndex({ db, dimension: 8 }))()).toThrow(
      /transaction|事务/i,
    );
    expect(
      db.prepare("SELECT sql FROM sqlite_master WHERE name = 'vec_media'").pluck().get(),
    ).toContain('float[4]');
  });

  it('MEDIA-01: vecAvailable=false 时降级纯 fts_media，不创建 vec_media', () => {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const status = ensureMediaVectorIndex({ db, dimension: 4, vecAvailable: false });
    expect(status.available).toBe(false);
    expect(status.reason).toBeTruthy();
    expect(tableExists(db, 'vec_media')).toBe(false);
    expect(tableExists(db, 'fts_media')).toBe(true);
  });
});

describe('MEDIA-02 一次富化全局复用', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup(overrides: Partial<MediaVaultOptions> = {}): {
    db: Database;
    dataDir: string;
    vault: MediaVault;
  } {
    const db = openLedgerDb();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-media-enrich-'));
    cleanups.push(() => {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const vault = createMediaVault({ db, dataDir, now: () => NOW, dimension: 4, ...overrides });
    return { db, dataDir, vault };
  }

  it('MEDIA-02: Vision 一次产出 caption/mood/ocr，真实写入 atoms.enriched_text 并刷新 fts_atoms', async () => {
    const vision = vi.fn(async () => ({
      caption: '一杯拿铁',
      moodTags: ['温暖', '咖啡'],
      ocrText: 'LATTE 12',
    }));
    const { db, vault } = setup({ enrichers: { vision } });
    const bytes = png(2);
    const digest = sha256(bytes);
    const seq = seedAtom(db, {
      id: 'atom-media',
      content: '用户发来一张图',
      mediaSha256: digest,
    });
    await vault.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      role: 'ephemeral',
      sourceAtomId: 'atom-media',
    });

    const outcome = await vault.enrich({ sha256: digest, kind: 'vision' });
    expect(outcome.cached).toBe(false);
    expect(vision).toHaveBeenCalledTimes(1);
    const asset = vault.get(digest)!;
    expect(asset.caption).toBe('一杯拿铁');
    expect(asset.ocrText).toBe('LATTE 12');
    expect(asset.moodTags).toEqual(expect.arrayContaining(['温暖', '咖啡']));

    const atom = db.prepare('SELECT enriched_text FROM atoms WHERE id = ?').get('atom-media') as {
      enriched_text: string;
    };
    expect(atom.enriched_text).toContain('一杯拿铁');
    expect(atom.enriched_text).toContain('LATTE 12');
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM fts_atoms WHERE rowid = ?').get(seq) as { c: number }).c,
    ).toBe(1);
    expect(searchAtomsFts(db, '拿铁').map((hit: { seq: number }) => hit.seq)).toContain(seq);
  });

  it('drops late results from a non-cooperative enricher after cancellation', async () => {
    const deferred = Promise.withResolvers<{ caption: string; ocrText: string }>();
    const vision = vi.fn(() => deferred.promise);
    const { db, vault } = setup({ enrichers: { vision } });
    const data = png(89);
    const digest = sha256(data);
    seedAtom(db, { id: 'atom-cancel', content: '图片', mediaSha256: digest });
    await vault.put({ data, ext: 'png', scopeKey: SCOPE as PrivacyViewer['scopeKey'], visibility: 'group_shared', sourceAtomId: 'atom-cancel' });
    const controller = new AbortController();
    const reason = new Error('caller cancelled');
    const result = vault.enrich({ sha256: digest, kind: 'vision', signal: controller.signal });
    expect(vision).toHaveBeenCalledWith(expect.objectContaining({ signal: controller.signal }));
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
    deferred.resolve({ caption: 'late caption', ocrText: 'lateocr' });
    await deferred.promise;

    expect(vault.get(digest)?.enrichedText).toBeUndefined();
    expect(db.prepare('SELECT enriched_text FROM atoms WHERE id = ?').get('atom-cancel')).toEqual({ enriched_text: null });
    expect(searchAtomsFts(db, 'lateocr')).toEqual([]);
  });

  it('defers atom writes for both fresh and cached inbound enrichment', async () => {
    const vision = vi.fn(async () => ({ caption: 'fresh caption', ocrText: 'heldocr' }));
    const { db, vault } = setup({ enrichers: { vision } });
    const data = png(90);
    const digest = sha256(data);
    seedAtom(db, { id: 'atom-fresh', content: '图片', mediaSha256: digest });
    seedAtom(db, { id: 'atom-cached', content: '另一张图片', mediaSha256: digest });
    await vault.put({ data, ext: 'png', scopeKey: SCOPE as PrivacyViewer['scopeKey'], visibility: 'group_shared', sourceAtomId: 'atom-fresh' });

    for (const [atomId, cached] of [['atom-fresh', false], ['atom-cached', true]] as const) {
      const result = await vault.enrich({ sha256: digest, kind: 'vision', atomId, backfillAtoms: false });
      expect(result.cached).toBe(cached);
      expect(result.asset.enrichedText).toContain('heldocr');
      expect(db.prepare('SELECT enriched_text FROM atoms WHERE id = ?').get(atomId)).toEqual({ enriched_text: null });
    }
    expect(vision).toHaveBeenCalledTimes(1);
    expect(searchAtomsFts(db, 'heldocr')).toEqual([]);
  });

  it('MEDIA-02: ASR 自动转写并进入媒体检索', async () => {
    const asr = vi.fn(async () => ({ transcript: '明天下午三点开会' }));
    const { db, vault } = setup({ enrichers: { asr } });
    const bytes = wav(1);
    const digest = sha256(bytes);
    seedAtom(db, { id: 'atom-voice', content: '用户发来语音', mediaSha256: digest });
    await vault.put({
      data: bytes,
      mime: 'audio/wav',
      ext: 'wav',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      role: 'ephemeral',
      sourceAtomId: 'atom-voice',
    });

    const outcome = await vault.enrich({ sha256: digest, kind: 'asr' });
    expect(outcome.cached).toBe(false);
    expect(asr).toHaveBeenCalledTimes(1);
    expect(vault.get(digest)?.transcript).toBe('明天下午三点开会');
    expect(vault.search({ text: '开会', scopeKey: SCOPE as PrivacyViewer['scopeKey'], visibility: 'group_shared', viewer: viewer() }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ sha256: digest })]));
  });

  it('MEDIA-02: 同 sha256 二次富化 0-token 复用，不重复调用模型', async () => {
    const vision = vi.fn(async () => ({ caption: '缓存命中', moodTags: ['缓存'] }));
    const { db, vault } = setup({ enrichers: { vision } });
    const bytes = png(3);
    const digest = sha256(bytes);
    await vault.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
    });

    const first = await vault.enrich({ sha256: digest, kind: 'vision' });
    const second = await vault.enrich({ sha256: digest, kind: 'vision' });
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.tokens).toBe(0);
    expect(vision).toHaveBeenCalledTimes(1);
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM media_assets').get() as { c: number }).c,
    ).toBe(1);
  });

  it('MEDIA-02: 缓存命中仍向新 atomId/atomSeq 回填 enriched_text 与 fts_atoms', async () => {
    const vision = vi.fn(async () => ({
      caption: '缓存描述',
      moodTags: ['缓存情绪'],
      ocrText: 'CACHE-OCR',
    }));
    const { db, vault } = setup({ enrichers: { vision } });
    const bytes = png(17);
    const digest = sha256(bytes);
    await vault.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
    });
    await vault.enrich({ sha256: digest, kind: 'vision' });

    const seqById = seedAtom(db, { id: 'atom-new-a', content: '新消息 A' });
    const seqBySeq = seedAtom(db, { id: 'atom-new-b', content: '新消息 B' });
    const byId = await vault.enrich({ sha256: digest, kind: 'vision', atomId: 'atom-new-a' });
    const bySeq = await vault.enrich({ sha256: digest, kind: 'vision', atomSeq: seqBySeq });
    expect(byId.cached).toBe(true);
    expect(bySeq.cached).toBe(true);
    expect(byId.tokens).toBe(0);
    expect(bySeq.tokens).toBe(0);
    expect(vision).toHaveBeenCalledTimes(1);

    for (const [id, seq] of [
      ['atom-new-a', seqById],
      ['atom-new-b', seqBySeq],
    ] as const) {
      const atom = db.prepare('SELECT enriched_text FROM atoms WHERE id = ?').get(id) as {
        enriched_text: string;
      };
      expect(atom.enriched_text).toContain('缓存描述');
      expect(atom.enriched_text).toContain('缓存情绪');
      expect(
        (db.prepare('SELECT COUNT(*) AS c FROM fts_atoms WHERE rowid = ?').get(seq) as { c: number }).c,
      ).toBe(1);
      expect(searchAtomsFts(db, '缓存描述').map((hit) => hit.seq)).toContain(seq);
    }
  });

  it('MEDIA-02: 富化后的媒体可被本群隐私范围内的语义检索命中', async () => {
    const { db, vault } = setup({
      enrichers: { vision: async () => ({ caption: '冰美式咖啡', moodTags: ['清爽'] }) },
    });
    const bytes = png(4);
    const digest = sha256(bytes);
    await vault.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
    });
    await vault.enrich({ sha256: digest, kind: 'vision' });

    expect(
      vault.search({
        text: '冰美式',
        scopeKey: SCOPE as PrivacyViewer['scopeKey'],
        visibility: 'group_shared',
        viewer: viewer(),
      }),
    ).toEqual(expect.arrayContaining([expect.objectContaining({ sha256: digest })]));
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM fts_media').get() as { c: number }).c,
    ).toBeGreaterThan(0);
  });
});

describe('MEDIA-03 媒体隐私墙与 GC', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup(overrides: Partial<MediaVaultOptions> = {}): {
    db: Database;
    dataDir: string;
    vault: MediaVault;
  } {
    const db = openLedgerDb();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-media-gc-'));
    cleanups.push(() => {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const vault = createMediaVault({ db, dataDir, now: () => NOW, dimension: 4, ...overrides });
    return { db, dataDir, vault };
  }

  it('MEDIA-03: ephemeral 永不跨群发；仅 meme + approved 可作表情包', async () => {
    const { vault } = setup();
    const ephemeral = await vault.put({
      data: png(5),
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      role: 'ephemeral',
    });
    vault.review(ephemeral.sha256, 'approved');
    expect(vault.canSendAsMeme(ephemeral.sha256, viewer(OTHER_SCOPE))).toBe(false);

    const meme = await vault.put({
      data: png(6),
      mime: 'image/png',
      ext: 'png',
      scopeKey: 'global' as PrivacyViewer['scopeKey'],
      visibility: 'public',
      role: 'meme',
    });
    expect(vault.canSendAsMeme(meme.sha256, viewer(OTHER_SCOPE))).toBe(false);
    vault.review(meme.sha256, 'approved');
    expect(vault.canSendAsMeme(meme.sha256, viewer(OTHER_SCOPE))).toBe(true);

    const found = vault.searchMemes({
      scopeKey: OTHER_SCOPE as PrivacyViewer['scopeKey'],
      viewer: viewer(OTHER_SCOPE),
    });
    expect(found.map((asset) => asset.sha256)).toContain(meme.sha256);
    expect(found.map((asset) => asset.sha256)).not.toContain(ephemeral.sha256);
  });

  it('MEDIA-03: 私聊 ephemeral 提升为 meme 后必须重新审核，未审核前他群 send_meme 搜不到', async () => {
    const { vault } = setup();
    const privateScope = 'qq:private:u9';
    const secret = await vault.put({
      data: png(21),
      mime: 'image/png',
      ext: 'png',
      scopeKey: privateScope as PrivacyViewer['scopeKey'],
      visibility: 'private',
      role: 'ephemeral',
    });
    // put() 对非 meme 角色默认 approved：这正是"一步变全局表情包"的攻击面
    expect(vault.get(secret.sha256)?.reviewStatus).toBe('approved');

    const promoted = vault.setRole(secret.sha256, 'meme');
    expect(promoted.role).toBe('meme');
    expect(promoted.reviewStatus).toBe('pending');

    // 未重新审核：任何群都搜不到、也发不出
    const other = viewer(OTHER_SCOPE);
    expect(vault.searchMemes({ scopeKey: OTHER_SCOPE as PrivacyViewer['scopeKey'], viewer: other }))
      .not.toContainEqual(expect.objectContaining({ sha256: secret.sha256 }));
    expect(vault.searchMemes({ scopeKey: privateScope as PrivacyViewer['scopeKey'], viewer: viewer(privateScope) }))
      .not.toContainEqual(expect.objectContaining({ sha256: secret.sha256 }));
    expect(vault.canSendAsMeme(secret.sha256, other)).toBe(false);

    // 重新审核后仍受作用域约束：私聊 meme 不得跨群下发
    vault.review(secret.sha256, 'approved');
    expect(vault.searchMemes({ scopeKey: OTHER_SCOPE as PrivacyViewer['scopeKey'], viewer: other }))
      .not.toContainEqual(expect.objectContaining({ sha256: secret.sha256 }));
    expect(vault.searchMemes({ scopeKey: privateScope as PrivacyViewer['scopeKey'], viewer: viewer(privateScope) }))
      .toContainEqual(expect.objectContaining({ sha256: secret.sha256 }));
  });

  it('MEDIA-04: 导入清单不可伪造审核态与 scopeKey（meme 落 pending、非法 scope 被拒）', async () => {
    const { vault } = setup();
    const okBytes = png(31);
    const badScopeBytes = png(32);
    const okSha = sha256(okBytes);
    const badScopeSha = sha256(badScopeBytes);
    const manifest = {
      version: 1,
      assets: [
        {
          sha256: okSha, ext: 'png', mime: 'image/png', kind: 'image', bytes: okBytes.byteLength,
          role: 'meme', scopeKey: 'global', visibility: 'public', reviewStatus: 'approved',
          moodTags: [], createdAt: NOW,
        },
        {
          sha256: badScopeSha, ext: 'png', mime: 'image/png', kind: 'image', bytes: badScopeBytes.byteLength,
          role: 'ephemeral', scopeKey: '../../etc', visibility: 'public', reviewStatus: 'approved',
          moodTags: [], createdAt: NOW,
        },
      ],
    };
    const bundle = zipSync({
      [MEDIA_BUNDLE_MANIFEST]: strToU8(JSON.stringify(manifest)),
      [`blobs/${okSha.slice(0, 2)}/${okSha}.png`]: okBytes,
      [`blobs/${badScopeSha.slice(0, 2)}/${badScopeSha}.png`]: badScopeBytes,
    });

    expect((await vault.importBundle(bundle)).imported).toBe(0);
    const result = await vault.importBundle(bundle, { confirmPublic: true });
    expect(result.imported).toBe(1);
    expect(result.rejected).toContain(badScopeSha);
    expect(vault.get(okSha)?.reviewStatus).toBe('pending');
    // global 是合法全局库作用域，审核后可在任意群命中
    vault.review(okSha, 'approved');
    expect(
      vault.searchMemes({ scopeKey: OTHER_SCOPE as PrivacyViewer['scopeKey'], viewer: viewer(OTHER_SCOPE) })
        .map((asset) => asset.sha256),
    ).toContain(okSha);
  });

  it('MEDIA-04: 导入拒绝含 CRLF 或非法字符的 mime 头', async () => {
    const { vault } = setup();
    const bytes = png(33);
    const digest = sha256(bytes);
    const bundle = zipSync({
      [MEDIA_BUNDLE_MANIFEST]: strToU8(JSON.stringify({
        version: 1,
        assets: [{
          sha256: digest,
          ext: 'png',
          mime: 'image/png\r\nX-Injected: 1',
          kind: 'image',
          bytes: bytes.byteLength,
          role: 'ephemeral',
          scopeKey: SCOPE,
          visibility: 'group_shared',
          reviewStatus: 'approved',
          moodTags: [],
          createdAt: NOW,
        }],
      })),
      [`blobs/${digest.slice(0, 2)}/${digest}.png`]: bytes,
    });

    const result = await vault.importBundle(bundle);
    expect(result.imported).toBe(0);
    expect(result.rejectedDetails).toEqual([{ name: digest, reason: 'mime 非法' }]);
    expect(vault.get(digest)).toBeUndefined();
  });

  it('MEDIA-04: 导出可按作用域过滤，非法 scopeKey 直接拒绝', async () => {
    const { vault } = setup();
    const mine = await vault.put({
      data: png(41), mime: 'image/png', ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'], visibility: 'group_shared',
    });
    const other = await vault.put({
      data: png(42), mime: 'image/png', ext: 'png',
      scopeKey: OTHER_SCOPE as PrivacyViewer['scopeKey'], visibility: 'group_shared',
    });

    const scoped = unzipSync(await vault.exportBundle(undefined, { scopeKey: SCOPE as PrivacyViewer['scopeKey'] }));
    const scopedManifest = JSON.parse(new TextDecoder().decode(scoped[MEDIA_BUNDLE_MANIFEST]!)) as {
      assets: Array<{ sha256: string }>;
    };
    expect(scopedManifest.assets.map((asset) => asset.sha256)).toEqual([mine.sha256]);
    expect(scopedManifest.assets.map((asset) => asset.sha256)).not.toContain(other.sha256);

    await expect(
      vault.exportBundle(undefined, { scopeKey: '../../etc/passwd' as PrivacyViewer['scopeKey'] }),
    ).rejects.toThrow(/scopeKey/);
  });

  it('MEDIA-04: global 作用域可搜索/导出，缺失 blob 仅跳过并告警', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { dataDir, vault } = setup();
      const global = await vault.put({
        data: png(43),
        mime: 'image/png',
        ext: 'png',
        scopeKey: 'global' as PrivacyViewer['scopeKey'],
        visibility: 'public',
        caption: '全局素材',
      });
      const broken = await vault.put({
        data: png(44),
        mime: 'image/png',
        ext: 'png',
        scopeKey: SCOPE as PrivacyViewer['scopeKey'],
        visibility: 'group_shared',
        caption: '缺失文件',
      });
      expect(
        vault.search({
          text: '全局素材',
          scopeKey: OTHER_SCOPE as PrivacyViewer['scopeKey'],
          visibility: 'group_shared',
          viewer: viewer(OTHER_SCOPE),
        }).map((asset) => asset.sha256),
      ).toContain(global.sha256);

      fs.rmSync(
        path.join(dataDir, 'media', 'blobs', broken.sha256.slice(0, 2), `${broken.sha256}.png`),
      );
      const bundle = unzipSync(
        await vault.exportBundle(undefined, { scopeKey: 'global' as PrivacyViewer['scopeKey'] }),
      );
      const manifest = JSON.parse(new TextDecoder().decode(bundle[MEDIA_BUNDLE_MANIFEST]!)) as {
        assets: Array<{ sha256: string }>;
      };
      expect(manifest.assets.map((asset) => asset.sha256)).toEqual([global.sha256]);

      const all = unzipSync(await vault.exportBundle());
      const allManifest = JSON.parse(new TextDecoder().decode(all[MEDIA_BUNDLE_MANIFEST]!)) as {
        assets: Array<{ sha256: string }>;
      };
      expect(allManifest.assets.map((asset) => asset.sha256)).toContain(global.sha256);
      expect(allManifest.assets.map((asset) => asset.sha256)).not.toContain(broken.sha256);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('MEDIA-04: prune 先删元数据，仅当无其它 scope 引用时才删除共享 blob', async () => {
    const { db, dataDir, vault } = setup();
    const bytes = png(45);
    const digest = sha256(bytes);
    await vault.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      now: NOW - 40 * DAY,
    });
    await vault.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      scopeKey: 'qq:private:u1' as PrivacyViewer['scopeKey'],
      visibility: 'private',
      now: NOW - 10 * DAY,
    });
    const blob = path.join(dataDir, 'media', 'blobs', digest.slice(0, 2), `${digest}.png`);

    const pruned = await vault.prune({ now: NOW, ephemeralMaxAgeMs: 30 * DAY });
    expect(pruned.deleted).toBe(1);
    expect(pruned.bytes).toBe(0);
    expect(fs.existsSync(blob)).toBe(true);
    expect(
      db
        .prepare('SELECT scope_key FROM media_assets WHERE sha256 = ?')
        .all(digest) as Array<{ scope_key: string }>,
    ).toEqual([{ scope_key: 'qq:private:u1' }]);
  });

  it('MEDIA-03: ephemeral 严格绑定原 scope/visibility，他群检索不可见', async () => {
    const { vault } = setup();
    const bytes = png(7);
    const digest = sha256(bytes);
    await vault.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      role: 'ephemeral',
      caption: '本群专属图片',
    });

    const own = vault.search({
      text: '专属',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      viewer: viewer(),
    });
    const other = vault.search({
      text: '专属',
      scopeKey: OTHER_SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      viewer: viewer(OTHER_SCOPE),
    });
    expect(own.map((asset) => asset.sha256)).toContain(digest);
    expect(other.map((asset) => asset.sha256)).not.toContain(digest);
  });

  it('MEDIA-03: prune 只删超期冷 ephemeral，meme 与 pinned 永久免清理', async () => {
    const { db, dataDir, vault } = setup();
    const old = await vault.put({
      data: png(8),
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      role: 'ephemeral',
      now: NOW - 10 * DAY,
    });
    const fresh = await vault.put({
      data: png(9),
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      role: 'ephemeral',
      now: NOW,
    });
    const meme = await vault.put({
      data: png(10),
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      role: 'meme',
      now: NOW - 30 * DAY,
    });
    vault.review(meme.sha256, 'approved');
    const pinned = await vault.put({
      data: png(11),
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      role: 'pinned',
      now: NOW - 30 * DAY,
    });

    const oldRowId = db
      .prepare('SELECT rowid FROM media_assets WHERE sha256 = ?')
      .pluck()
      .get(old.sha256) as number;
    const pruned = await vault.prune({ now: NOW, ephemeralMaxAgeMs: DAY });
    expect(pruned.deleted).toBe(1);
    expect(pruned.bytes).toBe(old.bytes);
    expect(pruned.bytes).toBeGreaterThan(0);
    expect(pruned.dryRun).toBe(false);
    expect(vault.get(old.sha256)).toBeUndefined();
    expect(fs.existsSync(vault.blobPath(old.sha256, 'png'))).toBe(false);
    expect(vault.get(fresh.sha256)).toBeTruthy();
    expect(vault.get(meme.sha256)).toBeTruthy();
    expect(vault.get(pinned.sha256)).toBeTruthy();
    expect(fs.existsSync(vault.blobPath(meme.sha256, 'png'))).toBe(true);
    expect(fs.existsSync(vault.blobPath(pinned.sha256, 'png'))).toBe(true);
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM media_assets').get() as { c: number }).c,
    ).toBe(3);
    expect(listFiles(path.join(dataDir, 'media', 'blobs'))).toHaveLength(3);
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM fts_media WHERE rowid = ?').get(Number(oldRowId)) as {
        c: number;
      }).c,
    ).toBe(0);
  });
  it('MEDIA-03: prune dryRun 只统计不删除，bytes 与真实清理一致', async () => {
    const { db, dataDir, vault } = setup();
    const old = await vault.put({
      data: png(51),
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      role: 'ephemeral',
      now: NOW - 10 * DAY,
    });
    const keep = await vault.put({
      data: png(52),
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      role: 'ephemeral',
      now: NOW - DAY / 2,
    });

    const dry = await vault.prune({ now: NOW, ephemeralMaxAgeMs: DAY, dryRun: true });
    expect(dry).toEqual({ deleted: 1, bytes: old.bytes, dryRun: true });
    expect(dry.bytes).toBeGreaterThan(0);
    // 预演绝不删文件/删行
    expect(vault.get(old.sha256)).toBeTruthy();
    expect(fs.existsSync(vault.blobPath(old.sha256, 'png'))).toBe(true);
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM media_assets').get() as { c: number }).c,
    ).toBe(2);

    const real = await vault.prune({ now: NOW, ephemeralMaxAgeMs: DAY });
    expect(real.deleted).toBe(dry.deleted);
    expect(real.bytes).toBe(dry.bytes);
    expect(real.dryRun).toBe(false);
    expect(vault.get(old.sha256)).toBeUndefined();
    expect(fs.existsSync(vault.blobPath(old.sha256, 'png'))).toBe(false);
    expect(vault.get(keep.sha256)).toBeTruthy();
    expect(listFiles(path.join(dataDir, 'media', 'blobs'))).toHaveLength(1);
  });

  it('MEDIA-03: prune 缺省龄期为 14 天，只清理超期冷 ephemeral', async () => {
    const { vault } = setup();
    const expired = await vault.put({
      data: png(53),
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      role: 'ephemeral',
      now: NOW - 15 * DAY,
    });
    const fresh = await vault.put({
      data: png(54),
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      role: 'ephemeral',
      now: NOW - 13 * DAY,
    });
    const outcome = await vault.prune({ now: NOW });
    expect(outcome.deleted).toBe(1);
    expect(vault.get(expired.sha256)).toBeUndefined();
    expect(vault.get(fresh.sha256)).toBeTruthy();
  });

  it('MEDIA-03: touch 刷新 lastAccessAt，未知 sha 静默忽略', async () => {
    const { db, vault } = setup();
    const asset = await vault.put({
      data: png(55),
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      role: 'ephemeral',
      now: NOW - 5 * DAY,
    });
    expect(asset.lastAccessAt).toBeUndefined();

    vault.touch(asset.sha256, NOW);
    expect(vault.get(asset.sha256)?.lastAccessAt).toBe(NOW);
    expect(
      db.prepare('SELECT last_access_at FROM media_assets WHERE sha256 = ?').pluck().get(asset.sha256),
    ).toBe(NOW);

    // 不传 at 时退回 now()（本测试固定为 NOW）
    vault.touch(asset.sha256);
    expect(vault.get(asset.sha256)?.lastAccessAt).toBe(NOW);

    expect(() => vault.touch('f'.repeat(64))).not.toThrow();
    expect(() => vault.touch('not-a-sha')).not.toThrow();
  });

  it('MEDIA-01/02: update 同事务更新元数据并重建 fts_media（新标签可搜、旧标签失效）', async () => {
    const { vault } = setup();
    const bytes = png(56);
    const digest = sha256(bytes);
    await vault.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      caption: 'oldcaption',
      ocrText: 'OLD-OCR',
      moodTags: ['oldtag'],
    });
    const search = (needle: string): string[] =>
      vault
        .search({
          text: needle,
          scopeKey: SCOPE as PrivacyViewer['scopeKey'],
          visibility: 'group_shared',
          viewer: viewer(),
        })
        .map((asset) => asset.sha256);
    expect(search('oldcaption')).toContain(digest);
    expect(search('oldtag')).toContain(digest);

    const updated = vault.update(digest, {
      caption: 'newcaption',
      moodTags: [' newtag ', 'newtag', '', '  ', 'second'],
    });
    expect(updated.caption).toBe('newcaption');
    expect(updated.moodTags).toEqual(['newtag', 'second']);
    // 未出现在 patch 里的字段保持原值
    expect(updated.ocrText).toBe('OLD-OCR');
    expect(search('newtag')).toContain(digest);
    expect(search('newcaption')).toContain(digest);
    expect(search('oldtag')).not.toContain(digest);
    expect(search('oldcaption')).not.toContain(digest);

    // moodTags 去重后最多 12 个
    const capped = vault.update(digest, {
      moodTags: Array.from({ length: 15 }, (_, index) => ` tag-${index} `),
    });
    expect(capped.moodTags).toHaveLength(12);
    expect(capped.moodTags[0]).toBe('tag-0');

    const ocrOnly = vault.update(digest, { ocrText: 'NEW-OCR' });
    expect(ocrOnly.caption).toBe('newcaption');
    expect(ocrOnly.moodTags).toHaveLength(12);
    expect(ocrOnly.ocrText).toBe('NEW-OCR');
  });

  it('MEDIA-03: prune 在 vecAvailable=true 时同步删除 vec_media 行', async () => {
    const { db, vault } = setup({ vecAvailable: true });
    ensureMediaVectorIndex({ db, dimension: 4 });
    const old = await vault.put({
      data: png(18),
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      role: 'ephemeral',
      now: NOW - 10 * DAY,
    });
    const row = db.prepare('SELECT seq FROM media_assets WHERE sha256 = ?').get(old.sha256) as {
      seq: number;
    };
    db.prepare('INSERT INTO vec_media (rowid, embedding) VALUES (CAST(? AS INTEGER), ?)').run(
      row.seq,
      vectorBuffer([1, 0, 0, 0]),
    );
    expect(db.prepare('SELECT rowid FROM vec_media WHERE rowid = ?').get(row.seq)).toBeTruthy();

    const pruned = await vault.prune({ now: NOW, ephemeralMaxAgeMs: DAY });
    expect(pruned.deleted).toBe(1);
    expect(vault.get(old.sha256)).toBeUndefined();
    expect(db.prepare('SELECT rowid FROM vec_media WHERE rowid = ?').get(row.seq)).toBeUndefined();
  });
});

describe('MEDIA-04 导出与导入', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup(overrides: Partial<MediaVaultOptions> = {}): {
    db: Database;
    dataDir: string;
    vault: MediaVault;
  } {
    const db = openLedgerDb();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-media-bundle-'));
    cleanups.push(() => {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const vault = createMediaVault({ db, dataDir, now: () => NOW, dimension: 4, ...overrides });
    return { db, dataDir, vault };
  }

  it('MEDIA-04: export/import 往返保真，包内不含 host-sync / host-cloud', async () => {
    const first = setup();
    const image = await first.vault.put({
      data: png(12),
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      role: 'ephemeral',
      caption: '拿铁图片',
    });
    const meme = await first.vault.put({
      data: png(13),
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      role: 'meme',
      caption: '表情包',
    });
    first.vault.review(meme.sha256, 'approved');

    const bundle = await first.vault.exportBundle();
    const entries = Object.keys(unzipSync(bundle));
    expect(entries).toContain(MEDIA_BUNDLE_MANIFEST);
    expect(entries.some((name) => name.startsWith('host-sync'))).toBe(false);
    expect(entries.some((name) => name.startsWith('host-cloud'))).toBe(false);

    const second = setup();
    const result = await second.vault.importBundle(bundle);
    expect(result.imported).toBe(2);
    expect(result.rejected).toEqual([]);
    expect(second.vault.get(image.sha256)?.caption).toBe('拿铁图片');
    // 导入清单里的 reviewStatus 不再被信任：meme 一律重新审核
    expect(second.vault.get(meme.sha256)?.reviewStatus).toBe('pending');
    expect(fs.existsSync(second.vault.blobPath(image.sha256, 'png'))).toBe(true);
    expect(fs.existsSync(second.vault.blobPath(meme.sha256, 'png'))).toBe(true);
    expect(
      (second.db.prepare('SELECT COUNT(*) AS c FROM media_assets').get() as { c: number }).c,
    ).toBe(2);
  });

  it('checks file data and visibility before storing imported assets', async () => {
    const first = setup();
    const valid = await first.vault.put({
      data: png(80), ext: 'png', mime: 'image/png', scopeKey: SCOPE, visibility: 'group_shared',
    });
    const badFormat = await first.vault.put({
      data: strToU8('plain text'), ext: 'png', mime: 'image/png', scopeKey: SCOPE, visibility: 'group_shared',
    });
    await expect(first.vault.put({ data: png(81), ext: 'png', mime: 'image/png',
      scopeKey: 'qq:private:user', visibility: 'group_shared' })).rejects.toThrow(/可见性/);
    const badVisibility = await first.vault.put({
      data: png(81), ext: 'png', mime: 'image/png', scopeKey: 'qq:private:user', visibility: 'private',
    });
    // Simulate a malformed external archive without asking the writer to grant this scope.
    first.db.prepare("UPDATE media_assets SET visibility='group_shared' WHERE sha256=?").run(badVisibility.sha256);
    const second = setup();
    const result = await second.vault.importBundle(await first.vault.exportBundle());
    expect(result.imported).toBe(1);
    expect(result.rejectedDetails?.map(({ reason }) => reason)).toEqual(expect.arrayContaining([
      '文件内容与声明的格式不匹配', 'visibility 与 scopeKey 不匹配',
    ]));
    expect(second.vault.get(valid.sha256)).toBeDefined();
    expect(second.vault.get(badFormat.sha256)).toBeUndefined();
    expect(second.vault.get(badVisibility.sha256)).toBeUndefined();
    expect(fs.existsSync(second.vault.blobPath(badFormat.sha256, 'png'))).toBe(false);
  });

  it('retains normal stored ZIP entries while enforcing the individual blob limit', async () => {
    const first = setup();
    const image = await first.vault.put({
      data: png(82), ext: 'png', mime: 'image/png', scopeKey: SCOPE, visibility: 'group_shared',
    });
    const stored = zipSync(unzipSync(await first.vault.exportBundle()), { level: 0 });
    const receiver = setup();
    expect(await receiver.vault.importBundle(stored)).toMatchObject({ imported: 1, rejected: [] });
    const limited = setup({ maxBlobBytes: image.bytes - 1 });
    expect(await limited.vault.importBundle(stored)).toMatchObject({ imported: 0, rejectedDetails: [
      { reason: expect.stringContaining('单个媒体超过') },
    ] });
  });

  it('MEDIA-04: import 拒绝路径穿越、非法扩展名、sha 校验失败与 host-sync/host-cloud', async () => {
    const { dataDir, vault } = setup();
    const validBytes = png(14);
    const validSha = sha256(validBytes);
    const wrongSha = 'f'.repeat(64);
    const manifest = {
      version: 1,
      assets: [
        {
          sha256: validSha,
          ext: 'png',
          mime: 'image/png',
          kind: 'image',
          bytes: validBytes.length,
          role: 'ephemeral',
          scopeKey: SCOPE,
          visibility: 'group_shared',
          reviewStatus: 'pending',
          moodTags: [],
          createdAt: NOW,
        },
        {
          sha256: wrongSha,
          ext: 'png',
          mime: 'image/png',
          kind: 'image',
          bytes: 3,
          role: 'ephemeral',
          scopeKey: SCOPE,
          visibility: 'group_shared',
          reviewStatus: 'pending',
          moodTags: [],
          createdAt: NOW,
        },
      ],
    };
    const bundle = zipSync({
      [MEDIA_BUNDLE_MANIFEST]: strToU8(JSON.stringify(manifest)),
      [`blobs/${validSha.slice(0, 2)}/${validSha}.png`]: validBytes,
      [`blobs/${wrongSha.slice(0, 2)}/${wrongSha}.png`]: new Uint8Array([1, 2, 3]),
      '../evil.png': validBytes,
      'blobs/aa/deadbeef.exe': validBytes,
      'host-sync/payload.json': strToU8('{}'),
      'host-cloud/config.json': strToU8('{}'),
    });

    const result = await vault.importBundle(bundle);
    expect(result.imported).toBe(1);
    expect(result.rejected.length).toBeGreaterThanOrEqual(4);
    expect(result.rejected.some((name) => name.includes('host-sync'))).toBe(true);
    expect(result.rejected.some((name) => name.includes('host-cloud'))).toBe(true);
    expect(result.rejected.some((name) => name.includes('evil.png'))).toBe(true);
    expect(result.rejected.some((name) => name.endsWith('.exe'))).toBe(true);
    // rejected 与 rejectedDetails 一一对应，原因可读
    expect(result.rejectedDetails).toHaveLength(result.rejected.length);
    expect(result.rejectedDetails!.map((detail) => detail.name)).toEqual(result.rejected);
    expect(result.rejectedDetails!.find((detail) => detail.name.includes('evil.png'))?.reason).toBe('路径穿越');
    expect(result.rejectedDetails!.find((detail) => detail.name.endsWith('.exe'))?.reason).toBe('非法扩展名');
    expect(result.rejectedDetails!.find((detail) => detail.name === `blobs/${wrongSha.slice(0, 2)}/${wrongSha}.png`)?.reason)
      .toBe('sha 不匹配');

    // 路径穿越不得逃逸 dataDir；host-sync/host-cloud 不得落盘。
    expect(fs.existsSync(path.join(dataDir, 'media', 'evil.png'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'evil.png'))).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(dataDir), 'evil.png'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'host-sync'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'host-cloud'))).toBe(false);
    expect(vault.get(validSha)).toBeTruthy();
    expect(vault.get(wrongSha)).toBeUndefined();
  });

  it('MEDIA-04: 超条目数/解压字节上限按条目拒收，不整包抛错', async () => {
    const entriesOf = (
      images: readonly Uint8Array[],
    ): { entries: Record<string, Uint8Array>; shas: string[] } => {
      const shas = images.map((bytes) => sha256(bytes));
      const entries: Record<string, Uint8Array> = {};
      const manifest = {
        version: 1,
        assets: images.map((bytes, index) => ({
          sha256: shas[index]!,
          ext: 'png',
          mime: 'image/png',
          kind: 'image',
          bytes: bytes.byteLength,
          role: 'ephemeral',
          scopeKey: SCOPE,
          visibility: 'group_shared',
          reviewStatus: 'approved',
          moodTags: [],
          createdAt: NOW,
        })),
      };
      entries[MEDIA_BUNDLE_MANIFEST] = strToU8(JSON.stringify(manifest));
      for (const [index, sha] of shas.entries()) {
        entries[`blobs/${sha.slice(0, 2)}/${sha}.png`] = images[index]!;
      }
      return { entries, shas };
    };

    // 条目数：manifest 不计入预算，3 张图 + 上限 2 → 只拒最后一张
    const entryLimited = setup({ maxBundleEntries: 2, maxBundleUncompressedBytes: 1024 * 1024 });
    const trio = entriesOf([png(61), png(62), png(63)]);
    const entryResult = await entryLimited.vault.importBundle(zipSync(trio.entries));
    expect(entryResult.imported).toBe(2);
    expect(entryResult.skipped).toBe(0);
    expect(entryResult.rejected).toHaveLength(1);
    expect(entryResult.rejectedDetails).toHaveLength(1);
    expect(entryResult.rejected).toEqual(entryResult.rejectedDetails!.map((detail) => detail.name));
    expect(entryResult.rejected[0]).toBe(
      `blobs/${trio.shas[2]!.slice(0, 2)}/${trio.shas[2]!}.png`,
    );
    expect(entryResult.rejectedDetails![0]!.reason).toContain('条目数超过');
    expect(entryResult.rejectedDetails![0]!.reason).toContain('上限');
    expect(entryLimited.vault.get(trio.shas[2]!)).toBeUndefined();

    // 字节数：单个 blob 的 originalSize 就超过上限 → 只拒该条
    const byteLimited = setup({ maxBundleEntries: 10, maxBundleUncompressedBytes: 1024 });
    const big = new Uint8Array(2048);
    big.set(PNG_HEADER);
    const bigSha = sha256(big);
    const bigManifest = {
      version: 1,
      assets: [{
        sha256: bigSha, ext: 'png', mime: 'image/png', kind: 'image', bytes: big.byteLength,
        role: 'ephemeral', scopeKey: SCOPE, visibility: 'group_shared', reviewStatus: 'approved',
        moodTags: [], createdAt: NOW,
      }],
    };
    const bigResult = await byteLimited.vault.importBundle(
      zipSync({
        [MEDIA_BUNDLE_MANIFEST]: strToU8(JSON.stringify(bigManifest)),
        [`blobs/${bigSha.slice(0, 2)}/${bigSha}.png`]: big,
      }),
    );
    expect(bigResult.imported).toBe(0);
    expect(bigResult.rejected).toHaveLength(1);
    expect(bigResult.rejectedDetails).toHaveLength(1);
    expect(bigResult.rejectedDetails![0]!.name).toBe(`blobs/${bigSha.slice(0, 2)}/${bigSha}.png`);
    expect(bigResult.rejectedDetails![0]!.reason).toContain('解压后总字节超过');
    expect(bigResult.rejectedDetails![0]!.reason).toContain('1024 字节');

    // 极小阈值 + 比阈值更大的清单：清单必须仍能读出来（否则整包直接失败），
    // 媒体条目按累计字节超限逐条拒收。
    const tiny = setup({ maxBundleEntries: 10, maxBundleUncompressedBytes: 512 });
    const tinyBuilt = entriesOf([png(64), png(65)]);
    const parsed = JSON.parse(
      new TextDecoder().decode(tinyBuilt.entries[MEDIA_BUNDLE_MANIFEST]!),
    ) as Record<string, unknown>;
    parsed.note = 'x'.repeat(800);
    tinyBuilt.entries[MEDIA_BUNDLE_MANIFEST] = strToU8(JSON.stringify(parsed));
    const tinyResult = await tiny.vault.importBundle(zipSync(tinyBuilt.entries));
    expect(tinyResult.imported).toBe(0);
    expect(tinyResult.rejected).toHaveLength(2);
    expect(tinyResult.rejectedDetails).toHaveLength(2);
    expect(
      tinyResult.rejectedDetails!.every((detail) => detail.reason.includes('解压后总字节超过')),
    ).toBe(true);
  });

  it('MEDIA-04: 导入单飞锁：并发第二次抛 MEDIA_IMPORT_BUSY，异常后解锁', async () => {
    const { vault } = setup();
    const emptyBundle = zipSync({
      [MEDIA_BUNDLE_MANIFEST]: strToU8(JSON.stringify({ version: 1, assets: [] })),
    });
    const first = vault.importBundle(emptyBundle);
    const second = vault.importBundle(emptyBundle);
    await expect(second).rejects.toHaveProperty('code', 'MEDIA_IMPORT_BUSY');
    await expect(second).rejects.toThrow('已有导入任务在进行');
    await expect(first).resolves.toMatchObject({ imported: 0, skipped: 0 });

    // 正常结束后必须解锁
    await expect(vault.importBundle(emptyBundle)).resolves.toMatchObject({ imported: 0 });
    // 异常结束同样必须解锁（否则一次坏包会让导入永久卡死）
    await expect(vault.importBundle(new Uint8Array([1, 2, 3]))).rejects.toThrow();
    await expect(vault.importBundle(emptyBundle)).resolves.toMatchObject({ imported: 0 });
  });

  it('MEDIA-04: export 拒绝路径穿越/非法 sha256 参数', async () => {
    const { vault } = setup();
    await vault.put({
      data: png(15),
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
    });
    await expect(vault.exportBundle(['../../etc/passwd'])).rejects.toThrow(/sha|路径|invalid/i);
    await expect(vault.exportBundle(['not-a-sha'])).rejects.toThrow(/sha|路径|invalid/i);
  });
});


describe('MEDIA-02/03/04 v2.1.9 表情包自动入包与混合语义检索', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  const PRIVATE_SCOPE = 'qq:private:900';

  function setup(overrides: Partial<MediaVaultOptions> = {}): {
    db: Database;
    vault: MediaVault;
  } {
    const db = openLedgerDb();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-media-v219-'));
    cleanups.push(() => {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const vault = createMediaVault({ db, dataDir, now: () => NOW, dimension: 4, ...overrides });
    return { db, vault };
  }

  async function ingestWithVision(
    vault: MediaVault,
    opts: {
      tag: number;
      scopeKey: string;
      vision: { caption: string; isMeme?: boolean; memeConfidence?: number; moodTags?: string[] };
      isAnimatedMeme?: boolean;
      role?: 'ephemeral' | 'meme';
    },
  ): Promise<string> {
    vault.registerEnricher('vision', async () => ({ ...opts.vision }));
    const bytes = png(opts.tag);
    const digest = sha256(bytes);
    await vault.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      role: opts.role ?? 'ephemeral',
      scopeKey: opts.scopeKey as PrivacyViewer['scopeKey'],
      visibility: opts.scopeKey.includes(':group:') ? 'group_shared' : 'private',
      ...(opts.isAnimatedMeme === true ? { isAnimatedMeme: true } : {}),
    });
    await vault.enrich({ sha256: digest, kind: 'vision' });
    return digest;
  }

  it('MEDIA-02: 群聊高置信 isMeme 只在原群自动入包和过审', async () => {
    const { db, vault } = setup();
    const digest = await ingestWithVision(vault, {
      tag: 1,
      scopeKey: SCOPE,
      vision: { caption: '猫猫竖大拇指', isMeme: true, memeConfidence: 0.9, moodTags: ['开心'] },
    });
    const row = db
      .prepare('SELECT role, review_status, scope_key, is_meme, meme_confidence FROM media_assets WHERE sha256 = ?')
      .get(digest) as {
      role: string;
      review_status: string;
      scope_key: string;
      is_meme: number;
      meme_confidence: number;
    };
    expect(row.role).toBe('meme');
    expect(row.review_status).toBe('approved');
    expect(row.scope_key).toBe(SCOPE);
    expect(vault.canSendAsMeme(digest, viewer(OTHER_SCOPE))).toBe(false);
    expect(row.is_meme).toBe(1);
    expect(row.meme_confidence).toBeCloseTo(0.9);
  });

  it('MEDIA-03: 私聊高置信 isMeme 留在原私聊作用域，绝不进 global', async () => {
    const { db, vault } = setup();
    const digest = await ingestWithVision(vault, {
      tag: 2,
      scopeKey: PRIVATE_SCOPE,
      vision: { caption: '私聊表情', isMeme: true, memeConfidence: 0.95 },
    });
    const row = db.prepare('SELECT role, review_status, scope_key FROM media_assets WHERE sha256 = ?').get(digest) as {
      role: string;
      review_status: string;
      scope_key: string;
    };
    expect(row.role).toBe('meme');
    expect(row.review_status).toBe('approved');
    // 关键隐私边界：私聊来源永不提示为公共库。
    expect(row.scope_key).toBe(PRIVATE_SCOPE);
  });

  it('MEDIA-02: 中置信落 pending 待人工复核，仍需审核才能发送', async () => {
    const { db, vault } = setup();
    const digest = await ingestWithVision(vault, {
      tag: 3,
      scopeKey: SCOPE,
      vision: { caption: '疑似梗图', isMeme: true, memeConfidence: 0.65 },
    });
    const row = db.prepare('SELECT role, review_status FROM media_assets WHERE sha256 = ?').get(digest) as {
      role: string;
      review_status: string;
    };
    expect(row.role).toBe('meme');
    expect(row.review_status).toBe('pending');
    expect(vault.canSendAsMeme(digest, viewer(SCOPE))).toBe(false);
  });

  it('MEDIA-03: 普通截图（isMeme=false）保持 ephemeral 且不晋升', async () => {
    const { db, vault } = setup();
    const digest = await ingestWithVision(vault, {
      tag: 4,
      scopeKey: SCOPE,
      vision: { caption: '群聊长截图', isMeme: false, memeConfidence: 0.9 },
    });
    const row = db.prepare('SELECT role, review_status, scope_key FROM media_assets WHERE sha256 = ?').get(digest) as {
      role: string;
      review_status: string;
      scope_key: string;
    };
    expect(row.role).toBe('ephemeral');
    expect(row.scope_key).toBe(SCOPE);
  });

  it('MEDIA-02: 入站已带动画表情线索且 Vision 未否定时按高置信入包', async () => {
    const { db, vault } = setup();
    const digest = await ingestWithVision(vault, {
      tag: 5,
      scopeKey: SCOPE,
      isAnimatedMeme: true,
      vision: { caption: '表情包动图' },
    });
    const row = db.prepare('SELECT role, review_status, scope_key FROM media_assets WHERE sha256 = ?').get(digest) as {
      role: string;
      review_status: string;
      scope_key: string;
    };
    expect(row.role).toBe('meme');
    expect(row.review_status).toBe('approved');
    expect(row.scope_key).toBe(SCOPE);
    expect(vault.canSendAsMeme(digest, viewer(OTHER_SCOPE))).toBe(false);
  });

  it('MEDIA-03: visible 与 memeSendable 口径一致，跨群私有表情包互相不可见', async () => {
    const { vault } = setup();
    const inGroupA = await ingestWithVision(vault, {
      tag: 6,
      scopeKey: SCOPE,
      vision: { caption: 'A群专属', isMeme: true, memeConfidence: 0.9, moodTags: ['猫'] },
    });
    const inGroupB = await ingestWithVision(vault, {
      tag: 13,
      scopeKey: OTHER_SCOPE,
      vision: { caption: 'B群专属', isMeme: true, memeConfidence: 0.9, moodTags: ['猫'] },
    });

    // `canSendAsMeme`（memeSendable）与 `searchMemes`（searchRows + memeSendable）必须同口径。
    expect(vault.canSendAsMeme(inGroupA, viewer(SCOPE))).toBe(true);
    expect(vault.canSendAsMeme(inGroupA, viewer(OTHER_SCOPE))).toBe(false);
    expect(vault.canSendAsMeme(inGroupB, viewer(OTHER_SCOPE))).toBe(true);
    expect(vault.canSendAsMeme(inGroupB, viewer(SCOPE))).toBe(false);

    const forA = vault.searchMemes({ text: '猫', scopeKey: SCOPE as PrivacyViewer['scopeKey'], viewer: viewer(SCOPE) });
    expect(forA.map((asset) => asset.sha256)).toEqual([inGroupA]);
    const forB = vault.searchMemes({ text: '猫', scopeKey: OTHER_SCOPE as PrivacyViewer['scopeKey'], viewer: viewer(OTHER_SCOPE) });
    expect(forB.map((asset) => asset.sha256)).toEqual([inGroupB]);
  });

  it('MEDIA-03: 私聊里非 global 的 meme 不会被其它群发出去', async () => {
    const { vault } = setup();
    const digest = await ingestWithVision(vault, {
      tag: 7,
      scopeKey: PRIVATE_SCOPE,
      vision: { caption: '私聊专属', isMeme: true, memeConfidence: 0.9 },
    });
    expect(vault.canSendAsMeme(digest, viewer(PRIVATE_SCOPE))).toBe(true);
    expect(vault.canSendAsMeme(digest, viewer(SCOPE))).toBe(false);
    expect(vault.canSendAsMeme(digest, viewer(OTHER_SCOPE))).toBe(false);
  });

  it('MEDIA-03: 同 sha 从多个群入库保留两个范围独立的元数据，不自动公开', async () => {
    const { db, vault } = setup();
    vault.registerEnricher('vision', async () => ({
      caption: '公共梗图',
      isMeme: true,
      memeConfidence: 0.95,
    }));
    const bytes = png(46);
    const digest = sha256(bytes);
    seedAtom(db, { id: 'atom-meme-a', scopeKey: SCOPE, mediaSha256: digest });
    seedAtom(db, { id: 'atom-meme-b', scopeKey: OTHER_SCOPE, mediaSha256: digest });
    await vault.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      sourceAtomId: 'atom-meme-a',
    });
    await vault.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      scopeKey: OTHER_SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      sourceAtomId: 'atom-meme-b',
    });

    await vault.enrich({ sha256: digest, kind: 'vision', atomId: 'atom-meme-a' });
    await expect(
      vault.enrich({ sha256: digest, kind: 'vision', atomId: 'atom-meme-b' }),
    ).resolves.toMatchObject({ cached: false });
    expect(
      db
        .prepare('SELECT scope_key FROM media_assets WHERE sha256 = ? ORDER BY scope_key')
        .all(digest) as Array<{ scope_key: string }>,
    ).toEqual([{ scope_key: SCOPE }, { scope_key: OTHER_SCOPE }]);
  });

  it('V2110-MEDIA-01: 群聊中置信 pending 不得提前改 public/global，也不进他群 digest', async () => {
    const { db, vault } = setup();
    const digest = await ingestWithVision(vault, {
      tag: 21,
      scopeKey: SCOPE,
      vision: { caption: '疑似梗图', isMeme: true, memeConfidence: 0.65, moodTags: ['猫'] },
    });
    const row = db
      .prepare('SELECT role, review_status, scope_key, visibility FROM media_assets WHERE sha256 = ?')
      .get(digest) as { role: string; review_status: string; scope_key: string; visibility: string };
    expect(row.role).toBe('meme');
    expect(row.review_status).toBe('pending');
    // 修复点：pending 必须留在原群，且 visibility 不得被提前改成 public。
    expect(row.scope_key).toBe(SCOPE);
    expect(row.visibility).toBe('group_shared');

    // 未过审内容不进入任何群的 memeDigest（旧实现 pending 已 public → 他群可见）。
    expect(vault.memeDigest({ scopeKey: SCOPE as PrivacyViewer['scopeKey'], viewer: viewer(SCOPE) })).toMatchObject({
      total: 0,
    });
    expect(
      vault.memeDigest({ scopeKey: OTHER_SCOPE as PrivacyViewer['scopeKey'], viewer: viewer(OTHER_SCOPE) }),
    ).toMatchObject({ total: 0 });
    // 其它群也搜不到/发不出去。
    expect(
      vault.searchMemes({ text: '疑似', scopeKey: OTHER_SCOPE as PrivacyViewer['scopeKey'], viewer: viewer(OTHER_SCOPE) }),
    ).toHaveLength(0);
    expect(vault.canSendAsMeme(digest, viewer(OTHER_SCOPE))).toBe(false);
  });

  it('V2110-MEDIA-02: autoApproveMemes=false 时高置信也只落 pending，保留原群作用域', async () => {
    const { db, vault } = setup({ autoApproveMemes: false });
    const digest = await ingestWithVision(vault, {
      tag: 22,
      scopeKey: SCOPE,
      vision: { caption: '高置信但关闭自动过审', isMeme: true, memeConfidence: 0.95, moodTags: ['狗'] },
    });
    const row = db
      .prepare('SELECT review_status, scope_key, visibility FROM media_assets WHERE sha256 = ?')
      .get(digest) as { review_status: string; scope_key: string; visibility: string };
    expect(row.review_status).toBe('pending');
    expect(row.scope_key).toBe(SCOPE);
    expect(row.visibility).toBe('group_shared');
    expect(vault.canSendAsMeme(digest, viewer(SCOPE))).toBe(false);
  });

  it('V2110-MEDIA-03: 私聊 pending/approved 都固定在 private 可见性，绝不进 global', async () => {
    const { db, vault } = setup();
    const pending = await ingestWithVision(vault, {
      tag: 23,
      scopeKey: PRIVATE_SCOPE,
      vision: { caption: '私聊中置信', isMeme: true, memeConfidence: 0.62 },
    });
    const approved = await ingestWithVision(vault, {
      tag: 24,
      scopeKey: PRIVATE_SCOPE,
      vision: { caption: '私聊高置信', isMeme: true, memeConfidence: 0.98 },
    });
    for (const sha of [pending, approved]) {
      const row = db
        .prepare('SELECT scope_key, visibility FROM media_assets WHERE sha256 = ?')
        .get(sha) as { scope_key: string; visibility: string };
      expect(row.scope_key).toBe(PRIVATE_SCOPE);
      expect(row.visibility).toBe('private');
    }
    // 群视角既搜不到也发不出去。
    expect(vault.canSendAsMeme(approved, viewer(SCOPE))).toBe(false);
    expect(
      vault.searchMemes({ text: '私聊', scopeKey: SCOPE as PrivacyViewer['scopeKey'], viewer: viewer(SCOPE) }),
    ).toHaveLength(0);
  });

  it('MEDIA-04: 注入 embedder 后写入 vec_media，语义命中优先于无关项', async () => {
    const { db, vault } = setup({
      embedder: async (text: string) => {
        const vector = new Float32Array(4);
        if (text.includes('猫')) vector[0] = 1;
        else vector[1] = 1;
        return vector;
      },
    });
    const cat = await ingestWithVision(vault, {
      tag: 8,
      scopeKey: SCOPE,
      vision: { caption: '猫猫', moodTags: ['可爱'] },
    });
    const doc = await ingestWithVision(vault, {
      tag: 9,
      scopeKey: SCOPE,
      vision: { caption: '会议纪要', moodTags: ['工作'] },
    });
    expect(tableExists(db, 'vec_media')).toBe(true);
    expect((db.prepare('SELECT COUNT(*) AS c FROM vec_media').get() as { c: number }).c).toBe(2);

    const hits = await vault.searchHybrid({
      text: '猫',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      visibility: 'group_shared',
      viewer: viewer(),
      limit: 5,
    });
    expect(hits.map((asset) => asset.sha256)).toContain(cat);
    // 语义/词面都无关的资产不应排在命中之前。
    expect(hits[0]?.sha256).toBe(cat);
    expect(hits.map((asset) => asset.sha256)).not.toContain(doc);
  });

  it('MEDIA-04: 无关查询被相关度门槛拦成空列表，不再兜底发最新图', async () => {
    const { vault } = setup({
      embedder: async () => {
        const vector = new Float32Array(4);
        vector[3] = 1;
        return vector;
      },
    });
    await ingestWithVision(vault, { tag: 10, scopeKey: SCOPE, vision: { caption: '猫猫' } });
    const hits = vault.searchMemes({
      text: '量子力学讲义',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer: viewer(),
      limit: 5,
    });
    expect(hits).toEqual([]);
  });

  it('MEDIA-04: memeDigest 只统计当前作用域与 global 的已审核表情包', async () => {
    const { vault } = setup();
    await ingestWithVision(vault, {
      tag: 11,
      scopeKey: SCOPE,
      vision: { caption: 'A群猫猫', isMeme: true, memeConfidence: 0.9, moodTags: ['开心', '猫'] },
    });
    await ingestWithVision(vault, {
      tag: 12,
      scopeKey: OTHER_SCOPE,
      vision: { caption: 'B群狗子', isMeme: true, memeConfidence: 0.9, moodTags: ['难过'] },
    });
    const digest = vault.memeDigest({
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer: viewer(SCOPE),
    });
    expect(digest.total).toBe(1);
    expect(digest.topTags).toEqual(['开心', '猫']);
  });
});

describe('P3.4 MediaVault 通用文件', () => {
  function setupFileVault() {
    const db = openLedgerDb();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-media-file-'));
    const vault = createMediaVault({
      db,
      dataDir,
      now: () => NOW,
      dimension: 4,
      privacy: createPrivacyWall(db),
    });
    return {
      vault,
      cleanup: () => {
        db.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
      },
    };
  }

  it('MEDIA-FILE-01: role=file 落库、20MB 上限与 PrivacyWall 只读', async () => {
    const { vault, cleanup } = setupFileVault();
    try {
      const bytes = new TextEncoder().encode('private notes');
      const asset = await vault.put({
        data: bytes,
        mime: 'text/plain',
        ext: 'txt',
        role: 'file' as never,
        caption: 'notes.txt',
        scopeKey: SCOPE as PrivacyViewer['scopeKey'],
        visibility: 'group_shared',
      } as unknown as Parameters<typeof vault.put>[0]);
      expect(asset.role).toBe('file');
      expect(asset.kind).toBe('file');
      expect(asset.caption).toBe('notes.txt');

      const readable = await vault.readInboundFile({ assetId: asset.sha256, viewer: viewer() });
      expect(readable?.asset.sha256).toBe(asset.sha256);
      expect(new TextDecoder().decode(readable?.data)).toBe('private notes');

      const otherGroup = await vault.readInboundFile({
        assetId: asset.sha256,
        viewer: viewer(OTHER_SCOPE),
      });
      expect(otherGroup).toBeUndefined();

      await expect(
        vault.put({
          data: new Uint8Array(20 * 1024 * 1024 + 1),
          mime: 'application/octet-stream',
          ext: 'bin',
          role: 'file' as never,
          scopeKey: SCOPE as PrivacyViewer['scopeKey'],
          visibility: 'group_shared',
        } as unknown as Parameters<typeof vault.put>[0]),
      ).rejects.toThrow(/20MB/);
    } finally {
      cleanup();
    }
  });
});
