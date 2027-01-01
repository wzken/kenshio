import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBuiltinToolRegistry, turnMemePermitted } from '../../src/engine/builtin-tools.ts';
import { createMediaVault } from '../../src/runtime/media-vault.ts';
import { installMemeSharing } from '../../src/runtime/meme-sharing.ts';
import { createLiveHarness, groupEvent, type LiveHarness } from './live-harness.ts';

/**
 * MEDIA-04 / ENGINE-04：自主发图端到端闭环。
 *
 * 真实装配（storage/账本/MediaVault/actor/8 节点 runner/effects/deliver），
 * 只把模型换成"先调 send_meme、再给最终文本"的脚本，
 * 断言最终 `OutboundMessage.content.images` 真的带上了本地图片路径。
 */
describe('LIVE 自主发图闭环（send_meme → reason-loop → turn-runner → deliver）', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) cleanups.pop()!();
  });

  async function harness(options?: Parameters<typeof createLiveHarness>[0]): Promise<LiveHarness> {
    const created = await createLiveHarness(options);
    cleanups.push(() => created.close());
    return created;
  }

  /** 入库一张已审核表情包，返回其本地 blob 绝对路径。 */
  async function seedMeme(h: LiveHarness): Promise<string> {
    const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9]);
    const asset = await h.media.put({
      data: bytes,
      mime: 'image/png',
      ext: 'png',
      role: 'meme',
      scopeKey: 'global' as never,
      visibility: 'public',
      reviewApproved: true,
      caption: '橘猫点赞',
      moodTags: ['开心', '猫'],
    });
    return h.media.blobPath(asset.sha256, asset.ext);
  }

  it('MEDIA-04: send_meme 产出的本地图片进入 OutboundMessage.content.images', async () => {
    const h = await harness();
    const blob = await seedMeme(h);
    h.llm.controller.toolCallsQueue.push([
      { id: 'meme-1', name: 'send_meme', args: { mood: '开心' } },
    ]);
    h.llm.controller.reply = '好耶，给你比个大拇指';

    await h.send(groupEvent({ text: '夸夸我', messageId: 'm-meme-1', groupId: '101', sessionId: 'group:101' }));
    await h.waitFor(() => h.delivered.length > 0);

    const content = h.delivered[0]!.content as { text?: string; images?: string[] };
    expect(content.images).toEqual([blob]);
    expect(content.text).toContain('大拇指');
  });

  it('MEDIA-04: 空文本 + 1 张图仍能投递纯表情包，不被空文本守卫吞掉', async () => {
    const h = await harness();
    const blob = await seedMeme(h);
    h.llm.controller.toolCallsQueue.push([
      { id: 'meme-2', name: 'send_meme', args: { mood: '开心' } },
    ]);
    // 模型在本轮结束时不写任何文字：只剩表情包。
    h.llm.controller.reply = '';

    await h.send(groupEvent({ text: '来个表情', messageId: 'm-meme-2', groupId: '102', sessionId: 'group:102' }));
    await h.waitFor(() => h.delivered.length > 0);

    const content = h.delivered[0]!.content as { text?: string; images?: string[] };
    expect(content.images).toEqual([blob]);
    expect((content.text ?? '').trim()).toBe('');
  });

  it('MEDIA-04: 单轮最多 1 张图，第二次 send_meme 被拒绝且不产生第二张', async () => {
    const h = await harness();
    const blob = await seedMeme(h);
    h.llm.controller.toolCallsQueue.push([
      { id: 'meme-3a', name: 'send_meme', args: { mood: '开心' } },
      { id: 'meme-3b', name: 'send_meme', args: { mood: '开心' } },
    ]);
    h.llm.controller.reply = '就发一张';

    await h.send(groupEvent({ text: '再来一张', messageId: 'm-meme-3', groupId: '103', sessionId: 'group:103' }));
    await h.waitFor(() => h.delivered.length > 0);

    const content = h.delivered[0]!.content as { images?: string[] };
    expect(content.images).toEqual([blob]);
  });

  it('keeps the shared source text out of send_meme and drops approval after a real withdrawal', async () => {
    const { ctx, db } = await harness();
    installMemeSharing(ctx.storage);
    const media = createMediaVault({ db, dataDir: ctx.storage.dataDir, privacy: ctx.cognitive.privacy });
    const registry = createBuiltinToolRegistry({ db, media, privacy: ctx.cognitive.privacy });
    const origin = 'qq:group:800';
    const data = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 99]);
    const { sha256 } = await media.put({ data, mime: 'image/png', role: 'meme', scopeKey: origin,
      visibility: 'group_shared', reviewApproved: true });
    media.registerEnricher('vision', async () => ({ isMeme: true, memeConfidence: 0.98,
      caption: '橘猫竖起大拇指的卡通表情包', moodTags: ['开心', '本地标签'] }));
    await media.enrich({ kind: 'vision', scopeKey: origin, sha256 });
    const event = groupEvent({ groupId: '108', sessionId: 'group:108' });
    const call = { event, signal: new AbortController().signal };
    expect((await registry.execute('send_meme', { mood: '开心' }, call)).ok).toBe(false);
    media.changeSharing(sha256, origin, 'publish', media.sharing(sha256, origin)!.version);
    const chosen = await registry.execute('send_meme', { mood: '开心' }, call);
    expect(chosen.ok).toBe(true);
    expect(JSON.stringify(chosen.content)).not.toMatch(/本地标签|橘猫竖起|qq:group:800/);
    expect(turnMemePermitted(event, media)).toBe(true);
    media.changeSharing(sha256, origin, 'withdraw', media.sharing(sha256, origin)!.version);
    expect(turnMemePermitted(event, media)).toBe(false);
  });

  it.each(['generation', 'decoration'])('blocks a revoked public selection during %s despite a local copy of the same hash', async step => {
    const h = await harness();
    const blob = await seedMeme(h);
    const sha = blob.split('/').at(-1)!.split('.')[0]!;
    const group = step === 'generation' ? '106' : '107';
    const scopeKey = `qq:group:${group}` as const;
    const revoke = async () => {
      h.media.review(sha, 'rejected', 'studio', 'global');
      await h.media.put({ data: await h.media.readBlob(h.media.get(sha, 'global')!), ext: 'png', mime: 'image/png',
        role: 'meme', scopeKey, visibility: 'group_shared', reviewApproved: true, moodTags: ['猫'] });
    };
    const observed = vi.fn();
    h.ctx.on('bot/after-llm', async (_req, reply) => {
      observed(reply);
      if (step === 'decoration') await revoke();
    });
    const generate = h.llm.service.chat;
    let calls = 0;
    vi.spyOn(h.llm.service, 'chat').mockImplementation(async request => {
      if (++calls === 2 && step === 'generation') await revoke();
      return generate(request);
    });
    h.llm.controller.toolCallsQueue.push([{ id: 'pick', name: 'send_meme', args: { mood: '开心' } }]);
    await h.send(groupEvent({ text: '发个开心的表情', messageId: `pick-${group}`, groupId: group, sessionId: `group:${group}` }));
    expect(calls).toBe(2);
    expect(observed).toHaveBeenCalledOnce();
    if (step === 'generation') expect(JSON.stringify(observed.mock.calls)).not.toContain(blob);
    else expect(JSON.stringify(observed.mock.calls)).toContain(blob);
    expect(h.media.canSendAsMeme(sha, { scopeKey, chatType: 'group', network: 'qq' })).toBe(true);
    expect(h.delivered).toHaveLength(0);
    expect(h.db.prepare('SELECT error FROM turn_traces').pluck().get()).toBe('meme_permission_changed');
    expect(h.db.prepare('SELECT count(*) FROM effect_outbox').pluck().get()).toBe(0);
  });
});
