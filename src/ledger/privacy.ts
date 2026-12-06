import type { Database, Statement } from 'better-sqlite3';
import { MEMBER_ALIAS_TTL_MS } from '../contracts.ts';
import type {
  AtomRecord,
  MemberAliasInput,
  PlatformNotice,
  PrivacyClause,
  PrivacyViewer,
  PrivacyWall,
} from '../contracts.ts';

export { MEMBER_ALIAS_TTL_MS };

/**
 * 隐私墙：全库检索的唯一过滤实现。
 *
 * - 群聊：`visibility = 'public' OR (group_shared AND scope_key = 本群)`；
 * - 私聊：`public`、本人 `private`、以及 TTL 内 `member_aliases` 授权的群 `group_shared`；
 * - scope_key 的网络前缀隔离私聊和群共享记忆；公开记忆仍可全局召回；
 * - `tableAlias` 只接受 `[A-Za-z_][A-Za-z0-9_]*` 白名单，值全部参数绑定（防 SQL 注入）；
 * - `memberAliasTtlMs` 缺省 30 天，传 0 关闭 TTL；
 * - `group_decrease` 通知立即删除别名，私聊瞬间失去该群跨群召回。
 */

const SAFE_ALIAS_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** 只接受 `<network>:(group|private):<id>`；非法 scope 一律 fail-closed。 */
export const SAFE_SCOPE_KEY_RE = /^[A-Za-z0-9_-]+:(?:group|private):[A-Za-z0-9_.:@-]+$/;

function validViewer(viewer: PrivacyViewer): boolean {
  if (!SAFE_SCOPE_KEY_RE.test(viewer.scopeKey)) return false;
  const first = viewer.scopeKey.indexOf(':');
  const second = viewer.scopeKey.indexOf(':', first + 1);
  const network = viewer.scopeKey.slice(0, first);
  const chatType = viewer.scopeKey.slice(first + 1, second);
  if (viewer.network !== network || viewer.chatType !== chatType) return false;
  if (viewer.uid !== undefined && !viewer.uid.trim()) return false;
  return true;
}

function aliasPrefix(alias?: string): string {
  if (alias === undefined || alias === '') return '';
  if (!SAFE_ALIAS_RE.test(alias)) {
    throw new Error(`Invalid SQL table alias "${alias}"`);
  }
  return `${alias}.`;
}

function normalizeTtl(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

interface ScopeRow {
  scope_key: string;
}

function tableExists(db: Database, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name = ?").get(name),
  );
}

