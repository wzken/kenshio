import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import * as sqliteVec from 'sqlite-vec';
import {
  MEDIA_BUNDLE_MANIFEST,
  MEDIA_VEC_TABLE,
  type MediaAsset,
  type MediaAssetPatch,
  type MediaBundleAsset,
  type MediaBundleManifest,
  type MediaEnricherInput,
  type MediaEnrichOptions,
  type MediaEnrichOutcome,
  type MediaAsrResult,
  type MediaVisionResult,
  type MediaImportResult,
  type MediaKind,
  type MediaMemeDigest,
  type MediaMemeQuery,
  type MediaPruneOutcome,
  type MediaPutInput,
  type MediaRejectDetail,
  type MediaReviewStatus,
  type MediaRole,
  type PrivacyViewer,
  type ScopeKey,
  type MediaSearchQuery,
  type MediaVault,
  type MediaVaultOptions,
  type MediaVectorIndexOptions,
  type MediaVectorStatus,
} from '../contracts.ts';
import { buildFtsQuery, indexAtomFts, segmentForFts } from '../ledger/indexes.ts';
import { getLedgerMeta, setLedgerMetaValue } from '../ledger/schema.ts';
import { SAFE_SCOPE_KEY_RE } from '../ledger/privacy.ts';

/**
 * MediaVault：内容寻址存储 + 单表元数据 + fts_media + vec_media。
 *
 * - `media_assets.seq` 是显式主键，`fts_media`/`vec_media` 的 rowid 一律映射该 seq；
 * - 文件落盘 `data/media/blobs/<2hex>/<sha256>.<ext>`，按 sha256 全局去重；
 * - 一次富化全局复用（同 sha 0 token），结果写 media_assets + fts_media + atoms.enriched_text；
 * - ephemeral 严格 scope-bound；meme/pinned 免 GC；导入导出带路径/扩展名/哈希/压缩炸弹校验。
 */

const SHA_RE = /^[a-f0-9]{64}$/;
const EXT_RE = /^[a-z0-9]{1,8}$/;
const MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const MEDIA_VEC_MARKER = 'media_vec_index';
const DEFAULT_MAX_BLOB_BYTES = 32 * 1024 * 1024;
/** 入站通用文件上限：与 PlatformManager/media-ingest 的 20MB 保持一致。 */
const MAX_INBOUND_FILE_BYTES = 20 * 1024 * 1024;
/** 导入包条目上限：500 条足够覆盖一次人工整理，同时压低压缩炸弹的元数据开销。 */
const DEFAULT_MAX_BUNDLE_ENTRIES = 500;
/** 导入包解压后总字节上限：64MB，与 Studio 上传通道的 bodyLimit 对齐。 */
const DEFAULT_MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
/** 清单单独设上限（不随 options 缩小）：它是解释整包的必需元数据，且正常只有几十 KB。 */
const MAX_MANIFEST_BYTES = 1024 * 1024;
const DEFAULT_EPHEMERAL_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/** 单条资产的 moodTags 上限（去重后）。 */
const MAX_MOOD_TAGS = 12;
const IMPORT_BUSY_MESSAGE = '已有导入任务在进行，请稍后再试';

// ---------- 表情包自动入包 / 混合召回阈值 ----------
/** Vision 判定为表情包即可自动转 `role='meme'` 的最低置信度。 */
const MEME_INTAKE_CONFIDENCE = 0.6;
/** 达到该置信度才自动审核通过（否则落 `pending` 待人工复核）。 */
const MEME_APPROVE_CONFIDENCE = 0.75;
/** 语义检索的最低余弦相似度：低于它直接视为不相关，绝不做"发一张最新图"兜底。 */
const MIN_SEMANTIC_SIMILARITY = 0.45;
/** RRF 融合常数（经验值 60，越大越平缓）。 */
const RRF_K = 60;
/** moodTags 软加分权重：命中越多排名越靠前，但不再作为硬性 `every()` 门槛。 */
const MOOD_BOOST_WEIGHT = 0.15;
/** `memeDigest` 下发的 Top 标签数上限。 */
const DIGEST_TOP_TAGS = 12;

function formatByteLimit(bytes: number): string {
  const mb = 1024 * 1024;
  return bytes >= mb && bytes % mb === 0 ? `${bytes / mb}MB` : `${bytes} 字节`;
}

interface MediaRow {
  seq: number;
  sha256: string;
  ext: string;
  mime: string;
  kind: MediaKind;
  bytes: number;
  role: MediaRole;
  scope_key: string;
  visibility: MediaAsset['visibility'];
  review_status: MediaReviewStatus;
  caption: string | null;
  ocr_text: string | null;
  mood_tags: string;
  transcript: string | null;
  enriched_text: string | null;
  source_atom_id: string | null;
  is_animated_meme: number;
  is_meme: number | null;
  meme_confidence: number | null;
  created_at: number;
  last_access_at: number | null;
}

function sha256(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function safeExt(ext: string | undefined): string | undefined {
  if (!ext) return undefined;
  const normalized = ext.toLowerCase().replace(/^\./, '');
  return EXT_RE.test(normalized) ? normalized : undefined;
}

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  silk: 'audio/silk',
  amr: 'audio/amr',
  m4a: 'audio/mp4',
  flac: 'audio/flac',
  mp4: 'video/mp4',
  pdf: 'application/pdf',
  json: 'application/json',
  txt: 'text/plain',
};

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/silk': 'silk',
  'audio/amr': 'amr',
  'audio/mp4': 'm4a',
  'audio/flac': 'flac',
  'video/mp4': 'mp4',
};

function extFor(input: MediaPutInput): string {
  const explicit = safeExt(input.ext);
  if (explicit) return explicit;
  const fromMime = input.mime ? EXT_BY_MIME[input.mime.toLowerCase()] : undefined;
  if (fromMime) return fromMime;
  throw new Error('media requires a valid ext or known mime');
}

function kindFor(ext: string, mime: string): MediaKind {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) return 'image';
  if (['mp3', 'ogg', 'wav', 'silk', 'amr', 'm4a', 'flac'].includes(ext)) return 'audio';
  return 'file';
}

function parseMood(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/** trim、去空、去重（保留首次出现顺序），最多 `MAX_MOOD_TAGS` 个。 */
function normalizeMoodTags(tags: readonly string[] | undefined): string[] {
  if (!tags) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const tag = String(raw).trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= MAX_MOOD_TAGS) break;
  }
  return out;
}

/**
 * `searchMemes` 的查询词：`text` 优先，否则用 moodTags 拼一个词面查询。
 * 这样"只给 mood"时也会走相关度门槛，而不是退化成"最近入库随便发一张"。
 */
function memeSearchText(query: MediaMemeQuery): string | undefined {
  const text = query.text?.trim();
  if (text) return text;
  const tags = normalizeMoodTags(query.moodTags);
  return tags.length > 0 ? tags.join(' ') : undefined;
}

function toAsset(row: MediaRow): MediaAsset {
  return {
    sha256: row.sha256,
    ext: row.ext,
    mime: row.mime,
    kind: row.kind,
    bytes: row.bytes,
    role: row.role,
    scopeKey: row.scope_key as MediaAsset['scopeKey'],
    visibility: row.visibility,
    reviewStatus: row.review_status,
    ...(row.caption ? { caption: row.caption } : {}),
    ...(row.ocr_text ? { ocrText: row.ocr_text } : {}),
    moodTags: parseMood(row.mood_tags),
    ...(row.transcript ? { transcript: row.transcript } : {}),
    ...(row.enriched_text ? { enrichedText: row.enriched_text } : {}),
    ...(row.source_atom_id ? { sourceAtomId: row.source_atom_id } : {}),
    ...(Number(row.is_animated_meme) === 1 ? { isAnimatedMeme: true } : {}),
    ...(row.is_meme === null || row.is_meme === undefined ? {} : { isMeme: Number(row.is_meme) === 1 }),
    ...(row.meme_confidence === null || row.meme_confidence === undefined
      ? {}
      : { memeConfidence: Number(row.meme_confidence) }),
    createdAt: row.created_at,
    ...(row.last_access_at !== null ? { lastAccessAt: row.last_access_at } : {}),
  };
}

function searchableText(row: Pick<MediaRow, 'caption' | 'ocr_text' | 'mood_tags' | 'transcript' | 'enriched_text'>): string {
  return [
    row.caption ?? '',
    row.ocr_text ?? '',
    parseMood(row.mood_tags).join(' '),
    row.transcript ?? '',
    row.enriched_text ?? '',
  ]
    .filter((part) => part.trim().length > 0)
    .join('\n');
}

