// Run directly with Node 24, not as a timing assertion in CI.
import Database from 'better-sqlite3';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { initLedgerSchema } from '../../src/ledger/schema.ts';
import { readConversations } from '../../src/studio/conversations.ts';

for (const size of [10_000, 100_000]) {
  const db = new Database(':memory:');
  initLedgerSchema(db);
  const wall = createPrivacyWall(db);
  const insert = db.prepare(`INSERT INTO atoms (id,kind,scope_key,visibility,adapter_id,content,author_id,author_name,meta,created_at)
    VALUES (?,'utterance',?,'group_shared','onebot',?,'42','Alice',?,?)`);
  function add(i: number) {
    insert.run(`id-${i}`, `qq:group:${i % 1000}`, `对话消息 ${i} ${i % 9999 === 0 ? 'needle' : 'normal'}`,
      JSON.stringify({ origin: 'inbound', observed: true, instanceId: 'main' }), i);
  }
  db.transaction(() => { for (let i = 0; i < size; i++) add(i); })();
  function measure(query = '', connection = db, privacy = wall) {
    const start = performance.now();
    const result = readConversations(connection, privacy, new URLSearchParams(query));
    const elapsed = performance.now() - start;
    if (result.status !== 200) throw new Error('unexpected status');
    return { ms: +elapsed.toFixed(2), total: (result.body as { total: number }).total };
  }
  const cold = measure();
  const warm = measure('page=2');
  const search = measure('q=needle');
  const repeated = measure('q=needle');
  const fresh = new Database(db.serialize());
  const coldSearch = measure('q=needle', fresh, createPrivacyWall(fresh));
  fresh.close();
  const start = performance.now();
  add(size);
  const insertMs = +(performance.now() - start).toFixed(2);
  const updated = measure();
  const updatedSearch = measure('q=needle');
  console.log({ size, cold, warm, search, repeated, coldSearch, insertMs, updated, updatedSearch });
  db.close();
}
