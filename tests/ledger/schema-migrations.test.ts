import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { assertLedgerLayout, LEDGER_DDL, LEDGER_SCHEMA_VERSION, initLedgerSchema } from '../../src/ledger/schema.ts';
import { createPersonaStore } from '../../src/ledger/personas.ts';

const mediaDdl = LEDGER_DDL.find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS media_assets'))!;
const traceDdl = LEDGER_DDL.find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS turn_traces'))!;
const feedbackDdl = LEDGER_DDL.find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS proactive_feedback'))!;

describe('ledger schema initialization', () => {
  let db: Database.Database;

  afterEach(() => db?.close());

  function rejectWithoutChanges(reason: RegExp) {
    const before = db.serialize();
    expect(() => assertLedgerLayout(db)).toThrow(reason);
    expect(() => initLedgerSchema(db)).toThrow(reason);
    expect(db.serialize().equals(before)).toBe(true);
  }

  function createWithReplacement(current: string, replacement: string) {
    db = new Database(':memory:');
    for (const ddl of LEDGER_DDL) db.exec(ddl === current ? replacement : ddl);
    db.prepare("INSERT INTO ledger_meta VALUES ('schema_version', ?, 1)").run(String(LEDGER_SCHEMA_VERSION));
  }

  it('compares named columns independent of position and punctuation whitespace', () => {
    const personas = LEDGER_DDL.find((ddl) => ddl.includes('CREATE TABLE IF NOT EXISTS personas'))!;
    const alternate = personas.replace(",\n    preferences_json TEXT NOT NULL DEFAULT '{}'", '')
      .replace('revision INTEGER', "preferences_json TEXT NOT NULL DEFAULT '{}' , revision INTEGER");
    expect(alternate).not.toBe(personas);
    createWithReplacement(personas, alternate);
    expect(assertLedgerLayout(db)).toBe('current');
  });

  it('does not reorder composite keys or normalize whitespace inside literals', () => {
    createWithReplacement(mediaDdl, mediaDdl.replace('UNIQUE (sha256, scope_key)', 'UNIQUE (scope_key, sha256)'));
    rejectWithoutChanges(/media_assets/);
    db.close();
    createWithReplacement(mediaDdl, mediaDdl.replace("'image'", "'image '"));
    rejectWithoutChanges(/media_assets/);
  });

  it('accepts storage tables before creation and unrelated objects on a read-only reopen', () => {
    db = new Database(':memory:');
    db.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE unrelated(id INTEGER)');
    expect(assertLedgerLayout(db)).toBe('empty');
    initLedgerSchema(db, 1);
    db.exec('CREATE UNIQUE INDEX external_key ON unrelated(id)');
    db.pragma('query_only = ON');
    const before = db.serialize();
    expect(assertLedgerLayout(db)).toBe('current');
    initLedgerSchema(db, 2);
    expect(db.serialize().equals(before)).toBe(true);
    expect(db.prepare('SELECT * FROM meta').all()).toEqual([]);
  });

  it.each([
    'DROP TABLE ledger_meta',
    "DELETE FROM ledger_meta WHERE key = 'schema_version'",
    "UPDATE ledger_meta SET value = '8'",
    "UPDATE ledger_meta SET value = '9'",
    "UPDATE ledger_meta SET value = '11'",
    "UPDATE ledger_meta SET value = '010'",
    'DROP TABLE portrait_history',
    'DROP TABLE memory_retention',
    'DROP INDEX idx_quality_owner_time',
    'DROP TABLE maintenance_cursors',
    'DROP TABLE memory_consents',
    'DROP TABLE companion_consents',
    'DROP TRIGGER trg_memory_maintenance_no_update',
    "UPDATE ledger_meta SET value = 'bad'",
    'ALTER TABLE personas DROP COLUMN preferences_json',
    'DROP TABLE fts_atoms',
    'DROP INDEX idx_atoms_scope_persona',
    'DROP INDEX uq_core_blocks_partition; CREATE INDEX uq_core_blocks_partition ON core_blocks(key)',
    'DROP TRIGGER trg_atoms_append_only',
    'CREATE UNIQUE INDEX uq_atoms_adapter_message ON atoms(adapter_id, message_id)',
  ])('refuses a non-current ledger without repair: %s', (change) => {
    db = new Database(':memory:');
    initLedgerSchema(db);
    db.exec(change);
    rejectWithoutChanges(/ledger/i);
  });

  it.each([
    mediaDdl.replace('UNIQUE (sha256, scope_key)', 'UNIQUE (sha256)'),
    mediaDdl.replace("'image', 'audio', 'video', 'file'", "'image', 'audio', 'video'"),
    mediaDdl.replace("'ephemeral', 'meme', 'pinned', 'file'", "'ephemeral', 'meme', 'pinned'"),
    mediaDdl.replace('    is_meme INTEGER,\n', ''),
  ])('rejects incompatible media constraints and preserves FTS', (ddl) => {
    createWithReplacement(mediaDdl, ddl);
    db.prepare(`INSERT INTO media_assets (
      seq, sha256, ext, mime, bytes, role, scope_key, visibility, review_status, created_at
    ) VALUES (41, 'old', 'png', 'image/png', 1, 'pinned', 'qq:group:1', 'group_shared', 'approved', 1)`).run();
    db.prepare('INSERT INTO fts_media(rowid, content_seg) VALUES (41, ?)').run('old caption');

    rejectWithoutChanges(/media_assets/);
    expect(db.prepare('SELECT sha256 FROM media_assets').pluck().get()).toBe('old');
    expect(db.prepare('SELECT content_seg FROM fts_media').pluck().get()).toBe('old caption');
  });

  it('creates current scoped media uniqueness and file roles', () => {
    db = new Database(':memory:');
    initLedgerSchema(db);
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

  it('rejects media with an incompatible additional uniqueness constraint', () => {
    db = new Database(':memory:');
    initLedgerSchema(db);
    db.exec('CREATE UNIQUE INDEX old_sha_unique ON media_assets(sha256)');
    rejectWithoutChanges(/old_sha_unique/);
  });

  it.each(["'running', ", "'aborted', ", "'interrupted', "])(
    'rejects incompatible trace constraints missing %s', (missing) => {
      createWithReplacement(traceDdl, traceDdl.replace(missing, ''));
      db.prepare(`INSERT INTO turn_traces (
        id, impulse_id, scope_key, route, impulse_json, outcome, started_at, finished_at
      ) VALUES ('old', 'impulse', 'qq:group:1', 'chat', '{}', 'committed', 1, 2)`).run();
      rejectWithoutChanges(/turn_traces/);
      expect(db.prepare('SELECT id FROM turn_traces').pluck().get()).toBe('old');
    },
  );

  it('creates the current trace outcomes and rejects unknown ones', () => {
    db = new Database(':memory:');
    initLedgerSchema(db);
    const insert = db.prepare(`INSERT INTO turn_traces (
      id, impulse_id, scope_key, route, impulse_json, outcome, started_at, finished_at
    ) VALUES (?, 'impulse', 'qq:group:1', 'chat', '{}', ?, 1, 2)`);
    insert.run('aborted', 'aborted');
    insert.run('interrupted', 'interrupted');
    expect(() => insert.run('invalid', 'unknown')).toThrow(/CHECK/);
    initLedgerSchema(db);
    expect(db.prepare('SELECT COUNT(*) AS count FROM turn_traces').get()).toEqual({ count: 2 });
  });

  it.each([
    feedbackDdl.replace("'ignored', 'hushed'", "'ignored'"),
    feedbackDdl.replace("    action_tier TEXT NOT NULL DEFAULT 'text'\n      CHECK (action_tier IN ('react', 'meme', 'short_text', 'full_text', 'text')),\n", ''),
  ])('rejects incompatible feedback tables', (ddl) => {
    createWithReplacement(feedbackDdl, ddl);
    db.prepare(`INSERT INTO proactive_feedback (impulse_id, scope_key, status, delivered_at)
      VALUES ('old', 'qq:group:1', 'replied', 1)`).run();
    rejectWithoutChanges(/proactive_feedback/);
    expect(db.prepare('SELECT impulse_id FROM proactive_feedback').pluck().get()).toBe('old');
  });

  it('creates the current feedback statuses and action tiers', () => {
    db = new Database(':memory:');
    initLedgerSchema(db);
    db.prepare(`INSERT INTO proactive_feedback (impulse_id, scope_key, status, action_tier, delivered_at)
      VALUES ('new', 'qq:group:1', 'hushed', 'short_text', 2)`).run();
    initLedgerSchema(db);
    expect(db.prepare('SELECT impulse_id FROM proactive_feedback').all()).toEqual([{ impulse_id: 'new' }]);
  });

  it('does not add missing capability columns to an unversioned persona database', () => {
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

    rejectWithoutChanges(/ledger_meta/);
    expect(db.prepare('SELECT body FROM personas').pluck().get()).toBe('保留正文');
  });

  it('creates the current persona capability defaults and constraints', () => {
    db = new Database(':memory:');
    initLedgerSchema(db);
    db.exec(`INSERT INTO personas (id, name, body, begin_dialogs, revision, created_at, updated_at)
      VALUES ('legacy', '旧人格', '保留正文', '[{"role":"user","content":"在吗"}]', 7, 1, 2)`);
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
      isDefault: false,
      revision: 7,
      createdAt: 1,
      updatedAt: 2,
    });
    expect(() => db.prepare("UPDATE personas SET tool_mode = 'invalid' WHERE id = 'legacy'").run())
      .toThrow(/CHECK/);
  });

  it('does not add or backfill a missing default persona flag', () => {
    db = new Database(':memory:');
    const personaDdl = LEDGER_DDL.find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS personas'))!;
    db.exec(personaDdl.replace(/^    is_default.*\n/m, ''));
    db.exec(`INSERT INTO personas (id, name, body, created_at, updated_at) VALUES
      ('older', 'Older', 'older body', 1, 1), ('kenshio', 'Kenshio', 'kenshio body', 2, 2)`);

    rejectWithoutChanges(/ledger_meta/);
  });

  it('does not select a default at initialization or overwrite user selections', () => {
    db = new Database(':memory:');
    initLedgerSchema(db);
    db.exec(`INSERT INTO personas (id, name, body, created_at, updated_at) VALUES
      ('older', 'Older', 'older body', 1, 1), ('kenshio', 'Kenshio', 'kenshio body', 2, 2)`);
    initLedgerSchema(db);
    expect(db.prepare('SELECT sum(is_default) FROM personas').pluck().get()).toBe(0);
    const store = createPersonaStore(db);
    store.setDefault('kenshio');
    expect(() => db.prepare("UPDATE personas SET is_default = 1 WHERE id = 'older'").run()).toThrow(/UNIQUE/);
    store.setDefault('older');
    initLedgerSchema(db);
    expect(store.getDefault()?.id).toBe('older');
    expect(store.get('kenshio')).toMatchObject({ body: 'kenshio body', isDefault: false });
  });

  it('refuses unpartitioned atoms and core blocks without rebuilding them', () => {
    db = new Database(':memory:');
    const atomDdl = LEDGER_DDL.find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS atoms'))!;
    const coreDdl = LEDGER_DDL.find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS core_blocks'))!;
    db.exec(atomDdl.replace('    persona_id TEXT,\n', ''));
    db.exec(coreDdl.replace('    persona_id TEXT,\n', '').replace("    meta TEXT NOT NULL DEFAULT '{}'", "    meta TEXT NOT NULL DEFAULT '{}',\n    PRIMARY KEY (scope_key, key)"));
    db.prepare(`INSERT INTO atoms(id, kind, scope_key, visibility, content, created_at)
      VALUES ('original', 'utterance', 'qq:group:1', 'group_shared', 'original content', 1)`).run();
    db.prepare(`INSERT INTO core_blocks(scope_key, key, visibility, label, content, revision, updated_at)
      VALUES ('qq:group:1', 'profile', 'group_shared', 'original label', 'original block', 8, 9)`).run();

    rejectWithoutChanges(/ledger_meta/);
  });

  it('creates independent brain partitions with immutable atom identity', () => {
    db = new Database(':memory:');
    initLedgerSchema(db);
    db.prepare(`INSERT INTO atoms(id, kind, scope_key, visibility, content, created_at)
      VALUES ('original', 'utterance', 'qq:group:1', 'group_shared', 'original content', 1)`).run();
    db.prepare(`INSERT INTO core_blocks(scope_key, key, visibility, label, content, revision, updated_at)
      VALUES ('qq:group:1', 'profile', 'group_shared', 'original label', 'original block', 8, 9)`).run();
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
