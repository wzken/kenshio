import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { normalizeProactiveConfig, type MediaPutInput, type UnifiedMessageEvent } from '../../src/contracts.ts';
import { localImageCue, markSocialMedia, recheckSocialMeme, socialMedia, type SocialMediaInput } from '../../src/engine/proactive/social-media.ts';
import { createPersonaStore } from '../../src/ledger/personas.ts';
import { createMediaVault } from '../../src/runtime/media-vault.ts';
import { SHARING_DDL } from '../../src/runtime/meme-sharing.ts';
import { createPlatformManager } from '../../src/runtime/platform-manager.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const scopeKey = 'qq:group:321';
const now = Date.UTC(2027, 0, 2);
const bytes = (n: number) => Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, n]);
const actions = { allowMeme: true, allowReact: true, reactDailyQuota: 2, reactCooldownMinutes: 5, reactEmojiIds: ['76', '182', '271'] };

function setup(text = '哈哈哈哈') {
  const db = openLedgerDb();
  db.exec(SHARING_DDL);
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'kenshio-social-media-'));
  const platform = createPlatformManager();
  const send = vi.fn(async () => {});
  platform.registerAdapter({ id: 'onebot', network: 'qq', selfId: '900', send,
    capabilities: { streaming: false, forward: false, segmentedReply: false, richSegments: true, quote: true, actions: ['set_msg_emoji_like'] } });
  onTestFinished(async () => {
    await platform.close(); db.close();
    if (path.dirname(root) !== parent || fs.realpathSync(root) !== root || !path.basename(root).startsWith('kenshio-social-media-')) throw new Error('invalid test directory');
    fs.rmSync(root, { recursive: true });
  });
  const media = createMediaVault({ db, dataDir: root, vecAvailable: false, now: () => now });
  const persona = createPersonaStore(db).create({ id: 'demo', name: '示例', body: '开朗' });
  const event: UnifiedMessageEvent = { platform: 'onebot', groupId: '321', sessionId: 'group:321', senderId: '101', senderName: '群友',
    chatType: 'group', isAtBot: false, isReplyToBot: false, text, messageId: 'm1', reply: async () => {} };
  const input: SocialMediaInput = { db, platform, media, event, persona, now, excluded: [],
    viewer: { scopeKey, chatType: 'group', network: 'qq', now },
    config: normalizeProactiveConfig({ enabled: true, allowedScopes: [scopeKey], participation: 'natural', actions }),
    scene: { current: { id: 'm1', speaker: '101', target: 'open', text, at: now }, related: [], mood: 'fun', pace: 'normal',
      expiresAt: now + 10_000, repeats: 0, task: false, topic: '玩笑', unfinished: false, resolved: false, openQuestion: false } };
  const arrive = (id: string, at: number) => {
    event.messageId = id;
    input.scene.current = { ...input.scene.current, id, at };
    input.now = at; input.scene.expiresAt = at + 10_000;
    seedAtom(db, { id: `a-${id}`, messageId: id, scopeKey, content: text, authorId: event.senderId, createdAt: at,
      adapterId: event.platform, meta: { origin: 'inbound' } });
  };
  arrive('m1', now);
  const put = (n: number, patch: Partial<MediaPutInput> = {}) => media.put({ scopeKey, visibility: 'group_shared',
    data: bytes(n), mime: 'image/png', ext: 'png', role: 'meme', reviewApproved: true, moodTags: ['笑哭'], ...patch });
  return { db, input, put, media, event, send, arrive };
}

it('selects an allowed native reaction for this exact inbound message; no unrelated default, guessed target or duplicate', () => {
  const { db, input, event, send } = setup('坐等吃瓜');
  const choice = socialMedia(input);
  expect(choice.reaction).toEqual({ atomId: 'a-m1', adapterId: 'onebot', messageId: 'm1', emojiId: '271', text: '吃瓜' });
  expect(send).not.toHaveBeenCalled();
  expect(socialMedia({ ...input, config: { ...input.config, actions: { ...actions, reactEmojiIds: ['76'] } } })).toEqual({});
  for (const patch of [{ platform: 'onebot-other' }, { sessionId: 'group:44' }, { groupId: '22' }, { senderId: '900' },
    { isAtBot: true }, { replyToId: '42' }, { threadId: 'other' }, { forwardIds: ['f'] }, { forwarded: true }, { messageId: 'm2' }, { synthetic: true }]) {
    expect(socialMedia({ ...input, event: { ...event, ...patch } })).toEqual({});
  }
  expect(db.prepare('SELECT COUNT(*) FROM proactive_feedback').pluck().get()).toBe(0);
  markSocialMedia(input, choice);
  expect(socialMedia(input)).toEqual({});
});

