import type { OutboundMessage, UnifiedImpulse } from '../contracts.ts';
import type { ReasonLoopResult } from './reason-loop.ts';
import type { TurnRunnerConfig } from './turn-runner.ts';
import { decorateReply } from './nodes/decorate-effects.ts';

/** Compose the model result without invoking hooks, delivering or writing any ledger rows. */
export function composeTurnReply(reason: ReasonLoopResult, impulse: UnifiedImpulse, turnConfig: TurnRunnerConfig,
  focus?: { task: boolean; quote: boolean }): OutboundMessage | undefined {
  const outboundImages = reason.outboundImages ?? [];
  const outboundFiles = reason.outboundFiles ?? [];
  const voiceReply = reason.voiceReply;
  const reasonText = reason.text?.trim() ?? '';
  // `dualOutput=false`（voiceReply.text 为空）严格只发语音；
  // `dualOutput=true` 时，若模型在工具调用后输出了多行或长正文，保留正文避免丢失；
  // 仅在模型只回了一句简短确认（如“已发送语音”）时用语音台词兜底。
  const text = voiceReply
    ? (voiceReply.text
        ? (reasonText && (reasonText.includes('\n') || reasonText.length > Math.max(voiceReply.text.length * 2, 60))
            ? reason.text
            : voiceReply.text)
        : '')
    : reason.text || turnConfig.emptyReplyFallback || '';
  const outboundDeliverables = reason.deliverables ?? [];
  // 附件和产物可以单独发送。只有没有文字也没有内容才是空回复。
  if (
    !text.trim() &&
    outboundImages.length === 0 &&
    outboundFiles.length === 0 &&
    !voiceReply &&
    outboundDeliverables.length === 0
  ) {
    return;
  }

  const decorated = decorateReply(
    text,
    {
      // Keep structured answers in one readable message rather than emitting
      // one notification per list item. Normal conversation can still split.
      segmentedReply: turnConfig.segmentedReply !== false && !(focus?.task && /```|(?:^|\n)\s*(?:[-*] |\d+[.)、] )/u.test(text)),
      ...(text && turnConfig.replyPrefix ? { replyPrefix: turnConfig.replyPrefix } : {}),
      ...(turnConfig.forwardThreshold !== undefined ? { forwardThreshold: turnConfig.forwardThreshold } : {}),
    },
    {
      ...(voiceReply ? {} : { chatType: impulse.chatType }),
      hasImages: outboundImages.length > 0 || outboundFiles.length > 0 || Boolean(voiceReply) || outboundDeliverables.length > 0,
      ...(turnConfig.replyWithMention === true && impulse.chatType === 'group' && impulse.senderId
        ? { ats: [impulse.senderId] }
        : {}),
    },
  );
  const replyPrefix = text ? turnConfig.replyPrefix ?? '' : '';
  const replyText = `${replyPrefix}${text}`;
  const content: OutboundMessage = decorated.forward
    ? {
        text: decorated.forwardNodes?.[0]?.text ?? replyText,
        forward: true,
        ...(decorated.forwardNodes ? { forwardNodes: decorated.forwardNodes } : {}),
        ...(decorated.ats ? { ats: decorated.ats } : {}),
      }
    : decorated.segments.length > 1
      ? {
          text: replyText,
          segments: decorated.segments,
          segmentDelaysMs: decorated.delaysMs,
          ...(decorated.ats ? { ats: decorated.ats } : {}),
        }
      : {
          text: decorated.segments[0] ?? '',
          ...(decorated.ats ? { ats: decorated.ats } : {}),
        };
  if ((focus?.task || focus?.quote) && impulse.chatType === 'group' && impulse.meta?.origin === 'inbound'
    && impulse.messageId && !content.ats?.length && !content.forward) content.quote = true;
  if (outboundImages.length > 0) {
    content.images = outboundImages;
  }
  if (outboundFiles.length > 0) {
    content.files = outboundFiles;
  }
  if (voiceReply) {
    content.records = [voiceReply.record];
    content.forward = false;
  }
  if (outboundDeliverables.length > 0) {
    content.deliverables = outboundDeliverables;
  }
  return content;
}
