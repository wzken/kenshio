import type { Database } from 'better-sqlite3';
import type { TurnTraceRecord, UnifiedImpulse } from '../contracts.ts';
import type { TurnRunnerOptions } from './turn-runner.ts';
import { recordTurnTrace } from './replay.ts';

/** Control messages include confirmation codes and private queries. Never store them in replay traces. */
export function traceImpulse(impulse: UnifiedImpulse, control: boolean): UnifiedImpulse {
  if (!control) return impulse;
  return { id: impulse.id, kind: impulse.kind, scopeKey: impulse.scopeKey, chatType: impulse.chatType,
    network: impulse.network, receivedAt: impulse.receivedAt, skipMemory: true,
    text: impulse.chatType === 'group' ? '（群聊控制消息）' : '（私聊记忆操作）' };
}

export function recordFinish(
  db: Database, log: Pick<NonNullable<TurnRunnerOptions['log']>, 'warn'>, now: () => number,
  base: Omit<TurnTraceRecord, 'outcome' | 'finishedAt' | 'error'>,
  outcome: TurnTraceRecord['outcome'],
  error?: string,
): void {
  const finishedAt = now();
  try {
    const result = db.prepare(
      `UPDATE turn_traces SET
         impulse_id = ?, scope_key = ?, route = ?, node_path = ?, segment_tokens = ?,
         prompt_tokens = ?, completion_tokens = ?, cached_tokens = ?, recall_debug = ?,
         gate_decisions = ?, effects = ?, impulse_json = ?, persona_id = ?, parameters_json = ?,
         outcome = ?, error = ?, started_at = ?, finished_at = ?
       WHERE id = ?`,
    ).run(
      base.impulseId,
      base.scopeKey,
      base.route,
      JSON.stringify(base.nodePath),
      JSON.stringify(base.segmentTokens),
      base.promptTokens,
      base.completionTokens,
      base.cachedTokens,
      base.recallDebug ? JSON.stringify(base.recallDebug) : null,
      JSON.stringify(base.gateDecisions),
      JSON.stringify(base.effects),
      JSON.stringify(base.impulse),
      base.personaId ?? null,
      JSON.stringify(base.parameters ?? {}),
      outcome,
      error ?? null,
      base.startedAt,
      finishedAt,
      base.id,
    );
    if (result.changes === 0) {
      recordTurnTrace(db, { ...base, outcome, finishedAt, ...(error ? { error } : {}) });
    }
  } catch (err) {
    log.warn('写 turn_traces 失败（忽略）', err);
  }
}