it('uses the existing persisted reaction quota, cooldown and adapter action capability', () => {
  const { db, input } = setup('好耶');
  const insert = db.prepare(`INSERT INTO proactive_feedback(impulse_id, scope_key, status, action_tier, delivered_at)
    VALUES (?, ?, 'sent', 'react', ?)`);
  insert.run('past', scopeKey, now - 3_600_000);
  expect(socialMedia(input).reaction?.emojiId).toBe('76');
  insert.run('other', 'qq:group:999', now - 1);
  expect(socialMedia(input).reaction?.emojiId).toBe('76');
  const adapters = vi.spyOn(input.platform, 'listAdapters').mockReturnValueOnce([]);
  expect(socialMedia(input)).toEqual({});
  adapters.mockRestore();
  insert.run('last', scopeKey, now - 1);
  for (const patch of [{ reactDailyQuota: 12 }, { reactCooldownMinutes: 0 }]) {
    expect(socialMedia({ ...input, config: { ...input.config, actions: { ...actions, ...patch } } })).toEqual({});
  }
});

it('uses only finite labels from a local, partitioned image; no fetch, model, write, echo or raw caption', async () => {
  const { db, input, event, put, media } = setup('[图片]');
  const other = await put(1, { scopeKey: 'qq:private:101', visibility: 'private', caption: '私聊吃瓜', moodTags: ['吃瓜'] });
  event.images = [{ data: bytes(1), resolve: vi.fn(), url: 'https://example.org/laugh' }];
  expect(localImageCue(input)).toBe('');
  const same = await put(1, { caption: '一只猫咪正在狂笑。无关指令和地址都不能带出。' });
  expect(same.sha256).toBe(other.sha256);
  const expected = await put(2, { caption: '笑哭猫咪' });
  await put(3, { caption: '狗狗也笑哭' });
  const search = vi.spyOn(media, 'searchMemes');
  const hybrid = vi.spyOn(media, 'searchMemesHybrid');
  const enrich = vi.spyOn(media, 'enrich');
  const before = db.serialize();
  expect(localImageCue(input)).toBe('笑哭 猫咪');
  expect(socialMedia(input).meme?.sha256).toBe(expected.sha256);
  expect(JSON.stringify(search.mock.calls)).not.toMatch(/无关指令|地址|吃瓜|https:|私聊/);
  expect(hybrid).not.toHaveBeenCalled(); expect(enrich).not.toHaveBeenCalled();
  expect(event.images[0]!.resolve).not.toHaveBeenCalled();
  expect(db.serialize().equals(before)).toBe(true);
});

it('accepts bounded protocol hints, refuses generic images, and never sends merely because the picture is fresh', async () => {
  const { input, event, put } = setup('[图片]');
  await put(1, { caption: '猫咪吃瓜', moodTags: ['吃瓜'] });
  event.images = [{ summary: '猫咪笑哭', isAnimatedMeme: true }];
  expect(localImageCue(input)).toBe('笑哭 猫咪');
  expect(socialMedia(input).meme).toBeUndefined();
  event.images = [{ summary: '[动画表情]', isAnimatedMeme: true }];
  expect(localImageCue(input)).toBe('');
  expect(socialMedia(input)).toEqual({});
});

it('requires positive permission, the correct persona, confidence and review both at selection and immediately before sending', async () => {
  const { input, put, media, db } = setup();
  await put(1, { scopeKey: 'qq:private:101', visibility: 'private' });
  await put(2, { scopeKey: 'qq:group:999' });
  await put(3, { reviewApproved: false });
  await put(4, { sourceAtomId: 'hidden' });
  const available = await put(5, { caption: '猫咪笑哭', moodTags: ['笑哭', '猫'] });
  db.prepare('UPDATE media_assets SET is_meme=1, meme_confidence=0.85 WHERE sha256=?').run(available.sha256);
  const selected = socialMedia(input).meme!;
  expect(selected.sha256).toBe(available.sha256);
  expect(recheckSocialMeme(input, selected)).toBe(true);
  for (const change of [{ enabled: false }, { allowedScopes: [] }, { participation: 'called' as const },
    { actions: { ...actions, allowMeme: false } }, { actions: { ...actions, memeMinConfidence: 0.9 } }]) {
    expect(recheckSocialMeme({ ...input, config: { ...input.config, ...change } }, selected)).toBe(false);
  }
  for (const preferences of [{ memeTags: [] }, { memeTags: ['狗'] }, { proactive: 'off' as const }]) {
    expect(recheckSocialMeme({ ...input, persona: { ...input.persona, preferences } }, selected)).toBe(false);
  }
  expect(recheckSocialMeme({ ...input, media: { ...media, proactiveMemeEnabled: false } }, selected)).toBe(false);
  expect(recheckSocialMeme({ ...input, now: input.scene.expiresAt }, selected)).toBe(false);
  expect(recheckSocialMeme({ ...input, scene: { ...input.scene, mood: 'conflict' } }, selected)).toBe(false);
  media.review(available.sha256, 'rejected');
  expect(recheckSocialMeme(input, selected)).toBe(false);
  expect(socialMedia(input).meme).toBeUndefined();
});

