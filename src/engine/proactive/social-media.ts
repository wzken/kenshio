import { createHash } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type {
  MediaAsset, MediaVault, PersonaRecord, PlatformManager, PrivacyViewer, ProactiveConfig, ScopeKey, UnifiedMessageEvent,
} from '../../contracts.ts';
import { learnableAtomSql } from '../../ledger/learning-policy.ts';
import { createPrivacyWall, parseScopeKey } from '../../ledger/privacy.ts';
import { eligibleReviewEvidenceSql } from '../../ledger/review-evidence.ts';
import type { SocialScene } from '../../shared/social.ts';
import { networkOfPlatform } from '../scope.ts';
import { reactionQuotaAllows, type ProactiveReactionTarget } from './actions.ts';

interface CueInput {
  db: Database;
  viewer: PrivacyViewer;
  event: UnifiedMessageEvent;
  persona: PersonaRecord;
  now: number;
}

export interface SocialMediaInput extends CueInput {
  media?: MediaVault;
  platform: PlatformManager;
  config: ProactiveConfig;
  scene: SocialScene;
  /** Group-bound opt-outs from the same, revalidated scene. */
  excluded?: readonly string[];
}

export interface SocialMediaChoice { reaction?: ProactiveReactionTarget; meme?: MediaAsset }

// Local vocabulary only. A caption, a filename or a sticker cannot become a prompt,
// a search request to a provider, an arbitrary reaction id or a message to echo.
const cues = [
  { match: /吃瓜|围观|暗中观察|🍉/u, tags: ['吃瓜', '围观', '暗中观察'], ids: ['271', '269', '127817'] },
  { match: /问号|疑惑|疑问|迷惑|^\?{2,}$|❓|🤔/u, tags: ['疑惑', '问号', '问号脸', '疑问', '迷惑'], ids: ['268', '32', '129300'] },
  { match: /笑死|哈哈|笑哭|爆笑|狂笑|绷不住|大笑|乐死|🤣|😂|😆|\b(?:lol|lmao)\b/iu,
    tags: ['笑哭', '爆笑', '哈哈', '大笑', '狂笑', '搞笑', '开心'], ids: ['182', '283', '128514', '129315'] },
  { match: /好耶|庆祝|恭喜|成功了|终于过了|通关了|太好了|撒花|🎉|🥳/u, tags: ['庆祝', '恭喜', '撒花', '鼓掌'], ids: ['320', '127881', '99', '76', '128077'] },
  { match: /绝了|太棒|真棒|厉害|牛啊|点赞|鼓掌|^6{3,}$|👍|👏/u, tags: ['点赞', '鼓掌', '赞', '厉害'], ids: ['76', '128077', '99', '201'] },
  { match: /惊讶|震惊|不敢相信|居然还有|目瞪口呆|😲|😮/u, tags: ['震惊', '惊讶', '惊呆'], ids: ['0', '128558', '128562'] },
  { match: /捂脸|无语|无奈|尴尬|🤦|😅/u, tags: ['捂脸', '无语', '无奈', '尴尬'], ids: ['264', '174', '128517'] },
  { match: /感谢|谢谢|多谢|辛苦啦|🙏/u, tags: ['感谢', '谢谢', '比心'], ids: ['297', '63', '128591'] },
  { match: /可爱|好萌|萌萌|🥰/u, tags: ['可爱', '卖萌', '萌萌'], ids: ['21', '66', '128525'] },
];
const subjects = [{ name: '猫咪', match: /猫|喵|🐱|😹|\bcat\b/iu }, { name: '狗狗', match: /小狗|狗狗|柴犬|汪汪|🐶|\bdog\b/iu }];
const unsuitable = /不[好想要]?笑|笑不出来|别笑|禁止|不要|别发|别贴|勿扰|严肃|去世|生病|住院|受伤|难过|悲伤|哀悼|救命|崩溃|报警|自杀|霸凌|\d{6,}|https?:\/\//iu;
const normalize = (s: string) => s.slice(0, 512).normalize('NFKC').trim();
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