function tableExists(db: Database, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

function hasShaOnlyUniqueIndex(db: Database): boolean {
  const indexes = db
    .prepare("SELECT name FROM pragma_index_list('media_assets') WHERE \"unique\" = 1")
    .all() as Array<{ name: string }>;
  for (const index of indexes) {
    const columns = db
      .prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno')
      .all(index.name) as Array<{ name: string | null }>;
    if (columns.length === 1 && columns[0]?.name === 'sha256') return true;
  }
  return false;
}

function mediaRoleAllowsFile(db: Database): boolean {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'media_assets'")
    .get() as { sql: string | null } | undefined;
  if (!row?.sql) return true;
  const match = /role\s+TEXT[^)]*CHECK\s*\(\s*role\s+IN\s*\(([^)]*)\)/i.exec(row.sql);
  return Boolean(match?.[1]?.includes("'file'"));
}

/** 老库的 `role` CHECK 不含 `file`；`CREATE TABLE IF NOT EXISTS` 不会补约束，必须显式重建。 */
function ensureFileRole(db: Database): void {
  if (mediaRoleAllowsFile(db)) return;
  db.transaction(() => {
    db.exec('ALTER TABLE media_assets RENAME TO media_assets_file_role_legacy');
    db.exec(`
      CREATE TABLE media_assets (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        sha256 TEXT NOT NULL,
        ext TEXT NOT NULL,
        mime TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'image' CHECK (kind IN ('image', 'audio', 'video', 'file')),
        bytes INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('ephemeral', 'meme', 'pinned', 'file')),
        scope_key TEXT NOT NULL,
        visibility TEXT NOT NULL CHECK (visibility IN ('public', 'group_shared', 'private')),
        review_status TEXT NOT NULL CHECK (review_status IN ('pending', 'approved', 'rejected')),
        caption TEXT,
        ocr_text TEXT,
        mood_tags TEXT NOT NULL DEFAULT '[]',
        transcript TEXT,
        enriched_text TEXT,
        source_atom_id TEXT,
        is_animated_meme INTEGER NOT NULL DEFAULT 0,
        is_meme INTEGER,
        meme_confidence REAL,
        created_at INTEGER NOT NULL,
        last_access_at INTEGER,
        UNIQUE (sha256, scope_key)
      )
    `);
    db.exec(`
      INSERT INTO media_assets (
        seq, sha256, ext, mime, kind, bytes, role, scope_key, visibility, review_status,
        caption, ocr_text, mood_tags, transcript, enriched_text, source_atom_id,
        is_animated_meme, is_meme, meme_confidence, created_at, last_access_at
      )
      SELECT
        seq, sha256, ext, mime, kind, bytes, role, scope_key, visibility, review_status,
        caption, ocr_text, mood_tags, transcript, enriched_text, source_atom_id,
        is_animated_meme, is_meme, meme_confidence, created_at, last_access_at
      FROM media_assets_file_role_legacy
    `);
    db.exec('DROP TABLE media_assets_file_role_legacy');
    db.exec('CREATE INDEX idx_media_scope ON media_assets (scope_key, visibility, role, created_at DESC)');
    db.exec('CREATE INDEX idx_media_review ON media_assets (role, review_status, created_at DESC)');
  })();
}

function ensureScopedMediaIdentity(db: Database): void {
  if (!hasShaOnlyUniqueIndex(db)) return;
  db.transaction(() => {
    db.exec('ALTER TABLE media_assets RENAME TO media_assets_sha_unique');
    db.exec(`
      CREATE TABLE media_assets (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        sha256 TEXT NOT NULL,
        ext TEXT NOT NULL,
        mime TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'image' CHECK (kind IN ('image', 'audio', 'video', 'file')),
        bytes INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('ephemeral', 'meme', 'pinned', 'file')),
        scope_key TEXT NOT NULL,
        visibility TEXT NOT NULL CHECK (visibility IN ('public', 'group_shared', 'private')),
        review_status TEXT NOT NULL CHECK (review_status IN ('pending', 'approved', 'rejected')),
        caption TEXT,
        ocr_text TEXT,
        mood_tags TEXT NOT NULL DEFAULT '[]',
        transcript TEXT,
        enriched_text TEXT,
        source_atom_id TEXT,
        is_animated_meme INTEGER NOT NULL DEFAULT 0,
        is_meme INTEGER,
        meme_confidence REAL,
        created_at INTEGER NOT NULL,
        last_access_at INTEGER,
        UNIQUE (sha256, scope_key)
      )
    `);
    db.exec(`
      INSERT INTO media_assets (
        seq, sha256, ext, mime, kind, bytes, role, scope_key, visibility, review_status,
        caption, ocr_text, mood_tags, transcript, enriched_text, source_atom_id,
        is_animated_meme, is_meme, meme_confidence, created_at, last_access_at
      )
      SELECT
        seq, sha256, ext, mime, kind, bytes, role, scope_key, visibility, review_status,
        caption, ocr_text, mood_tags, transcript, enriched_text, source_atom_id,
        is_animated_meme, is_meme, meme_confidence, created_at, last_access_at
      FROM media_assets_sha_unique
    `);
    db.exec('DROP TABLE media_assets_sha_unique');
    db.exec('CREATE INDEX idx_media_scope ON media_assets (scope_key, visibility, role, created_at DESC)');
    db.exec('CREATE INDEX idx_media_review ON media_assets (role, review_status, created_at DESC)');
  })();
}

export interface ScopedMediaVault extends MediaVault {
  get(sha256: string, scopeKey?: string): MediaAsset | undefined;
  enrich(
    input: MediaEnrichOptions & { scopeKey?: string },
  ): Promise<MediaEnrichOutcome>;
  setRole(sha256: string, role: MediaRole, scopeKey?: string): MediaAsset;
  review(
    sha256: string,
    decision: Exclude<MediaReviewStatus, 'pending'>,
    reviewerId?: string,
    scopeKey?: string,
  ): MediaAsset;
  update(sha256: string, patch: MediaAssetPatch, scopeKey?: string): MediaAsset;
  touch(sha256: string, at?: number, scopeKey?: string): void;
  /** 通用文件只读入口：`role='file'` + PrivacyWall 双条件，缺一即 fail-closed。 */
  readInboundFile(input: {
    assetId: string;
    viewer: PrivacyViewer;
  }): Promise<{ asset: MediaAsset; data: Uint8Array } | undefined>;
}

