import type { OutboundMessage } from '../contracts.ts';
import { evaluateSafetyGate } from './nodes/safety-gate.ts';

export interface OutboundSafetyPolicy {
  blockedWords: readonly string[];
  replyText: string;
}

export interface OutboundSafetyReview<T> {
  content: T;
  blocked: boolean;
}

function richTextOf(content: Pick<OutboundMessage, 'jsonCards' | 'shares'>): string[] {
  return [
    ...(content.jsonCards ?? []),
    ...(content.shares ?? []).flatMap((share) => [
      share.title ?? '',
      share.content ?? '',
    ]),
  ];
}

export function outboundTextOf(content: OutboundMessage): string {
  return [
    content.text ?? '',
    ...(content.segments ?? []),
    ...richTextOf(content),
    ...(content.forwardNodes ?? []).flatMap((node) => [
      node.text ?? '',
      ...richTextOf(node),
    ]),
  ].filter((part) => part.trim()).join('\n');
}

export function maskBlockedWords(text: string, words: readonly string[]): string {
  let masked = text;
  for (const word of words) {
    const trimmed = String(word ?? '').trim();
    if (!trimmed) continue;
    const pattern = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    masked = masked.replace(new RegExp(pattern, 'gi'), '***');
  }
  return masked;
}

export function replacementForBlockedOutbound(
  policyReply: string | undefined,
  fallbackReply: string | undefined,
  words: readonly string[],
): string {
  return maskBlockedWords(
    policyReply?.trim() || fallbackReply?.trim() || '内容不合规，已拦截',
    words,
  );
}

export function reviewOutboundText(
  text: string,
  policy: OutboundSafetyPolicy,
): { text: string; blocked: boolean } {
  if (!text.trim()) return { text, blocked: false };
  const safety = evaluateSafetyGate({
    impulse: {
      text,
      chatType: 'private',
      isAtBot: true,
      isReplyToBot: false,
    },
    config: policy,
  });
  if (safety.allowed) return { text, blocked: false };
  return {
    text: replacementForBlockedOutbound(safety.reply, policy.replyText, policy.blockedWords),
    blocked: true,
  };
}

export function replaceOutboundContent<T extends OutboundMessage>(content: T, text: string): T {
  const safe = { ...content, text };
  delete safe.segments;
  delete safe.segmentDelaysMs;
  delete safe.forward;
  delete safe.forwardNodes;
  delete safe.jsonCards;
  delete safe.shares;
  return safe;
}

export function reviewOutboundContent<T extends OutboundMessage>(
  content: T,
  policy: OutboundSafetyPolicy,
): OutboundSafetyReview<T> {
  const text = outboundTextOf(content);
  if (!text.trim()) return { content, blocked: false };
  const review = reviewOutboundText(text, policy);
  if (!review.blocked) return { content, blocked: false };
  return { content: replaceOutboundContent(content, review.text), blocked: true };
}
