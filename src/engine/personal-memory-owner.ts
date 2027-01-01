import type { Database } from 'better-sqlite3';
import type { ChatRequest, CognitiveLedger, LlmService, PersonaContext, UnifiedImpulse, UnifiedMessageEvent } from '../contracts.ts';
import { parseScopeKey } from '../ledger/scope-key.ts';
import { networkOfPlatform, scopeKeyOf } from './scope.ts';

export interface PersonalMemoryInput {
  db: Database;
  cognitive: CognitiveLedger;
  event: UnifiedMessageEvent;
  impulse: UnifiedImpulse;
  personaContext: PersonaContext;
  signal: AbortSignal;
  now: number;
  timezone?: string | (() => string | undefined);
  model?: ChatRequest['model'];
  botId?: string;
  llm?: Pick<LlmService, 'chat'>;
}

export function personalMemoryOwner(input: PersonalMemoryInput): string | undefined {
  return input.personaContext.memoryMode === 'shared' ? directPrivateAuthor(input) : undefined;
}

/** Transport identity only, never permission to read or write a memory partition.
 * A private chat is not by itself proof of authorship. In particular, event.scopeKey is
 * overridable by the runtime. Reconstruct the transport address without that override. */
export function directPrivateAuthor({ event, impulse, personaContext, signal, now }: PersonalMemoryInput): string | undefined {
  const scope = parseScopeKey(impulse.scopeKey);
  if (!scope || scope.network === 'persona' || scope.chatType !== 'private' || impulse.scopeKey.length > 512
    || !personaContext.personaId?.trim() || signal.aborted
    || !Number.isSafeInteger(now) || now < 0 || impulse.kind !== 'message' || impulse.chatType !== 'private'
    || event.chatType !== 'private' || event.groupId || event.threadId || event.callerId || event.onScheduledContext
    || event.skipMemory || impulse.skipMemory || event.observeOnly || impulse.observeOnly || event.mentionsAll || impulse.mentionsAll
    || event.quoted || event.replyToId || event.isReplyToBot || impulse.isReplyToBot || impulse.quoted || event.forwarded || event.forwardIds?.length
    || event.images?.length || event.files?.length || event.audios?.length || impulse.images?.length || impulse.enrichedText
    || event.segments?.some(segment => segment.type !== 'text') || event.text !== impulse.text || impulse.meta?.origin !== 'inbound'
    || !event.platform || impulse.adapterId !== event.platform || scope.network !== impulse.network || !event.senderId
    || !/^[A-Za-z0-9_.@-]{1,128}$/.test(event.senderId) || event.botUid === event.senderId || event.senderId !== impulse.senderId
    || (event.scopeKey !== undefined && event.scopeKey !== impulse.scopeKey)) return;
  if (event.sessionId !== `private:${scope.targetId}` && event.sessionId !== impulse.scopeKey) return;
  if (!/^[A-Za-z0-9_-]+$/.test(event.platform) || networkOfPlatform(event.platform) !== scope.network
    || scopeKeyOf({ ...event, scopeKey: undefined }) !== impulse.scopeKey) return;
  if (scope.network === 'web') {
    // Only the authenticated WebChat adapter can attest a human and enable memory writes.
    if (event.platform !== 'webchat' || event.synthetic !== true || event.humanInput !== true || event.skipMemory !== false
      || event.senderId !== 'web-guest' || !/^private:[A-Za-z0-9_.@-]{1,128}$/.test(event.sessionId)) return;
  } else if (event.synthetic || event.humanInput || scope.targetId !== event.senderId) return;
  return event.senderId;
}