export function createMediaVault(options: MediaVaultOptions): ScopedMediaVault {
  const { db } = options;
  ensureFileRole(db);
  ensureScopedMediaIdentity(db);
  const dataDir = path.resolve(options.dataDir);
  const blobsDir = path.join(dataDir, 'media', 'blobs');
  const nowFn = options.now ?? (() => Date.now());
  const maxBlobBytes = Math.max(1, Math.floor(options.maxBlobBytes ?? DEFAULT_MAX_BLOB_BYTES));
  const maxBundleEntries = Math.max(1, Math.floor(options.maxBundleEntries ?? DEFAULT_MAX_BUNDLE_ENTRIES));
  const maxBundleBytes = Math.max(
    1,
    Math.floor(options.maxBundleUncompressedBytes ?? DEFAULT_MAX_BUNDLE_BYTES),
  );
  const vecAvailable = options.vecAvailable !== false;
  /**
   * 实际向量维度：只有第一次拿到嵌入结果时才知道真值（MRL 模型会按 hotDim 截断），
   * 所以这里以"建表时写入 marker 的维度"为准，`options.embedDim` 仅是兜底。
   */
  let embedDim = Math.max(1, Math.floor(options.embedDim ?? options.dimension ?? 1024));
  const embedder = options.embedder;
  const documentEmbedder = options.documentEmbedder;
  const autoIntakeMemes = options.autoIntakeMemes !== false;
  const autoApproveMemes = options.autoApproveMemes !== false;
  const autoPromoteGroupMemesToGlobal = options.autoPromoteGroupMemesToGlobal !== false;
  /** vec 表就绪标记：只做一次惰性建表（DDL 必须在事务外）。 */
  let vecReady = false;
  // 运行期可覆盖：内核在 llm 就绪后调用 registerEnricher('vision'|'asr', ...)。
  const enrichers: { vision?: (input: MediaEnricherInput) => Promise<MediaVisionResult>; asr?: (input: MediaEnricherInput) => Promise<MediaAsrResult> } = {
    ...(options.enrichers?.vision ? { vision: options.enrichers.vision } : {}),
    ...(options.enrichers?.asr ? { asr: options.enrichers.asr } : {}),
  };
  /** 导入单飞锁：解压 + 落库是同步重活，不允许两个导入交错推进。 */
  let importing = false;

  function rowBySha(sha: string, scopeKey?: string): MediaRow | undefined {
    if (scopeKey !== undefined) {
      return db
        .prepare('SELECT * FROM media_assets WHERE sha256 = ? AND scope_key = ?')
        .get(sha, scopeKey) as MediaRow | undefined;
    }
    return db
      .prepare('SELECT * FROM media_assets WHERE sha256 = ? ORDER BY seq ASC LIMIT 1')
      .get(sha) as MediaRow | undefined;
  }

  function rowBySeq(seq: number): MediaRow | undefined {
    return db.prepare('SELECT * FROM media_assets WHERE seq = ?').get(seq) as MediaRow | undefined;
  }

  function blobPath(sha: string, ext: string): string {
    if (!SHA_RE.test(sha)) throw new Error(`Invalid media sha256: ${sha}`);
    const safe = safeExt(ext);
    if (!safe) throw new Error(`Invalid media extension: ${ext}`);
    return path.join(blobsDir, sha.slice(0, 2), `${sha}.${safe}`);
  }

  function writeBlob(sha: string, ext: string, bytes: Uint8Array): string {
    const target = blobPath(sha, ext);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (!fs.existsSync(target)) fs.writeFileSync(target, bytes);
    return target;
  }

  function indexMedia(row: MediaRow): void {
    const content = searchableText(row);
    db.prepare('DELETE FROM fts_media WHERE rowid = ?').run(row.seq);
    if (content.trim()) {
      db.prepare('INSERT INTO fts_media (rowid, content_seg) VALUES (?, ?)').run(
        row.seq,
        segmentForFts(content),
      );
    }
  }

  function pullRow(seq: number): MediaRow {
    const row = rowBySeq(seq);
    if (!row) throw new Error(`media row not found: ${seq}`);
    return row;
  }

  /**
   * 惰性建 `vec_media`（带真实维度）。只能在事务外调用——vec0 DDL 不可事务化。
   * 未注入 embedder / 扩展不可用时返回 false，调用方无缝降级纯 FTS。
   */
  function ensureVecReady(dimension: number): boolean {
    if (!vecAvailable || (!embedder && !documentEmbedder)) return false;
    if (vecReady && tableExists(db, MEDIA_VEC_TABLE)) return true;
    if (db.inTransaction) return false;
    try {
      const status = ensureMediaVectorIndex({
        db,
        dimension,
        vecAvailable,
        ...(options.loadExtension ? { loadExtension: options.loadExtension } : {}),
      });
      vecReady = status.available;
      if (status.available) embedDim = readVecDim() ?? dimension;
      return status.available;
    } catch {
      return false;
    }
  }

  /** 只读探测：`vec_media` 是否已可查询（查询路径绝不建表，避免用错维度覆盖索引）。 */
  function vecQueryable(): boolean {
    if (!vecAvailable || !embedder || !tableExists(db, MEDIA_VEC_TABLE)) return false;
    const dim = readVecDim();
    if (dim !== undefined) embedDim = dim;
    vecReady = true;
    return true;
  }

  /** 读 `vec_media` 的 marker 维度；缺失/损坏时返回 undefined，由调用方沿用兜底值。 */
  function readVecDim(): number | undefined {
    const raw = getLedgerMeta(db, MEDIA_VEC_MARKER);
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as { dimension?: unknown };
      return typeof parsed.dimension === 'number' && parsed.dimension > 0
        ? Math.floor(parsed.dimension)
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** 把一条资产（图文混合优先，缺失时回退文本）写入 `vec_media`；任何失败都只降级，不影响主链。 */
  async function writeVector(row: MediaRow): Promise<void> {
    if (!embedder && !documentEmbedder) return;
    const payload = searchableText(row).trim();
    let vector: Float32Array | null = null;
    if (documentEmbedder && (row.kind === 'image' || payload)) {
      try {
        vector = await documentEmbedder({
          text: payload,
          kind: row.kind as MediaKind,
          mime: row.mime,
          sha256: row.sha256,
          blobPath: blobPath(row.sha256, row.ext),
        });
      } catch {
        vector = null;
      }
    }
    if (!vector && embedder && payload) {
      try {
        vector = await embedder(payload);
      } catch {
        return;
      }
    }
    if (!vector || vector.length === 0) return;
    // 首次写入用真实向量维度建表：MRL 模型的实际输出长度才是 vec0 的正确维度。
    if (!tableExists(db, MEDIA_VEC_TABLE)) embedDim = vector.length;
    if (!ensureVecReady(embedDim)) return;
    if (!vector || vector.length !== embedDim) return;
    try {
      db.transaction(() => {
        db.prepare(`DELETE FROM ${MEDIA_VEC_TABLE} WHERE rowid = CAST(? AS INTEGER)`).run(row.seq);
        db.prepare(`INSERT INTO ${MEDIA_VEC_TABLE} (rowid, embedding) VALUES (CAST(? AS INTEGER), ?)`).run(
          row.seq,
          Buffer.from(vector!.buffer, vector!.byteOffset, vector!.byteLength),
        );
      })();
    } catch {
      // 向量写失败不影响 FTS 可用性。
    }
  }

  /** 查询词 → 查询向量；没有 embedder 时返回 null（降级纯 FTS）。 */
  async function embedQueryText(text: string | undefined): Promise<Float32Array | null> {
    if (!embedder || !text?.trim()) return null;
    if (!vecQueryable()) return null;
    try {
      const vector = await embedder(text.trim());
      return vector && vector.length === embedDim ? vector : null;
    } catch {
      return null;
    }
  }

  /**
   * Vision 判定后的自动入包策略（默认全开，可由 `MediaVaultOptions` 关闭）：
   * - **入包**：`isMeme===true && conf>=0.6`，或入站已带表情包线索且 Vision 未明确否定；
   * - **审核**：高置信（`isMeme && conf>=0.75`）或动画表情线索 → `approved`，中置信 → `pending`；
   * - **晋升**：**只有**群聊来源（`scope_key` 含 `:group:`）**且最终 approved** 才落入
   *   `global` 公共库；`pending` 必须留在原群并固定 `visibility='group_shared'`，
   *   否则未审核的群图会提前变成"全群可见"的 public 资产（v2.1.10 修复）；
   *   私聊来源（`:private:`）**永不**自动晋升，严守私聊不外泄。
   */
  function applyMemeIntake(row: MediaRow): void {
    if (row.kind !== 'image' || !autoIntakeMemes) return;
    // 人工已否决或已收藏的资产，自动化流程不得覆盖人工判定。
    if (row.role === 'pinned') return;
    if (row.role === 'meme' && row.review_status === 'rejected') return;

    const animated = Number(row.is_animated_meme) === 1;
    const verdict =
      row.is_meme === null || row.is_meme === undefined ? undefined : Number(row.is_meme) === 1;
    const confidence =
      row.meme_confidence === null || row.meme_confidence === undefined
        ? 0
        : Number(row.meme_confidence);

    // 协议端已声明是表情包时，只要 Vision 没有明确否定就保守接受。
    const animatedHint = animated && verdict !== false;
    const confirmed = verdict === true && confidence >= MEME_INTAKE_CONFIDENCE;
    if (!confirmed && !animatedHint) return;

    const highConfidence =
      (verdict === true && confidence >= MEME_APPROVE_CONFIDENCE) || animatedHint;
    const reviewStatus: MediaReviewStatus = autoApproveMemes && highConfidence ? 'approved' : 'pending';
    const fromGroupScope = row.scope_key !== 'global' && row.scope_key.includes(':group:');
    // 晋升必须同时满足"群聊来源"+"已过审"：pending（中置信 / autoApproveMemes=false）
    // 绝不能改写 scope_key 或 visibility，否则它的 caption/OCR 会立刻进入其它群的
    // memeDigest / 混合检索，等于未审核内容提前公开。
    const existingGlobal = rowBySha(row.sha256, 'global');
    const promote =
      autoPromoteGroupMemesToGlobal
      && fromGroupScope
      && reviewStatus === 'approved'
      && (!existingGlobal || existingGlobal.seq === row.seq);
    // 未晋升时把可见性钉回与作用域匹配的取值：群内资产只能 group_shared，
    // 私聊资产只能 private；绝不保留一个"跨作用域可读"的 visibility。
    const pinnedVisibility: MediaAsset['visibility'] | undefined = promote
      ? undefined
      : fromGroupScope
        ? (row.visibility === 'group_shared' ? undefined : 'group_shared')
        : (row.scope_key !== 'global' && row.visibility !== 'private' ? 'private' : undefined);

    if (row.role === 'meme' && row.review_status === reviewStatus && !promote && !pinnedVisibility) return;
    const sets = ["role = 'meme'", 'review_status = ?'];
    if (promote) sets.push("scope_key = 'global'", "visibility = 'public'");
    else if (pinnedVisibility) sets.push('visibility = ?');
    db.prepare(`UPDATE media_assets SET ${sets.join(', ')} WHERE seq = ?`).run(
      ...(pinnedVisibility ? [reviewStatus, pinnedVisibility] : [reviewStatus]),
      row.seq,
    );
  }

  function backfillAtoms(row: MediaRow, explicit?: { atomId?: string; atomSeq?: number }): void {
    const enriched = row.enriched_text ?? searchableText(row);
    if (!enriched.trim()) return;
    const targets = new Set<string>();
    if (explicit?.atomId) {
      const target = db
        .prepare('SELECT 1 AS hit FROM atoms WHERE id = ? AND scope_key = ?')
        .get(explicit.atomId, row.scope_key);
      if (target) targets.add(explicit.atomId);
    }
    if (typeof explicit?.atomSeq === 'number') {
      const target = db
        .prepare('SELECT id FROM atoms WHERE seq = ? AND scope_key = ?')
        .get(explicit.atomSeq, row.scope_key) as
        | { id: string }
        | undefined;
      if (target) targets.add(target.id);
    }
    if (targets.size === 0 && row.source_atom_id) {
      const source = db
        .prepare('SELECT 1 AS hit FROM atoms WHERE id = ? AND scope_key = ?')
        .get(row.source_atom_id, row.scope_key);
      if (source) targets.add(row.source_atom_id);
    }
    if (targets.size === 0) {
      const rows = db
        .prepare('SELECT id FROM atoms WHERE media_sha256 = ? AND scope_key = ?')
        .all(row.sha256, row.scope_key) as Array<{ id: string }>;
      for (const item of rows) targets.add(item.id);
    }

    for (const id of targets) {
      const atom = db
        .prepare('SELECT seq, content, enriched_text FROM atoms WHERE id = ? AND scope_key = ?')
        .get(id, row.scope_key) as
        | { seq: number; content: string; enriched_text: string | null }
        | undefined;
      if (!atom) continue;
      const next = atom.enriched_text
        ? atom.enriched_text.includes(enriched)
          ? atom.enriched_text
          : `${atom.enriched_text}\n${enriched}`
        : enriched;
      // 富化文本与 FTS 同事务：否则 UPDATE 成功、索引失败会留下"有富化内容却搜不到"的原子。
      db.transaction(() => {
        db.prepare('UPDATE atoms SET enriched_text = ? WHERE id = ?').run(next, id);
        indexAtomFts(db, { seq: atom.seq, content: atom.content, enrichedText: next });
      })();
    }
  }

  function insertRow(input: {
    sha: string;
    ext: string;
    mime: string;
    kind: MediaKind;
    bytes: number;
    role: MediaRole;
    scopeKey: string;
    visibility: MediaAsset['visibility'];
    reviewStatus: MediaReviewStatus;
    caption?: string;
    ocrText?: string;
    moodTags?: readonly string[];
    transcript?: string;
    enrichedText?: string;
    sourceAtomId?: string;
    isAnimatedMeme?: boolean;
    isMeme?: boolean;
    memeConfidence?: number;
    createdAt: number;
    lastAccessAt?: number;
  }): number {
    const info = db
      .prepare(
        `INSERT INTO media_assets
           (sha256, ext, mime, kind, bytes, role, scope_key, visibility, review_status,
            caption, ocr_text, mood_tags, transcript, enriched_text, source_atom_id,
            is_animated_meme, is_meme, meme_confidence, created_at, last_access_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.sha,
        input.ext,
        input.mime,
        input.kind,
        input.bytes,
        input.role,
        input.scopeKey,
        input.visibility,
        input.reviewStatus,
        input.caption ?? null,
        input.ocrText ?? null,
        JSON.stringify(input.moodTags ?? []),
        input.transcript ?? null,
        input.enrichedText ?? null,
        input.sourceAtomId ?? null,
        input.isAnimatedMeme === true ? 1 : 0,
        input.isMeme === undefined ? null : input.isMeme ? 1 : 0,
        input.memeConfidence === undefined ? null : input.memeConfidence,
        input.createdAt,
        input.lastAccessAt ?? null,
      );
    const seq = Number(info.lastInsertRowid);
    indexMedia(pullRow(seq));
    return seq;
  }

  /**
   * 可见性口径必须与 `memeSendable` **逐字一致**，否则会出现
   * "A 群/私聊的 meme 被 B 群搜到"的跨群泄漏。
   *
   * 放行集合：`scope_key='global'`（公共库）∪ `visibility='public'` ∪ 调用方自己的作用域。
   * 其余一律拒绝——`role='meme'` 不再是跨作用域的通行证。
   */
  function visible(row: MediaRow, query: { scopeKey: string; visibility: MediaAsset['visibility'] }): boolean {
    if (!isScopeReadable(row, query.scopeKey)) return false;
    if (row.visibility === 'public') return true;
    if (query.scopeKey.includes(':private:')) return row.visibility === 'private';
    return row.visibility === 'group_shared';
  }

  /** `global` / `public` / 同作用域三者之一，且 visibility 必须与作用域类型自洽。 */
  function isScopeReadable(row: MediaRow, scopeKey: string): boolean {
    if (row.scope_key === 'global') return row.visibility === 'public';
    if (row.visibility === 'public') return true;
    if (row.scope_key !== String(scopeKey)) return false;
    return scopeKey.includes(':private:')
      ? row.visibility === 'private'
      : row.visibility === 'group_shared';
  }

  /**
   * 表情包可见性：必须是已审核 meme，且要么是全局库（`scope_key='global'` / `visibility='public'`），
   * 要么正好是当前作用域。普通聊天的 ephemeral 即使被提升成 meme，未重新审核前也拿不到。
   */
  function memeSendable(row: MediaRow, scopeKey: string): boolean {
    if (row.role !== 'meme' || row.review_status !== 'approved') return false;
    return isScopeReadable(row, scopeKey);
  }

  /** FTS5 按 `bm25()` 相关性排序（负值越好，这里只用顺序做 RRF）。 */
  function ftsRankedRows(text: string, take: number): MediaRow[] {
    const match = buildFtsQuery(text);
    if (!match) return [];
    const hits = db
      .prepare(
        `SELECT rowid FROM fts_media
         WHERE fts_media MATCH ? ORDER BY bm25(fts_media) ASC, rowid ASC LIMIT ?`,
      )
      .all(match, take) as Array<{ rowid: number | bigint }>;
    const rows: MediaRow[] = [];
    for (const hit of hits) {
      const row = rowBySeq(Number(hit.rowid));
      if (row) rows.push(row);
    }
    return rows;
  }

  /** `vec_media` KNN：返回带余弦相似度的候选（vec0 cosine 的 distance = 1 - similarity）。 */
  function vectorRankedRows(
    embedding: Float32Array,
    take: number,
  ): Array<{ row: MediaRow; similarity: number }> {
    if (!vecQueryable() || embedding.length === 0) return [];
    const bytes = Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength);
    try {
      const hits = db
        .prepare(
          `SELECT rowid, distance FROM ${MEDIA_VEC_TABLE}
           WHERE embedding MATCH ? AND k = CAST(? AS INTEGER)
           ORDER BY distance ASC`,
        )
        .all(bytes, take) as Array<{ rowid: number | bigint; distance: number }>;
      const out: Array<{ row: MediaRow; similarity: number }> = [];
      for (const hit of hits) {
        const row = rowBySeq(Number(hit.rowid));
        if (!row) continue;
        const similarity = 1 - Number(hit.distance);
        if (Number.isFinite(similarity)) out.push({ row, similarity });
      }
      return out;
    } catch {
      // vec 表损坏/维度不符：降级为纯 FTS，绝不阻断主链。
      return [];
    }
  }

  /**
   * 混合召回：FTS5(bm25) + vec_media KNN 做 RRF 融合，moodTags 作为软加分。
   *
   * **严格执行相关度门槛**：只要带了查询词，FTS 与向量双路都无信号就直接返回空，
   * 绝不再"丢掉查询词、改发一张最新图"。
   */
  function searchRows(input: {
    text?: string | undefined;
    moodTags?: readonly string[] | undefined;
    embedding?: Float32Array | null | undefined;
    limit: number;
  }): MediaRow[] {
    const text = input.text?.trim();
    const take = Math.max(input.limit * 4, 40);
    const scores = new Map<number, { row: MediaRow; score: number }>();
    const bump = (row: MediaRow, increment: number): void => {
      const current = scores.get(row.seq);
      if (current) current.score += increment;
      else scores.set(row.seq, { row, score: increment });
    };

    if (text) {
      let signal = false;
      const fts = ftsRankedRows(text, take);
      fts.forEach((row, index) => bump(row, 1 / (RRF_K + index + 1)));
      if (fts.length > 0) signal = true;

      const vector = input.embedding
        ? vectorRankedRows(input.embedding, take).filter((hit) => hit.similarity >= MIN_SEMANTIC_SIMILARITY)
        : [];
      vector.forEach((hit, index) => bump(hit.row, 1 / (RRF_K + index + 1)));
      if (vector.length > 0) signal = true;

      // 有查询词却零命中：不兜底、不乱发。
      if (!signal) return [];
    } else {
      const recent = db
        .prepare('SELECT * FROM media_assets ORDER BY created_at DESC LIMIT ?')
        .all(take) as MediaRow[];
      recent.forEach((row, index) => bump(row, 1 / (RRF_K + index + 1)));
    }

    const wanted = normalizeMoodTags(input.moodTags).map((tag) => tag.toLowerCase());
    if (wanted.length > 0) {
      for (const entry of scores.values()) {
        const tags = new Set(parseMood(entry.row.mood_tags).map((tag) => tag.toLowerCase()));
        const hits = wanted.filter((tag) => tags.has(tag)).length;
        if (hits > 0) entry.score += MOOD_BOOST_WEIGHT * (hits / wanted.length);
      }
    }

    return [...scores.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, input.limit)
      .map((entry) => entry.row);
  }

  const vault: ScopedMediaVault = {
    async put(input: MediaPutInput): Promise<MediaAsset> {
      if (input.data.byteLength === 0) throw new Error('media payload must not be empty');
      if (input.data.byteLength > maxBlobBytes) throw new Error('media payload exceeds maxBlobBytes');
      const role = String(input.role ?? 'ephemeral');
      if (role !== 'ephemeral' && role !== 'meme' && role !== 'pinned' && role !== 'file') {
        throw new Error(`invalid media role: ${role}`);
      }
      if (role === 'file' && input.data.byteLength > MAX_INBOUND_FILE_BYTES) {
        throw new Error('入站文件超过 20MB 上限');
      }
      const digest = sha256(input.data);
      const existing = rowBySha(digest, String(input.scopeKey));
      if (existing) return toAsset(existing);
      const ext = extFor(input);
      const mime = input.mime?.toLowerCase() ?? MIME_BY_EXT[ext] ?? 'application/octet-stream';
      if (!MIME_RE.test(mime)) throw new Error('media mime must be a valid Content-Type');
      // 管理员显式直传 `role='meme'` 并声明已审核时才直接 approved；否则 meme 一律待审。
      const reviewStatus: MediaReviewStatus =
        role === 'meme'
          ? input.reviewApproved === true
            ? 'approved'
            : 'pending'
          : 'approved';
      writeBlob(digest, ext, input.data);
      const seq = insertRow({
        sha: digest,
        ext,
        mime,
        kind: kindFor(ext, mime),
        bytes: input.data.byteLength,
        role: role as MediaRole,
        scopeKey: input.scopeKey,
        visibility: input.visibility,
        reviewStatus,
        ...(input.caption ? { caption: input.caption } : {}),
        ...(input.ocrText ? { ocrText: input.ocrText } : {}),
        ...(input.moodTags ? { moodTags: input.moodTags } : {}),
        ...(input.transcript ? { transcript: input.transcript } : {}),
        ...(input.enrichedText ? { enrichedText: input.enrichedText } : {}),
        ...(input.sourceAtomId ? { sourceAtomId: input.sourceAtomId } : {}),
        ...(input.isAnimatedMeme === true ? { isAnimatedMeme: true } : {}),
        createdAt: input.now ?? nowFn(),
      });
      const inserted = pullRow(seq);
      // 配置了多模态文档嵌入器（如 EmbeddingGemma 2）时，图片入库即写入图片 + 配文联合向量。
      if (documentEmbedder && (inserted.kind === 'image' || searchableText(inserted).trim())) {
        await writeVector(inserted);
      }
      return toAsset(inserted);
    },

    get(sha256: string, scopeKey?: string): MediaAsset | undefined {
      if (!SHA_RE.test(sha256)) return undefined;
      const row = rowBySha(sha256, scopeKey);
      return row ? toAsset(row) : undefined;
    },

    blobPath,

    async readBlob(asset: MediaAsset): Promise<Uint8Array> {
      return fs.readFileSync(blobPath(asset.sha256, asset.ext));
    },

    async readInboundFile(input): Promise<{ asset: MediaAsset; data: Uint8Array } | undefined> {
      const assetId = String(input.assetId ?? '').trim().replace(/^#/, '');
      if (!SHA_RE.test(assetId)) return undefined;
      const privacy = options.privacy;
      // 没有隐私墙时不能证明"可读"，一律 fail-closed。
      if (!privacy) return undefined;
      try {
        const clause = privacy.clause(input.viewer);
        const row = db
          .prepare(
            `SELECT * FROM media_assets
             WHERE sha256 = ? AND role = 'file' AND ${clause.sql}
             ORDER BY seq ASC LIMIT 1`,
          )
          .get(assetId, ...(clause.params as string[])) as MediaRow | undefined;
        if (!row) return undefined;
        return { asset: toAsset(row), data: fs.readFileSync(blobPath(row.sha256, row.ext)) };
      } catch {
        return undefined;
      }
    },

    registerEnricher(kind: 'vision' | 'asr', enricher: (input: MediaEnricherInput) => Promise<MediaVisionResult | MediaAsrResult>): () => void {
      if (kind === 'vision') {
        const previous = enrichers.vision;
        enrichers.vision = enricher as (input: MediaEnricherInput) => Promise<MediaVisionResult>;
        return () => { if (enrichers.vision === enricher) enrichers.vision = previous; };
      }
      const previous = enrichers.asr;
      enrichers.asr = enricher as (input: MediaEnricherInput) => Promise<MediaAsrResult>;
      return () => { if (enrichers.asr === enricher) enrichers.asr = previous; };
    },

    async backfillEmbeddings(input?: { limit?: number }): Promise<{ scanned: number; embedded: number; skipped: number }> {
      const limit = Math.min(200, Math.max(1, Math.floor(input?.limit ?? 50)));
      if (!embedder && !documentEmbedder) return { scanned: 0, embedded: 0, skipped: 0 };
      // 不预先用兜底维度建表：首条真实向量可能来自 MRL 截断（如 768），由 writeVector 决定表维度。
      const hasVec = tableExists(db, MEDIA_VEC_TABLE);
      const rows = (
        hasVec
          ? db.prepare(
              `SELECT seq FROM media_assets
               WHERE kind = 'image' AND seq NOT IN (SELECT rowid FROM ${MEDIA_VEC_TABLE})
               ORDER BY seq DESC LIMIT ?`,
            ).all(limit)
          : db.prepare(`SELECT seq FROM media_assets WHERE kind = 'image' ORDER BY seq DESC LIMIT ?`).all(limit)
      ) as Array<{ seq: number }>;
      let embedded = 0;
      let skipped = 0;
      for (const item of rows) {
        const row = pullRow(Number(item.seq));
        if (!row) { skipped += 1; continue; }
        await writeVector(row);
        const indexed = tableExists(db, MEDIA_VEC_TABLE)
          ? Boolean(db.prepare(`SELECT 1 FROM ${MEDIA_VEC_TABLE} WHERE rowid = CAST(? AS INTEGER)`).get(row.seq))
          : false;
        if (indexed) embedded += 1;
        else skipped += 1;
      }
      return { scanned: rows.length, embedded, skipped };
    },

    async enrich(input: MediaEnrichOptions): Promise<MediaEnrichOutcome> {
      const requestedScope = (input as MediaEnrichOptions & { scopeKey?: string }).scopeKey;
      let scopeKey: string | undefined;
      if (requestedScope) {
        scopeKey = requestedScope;
      } else if (input.atomId) {
        const atom = db.prepare('SELECT scope_key FROM atoms WHERE id = ?').get(input.atomId) as
          | { scope_key: string }
          | undefined;
        scopeKey = atom?.scope_key;
      } else if (typeof input.atomSeq === 'number') {
        const atom = db.prepare('SELECT scope_key FROM atoms WHERE seq = ?').get(input.atomSeq) as
          | { scope_key: string }
          | undefined;
        scopeKey = atom?.scope_key;
      }
      const row = rowBySha(input.sha256, scopeKey);
      if (!row) throw new Error(`media not found: ${input.sha256}`);
      const cached =
        input.force !== true &&
        (input.kind === 'vision'
          ? Boolean(row.caption || row.ocr_text || row.enriched_text)
          : Boolean(row.transcript || row.enriched_text));
      if (cached) {
        backfillAtoms(row, { atomId: input.atomId, atomSeq: input.atomSeq });
        return { asset: toAsset(pullRow(row.seq)), cached: true, tokens: 0 };
      }

      const enricher = input.kind === 'vision' ? enrichers.vision : enrichers.asr;
      if (!enricher) throw new Error(`no ${input.kind} enricher configured`);
      const data = fs.readFileSync(blobPath(row.sha256, row.ext));
      const result = await enricher({ asset: toAsset(row), data });

      let caption = row.caption;
      let ocrText = row.ocr_text;
      let moodTags = parseMood(row.mood_tags);
      let transcript = row.transcript;
      let enrichedText = row.enriched_text;
      if (input.kind === 'vision' && 'caption' in result) {
        caption = result.caption;
        ocrText = result.ocrText ?? ocrText;
        moodTags = result.moodTags ? [...result.moodTags] : moodTags;
        enrichedText =
          result.enrichedText ??
          [
            result.caption ? `[图片] ${result.caption}` : '',
            moodTags.length > 0 ? `情绪: ${moodTags.join('、')}` : '',
            result.ocrText ? `OCR: ${result.ocrText}` : '',
          ]
            .filter(Boolean)
            .join(' | ');
      } else if (input.kind === 'asr' && 'transcript' in result) {
        // 最后一道防线：任何富化器返回空白转写都拒绝写库，避免 atoms.enriched_text 变成空串/前缀。
        const nextTranscript = String(result.transcript ?? '').trim();
        if (!nextTranscript) throw new Error('ASR 返回空转写，已拒绝写入');
        transcript = nextTranscript;
        enrichedText = String(result.enrichedText ?? '').trim() || `[语音转写] ${nextTranscript}`;
      }

      const at = nowFn();
      const verdict =
        input.kind === 'vision' && 'caption' in result
          ? {
              ...(result.isMeme === undefined ? {} : { isMeme: result.isMeme }),
              ...(result.memeConfidence === undefined ? {} : { memeConfidence: result.memeConfidence }),
            }
          : {};
      db.prepare(
        `UPDATE media_assets SET caption = ?, ocr_text = ?, mood_tags = ?, transcript = ?,
           enriched_text = ?, last_access_at = ?,
           is_meme = COALESCE(?, is_meme), meme_confidence = COALESCE(?, meme_confidence)
         WHERE seq = ?`,
      ).run(
        caption ?? null,
        ocrText ?? null,
        JSON.stringify(moodTags),
        transcript ?? null,
        enrichedText ?? null,
        at,
        'isMeme' in verdict ? (verdict.isMeme ? 1 : 0) : null,
        'memeConfidence' in verdict ? verdict.memeConfidence : null,
        row.seq,
      );
      const fresh = pullRow(row.seq);
      indexMedia(fresh);
      applyMemeIntake(fresh);
      await writeVector(pullRow(row.seq));
      backfillAtoms(pullRow(row.seq), { atomId: input.atomId, atomSeq: input.atomSeq });
      return { asset: toAsset(pullRow(row.seq)), cached: false, tokens: 0 };
    },

    search(query: MediaSearchQuery): MediaAsset[] {
      const limit = Math.max(1, Math.floor(query.limit ?? 20));
      return searchRows({
        text: query.text,
        moodTags: query.moodTags,
        embedding: query.embedding ?? null,
        limit: Math.max(limit * 4, 40),
      })
        .filter((row) => visible(row, query))
        .slice(0, limit)
        .map(toAsset);
    },

    async searchHybrid(query: MediaSearchQuery): Promise<MediaAsset[]> {
      const limit = Math.max(1, Math.floor(query.limit ?? 20));
      const embedding = query.embedding ?? (await embedQueryText(query.text));
      return searchRows({
        text: query.text,
        moodTags: query.moodTags,
        embedding,
        limit: Math.max(limit * 4, 40),
      })
        .filter((row) => visible(row, query))
        .slice(0, limit)
        .map(toAsset);
    },

    searchMemes(query: MediaMemeQuery): MediaAsset[] {
      const limit = Math.max(1, Math.floor(query.limit ?? 20));
      // 多取一些候选再按作用域筛，避免上限被其它群的表情包占满后一条都不剩。
      return searchRows({
        text: memeSearchText(query),
        moodTags: query.moodTags,
        embedding: null,
        limit: Math.max(limit * 4, 40),
      })
        .filter((row) => memeSendable(row, String(query.scopeKey)))
        .slice(0, limit)
        .map(toAsset);
    },

    async searchMemesHybrid(query: MediaMemeQuery): Promise<MediaAsset[]> {
      const limit = Math.max(1, Math.floor(query.limit ?? 20));
      const text = memeSearchText(query);
      const embedding = await embedQueryText(text);
      return searchRows({
        text,
        moodTags: query.moodTags,
        embedding,
        limit: Math.max(limit * 4, 40),
      })
        .filter((row) => memeSendable(row, String(query.scopeKey)))
        .slice(0, limit)
        .map(toAsset);
    },

    memeDigest(query: { scopeKey: ScopeKey; viewer: PrivacyViewer }): MediaMemeDigest {
      const scopeKey = String(query.scopeKey);
      const rows = db
        .prepare("SELECT * FROM media_assets WHERE role = 'meme' AND review_status = 'approved'")
        .all() as MediaRow[];
      const readable = rows.filter((row) => isScopeReadable(row, scopeKey));
      const counts = new Map<string, number>();
      for (const row of readable) {
        for (const tag of new Set(parseMood(row.mood_tags))) {
          counts.set(tag, (counts.get(tag) ?? 0) + 1);
        }
      }
      const topTags = [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, DIGEST_TOP_TAGS)
        .map(([tag]) => tag);
      return { total: readable.length, topTags };
    },

    setRole(sha256: string, role: MediaRole, scopeKey?: string): MediaAsset {
      const row = rowBySha(sha256, scopeKey);
      if (!row) throw new Error(`media not found: ${sha256}`);
      // 提升为 meme 必须重新审核：否则任意私聊 ephemeral（默认 approved）一步就能变成全局表情包。
      const needsReview = role === 'meme' && row.role !== 'meme';
      if (needsReview) {
        db.prepare("UPDATE media_assets SET role = ?, review_status = 'pending' WHERE seq = ?").run(role, row.seq);
      } else {
        db.prepare('UPDATE media_assets SET role = ? WHERE seq = ?').run(role, row.seq);
      }
      return toAsset(pullRow(row.seq));
    },

    review(
      sha256: string,
      decision: Exclude<MediaReviewStatus, 'pending'>,
      _reviewerId?: string,
      scopeKey?: string,
    ): MediaAsset {
      const row = rowBySha(sha256, scopeKey);
      if (!row) throw new Error(`media not found: ${sha256}`);
      // 人工审核只改审核状态（v2.1.10 保持既有语义）：不会把群内 meme 自动搬到
      // global——晋升是单独的管理动作（`update({ scopeKey:'global' })`），
      // 这样"审核通过"与"全群公开"两个决定彼此独立。
      db.prepare('UPDATE media_assets SET review_status = ? WHERE seq = ?').run(decision, row.seq);
      return toAsset(pullRow(row.seq));
    },

    canSendAsMeme(sha256: string, viewer): boolean {
      const rows = db
        .prepare('SELECT * FROM media_assets WHERE sha256 = ?')
        .all(sha256) as MediaRow[];
      return rows.some((row) => memeSendable(row, String(viewer?.scopeKey ?? '')));
    },

    /**
     * 手动编辑描述/OCR/情绪标签：只写 patch 里出现的字段，并在**同一事务**内重建该行 fts_media。
     * 事务保证不会出现"元数据已改、索引仍旧"的脏读窗口（异常时整体回滚）。
     */
    update(sha256: string, patch: MediaAssetPatch, scopeKey?: string): MediaAsset {
      const row = rowBySha(sha256, scopeKey);
      if (!row) throw new Error(`media not found: ${sha256}`);
      const sets: string[] = [];
      const binds: string[] = [];
      if (patch.caption !== undefined) {
        sets.push('caption = ?');
        binds.push(patch.caption);
      }
      if (patch.ocrText !== undefined) {
        sets.push('ocr_text = ?');
        binds.push(patch.ocrText);
      }
      if (patch.moodTags !== undefined) {
        sets.push('mood_tags = ?');
        binds.push(JSON.stringify(normalizeMoodTags(patch.moodTags)));
      }
      if (patch.scopeKey !== undefined) {
        // 只开放"晋升公共库"这一个方向：绝不支持把资产挪进/挪出任意群作用域，
        // 否则管理员一键操作就能把 A 群内容搬进 B 群。
        if (String(patch.scopeKey) !== 'global') {
          throw new Error('只允许将资产晋升至 global 公共库');
        }
        const existingGlobal = rowBySha(sha256, 'global');
        if (existingGlobal && existingGlobal.seq !== row.seq) {
          throw new Error('该内容已在 global 公共库中');
        }
        sets.push("scope_key = 'global'", "visibility = 'public'");
      }
      if (sets.length === 0) return toAsset(row);
      db.transaction(() => {
        db.prepare(`UPDATE media_assets SET ${sets.join(', ')} WHERE seq = ?`).run(...binds, row.seq);
        indexMedia(pullRow(row.seq));
      })();
      const fresh = pullRow(row.seq);
      // 向量回填是异步重活：不阻塞管理面响应，失败也不影响 FTS 可用性。
      void writeVector(fresh);
      return toAsset(fresh);
    },

    /** 记录一次使用（预览/发送）；资产不存在时静默忽略，不让埋点影响主链。 */
    touch(sha256: string, at?: number, scopeKey?: string): void {
      if (scopeKey !== undefined) {
        db.prepare('UPDATE media_assets SET last_access_at = ? WHERE sha256 = ? AND scope_key = ?').run(
          at ?? nowFn(),
          sha256,
          scopeKey,
        );
        return;
      }
      db.prepare('UPDATE media_assets SET last_access_at = ? WHERE sha256 = ?').run(at ?? nowFn(), sha256);
    },

    async prune(pruneOptions): Promise<MediaPruneOutcome> {
      const now = pruneOptions?.now ?? nowFn();
      const maxAge = Math.max(0, Math.floor(pruneOptions?.ephemeralMaxAgeMs ?? DEFAULT_EPHEMERAL_MAX_AGE_MS));
      const cutoff = now - maxAge;
      const dryRun = pruneOptions?.dryRun === true;
      const rows = db
        .prepare(
          `SELECT seq, sha256, ext, bytes FROM media_assets
           WHERE role = 'ephemeral' AND COALESCE(last_access_at, created_at) < ?`,
        )
        .all(cutoff) as Array<{ seq: number; sha256: string; ext: string; bytes: number }>;
      const uniqueFiles = new Map<string, { bytes: number; sha256: string; ext: string }>();
      for (const row of rows) {
        const file = blobPath(row.sha256, row.ext);
        const previous = uniqueFiles.get(file);
        uniqueFiles.set(file, {
          bytes: Math.max(previous?.bytes ?? 0, Number(row.bytes) || 0),
          sha256: row.sha256,
          ext: row.ext,
        });
      }
      if (dryRun) {
        let bytes = 0;
        for (const file of uniqueFiles.values()) {
          const remaining = db
            .prepare(
              `SELECT 1 AS hit FROM media_assets
               WHERE sha256 = ? AND ext = ? AND COALESCE(last_access_at, created_at) >= ? LIMIT 1`,
            )
            .get(file.sha256, file.ext, cutoff);
          if (!remaining) bytes += file.bytes;
        }
        return { deleted: rows.length, bytes, dryRun: true };
      }

      const pruned = db.transaction(() => {
        for (const row of rows) {
          db.prepare('DELETE FROM fts_media WHERE rowid = ?').run(row.seq);
          if (vecAvailable && tableExists(db, MEDIA_VEC_TABLE)) {
            try {
              db.prepare(`DELETE FROM ${MEDIA_VEC_TABLE} WHERE rowid = CAST(? AS INTEGER)`).run(row.seq);
            } catch {
              // vec 表损坏时降级为仅清理元数据。
            }
          }
          db.prepare('DELETE FROM media_assets WHERE seq = ?').run(row.seq);
        }

        let bytes = 0;
        const orphans: string[] = [];
        for (const [file, details] of uniqueFiles) {
          const remaining = db
            .prepare('SELECT 1 AS hit FROM media_assets WHERE sha256 = ? AND ext = ? LIMIT 1')
            .get(details.sha256, details.ext);
          if (!remaining) {
            orphans.push(file);
            bytes += details.bytes;
          }
        }
        return { deleted: rows.length, bytes, orphans };
      })();

      for (const file of pruned.orphans) {
        try {
          fs.rmSync(file, { force: true });
        } catch (err) {
          console.warn('[media] 元数据已清理，但孤儿 blob 删除失败', {
            file,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return { deleted: pruned.deleted, bytes: pruned.bytes, dryRun: false };
    },

    async exportBundle(sha256s?: readonly string[], options?: { scopeKey?: ScopeKey }): Promise<Uint8Array> {
      const scopeKey = options?.scopeKey;
      if (
        scopeKey !== undefined &&
        String(scopeKey) !== 'global' &&
        !SAFE_SCOPE_KEY_RE.test(String(scopeKey))
      ) {
        throw new Error(`Invalid export scopeKey: ${String(scopeKey)}`);
      }
      const rows: MediaRow[] = [];
      if (sha256s) {
        for (const sha of sha256s) {
          if (!SHA_RE.test(sha)) throw new Error(`Invalid media sha256: ${sha}`);
          if (scopeKey !== undefined) {
            const row = rowBySha(sha, String(scopeKey));
            if (row) rows.push(row);
          } else {
            rows.push(
              ...(db
                .prepare('SELECT * FROM media_assets WHERE sha256 = ? ORDER BY seq ASC')
                .all(sha) as MediaRow[]),
            );
          }
        }
      } else if (scopeKey !== undefined) {
        rows.push(
          ...(db
            .prepare('SELECT * FROM media_assets WHERE scope_key = ? ORDER BY seq ASC')
            .all(scopeKey) as MediaRow[]),
        );
      } else {
        rows.push(...(db.prepare('SELECT * FROM media_assets ORDER BY seq ASC').all() as MediaRow[]));
      }

      const assets: MediaBundleAsset[] = [];
      const entries: Record<string, Uint8Array> = {};
      for (const row of rows) {
        const asset = toAsset(row);
        let bytes: Uint8Array;
        try {
          bytes = fs.readFileSync(blobPath(asset.sha256, asset.ext));
        } catch (err) {
          const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
          if (code === 'ENOENT') {
            console.warn('[media] 导出跳过缺失 blob 的资产', {
              sha256: asset.sha256,
              scopeKey: asset.scopeKey,
            });
            continue;
          }
          throw err;
        }
        assets.push({
          sha256: asset.sha256,
          ext: asset.ext,
          mime: asset.mime,
          kind: asset.kind,
          bytes: asset.bytes,
          role: asset.role,
          scopeKey: asset.scopeKey,
          visibility: asset.visibility,
          reviewStatus: asset.reviewStatus,
          ...(asset.caption ? { caption: asset.caption } : {}),
          ...(asset.ocrText ? { ocrText: asset.ocrText } : {}),
          moodTags: asset.moodTags,
          ...(asset.transcript ? { transcript: asset.transcript } : {}),
          ...(asset.enrichedText ? { enrichedText: asset.enrichedText } : {}),
          ...(asset.sourceAtomId ? { sourceAtomId: asset.sourceAtomId } : {}),
          createdAt: asset.createdAt,
          ...(asset.lastAccessAt !== undefined ? { lastAccessAt: asset.lastAccessAt } : {}),
        });
        entries[
          `blobs/${asset.sha256.slice(0, 2)}/${asset.sha256}.${asset.ext}`
        ] = bytes;
      }
      const manifest: MediaBundleManifest = { version: 1, assets };
      entries[MEDIA_BUNDLE_MANIFEST] = strToU8(JSON.stringify(manifest));
      return zipSync(entries);
    },

    async importBundle(bundle: Uint8Array): Promise<MediaImportResult> {
      if (importing) {
        throw Object.assign(new Error(IMPORT_BUSY_MESSAGE), { code: 'MEDIA_IMPORT_BUSY' });
      }
      importing = true;
      try {
        // 让出一次微任务：并发调用的第二方在本轮同步代码结束前就能看到锁并按 BUSY 拒绝。
        await Promise.resolve();

        const rejected: string[] = [];
        const rejectedDetails: MediaRejectDetail[] = [];
        const rejectedNames = new Set<string>();
        // rejected 与 rejectedDetails 一一对应：只从 reject() 出口写，同名只记第一个原因。
        const reject = (name: string, reason: string): void => {
          if (rejectedNames.has(name)) return;
          rejectedNames.add(name);
          rejected.push(name);
          rejectedDetails.push({ name, reason });
        };

        let entryCount = 0;
        let uncompressedBytes = 0;
        // 超限不整包抛错：filter 返回 false 时 fflate 直接跳过该条目（不会解压它），
        // 逐条记入 rejectedDetails。manifest 不计入条目数、也不受 options 的字节预算约束，
        // 否则极小阈值（测试/自定义配置）下连拒收清单都读不出来，整包会直接失败；
        // 它自身有独立的 1MB 上限，媒体 blob 的累计解压量仍严格 ≤ maxBundleBytes。
        const files = unzipSync(bundle, {
          filter: (info) => {
            const isManifest = info.name === MEDIA_BUNDLE_MANIFEST;
            if (isManifest) {
              if (info.originalSize > MAX_MANIFEST_BYTES) {
                reject(info.name, `解压后总字节超过 ${formatByteLimit(MAX_MANIFEST_BYTES)} 上限`);
                return false;
              }
              uncompressedBytes += info.originalSize;
              return true;
            }
            if (entryCount + 1 > maxBundleEntries) {
              reject(info.name, `条目数超过 ${maxBundleEntries} 上限`);
              return false;
            }
            if (uncompressedBytes + info.originalSize > maxBundleBytes) {
              reject(info.name, `解压后总字节超过 ${formatByteLimit(maxBundleBytes)} 上限`);
              return false;
            }
            entryCount += 1;
            uncompressedBytes += info.originalSize;
            return true;
          },
        });

        const manifestBytes = files[MEDIA_BUNDLE_MANIFEST];
        if (!manifestBytes) throw new Error('bundle manifest missing');
        let manifest: MediaBundleManifest;
        try {
          const parsed: unknown = JSON.parse(strFromU8(manifestBytes));
          if (
            !parsed ||
            typeof parsed !== 'object' ||
            (parsed as { version?: unknown }).version !== 1 ||
            !Array.isArray((parsed as { assets?: unknown }).assets)
          ) {
            throw new Error('invalid bundle manifest');
          }
          manifest = parsed as MediaBundleManifest;
        } catch (err) {
          throw err instanceof Error ? err : new Error(String(err));
        }

        const expected = new Set<string>();
        const seenScopes = new Set<string>();
        let imported = 0;
        let skipped = 0;

        for (const asset of manifest.assets) {
          const rawSha = typeof (asset as { sha256?: unknown } | null)?.sha256 === 'string'
            ? (asset as { sha256: string }).sha256
            : '';
          if (!asset || !SHA_RE.test(rawSha)) {
            reject(rawSha || 'invalid-asset', 'sha256 缺失或格式非法');
            continue;
          }
          const ext = safeExt(typeof asset.ext === 'string' ? asset.ext : undefined);
          if (!ext) {
            reject(rawSha, '非法扩展名');
            continue;
          }
          const filePath = `blobs/${rawSha.slice(0, 2)}/${rawSha}.${ext}`;
          // 只要清单引用到了这个文件就登记：即使该条元数据被拒，也不再把同一个 blob
          // 重复报成"不在清单内"（一条资产只对应一条拒收原因）。
          expected.add(filePath);
          // 清单里的 scopeKey 必须符合隐私墙格式（或显式 global），否则拒绝落库。
          if (
            typeof asset.scopeKey !== 'string'
            || (String(asset.scopeKey) !== 'global' && !SAFE_SCOPE_KEY_RE.test(asset.scopeKey))
          ) {
            reject(rawSha, 'scopeKey 非法');
            continue;
          }
          const declaredMime = typeof asset.mime === 'string' ? asset.mime.trim().toLowerCase() : '';
          if (!MIME_RE.test(declaredMime)) {
            reject(rawSha, 'mime 非法');
            continue;
          }
          const identity = `${rawSha}\0${asset.scopeKey}`;
          if (seenScopes.has(identity)) {
            reject(rawSha, '条目重复');
            continue;
          }
          seenScopes.add(identity);
          const bytes = files[filePath];
          if (!bytes) {
            reject(filePath, '缺少文件');
            continue;
          }
          if (sha256(bytes) !== rawSha) {
            reject(filePath, 'sha 不匹配');
            continue;
          }
          const existing = rowBySha(rawSha, String(asset.scopeKey));
          if (existing) {
            skipped += 1;
            continue;
          }
          const declaredKind: MediaKind =
            asset.kind === 'image' || asset.kind === 'audio' || asset.kind === 'video' || asset.kind === 'file'
              ? asset.kind
              : kindFor(ext, declaredMime);
          writeBlob(rawSha, ext, bytes);
          // 审核态与可见性一律由服务端重算，导入清单不可信：
          // - meme 必须重新审核（pending），否则构造一个 zip 就能绕过审核拿到全局表情包；
          // - 其余角色按已审核处理，行为与 `put()` 一致；
          // - visibility 只接受三值，非法值回落到最严格的 private。
          const importedRoleRaw = String(asset.role);
          const importedRole = (
            importedRoleRaw === 'meme' || importedRoleRaw === 'pinned' || importedRoleRaw === 'file'
              ? importedRoleRaw
              : 'ephemeral'
          ) as MediaRole;
          const importedVisibility: MediaAsset['visibility'] =
            asset.visibility === 'public' || asset.visibility === 'group_shared' ? asset.visibility : 'private';
          insertRow({
            sha: rawSha,
            ext,
            mime: declaredMime,
            kind: declaredKind,
            bytes: bytes.byteLength,
            role: importedRole,
            scopeKey: asset.scopeKey,
            visibility: importedVisibility,
            reviewStatus: importedRole === 'meme' ? 'pending' : 'approved',
            ...(asset.caption ? { caption: asset.caption } : {}),
            ...(asset.ocrText ? { ocrText: asset.ocrText } : {}),
            ...(asset.moodTags ? { moodTags: asset.moodTags } : {}),
            ...(asset.transcript ? { transcript: asset.transcript } : {}),
            ...(asset.enrichedText ? { enrichedText: asset.enrichedText } : {}),
            ...(asset.sourceAtomId ? { sourceAtomId: asset.sourceAtomId } : {}),
            createdAt: asset.createdAt ?? nowFn(),
            ...(asset.lastAccessAt !== undefined ? { lastAccessAt: asset.lastAccessAt } : {}),
          });
          imported += 1;
        }

        for (const name of Object.keys(files)) {
          if (name === MEDIA_BUNDLE_MANIFEST || expected.has(name)) continue;
          const ext = safeExt(path.extname(name));
          if (name.includes('..') || name.includes('\\') || path.isAbsolute(name)) {
            reject(name, '路径穿越');
          } else if (name.startsWith('blobs/') && (!ext || !MIME_BY_EXT[ext])) {
            reject(name, '非法扩展名');
          } else {
            reject(name, '不在清单内');
          }
        }
        return { imported, skipped, rejected, rejectedDetails };
      } finally {
        importing = false;
      }
    },
  };

  return vault;
}

interface MediaVecMarker {
  dimension: number;
  degraded?: boolean;
  reason?: string;
}

export function ensureMediaVectorIndex(options: MediaVectorIndexOptions): MediaVectorStatus {
  const { db, dimension } = options;
  const status = (available: boolean, created: boolean, rebuilt: boolean, reason?: string): MediaVectorStatus => ({
    available,
    table: MEDIA_VEC_TABLE,
    dimension,
    created,
    rebuilt,
    ...(reason ? { reason } : {}),
  });
  if (!Number.isInteger(dimension) || dimension <= 0) {
    throw new Error(`Invalid media vector dimension: ${dimension}`);
  }
  if (db.inTransaction) {
    throw new Error('vec_media 建表/重建必须在 SQLite 事务之外执行，禁止事务内 vec0 DDL');
  }
  if (options.vecAvailable === false) {
    return status(false, false, false, 'vector indexing disabled');
  }

  let marker: MediaVecMarker | undefined;
  const rawMarker = getLedgerMeta(db, MEDIA_VEC_MARKER);
  if (rawMarker) {
    try {
      const parsed = JSON.parse(rawMarker) as Partial<MediaVecMarker>;
      if (typeof parsed.dimension === 'number') {
        marker = {
          dimension: parsed.dimension,
          ...(parsed.degraded === true ? { degraded: true } : {}),
          ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
        };
      }
    } catch {
      marker = undefined;
    }
  }
  const exists = tableExists(db, MEDIA_VEC_TABLE);
  if (marker && marker.degraded !== true && marker.dimension === dimension && exists) {
    return status(true, false, false);
  }

  try {
    if (options.loadExtension) options.loadExtension(db);
    else sqliteVec.load(db);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    try {
      setLedgerMetaValue(
        db,
        MEDIA_VEC_MARKER,
        JSON.stringify({ dimension, degraded: true, reason }),
      );
    } catch {
      // ignore marker failure
    }
    return status(false, false, false, reason);
  }

  try {
    db.exec(`DROP TABLE IF EXISTS ${MEDIA_VEC_TABLE}`);
    db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS ${MEDIA_VEC_TABLE} USING vec0(embedding float[${dimension}] distance_metric=cosine)`,
    );
    setLedgerMetaValue(db, MEDIA_VEC_MARKER, JSON.stringify({ dimension }));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    try {
      setLedgerMetaValue(
        db,
        MEDIA_VEC_MARKER,
        JSON.stringify({ dimension, degraded: true, reason }),
      );
    } catch {
      // ignore marker failure
    }
    return status(false, false, false, reason);
  }

  return status(true, !exists, marker !== undefined || exists);
}
