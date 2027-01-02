import type { UnifiedMessageEvent } from '../../contracts.ts';
import { inheritGroupArrival } from '../../engine/social-arrival.ts';
import { markTransportInput, transportCanSteer } from '../../engine/transport-steer.ts';
import { writeTelegramPhoto, type NormalizedTelegramMessage } from './normalize.ts';
import type { TelegramTransport } from './transport.ts';

const MAX_TOTAL = 64;
const MAX_PER_CHAT = 16;
const WORKERS = 4;
const MAX_EDITED_SOURCES = 512;

interface Slot {
  message: NormalizedTelegramMessage;
  steerable: boolean;
  amendment?: Promise<void>;
  edited?: boolean;
  refused?: boolean;
  submitted?: boolean;
  download?: AbortController;
}

interface InboxOptions {
  transport: TelegramTransport;
  downloadMedia(): boolean;
  submit(event: UnifiedMessageEvent): Promise<unknown>;
  allowReplacement(event: UnifiedMessageEvent): boolean;
  refused(event: UnifiedMessageEvent): void;
  warn(message: string): void;
}

/** One FIFO per Telegram chat (including all its topics). A worker owns the
 * head and at most one amendment, then rotates behind other waiting chats. */
export function createTelegramInbox(options: InboxOptions) {
  const { transport, warn } = options;
  const lanes = new Map<string, Slot[]>();
  const running = new Map<string, Promise<void>>();
  let count = 0;

  // Telegram embeds a snapshot in reply_to_message. It can predate an edit
  // even when the reply arrives later. Keep addresses only, never a second
  // copy of either version; an edited queue slot has no ledger veto yet.
  const editedSources = new Map<string, string>();
  const address = (event: UnifiedMessageEvent, id: string) => JSON.stringify([event.platform, event.sessionId, event.threadId, id]);
  function scrubQuote(event: UnifiedMessageEvent) {
    const quote = event.quoted;
    if (!quote?.messageId || quote.messageId !== event.replyToId) return;
    const author = editedSources.get(address(event, quote.messageId));
    if (!author || (quote.senderId && quote.senderId !== author)) return;
    // Retain the reply relationship: a quote must not become a direct command.
    event.quoted = { messageId: quote.messageId, ...(quote.senderId ? { senderId: quote.senderId } : {}) };
  }

  async function run(slot: Slot) {
    while (!transport.signal.aborted && !slot.refused) {
      const message = slot.message;
      let photo: Awaited<ReturnType<typeof writeTelegramPhoto>> | undefined;
      try {
        if (message.photoFileId && options.downloadMedia()) {
          slot.download = new AbortController();
          try {
            const bytes = await transport.downloadPhoto(message.photoFileId, slot.download.signal);
            photo = await writeTelegramPhoto(bytes);
            message.event.images = [photo.image];
          } catch {
            if (!transport.signal.aborted && message === slot.message) warn('Telegram 入站图片下载失败');
          }
        }
        if (transport.signal.aborted) return;
        if (message !== slot.message) continue;
        // Recheck controls against the live registry immediately before handoff.
        if (slot.edited && !options.allowReplacement(message.event)) {
          options.refused(message.event);
          return;
        }
        slot.submitted = true;
        if (slot.steerable && !slot.edited) markTransportInput(message.event, transport.signal);
        await options.submit(message.event);
        return;
      } finally {
        await photo?.cleanup().catch(() => warn('Telegram 临时图片清理失败'));
      }
    }
  }

  function dispatch(slot: Slot) {
    return run(slot).catch(() => {
      if (!transport.signal.aborted) warn('Telegram 普通消息处理失败');
    });
  }

  function pump() {
    if (transport.signal.aborted) return;
    for (const [key, lane] of lanes) {
      if (running.size >= WORKERS) break;
      if (running.has(key)) continue;
      const head = lane[0]!;
      // A window can close inside ingress. The same submission then awaits its
      // own serial Actor turn; never resubmit it or let a third slot pass it.
      const worker = dispatch(head).then(() => head.amendment).finally(() => {
        running.delete(key);
        lanes.delete(key);
        count -= lane.splice(0, head.amendment ? 2 : 1).length;
        if (transport.signal.aborted) return;
        if (lane.length) lanes.set(key, lane);
        pump();
      });
      running.set(key, worker);
    }
  }

  function enqueue(message: NormalizedTelegramMessage, steerable = false): boolean {
    const key = message.event.sessionId;
    const lane = lanes.get(key) ?? [];
    if (lane.some(slot => slot.message.event.messageId === message.event.messageId)) return true;
    if (count >= MAX_TOTAL || lane.length >= MAX_PER_CHAT || transport.signal.aborted) return false;
    scrubQuote(message.event);
    const head = lane.length === 1 ? lane[0] : undefined;
    const slot: Slot = { message, steerable };
    lane.push(slot);
    lanes.set(key, lane);
    count++;
    if (head?.submitted && !head.edited && head.steerable && steerable) {
      const original = head.message.event;
      const next = message.event;
      if (original.botUid && original.botUid === next.botUid && original.senderId === next.senderId
        && original.platform === next.platform && original.sessionId === next.sessionId && original.threadId === next.threadId
        && transportCanSteer(original)) {
        head.amendment = dispatch(slot);
      }
    }
    pump();
    return true;
  }

  function replace(message: NormalizedTelegramMessage): boolean {
    const { event } = message;
    const lane = lanes.get(event.sessionId);
    const slot = lane?.find(({ message: { event: old } }) => old.messageId === event.messageId);
    const source = slot?.message.event;
    if (source && (source.senderId !== event.senderId || source.threadId !== event.threadId || source.platform !== event.platform)) return false;
    if (event.messageId && !event.synthetic && !event.forwarded && !source?.synthetic && !source?.forwarded) {
      const key = address(event, event.messageId);
      editedSources.delete(key);
      if (editedSources.size >= MAX_EDITED_SOURCES) editedSources.delete(editedSources.keys().next().value!);
      editedSources.set(key, event.senderId);
      for (const queued of lane ?? []) if (!queued.submitted) scrubQuote(queued.message.event);
    }
    if (!slot || slot.submitted) return false;
    const original = slot.message.event;
    // Editing cannot turn a relay or a bot-authored message into human authority.
    if (original.forwarded) event.forwarded = true;
    if (original.synthetic) event.synthetic = true;
    scrubQuote(event);
    inheritGroupArrival(original, event);
    slot.edited = true;
    slot.message = message;
    slot.download?.abort();
    slot.refused = true;
    if (options.allowReplacement(event)) slot.refused = false;
    else options.refused(event);
    return true;
  }

  transport.signal.addEventListener('abort', () => {
    for (const lane of lanes.values()) lane.splice(1);
    lanes.clear();
    editedSources.clear();
  }, { once: true });
  return { enqueue, replace, scrubQuote, settled: () => Promise.all(running.values()) };
}
