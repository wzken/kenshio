import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { changeMemoryTopic, hidePersonalSources } from '../../src/ledger/memory-consent.ts';
import { createInboundEnricher, createVisionEnricher } from '../../src/runtime/media-ingest.ts';
import { createMediaVault } from '../../src/runtime/media-vault.ts';
import { seedAtom } from '../ledger/ledger-test-utils.ts';
import { createLiveHarness, groupEvent, privateEvent } from './live-harness.ts';

const scopeKey = 'qq:group:100';
const viewer = { scopeKey, network: 'qq', chatType: 'group' } as const;
const query = { scopeKey, viewer, visibility: 'group_shared' } as const;
const dm = { scopeKey: 'qq:private:u1', network: 'qq', chatType: 'private', uid: 'u1' } as const;
const image = { data: Buffer.from('89504e470d0a1a0a01020304', 'hex'), mime: 'image/png' };
const audio = { data: Buffer.from('RIFF0000WAVEfmt '), mime: 'audio/wav' };
const refusal = (filterStage = 'input') => Object.assign(new Error('private upstream detail'), { code: 'CONTENT_FILTER', filterStage });

async function boot() {
  const h = await createLiveHarness();
  onTestFinished(() => h.close());
  h.media.registerEnricher('vision', createVisionEnricher(() => h.llm.service));
  return h;
}