function matchesTransport({ viewer, event, now }: CueInput) {
  const scope = parseScopeKey(viewer.scopeKey);
  return scope?.chatType === 'group' && viewer.chatType === 'group' && event.chatType === 'group'
    && viewer.network === scope.network && !!event.platform && event.platform !== 'webchat' && networkOfPlatform(event.platform) === scope.network
    && event.groupId === scope.targetId && (!event.scopeKey || event.scopeKey === viewer.scopeKey)
    && (event.sessionId === `group:${scope.targetId}` || event.sessionId === viewer.scopeKey)
    && !event.skipMemory && !event.observeOnly && !event.synthetic && !event.forwarded && !event.mentionsAll && !event.callerId
    && !!event.messageId?.trim() && !!event.senderId?.trim() && event.senderId !== event.botUid
    && Number.isSafeInteger(now) && now >= 0;
}

function sourceWall({ db, viewer, persona }: CueInput, current?: 'current') {
  const wall = createPrivacyWall(db).clause(viewer, 'a', { personaContext: { personaId: persona.id, memoryMode: persona.memoryMode } });
  return { sql: `a.scope_key=? AND a.visibility='group_shared' AND a.kind='utterance' AND a.is_active=1
    AND (${wall.sql}) AND ${learnableAtomSql('a', current)} AND ${eligibleReviewEvidenceSql('a')}
    AND CASE WHEN json_valid(a.meta) THEN json_extract(a.meta,'$.origin')='inbound' END`, params: [viewer.scopeKey, ...wall.params] };
}

type Source = { id: string; sha: string | null; media: string | null; caption: string | null };
function currentSource(input: CueInput) {
  const { db, event, now } = input;
  const wall = sourceWall(input, 'current');
  return db.prepare<unknown[], Source>(`SELECT a.id,a.media_sha256 AS sha,json_extract(a.meta,'$.inboundMediaShas') AS media,
      substr(a.enriched_text,1,512) AS caption FROM atoms a WHERE ${wall.sql}
      AND a.adapter_id=? AND a.message_id=? AND a.author_id=? AND a.created_at BETWEEN ? AND ?
      AND json_extract(a.meta,'$.threadId') IS ?
      ORDER BY a.created_at DESC,a.seq DESC LIMIT 1`)
    .get(...wall.params, event.platform, event.messageId, event.senderId, now - 60_000, now, event.threadId ?? null);
}

function incomingImages(event: UnifiedMessageEvent, row?: Source): Set<string> {
  const hashes = new Set<string>();
  if (row?.sha) hashes.add(row.sha);
  const media: unknown = row?.media && JSON.parse(row.media);
  if (Array.isArray(media)) for (const hash of media.slice(0, 4)) if (typeof hash === 'string') hashes.add(hash);
  if (hashes.size) return hashes;
  for (const image of event.images?.slice(0, 4) ?? []) {
    if (image.data?.byteLength && image.data.byteLength <= 10 * 1024 * 1024) hashes.add(digest(image.data));
  }
  return hashes;
}

/** Already available labels only: no image resolution, URL access, enrichment or collection. */
export function localImageCue(input: CueInput): string {
  try {
    const { db, viewer, event } = input;
    if (!event.images?.length || event.files?.length || event.audios?.length || !matchesTransport(input)) return '';
    const parts = event.images.slice(0, 4).map(image => normalize(image.summary ?? ''));
    const source = currentSource(input);
    if (source) {
      parts.push(normalize(source.caption ?? ''));
      const hashes = incomingImages(event, source);
      if (hashes.size) {
        const wall = createPrivacyWall(db).clause(viewer, 'm', { visibilityOnly: true });
        const labels = db.prepare<unknown[], string>(`SELECT substr(coalesce(m.caption,''),1,256)||' '||substr(m.mood_tags,1,256)
          FROM media_assets m WHERE m.sha256 IN (SELECT value FROM json_each(?)) AND m.scope_key=?
          AND m.visibility='group_shared' AND (${wall.sql}) AND m.kind='image' AND m.review_status='approved'
          AND (m.source_atom_id IS NULL OR m.source_atom_id=?) LIMIT 4`).pluck()
          .all(JSON.stringify([...hashes]), viewer.scopeKey, ...wall.params, source.id);
        parts.push(...labels.map(normalize));
      }
    }
    const text = parts.join(' ');
    if (unsuitable.test(text)) return '';
    const mood = cues.find(cue => cue.match.test(text));
    const subject = subjects.find(item => item.match.test(text));
    return [mood?.tags[0], subject?.name].filter(Boolean).join(' ');
  } catch { return ''; }
}

