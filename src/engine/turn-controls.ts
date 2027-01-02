import type { Context, UnifiedImpulse, UnifiedMessageEvent } from '../contracts.ts';
import { isBoundaryRequest } from './conversation-boundary.ts';
import { isActionInquiry } from './turn-awareness.ts';
import { isDialogControl, isIndirectDialogCandidate } from './memory-dialog.ts';
import { isSocialControl } from './social-control.ts';
import { wakeTextOf, type WakeGateConfig } from './nodes/wake-gate.ts';
import { matchChatWakePrefix } from './wake-prefix.ts';

export function requiresChatWakePrefix(chatType: 'private' | 'group', wake: WakeGateConfig): boolean {
  return chatType === 'private' ? wake.privateWakePrefixRequired === true : Boolean(wake.chatWakePrefix?.trim());
}

/** Isolation is broader than authorization: a pasted code or a missing mandatory
 * prefix must stay local, even if the rule changes before the action commits. */
export function matchesGroupControl(impulse: UnifiedImpulse, wake: WakeGateConfig, botUid: string | undefined, expected: string): boolean {
  const text = wakeTextOf(impulse, botUid ?? wake.botUid).trim();
  const match = matchChatWakePrefix(text, wake.wakePrefixes, wake.chatWakePrefix);
  return match.matched ? match.strippedText === expected : !requiresChatWakePrefix('group', wake) && text === expected;
}

/** Match only transport addressing understood by the wake gate, never hook-added text. */
function dialogControlText(impulse: UnifiedImpulse, wake: WakeGateConfig, botUid?: string): string | undefined {
  const text = wakeTextOf(impulse, botUid ?? wake.botUid).trim();
  const match = matchChatWakePrefix(text, wake.wakePrefixes, wake.chatWakePrefix);
  const control = (line: string) => isDialogControl({ ...impulse, text: line })
    || (impulse.kind === 'message' && (impulse.chatType === 'private' || impulse.isAtBot)
      && (isBoundaryRequest(line) || isActionInquiry(line)))
    || (impulse.kind === 'message' && isSocialControl(line, wake.personaName) && ((impulse.chatType === 'group' && impulse.isAtBot)
      || /确认相处/u.test(line)));
  if (match.matched && control(match.strippedText)) return match.strippedText;
  if (control(text)) return text;
  if (impulse.chatType === 'group') {
    const pasted = /^(?:[^\r\n]{1,64}?[\s，,：:、!！?？~～。]+)((?:确认(?:恢复)?(?:相处|记忆|关心)|confirm memory)\s*[0-9a-f]{6,8})[。.!！]?$/iu.exec(text);
    if (pasted) return pasted[1];
  }
}

/** One classifier for enqueue, batching, steering and execution. No captured
 * permission or dialog owner may survive a policy change or a plugin reload. */
export function controlClassifier(ctx: Context, now: () => number) {
  return (event: UnifiedMessageEvent, impulse: UnifiedImpulse, wake: WakeGateConfig) => {
    const local = dialogControlText(impulse, wake, event.botUid);
    if (local !== undefined && !isIndirectDialogCandidate(local)) return { text: local, reminder: false };
    const owner = ctx.get('reminderDialog');
    if (owner && impulse.kind === 'message' && !event.forwarded && !event.synthetic
      && (event.chatType === 'private' || event.isAtBot || event.isReplyToBot)) {
      const raw = wakeTextOf(impulse, event.botUid ?? wake.botUid).trim();
      const text = matchChatWakePrefix(raw, wake.wakePrefixes, wake.chatWakePrefix).strippedText;
      if (owner.candidate(event, text, now())) return { text, reminder: true };
    }
    return { text: local, reminder: false };
  };
}