describe('scoped attachment holds', () => {
  it.each(['vision', 'asr'] as const)('does not implicitly retry a refused %s, including a duplicate in one message', async kind => {
    const h = await boot();
    const chat = vi.spyOn(h.llm.service, 'chat');
    const asr = vi.spyOn(h.llm.service, 'transcribe');
    if (kind === 'vision') chat.mockRejectedValueOnce(refusal());
    else asr.mockRejectedValueOnce(refusal());
    const attachments = kind === 'vision' ? { images: [image, image] } : { audios: [audio, audio] };
    await h.send(groupEvent({ ...attachments, messageId: 'original' }));
    await h.send(groupEvent({ ...attachments, messageId: 'repeat', senderId: 'u2' }));
    expect(chat).toHaveBeenCalledTimes(kind === 'vision' ? 1 : 0);
    expect(asr).toHaveBeenCalledTimes(kind === 'asr' ? 1 : 0);
    expect(h.db.prepare(`SELECT json_extract(meta,'$.modelUse') FROM atoms ORDER BY seq`).pluck().all()).toEqual(['blocked', 'blocked']);
    expect(h.media.search(query)).toEqual([]);
    expect(JSON.stringify(h.delivered)).not.toContain('private upstream detail');

    await h.send(privateEvent({ ...attachments, messageId: 'independent' }));
    expect(h.llm.calls.at(-1)?.task).toBe('chat');
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).toContain(kind === 'vision' ? '一只橘猫' : h.llm.controller.transcriptReply);
    expect(h.media.search({ viewer: dm, scopeKey: dm.scopeKey, visibility: 'private' })).toHaveLength(1);
    expect(h.media.search(query)).toEqual([]);
  });

  it('retries an ordinary failure but remembers a later refusal even when the first source was allowed', async () => {
    const h = await boot();
    const asr = vi.spyOn(h.llm.service, 'transcribe').mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(refusal());
    for (const messageId of ['offline', 'refused', 'again']) await h.send(groupEvent({ messageId, audios: [audio] }));
    expect(asr).toHaveBeenCalledTimes(2);
    expect(h.llm.calls).toHaveLength(1);
    expect(h.db.prepare(`SELECT json_extract(meta,'$.modelUse') FROM atoms WHERE message_id='again'`).pluck().get()).toBe('blocked');
    const restored = createMediaVault({ db: h.db, dataDir: h.ctx.storage.dataDir });
    const sha256 = h.db.prepare('SELECT sha256 FROM media_assets').pluck().get() as string;
    await expect(restored.enrich({ scopeKey, kind: 'asr', sha256 })).rejects.toMatchObject({ code: 'CONTENT_FILTER' });
  });

  it.each(['vision', 'asr'] as const)('stops only the current turn on output-only %s refusal', async kind => {
    const h = await boot();
    const chat = vi.spyOn(h.llm.service, 'chat');
    const asr = vi.spyOn(h.llm.service, 'transcribe');
    if (kind === 'vision') chat.mockRejectedValueOnce(refusal('output'));
    else asr.mockRejectedValueOnce(refusal('output'));
    const attachments = kind === 'vision' ? { images: [image] } : { audios: [audio] };
    const text = '说说雨天的落叶';
    await h.send(groupEvent({ ...attachments, text, messageId: 'out' }));
    expect(h.llm.calls).toHaveLength(0);
    expect(h.db.prepare(`SELECT json_type(meta,'$.modelUse') AS hold, json_type(meta,'$.rejectedMediaShas') AS rejected
      FROM atoms WHERE message_id='out'`).get()).toEqual({ hold: null, rejected: null });
    await h.send(groupEvent({ text: '接着说吧', quoted: { messageId: 'out', text }, replyToId: 'out' }));
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).toContain(text);
    await h.send(groupEvent({ ...attachments, messageId: 'again' }));
    expect(chat.mock.calls.filter(([req]) => req.task === 'vision')).toHaveLength(kind === 'vision' ? 2 : 0);
    expect(asr).toHaveBeenCalledTimes(kind === 'asr' ? 2 : 0);
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).toContain(kind === 'vision' ? '一只橘猫' : h.llm.controller.transcriptReply);
  });

  it('keeps legacy refusals closed without treating every other source of the same bytes as a refusal', async () => {
    const h = await boot();
    const original = await h.media.put({ ...image, scopeKey, visibility: 'group_shared', sourceAtomId: 'legacy' });
    seedAtom(h.db, { id: 'legacy', meta: { modelUse: 'blocked' } });
    await h.send(groupEvent({ images: [image] }));
    expect(h.llm.calls).toHaveLength(0);
    await expect(h.media.enrich({ scopeKey, kind: 'vision', sha256: original.sha256, force: true })).rejects.toMatchObject({ code: 'CONTENT_FILTER' });
    await h.send(privateEvent({ images: [image] }));
    seedAtom(h.db, { id: 'unrelated', scopeKey: dm.scopeKey, visibility: 'private', mediaSha256: original.sha256, meta: { modelUse: 'blocked' } });
    await h.send(privateEvent({ images: [image] }));
    expect(h.llm.calls.map(req => req.task)).toEqual(['vision', 'chat', 'chat']);
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).toContain('一只橘猫');
  });

  it('does not label the other attachment in a rejected batch as a rejected hash', async () => {
    const h = await boot();
    vi.spyOn(h.llm.service, 'transcribe').mockRejectedValueOnce(refusal());
    await h.send(groupEvent({ images: [image], audios: [audio] }));
    await h.send(groupEvent({ images: [image] }));
    expect(h.llm.calls.filter(req => req.task === 'chat')).toHaveLength(1);
    expect(h.media.search(query)).toEqual([]);
  });

  it('records only the refused input when an output refusal occurs alongside it', async () => {
    const h = await boot();
    vi.spyOn(h.llm.service, 'chat').mockRejectedValueOnce(refusal('output'));
    vi.spyOn(h.llm.service, 'transcribe').mockRejectedValueOnce(refusal('input'));
    await h.send(groupEvent({ messageId: 'mixed', images: [image], audios: [audio] }));
    const rejected = h.db.prepare(`SELECT j.value FROM atoms a, json_each(a.meta,'$.rejectedMediaShas') j
      WHERE a.message_id='mixed'`).pluck().all();
    expect(rejected).toEqual([h.db.prepare("SELECT sha256 FROM media_assets WHERE kind='audio'").pluck().get()]);
    expect(h.llm.calls).toHaveLength(0);
  });

  it('treats missing refusal stage as unknown, not as an output-only event or a reason to try native transcription', async () => {
    const h = await boot();
    const asr = vi.spyOn(h.llm.service, 'transcribe').mockRejectedValueOnce({ code: 'CONTENT_FILTER' });
    const fetchVoiceTranscript = vi.fn(async () => 'not authorized');
    const enricher = createInboundEnricher({ media: h.media, fetchVoiceTranscript });
    const ingest = (id: string) => enricher.ingest({ audios: [audio], visibility: 'group_shared',
      impulse: { ...viewer, id, kind: 'message', text: '', receivedAt: Date.now(), skipMemory: true } });
    expect((await ingest('first')).results).toMatchObject([{ kind: 'asr', filtered: true, filterStage: 'unknown' }]);
    expect((await ingest('repeat')).results).toMatchObject([{ kind: 'asr', filtered: true }]);
    expect(asr).toHaveBeenCalledOnce();
    expect(fetchVoiceTranscript).not.toHaveBeenCalled();
  });

  it('withdraws local and published access without transferring it to a new upload or returning the old caption', async () => {
    const h = await boot();
    h.llm.controller.visionReply = JSON.stringify({ caption: '猫咪笑哭原版', isMeme: true, memeConfidence: 0.97 });
    await h.send(groupEvent({ messageId: 'withdraw', images: [image] }));
    const [asset] = h.media.searchMemes(query);
    const sha = asset!.sha256;
    const other = { ...viewer, scopeKey: 'qq:group:200' } as const;
    h.media.changeSharing(sha, scopeKey, 'publish', h.media.sharing(sha, scopeKey)!.version);
    expect(h.media.canSendAsMeme(sha, other)).toBe(true);
    expect(h.ingress.invalidateSource!({ platform: 'onebot', scopeKey, senderId: 'u1', messageId: 'withdraw', kind: 'recall' })).toBe(true);
    h.llm.controller.visionReply = JSON.stringify({ caption: '重新拍摄' });
    await h.send(groupEvent({ messageId: 'new', images: [image], senderId: 'u2' }));
    expect(h.media.get(sha, scopeKey)?.sourceAtomId).toBe(asset!.sourceAtomId);
    expect(h.media.search({ ...query, text: '猫咪' })).toEqual([]);
    expect(await h.media.searchMemesHybrid(query)).toEqual([]);
    expect(h.media.memeDigest(query).total).toBe(0);
    expect(h.media.canSendAsMeme(sha, other)).toBe(false);
    expect(h.media.canSendAsMeme(sha, viewer)).toBe(false);
    expect(h.llm.calls.at(-1)?.task).toBe('chat');
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).not.toContain('猫咪笑哭原版');
    const documentEmbedder = vi.fn(async () => null);
    const vault = createMediaVault({ db: h.db, dataDir: h.ctx.storage.dataDir, documentEmbedder });
    await vault.backfillEmbeddings();
    expect(documentEmbedder).not.toHaveBeenCalled();
  });

  it('rejects a late ASR result after native withdrawal even without an abort signal', async () => {
    const h = await boot();
    await h.send(groupEvent({ messageId: 'voice', audios: [audio] }));
    const [asset] = h.media.search(query);
    const pending = Promise.withResolvers<{ transcript: string }>();
    h.media.registerEnricher('asr', () => pending.promise);
    const task = h.media.enrich({ kind: 'asr', scopeKey, sha256: asset!.sha256, force: true });
    expect(h.ingress.invalidateSource!({ platform: 'onebot', scopeKey, senderId: 'u1', messageId: 'voice', kind: 'recall' })).toBe(true);
    pending.resolve({ transcript: '迟到转写' });
    await expect(task).rejects.toMatchObject({ code: 'MEDIA_HELD' });
    expect(h.media.get(asset!.sha256, scopeKey)?.transcript).toBe(h.llm.controller.transcriptReply);
    expect(h.media.search(query)).toEqual([]);
  });

  it('rechecks private topic restrictions and hidden sources even on cache hits', async () => {
    const h = await boot();
    await h.send(privateEvent({ text: 'ＷＯＲＫ', images: [image] }));
    const search = () => h.media.search({ viewer: dm, scopeKey: dm.scopeKey, visibility: 'private' });
    const [asset] = search();
    expect(h.media.search({ viewer: dm, scopeKey: dm.scopeKey, visibility: 'group_shared' })).toEqual([]);
    const restrict = (enabled: boolean) => h.db.transaction(() => changeMemoryTopic(h.db, dm.scopeKey, '工作', enabled, Date.now())).immediate();
    restrict(true);
    expect(search()).toEqual([]);
    await expect(h.media.enrich({ kind: 'vision', scopeKey: dm.scopeKey, sha256: asset!.sha256 })).rejects.toThrow();
    restrict(false);
    expect(search()).toHaveLength(1);
    h.db.transaction(() => hidePersonalSources(h.db, dm.scopeKey, [asset!.sourceAtomId!], Date.now())).immediate();
    expect(search()).toEqual([]);
  });

  it('passes the trusted current file handle through the live tool and denies a later read after recall', async () => {
    const h = await boot();
    const chat = h.llm.service.chat;
    let assetId = '';
    vi.spyOn(h.llm.service, 'chat').mockImplementationOnce(async request => {
      assetId = h.db.prepare('SELECT sha256 FROM media_assets').pluck().get() as string;
      h.llm.controller.toolCallsQueue.push([{ id: 'open', name: 'read_inbound_file', args: { assetId } }]);
      return chat(request);
    });
    await h.send(groupEvent({ messageId: 'file', files: [{ name: 'notes.txt', data: Buffer.from('ORIGINAL-DOCUMENT'), mime: 'text/plain' }] }));
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).toContain('ORIGINAL-DOCUMENT');
    expect(h.ingress.invalidateSource!({ platform: 'onebot', scopeKey, senderId: 'u1', messageId: 'file', kind: 'recall' })).toBe(true);
    h.llm.controller.toolCallsQueue.push([{ id: 'reopen', name: 'read_inbound_file', args: { assetId } }]);
    await h.send(groupEvent({ messageId: 'later', text: '再读一次' }));
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).not.toContain('ORIGINAL-DOCUMENT');
    expect(await h.media.readInboundFile({ assetId, viewer })).toBeUndefined();
  });

  it('limits the pending exception to the exact current file and scope, and never bypasses consent or withdrawal', async () => {
    const h = await boot();
    const id = 'current-file';
    const file = await h.media.put({ scopeKey, visibility: 'group_shared', sourceAtomId: id, role: 'file', ext: 'txt', data: Buffer.from('notes') });
    seedAtom(h.db, { id, meta: { modelUse: 'pending', sessionOnly: true, inboundMediaShas: [file.sha256] } });
    const read = (currentInputs?: string[], reader: typeof viewer | typeof dm = viewer) =>
      h.media.readInboundFile({ assetId: file.sha256, viewer: reader, currentInputs });
    h.ctx.cognitive.privacy.grantMembership({ uid: dm.uid, scopeKey, alias: 'member' });
    expect(await read()).toBeUndefined();
    expect(await read(['other'])).toBeUndefined();
    expect(await read([id], dm)).toBeUndefined();
    expect((await read([id]))?.asset.sha256).toBe(file.sha256);
    const unrelated = await h.media.put({ scopeKey, visibility: 'group_shared', sourceAtomId: id, role: 'file', ext: 'txt', data: Buffer.from('separate') });
    expect(await h.media.readInboundFile({ assetId: unrelated.sha256, viewer, currentInputs: [id] })).toBeUndefined();
    h.db.prepare(`UPDATE atoms SET meta=json_set(meta,'$.modelUse','recalled') WHERE id=?`).run(id);
    expect(await read([id])).toBeUndefined();
    const local = await h.media.put({ data: Buffer.from('notes'), ext: 'txt', role: 'file', scopeKey: dm.scopeKey, visibility: 'private' });
    expect((await read(undefined, dm))?.asset).toEqual(local);
  });

  it('a current pending file still requires a source, a valid viewer and owner consent', async () => {
    const h = await boot();
    const id = 'owner-file';
    const file = await h.media.put({ scopeKey: dm.scopeKey, visibility: 'private', sourceAtomId: id, role: 'file', ext: 'txt', data: Buffer.from('owner') });
    const read = () => h.media.readInboundFile({ assetId: file.sha256, viewer: dm, currentInputs: [id] });
    expect(await read()).toBeUndefined();
    seedAtom(h.db, { id, scopeKey: dm.scopeKey, visibility: 'private', mediaSha256: file.sha256, meta: { modelUse: 'pending' } });
    expect(await read()).toBeDefined();
    expect(await h.media.readInboundFile({ assetId: file.sha256, viewer: { ...dm, chatType: 'group' }, currentInputs: [id] })).toBeUndefined();
    h.db.transaction(() => hidePersonalSources(h.db, dm.scopeKey, [id], Date.now())).immediate();
    expect(await read()).toBeUndefined();
  });
});
