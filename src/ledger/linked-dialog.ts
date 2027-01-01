import type { Database } from 'better-sqlite3';
import type { ScopeKey } from '../contracts.ts';

// Each transport address occupies exactly one slot, regardless of direction or
// changes in the configured bot account. There is deliberately no upsert.
export const linkedDialogTables = ['conversation_links'] as const;
export const linkedDialogDdl = [`CREATE TABLE conversation_links (
  qq_scope TEXT PRIMARY KEY NOT NULL, telegram_scope TEXT UNIQUE NOT NULL,
  qq_bot TEXT NOT NULL, telegram_bot TEXT NOT NULL,
  qq_persona TEXT NOT NULL, telegram_persona TEXT NOT NULL,
  qq_revision INTEGER NOT NULL, telegram_revision INTEGER NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('qq','telegram')),
  kind TEXT NOT NULL CHECK(kind IN ('name','task')),
  selection TEXT NOT NULL, preview_digest TEXT NOT NULL,
  confirmed_at INTEGER NOT NULL
)`];

export type Network = 'qq' | 'telegram';
export interface LinkEnd {
  scope: ScopeKey;
  bot: string;
  persona: string;
  revision: number;
}
export interface LinkGrant {
  qq: LinkEnd;
  telegram: LinkEnd;
  source: Network;
  kind: 'name' | 'task';
  selection: string;
  digest: string;
  confirmedAt: number;
}

interface Row {
  qq_scope: ScopeKey; telegram_scope: ScopeKey;
  qq_bot: string; telegram_bot: string;
  qq_persona: string; telegram_persona: string;
  qq_revision: number; telegram_revision: number;
  source: Network; kind: LinkGrant['kind']; selection: string; preview_digest: string; confirmed_at: number;
}

export function hasLink(db: Database, scope: ScopeKey): boolean {
  return !!db.prepare('SELECT 1 FROM conversation_links WHERE qq_scope=? OR telegram_scope=?').get(scope, scope);
}

/** Always bind the requesting endpoint, including its actual bot account. */
export function readLink(db: Database, scope: ScopeKey, bot: string): LinkGrant | undefined {
  const row = db.prepare<[ScopeKey, string, ScopeKey, string], Row>(`SELECT * FROM conversation_links
    WHERE (qq_scope=? AND qq_bot=?) OR (telegram_scope=? AND telegram_bot=?)`).get(scope, bot, scope, bot);
  if (!row) return;
  return {
    qq: { scope: row.qq_scope, bot: row.qq_bot, persona: row.qq_persona, revision: row.qq_revision },
    telegram: { scope: row.telegram_scope, bot: row.telegram_bot, persona: row.telegram_persona, revision: row.telegram_revision },
    source: row.source, kind: row.kind, selection: row.selection, digest: row.preview_digest, confirmedAt: row.confirmed_at,
  };
}

export function insertLink(db: Database, grant: LinkGrant) {
  if (!db.inTransaction) throw new Error('Link confirmation requires a transaction');
  const { qq, telegram, source, kind, selection, digest, confirmedAt } = grant;
  db.prepare(`INSERT INTO conversation_links (qq_scope,telegram_scope,qq_bot,telegram_bot,qq_persona,telegram_persona,
    qq_revision,telegram_revision,source,kind,selection,preview_digest,confirmed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(qq.scope, telegram.scope, qq.bot, telegram.bot, qq.persona, telegram.persona,
      qq.revision, telegram.revision, source, kind, selection, digest, confirmedAt);
}

export function revokeLink(db: Database, scope: ScopeKey, bot: string) {
  db.prepare(`DELETE FROM conversation_links WHERE (qq_scope=? AND qq_bot=?) OR (telegram_scope=? AND telegram_bot=?)`)
    .run(scope, bot, scope, bot);
}
