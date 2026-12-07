import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { quoteFtsTerms, segmentText } from './fts-tokenizer.ts';
import { getLedgerMeta, setLedgerMetaValue } from './schema.ts';

/**
 * 账本索引层：
 * - FTS5：`Intl.Segmenter` 中文预分词写入 `fts_atoms.content_seg`；
 * - vec0：热/冷两表（`vec_atoms_hot` / `vec_atoms_cold`）在**事务外**创建与重建，
 *   失败时降级为纯 FTS，恢复后按幂等标记重建；
 * - 向量归档：被 SUPERSEDES 的 Claim 从 hot/cold 双双删除，原始字节存 `atom_embeddings`，
 *   回滚时直接取回写回热表，避免重复调用 embedding API。
 *
 * 注意：`vec_atoms_cold` 是「超过 14 天但仍然活跃」的冷记忆表，M2 四路召回会正常检索，
 * 因此失效节点绝不能留在 cold 表里（会把生命周期与冷热分层混成一锅）。
 */

/** 活跃向量表名（rowid = atoms.seq）。 */
export const VEC_INDEX_TABLE = 'vec_atoms_hot';
/** 活跃冷记忆向量表（仍参与检索，不是回收站）。 */
export const VEC_INDEX_COLD_TABLE = 'vec_atoms_cold';

/** 幂等标记：`ledger_meta['vec_index']` 存 JSON `{ dimension, driver, type, modelId }`。 */
export const VECTOR_INDEX_MARKER = 'vec_index';
const VECTOR_LIFECYCLE_DIRTY = 'vec_lifecycle_dirty';

export type LedgerDriver = 'better-sqlite3' | 'node:sqlite';

export interface VectorIndexOptions {
  db: Database;
  dimension: number;
  driver?: LedgerDriver;
  /**
   * @deprecated 在线 vec0 表统一为 `float32`（与回填/查询/恢复的字节序一致）；
   * 该字段仅为兼容旧调用点保留，不再影响列类型。压缩类型只用于离线归档。
   */
  type?: 'float' | 'int8';
  /** 向量模型标识；换模型时标记失配并触发重建。 */
  modelId?: string;
  /** 手动重建会替换兼容索引并清除目标模型和维度的向量归档。 */
  rebuild?: boolean;
  /** 扩展加载器（测试注入；缺省用 sqlite-vec 的官方加载路径）。 */
  loadExtension?: (db: Database) => void;
}

export interface VectorIndexStatus {
  available: boolean;
  driver: LedgerDriver;
  table: string;
  coldTable: string;
  dimension: number;
  /** 本次调用是否新建了向量表。 */
  created: boolean;
  /** 本次调用是否替换向量表。 */
  rebuilt: boolean;
  /** 降级原因（扩展不可用/驱动禁用扩展时给出）。 */
  reason?: string;
}

interface VectorIndexMarker {
  dimension: number;
  driver: LedgerDriver;
  type: 'float' | 'int8';
  modelId: string;
  generation?: string;
  degraded?: boolean;
  reason?: string;
}

const SAFE_VECTOR_TABLES = new Set([VEC_INDEX_TABLE, VEC_INDEX_COLD_TABLE]);

