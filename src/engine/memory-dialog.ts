import type { Database } from 'better-sqlite3';
import type { Context, UnifiedImpulse } from '../contracts.ts';
import { clearPersonalRequests, handlePersonalMemory, isPersonalMemoryRequest, type PersonalMemoryInput } from './personal-memory.ts';
import { clearCompanionRequests, handleCompanionDialog, isCompanionRequest, isIndirectDialogCandidate as indirect } from './companion-dialog.ts';
import { isLinkedDialog, runLinkedDialog } from './linked-dialog.ts';

export function isIndirectDialogCandidate(text: string) {
  return !isLinkedDialog(text) && indirect(text);
}

function linked(impulse: UnifiedImpulse) {
  return isLinkedDialog(impulse.text) || !!(impulse.quoted?.text && isLinkedDialog(impulse.quoted.text))
    || !!(impulse.enrichedText && isLinkedDialog(impulse.enrichedText));
}

// The optional owner also handles negative controls in history-only mode. An
// unloaded owner must not leave confirmation codes or in-flight model calls alive.
const owners = new WeakMap<Database, AbortSignal>();

export function installMemoryDialogs(ctx: Context, db: Database) {
  ctx.effect(() => {
    if (owners.has(db)) throw new Error('Memory dialog owner already registered');
    const controller = new AbortController();
    owners.set(db, controller.signal);
    return () => {
      owners.delete(db);
      controller.abort();
      clearPersonalRequests(db);
      clearCompanionRequests(db);
    };
  });
}

// Keep misplaced and malformed codes out of the ordinary turn even if the
// authoritative parser will refuse them. Detection never grants confirmation.
const confirmation = /^(?:(?:请你|请|麻烦你)\s*)?(?:确认(?:恢复)?(?:记忆|关心)|confirm memory)(?=$|[\s:：0-9a-f])/iu;

/** A candidate needs a separate actor turn, even before the owner check. */
export function isDialogControl(impulse: UnifiedImpulse): boolean {
  if (impulse.kind !== 'message') return false;
  return linked(impulse) || confirmation.test(impulse.text.trim())
    || (impulse.chatType === 'private' && (isPersonalMemoryRequest(impulse.text) || isCompanionRequest(impulse.text)));
}

export async function runMemoryDialog(input: PersonalMemoryInput): Promise<string | undefined> {
  if (linked(input.impulse)) return runLinkedDialog(input);
  const lifetime = owners.get(input.db);
  if (!lifetime || lifetime.aborted) return isIndirectDialogCandidate(input.impulse.text) ? undefined : '记忆服务未启用，无法处理本次请求。';
  const signal = AbortSignal.any([input.signal, lifetime]);
  const operation = { ...input, signal };
  signal.throwIfAborted();
  // Exact withdrawals such as “停止引用经历” outrank the free-form “停止引用<话题>”.
  const answer = await (isCompanionRequest(input.impulse.text)
    ? handleCompanionDialog(operation) : handlePersonalMemory(operation));
  signal.throwIfAborted();
  if (answer === undefined && confirmation.test(input.impulse.text.trim())) return '未确认，请按原提示在本人私聊中回复完整确认消息。';
  return answer;
}
