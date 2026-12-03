import type {
  ProactiveDeliveryTier,
  ProactiveFeedback,
  ProactiveFeedbackOptions,
  ProactiveFeedbackRecord,
  ScopeKey,
} from '../../contracts.ts';

interface FeedbackRow {
  id: number;
  impulse_id: string;
  scope_key: string;
  status: ProactiveFeedbackRecord['status'];
  action_tier: ProactiveDeliveryTier;
  value_multiplier: number;
  delivered_at: number;
  replied_at: number | null;
}

function toRecord(row: FeedbackRow): ProactiveFeedbackRecord {
  return {
    id: row.id,
    impulseId: row.impulse_id,
    scopeKey: row.scope_key as ScopeKey,
    status: row.status,
    actionTier: row.action_tier,
    valueMultiplier: row.value_multiplier,
    deliveredAt: row.delivered_at,
    ...(row.replied_at !== null ? { repliedAt: row.replied_at } : {}),
  };
}

export function createProactiveFeedback(options: ProactiveFeedbackOptions): ProactiveFeedback {
  const now = options.now ?? (() => Date.now());
  const windowMs = options.windowMs ?? 30 * 60_000;

  function get(id: number): ProactiveFeedbackRecord {
    const row = options.db
      .prepare('SELECT * FROM proactive_feedback WHERE id = ?')
      .get(id) as FeedbackRow;
    return toRecord(row);
  }

  return {
    recordDelivery(input): ProactiveFeedbackRecord {
      const deliveredAt = input.deliveredAt ?? now();
      const info = options.db
        .prepare(
          `INSERT INTO proactive_feedback
             (impulse_id, scope_key, status, action_tier, value_multiplier, delivered_at)
           VALUES (?, ?, 'sent', ?, 1, ?)`,
        )
        .run(input.impulseId, input.scopeKey, input.actionTier, deliveredAt);
      return get(Number(info.lastInsertRowid));
    },

    recordHumanReply(scopeKey: ScopeKey, at = now()): number {
      const info = options.db
        .prepare(
          `UPDATE proactive_feedback
             SET status = 'replied', replied_at = ?, value_multiplier = 1.2
           WHERE scope_key = ? AND status = 'sent' AND action_tier != 'react'
             AND delivered_at >= ? AND delivered_at <= ?`,
        )
        .run(at, scopeKey, at - windowMs, at);
      return info.changes;
    },

    recordHush(scopeKey: ScopeKey, at = now(), overrideWindowMs?: number): number {
      const window = Math.max(0, Math.floor(overrideWindowMs ?? windowMs));
      const info = options.db
        .prepare(
          `UPDATE proactive_feedback
             SET status = 'hushed', replied_at = ?, value_multiplier = 0.5
           WHERE scope_key = ? AND status = 'sent' AND action_tier != 'react'
             AND delivered_at >= ? AND delivered_at <= ?`,
        )
        .run(at, scopeKey, at - window, at);
      return info.changes;
    },

    sweep(at = now()): number {
      const info = options.db
        .prepare(
          `UPDATE proactive_feedback
             SET status = 'ignored', value_multiplier = 0.8, swept_at = ?
           WHERE status = 'sent' AND action_tier != 'react'
             AND delivered_at <= ?`,
        )
        .run(at, at - windowMs);
      return info.changes;
    },

    valueMultiplier(scopeKey: ScopeKey): number {
      const row = options.db
        .prepare(
          `SELECT value_multiplier FROM proactive_feedback
           WHERE scope_key = ? ORDER BY delivered_at DESC, id DESC LIMIT 1`,
        )
        .get(scopeKey) as { value_multiplier: number } | undefined;
      return row?.value_multiplier ?? 1;
    },

    list(scopeKey?: ScopeKey): readonly ProactiveFeedbackRecord[] {
      const rows = scopeKey
        ? (options.db
            .prepare('SELECT * FROM proactive_feedback WHERE scope_key = ? ORDER BY delivered_at ASC, id ASC')
            .all(scopeKey) as FeedbackRow[])
        : (options.db
            .prepare('SELECT * FROM proactive_feedback ORDER BY delivered_at ASC, id ASC')
            .all() as FeedbackRow[]);
      return rows.map(toRecord);
    },
  };
}