function tableExists(db: Database, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

function readMarker(db: Database): VectorIndexMarker | undefined {
  const raw = getLedgerMeta(db, VECTOR_INDEX_MARKER);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<VectorIndexMarker>;
    if (typeof parsed.dimension !== 'number' || !Number.isInteger(parsed.dimension)) return undefined;
    const driver: LedgerDriver = parsed.driver === 'node:sqlite' ? 'node:sqlite' : 'better-sqlite3';
    const type = parsed.type === 'int8' ? 'int8' : 'float';
    return {
      dimension: parsed.dimension,
      driver,
      type,
      modelId: typeof parsed.modelId === 'string' ? parsed.modelId : '',
      ...(typeof parsed.generation === 'string' ? { generation: parsed.generation } : {}),
      ...(parsed.degraded === true ? { degraded: true } : {}),
      ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * 读取在线向量索引的维度/编码口径（供召回侧在 MATCH 前后做严格校验）。
 * 表不存在或 marker 缺失时返回 undefined，调用方据此安全降级纯 FTS。
 */
export function readVectorIndexMarker(
  db: Database,
): { dimension: number; type: 'float' | 'int8'; modelId: string; generation?: string; degraded: boolean } | undefined {
  const marker = readMarker(db);
  if (!marker) return undefined;
  return {
    dimension: marker.dimension,
    type: marker.type,
    modelId: marker.modelId,
    generation: marker.generation,
    degraded: marker.degraded === true,
  };
}

function writeMarker(db: Database, marker: VectorIndexMarker): void {
  setLedgerMetaValue(db, VECTOR_INDEX_MARKER, JSON.stringify(marker));
}

function missingVecModule(error: unknown): boolean {
  return error instanceof Error && error.message === 'no such module: vec0';
}

function deferVectorLifecycle(db: Database): void {
  setLedgerMetaValue(db, VECTOR_LIFECYCLE_DIRTY, '1');
}

/**
 * 在线向量表 DDL：热/冷两表**一律 float32**。
 *
 * 统一编码是硬约束：回填写入的是 `Float32Array` 的裸字节，查询 MATCH 也传 float32
 * blob，恢复路径同样按 float32 解释。历史版本按 `coldType` 把热表建成 `int8[...]`，
 * 导致三条路径必有一条错、且错误被静默吞成 0 命中——这里彻底关掉那条分叉。
 */
function vectorTableDdl(table: string, dimension: number): string {
  if (!SAFE_VECTOR_TABLES.has(table)) throw new Error(`Invalid vector table name "${table}"`);
  const column = `float[${dimension}]`;
  return `CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING vec0(embedding ${column} distance_metric=cosine)`;
}

function degradedStatus(
  options: Required<Pick<VectorIndexOptions, 'dimension' | 'driver' | 'type'>> & { modelId: string },
  reason: string,
): VectorIndexStatus {
  return {
    available: false,
    driver: options.driver,
    table: VEC_INDEX_TABLE,
    coldTable: VEC_INDEX_COLD_TABLE,
    dimension: options.dimension,
    created: false,
    rebuilt: false,
    reason,
  };
}

/**
 * 确保热/冷向量表存在且与目标维度匹配。
 * 必须在事务外调用；事务内调用会抛错（vec0 DDL 不可事务化）。
 */
export function ensureVectorIndex(options: VectorIndexOptions): VectorIndexStatus {
  const dimension = Math.floor(options.dimension);
  if (!Number.isInteger(dimension) || dimension <= 0) {
    throw new Error(`Invalid vector dimension: ${options.dimension}`);
  }
  const driver: LedgerDriver = options.driver ?? 'better-sqlite3';
  // 在线表恒为 float32：忽略调用方传入的 type（历史 int8 档位会被判为失配并重建）。
  const type: 'float' | 'int8' = 'float';
  const modelId = options.modelId ?? '';
  const { db } = options;

  if (db.inTransaction) {
    throw new Error('vec0 建表/重建必须在 SQLite 事务之外执行，禁止事务内 vec0 DDL');
  }

  // 扩展加载必须在**每次启动**执行（连接级状态），不能因为 marker 命中就跳过：
  // 否则重启后新连接未加载 sqlite-vec，查询会静默失败成 0 命中。
  const marker = readMarker(db);
  try {
    if (options.loadExtension) options.loadExtension(db);
    else sqliteVec.load(db);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    try {
      writeMarker(db, { ...(marker ?? { dimension, driver, type, modelId }), degraded: true, reason });
    } catch {
      // ledger_meta 不可写时仍返回降级状态；下一次调用会重新尝试。
    }
    return degradedStatus({ dimension, driver, type, modelId }, reason);
  }

  const hotExists = tableExists(db, VEC_INDEX_TABLE);
  const coldExists = tableExists(db, VEC_INDEX_COLD_TABLE);
  const matches =
    marker !== undefined &&
    marker.dimension === dimension &&
    marker.driver === driver &&
    marker.type === type &&
    marker.modelId === modelId &&
    hotExists &&
    coldExists;
  if (matches && !options.rebuild) {
    try {
      if (marker.degraded || getLedgerMeta(db, VECTOR_LIFECYCLE_DIRTY) === '1') {
        db.transaction(() => {
          reconcileVectorLifecycle(db, marker);
          writeMarker(db, { dimension, driver, type, modelId, generation: marker.generation });
        }).immediate();
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      try {
        writeMarker(db, { ...marker, degraded: true, reason });
      } catch {
        // The open connection can still serve full-text queries.
      }
      return degradedStatus({ dimension, driver, type, modelId }, reason);
    }
    return {
      available: true,
      driver,
      table: VEC_INDEX_TABLE,
      coldTable: VEC_INDEX_COLD_TABLE,
      dimension,
      created: false,
      rebuilt: false,
    };
  }

  try {
    if (marker && hotExists && coldExists && getLedgerMeta(db, VECTOR_LIFECYCLE_DIRTY) === '1') {
      db.transaction(() => reconcileVectorLifecycle(db, marker)).immediate();
    }
    if (options.rebuild) {
      db.prepare('DELETE FROM atom_embeddings WHERE model_id = ? AND dim = ?').run(modelId, dimension);
    }
    // 破坏性 DDL 必须在事务之外；先删后建保证维度/类型切换不会残留旧列定义。
    db.exec(`DROP TABLE IF EXISTS ${VEC_INDEX_TABLE}`);
    db.exec(`DROP TABLE IF EXISTS ${VEC_INDEX_COLD_TABLE}`);
    db.exec(vectorTableDdl(VEC_INDEX_TABLE, dimension));
    db.exec(vectorTableDdl(VEC_INDEX_COLD_TABLE, dimension));
    writeMarker(db, { dimension, driver, type, modelId, generation: randomUUID() });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    try {
      writeMarker(db, { dimension, driver, type, modelId, degraded: true, reason });
    } catch {
      // 同上：降级返回优先。
    }
    return degradedStatus({ dimension, driver, type, modelId }, reason);
  }

  return {
    available: true,
    driver,
    table: VEC_INDEX_TABLE,
    coldTable: VEC_INDEX_COLD_TABLE,
    dimension,
    created: !hotExists || !coldExists,
    rebuilt: marker !== undefined || hotExists || coldExists,
  };
}

// ---------- FTS5：分词与索引 ----------

/** 中文/混合文本预分词：返回空格连接的小写词元，供 FTS5 索引与 MATCH 查询共用。 */
export function segmentForFts(text: string): string {
  const segmented = segmentText(text);
  return segmented ? mergeHanRuns(segmented.split(' ')).join(' ') : '';
}

/**
 * ICU 的中文分词对部分未登录词会拆成单字（如「拿铁」→「拿」「铁」）。
 * 连续单字汉字的合并既保留检索召回，也让 FTS 索引与查询使用同一词元。
 */
function mergeHanRuns(tokens: readonly string[]): string[] {
  const out: string[] = [];
  let run = '';
  /**
   * 连续单字汉字被合并成一个长词（如「只点轻食外卖」）后，用户只输入其中一个
   * 常见词（「外卖」）会完全匹配不到——这是真实召回空洞，不是语料问题。
   * 因此合并串本身入索引的同时补发二元组（字符级 bigram），让任意两字查询可达。
   */
  const pushRun = (value: string): void => {
    if (!value) return;
    out.push(value);
    if (value.length < 2) return;
    for (let i = 0; i < value.length - 1; i += 1) out.push(value.slice(i, i + 2));
  };
  for (const token of tokens) {
    if (token.length === 1 && /[\u3400-\u9fff]/.test(token)) {
      run += token;
      continue;
    }
    pushRun(run);
    run = '';
    out.push(token);
  }
  pushRun(run);
  return out;
}

/** 由用户查询构造安全的 FTS5 MATCH 表达式（OR 组合、双引号转义）。 */
export function buildFtsQuery(text: string): string {
  return quoteFtsTerms(segmentForFts(text));
}

/** 写入/更新一条原子的 FTS 索引行（rowid = seq）。 */
export function indexAtomFts(
  db: Database,
  atom: { seq: number; content: string; enrichedText?: string },
): void {
  const contentSeg = segmentForFts(
    [atom.content, atom.enrichedText ?? ''].filter((part) => part.trim().length > 0).join('\n'),
  );
  if (!contentSeg) {
    removeAtomFts(db, atom.seq);
    return;
  }
  db.prepare('DELETE FROM fts_atoms WHERE rowid = ?').run(atom.seq);
  db.prepare('INSERT INTO fts_atoms (rowid, content_seg) VALUES (?, ?)').run(atom.seq, contentSeg);
}

/** 从活跃 FTS 索引中剔除一条原子。 */
export function removeAtomFts(db: Database, seq: number): void {
  db.prepare('DELETE FROM fts_atoms WHERE rowid = ?').run(seq);
}

/** 按 FTS5 bm25 检索活跃索引；返回 seq 与分数（越大越相关）。 */
export function searchAtomsFts(
  db: Database,
  query: string,
  limit = 20,
): Array<{ seq: number; score: number }> {
  const match = buildFtsQuery(query);
  if (!match) return [];
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const rows = db
    .prepare(
      `SELECT rowid AS seq, bm25(fts_atoms) AS rank
       FROM fts_atoms WHERE fts_atoms MATCH ? ORDER BY rank LIMIT ?`,
    )
    .all(match, safeLimit) as Array<{ seq: number | bigint; rank: number }>;
  return rows.map((row) => ({ seq: Number(row.seq), score: -Number(row.rank) }));
}

// ---------- 向量归档（SUPERSEDES 零损耗回滚） ----------

interface EmbeddingRow {
  embedding: Uint8Array;
}

function readVectorRow(db: Database, table: string, seq: number): EmbeddingRow | undefined {
  if (!tableExists(db, table)) return undefined;
  return db
    .prepare(`SELECT embedding FROM ${table} WHERE rowid = CAST(? AS INTEGER)`)
    .get(seq) as EmbeddingRow | undefined;
}

function deleteVectorRow(db: Database, table: string, seq: number): boolean {
  if (!tableExists(db, table)) return false;
  const info = db.prepare(`DELETE FROM ${table} WHERE rowid = CAST(? AS INTEGER)`).run(seq);
  return info.changes > 0;
}

/**
 * 把被更替 Claim 的向量从 hot/cold 彻底删除，并归档原始字节到 `atom_embeddings`。
 * 返回是否真的找到并归档了向量（没有向量时回滚只需重建 FTS）。
 */
export function archiveAtomVector(
  db: Database,
  seq: number,
): { archived: boolean; removedHot: boolean; removedCold: boolean } {
  try {
    const marker = readMarker(db);
    if (!marker?.degraded) return archiveVector(db, seq, marker?.modelId ?? '');
  } catch (error) {
    if (!missingVecModule(error)) throw error;
  }
  deferVectorLifecycle(db);
  return { archived: false, removedHot: false, removedCold: false };
}

function archiveVector(db: Database, seq: number, modelId: string): ReturnType<typeof archiveAtomVector> {
  const hot = readVectorRow(db, VEC_INDEX_TABLE, seq);
  const cold = hot ? undefined : readVectorRow(db, VEC_INDEX_COLD_TABLE, seq);
  const found = hot ?? cold;

  let archived = false;
  if (found) {
    const embedding = Buffer.from(found.embedding);
    // 在线表恒为 float32：归档字节直接按 4 字节/维解释（不再按 marker.type 猜 int8）。
    const dim = Math.floor(embedding.byteLength / 4);
    if (dim > 0 && embedding.byteLength === dim * 4) {
      db.prepare(
        `INSERT INTO atom_embeddings (atom_seq, model_id, dim, embedding, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(atom_seq) DO UPDATE SET
           model_id = excluded.model_id,
           dim = excluded.dim,
           embedding = excluded.embedding,
           created_at = excluded.created_at`,
      ).run(seq, modelId, dim, embedding, Date.now());
      archived = true;
    } else {
      console.warn('[vector] 归档向量字节长度不是 float32 的整数倍，已跳过归档', {
        seq,
        byteLength: embedding.byteLength,
      });
    }
  }

  const removedHot = deleteVectorRow(db, VEC_INDEX_TABLE, seq);
  const removedCold = deleteVectorRow(db, VEC_INDEX_COLD_TABLE, seq);
  return { archived, removedHot, removedCold };
}

/**
 * 从 `atom_embeddings` 恢复向量到热表（回滚路径，零 embedding 成本）。
 * 仅在归档与当前热表的模型和向量格式兼容时恢复。
 */
export function restoreAtomVector(db: Database, seq: number): boolean {
  const marker = readMarker(db);
  if (marker?.degraded) {
    deferVectorLifecycle(db);
    return false;
  }
  try {
    return restoreVector(db, seq, marker);
  } catch (error) {
    if (!missingVecModule(error)) throw error;
    deferVectorLifecycle(db);
    return false;
  }
}

function restoreVector(db: Database, seq: number, marker: VectorIndexMarker | undefined): boolean {
  if (!tableExists(db, VEC_INDEX_TABLE)) return false;
  const row = db
    .prepare('SELECT model_id, dim, embedding FROM atom_embeddings WHERE atom_seq = ?')
    .get(seq) as { model_id: string; dim: number; embedding: Uint8Array } | undefined;
  if (!row || row.embedding.byteLength === 0) return false;
  if (!marker || marker.type !== 'float'
      || row.model_id !== marker.modelId || row.dim !== marker.dimension) {
    console.warn('[vector] 归档向量与当前热索引不兼容，已跳过恢复', {
      seq,
      archivedModelId: row.model_id,
      currentModelId: marker?.modelId,
      archivedDim: row.dim,
      currentDim: marker?.dimension ?? null,
    });
    return false;
  }
  // 恢复口径必须与写入/查询一致：float32 裸字节。历史 int8 归档无法无损还原成
  // float32（有损量化），明确拒绝并告警，绝不写坏 vec0 列导致后续查询全挂。
  if (row.embedding.byteLength !== row.dim * 4) {
    console.warn('[vector] 归档向量不是 float32 编码，已跳过恢复（需重新嵌入）', {
      seq,
      dim: row.dim,
      byteLength: row.embedding.byteLength,
    });
    return false;
  }
  db.prepare(`DELETE FROM ${VEC_INDEX_TABLE} WHERE rowid = CAST(? AS INTEGER)`).run(seq);
  db.prepare(
    `INSERT INTO ${VEC_INDEX_TABLE} (rowid, embedding) VALUES (CAST(? AS INTEGER), ?)`,
  ).run(seq, row.embedding);
  return true;
}

function reconcileVectorLifecycle(db: Database, marker: VectorIndexMarker): void {
  // Mutations committed while vec0 was unavailable. Use the final ledger state so
  // superseding and rolling back during the same outage does not drop a live vector.
  const inactive = db.prepare<[], { seq: number }>(`SELECT a.seq FROM atoms a WHERE a.is_active = 0
    AND (EXISTS (SELECT 1 FROM ${VEC_INDEX_TABLE} hot WHERE hot.rowid = a.seq)
      OR EXISTS (SELECT 1 FROM ${VEC_INDEX_COLD_TABLE} cold WHERE cold.rowid = a.seq))`).all();
  for (const { seq } of inactive) archiveVector(db, seq, marker.modelId);

  const active = db.prepare<[number, string], { seq: number }>(`SELECT a.seq FROM atom_embeddings e JOIN atoms a ON a.seq = e.atom_seq
    WHERE a.is_active = 1 AND (a.expires_at IS NULL OR a.expires_at > ?) AND e.model_id = ?
      AND NOT EXISTS (SELECT 1 FROM ${VEC_INDEX_TABLE} hot WHERE hot.rowid = a.seq)
      AND NOT EXISTS (SELECT 1 FROM ${VEC_INDEX_COLD_TABLE} cold WHERE cold.rowid = a.seq)`).all(Date.now(), marker.modelId);
  for (const { seq } of active) restoreVector(db, seq, marker);
  db.prepare('DELETE FROM ledger_meta WHERE key = ?').run(VECTOR_LIFECYCLE_DIRTY);
}
