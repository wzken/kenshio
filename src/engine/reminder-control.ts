import type { Context, Decision, PersonaRecord, ToolActionResult, UnifiedMessageEvent } from '../contracts.ts';
import { reminderAllowed } from './turn-awareness.ts';
import { actionReceipts, beginActionTurn, runActionCall } from './action-receipts.ts';
import { restrictPersonaTools } from './persona-tool-policy.ts';
import { turnToolCeilings } from './persona-resolve.ts';

const name = 'schedule_task';
const missing = '当前不能创建这个提醒，请在原会话核对提醒权限。';
const stale = '刚才的提醒请求已失效，未创建。请在原会话重新提出。';

/** A time answer is data, not an independent tool grant. The optional owner
 * handles exact matches and TTL; the host repeats all ordinary tool checks. */
export async function completeReminder(ctx: Context, event: UnifiedMessageEvent, text: string, turnId: string,
  decision: Decision, persona: PersonaRecord, now: number, signal: AbortSignal): Promise<{
    text: string; delivered?(messageId?: string): void; status?: ToolActionResult['status'];
  }> {
  const owner = ctx.get('reminderDialog');
  if (!owner || !owner.candidate(event, text, now)) return { text: stale };
  signal.throwIfAborted();
  const allowed = restrictPersonaTools(persona, decision.allowedTools);
  let authorized = false;
  try { authorized = reminderAllowed(ctx, event, { ...decision, allowedTools: allowed }, 'reminder.create'); }
  catch { /* A failed permission lookup must not leave a reusable answer. */ }
  const step = owner.inspect(event, text, now, authorized ? 'authorized' : 'discard');
  if (!authorized) return { text: missing };
  if (!step) return { text: stale };
  if (allowed) turnToolCeilings.set(event, Object.freeze([...allowed]));
  if ('text' in step) return step;
  const { args } = step;
  if (args.action !== 'message' || !Number.isSafeInteger(args.runAt) || args.runAt <= now || !args.payload.trim()) return { text: stale };
  const release = beginActionTurn(event, turnId);
  try {
    await runActionCall(event, name, turnId, () => ctx.pipeline.runTool(name,
      { action: 'message', payload: args.payload, runAt: args.runAt }, event, signal));
    signal.throwIfAborted();
    const receipt = actionReceipts(event).find(entry => entry.plugin === 'ext-cron' && entry.kind === 'reminder.create');
    if (receipt && ctx.get('reminderDialog') === owner && reminderAllowed(ctx, event, decision, receipt.kind)) {
      return { text: receipt.summary, status: receipt.status };
    }
  } catch { signal.throwIfAborted(); }
  finally { release(); }
  return { text: '无法核实创建结果，请先查看我的提醒，避免重复创建。', status: 'unknown' };
}