// No transcript or user profile: only a bounded local record of settled send targets.
type Seen = { message: string; at: number; sha?: string };
const recent = new WeakMap<Database, Map<ScopeKey, Seen[]>>();

/** Mark irreversible reaction attempts / settled image sends, never selection or preview. */
export function markSocialMedia({ db, viewer, event, now }: SocialMediaInput, choice: SocialMediaChoice): void {
  if (!event.messageId || (!choice.meme && !choice.reaction)) return;
  const scopes = recent.get(db) ?? new Map<ScopeKey, Seen[]>();
  const previous = scopes.get(viewer.scopeKey) ?? [];
  scopes.delete(viewer.scopeKey);
  if (scopes.size >= 512) scopes.delete(scopes.keys().next().value!);
  scopes.set(viewer.scopeKey, [...previous.slice(-15), { message: digest(event.messageId), at: now, sha: choice.meme?.sha256 }]);
  recent.set(db, scopes);
}

function approvedSource(input: SocialMediaInput, asset: MediaAsset) {
  // A shared publication never carries the source message or its author.
  if (String(asset.scopeKey) === 'global' && asset.sourceAtomId !== undefined) return false;
  if (!asset.sourceAtomId) return asset.sourceAtomId === undefined;
  if (!input.excluded) return false;
  // Promotion of a group image into the public library does not grant permission
  // to revive a different chat's private, hidden or unrelated conversation.
  const wall = sourceWall(input);
  const row = input.db.prepare<unknown[], { author: string }>(`SELECT a.author_id AS author FROM atoms a
    WHERE a.id=? AND ${wall.sql} AND a.adapter_id=? AND a.created_at<=?
    AND (a.media_sha256=? OR EXISTS (SELECT 1 FROM json_each(a.meta,'$.inboundMediaShas') WHERE value=?))`)
    .get(asset.sourceAtomId, ...wall.params, input.event.platform, input.now, asset.sha256, asset.sha256);
  return !!row?.author && !input.excluded.includes(row.author);
}

function selectMeme(input: SocialMediaInput, source: Source, cue: typeof cues[number], text: string, seen: Seen[]) {
  const { config, media, event, viewer, persona, now } = input;
  if (!media?.proactiveMemeEnabled || config.actions?.allowMeme !== true || persona.preferences?.memeTags?.length === 0) return;
  const threshold = config.actions.memeMinConfidence ?? 0.5;
  const tags = persona.preferences?.memeTags;
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1 || seen.some(r => r.sha && now - r.at < 60_000)) return;
  const excluded = incomingImages(event, source);
  for (const r of seen.filter(r => r.sha).slice(-3)) excluded.add(r.sha!);
  const subject = subjects.find(item => item.match.test(text));
  const query = [...cue.tags, ...(subject ? [subject.name] : [])].join(' ');
  const candidates = media.searchMemes({ text: query, moodTags: cue.tags, scopeKey: viewer.scopeKey, viewer, limit: 12, minScore: threshold });
  let best: MediaAsset | undefined, bestScore = 0;
  for (const asset of candidates) {
    if (asset.kind !== 'image' || asset.role !== 'meme' || asset.reviewStatus !== 'approved' || asset.isMeme === false
      || !/^[a-f0-9]{64}$/u.test(asset.sha256) || excluded.has(asset.sha256) || asset.sourceAtomId === source.id
      || !((asset.scopeKey === viewer.scopeKey && asset.visibility === 'group_shared')
        || (String(asset.scopeKey) === 'global' && asset.visibility === 'public'))
      || (tags && !asset.moodTags.some(tag => tags.includes(tag)))) continue;
    const exact = asset.moodTags.some(tag => cue.tags.includes(normalize(tag)));
    const caption = normalize(asset.caption ?? '');
    if ((!exact && !cue.match.test(caption)) || unsuitable.test([caption, ...asset.moodTags, asset.ocrText].join(' '))) continue;
    // Explicitly approved library uploads may have no vision score. Only a direct
    // tag match meets the baseline then; a stricter minimum requires a real score.
    const confidence = asset.memeConfidence ?? (!asset.sourceAtomId && exact && asset.isMeme === undefined && !asset.isAnimatedMeme ? 0.5 : 0);
    if (!Number.isFinite(confidence) || confidence < threshold || confidence > 1 || confidence <= 0
      || !media.canSendAsMeme(asset.sha256, viewer, asset.scopeKey) || !approvedSource(input, asset)) continue;
    const score = (exact ? 2 : 0) + (subject?.match.test([caption, ...asset.moodTags].join(' ')) ? 1 : 0) + confidence;
    if (score > bestScore) { best = asset; bestScore = score; }
  }
  return best;
}

