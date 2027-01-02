import { randomUUID } from 'node:crypto';
import type {
  Context,
  InboundMedia,
  InboundMessage,
  PipelineService,
  PlatformManager,
  ReplyContent,
  UnifiedMessageEvent,
} from '../contracts.ts';
import type { TurnRunner } from './turn-runner.ts';
import { noteGroupArrival } from './social-arrival.ts';
import { networkOfPlatform, scopeKeyOf } from './scope.ts';
import { parseScopeKey } from '../ledger/scope-key.ts';
import { handOffToActor, updateWork } from '../runtime/update-idle.ts';
import type { IngressResult, SourceInvalidation, TurnIngress } from './contracts.ts';
import {
  replaceOutboundContent,
  replacementForBlockedOutbound,
  reviewOutboundContent,
  reviewOutboundText,
  type OutboundSafetyPolicy,
} from './outbound-safety.ts';

/**
 * 入站统一入口。
 *
 * 顺序（不可调换）：
 * 1. `pipeline.handleControl`：SafetyGate → 斜杠直通（0-token，不写 atoms）；
 * 2. `platform.ingest`：幂等/自回环/媒体校验（单点防护）；
 * 3. `platform.onInbound → deliver → runner.submit`：进入 8 节点状态图。
 *
 * v2.1.11 起 v1 `pipeline.dispatch` 已删除：入站只有这一条主链，没有双轨回滚。
 */

export interface IngressOptions {
  ctx: Context;
  platform: PlatformManager;
  pipeline: PipelineService;
  runner: TurnRunner;
  /** 单条消息最多携带的媒体数（防止一条消息拖垮富化预算）。 */
  maxMediaPerMessage?: number;
  log?: { info(message: string): void; warn(message: string, error?: unknown): void };
}

export type Ingress = TurnIngress;

interface PendingIngress {
  event: UnifiedMessageEvent;
  signal?: AbortSignal;
  onTurnStart?: () => void;
  receipt?: IngressResult;
  interrupt?: AbortController;
  handedOff?: boolean;
}

const sourcePlatform = /^(?:onebot|telegram)(?:-[a-z][a-z0-9_]{0,23})?$/u;

// 只认适配器提供的原始地址，不从正文、引用、raw 或 Actor 的用户分区推测来源。
function sourceKey({ platform, scopeKey, senderId, messageId, threadId }: Omit<SourceInvalidation, 'kind'>): string | undefined {
  const scope = parseScopeKey(scopeKey);
  if (!scope || typeof platform !== 'string' || !sourcePlatform.test(platform) || networkOfPlatform(platform) !== scope.network
    || scope.targetId === 'unknown' || scope.targetId.includes(':') || typeof senderId !== 'string' || !senderId.trim()
    || typeof messageId !== 'string' || !messageId.trim() || (scope.chatType === 'private' && senderId !== scope.targetId)
    || (threadId !== undefined && (typeof threadId !== 'string' || !threadId.trim()
      || (scope.chatType === 'private' && (!platform.startsWith('telegram') || !/^[1-9]\d*$/.test(threadId)
        || !Number.isSafeInteger(Number(threadId))))))) return;
  return JSON.stringify([platform, scopeKey, senderId, messageId, threadId]);
}

function originalSource(event: UnifiedMessageEvent): string | undefined {
  const { platform, chatType, senderId, messageId, threadId } = event;
  if (event.synthetic || event.humanInput || event.callerId || event.onScheduledContext || senderId === event.botUid
    || (chatType === 'private' && event.groupId !== undefined)
    || !messageId || !sourcePlatform.test(platform)) return;
  const target = chatType === 'group' ? event.groupId : senderId;
  const scopeKey = scopeKeyOf(event);
  if (!target || scopeKey !== `${networkOfPlatform(platform)}:${chatType}:${target}`
    || (event.sessionId !== `${chatType}:${target}` && event.sessionId !== scopeKey)) return;
  return sourceKey({ platform, scopeKey, senderId, messageId, threadId });
}

const DEFAULT_MAX_MEDIA = 4;

function toOutbound(content: ReplyContent): { text?: string; images?: string[]; records?: string[] } {
  if (typeof content === 'string') return { text: content };
  return {
    ...(content.text ? { text: content.text } : {}),
    ...(content.images?.length ? { images: [...content.images] } : {}),
    ...(content.records?.length ? { records: [...content.records] } : {}),
  };
}