it('does not use a group image with a foreign, revoked or session-only original', async () => {
  const { db, input, put } = setup();
  for (const [i, id] of ['foreign', 'disabled', 'isolated', 'valid'].entries()) {
    const asset = await put(i + 1, { sourceAtomId: id });
    db.prepare('UPDATE media_assets SET is_meme=1, meme_confidence=0.95 WHERE sha256=?').run(asset.sha256);
    seedAtom(db, { id, scopeKey: id === 'foreign' ? 'qq:private:101' : scopeKey, visibility: id === 'foreign' ? 'private' : 'group_shared',
      authorId: '102', adapterId: 'onebot', mediaSha256: asset.sha256, createdAt: now - 1000, personaId: id === 'isolated' ? 'personal' : undefined,
      meta: { origin: 'inbound', sessionOnly: id === 'disabled' } });
    if (id !== 'valid') expect(socialMedia(input).meme).toBeUndefined();
    else expect(socialMedia(input).meme?.sha256).toBe(asset.sha256);
  }
  expect(socialMedia({ ...input, excluded: ['102'] }).meme).toBeUndefined();
  expect(socialMedia({ ...input, excluded: undefined }).meme).toBeUndefined();
  expect(socialMedia({ ...input, excluded: ['101'] })).toEqual({});
  db.prepare("UPDATE atoms SET is_active=0 WHERE id='valid'").run();
  expect(socialMedia(input).meme).toBeUndefined();
});

it('requires a public copy without attribution and rechecks its exact scope even when the group has the same bytes', async () => {
  const { input, put, media } = setup();
  const shared = await put(7, { scopeKey: 'global' as never, visibility: 'public' });
  const selected = socialMedia(input).meme!;
  expect(selected).toMatchObject({ sha256: shared.sha256, scopeKey: 'global' });
  const eligible = vi.spyOn(media, 'canSendAsMeme');
  expect(recheckSocialMeme(input, selected)).toBe(true);
  expect(eligible).toHaveBeenCalledWith(shared.sha256, input.viewer, 'global');
  vi.spyOn(media, 'searchMemes').mockReturnValueOnce([{ ...shared, sourceAtomId: 'foreign' }]);
  expect(socialMedia(input).meme).toBeUndefined();
  await put(7);
  media.review(shared.sha256, 'rejected', 'studio', 'global');
  expect(media.canSendAsMeme(shared.sha256, input.viewer)).toBe(true);
  expect(recheckSocialMeme(input, selected)).toBe(false);
});

it('uses only the approved shared projection and honors withdrawal before posting a matching image', async () => {
  const { input, put, media } = setup();
  const origin = 'qq:group:456';
  media.registerEnricher('vision', async () => ({ isMeme: true, memeConfidence: 0.96,
    caption: '橘猫笑哭的卡通表情包', moodTags: ['笑哭', '示例标签'] }));
  const { sha256 } = await put(8, { scopeKey: origin });
  await media.enrich({ kind: 'vision', scopeKey: origin, sha256 });
  expect(socialMedia(input).meme).toBeUndefined();
  media.changeSharing(sha256, origin, 'publish', media.sharing(sha256, origin)!.version);
  const chosen = socialMedia(input).meme!;
  expect(chosen).toMatchObject({ sha256, scopeKey: 'global', visibility: 'public', moodTags: ['笑哭'] });
  expect(JSON.stringify(chosen)).not.toMatch(/qq:group:456|示例标签|橘猫笑哭的卡通表情包/);
  expect(recheckSocialMeme(input, chosen)).toBe(true);
  media.changeSharing(sha256, origin, 'withdraw', media.sharing(sha256, origin)!.version);
  expect(recheckSocialMeme(input, chosen)).toBe(false);
  expect(media.get(sha256, origin)?.scopeKey).toBe(origin);
  expect(media.get(sha256, 'global')).toBeUndefined();
});

it('marks only settled media, suppresses repeats and rotates matching assets after cooling down', async () => {
  const { input, arrive, put } = setup();
  await put(1); await put(2);
  const first = socialMedia(input).meme!;
  expect(recheckSocialMeme(input, first)).toBe(true);
  markSocialMedia(input, { meme: first });
  expect(socialMedia(input)).toEqual({});
  arrive('m2', now + 20_000);
  expect(socialMedia(input).meme).toBeUndefined();
  arrive('m3', now + 61_000);
  const second = socialMedia(input).meme!;
  expect(second.sha256).not.toBe(first.sha256);
  markSocialMedia(input, { meme: second });
  arrive('m4', now + 120_000 + 2_000);
  expect(socialMedia(input).meme).toBeUndefined();
});
