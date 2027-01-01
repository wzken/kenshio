import type { UnifiedMessageEvent } from '../contracts.ts';

// Telegram queues ordinary updates and may download an attachment before
// ingress. Start the opportunity clock before that queue, not after it drains.
const clocks = new WeakMap<object, Map<string, AbortController>>();
const stamps = new WeakMap<UnifiedMessageEvent, { signal: AbortSignal; at: number }>();

export function noteGroupArrival(platform: object, event: UnifiedMessageEvent, seconds?: unknown): void {
  if (event.chatType !== 'group' || !event.groupId || stamps.has(event)) return;
  const key = JSON.stringify([event.platform, event.groupId, event.threadId]);
  const groups = clocks.get(platform) ?? new Map<string, AbortController>();
  groups.get(key)?.abort();
  groups.delete(key);
  if (groups.size >= 512) {
    const first = groups.keys().next().value!;
    groups.get(first)?.abort();
    groups.delete(first);
  }
  const controller = new AbortController();
  groups.set(key, controller);
  clocks.set(platform, groups);
  const at = Date.now();
  const sent = typeof seconds === 'number' && Number.isSafeInteger(seconds) ? seconds * 1000 : at;
  stamps.set(event, { signal: controller.signal, at: Math.min(sent, at) });
}

export function groupArrival(event: UnifiedMessageEvent) { return stamps.get(event); }

/** A queued edit keeps its original place and age, even if a later arrival already superseded it. */
export function inheritGroupArrival(original: UnifiedMessageEvent, replacement: UnifiedMessageEvent): void {
  const stamp = stamps.get(original);
  if (stamp && original.platform === replacement.platform && original.groupId === replacement.groupId
    && original.threadId === replacement.threadId && original.senderId === replacement.senderId
    && original.messageId === replacement.messageId) stamps.set(replacement, stamp);
}
