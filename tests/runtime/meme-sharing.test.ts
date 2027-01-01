import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MediaAsset, MediaVaultOptions, ScopeKey } from '../../src/contracts.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { createMediaVault } from '../../src/runtime/media-vault.ts';
import { genericMeme, SHARING_DDL } from '../../src/runtime/meme-sharing.ts';
import { createMediaApi } from '../../src/studio/media-api.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6X+q0sAAAAASUVORK5CYII=', 'base64');
const group = 'qq:group:100';
const other = 'qq:group:200';
const dm = 'qq:private:300';
const image = { data, ext: 'png', mime: 'image/png', scopeKey: group, visibility: 'group_shared' } as const;
const verdict = { caption: '猫咪笑哭表情包小麦', moodTags: ['开心', '笑哭', '小麦'], ocrText: '哈哈', isMeme: true, memeConfidence: 0.96 };
const query = (scopeKey: ScopeKey) => ({ scopeKey, viewer: { scopeKey, network: 'qq', chatType: scopeKey === dm ? 'private' as const : 'group' as const } });
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

type Embeddings = Pick<MediaVaultOptions, 'embedder' | 'documentEmbedder'>;

function setup(embeddings?: Embeddings) {
  const db = openLedgerDb();
  const temp = fs.realpathSync(os.tmpdir());
  const dataDir = fs.mkdtempSync(path.join(temp, 'kenshio-shares-'));
  cleanups.push(() => {
    db.close();
    expect(fs.realpathSync(dataDir)).toBe(dataDir);
    expect(path.dirname(dataDir)).toBe(temp);
    expect(path.basename(dataDir)).toMatch(/^kenshio-shares-[a-zA-Z0-9]{6}$/);
    fs.rmSync(dataDir, { recursive: true });
  });
  db.exec(SHARING_DDL);
  const vault = createMediaVault({ db, dataDir, privacy: createPrivacyWall(db), vecAvailable: !!embeddings, ...embeddings });
  vault.registerEnricher('vision', async () => verdict);
  const api = createMediaApi({ db, media: vault });
  return { db, vault, api };
}

async function fixture(sourceAtomId?: string, embeddings?: Embeddings) {
  const env = setup(embeddings);
  const { vault, api } = env;
  const { sha256: sha } = await vault.put({ ...image, sourceAtomId });
  const enrich = () => vault.enrich({ kind: 'vision', force: true, scopeKey: group, sha256: sha });
  const { asset } = await enrich();
  const info = (scope: string = group) => vault.sharing(sha, scope)!;
  const change = (sharing: 'publish' | 'withdraw', scope: string = group, version = info(scope).version) =>
    vault.changeSharing(sha, scope, sharing, version);
  const patch = (body: Record<string, unknown>, scopeKey: string = group) => api.handle({
    method: 'PATCH', path: `/api/media/assets/${sha}`, query: { scopeKey }, body,
  });
  const blob = (scopeKey: string) => api.handle({ method: 'GET', path: `/api/media/blobs/${sha}`, query: { scopeKey } });
  return { ...env, asset, sha, enrich, change, info, patch, blob };
}

