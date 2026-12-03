import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { LEDGER_DDL, initLedgerSchema } from '../../src/ledger/schema.ts';
import { createPersonaStore } from '../../src/ledger/personas.ts';

const mediaDdl = LEDGER_DDL.find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS media_assets'))!;
const traceDdl = LEDGER_DDL.find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS turn_traces'))!;

describe('existing ledger constraint repairs', () => {
  let db: Database.Database;

  afterEach(() => db?.close());

  it.each([
    { identity: 'UNIQUE (sha256)', kind: false, role: false },
    { identity: 'UNIQUE (sha256)', kind: true, role: true },
    { identity: 'UNIQUE (sha256, scope_key)', kind: true, role: false },
    { identity: 'UNIQUE (sha256, scope_key)', kind: false, role: true },
    { identity: 'CHECK (length(sha256) > 0)', kind: true, role: true },
  ])('repairs media constraints for $identity, kind=$kind, role=$role', (legacy) => {
    db = new Database(':memory:');
    const ddl = mediaDdl
      .replace('UNIQUE (sha256, scope_key)', legacy.identity)
      .replace("'image', 'audio', 'video', 'file'", legacy.kind ? "'image', 'audio', 'video', 'file'" : "'image', 'audio', 'video'")
      .replace("'ephemeral', 'meme', 'pinned', 'file'", legacy.role ? "'ephemeral', 'meme', 'pinned', 'file'" : "'ephemeral', 'meme', 'pinned'")
      .replace('    is_animated_meme INTEGER NOT NULL DEFAULT 0,\n', '')
      .replace('    is_meme INTEGER,\n', '')
      .replace('    meme_confidence REAL,\n', '');
    db.exec(ddl);
    db.exec('CREATE INDEX custom_media_caption ON media_assets(caption)');
    const insert = db.prepare(`INSERT INTO media_assets (
      seq, sha256, ext, mime, bytes, role, scope_key, visibility, review_status,
      caption, source_atom_id, created_at
    ) VALUES (?, ?, 'png', 'image/png', 10, 'pinned', 'qq:group:1', 'group_shared', 'approved', 'existing caption', 'source-atom', 123)`);
    insert.run(41, 'same-sha');
    insert.run(99, 'deleted-sha');
    db.prepare('DELETE FROM media_assets WHERE seq = 99').run();
    db.exec("CREATE VIRTUAL TABLE fts_media USING fts5(content_seg, tokenize = 'unicode61')");
    db.prepare('INSERT INTO fts_media(rowid, content_seg) VALUES (41, ?)').run('existing caption');

    initLedgerSchema(db);
    initLedgerSchema(db);

    expect(db.prepare('SELECT * FROM media_assets WHERE seq = 41').get()).toMatchObject({
      sha256: 'same-sha', scope_key: 'qq:group:1', visibility: 'group_shared',
      caption: 'existing caption', source_atom_id: 'source-atom', created_at: 123,
      is_animated_meme: 0, is_meme: null, meme_confidence: null,
    });
    expect(db.prepare('SELECT rowid FROM fts_media WHERE fts_media MATCH ?').get('caption')).toEqual({ rowid: 41 });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'media_assets'").all())
      .toEqual(expect.arrayContaining([
        { name: 'custom_media_caption' }, { name: 'idx_media_scope' }, { name: 'idx_media_review' },
      ]));
    const scopedInsert = db.prepare(`INSERT INTO media_assets (
      sha256, ext, mime, kind, bytes, role, scope_key, visibility, review_status, created_at
    ) VALUES (?, 'txt', 'text/plain', 'file', 10, 'file', ?, 'private', 'pending', 124)`);
    const result = scopedInsert.run('same-sha', 'qq:private:2');
    expect(Number(result.lastInsertRowid)).toBeGreaterThan(99);
    expect(() => scopedInsert.run('same-sha', 'qq:private:2')).toThrow(/UNIQUE/);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
  });

  it('removes a sha-only unique index even when the scoped constraint already exists', () => {
    db = new Database(':memory:');
    db.exec(mediaDdl);
    db.exec('CREATE UNIQUE INDEX legacy_sha_unique ON media_assets(sha256)');
    initLedgerSchema(db);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'legacy_sha_unique'").get()).toBeUndefined();
  });

  it('preserves a historical media sequence when the legacy table is empty', () => {
    db = new Database(':memory:');
    db.exec(mediaDdl.replace('UNIQUE (sha256, scope_key)', 'UNIQUE (sha256)'));
    db.prepare(`INSERT INTO media_assets (
      seq, sha256, ext, mime, bytes, role, scope_key, visibility, review_status, created_at
    ) VALUES (41, 'historical', 'png', 'image/png', 1, 'pinned', 'qq:group:1', 'group_shared', 'approved', 1)`).run();
    db.prepare('DELETE FROM media_assets').run();
    expect(db.prepare('SELECT COUNT(*) AS count FROM media_assets').get()).toEqual({ count: 0 });
    expect(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'media_assets'").get()).toEqual({ seq: 41 });

    initLedgerSchema(db);

    expect(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'media_assets'").get()).toEqual({ seq: 41 });
    const inserted = db.prepare(`INSERT INTO media_assets (
      sha256, ext, mime, kind, bytes, role, scope_key, visibility, review_status, created_at
    ) VALUES ('next', 'txt', 'text/plain', 'file', 1, 'file', 'qq:group:1', 'group_shared', 'pending', 2)`).run();
    expect(Number(inserted.lastInsertRowid)).toBeGreaterThan(41);
  });

  it('rolls back the complete initialization if existing media violates the repaired constraints', () => {
    db = new Database(':memory:');
    db.exec(mediaDdl
      .replace('UNIQUE (sha256, scope_key)', 'UNIQUE (sha256)')
      .replace("CHECK (visibility IN ('public', 'group_shared', 'private'))", ''));
    db.prepare(`INSERT INTO media_assets (
      seq, sha256, ext, mime, bytes, role, scope_key, visibility, review_status, created_at
    ) VALUES (41, 'sha', 'png', 'image/png', 1, 'pinned', 'qq:group:1', 'secret', 'approved', 1)`).run();
    expect(() => initLedgerSchema(db)).toThrow(/CHECK/);
    expect(db.prepare('SELECT seq, visibility FROM media_assets').all()).toEqual([{ seq: 41, visibility: 'secret' }]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('atoms', 'media_assets_migrated')").all()).toEqual([]);
  });

  it.each(["'aborted', ", "'interrupted', "])(
    'repairs a partially upgraded turn trace CHECK missing %s', (missing) => {
      db = new Database(':memory:');
      db.exec(traceDdl.replace(missing, ''));
      db.prepare(`INSERT INTO turn_traces (
        id, impulse_id, scope_key, route, impulse_json, outcome, started_at, finished_at
      ) VALUES ('old', 'impulse', 'qq:group:1', 'chat', '{}', 'committed', 1, 2)`).run();
      initLedgerSchema(db);
      initLedgerSchema(db);
      const insert = db.prepare(`INSERT INTO turn_traces (
        id, impulse_id, scope_key, route, impulse_json, outcome, started_at, finished_at
      ) VALUES (?, 'impulse', 'qq:group:1', 'chat', '{}', ?, 1, 2)`);
      expect(() => insert.run('aborted', 'aborted')).not.toThrow();
      expect(() => insert.run('interrupted', 'interrupted')).not.toThrow();
      expect(() => insert.run('invalid', 'unknown')).toThrow(/CHECK/);
      expect(db.prepare('SELECT outcome FROM turn_traces WHERE id = ?').get('old')).toEqual({ outcome: 'committed' });
    },
  );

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
      revision: 7,
      createdAt: 1,
      updatedAt: 2,
    });
    expect(() => db.prepare("UPDATE personas SET tool_mode = 'invalid' WHERE id = 'legacy'").run())
      .toThrow(/CHECK/);
  });
});
