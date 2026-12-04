import type { UnifiedImpulse } from '../../contracts.ts';
import { matchChatWakePrefix, stripLeadingBotMention } from '../wake-prefix.ts';

export type WakeRoute = 'chat' | 'observe' | 'wait' | 'ignore';

export interface WakeGateConfig {
  botUid?: string;
  /** 群聊唤醒词（如 Bot 名字）：命中即视为叫到 Bot，无需 @。 */
  wakeWords?: readonly string[];
  wakePrefixes?: readonly string[];
  chatWakePrefix?: string;
  privateWakePrefixRequired?: boolean;
  groupWhitelist?: readonly string[];
  groupBlacklist?: readonly string[];
  cooldownMs?: number;
  sameSenderWindowMs?: number;
  emptyAtWaitMs?: number;
  /** 开启后过滤 @全体成员；默认 false。 */
  ignoreAtAll?: boolean;
}

export interface WakeGateState {
  lastWakeAt?: number;
  lastSenderId?: string;
  lastSenderAt?: number;
  lastBotMessageAt?: number;
}

export interface WakeGateInput {
  impulse: UnifiedImpulse;
  config: WakeGateConfig;
  state?: WakeGateState;
}

export interface WakeGateDecision {
  route: WakeRoute;
  reason: string;
  waitMs?: number;
  observed?: boolean;
  strippedText?: string;
}

const DEFAULT_SAME_SENDER_WINDOW_MS = 45_000;
const DEFAULT_EMPTY_AT_WAIT_MS = 60_000;

function targetOf(scopeKey: string): string {
  const last = scopeKey.lastIndexOf(':');
  return last >= 0 ? scopeKey.slice(last + 1) : scopeKey;
}

/** Adapters usually remove the bot mention. Accept the remaining bot marker in addressed groups. */
export function wakeTextOf(impulse: UnifiedImpulse, botUid?: string): string {
  if (impulse.chatType !== 'group' || !impulse.isAtBot) return impulse.text;
  const text = impulse.text.trimStart();
  const stripped = botUid ? stripLeadingBotMention(text, botUid) : text;
  return stripped === text ? stripLeadingBotMention(text, 'Bot') : stripped;
}

export function evaluateWakeGate(input: WakeGateInput): WakeGateDecision {
  const { impulse, config } = input;
  const state = input.state ?? {};
  const now = impulse.receivedAt;

  if (config.ignoreAtAll === true && impulse.mentionsAll === true) {
    return { route: 'ignore', reason: 'mention_all_ignored' };
  }
  if (impulse.kind === 'proactive' || impulse.kind === 'scheduled') {
    return { route: 'chat', reason: 'pulse_bypass_wake' };
  }
  if (impulse.observeOnly === true) {
    return { route: 'observe', reason: 'explicit_observe', observed: true };
  }
  if (impulse.chatType === 'group') {
    const target = targetOf(impulse.scopeKey);
    if ((config.groupBlacklist ?? []).includes(target)) {
      return { route: 'ignore', reason: 'group_blacklisted' };
    }
    const whitelist = config.groupWhitelist ?? [];
    if (whitelist.length > 0 && !whitelist.includes(target)) {
      return { route: 'ignore', reason: 'group_not_whitelisted' };
    }
  }

  // A bare group @Bot is itself the wake signal; it must not be downgraded to
  // "chat prefix required" when a strict chat prefix is configured.
  const emptyAtBot = impulse.chatType === 'group'
    && impulse.isAtBot === true
    && wakeTextOf(impulse, config.botUid).trim() === '';
  if (emptyAtBot) {
    if (config.cooldownMs && state.lastWakeAt !== undefined) {
      const elapsed = now - state.lastWakeAt;
      if (elapsed < config.cooldownMs) {
        return {
          route: 'wait',
          reason: 'cooldown',
          waitMs: Math.max(0, config.cooldownMs - elapsed),
        };
      }
    }
    return {
      route: 'wait',
      reason: 'empty_at_bot_wait_session',
      waitMs: config.emptyAtWaitMs ?? DEFAULT_EMPTY_AT_WAIT_MS,
    };
  }

  const suffix = config.chatWakePrefix?.trim();
  const match = matchChatWakePrefix(wakeTextOf(impulse, config.botUid), config.wakePrefixes, suffix);
  const strippedText = match.matched ? match.strippedText : undefined;
  if (strippedText === '') return { route: 'ignore', reason: 'empty_chat_wake_prefix' };
  if (!match.matched && (impulse.chatType === 'private' ? config.privateWakePrefixRequired : Boolean(suffix))) {
    return impulse.chatType === 'private'
      ? { route: 'ignore', reason: 'chat_wake_prefix_required' }
      : { route: 'observe', reason: 'chat_wake_prefix_required', observed: true };
  }

  if (impulse.chatType === 'private') {
    return strippedText === undefined
      ? { route: 'chat', reason: 'private_addressed' }
      : { route: 'chat', reason: 'chat_wake_prefix', strippedText };
  }

  if (config.cooldownMs && state.lastWakeAt !== undefined) {
    const elapsed = now - state.lastWakeAt;
    if (elapsed < config.cooldownMs) {
      return {
        route: 'wait',
        reason: 'cooldown',
        waitMs: Math.max(0, config.cooldownMs - elapsed),
        ...(strippedText === undefined ? {} : { strippedText }),
      };
    }
  }

  if (strippedText !== undefined) return { route: 'chat', reason: 'chat_wake_prefix', strippedText };

  if (impulse.isAtBot === true) return { route: 'chat', reason: 'at_bot' };
  if (impulse.isReplyToBot === true) {
    return { route: 'chat', reason: 'reply_to_bot' };
  }
  const wakeWords = (config.wakeWords ?? []).map((word) => String(word ?? '').trim()).filter(Boolean);
  if (wakeWords.some((word) => impulse.text.includes(word))) {
    return { route: 'chat', reason: 'wake_word' };
  }
  const sameSenderWindow = config.sameSenderWindowMs ?? DEFAULT_SAME_SENDER_WINDOW_MS;
  if (
    state.lastSenderId !== undefined
    && state.lastSenderId === impulse.senderId
    && state.lastSenderAt !== undefined
    && now - state.lastSenderAt <= sameSenderWindow
  ) {
    return { route: 'chat', reason: 'same_sender_window' };
  }
  return { route: 'observe', reason: 'unwoken_group_observe', observed: true };
}
