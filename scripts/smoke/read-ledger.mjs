import { DatabaseSync } from 'node:sqlite';
import { fact, greeting } from './memory-fixture.mjs';

const db = new DatabaseSync('/app/data/memory.db', { readOnly: true });
db.exec('PRAGMA busy_timeout = 3000');
db.exec('BEGIN');
const coreBlocks = db.prepare('SELECT * FROM core_blocks ORDER BY scope_key, persona_id, key').all();
const utterances = db.prepare(`
  SELECT id, seq, message_id, scope_key, visibility, content, author_id
  FROM atoms WHERE kind = 'utterance' AND content IN (?, ?) ORDER BY seq
`).all(fact.source, greeting);
const claims = db.prepare(`
  SELECT id, seq, scope_key, visibility, content, subject_key, is_active FROM atoms
  WHERE kind = 'claim' ORDER BY seq
`).all();
const evidence = db.prepare(`
  SELECT src_id, dst_id, scope_key, visibility FROM links WHERE relation = 'DERIVED_FROM' ORDER BY seq
`).all();
const cursors = db.prepare('SELECT scope_key, last_seq FROM distill_cursor ORDER BY scope_key').all();
db.close();
console.log(JSON.stringify({ coreBlocks, utterances, claims, evidence, cursors }));
