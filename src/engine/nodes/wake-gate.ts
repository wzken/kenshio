import type { UnifiedImpulse } from '../../contracts.ts';

export type WakeRoute = 'chat' | 'observe' | 'wait' | 'ignore';

export interface WakeGateConfig {
  botUid?: string;
  /** 群聊唤醒词（如 Bot 名字）：命中即视为叫到 Bot，无需 @。 */
  wakeWords?: readonly string[];
  privatePrefixes?: readonly string[];
  groupWhitelist?: readonly string[];
  groupBlacklist?: readonly string[];
  cooldownMs?: number;
  sameSenderWindowMs?: number;
  emptyAtWaitMs?: number;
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
}

const DEFAULT_SAME_SENDER_WINDOW_MS = 45_000;
const DEFAULT_EMPTY_AT_WAIT_MS = 60_000;

function targetOf(scopeKey: string): string {
  const last = scopeKey.lastIndexOf(':');
  return last >= 0 ? scopeKey.slice(last + 1) : scopeKey;
}

export function evaluateWakeGate(input: WakeGateInput): WakeGateDecision {
  const { impulse, config } = input;
  const state = input.state ?? {};
  const now = impulse.receivedAt;
  const text = String(impulse.text ?? '').trim();

  if (impulse.mentionsAll === true) {
    return { route: 'ignore', reason: 'mention_all_ignored' };
  }
  if (impulse.kind === 'proactive' || impulse.kind === 'scheduled') {
    return { route: 'chat', reason: 'pulse_bypass_wake' };
  }
  if (impulse.observeOnly === true) {
    return { route: 'observe', reason: 'explicit_observe', observed: true };
  }
  if (impulse.chatType === 'private') {
    const prefixes = config.privatePrefixes ?? [];
    if (prefixes.length > 0 && !prefixes.some((prefix) => text.startsWith(prefix))) {
      return { route: 'ignore', reason: 'private_prefix_required' };
    }
    return { route: 'chat', reason: 'private_addressed' };
  }

  const target = targetOf(impulse.scopeKey);
  if ((config.groupBlacklist ?? []).includes(target)) {
    return { route: 'ignore', reason: 'group_blacklisted' };
  }
  const whitelist = config.groupWhitelist ?? [];
  if (whitelist.length > 0 && !whitelist.includes(target)) {
    return { route: 'ignore', reason: 'group_not_whitelisted' };
  }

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

  if (impulse.isAtBot === true) {
    const botUid = config.botUid;
    const stripped = botUid ? text.replaceAll(`@${botUid}`, '').trim() : text;
    if (!stripped) {
      return {
        route: 'wait',
        reason: 'empty_at_bot_wait_session',
        waitMs: config.emptyAtWaitMs ?? DEFAULT_EMPTY_AT_WAIT_MS,
      };
    }
    return { route: 'chat', reason: 'at_bot' };
  }
  if (impulse.isReplyToBot === true) {
    return { route: 'chat', reason: 'reply_to_bot' };
  }
  const wakeWords = (config.wakeWords ?? []).map((word) => String(word ?? '').trim()).filter(Boolean);
  if (wakeWords.some((word) => text.includes(word))) {
    return { route: 'chat', reason: 'wake_word' };
  }

  const sameSenderWindow = config.sameSenderWindowMs ?? DEFAULT_SAME_SENDER_WINDOW_MS;
  if (
    state.lastSenderId !== undefined &&
    state.lastSenderId === impulse.senderId &&
    state.lastSenderAt !== undefined &&
    now - state.lastSenderAt <= sameSenderWindow
  ) {
    return { route: 'chat', reason: 'same_sender_window' };
  }

  return { route: 'observe', reason: 'unwoken_group_observe', observed: true };
}
