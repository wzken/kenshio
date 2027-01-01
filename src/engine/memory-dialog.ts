import type { Database } from 'better-sqlite3';
import type { Context, UnifiedImpulse } from '../contracts.ts';
import { clearPersonalRequests, handlePersonalMemory, isPersonalMemoryRequest, type PersonalMemoryInput } from './personal-memory.ts';
import { clearCompanionRequests, handleCompanionDialog, isCompanionRequest } from './companion-dialog.ts';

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

/** A candidate needs a separate actor turn, even before the owner check. */
export function isDialogControl(impulse: UnifiedImpulse): boolean {
  if (impulse.kind !== 'message') return false;
  if (impulse.chatType !== 'private') return /^(?:确认(?:恢复)?(?:记忆|关心)|confirm memory)\s+/iu.test(impulse.text.trim());
  return isPersonalMemoryRequest(impulse.text) || isCompanionRequest(impulse.text);
}

export async function runMemoryDialog(input: PersonalMemoryInput): Promise<string | undefined> {
  const lifetime = owners.get(input.db);
  if (!lifetime || lifetime.aborted) return '记忆服务未启用，无法处理本次请求。';
  const signal = AbortSignal.any([input.signal, lifetime]);
  const operation = { ...input, signal };
  signal.throwIfAborted();
  const answer = await (isPersonalMemoryRequest(input.impulse.text)
    ? handlePersonalMemory(operation) : handleCompanionDialog(operation));
  signal.throwIfAborted();
  return answer;
}
