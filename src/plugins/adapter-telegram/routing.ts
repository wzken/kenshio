import type { Context, UnifiedMessageEvent } from '../../contracts.ts';
import { isDialogControl } from '../../engine/memory-dialog.ts';
import { isBoundaryRequest } from '../../engine/conversation-boundary.ts';
import { isActionInquiry } from '../../engine/turn-awareness.ts';
import { containsLinkCode } from '../../shared/linked-code.ts';
import { evaluateWakeGate, wakeTextOf } from '../../engine/nodes/wake-gate.ts';
import { evaluateSafetyGate } from '../../engine/nodes/safety-gate.ts';
import { requiresChatWakePrefix } from '../../engine/turn-controls.ts';
import { boundOrDefaultPersona, DEFAULT_PERSONA_NAME } from '../../engine/persona-resolve.ts';
import { impulseFromEvent, scopeKeyOf } from '../../engine/scope.ts';
import { isSocialControl } from '../../engine/social-control.ts';
import { matchChatWakePrefix, matchCommandPrefix, stripLeadingBotMention } from '../../engine/wake-prefix.ts';

const slash = (value?: string) => value?.trim().replace(/^\/+/, '');

// Normalization deliberately drops unsupported media and service metadata. Do
// not accidentally promote their captions (or an unknown new type) to text.
const textFields = new Set(['message_id', 'message_thread_id', 'is_topic_message', 'from', 'chat', 'date', 'text', 'entities']);

/** Classification only. Execution, including owner/admin checks, remains in ingress. */
export function telegramRouting(ctx: Context) {
  const { pipeline } = ctx;
  function personaName(event: UnifiedMessageEvent) {
    const people = ctx.get('cognitive')?.personas;
    return (people && boundOrDefaultPersona(people, scopeKeyOf(event))?.name) ?? DEFAULT_PERSONA_NAME;
  }

  // The built-in stop tool is not slashOnly. Match its actual enabled alias,
  // respecting private bare commands and the same prefix rules as the pipeline.
  function registeredCommand(event: UnifiedMessageEvent) {
    const config = pipeline.getConfig?.();
    const text = (event.chatType === 'group' && event.isAtBot ? stripLeadingBotMention(event.text, 'Bot') : event.text).trimEnd();
    const prefix = matchCommandPrefix(text, config?.wakePrefixes);
    const body = prefix ? prefix.rest : event.chatType === 'private' && !config?.privateWakePrefixRequired ? text.trim() : '';
    const name = /^\S+/u.exec(body)?.[0];
    if (!name) return;
    return pipeline.listTools?.().find(({ policy, spec }) => policy?.enabled !== false
      && (slash(policy?.slashAlias) || slash(spec.slashCommand)) === name);
  }
  function control(event: UnifiedMessageEvent) {
    return pipeline.isSlashOnlyCommand(event.text, event.chatType, event.isAtBot)
      || registeredCommand(event)?.name === 'stop_generation';
  }
  function allowReplacement(event: UnifiedMessageEvent): boolean {
    if (!event.text || event.synthetic || event.forwarded) return false;
    const impulse = impulseFromEvent(event);
    const config = pipeline.getConfig?.();
    const raw = wakeTextOf(impulse);
    const chat = matchChatWakePrefix(raw, config?.wakePrefixes, config?.chatWakePrefix);
    if (matchCommandPrefix(raw, config?.wakePrefixes) && !(config?.chatWakePrefix && chat.matched)) return false;
    const text = chat.strippedText;
    if ([raw, text].some(line => isBoundaryRequest(line) || isActionInquiry(line) || containsLinkCode(line)
      || /提醒|定时|remind\b/iu.test(line) || ctx.get('reminderDialog')?.candidate(event, line, Date.now()))) return false;
    return !pipeline.isSlashOnlyCommand(event.text, event.chatType, event.isAtBot) && !registeredCommand(event)
      && !isDialogControl({ ...impulse, text }) && !/(?:确认(?:恢复)?(?:相处|记忆|关心)|confirm memory)/iu.test(text)
      && !(event.chatType === 'group' && isSocialControl(text, personaName(event)));
  }
  function directed(event: UnifiedMessageEvent): boolean {
    if (event.synthetic || event.forwarded) return false;
    if (event.chatType === 'private' || event.isAtBot || event.isReplyToBot) return true;
    const config = pipeline.getConfig?.();
    return !!matchCommandPrefix(event.text, config?.wakePrefixes) || evaluateWakeGate({
      impulse: impulseFromEvent(event), config: { ...config, personaName: personaName(event) },
    }).route === 'chat';
  }
  function steerable(event: UnifiedMessageEvent, raw: unknown, username: string): boolean {
    // botUid is supplied only for direct, human-authored, unedited Telegram text.
    if (!event.botUid || !event.isAtBot || !raw || typeof raw !== 'object'
      || (event.chatType === 'private' && event.sessionId !== `${event.platform}:private:${event.senderId}`)
      || Object.keys(raw).some(key => !textFields.has(key))) return false;
    const message = raw as Record<string, unknown>;
    const text = message.text;
    if (typeof text !== 'string' || (message.message_thread_id !== undefined && String(message.message_thread_id) !== event.threadId)) return false;
    if (message.entities !== undefined && (!Array.isArray(message.entities) || !message.entities.every(entity =>
      entity?.type === 'mention' && entity.offset === 0 && entity.length === username.length + 1
      && text.slice(0, entity.length).toLowerCase() === `@${username.toLowerCase()}`))) return false;
    try {
      const config = pipeline.getConfig?.();
      return !!config && !requiresChatWakePrefix(event.chatType, config) && !matchCommandPrefix(event.text, config.wakePrefixes)
        && !event.text.startsWith('/') && allowReplacement(event)
        && evaluateSafetyGate({ impulse: event, config }).allowed;
    } catch { return false; } // Classification is only a hint. Keep normal FIFO on failure.
  }
  return { control, allowReplacement, directed, steerable };
}
