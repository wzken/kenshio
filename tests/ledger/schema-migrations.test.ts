import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { LEDGER_DDL, initLedgerSchema } from '../../src/ledger/schema.ts';
import { createPersonaStore } from '../../src/ledger/personas.ts';

const mediaDdl = LEDGER_DDL.find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS media_assets'))!;
const traceDdl = LEDGER_DDL.find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS turn_traces'))!;
const feedbackDdl = LEDGER_DDL.find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS proactive_feedback'))!;

describe('ledger schema initialization', () => {
  let db: Database.Database;

  afterEach(() => db?.close());

  it.each([
    mediaDdl.replace('UNIQUE (sha256, scope_key)', 'UNIQUE (sha256)'),
    mediaDdl.replace("'image', 'audio', 'video', 'file'", "'image', 'audio', 'video'"),
    mediaDdl.replace("'ephemeral', 'meme', 'pinned', 'file'", "'ephemeral', 'meme', 'pinned'"),
    mediaDdl.replace('    is_meme INTEGER,\n', ''),
  ])('recreates incompatible media tables from the current DDL', (ddl) => {
    db = new Database(':memory:');
    db.exec(ddl);
    db.prepare(`INSERT INTO media_assets (
      seq, sha256, ext, mime, bytes, role, scope_key, visibility, review_status, created_at
    ) VALUES (41, 'old', 'png', 'image/png', 1, 'pinned', 'qq:group:1', 'group_shared', 'approved', 1)`).run();
    db.exec("CREATE VIRTUAL TABLE fts_media USING fts5(content_seg, tokenize = 'unicode61')");
    db.prepare('INSERT INTO fts_media(rowid, content_seg) VALUES (41, ?)').run('old caption');

    initLedgerSchema(db);
    expect(db.prepare('SELECT * FROM media_assets').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM fts_media').all()).toEqual([]);
    const insert = db.prepare(`INSERT INTO media_assets (
      sha256, ext, mime, kind, bytes, role, scope_key, visibility, review_status, created_at
    ) VALUES ('new', 'txt', 'text/plain', 'file', 1, 'file', ?, 'private', 'pending', 2)`);
    insert.run('qq:private:1');
    insert.run('qq:private:2');
    expect(() => insert.run('qq:private:2')).toThrow(/UNIQUE/);
    initLedgerSchema(db);
    expect(db.prepare('SELECT COUNT(*) AS count FROM media_assets').get()).toEqual({ count: 2 });
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
  });

  it('recreates media with an incompatible additional uniqueness constraint', () => {
    db = new Database(':memory:');
    db.exec(mediaDdl);
    db.exec('CREATE UNIQUE INDEX old_sha_unique ON media_assets(sha256)');
    initLedgerSchema(db);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'old_sha_unique'").get()).toBeUndefined();
  });

  it.each(["'running', ", "'aborted', ", "'interrupted', "])(
    'recreates incompatible trace constraints missing %s', (missing) => {
      db = new Database(':memory:');
      db.exec(traceDdl.replace(missing, ''));
      db.prepare(`INSERT INTO turn_traces (
        id, impulse_id, scope_key, route, impulse_json, outcome, started_at, finished_at
      ) VALUES ('old', 'impulse', 'qq:group:1', 'chat', '{}', 'committed', 1, 2)`).run();
      initLedgerSchema(db);
      expect(db.prepare('SELECT * FROM turn_traces').all()).toEqual([]);
      const insert = db.prepare(`INSERT INTO turn_traces (
        id, impulse_id, scope_key, route, impulse_json, outcome, started_at, finished_at
      ) VALUES (?, 'impulse', 'qq:group:1', 'chat', '{}', ?, 1, 2)`);
      insert.run('aborted', 'aborted');
      insert.run('interrupted', 'interrupted');
      expect(() => insert.run('invalid', 'unknown')).toThrow(/CHECK/);
      initLedgerSchema(db);
      expect(db.prepare('SELECT COUNT(*) AS count FROM turn_traces').get()).toEqual({ count: 2 });
    },
  );

  it.each([
    feedbackDdl.replace("'ignored', 'hushed'", "'ignored'"),
    feedbackDdl.replace("    action_tier TEXT NOT NULL DEFAULT 'text'\n      CHECK (action_tier IN ('react', 'meme', 'short_text', 'full_text', 'text')),\n", ''),
  ])('recreates incompatible feedback tables', (ddl) => {
    db = new Database(':memory:');
    db.exec(ddl);
    db.prepare(`INSERT INTO proactive_feedback (impulse_id, scope_key, status, delivered_at)
      VALUES ('old', 'qq:group:1', 'replied', 1)`).run();
    initLedgerSchema(db);
    expect(db.prepare('SELECT * FROM proactive_feedback').all()).toEqual([]);
    db.prepare(`INSERT INTO proactive_feedback (impulse_id, scope_key, status, action_tier, delivered_at)
      VALUES ('new', 'qq:group:1', 'hushed', 'short_text', 2)`).run();
    initLedgerSchema(db);
    expect(db.prepare('SELECT impulse_id FROM proactive_feedback').all()).toEqual([{ impulse_id: 'new' }]);
  });

  it('adds persona capability columns to an existing database without data loss and is idempotent', () => {
    db = new Database(':memory:');
    db.exec(`
      CREATE TABLE personas (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        body TEXT NOT NULL,
        begin_dialogs TEXT NOT NULL DEFAULT '[]',
        revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    db.prepare(
      `INSERT INTO personas (id, name, body, begin_dialogs, revision, created_at, updated_at)
       VALUES ('legacy', '旧人格', '保留正文', '[{"role":"user","content":"在吗"}]', 7, 1, 2)`,
    ).run();

    initLedgerSchema(db);
    initLedgerSchema(db);

    const columns = db.prepare('PRAGMA table_info(personas)').all() as Array<{
      name: string;
      dflt_value: string | null;
    }>;
    const defaults = Object.fromEntries(columns.map((column) => [column.name, column.dflt_value]));
    expect(defaults).toMatchObject({
      tool_mode: "'all'",
      selected_tools: "'[]'",
      error_reply: "''",
      memory_mode: "'shared'",
      is_default: '0',
    });

    const store = createPersonaStore(db);
    expect(store.get('legacy')).toMatchObject({
      id: 'legacy',
      name: '旧人格',
      body: '保留正文',
      beginDialogs: [{ role: 'user', content: '在吗' }],
      toolMode: 'all',
      selectedTools: [],
      errorReply: '',
      memoryMode: 'shared',
      isDefault: true,
      revision: 7,
      createdAt: 1,
      updatedAt: 2,
    });
    expect(() => db.prepare("UPDATE personas SET tool_mode = 'invalid' WHERE id = 'legacy'").run())
      .toThrow(/CHECK/);
  });

  it('backfills kenshio as the global default without overwriting later user selections', () => {
    db = new Database(':memory:');
    const personaDdl = LEDGER_DDL.find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS personas'))!;
    db.exec(personaDdl.replace(/^    is_default.*\n/m, ''));
    db.exec(`INSERT INTO personas (id, name, body, created_at, updated_at) VALUES
      ('older', 'Older', 'older body', 1, 1), ('kenshio', 'Kenshio', 'kenshio body', 2, 2)`);

    initLedgerSchema(db);
    const store = createPersonaStore(db);
    expect(store.getDefault()?.id).toBe('kenshio');
    expect(() => db.prepare("UPDATE personas SET is_default = 1 WHERE id = 'older'").run()).toThrow(/UNIQUE/);
    store.setDefault('older');
    initLedgerSchema(db);
    expect(store.getDefault()?.id).toBe('older');
    expect(store.get('kenshio')).toMatchObject({ body: 'kenshio body', isDefault: false });
  });

  it('preserves existing atom and core-block rows while creating independent brain partitions', () => {
    db = new Database(':memory:');
    const atomDdl = LEDGER_DDL.find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS atoms'))!;
    const coreDdl = LEDGER_DDL.find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS core_blocks'))!;
    db.exec(atomDdl.replace('    persona_id TEXT,\n', ''));
    db.exec(coreDdl.replace('    persona_id TEXT,\n', '').replace("    meta TEXT NOT NULL DEFAULT '{}'", "    meta TEXT NOT NULL DEFAULT '{}',\n    PRIMARY KEY (scope_key, key)"));
    db.prepare(`INSERT INTO atoms(id, kind, scope_key, visibility, content, created_at)
      VALUES ('original', 'utterance', 'qq:group:1', 'group_shared', 'original content', 1)`).run();
    db.prepare(`INSERT INTO core_blocks(scope_key, key, visibility, label, content, revision, updated_at)
      VALUES ('qq:group:1', 'profile', 'group_shared', 'original label', 'original block', 8, 9)`).run();

    initLedgerSchema(db);
    initLedgerSchema(db);

    expect(db.prepare('SELECT id, content, persona_id FROM atoms').all()).toEqual([
      { id: 'original', content: 'original content', persona_id: null },
    ]);
    expect(db.prepare('SELECT content, revision, updated_at, persona_id FROM core_blocks').all()).toEqual([
      { content: 'original block', revision: 8, updated_at: 9, persona_id: null },
    ]);
    const insert = db.prepare(`INSERT INTO core_blocks(scope_key, persona_id, key, visibility, label, content, updated_at)
      VALUES ('qq:group:1', ?, 'profile', 'group_shared', 'label', 'independent', 10)`);
    insert.run('role-a');
    insert.run('role-b');
    expect(() => insert.run(null)).toThrow(/UNIQUE/);
    expect(() => insert.run('role-a')).toThrow(/UNIQUE/);
    expect(db.prepare('SELECT COUNT(*) AS total FROM core_blocks').get()).toEqual({ total: 3 });
    expect(() => db.prepare("UPDATE atoms SET persona_id = 'role-a' WHERE id = 'original'").run()).toThrow(/append-only/);
  });
});
