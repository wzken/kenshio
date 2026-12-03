import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import type { AtomKind, SenderRole, Visibility } from '../../src/contracts.ts';
import { initLedgerSchema } from '../../src/ledger/schema.ts';
import { VECTOR_INDEX_MARKER } from '../../src/ledger/indexes.ts';
import { setLedgerMetaValue } from '../../src/ledger/schema.ts';

export type TestDb = Database.Database;

/** 打开一个已完成 v2 账本建表的内存库。 */
export function openLedgerDb(): TestDb {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  initLedgerSchema(db);
  return db;
}

/** 额外加载 sqlite-vec，并建立热/冷向量表（rowid = atoms.seq）。 */
export function openVectorLedgerDb(dimension = 4): TestDb {
  const db = openLedgerDb();
  sqliteVec.load(db);
  createVectorTables(db, dimension);
  return db;
}

export function createVectorTables(db: TestDb, dimension: number): void {
  db.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS vec_atoms_hot USING vec0(embedding float[${dimension}] distance_metric=cosine)`,
  );
  db.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS vec_atoms_cold USING vec0(embedding float[${dimension}] distance_metric=cosine)`,
  );
  // 与 `ensureVectorIndex` 同口径：在线表恒为 float32，并写入可校验的索引标记，
  // 否则召回侧无法确认查询向量的维度/编码是否与表一致（会安全降级为纯 FTS）。
  setLedgerMetaValue(
    db,
    VECTOR_INDEX_MARKER,
    JSON.stringify({ dimension, driver: 'better-sqlite3', type: 'float', modelId: '' }),
  );
}

export function tableExists(db: TestDb, name: string): boolean {
  const row = db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?").get(name);
  return Boolean(row);
}

export function tableNames(db: TestDb): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name")
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

export function columnNames(db: TestDb, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

export interface SeedAtomInput {
  id: string;
  personaId?: string;
  kind?: AtomKind;
  scopeKey?: string;
  visibility?: Visibility;
  content?: string;
  subjectKey?: string | null;
  anchors?: readonly string[];
  adapterId?: string | null;
  authorId?: string | null;
  authorName?: string | null;
  senderRole?: SenderRole | null;
  messageId?: string | null;
  mediaSha256?: string | null;
  enrichedText?: string | null;
  directiveJson?: string | null;
  meta?: Record<string, unknown>;
  createdAt?: number;
}

/** 直接写一条原子（用于给更替/隐私/索引测试准备确定性数据）。 */
export function seedAtom(db: TestDb, input: SeedAtomInput): number {
  const info = db
    .prepare(
      `INSERT INTO atoms (
        id, kind, scope_key, visibility, adapter_id, content, subject_key, anchors,
        author_id, author_name, sender_role, message_id, enriched_text, media_sha256, directive_json, meta, created_at, persona_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.kind ?? 'utterance',
      input.scopeKey ?? 'qq:group:100',
      input.visibility ?? 'group_shared',
      input.adapterId ?? null,
      input.content ?? input.id,
      input.subjectKey ?? null,
      (input.anchors ?? []).join(' '),
      input.authorId ?? null,
      input.authorName ?? null,
      input.senderRole ?? null,
      input.messageId ?? null,
      input.enrichedText ?? null,
      input.mediaSha256 ?? null,
      input.directiveJson ?? null,
      JSON.stringify(input.meta ?? {}),
      input.createdAt ?? Date.now(),
      input.personaId ?? null,
    );
  return Number(info.lastInsertRowid);
}

export function insertCoreBlock(
  db: TestDb,
  input: {
    scopeKey: string;
    key: string;
    visibility?: Visibility;
    label: string;
    content: string;
    revision?: number;
    updatedAt?: number;
  },
): void {
  db.prepare(
    `INSERT INTO core_blocks (scope_key, key, visibility, label, content, revision, updated_at, meta)
     VALUES (?, ?, ?, ?, ?, ?, ?, '{}')
     ON CONFLICT DO UPDATE SET
       visibility = excluded.visibility,
       label = excluded.label,
       content = excluded.content,
       revision = excluded.revision,
       updated_at = excluded.updated_at`,
  ).run(
    input.scopeKey,
    input.key,
    input.visibility ?? 'group_shared',
    input.label,
    input.content,
    input.revision ?? 1,
    input.updatedAt ?? Date.now(),
  );
}

export function insertFtsContent(db: TestDb, seq: number, contentSeg: string): void {
  db.prepare('INSERT INTO fts_atoms (rowid, content_seg) VALUES (?, ?)').run(seq, contentSeg);
}

export function ftsContentOf(db: TestDb, seq: number): string | undefined {
  const row = db.prepare('SELECT content_seg FROM fts_atoms WHERE rowid = ?').get(seq) as
    | { content_seg: string }
    | undefined;
  return row?.content_seg;
}

export function vectorBuffer(values: readonly number[]): Buffer {
  return Buffer.from(new Float32Array(values).buffer);
}

export function insertVector(
  db: TestDb,
  table: 'vec_atoms_hot' | 'vec_atoms_cold',
  seq: number,
  values: readonly number[],
): void {
  db.prepare(`INSERT INTO ${table} (rowid, embedding) VALUES (CAST(? AS INTEGER), ?)`).run(
    seq,
    vectorBuffer(values),
  );
}

export function vectorSeqs(db: TestDb, table: 'vec_atoms_hot' | 'vec_atoms_cold'): number[] {
  const rows = db.prepare(`SELECT rowid FROM ${table} ORDER BY rowid`).all() as Array<{
    rowid: number | bigint;
  }>;
  return rows.map((row) => Number(row.rowid));
}

/** 按隐私墙片段执行检索，返回命中的 atoms.id（按 seq 升序）。 */
export function selectVisibleIds(
  db: TestDb,
  clause: { sql: string; params: unknown[] },
): string[] {
  const rows = db
    .prepare(`SELECT a.id FROM atoms a WHERE ${clause.sql} ORDER BY a.seq`)
    .all(...clause.params) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}
