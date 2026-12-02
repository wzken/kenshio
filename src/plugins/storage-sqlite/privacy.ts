import type { Database } from 'better-sqlite3';
import type { PrivacyViewer, UnifiedMessageEvent } from '../../contracts.ts';
import { createPrivacyWall } from '../../ledger/privacy.ts';

export interface PrivacyClauseOptions {
  memberAliasTtlMs?: number;
}

/**
 * 唯一隐私墙：storage-sqlite 的旧知识库调用直接委托 `src/ledger/privacy.ts`。
 * 旧 kb_* 表仍使用 v1 `group:<gid>` / `private:<uid>` scope，因此这里只在参数边界
 * 去掉逻辑网络前缀，过滤逻辑/权限判定仍全部来自同一套 PrivacyWall。
 */
export function buildPrivacyClause(
  db: Database,
  event: UnifiedMessageEvent,
  alias?: string,
  options: PrivacyClauseOptions = {},
): { sql: string; params: unknown[] } {
  const network = event.platform === 'webchat' ? 'web' : 'qq';
  const target = event.chatType === 'group'
    ? event.groupId ?? event.sessionId.split(':').at(-1) ?? 'unknown'
    : event.senderId;
  const scopeKey = `${network}:${event.chatType}:${target}`;
  const viewer: PrivacyViewer = {
    scopeKey: scopeKey as PrivacyViewer['scopeKey'],
    network,
    chatType: event.chatType,
    ...(event.chatType === 'private' ? { uid: event.senderId } : {}),
  };
  const clause = createPrivacyWall(db).clause(viewer, alias, {
    memberAliasTtlMs: options.memberAliasTtlMs ?? 0,
  });
  const params = clause.params.map((value) =>
    typeof value === 'string' && value.startsWith(`${network}:`) ? value.slice(network.length + 1) : value,
  );
  return { sql: clause.sql, params };
}
