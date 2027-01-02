import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { ToolActionResult, UnifiedMessageEvent } from '../contracts.ts';
import { canonicalJson } from './canonical-json.ts';
import type { RegisteredToolEntry } from './tool-registry.ts';

export type ActionReceipt = Readonly<ToolActionResult & {
  turnId: string;
  callId: string;
  toolName: string;
  plugin: string;
  kind: string;
  intentId: string;
}>;

interface ActionTurn {
  turnId: string;
  identity: string;
  intents: Set<string>;
  receipts: ActionReceipt[];
}

interface ActionCall {
  turn: ActionTurn;
  event: UnifiedMessageEvent;
  toolName: string;
  callId: string;
  claimed: boolean;
}

const turns = new WeakMap<UnifiedMessageEvent, ActionTurn>();
const checks = new WeakMap<UnifiedMessageEvent, { plugin: string; name: string }>();

/** A direct read used as evidence must fail closed on hook errors just like
 * a write. Its identity comes from this local call, not user/tool arguments. */
export function isReceiptRead(entry: RegisteredToolEntry, event?: UnifiedMessageEvent) {
  const check = event && checks.get(event);
  return !!check && check.plugin === entry.plugin && check.name === entry.exposedName;
}

export async function verifyActionRead<T>(event: UnifiedMessageEvent, plugin: string, name: string, read: () => Promise<T>) {
  if (checks.has(event)) return;
  checks.set(event, { plugin, name });
  try { return await read(); }
  finally { checks.delete(event); }
}

/** Host-bound turn policy. A callback can only narrow a previously authorized action. */
export const turnActionPolicies = new WeakMap<UnifiedMessageEvent, (plugin: string, tool: string) => boolean>();

export function currentActionAllowed(event: UnifiedMessageEvent, plugin: string, tool: string) {
  try { return turnActionPolicies.get(event)?.(plugin, tool) ?? true; } catch { return false; }
}
const calls = new AsyncLocalStorage<ActionCall>();

export function actionIdentity(event: UnifiedMessageEvent): string {
  return JSON.stringify([event.platform, event.botUid, event.sessionId, event.scopeKey, event.chatType,
    event.groupId, event.threadId, event.senderId, event.messageId, event.synthetic, event.humanInput]);
}

export function hasActionTurn(event: UnifiedMessageEvent): boolean {
  return turns.has(event);
}

export function beginActionTurn(event: UnifiedMessageEvent, turnId: string): () => void {
  const turn: ActionTurn = { turnId, identity: actionIdentity(event), intents: new Set(), receipts: [] };
  turns.set(event, turn);
  return () => {
    if (turns.get(event) === turn) turns.delete(event);
    turn.intents.clear();
    turn.receipts.length = 0;
  };
}

/** Only the outer registry invocation can claim this call, never a hook or nested tool. */
export function runActionCall<T>(
  event: UnifiedMessageEvent, toolName: string, callId: string, fn: () => Promise<T>,
): Promise<T> {
  const turn = turns.get(event);
  if (!turn) return fn();
  return calls.run({ turn, event, toolName, callId, claimed: false }, fn);
}

export function actionReceipts(event: UnifiedMessageEvent): readonly ActionReceipt[] {
  const turn = turns.get(event);
  return turn && turn.identity === actionIdentity(event) ? turn.receipts.slice() : [];
}

const unknownResult: ToolActionResult = { status: 'unknown', summary: '操作结果无法确认，请先查询当前状态，不要重复执行。' };

function snapshot(result: ToolActionResult): ToolActionResult {
  if (!result || (result.status !== 'confirmed' && result.status !== 'rejected' && result.status !== 'unknown')
    || typeof result.summary !== 'string') return unknownResult;
  const summary = result.summary.slice(0, 480).replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, 240);
  if (!summary || (result.resourceId !== undefined && (typeof result.resourceId !== 'string' || !/^[\w.:-]{1,160}$/.test(result.resourceId)))
    || (result.nextRunAt !== undefined && (!Number.isSafeInteger(result.nextRunAt)
      || Math.abs(result.nextRunAt) > 8.64e15))) return unknownResult;
  return {
    status: result.status, summary,
    ...(result.resourceId ? { resourceId: result.resourceId } : {}),
    ...(Number.isSafeInteger(result.resourceCreatedAt) ? { resourceCreatedAt: result.resourceCreatedAt } : {}),
    ...(result.nextRunAt !== undefined ? { nextRunAt: result.nextRunAt } : {}),
  };
}

/** Claim before pre-hooks; reserve only immediately before entering execute. */
export function claimActionCall(entry: RegisteredToolEntry, event?: UnifiedMessageEvent) {
  const call = calls.getStore();
  if (!call || call.claimed) return;
  call.claimed = true;
  const action = entry.spec.action;
  if (!action) return;
  const { turn, callId, toolName } = call;
  const { plugin } = entry;
  const { kind } = action;
  const current = () => event === call.event && entry.exposedName === toolName
    && turns.get(event) === turn && actionIdentity(event) === turn.identity;
  return {
    current,
    reserve(args: Record<string, unknown>) {
      const intent = action.intent ? action.intent(args) : args;
      const key = createHash('sha256').update(canonicalJson([plugin, entry.spec.name, kind, intent])).digest('hex');
      if (turn.intents.has(key)) return;
      turn.intents.add(key);
      const intentId = randomUUID();
      let reported: ToolActionResult | undefined;
      let sealed = false;
      return {
        intentId,
        reportAction(result: ToolActionResult) {
          if (!sealed) reported = reported ? unknownResult : snapshot(result);
        },
        seal() { sealed = true; },
        publish(uncertain = false) {
          if (!current()) return;
          const result = uncertain || !reported ? unknownResult : reported;
          turn.receipts.push(Object.freeze({ ...result, turnId: turn.turnId, callId, toolName, plugin, kind, intentId }));
          return result.status;
        },
      };
    },
  };
}
