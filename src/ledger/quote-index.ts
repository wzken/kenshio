import type { Database } from 'better-sqlite3';
import { assertLedgerLayout, initLedgerSchema } from './schema.ts';

// Keep the partial predicate and expression identical in the index and query.
// Guard each extraction separately: SQLite may reorder WHERE terms. Do not
// cast IDs (a JSON number did not match a text transport ID before indexing).
const restrictedReply = `kind='utterance' AND author_id IS NULL AND instr(meta,'"modelUse"')>0
  AND CASE WHEN json_valid(meta) THEN json_type(meta,'$.modelUse') IS NOT NULL
    AND json_extract(meta,'$.source')='reply.send' END`;
const platformId = `CASE WHEN json_valid(meta) THEN json_extract(meta,'$.platformMessageId') END`;
const createIndex = `CREATE INDEX main.idx_atoms_quote_veto
  ON atoms (scope_key, adapter_id, ${platformId}) WHERE ${restrictedReply}`;

export const replyVetoSql = `SELECT 1 FROM atoms WHERE scope_key=? AND adapter_id=?
  AND ${restrictedReply} AND ${platformId}=? LIMIT 1`;

/** Only install the optional index in the transaction that creates atoms.
 * Even an existing ledger with zero messages must remain validation-only. */
export function initConversationLedgerSchema(db: Database): void {
  db.transaction(() => {
    const existing = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='atoms' COLLATE NOCASE").get();
    initLedgerSchema(db);
    if (!existing) db.exec(createIndex);
  })();
}

/** Explicit maintenance on a stopped, backed-up ledger. Never invoked by startup.
 * CREATE fails on a name conflict rather than replacing an unknown object. */
export function buildQuoteIndexOffline(db: Database): void {
  if (db.inTransaction) throw new Error('Quote index maintenance requires a dedicated connection');
  db.transaction(() => {
    if (assertLedgerLayout(db) !== 'current') throw new Error('Missing ledger schema');
    db.exec(createIndex);
  }).exclusive();
}
