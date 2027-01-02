// Child of quote-index.test.ts so --no-addons exercises the real fallback.
import { strictEqual } from 'node:assert/strict';
import type { Database } from 'better-sqlite3';
import { buildQuoteIndexOffline, initConversationLedgerSchema, replyVetoSql } from '../../src/ledger/quote-index.ts';
import { initLedgerSchema } from '../../src/ledger/schema.ts';
import { withheldMessage } from '../../src/ledger/turn-continuity.ts';
import { openCompatDatabase } from '../../src/plugins/storage-sqlite/sqlite-driver.ts';

const bench = process.env.KENSHIO_QUOTE_BENCH === '1';
const size = bench ? 50_000 : 4000;
const scope = 'qq:group:100';
const { db, driver } = openCompatDatabase(':memory:');
const query = (db: Database, id: string) => withheldMessage(db, scope, 'qq', id);

function append(db: Database, start: number, count: number) {
  const insert = db.prepare(`INSERT INTO atoms
    (id,kind,scope_key,visibility,adapter_id,content,author_id,message_id,meta,created_at)
    VALUES (?, 'utterance', ?, 'group_shared', 'qq', 'fixture', ?, ?, ?, ?)`);
  db.transaction(() => {
    for (let n = start; n < start + count; n++) {
      const reply = n % 2 === 0;
      const id = String(n);
      const meta = reply ? { source: 'reply.send', platformMessageId: id,
        modelUse: n % 1000 === 2 ? 'recalled' : undefined } : { origin: 'inbound' };
      insert.run(id, scope, reply ? null : 'u', reply ? null : id, JSON.stringify(meta), n);
    }
  })();
}

function median(run: () => void, repeats = 1, reset?: () => void) {
  const samples = [];
  for (let i = 0; i < 7; i++) {
    const start = performance.now();
    for (let j = 0; j < repeats; j++) run();
    samples.push((performance.now() - start) / repeats);
    reset?.();
  }
  return samples.sort((a, b) => a - b)[3];
}

function measure(indexed: boolean) {
  const { db } = openCompatDatabase(':memory:');
  try {
    if (indexed) initConversationLedgerSchema(db);
    else initLedgerSchema(db);
    append(db, 1, size);
    strictEqual(query(db, '2'), true);
    strictEqual(query(db, String(size)), false);
    const missMs = median(() => query(db, String(size)), indexed ? 1000 : 1);
    const hitMs = median(() => query(db, '2'), indexed ? 1000 : 1);
    const writeMs = median(() => {
      db.exec('BEGIN');
      append(db, size + 1, 5000);
      db.exec('ROLLBACK');
    });
    const restrictMs = median(() => {
      db.exec(`BEGIN; UPDATE atoms SET meta=json_set(meta,'$.modelUse','edited')
        WHERE seq<=2000 AND author_id IS NULL; ROLLBACK`);
    });
    const buildMs = indexed ? undefined : median(() => buildQuoteIndexOffline(db), 1,
      () => db.exec('DROP INDEX idx_atoms_quote_veto'));
    return { missMs, hitMs, writeMs, restrictMs, buildMs };
  } finally { db.close(); }
}

try {
  initLedgerSchema(db);
  append(db, 1, size);
  function explain() {
    strictEqual(query(db, '2'), true);
    strictEqual(query(db, String(size)), false);
    return db.prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${replyVetoSql}`)
      .all(scope, 'qq', '2').map(row => row.detail).join('; ');
  }
  const old = explain();
  buildQuoteIndexOffline(db);
  const plan = explain();
  db.exec('ANALYZE');
  const analyzed = explain();
  console.log(JSON.stringify({ driver, sqlite: db.prepare('SELECT sqlite_version()').pluck().get(), old, plan, analyzed,
    ...(bench && { without: measure(false), with: measure(true) }) }));
} finally { db.close(); }
