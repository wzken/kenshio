import type { UnifiedImpulse, UnifiedMessageEvent } from '../../contracts.ts';
import { matchChatWakePrefix, stripLeadingBotMention } from '../wake-prefix.ts';

export type WakeRoute = 'chat' | 'observe' | 'wait' | 'ignore';

export interface WakeGateConfig {
  botUid?: string;
  /** 群聊唤醒词（如 Bot 名字）：命中即视为叫到 Bot，无需 @。 */
  wakeWords?: readonly string[];
  /** 候选人格名只按呼叫语法匹配，不作为正文中的任意关键词。 */
  personaName?: string;
  wakePrefixes?: readonly string[];
  chatWakePrefix?: string;
  privateWakePrefixRequired?: boolean;
  groupWhitelist?: readonly string[];
  groupBlacklist?: readonly string[];
  cooldownMs?: number;
  sameSenderWindowMs?: number;
  emptyAtWaitMs?: number;
  /** 缺省忽略 @全体成员，显式关闭仍可放行。 */
  ignoreAtAll?: boolean;
}

export interface WakeGateState {
  lastWakeAt?: number;
  lastSenderId?: string;
  lastSenderAt?: number;
  lastThreadId?: string;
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

const callBreak = /^[\s，,：:、!！?？~～。]+/u;
const callVerb = /^(?:在吗|在不在|还在吗|在嘛|你好|早安|晚安|早上好|晚上好|请|帮我|麻烦你|你觉得|你怎么看|你能|你可以|你知道|怎么|能不能|可以帮|快来|今天(?:好|怎么|你))/u;
const ambiguousName = /^(?:今天|明天|昨天|现在|天气|游戏|大家|各位|你好|谢谢|好的|哈哈|这个|那个|我们|你们|他们|hi|hello|ok|yes|no|all)$/iu;

/** A name is a salutation, not proof of a platform mention. Keep the original
 * text intact for guards, permissions and history. Explicit aliases keep their
 * historical substring wake behavior, but only a leading call targets feedback. */
function calledBody(text: string, name: string, mode: 'wake' | 'feedback' | 'alias'): string | undefined {
  const word = name.trim();
  if (!word || word.length > 64 || /[\p{C}@＠]/u.test(word)) return;
  const line = text.trim();
  if (line.slice(0, word.length).toLowerCase() !== word.toLowerCase()) return;
  const rest = line.slice(word.length);
  const body = rest.replace(callBreak, '');
  // A common word, a single character or a number needs an explicit greeting
  // after a pause. Users can still opt in to literal keyword matching.
  if (mode !== 'alias' && (Array.from(word).length < 2 || !/\p{L}/u.test(word) || ambiguousName.test(word))) {
    return body !== rest && callVerb.test(body) ? body : undefined;
  }
  if (!rest || body !== rest) return body;
  if (mode === 'wake' && callVerb.test(rest)) return rest;
}

export function groupFeedbackText(event: UnifiedMessageEvent, impulse: UnifiedImpulse, config: WakeGateConfig): string | undefined {
  if (event.chatType !== 'group' || event.synthetic || event.forwarded || event.forwardIds?.length || event.observeOnly
    || event.skipMemory || event.mentionsAll || !event.senderId || event.senderId === 'unknown' || event.senderId === event.botUid
    || event.callerId || event.onScheduledContext
    || ((event.replyToId || event.quoted) && !event.isReplyToBot)
    || event.segments?.some(segment => segment.type === 'mention'
      || (segment.type === 'at' && (!event.botUid || String(segment.data.qq) !== event.botUid)))) return;
  const text = wakeTextOf(impulse, event.botUid ?? config.botUid).trim();
  if (/[@＠][^\s@＠]/u.test(text)) return;
  const match = matchChatWakePrefix(text, config.wakePrefixes, config.chatWakePrefix);
  if (!match.matched && config.chatWakePrefix?.trim()) return;
  const body = match.matched ? match.strippedText : text;
  const names = config.wakeWords?.length ? config.wakeWords : [config.personaName ?? ''];
  for (const name of names) {
    const addressed = calledBody(body, name, config.wakeWords?.length ? 'alias' : 'feedback');
    if (addressed !== undefined) return addressed;
  }
  return event.isAtBot || event.isReplyToBot ? body : undefined;
}

export function evaluateWakeGate(input: WakeGateInput): WakeGateDecision {
  const { impulse, config } = input;
  const state = input.state ?? {};
  const now = impulse.receivedAt;

  if (config.ignoreAtAll !== false && impulse.mentionsAll === true) {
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
  if (wakeWords.some((word) => impulse.text.includes(word)) || (!wakeWords.length && config.personaName
    && !impulse.quoted && !impulse.meta?.replyToMessageId && !impulse.mentionsAll
    && calledBody(impulse.text, config.personaName, 'wake') !== undefined)) {
    return { route: 'chat', reason: 'wake_word' };
  }
  const sameSenderWindow = config.sameSenderWindowMs ?? DEFAULT_SAME_SENDER_WINDOW_MS;
  if (
    state.lastSenderId !== undefined
    && state.lastSenderId === impulse.senderId
    && state.lastThreadId === impulse.meta?.threadId
    && state.lastSenderAt !== undefined
    && now - state.lastSenderAt <= sameSenderWindow
  ) {
    return { route: 'chat', reason: 'same_sender_window' };
  }
  return { route: 'observe', reason: 'unwoken_group_observe', observed: true };
}