describe('P16 混合表情库', () => {
  it('严格限制候选范围，动画线索、群内梗、风险标签及不明图片不能代替可信判定', async () => {
    const { asset } = await fixture();
    for (const caption of ['橘猫', '二次元', '狗狗', '经典网络表情']) expect(genericMeme({ ...asset, caption })).toBeDefined();
    const invalid: Partial<MediaAsset>[] = [
      { scopeKey: dm, visibility: 'private' }, { visibility: 'public' }, { role: 'ephemeral' }, { reviewStatus: 'pending' },
      { reviewStatus: 'rejected' }, { isMeme: false }, { isMeme: undefined, isAnimatedMeme: true }, { memeConfidence: 0.89 },
      { memeConfidence: Number.NaN }, { caption: '表情包' }, { moodTags: ['自制'] }, { enrichedText: '群专属' },
      { ocrText: '小明' }, { ocrText: '１２３４５' }, { transcript: '语音' },
      ...['自拍', '照片', '群友', '人像', '内部梗', '群梗', '截图', '群聊', '不确定', '水印', '二维码', '＠某人'].map(w => ({ caption: `猫咪${w}` })),
    ];
    for (const bad of invalid) expect(genericMeme({ ...asset, ...bad }), JSON.stringify(bad)).toBeUndefined();
  });

  it('原群过审不公开；必须独立确认，公共副本只暴露通用标签，私聊无权查看', async () => {
    const { sha, vault, info, patch, blob, db } = await fixture();
    expect(info()).toMatchObject({ state: 'candidate', canPublish: true, canWithdraw: false });
    const request = { sharing: 'publish', confirm: true, shareVersion: info().version };
    for (const bad of [{ confirm: false }, { scopeKey: 'global' }, { caption: '猫咪' }, { shareVersion: 'old' }]) {
      expect((await patch({ ...request, ...bad })).status).toBe(400);
    }
    expect((await blob(other)).status).toBe(404);
    expect(vault.canSendAsMeme(sha, query(other).viewer)).toBe(false);
    expect((await patch(request)).body).toMatchObject({ asset: { scopeKey: group, sharing: { state: 'shared', canWithdraw: true } } });
    expect((await patch(request)).status).toBe(409);
    const copy = vault.get(sha, 'global')!;
    expect(copy).toMatchObject({ caption: '猫咪表情包', moodTags: ['开心', '笑哭'], visibility: 'public' });
    expect(JSON.stringify(copy)).not.toMatch(/小麦|哈哈|ocrText|sourceAtomId|enrichedText|qq:/);
    expect(vault.get(sha, group)?.caption).toBe(verdict.caption);
    expect(vault.searchMemes(query(group)).map(a => a.scopeKey)).toEqual([group]);
    expect(vault.memeDigest(query(group)).total).toBe(1);
    expect(vault.memeDigest(query(other))).toEqual({ total: 1, topTags: expect.arrayContaining(['开心', '笑哭']) });
    expect(await vault.searchMemesHybrid({ ...query(other), moodTags: ['笑哭'] })).toEqual([copy]);
    expect(vault.searchMemes({ ...query(other), text: '小麦' })).toEqual([]);
    expect((await blob(other)).status).toBe(200);
    expect((await blob(dm)).status).toBe(404);
    expect(vault.memeDigest(query(dm)).total).toBe(0);
    expect(vault.canSendAsMeme(sha, query(dm).viewer)).toBe(false);
    expect(vault.canSendAsMeme(sha, { ...query(other).viewer, chatType: 'private' })).toBe(false);
    expect(vault.searchMemes({ scopeKey: other, viewer: { ...query(other).viewer, network: 'telegram' } })).toEqual([]);
    expect(() => vault.update(sha, { caption: '改名' }, 'global')).toThrow(/只读/);
    expect(() => vault.review(sha, 'rejected', 'studio', 'global')).toThrow(/只读/);
    expect(() => vault.setRole(sha, 'pinned', 'global')).toThrow(/只读/);
    await expect(vault.enrich({ kind: 'vision', sha256: sha, scopeKey: 'global' })).rejects.toThrow(/只读/);
    await expect(vault.exportBundle([sha], { scopeKey: 'global' as ScopeKey })).rejects.toThrow(/不可导出/);
    const { public_seq: seq } = db.prepare('SELECT public_seq FROM media_meme_shares').get() as { public_seq: number };
    vault.touch(sha, Date.now(), 'global');
    const result = await patch({ sharing: 'withdraw', confirm: true, shareVersion: info('global').version }, 'global');
    expect(result.body).toEqual({ withdrawn: true });
    expect(db.prepare('SELECT 1 FROM fts_media WHERE rowid=?').get(seq)).toBeUndefined();
    expect(vault.get(sha, 'global')).toBeUndefined();
    expect(vault.canSendAsMeme(sha, query(group).viewer)).toBe(true);
    expect(vault.canSendAsMeme(sha, query(other).viewer)).toBe(false);
    expect((await patch(request)).status).toBe(409);
  });

  it('不同群同图许可不通用，独立上传的公共图不会被抢占', async () => {
    const { sha, vault, info, change } = await fixture();
    await vault.put({ ...image, scopeKey: other });
    await vault.enrich({ kind: 'vision', sha256: sha, scopeKey: other });
    expect(() => change('publish', other, info().version)).toThrow();
    change('publish');
    expect(info(other).canPublish).toBe(false);
    expect(() => change('withdraw', other)).toThrow();
    change('withdraw');
    expect(vault.canSendAsMeme(sha, query(other).viewer, 'global')).toBe(false);
    expect(vault.canSendAsMeme(sha, query(other).viewer, other)).toBe(true);
    await vault.put({ ...image, scopeKey: 'global' as ScopeKey, visibility: 'public', role: 'meme', reviewApproved: true });
    expect(info('global').state).toBe('public');
    expect(() => change('publish')).toThrow();
    expect(vault.canSendAsMeme(sha, query(dm).viewer)).toBe(true);
  });

  it('改稿又还原也要重新确认；改角色、重新打标及撤审均撤回，未知判定不沿用旧分', async () => {
    const { sha, info, change, vault, enrich } = await fixture();
    const old = info().version;
    vault.update(sha, { caption: '狗狗' }, group);
    vault.update(sha, { caption: verdict.caption }, group);
    expect(() => change('publish', group, old)).toThrow();
    change('publish');
    vault.update(sha, { moodTags: ['笑哭'] }, group);
    expect(vault.get(sha, 'global')).toBeUndefined();
    change('publish');
    vault.review(sha, 'rejected', 'studio', group);
    expect(vault.get(sha, 'global')).toBeUndefined();
    await enrich();
    expect(vault.get(sha, group)?.reviewStatus).toBe('rejected');
    vault.review(sha, 'approved', 'studio', group);
    change('publish');
    vault.setRole(sha, 'pinned', group);
    expect(vault.get(sha, 'global')).toBeUndefined();
    vault.setRole(sha, 'meme', group);
    await enrich();
    expect(vault.get(sha, group)?.reviewStatus).toBe('pending');
    vault.review(sha, 'approved', 'studio', group);
    change('publish');
    vault.registerEnricher('vision', async () => ({ caption: '猫咪表情包' }));
    await enrich();
    expect(vault.get(sha, 'global')).toBeUndefined();
    expect(info().state).toBe('local');
    expect(vault.get(sha, group)?.memeConfidence).toBeUndefined();
  });

  it('独立公共直传或 ZIP 不得冒领群共享副本，撤回后可单独上传且重复上传仍幂等', async () => {
    const { vault, sha, api, change, info } = await fixture();
    const independent = { ...image, scopeKey: 'global' as ScopeKey, visibility: 'public', role: 'meme', reviewApproved: true } as const;
    const sender = setup().vault;
    await sender.put(independent);
    const bundle = await sender.exportBundle();
    change('publish');
    const original = info();
    const upload = (extra = {}) => api.handle({ method: 'POST', path: '/api/media/upload', rawBody: data,
      query: { scopeKey: 'global', confirmPublic: '1', role: 'meme', ...extra } });
    const enrich = vi.spyOn(vault, 'enrich');
    for (const extra of [{}, { autoEnrich: '1', tag: '新分类' }]) {
      expect(await upload(extra)).toMatchObject({ status: 409, body: { code: 'MEDIA_SHARED_COPY', error: expect.stringMatching(/共享副本.*撤回/) } });
    }
    await expect(vault.put(independent)).rejects.toThrow(/共享副本/);
    const result = await api.handle({ method: 'POST', path: '/api/media/import', rawBody: bundle,
      headers: { 'content-type': 'application/zip' }, query: { confirmPublic: '1', autoEnrich: '1' } });
    expect(result.body).toMatchObject({ imported: 0, skipped: 0, enriched: 0, rejectedDetails: [{ reason: expect.stringMatching(/共享副本.*撤回/) }] });
    expect(enrich).not.toHaveBeenCalled();
    expect(info()).toEqual(original);
    expect(vault.canSendAsMeme(sha, query(dm).viewer)).toBe(false);
    change('withdraw');
    expect((await upload()).status).toBe(200);
    expect((await upload()).status).toBe(200);
    expect(await vault.importBundle(bundle, { confirmPublic: true })).toMatchObject({ skipped: 1, rejected: [] });
    expect(vault.canSendAsMeme(sha, query(dm).viewer)).toBe(true);
  });

  it.each([false, true])('ZIP 中公共项拒收不影响后续同图的其他范围，confirmPublic=%s', async confirmPublic => {
    const { vault, sha, change } = await fixture();
    change('publish');
    const sender = setup().vault;
    await sender.put({ ...image, scopeKey: 'global' as ScopeKey, visibility: 'public', role: 'meme' });
    await sender.put({ ...image, scopeKey: other, role: 'meme' });
    const result = await vault.importBundle(await sender.exportBundle(), { confirmPublic });
    expect(result).toMatchObject({ imported: 1, skipped: 0,
      rejectedDetails: [{ reason: expect.stringMatching(confirmPublic ? /共享副本/ : /确认公共库/) }] });
    expect(vault.get(sha, other)?.reviewStatus).toBe('pending');
    expect(vault.sharing(sha, 'global')?.state).toBe('shared');
  });

  it('共享副本的角色、审核与批操作保留只读原因，缺失项仍为 404', async () => {
    const { api, change, sha, info } = await fixture();
    const post = (verb: string, body: Record<string, string>) => api.handle({ method: 'POST',
      path: `/api/media/assets/${sha}/${verb}`, query: { scopeKey: 'global' }, body });
    expect((await post('role', { role: 'pinned' })).status).toBe(404);
    expect((await post('review', { reviewStatus: 'rejected' })).status).toBe(404);
    change('publish');
    const readOnly = { status: 409, body: { error: expect.stringContaining('共享副本只读') } };
    expect(await post('role', { role: 'pinned' })).toMatchObject(readOnly);
    expect(await post('review', { reviewStatus: 'rejected' })).toMatchObject(readOnly);
    for (const action of ['approve', 'reject', 'set_role', 'add_tag', 'remove_tag', 'enrich']) {
      const response = await api.handle({ method: 'POST', path: '/api/media/batch',
        body: { action, role: 'pinned', tag: '笑哭', scopeKey: 'global', sha256s: [sha] } });
      expect(response.body).toMatchObject({ ok: 0, failed: 1, errors: [{ name: sha, reason: expect.stringContaining('共享副本只读') }] });
    }
    expect(info().state).toBe('shared');
  });

  it('发布提交后只为公共投影建向量，其他群无需补建即可用同义词命中；撤回清理向量', async () => {
    const vector = new Float32Array([1, 0, 0, 0]);
    const documentEmbedder = vi.fn(async (_input: { text: string }) => vector);
    const { vault, db, sha, change } = await fixture(undefined, { embedder: async () => vector, documentEmbedder });
    documentEmbedder.mockClear();
    const search = { ...query(other), text: 'feline' };
    expect(await vault.searchMemesHybrid(search)).toEqual([]);
    db.exec("CREATE TRIGGER block_grant BEFORE INSERT ON media_meme_shares BEGIN SELECT RAISE(ABORT,'rollback'); END");
    expect(() => change('publish')).toThrow(/rollback/);
    expect(documentEmbedder).not.toHaveBeenCalled();
    db.exec('DROP TRIGGER block_grant');
    const transactions: boolean[] = [];
    documentEmbedder.mockImplementation(async () => { transactions.push(db.inTransaction); return vector; });
    change('publish');
    const count = () => db.prepare('SELECT COUNT(*) FROM vec_media').pluck().get();
    await vi.waitFor(() => expect(count()).toBe(2));
    expect(transactions).toEqual([false]);
    expect(documentEmbedder.mock.calls[0]?.[0].text).toContain('猫咪表情包');
    expect(documentEmbedder.mock.calls[0]?.[0].text).not.toMatch(/小麦|哈哈|qq:/);
    expect(vault.searchMemes(search)).toEqual([]);
    expect(await vault.searchMemesHybrid(search)).toMatchObject([{ sha256: sha, scopeKey: 'global' }]);
    expect(await vault.searchMemesHybrid({ ...query(dm), text: search.text })).toEqual([]);
    change('withdraw');
    expect(count()).toBe(1);
    expect(await vault.searchMemesHybrid(search)).toEqual([]);
  });

  it('文本向量迟到不能复活已撤回副本；嵌入失败不影响授权和全文搜索', async () => {
    const vector = new Float32Array([1, 0, 0, 0]);
    const pending = Promise.withResolvers<typeof vector>();
    const embedder = vi.fn(async () => vector);
    const { vault, db, change } = await fixture(undefined, { embedder });
    embedder.mockClear().mockImplementationOnce(() => pending.promise).mockRejectedValueOnce(new Error('offline'));
    change('publish');
    expect(embedder).toHaveBeenCalledOnce();
    change('withdraw');
    change('publish');
    pending.resolve(vector);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(db.prepare('SELECT COUNT(*) FROM vec_media').pluck().get()).toBe(1);
    expect(vault.searchMemes({ ...query(other), text: '笑哭' })).toHaveLength(1);
  });

  it('独立人格入站仅本群可用，解释分区限制且不曝光独立人格信息', async () => {
    const { db, sha, vault, change, info } = await fixture('isolated');
    seedAtom(db, { id: 'isolated', personaId: 'personaSecret', authorId: 'senderSecret', content: '正文',
      mediaSha256: sha, meta: { origin: 'inbound' } });
    expect(info()).toMatchObject({ state: 'local', canPublish: false, reason: expect.stringMatching(/独立记忆人格/) });
    expect(JSON.stringify(info())).not.toMatch(/personaSecret|senderSecret|正文/);
    expect(() => change('publish')).toThrow();
    expect(vault.canSendAsMeme(sha, query(group).viewer)).toBe(true);
    expect(vault.canSendAsMeme(sha, query(other).viewer)).toBe(false);
  });

  it('同群同图的真实来源才有效，成员退出立即阻断读取；管理员仍可撤回', async () => {
    const { sha, db, vault, info, change, blob } = await fixture('original');
    expect(info().canPublish).toBe(false);
    seedAtom(db, { id: 'original', content: '[图片]', mediaSha256: sha, authorId: 'user1', meta: { origin: 'inbound' } });
    db.exec('CREATE TABLE social_member_boundaries(scope_key TEXT, user_id TEXT, blocked_at INTEGER)');
    change('publish');
    expect(vault.canSendAsMeme(sha, query(other).viewer)).toBe(true);
    db.prepare('INSERT INTO social_member_boundaries VALUES(?,?,?)').run(group, 'user1', Date.now());
    expect(vault.canSendAsMeme(sha, query(other).viewer)).toBe(false);
    expect(vault.memeDigest(query(other)).total).toBe(0);
    expect((await blob(other)).status).toBe(404);
    expect(info('global').canWithdraw).toBe(true);
    change('withdraw');
    expect(() => change('publish')).toThrow();
    expect(db.prepare('SELECT 1 FROM atoms WHERE id=?').get('original')).toBeDefined();
  });

  it('来源不能错群、错图、合成或仅本轮有效，历史入站公共行不视为共享授权', async () => {
    const { sha, db, info, vault } = await fixture('from');
    seedAtom(db, { id: 'from', scopeKey: other, content: '[图片]', mediaSha256: sha, authorId: 'one', meta: { origin: 'inbound' } });
    expect(info().canPublish).toBe(false);
    for (const [i, patch] of [{ mediaSha256: '0'.repeat(64) }, { meta: { origin: 'synthetic' } },
      { meta: { origin: 'inbound', sessionOnly: true } }, { content: '自制群梗' }].entries()) {
      const id = `case-${i}`;
      seedAtom(db, { id, content: '[图片]', mediaSha256: sha, authorId: 'one', meta: { origin: 'inbound' }, ...patch });
      db.prepare('UPDATE media_assets SET source_atom_id=? WHERE scope_key=?').run(id, group);
      expect(info().canPublish).toBe(false);
    }
    await vault.put({ ...image, scopeKey: 'global' as ScopeKey, visibility: 'public', sourceAtomId: 'from', role: 'meme', reviewApproved: true });
    expect(vault.canSendAsMeme(sha, query(other).viewer)).toBe(false);
  });

  it('发布或撤回写入失败时整体回滚，源素材不可级联删除成无主公共图', async () => {
    const { sha, db, vault, change, info } = await fixture();
    db.exec("CREATE TRIGGER fail_publish BEFORE INSERT ON media_meme_shares BEGIN SELECT RAISE(ABORT,'publish failed'); END");
    expect(() => change('publish')).toThrow(/publish failed/);
    expect(vault.get(sha, 'global')).toBeUndefined();
    db.exec('DROP TRIGGER fail_publish');
    change('publish');
    expect(() => db.prepare('DELETE FROM media_assets WHERE scope_key=?').run(group)).toThrow();
    db.exec("CREATE TRIGGER fail_withdraw BEFORE DELETE ON media_assets BEGIN SELECT RAISE(ABORT,'withdraw failed'); END");
    expect(() => change('withdraw')).toThrow(/withdraw failed/);
    expect(info().state).toBe('shared');
    expect(vault.searchMemes({ ...query(other), text: '笑哭' })).toHaveLength(1);
  });

  it('ZIP 同图自动打标只操作本次新增的范围，不碰已有私聊，公共项单独同意也仍待审', async () => {
    const sender = setup().vault;
    const { sha256 } = await sender.put({ ...image, role: 'meme' });
    await sender.put({ ...image, scopeKey: 'global' as ScopeKey, visibility: 'public', role: 'meme' });
    const rawBody = await sender.exportBundle();
    const { vault, api } = setup();
    await vault.put({ ...image, scopeKey: dm, visibility: 'private', caption: '私聊' });
    const upload = (confirmPublic: string) => api.handle({ method: 'POST', path: '/api/media/import', rawBody,
      headers: { 'content-type': 'application/zip' }, query: { confirmPublic, autoEnrich: '1' } });
    expect((await upload('0')).body).toMatchObject({ imported: 1, enriched: 1 });
    expect(vault.get(sha256, 'global')).toBeUndefined();
    expect(vault.get(sha256, group)).toMatchObject({ caption: verdict.caption, reviewStatus: 'pending' });
    expect((await upload('1')).body).toMatchObject({ imported: 1, enriched: 1, skipped: 1 });
    expect(vault.get(sha256, 'global')).toMatchObject({ caption: verdict.caption, reviewStatus: 'pending' });
    expect(vault.get(sha256, dm)?.caption).toBe('私聊');
  });

  it('异步打标期间人工撤审优先；导出的群图重新导入和打标后仍待审', async () => {
    const { vault, sha, change, enrich } = await fixture();
    change('publish');
    const next = setup().vault;
    const bundle = await vault.exportBundle();
    expect(await next.importBundle(bundle, { confirmPublic: true })).toMatchObject({ imported: 1 });
    await next.enrich({ kind: 'vision', sha256: sha, scopeKey: group, force: true });
    expect(next.get(sha, group)?.reviewStatus).toBe('pending');
    expect(next.get(sha, 'global')).toBeUndefined();
    const deferred = Promise.withResolvers<typeof verdict>();
    vault.registerEnricher('vision', () => deferred.promise);
    const task = enrich();
    vault.review(sha, 'rejected', 'studio', group);
    deferred.resolve(verdict);
    await expect(task).rejects.toThrow(/已变化/);
    expect(vault.get(sha, group)?.reviewStatus).toBe('rejected');
    expect(vault.get(sha, 'global')).toBeUndefined();
  });
});
