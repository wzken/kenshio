import type { Database } from 'better-sqlite3';
import type { UnifiedMessageEvent } from '../../contracts.ts';
import { viewerOf } from '../../engine/scope.ts';
import { createPrivacyWall } from '../../ledger/privacy.ts';

export interface PrivacyClauseOptions {
  memberAliasTtlMs?: number;
}

/**
 * 知识库与认知账本共享同一套 v2 作用域和 PrivacyWall。
 */
export function buildPrivacyClause(
  db: Database,
  event: UnifiedMessageEvent,
  alias?: string,
  options: PrivacyClauseOptions = {},
): { sql: string; params: unknown[] } {
  return createPrivacyWall(db).clause(viewerOf(event), alias, {
    memberAliasTtlMs: options.memberAliasTtlMs ?? 0,
    visibilityOnly: true,
  });
}