export function createPrivacyWall(
  db: Database,
  options?: { memberAliasTtlMs?: number },
): PrivacyWall {
  const defaultTtl = normalizeTtl(options?.memberAliasTtlMs, MEMBER_ALIAS_TTL_MS);
  // `member_aliases` 由 schema 迁移创建；缓存存在性后不再每次 clause 都查 sqlite_master。
  // 若建墙时表尚未建立，保留一次惰性重试，避免测试/迁移顺序导致永久失效。
  let aliasesReady = tableExists(db, 'member_aliases');
  let ttlStatement: Statement | undefined;
  let noTtlStatement: Statement | undefined;

  function aliasesAvailable(): boolean {
    if (!aliasesReady) aliasesReady = tableExists(db, 'member_aliases');
    return aliasesReady;
  }

  function aliasStatements(): { ttl: Statement; noTtl: Statement } {
    if (!ttlStatement || !noTtlStatement) {
      ttlStatement = db.prepare(
        `SELECT DISTINCT scope_key FROM member_aliases
         WHERE uid = ? AND visibility = 'group_shared' AND scope_key GLOB ? AND last_seen >= ?
         ORDER BY scope_key`,
      );
      noTtlStatement = db.prepare(
        `SELECT DISTINCT scope_key FROM member_aliases
         WHERE uid = ? AND visibility = 'group_shared' AND scope_key GLOB ?
         ORDER BY scope_key`,
      );
    }
    return { ttl: ttlStatement, noTtl: noTtlStatement };
  }

  function authorizedGroupScopes(viewer: PrivacyViewer, ttl: number): string[] {
    if (viewer.chatType !== 'private' || !viewer.uid) return [];

    if (!aliasesAvailable()) return [];
    const now = viewer.now ?? Date.now();
    const pattern = `${viewer.network}:group:*`;
    const statements = aliasStatements();
    const rows = ttl > 0
      ? (statements.ttl.all(viewer.uid, pattern, now - ttl) as ScopeRow[])
      : (statements.noTtl.all(viewer.uid, pattern) as ScopeRow[]);
    return rows.map((row) => row.scope_key).filter((scopeKey) => SAFE_SCOPE_KEY_RE.test(scopeKey));
  }

  const service: PrivacyWall = {
    clause(viewer, alias, clauseOptions): PrivacyClause {
      const prefix = aliasPrefix(alias);
      // 非法 scopeKey 不得静默退化成 public 查询；直接返回永不命中的片段。
      if (!validViewer(viewer)) {
        return { sql: '1 = 0', params: [] };
      }
      const ttl = normalizeTtl(clauseOptions?.memberAliasTtlMs, defaultTtl);
      const context = clauseOptions?.personaContext;
      if (context && (typeof context.personaId !== 'string' || !context.personaId.trim()
        || !['shared', 'persona'].includes(context.memoryMode))) {
        return { sql: '1 = 0', params: [] };
      }
      const partition = clauseOptions?.visibilityOnly
        ? ''
        : context?.memoryMode === 'persona'
          ? ` AND ${prefix}persona_id = ?`
          : ` AND ${prefix}persona_id IS NULL`;
      const partitionParams = !clauseOptions?.visibilityOnly && context?.memoryMode === 'persona'
        ? [context.personaId]
        : [];
      const restrict = (visibility: PrivacyClause): PrivacyClause => ({
        sql: `(${visibility.sql} AND ${prefix}scope_key NOT GLOB 'persona:*'${partition})`,
        params: [...visibility.params, ...partitionParams],
      });

      if (viewer.chatType === 'group') {
        return restrict({
          sql: `(${prefix}visibility = 'public' OR (${prefix}visibility = 'group_shared' AND ${prefix}scope_key = ?))`,
          params: [viewer.scopeKey],
        });
      }

      const scopes = authorizedGroupScopes(viewer, ttl);
      if (scopes.length === 0) {
        return restrict({
          sql: `(${prefix}visibility = 'public' OR (${prefix}visibility = 'private' AND ${prefix}scope_key = ?))`,
          params: [viewer.scopeKey],
        });
      }
      const placeholders = scopes.map(() => '?').join(', ');
      return restrict({
        sql:
          `(${prefix}visibility = 'public'` +
          ` OR (${prefix}visibility = 'private' AND ${prefix}scope_key = ?)` +
          ` OR (${prefix}visibility = 'group_shared' AND ${prefix}scope_key IN (${placeholders})))`,
        params: [viewer.scopeKey, ...scopes],
      });
    },

    canRead(viewer, atom: AtomRecord, readOptions): boolean {
      if (!validViewer(viewer) || atom.scopeKey.startsWith('persona:')) return false;
      const context = readOptions?.personaContext;
      if (context && (typeof context.personaId !== 'string' || !context.personaId.trim()
        || !['shared', 'persona'].includes(context.memoryMode))) return false;
      if (context?.memoryMode === 'persona') {
        if (atom.personaId !== context.personaId) return false;
      } else if (atom.personaId != null) return false;
      if (atom.visibility === 'public') return true;
      if (atom.visibility === 'private') {
        return viewer.chatType === 'private' && atom.scopeKey === viewer.scopeKey;
      }
      if (atom.visibility !== 'group_shared') return false;
      if (viewer.chatType === 'group') return atom.scopeKey === viewer.scopeKey;
      return authorizedGroupScopes(viewer, defaultTtl).includes(atom.scopeKey);
    },

    recallScopes(viewer, clauseOptions): PrivacyViewer['scopeKey'][] {
      if (!validViewer(viewer)) return [];
      const ttl = normalizeTtl(clauseOptions?.memberAliasTtlMs, defaultTtl);
      const scopes: PrivacyViewer['scopeKey'][] = [viewer.scopeKey];
      if (viewer.chatType === 'private') {
        for (const scope of authorizedGroupScopes(viewer, ttl)) {
          scopes.push(scope as PrivacyViewer['scopeKey']);
        }
      }
      return scopes;
    },

    grantMembership(input: MemberAliasInput): void {
      const uid = String(input.uid ?? '').trim();
      const scopeKey = String(input.scopeKey ?? '').trim();
      const alias = String(input.alias ?? '').trim();
      if (!uid || !scopeKey || !alias) throw new Error('member alias requires uid/scopeKey/alias');
      const now = input.lastSeen ?? Date.now();
      db.prepare(
        `INSERT INTO member_aliases (uid, scope_key, alias, visibility, first_seen, last_seen)
         VALUES (?, ?, ?, 'group_shared', ?, ?)
         ON CONFLICT(uid, scope_key, alias) DO UPDATE SET
           last_seen = MAX(member_aliases.last_seen, excluded.last_seen)`,
      ).run(uid, scopeKey, alias, now, now);
    },

    revokeMembership(uid: string, groupScopeKey: string): number {
      const safeUid = String(uid ?? '').trim();
      const safeScope = String(groupScopeKey ?? '').trim();
      if (!safeUid || !safeScope) return 0;
      const info = db
        .prepare('DELETE FROM member_aliases WHERE uid = ? AND scope_key = ?')
        .run(safeUid, safeScope);
      return info.changes;
    },

    handleNotice(notice: PlatformNotice): { revoked: number } {
      if (notice.kind !== 'group_decrease') return { revoked: 0 };
      if (!notice.scopeKey.includes(':group:')) return { revoked: 0 };
      const uid = notice.actorId ?? notice.userId;
      if (!uid) return { revoked: 0 };
      return { revoked: service.revokeMembership(uid, notice.scopeKey) };
    },
  };

  return service;
}
