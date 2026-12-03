import type { UnifiedImpulse } from '../../contracts.ts';
import { matchCommandPrefix } from '../wake-prefix.ts';

export type GovernanceRoute = 'allow' | 'block' | 'wait';

export interface GovernanceGateConfig {
  deniedSessions?: readonly string[];
  strangerPrivateDailyLimit?: number;
  wakeMode?: 'inherit' | 'command_only' | 'at_only' | 'always';
  wakePrefixes?: readonly string[];
  rateLimitPerMin?: number;
  sameSenderWindowMs?: number;
}

export interface GovernanceGateState {
  privateMessagesToday?: number;
  sentThisMinute?: number;
  lastSenderId?: string;
  lastSenderAt?: number;
}

export interface GovernanceGateInput {
  impulse: UnifiedImpulse;
  config: GovernanceGateConfig;
  state?: GovernanceGateState;
  isKnownUser?: boolean;
}

export interface GovernanceGateDecision {
  route: GovernanceRoute;
  reason: string;
  detail?: Record<string, unknown>;
}

const DEFAULT_SAME_SENDER_WINDOW_MS = 45_000;

export function evaluateGovernanceGate(input: GovernanceGateInput): GovernanceGateDecision {
  const { impulse, config } = input;
  const state = input.state ?? {};
  const now = impulse.receivedAt;
  const text = String(impulse.text ?? '').trim();

  if ((config.deniedSessions ?? []).includes(impulse.scopeKey)) {
    return { route: 'block', reason: 'session_denied', detail: { reason: 'session_denied' } };
  }

  if (
    impulse.chatType === 'private' &&
    input.isKnownUser !== true &&
    config.strangerPrivateDailyLimit !== undefined &&
    (state.privateMessagesToday ?? 0) >= config.strangerPrivateDailyLimit
  ) {
    return {
      route: 'block',
      reason: 'stranger_private_daily_limit',
      detail: { reason: 'stranger_private_daily_limit' },
    };
  }

  const mode = config.wakeMode ?? 'inherit';
  if (mode === 'command_only' && !matchCommandPrefix(text, config.wakePrefixes)) {
    return { route: 'block', reason: 'wake_mode_command_only', detail: { reason: 'wake_mode_command_only' } };
  }

  if (
    config.rateLimitPerMin !== undefined &&
    (state.sentThisMinute ?? 0) >= config.rateLimitPerMin
  ) {
    return {
      route: 'wait',
      reason: 'rate_limit_exceeded',
      detail: { reason: 'rate_limit_exceeded', limit: config.rateLimitPerMin },
    };
  }

  const sameSenderWindow = config.sameSenderWindowMs ?? DEFAULT_SAME_SENDER_WINDOW_MS;
  if (
    state.lastSenderId !== undefined &&
    state.lastSenderId === impulse.senderId &&
    state.lastSenderAt !== undefined &&
    now - state.lastSenderAt <= sameSenderWindow
  ) {
    return {
      route: 'allow',
      reason: 'same_sender_window',
      detail: { reason: 'same_sender_window' },
    };
  }

  if (mode === 'at_only' && impulse.isAtBot !== true && impulse.isReplyToBot !== true) {
    return { route: 'block', reason: 'wake_mode_at_only', detail: { reason: 'wake_mode_at_only' } };
  }

  return { route: 'allow', reason: 'allowed', detail: { reason: 'allowed' } };
}
