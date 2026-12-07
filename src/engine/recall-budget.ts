import type { UnifiedMessageEvent } from '../contracts.ts';
import { createDeadline, raceWithSignal } from './timeout.ts';

const MAX_CALLS = 4;
const MAX_ELAPSED_MS = 15_000;
const MAX_RESULT_CHARS = 8_000;
const EXHAUSTED = '记忆工具预算已耗尽，请依据已有证据回答。';

interface RecallBudget {
  calls: number;
  elapsedMs: number;
  chars: number;
  running: boolean;
}

/** One shared budget per actual turn event, owned by the recall plugin. */
export function createRecallBudgetRunner() {
  const budgets = new WeakMap<UnifiedMessageEvent, RecallBudget>();

  return async function run(
    event: UnifiedMessageEvent | undefined,
    signal: AbortSignal,
    execute: (signal: AbortSignal, remainingChars: number) => Promise<string>,
  ): Promise<string> {
    signal.throwIfAborted();
    if (!event) return EXHAUSTED;
    let budget = budgets.get(event);
    if (!budget) {
      budget = { calls: 0, elapsedMs: 0, chars: 0, running: false };
      budgets.set(event, budget);
    }
    const remainingMs = MAX_ELAPSED_MS - budget.elapsedMs;
    const remainingChars = MAX_RESULT_CHARS - budget.chars;
    if (budget.running || budget.calls >= MAX_CALLS || remainingMs <= 0 || remainingChars <= 0) {
      return EXHAUSTED;
    }

    budget.calls += 1;
    budget.running = true;
    const startedAt = performance.now();
    const deadline = createDeadline(signal, remainingMs, 'MEMORY_RECALL_BUDGET');
    try {
      const result = await raceWithSignal(execute(deadline.signal, remainingChars), deadline.signal);
      const text = result.length <= remainingChars ? result : result.slice(0, remainingChars);
      budget.chars += text.length;
      return text;
    } catch (error) {
      if (signal.aborted) throw error;
      if (deadline.signal.aborted) {
        budget.elapsedMs = MAX_ELAPSED_MS;
        return EXHAUSTED;
      }
      throw error;
    } finally {
      deadline.dispose();
      budget.elapsedMs += performance.now() - startedAt;
      budget.running = false;
    }
  };
}