/** Return only executable local candidates. Global policy, opportunity and
 * persona decisions are still required in the runner; no action is sent here. */
export function socialMedia(input: SocialMediaInput): SocialMediaChoice {
  try {
    const { db, config, viewer, event, platform, scene, persona, now } = input;
    const { current } = scene;
    const { scopeKey } = viewer;
    if (!matchesTransport(input) || config.enabled !== true || !config.allowedScopes.includes(scopeKey) || input.excluded?.includes(event.senderId)
      || !['natural', 'lively'].includes(config.participation ?? '') || persona.preferences?.proactive === 'off'
      || (config.suppressedUntil ?? 0) > now || (config.actions?.allowReact !== true && config.actions?.allowMeme !== true)
      || current.bot || current.target !== 'open' || current.id !== event.messageId || current.speaker !== event.senderId
      || !Number.isSafeInteger(scene.expiresAt) || now >= scene.expiresAt || !Number.isSafeInteger(current.at) || current.at > now
      || scene.task || scene.unfinished || scene.resolved || (scene.mood !== 'fun' && scene.mood !== 'neutral')
      || event.quoted || event.replyToId || event.forwardIds?.length || event.isAtBot || event.isReplyToBot
      || event.files?.length || event.audios?.length || platform.scopeKeyForSession(event.platform, event.sessionId) !== scopeKey) return {};
    const adapter = platform.listAdapters().find(a => a.id === event.platform && a.network === viewer.network);
    if (!adapter || adapter.selfId === event.senderId) return {};
    const seen = recent.get(db)?.get(scopeKey)?.filter(r => now - r.at < 30 * 60_000) ?? [];
    const message = digest(event.messageId!);
    if (seen.some(r => r.message === message)) return {};
    const text = normalize(`${event.text} ${localImageCue(input)}`);
    if (unsuitable.test(text)) return {};
    const cue = cues.find(item => item.match.test(text));
    if (!cue) return {};
    const source = currentSource(input);
    if (!source) return {};
    const result: SocialMediaChoice = {};
    if (config.actions?.allowReact === true && adapter.capabilities.actions.includes('set_msg_emoji_like')) {
      const emojiId = cue.ids.find(id => config.actions?.reactEmojiIds?.includes(id));
      if (emojiId && reactionQuotaAllows({ db, scopeKey, now, config })) {
        result.reaction = { atomId: source.id, adapterId: event.platform, messageId: event.messageId!, emojiId, text: cue.tags[0]! };
      }
    }
    if (adapter.capabilities.nativeImages || adapter.capabilities.richSegments) {
      const meme = selectMeme(input, source, cue, text, seen);
      if (meme) result.meme = meme;
    }
    return result;
  } catch { return {}; }
}

/** Re-run matching to reject a changed approval, scope, asset, tag filter or scene. */
export function recheckSocialMeme(input: SocialMediaInput, meme: MediaAsset): boolean {
  const fresh = socialMedia(input).meme;
  return !!fresh && fresh.sha256 === meme.sha256 && fresh.scopeKey === meme.scopeKey && fresh.ext === meme.ext;
}
