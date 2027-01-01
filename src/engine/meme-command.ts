import fs from 'node:fs';
import path from 'node:path';
import { pluginLogger } from '../plugin-kit.ts';
import type { Context, ToolCallContext } from '../contracts.ts';
import { parseScopeKey } from '../ledger/scope-key.ts';
import type { ScopedMediaVault } from '../runtime/media-vault.ts';
import { fetchPublicHttp, readResponseBytesBounded } from '../runtime/net-guard.ts';
import { scopeKeyOf } from './scope.ts';

/**
 * 内核 `/偷图` / `/存表情` 斜杠指令（0-token 控制面）。
 *
 * - 只处理被引用消息里的图片。Bot 管理员可在本会话收藏，不能覆盖已有的拒绝或待审决定。
 * - 聊天指令不授予跨群许可。发布经审核的通用表情须在控制台单独确认。
 * - 远程图片下载走 net-guard 私网判定 + 体积/格式校验，绝不读取任意本地路径。
 */

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TAGS = 8;
const MAX_TAG_CHARS = 24;
const PUBLIC_HINTS = new Set(['公共', '公开', 'public', 'global', '全库']);

type MemeVaultLike = Pick<ScopedMediaVault, 'put' | 'get' | 'setRole' | 'review'>;

function imageType(data: Uint8Array): { ext: string; mime: string } | undefined {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (data.length >= 6 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) {
    return { ext: 'gif', mime: 'image/gif' };
  }
  if (
    data.length >= 12 &&
    data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 &&
    data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return undefined;
}

async function downloadImage(url: string): Promise<{ data: Uint8Array; ext: string; mime: string } | undefined> {
  const signal = AbortSignal.timeout(10_000);
  const resp = await fetchPublicHttp(url, { signal }).catch(() => undefined);
  if (!resp) return undefined;
  try {
    if (!resp.ok) return undefined;
    const data = await readResponseBytesBounded(resp, MAX_IMAGE_BYTES, signal).catch(() => undefined);
    if (!data || data.byteLength === 0) return undefined;
    const type = imageType(data);
    return type ? { data, ...type } : undefined;
  } finally {
    if (!resp.bodyUsed) void resp.body?.cancel().catch(() => {});
  }
}

function parseArgs(raw: string): { tags: string[]; publicScope: boolean } {
  const tokens = raw.replace(/^\/?(偷图|存表情)\s*/i, '').split(/[\s,，]+/).filter(Boolean);
  const publicScope = tokens.some((token) => PUBLIC_HINTS.has(token.toLowerCase()));
  const tags = tokens
    .filter((token) => !PUBLIC_HINTS.has(token.toLowerCase()))
    .map((token) => token.slice(0, MAX_TAG_CHARS))
    .filter(Boolean)
    .slice(0, MAX_TAGS);
  return { tags, publicScope };
}

function replyText(tags: readonly string[], requestedPublic: boolean, canSend: boolean, group: boolean): string {
  return [
    '已收藏为表情包（当前会话可见，已过审）。',
    requestedPublic ? group ? '未公开。通用表情需在控制台「媒体与表情包」中单独确认共享。' : '未公开。私聊图片不参与群间共享。' : '',
    tags.length > 0 ? `情绪标签：${tags.join('、')}。` : '',
    canSend ? '之后可以用「发个表情」让它按语义挑图。' : '',
  ].filter(Boolean).join('\n');
}

export function registerMemeCommand(ctx: Context, options: { dataDir: string; sendMemeEnabled?: boolean }): void {
  if (typeof ctx.pipeline?.registerTool !== 'function') return;
  const log = pluginLogger(ctx, 'meme-command');

  const execute = async (input: Record<string, unknown>, call: ToolCallContext): Promise<string> => {
    const event = call.event;
    if (!event) return '当前没有会话上下文，无法收藏表情。';
    const media = ctx.get('media') as MemeVaultLike | undefined;
    if (!media) return '媒体资产库尚未就绪，请稍后再试。';
    const scopeKey = scopeKeyOf(event);
    const scope = parseScopeKey(scopeKey);
    const principal = { platform: event.platform, senderId: event.senderId };
    const permitted = () => {
      try {
        return !call.signal.aborted && !event.forwarded && !event.forwardIds?.length && !event.synthetic && !event.observeOnly
          && !!scope && scope.network !== 'persona' && scope.targetId !== 'unknown' && scope.chatType === event.chatType
          && scopeKeyOf(event) === scopeKey && scopeKeyOf({ ...event, scopeKey: undefined }) === scopeKey
          && event.senderId === principal.senderId && event.platform === principal.platform
          && ctx.get('media') === media && ctx.get('auth')?.isAdmin(principal) === true;
      } catch { return false; }
    };
    const denied = '无法核对会话或管理员权限，请由 Bot 管理员直接在原会话引用图片。';
    if (!permitted()) return denied;
    let quotedImages: Array<{ url?: string; path?: string }> = [...(event.quoted?.images ?? [])];
    // 斜杠在引用正文展开前执行：这里按需解析一次被引用消息（带超时，失败即提示用法）。
    if (quotedImages.length === 0 && event.replyToId && ctx.platform?.resolveReplyMessage) {
      try {
        const reply = await ctx.platform.resolveReplyMessage(event.platform, event.replyToId, { timeoutMs: 5_000 });
        quotedImages = (reply?.images ?? []).map((image) => ({ url: image }));
      } catch {
        quotedImages = [];
      }
    }
    if (quotedImages.length === 0) {
      return '请引用一条含图消息，再发送 /偷图 [情绪标签]（或 /存表情）。';
    }
    const raw = typeof input._raw === 'string' ? input._raw : typeof input.input === 'string' ? input.input : '';
    const { tags, publicScope: explicitPublic } = parseArgs(raw);

    let payload: { data: Uint8Array; ext: string; mime: string } | undefined;
    for (const image of quotedImages.slice(0, 3)) {
      if (!permitted()) return denied;
      if (image.url) {
        payload = await downloadImage(image.url).catch(() => undefined);
      } else if (image.path) {
        // 本地路径只允许落在 data/ 内（适配器下载缓存），防止斜杠指令变成任意文件读取器。
        const abs = path.resolve(image.path);
        const root = path.resolve(options.dataDir);
        const rel = path.relative(root, abs);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          try {
            const data = new Uint8Array(fs.readFileSync(abs));
            const type = imageType(data);
            if (type && data.byteLength <= MAX_IMAGE_BYTES) payload = { data, ...type };
          } catch {
            /* 文件不存在：继续尝试下一张 */
          }
        }
      }
      if (payload) break;
    }
    if (!payload) return '没能读取到引用消息里的图片（地址不可访问或格式不支持），请换一张再试。';

    const isGroup = event.chatType === 'group';
    const visibility = isGroup ? 'group_shared' : 'private';
    try {
      if (!permitted()) return denied;
      const inserted = await media.put({
        data: payload.data,
        ext: payload.ext,
        mime: payload.mime,
        role: 'meme',
        scopeKey,
        visibility,
        reviewApproved: true,
        moodTags: tags,
      });
      if (!permitted()) return denied;
      let asset = media.get(inserted.sha256, scopeKey);
      if (!asset || asset.scopeKey !== scopeKey || asset.visibility !== visibility || asset.kind !== 'image') return denied;
      if (asset.reviewStatus !== 'approved') return '此图已被拒绝或仍在待审，未更改审核或共享状态。请在控制台核对。';
      // Only a previously approved ordinary image may be explicitly collected.
      // setRole resets review to pending. Do not apply this approval to earlier pending memes.
      if (asset.role !== 'meme') {
        if (asset.role !== 'ephemeral' && asset.role !== 'pinned') return '请引用一张普通图片。';
        asset = media.setRole(asset.sha256, 'meme', scopeKey);
        asset = media.review(asset.sha256, 'approved', principal.senderId, scopeKey);
      }
      log.info(`/偷图 ${asset.sha256.slice(0, 12)} scope=${scopeKey}`);
      return replyText(asset.moodTags, explicitPublic, options.sendMemeEnabled !== false, isGroup);
    } catch (err) {
      log.warn(`收藏表情失败：${err instanceof Error ? err.message : String(err)}`);
      return '收藏表情失败：图片可能超过 8MB 或存储暂不可用，请稍后重试。';
    }
  };

  for (const [name, slash] of [['kernel_meme_save', '偷图'], ['kernel_meme_save_alias', '存表情']] as const) {
    ctx.pipeline.registerTool({
      name,
      slashCommand: slash,
      slashOnly: true,
      scope: 'all',
      adminOnly: true,
      resident: false,
      timeoutMs: 15_000,
      description: '引用一条含图消息，把图片收藏为表情包（仅 Bot 管理员；可附情绪标签）',
      parameters: { type: 'object', properties: { input: { type: 'string', description: '可选情绪标签' } } },
      execute: (args, call) => execute(args as Record<string, unknown>, call),
    });
  }
}
