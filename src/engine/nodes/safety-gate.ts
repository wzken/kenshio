import type { UnifiedImpulse } from '../../contracts.ts';

export type SafetyScanImpulse = Pick<
  UnifiedImpulse,
  'text' | 'chatType' | 'isAtBot' | 'isReplyToBot' | 'quoted' | 'enrichedText'
>;

export interface SafetyGateConfig {
  blockedWords: readonly string[];
  replyText?: string;
}

export interface SafetyGateInput {
  impulse: SafetyScanImpulse;
  config: SafetyGateConfig;
  hasWaiter?: boolean;
}

export interface SafetyGateDecision {
  allowed: boolean;
  reason?: string;
  silent: boolean;
  reply?: string;
}

export function evaluateSafetyGate(input: SafetyGateInput): SafetyGateDecision {
  const { impulse, config } = input;
  const text = [impulse.text, impulse.quoted?.text, impulse.enrichedText]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n')
    .toLowerCase();
  const blocked = (config.blockedWords ?? []).some(
    (word) => word.length > 0 && text.includes(word.toLowerCase()),
  );
  if (!blocked) return { allowed: true, silent: false };

  const canReply =
    impulse.chatType === 'private' ||
    impulse.isAtBot === true ||
    impulse.isReplyToBot === true ||
    input.hasWaiter === true;
  return {
    allowed: false,
    reason: 'sensitive_word',
    silent: !canReply,
    ...(canReply ? { reply: config.replyText ?? '内容不合规，已拦截' } : {}),
  };
}