type InboundMediaLike = InboundMedia & {
  name?: string;
  kind?: 'image' | 'audio' | 'video' | 'file';
};

function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop()?.trim() ?? '';
  return base.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200) || '未命名文件';
}

function extOfName(name: string): string | undefined {
  const match = /\.([a-zA-Z0-9]{1,8})$/.exec(name);
  return match?.[1]?.toLowerCase();
}

/** 适配器事件 → 平台入站媒体（图片只带 URL；语音可带 URL 或转码后的字节）。 */
function mediaFromEvent(event: UnifiedMessageEvent, limit: number): InboundMedia[] {
  const media: InboundMediaLike[] = [];
  for (const image of event.images ?? []) {
    if (media.length >= limit) break;
    // 表情包线索必须原样透传到 MediaVault：丢了它就只能靠 Vision 单点判定。
    const memeHint = {
      ...(image.isAnimatedMeme === true ? { isAnimatedMeme: true } : {}),
      ...(image.summary ? { summary: image.summary } : {}),
      ...(image.sourceKind ? { sourceKind: image.sourceKind } : {}),
    };
    if (image.data?.byteLength) {
      media.push({
        data: image.data,
        ...(image.mime ? { mime: image.mime } : {}),
        ...(image.ext ? { ext: image.ext } : {}),
        ...memeHint,
      });
      continue;
    }
    const url = image.url?.trim();
    if (!url || !/^https?:\/\//i.test(url)) continue;
    media.push({ url, ...memeHint });
  }
  for (const audio of event.audios ?? []) {
    if (media.length >= limit) break;
    if (audio.data?.byteLength || audio.url || audio.resolve) media.push(audio);
  }
  for (const file of event.files ?? []) {
    if (media.length >= limit) break;
    if (!file.data?.byteLength) continue;
    const name = safeFileName(file.name);
    const ext = extOfName(name);
    media.push({
      data: file.data,
      ...(file.mime ? { mime: file.mime } : {}),
      ...(ext ? { ext } : {}),
      kind: 'file',
      name,
    });
  }
  return media;
}

/** 兜底：当 ingest 由内核以外的路径直接调用时，用 InboundMessage 合成最小事件。 */
function eventFromInbound(inbound: InboundMessage, platform: PlatformManager): UnifiedMessageEvent {
  const parts = String(inbound.scopeKey).split(':');
  const chatType = inbound.chatType;
  const targetId = parts.slice(2).join(':') || inbound.targetId;
  const sessionId = /^(?:onebot|telegram)-[a-z][a-z0-9_]{0,23}$/.test(inbound.adapterId)
    ? inbound.scopeKey : chatType === 'group' ? `group:${targetId}` : `private:${inbound.senderId}`;
  const media = inbound.media as InboundMediaLike[];
  const isAudio = (item: InboundMediaLike): boolean => {
    const mime = item.mime?.toLowerCase() ?? '';
    const ext = item.ext?.toLowerCase() ?? '';
    return mime.startsWith('audio/') || ['mp3', 'wav', 'ogg', 'flac', 'm4a', 'amr', 'silk'].includes(ext);
  };
  const images = media
    .filter((item) => item.kind !== 'file' && Boolean(item.url) && !isAudio(item))
    .map((item) => ({ url: item.url! }));
  const audios = media.filter((item) => item.kind !== 'file' && isAudio(item));
  const files = media
    .filter((item) => item.kind === 'file' && Boolean(item.data?.byteLength))
    .map((item) => {
      const ext = item.ext?.trim().toLowerCase();
      const name = safeFileName(item.name ?? (ext ? `文件.${ext}` : '未命名文件'));
      return {
        name,
        data: item.data!,
        ...(item.mime ? { mime: item.mime } : {}),
      };
    });
  return {
    platform: inbound.adapterId,
    chatType,
    sessionId,
    scopeKey: inbound.scopeKey,
    ...(chatType === 'group' ? { groupId: targetId } : {}),
    messageId: inbound.messageId,
    senderId: inbound.senderId,
    senderName: inbound.senderName ?? inbound.senderId,
    ...(inbound.senderRole ? { senderRole: inbound.senderRole } : {}),
    // InboundMessage 没有真人或定向提及证明，不能据此授权群控、上下文操作等。
    synthetic: true,
    isAtBot: false,
    isReplyToBot: false,
    text: inbound.text,
    ...(inbound.replyToId ? { replyToId: inbound.replyToId } : {}),
    ...(inbound.forwardIds?.length ? { forwardIds: [...inbound.forwardIds] } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(audios.length > 0 ? { audios } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(inbound.raw !== undefined ? { raw: inbound.raw } : {}),
    reply: async (content) => {
      await platform.deliver({ adapterId: inbound.adapterId, scopeKey: inbound.scopeKey, content: toOutbound(content) });
    },
  };
}

export function createIngress(options: IngressOptions): Ingress {
  const { ctx, platform, pipeline, runner } = options;
  const work = updateWork(ctx);
  const maxMedia = Math.max(0, Math.floor(options.maxMediaPerMessage ?? DEFAULT_MAX_MEDIA));
  const warn = (message: string, error?: unknown): void =>
    options.log?.warn(message, error) ?? console.warn(`[ingress] ${message}`, error ?? '');
  /** ingest 在返回前会同步调用 deliver，用它把"原始事件"带给状态图（保留 isAtBot/onProgress）。 */
  const inflight = new Map<string, PendingIngress>();
  // 平台去重键没有作者和话题；控制面开始之前另按完整来源登记，直至 submit 退出。
  const sources = new Map<string, PendingIngress>();
  const keyOf = ({ adapterId, chatType, targetId, messageId }: Pick<InboundMessage, 'adapterId' | 'chatType' | 'targetId' | 'messageId'>): string =>
    JSON.stringify([adapterId, chatType, targetId, messageId]);

  function liveSafetyPolicy(): OutboundSafetyPolicy | undefined {
    try {
      const live = pipeline.getSafetyPolicy?.();
      if (
        live
        && Array.isArray(live.blockedWords)
        && Array.from(live.blockedWords).every((word) => typeof word === 'string')
        && typeof live.replyText === 'string'
      ) {
        return { blockedWords: live.blockedWords, replyText: live.replyText };
      }
    } catch {
      return undefined;
    }
    const config = pipeline.getConfig?.();
    return config
      ? { blockedWords: config.blockedWords, replyText: config.safetyReplyText }
      : undefined;
  }

  function guardEventReply(event: UnifiedMessageEvent): void {
    const rawReply = event.reply;
    event.reply = async (content: ReplyContent) => {
      const config = pipeline.getConfig?.();
      if (config?.alsoUseInResponse !== true) return rawReply(content);
      const policy = liveSafetyPolicy();
      if (!policy) {
        const replacement = replacementForBlockedOutbound(
          undefined,
          config.safetyReplyText,
          config.blockedWords,
        );
        return rawReply(typeof content === 'string'
          ? replacement
          : replaceOutboundContent(content, replacement));
      }
      if (typeof content === 'string') {
        return rawReply(reviewOutboundText(content, policy).text);
      }
      return rawReply(reviewOutboundContent(content, policy).content);
    };
  }

  const ingress: Ingress & { isUpdateIdle(): boolean } = {
    isUpdateIdle: () => !inflight.size && !sources.size,
    invalidateSource(source) {
      const key = sourceKey(source);
      if (!key || source.kind !== (source.platform.startsWith('telegram') ? 'edit' : 'recall')) return false;
      const pending = sources.get(key);
      if (!pending || pending.handedOff) return runner.invalidateSource?.(source) ?? false;
      pending.interrupt?.abort();
      return true;
    },
    async submit(event, signal, submitOptions): Promise<IngressResult> {
      signal?.throwIfAborted();
      if (work.draining()) return { kind: 'rejected', reason: 'update-draining' };
      const source = originalSource(event);
      if (source && sources.has(source)) return { kind: 'rejected', reason: 'duplicate' };
      const interrupt = source ? new AbortController() : undefined;
      const pending: PendingIngress = { event, signal, onTurnStart: submitOptions?.onTurnStart, interrupt };
      if (source) sources.set(source, pending);
      let key: string | undefined;
      const finished = work.begin();
      try {
        noteGroupArrival(platform, event, (event.raw as { time?: unknown } | undefined)?.time);
        guardEventReply(event);
        // 0) 入站净化：必须在落账/工作记忆/模型上下文之前完成，否则清洗只作用于副本，
        //    atoms、近期现场窗与当前刺激仍会带出伪造标记（ext-qq-sense 的反欺骗边界）。
        ctx.emit('bot/inbound-sanitize', event);
        // 1) 控制面：斜杠 / SafetyGate 命中即消费，绝不写 atoms。
        const local = interrupt?.signal;
        const controlSignal = local && signal ? AbortSignal.any([local, signal]) : local ?? signal;
        controlSignal?.throwIfAborted();
        const handled = await pipeline.handleControl(event, controlSignal);
        controlSignal?.throwIfAborted();
        if (handled) return { kind: 'handled' };
        if (submitOptions?.controlOnly) return { kind: 'rejected', reason: 'unhandled-control' };

        const messageId = event.messageId ?? `syn-${randomUUID().slice(0, 12)}`;
        const scope = parseScopeKey(scopeKeyOf(event));
        if (!scope || scope.chatType !== event.chatType) return { kind: 'rejected', reason: 'invalid-endpoint' };
        const targetId = scope.targetId;
        const base = {
          adapterId: event.platform,
          chatType: event.chatType,
          targetId,
          messageId,
          senderId: event.senderId,
          ...(event.senderName ? { senderName: event.senderName } : {}),
          ...(event.senderRole ? { senderRole: event.senderRole } : {}),
          text: event.text,
          ...(event.replyToId ? { replyToId: event.replyToId } : {}),
          ...(event.forwardIds?.length ? { forwardIds: [...event.forwardIds] } : {}),
          ...(event.raw !== undefined ? { raw: event.raw } : {}),
        };
        const media = mediaFromEvent(event, maxMedia);
        key = keyOf(base);
        if (inflight.has(key)) return { kind: 'rejected', reason: 'duplicate' };
        inflight.set(key, pending);
        const outcome = await platform.ingest({ ...base, media });
        if (!pending.handedOff) controlSignal?.throwIfAborted();
        if (!outcome.accepted) {
          const reason = outcome.reason ?? 'unknown';
          warn(`入站被拒：${reason}（session=${event.sessionId}）`);
          return { kind: 'rejected', reason };
        }
        return pending.receipt ?? { kind: 'rejected', reason: 'turn-not-submitted' };
      } catch (err) {
        if (interrupt?.signal.aborted && err === interrupt.signal.reason) return { kind: 'rejected', reason: 'source-invalidated' };
        throw err;
      } finally {
        if (key && inflight.get(key) === pending) inflight.delete(key);
        if (source) sources.delete(source);
        finished();
      }
    },

    async deliver(inbound: InboundMessage): Promise<void> {
      const key = keyOf(inbound);
      const pending = inflight.get(key);
      if (!pending && work.draining()) return;
      if (pending && (pending.handedOff || pending.interrupt?.signal.aborted || pending.signal?.aborted)) return;
      if (pending?.interrupt && (inbound.senderId !== pending.event.senderId || inbound.scopeKey !== scopeKeyOf(pending.event))) return;
      const event = pending?.event ?? eventFromInbound(inbound, platform);
      const finished = work.begin();
      try {
        if (!pending) {
          guardEventReply(event);
          ctx.emit('bot/inbound-sanitize', event);
          if (await pipeline.handleControl(event)) return;
        }
        const args: [UnifiedMessageEvent, InboundMessage, AbortSignal?, (() => void)?] = [event, inbound];
        // 本地信号不能交给 runner：无上游 signal 的普通消息仍应走 steer 判断。
        if (pending?.signal || pending?.onTurnStart) args.push(pending.signal);
        if (pending?.onTurnStart) args.push(pending.onTurnStart);
        if (pending) pending.handedOff = true;
        const result = await handOffToActor(ctx.actor, () => runner.submit(...args));
        if (pending) pending.receipt = { kind: 'turn', result };
      } catch (err) {
        // 单条消息失败不得让 ingest 拒绝（否则适配器会当作入站错误重试），但必须可观测：
        // 至少输出含 messageId 的 warn，避免"消息已记账却没有任何回复"静默消失。
        warn(`turn runner 失败（消息已记账）: ${inbound.messageId}`, err);
        if (pending) pending.receipt = { kind: 'rejected', reason: 'turn-runner-failed' };
      } finally {
        finished();
      }
    },
  };
  return ingress;
}
