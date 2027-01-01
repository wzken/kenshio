import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import * as sqliteVec from 'sqlite-vec';
import { raceWithSignal } from '../engine/timeout.ts';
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
import { LONG_TERM_SOURCE_SQL } from '../ledger/learning-policy.ts';
import { memoryConsentSnapshot, memoryConsentSql, memoryConsentText, modelUseSql } from '../ledger/memory-consent.ts';
import { getLedgerMeta, setLedgerMetaValue } from '../ledger/schema.ts';
import { createPrivacyWall, parseScopeKey, SAFE_SCOPE_KEY_RE } from '../ledger/privacy.ts';
import { createMemeSharing, SharedCopyConflict, type SharingStatus } from './meme-sharing.ts';
import { detectMediaFormat, mediaFilterStage } from './media-ingest.ts';

/**
 * MediaVault：内容寻址存储 + 单表元数据 + fts_media + vec_media。
 *
 * - `media_assets.seq` 是显式主键，`fts_media`/`vec_media` 的 rowid 一律映射该 seq；
 * - 文件落盘 `data/media/blobs/<2hex>/<sha256>.<ext>`，按 sha256 全局去重；
 * - 同一范围内按 sha 复用富化，结果写 media_assets + fts_media + atoms.enriched_text；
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

function matchesBundleFormat(bytes: Uint8Array, ext: string, mime: string, kind: MediaKind): boolean {
  const detected = detectMediaFormat(bytes);
  if (!detected) {
    const knownMime = Object.hasOwn(MIME_BY_EXT, ext) ? MIME_BY_EXT[ext] : undefined;
    return kind === 'file'
      && (knownMime === undefined || knownMime.startsWith('text/') || knownMime === 'application/json')
      && (mime === 'application/octet-stream' || mime.startsWith('text/') || mime === 'application/json');
  }
  // ISO BMFF is shared by MP4 video and M4A audio.
  if (kind === 'video' && ext === 'mp4' && mime === 'video/mp4') return detected.ext === 'm4a';
  return detected.kind === kind
    && (detected.mime === mime || (detected.ext === 'wav' && mime === 'audio/x-wav'))
    && (detected.ext === ext || (detected.ext === 'jpg' && ext === 'jpeg'));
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

function validMediaViewer(viewer: PrivacyViewer): boolean {
  if (String(viewer?.scopeKey) === 'global') return viewer.network === 'global';
  const scope = parseScopeKey(viewer?.scopeKey);
  return !!scope && scope.network !== 'persona' && scope.network === viewer.network && scope.chatType === viewer.chatType;
}

function validSearch(query: MediaSearchQuery): boolean {
  return validMediaViewer(query.viewer) && query.scopeKey === query.viewer.scopeKey && query.visibility ===
    (String(query.scopeKey) === 'global' ? 'public' : query.viewer.chatType === 'group' ? 'group_shared' : 'private');
}

interface ScopedImportResult extends MediaImportResult { insertedSeqs: number[] }

export interface ScopedMediaVault extends MediaVault {
  inboundHold(asset: MediaAsset): 'rejected' | 'held' | undefined;
  importBundle(bundle: Uint8Array, options?: { confirmPublic?: boolean }): Promise<ScopedImportResult>;
  sharing(sha256: string, scopeKey: string): SharingStatus | undefined;
  changeSharing(sha256: string, scopeKey: string, action: 'publish' | 'withdraw', version: string): MediaAsset;
  readable(sha256: string, assetScope: string, viewerScope: string): boolean;
  /** 为 Studio 的跨作用域查询预计算一次向量，null 表示仅走 FTS。 */
  embedQueryText(text: string | undefined): Promise<Float32Array | null>;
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
    currentInputs?: readonly string[];
  }): Promise<{ asset: MediaAsset; data: Uint8Array } | undefined>;
}

export function createMediaVault(options: MediaVaultOptions): ScopedMediaVault {
  const { db } = options;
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
  const collectMemes = options.memeCollectionEnabled !== false;
  const autoIntakeMemes = collectMemes && options.autoIntakeMemes !== false;
  const autoApproveMemes = options.autoApproveMemes !== false;
  const privacy = options.privacy ?? createPrivacyWall(db);
  // A later refusal can belong to a different input than the original asset
  // (e.g. after a transient ASR failure). The runner appends these vetoes with
  // the input, never as a learnable media link. Cache only those hashes, not
  // mutable consent, modelUse, or a grant. Never advance on a rolled-back write.
  const latest = db.prepare<[], number>('SELECT seq FROM atoms ORDER BY seq DESC LIMIT 1').pluck();
  const refusals = new Map<string, { through: number; hashes: Set<string> }>();
  function rejected(row: MediaRow): boolean {
    const scope = parseScopeKey(row.scope_key);
    if (!scope || (row.kind !== 'image' && row.kind !== 'audio')) return false;
    const through = latest.get() ?? 0;
    const previous = refusals.get(row.scope_key);
    if (previous?.through === through) return previous.hashes.has(row.sha256);
    const wall = privacy.clause({ ...scope, scopeKey: row.scope_key as ScopeKey }, 'a', { visibilityOnly: true });
    const additions = db.prepare<unknown[], string>(`SELECT j.value FROM atoms a,
      json_each(CASE WHEN instr(a.meta,'"rejectedMediaShas"') AND json_valid(a.meta) THEN a.meta END,'$.rejectedMediaShas') j
      WHERE a.scope_key=? AND a.visibility=? AND a.kind='utterance' AND a.seq>? AND a.seq<=? AND ${wall.sql}
        AND j.type='text'`).pluck().all(row.scope_key, scope.chatType === 'group' ? 'group_shared' : 'private',
          previous?.through ?? 0, through, ...wall.params);
    if (db.inTransaction) return !!previous?.hashes.has(row.sha256) || additions.includes(row.sha256);
    const hashes = previous?.hashes ?? new Set<string>();
    for (const sha of additions) if (SHA_RE.test(sha)) hashes.add(sha);
    if (!previous && refusals.size >= 64) refusals.delete(refusals.keys().next().value!);
    refusals.set(row.scope_key, { through, hashes });
    return hashes.has(row.sha256);
  }

  // Only the exact, current pending file may be opened by its own turn. A
  // session-only message is still a chat source, not a long-term grant.
  const source = db.prepare<unknown[], { allowed: number; legacy: number; text: string }>(`SELECT
    a.visibility=? AND a.kind='utterance' AND a.is_active=1 AND ${memoryConsentSql('a', undefined, 'current')}
      AND (${modelUseSql('a')} OR (? AND CASE WHEN json_valid(a.meta) THEN a.media_sha256=? OR
        (json_type(a.meta,'$.inboundMediaShas')='array' AND EXISTS
          (SELECT 1 FROM json_each(a.meta,'$.inboundMediaShas') WHERE value=?)) END)) AS allowed,
    CASE WHEN json_valid(a.meta) THEN json_extract(a.meta,'$.modelUse')='blocked'
      AND json_type(a.meta,'$.rejectedMediaShas') IS NULL END AS legacy,
    CASE WHEN ? THEN ${memoryConsentText('a')} ELSE '' END AS text
    FROM atoms a WHERE a.id=? AND a.scope_key=?`);
  function held(row: MediaRow, access?: { requireSource: true; currentInputs?: readonly string[] }): 'rejected' | 'held' | undefined {
    try {
      const scope = parseScopeKey(row.scope_key);
      if (row.scope_key === 'global' ? row.visibility !== 'public'
        : !scope || row.visibility !== (scope.chatType === 'group' ? 'group_shared' : 'private')) return 'held';
      if (rejected(row)) return 'rejected';
      if (!row.source_atom_id) return;
      const consent = memoryConsentSnapshot(db, row.scope_key as ScopeKey);
      const current = row.role === 'file' && access?.currentInputs?.includes(row.source_atom_id);
      const original = source.get(row.visibility, current ? 1 : 0, row.sha256, row.sha256,
        consent.topics.length ? 1 : 0, row.source_atom_id, row.scope_key);
      // Ingest precedes the source insert. That gap does not grant search or file access.
      if (!original && access?.requireSource) return 'held';
      if (original?.legacy) return 'rejected';
      if (original && (!original.allowed || consent.restricted(original.text) || consent.restricted(searchableText(row)))) return 'held';
    } catch { return 'held'; }
  }

  function vectorAllowed(row: MediaRow): boolean {
    return !held(row) && (row.scope_key !== 'global' || shares.readable(row.seq, 'global'));
  }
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
  async function writeVector(row: MediaRow, signal?: AbortSignal): Promise<void> {
    if ((!embedder && !documentEmbedder) || !vectorAllowed(row)) return;
    const payload = searchableText(row).trim();
    let vector: Float32Array | null = null;
    if (documentEmbedder && (row.kind === 'image' || payload)) {
      try {
        vector = await raceWithSignal(documentEmbedder({
          text: payload,
          kind: row.kind as MediaKind,
          mime: row.mime,
          sha256: row.sha256,
          blobPath: blobPath(row.sha256, row.ext),
        }), signal);
      } catch {
        signal?.throwIfAborted();
        vector = null;
      }
    }
    if (!vector && embedder && payload) {
      if (documentEmbedder && (!db.open || !rowBySeq(row.seq) || !vectorAllowed(row))) return;
      try {
        vector = await raceWithSignal(embedder(payload), signal);
      } catch {
        signal?.throwIfAborted();
        return;
      }
    }
    signal?.throwIfAborted();
    if (!vector || vector.length === 0) return;
    if (!db.open || !rowBySeq(row.seq) || !vectorAllowed(row)) return; // A copy can be withdrawn while the model is running.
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
   * - **范围**：自动审核只用于原会话；视觉模型和协议线索都没有跨群发布权限。
   */
  function applyMemeIntake(row: MediaRow, firstProtocolHint: boolean): void {
    if (row.kind !== 'image' || !autoIntakeMemes || row.scope_key === 'global') return;
    // 人工已否决或已收藏的资产，自动化流程不得覆盖人工判定。
    if (row.review_status === 'rejected' || (row.role !== 'ephemeral' && !firstProtocolHint)) return;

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
    const scope = parseScopeKey(row.scope_key);
    if (!scope || row.visibility !== (scope.chatType === 'group' ? 'group_shared' : 'private')) return;
    db.prepare("UPDATE media_assets SET role='meme', review_status=? WHERE seq=?").run(reviewStatus, row.seq);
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
      if (held({ ...row, source_atom_id: id }, { requireSource: true })) continue;
      const atom = db
        .prepare(`SELECT seq, content, enriched_text, (${LONG_TERM_SOURCE_SQL}) AS learnable FROM atoms a WHERE id = ? AND scope_key = ?`)
        .get(id, row.scope_key) as
        | { seq: number; content: string; enriched_text: string | null; learnable: number }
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
        if (atom.learnable && options.indexConversation !== false) {
          indexAtomFts(db, { seq: atom.seq, content: atom.content, enrichedText: next });
        }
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

  const shares = createMemeSharing({ db, privacy, enabled: collectMemes,
    source(seq) { const row = rowBySeq(seq); return row && toAsset(row); },
    publish(asset, projection) {
      const bytes = fs.readFileSync(blobPath(asset.sha256, asset.ext));
      if (bytes.length !== asset.bytes || sha256(bytes) !== asset.sha256 || detectMediaFormat(bytes)?.kind !== 'image') {
        throw new Error('无法核实图片，请重新上传');
      }
      return insertRow({ sha: asset.sha256, ext: asset.ext, mime: asset.mime, bytes: asset.bytes, kind: 'image', role: 'meme',
        scopeKey: 'global', visibility: 'public', reviewStatus: 'approved', createdAt: nowFn(), isMeme: true,
        memeConfidence: asset.memeConfidence, ...projection });
    },
    remove(seq) {
      db.prepare('DELETE FROM fts_media WHERE rowid=?').run(seq);
      if (vecAvailable && tableExists(db, MEDIA_VEC_TABLE)) {
        try { db.prepare(`DELETE FROM ${MEDIA_VEC_TABLE} WHERE rowid=CAST(? AS INTEGER)`).run(seq); }
        catch { /* A stale vector cannot resolve without the metadata row. Never block withdrawal. */ }
      }
      if (db.prepare("DELETE FROM media_assets WHERE seq=? AND scope_key='global'").run(seq).changes !== 1) throw new Error('公共副本已变化');
    },
  });

  // Only a public-library address can cross a scope. Old sourced assets without
  // a separately verified grant remain visible to the library administrator.
  function isScopeReadable(row: MediaRow, scopeKey: string): boolean {
    const scope = parseScopeKey(scopeKey);
    if (!scope && scopeKey !== 'global') return false;
    if (row.scope_key === 'global') return row.visibility === 'public' && !held(row) && (scopeKey === 'global'
      || (!row.source_atom_id && row.review_status === 'approved' && shares.readable(row.seq, scopeKey)));
    if (!scope || row.scope_key !== scopeKey) return false;
    return row.visibility === (scope.chatType === 'private' ? 'private' : 'group_shared') && !held(row, { requireSource: true });
  }

  /**
   * 表情包可见性：必须是已审核 meme，且要么是全局库（`scope_key='global'` / `visibility='public'`），
   * 要么正好是当前作用域。普通聊天的 ephemeral 即使被提升成 meme，未重新审核前也拿不到。
   */
  function memeSendable(row: MediaRow, scopeKey: string): boolean {
    if (row.role !== 'meme' || row.review_status !== 'approved') return false;
    return isScopeReadable(row, scopeKey);
  }

  function uniqueMemes(rows: MediaRow[], scopeKey: string): MediaRow[] {
    const matches = new Map<string, MediaRow>();
    for (const row of rows) {
      if (memeSendable(row, scopeKey) && (!matches.has(row.sha256) || row.scope_key === scopeKey)) matches.set(row.sha256, row);
    }
    return [...matches.values()];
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
    inboundHold(asset) {
      const row = rowBySha(asset.sha256, asset.scopeKey);
      return row && row.visibility === asset.visibility ? held(row) : 'held';
    },
    sharing(sha, scopeKey) {
      const row = rowBySha(sha, scopeKey);
      return row && shares.describe(row.seq, toAsset(row));
    },
    changeSharing(sha, scopeKey, action, version) {
      const row = rowBySha(sha, scopeKey);
      if (!row) throw new Error('未找到指定范围的素材');
      const { sourceSeq, copySeq } = shares.change(row.seq, action, version);
      // Only after commit, and only from the sanitized public row. Never reuse
      // the group's vector: it can encode the original caption, OCR and tags.
      if (copySeq !== undefined && vecAvailable) void writeVector(pullRow(copySeq)).catch(() => { /* FTS is already committed. */ });
      return toAsset(pullRow(sourceSeq));
    },
    readable(sha, assetScope, viewerScope) {
      const row = rowBySha(sha, assetScope);
      return !!row && isScopeReadable(row, viewerScope);
    },
    proactiveMemeEnabled: options.proactiveMemeEnabled !== false,
    autoIntakeMemes,
    async put(input: MediaPutInput): Promise<MediaAsset> {
      if (input.data.byteLength === 0) throw new Error('media payload must not be empty');
      if (input.data.byteLength > maxBlobBytes) throw new Error('media payload exceeds maxBlobBytes');
      const role = String(input.role ?? 'ephemeral');
      if (role !== 'ephemeral' && role !== 'meme' && role !== 'pinned' && role !== 'file') {
        throw new Error(`invalid media role: ${role}`);
      }
      if (role === 'meme' && !collectMemes) throw new Error('表情收藏已关闭');
      const target = parseScopeKey(input.scopeKey);
      if (String(input.scopeKey) === 'global' ? input.visibility !== 'public'
        : !target || input.visibility !== (target.chatType === 'group' ? 'group_shared' : 'private')) {
        throw new Error('媒体范围和可见性不匹配');
      }
      if (role === 'file' && input.data.byteLength > MAX_INBOUND_FILE_BYTES) {
        throw new Error('入站文件超过 20MB 上限');
      }
      const digest = sha256(input.data);
      const existing = rowBySha(digest, String(input.scopeKey));
      if (existing?.scope_key === 'global' && shares.isCopy(existing.seq)) throw new SharedCopyConflict(SharedCopyConflict.duplicate);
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
        const clause = privacy.clause(input.viewer, undefined, { visibilityOnly: true });
        const rows = db
          .prepare(
            `SELECT * FROM media_assets
             WHERE sha256 = ? AND role = 'file' AND ${clause.sql}
             ORDER BY (scope_key = ?) DESC, seq ASC`,
          )
          .all(assetId, ...clause.params, input.viewer.scopeKey) as MediaRow[];
        const row = rows.find(candidate => !held(candidate, {
          requireSource: true,
          currentInputs: candidate.scope_key === input.viewer.scopeKey ? input.currentInputs : undefined,
        }));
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
      const { signal } = input;
      signal?.throwIfAborted();
      const requestedScope = input.scopeKey;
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
      if (!scopeKey && (input.atomId || typeof input.atomSeq === 'number')) throw new Error('media enrichment atom scope unavailable');
      const row = rowBySha(input.sha256, scopeKey);
      if (!row) throw new Error(`media not found: ${input.sha256}`);
      if (shares.isCopy(row.seq)) throw new SharedCopyConflict();
      const checkSource = (current: MediaRow) => {
        const hold = held(current);
        if (hold) throw Object.assign(new Error('素材来源暂不可用'), { code: hold === 'rejected' ? 'CONTENT_FILTER' : 'MEDIA_HELD' });
      };
      checkSource(row);
      const cached =
        input.force !== true &&
        (input.kind === 'vision'
          ? Boolean(row.caption || row.ocr_text || row.enriched_text)
          : Boolean(row.transcript || row.enriched_text));
      if (cached) {
        if (input.backfillAtoms !== false) backfillAtoms(row, { atomId: input.atomId, atomSeq: input.atomSeq });
        return { asset: toAsset(pullRow(row.seq)), cached: true, tokens: 0 };
      }

      const enricher = input.kind === 'vision' ? enrichers.vision : enrichers.asr;
      if (!enricher) throw new Error(`no ${input.kind} enricher configured`);
      const data = fs.readFileSync(blobPath(row.sha256, row.ext));
      let result: MediaVisionResult | MediaAsrResult;
      try {
        result = await raceWithSignal<MediaVisionResult | MediaAsrResult>(enricher({ asset: toAsset(row), data, signal }), signal);
      } catch (error) {
        // Close the gap until the turn commits, including non-persisted turns.
        const stage = mediaFilterStage(error);
        if (input.backfillAtoms === false && stage && stage !== 'output') {
          refusals.get(row.scope_key)?.hashes.add(row.sha256);
        }
        throw error;
      }
      signal?.throwIfAborted();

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
      db.transaction(() => {
        const current = pullRow(row.seq);
        checkSource(current);
        if (current.review_status !== row.review_status || current.role !== row.role || current.scope_key !== row.scope_key
          || current.caption !== row.caption || current.mood_tags !== row.mood_tags || current.ocr_text !== row.ocr_text) {
          throw new Error('打标期间素材已变化，请刷新后重试');
        }
        shares.beforeEdit(row.seq);
        db.prepare(
          `UPDATE media_assets SET caption = ?, ocr_text = ?, mood_tags = ?, transcript = ?,
           enriched_text = ?, last_access_at = ?,
           is_meme = ?, meme_confidence = ?
         WHERE seq = ?`,
        ).run(caption ?? null, ocrText ?? null, JSON.stringify(moodTags), transcript ?? null, enrichedText ?? null, at,
          'isMeme' in verdict ? (verdict.isMeme ? 1 : 0) : input.kind === 'vision' ? null : row.is_meme,
          'memeConfidence' in verdict ? verdict.memeConfidence : input.kind === 'vision' ? null : row.meme_confidence, row.seq);
        const fresh = pullRow(row.seq);
        indexMedia(fresh);
        if (input.kind === 'vision') applyMemeIntake(fresh, row.role === 'meme' && row.review_status === 'pending'
          && !!row.source_atom_id && row.is_animated_meme === 1 && !row.enriched_text && !input.force);
      }).immediate();
      if (input.backfillAtoms !== false) backfillAtoms(pullRow(row.seq), { atomId: input.atomId, atomSeq: input.atomSeq });
      await writeVector(pullRow(row.seq), signal);
      const enriched = pullRow(row.seq);
      checkSource(enriched);
      return { asset: toAsset(enriched), cached: false, tokens: 0 };
    },

    search(query: MediaSearchQuery): MediaAsset[] {
      if (!validSearch(query)) return [];
      const limit = Math.max(1, Math.floor(query.limit ?? 20));
      return searchRows({
        text: query.text,
        moodTags: query.moodTags,
        embedding: query.embedding ?? null,
        limit: Math.max(limit * 4, 40),
      })
        .filter((row) => isScopeReadable(row, query.scopeKey))
        .slice(0, limit)
        .map(toAsset);
    },

    embedQueryText,

    async searchHybrid(query: MediaSearchQuery): Promise<MediaAsset[]> {
      if (!validSearch(query)) return [];
      const embedding = query.embedding ?? (await embedQueryText(query.text));
      return vault.search(embedding ? { ...query, embedding } : query);
    },

    searchMemes(query: MediaMemeQuery): MediaAsset[] {
      if (!validMediaViewer(query.viewer) || query.scopeKey !== query.viewer.scopeKey) return [];
      const limit = Math.max(1, Math.floor(query.limit ?? 20));
      // 多取一些候选再按作用域筛，避免上限被其它群的表情包占满后一条都不剩。
      return uniqueMemes(searchRows({
        text: memeSearchText(query),
        moodTags: query.moodTags,
        embedding: null,
        limit: Math.max(limit * 4, 40),
      }), query.scopeKey)
        .slice(0, limit)
        .map(toAsset);
    },

    async searchMemesHybrid(query: MediaMemeQuery): Promise<MediaAsset[]> {
      if (!validMediaViewer(query.viewer) || query.scopeKey !== query.viewer.scopeKey) return [];
      const limit = Math.max(1, Math.floor(query.limit ?? 20));
      const text = memeSearchText(query);
      const embedding = await embedQueryText(text);
      return uniqueMemes(searchRows({
        text,
        moodTags: query.moodTags,
        embedding,
        limit: Math.max(limit * 4, 40),
      }), query.scopeKey)
        .slice(0, limit)
        .map(toAsset);
    },

    memeDigest(query: { scopeKey: ScopeKey; viewer: PrivacyViewer }): MediaMemeDigest {
      if (!validMediaViewer(query.viewer) || query.scopeKey !== query.viewer.scopeKey) return { total: 0, topTags: [] };
      const scopeKey = String(query.scopeKey);
      const rows = db
        .prepare("SELECT * FROM media_assets WHERE role = 'meme' AND review_status = 'approved' AND scope_key IN (?, 'global')")
        .all(scopeKey) as MediaRow[];
      const readable = uniqueMemes(rows, scopeKey);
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
      if (needsReview && !collectMemes) throw new Error('表情收藏已关闭');
      if (shares.isCopy(row.seq)) throw new SharedCopyConflict();
      if (role !== row.role) db.transaction(() => {
        shares.beforeEdit(row.seq);
        db.prepare('UPDATE media_assets SET role=?,review_status=? WHERE seq=?').run(role, needsReview ? 'pending' : row.review_status, row.seq);
      }).immediate();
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
      if (shares.isCopy(row.seq)) throw new SharedCopyConflict();
      if (decision !== row.review_status) db.transaction(() => {
        shares.beforeEdit(row.seq);
        db.prepare('UPDATE media_assets SET review_status = ? WHERE seq = ?').run(decision, row.seq);
      }).immediate();
      return toAsset(pullRow(row.seq));
    },

    canSendAsMeme(sha256: string, viewer, assetScope?: string): boolean {
      if (!validMediaViewer(viewer)) return false;
      const rows = db
        .prepare('SELECT * FROM media_assets WHERE sha256 = ?')
        .all(sha256) as MediaRow[];
      return rows.some((row) => (assetScope === undefined || assetScope === row.scope_key) && memeSendable(row, String(viewer?.scopeKey ?? '')));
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
      if ('scopeKey' in patch || 'visibility' in patch) throw new Error('不能通过修改素材更改共享范围');
      if (shares.isCopy(row.seq)) throw new SharedCopyConflict();
      if (sets.length === 0) return toAsset(row);
      db.transaction(() => {
        shares.beforeEdit(row.seq);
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
          shares.beforePrune(row.seq);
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
        if (shares.isCopy(row.seq)) {
          if (sha256s && String(scopeKey) === 'global') throw new Error('共享副本不可导出，请在原会话核对');
          continue;
        }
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

    async importBundle(bundle: Uint8Array, consent?: { confirmPublic?: boolean }): Promise<ScopedImportResult> {
      if (importing) {
        throw Object.assign(new Error(IMPORT_BUSY_MESSAGE), { code: 'MEDIA_IMPORT_BUSY' });
      }
      importing = true;
      try {
        // 让出一次微任务：并发调用的第二方在本轮同步代码结束前就能看到锁并按 BUSY 拒绝。
        await Promise.resolve();

        const insertedSeqs: number[] = [];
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
        const expectedBytes = new Map<string, number>();
        // 超限不整包抛错：filter 返回 false 时 fflate 直接跳过该条目（不会解压它），
        // 逐条记入 rejectedDetails。清单不计入条目数，自身另有 1MB 上限。
        const files = unzipSync(bundle, {
          filter: (info) => {
            const isManifest = info.name === MEDIA_BUNDLE_MANIFEST;
            if (info.compression === 0 && info.size !== info.originalSize) {
              reject(info.name, '未压缩条目的大小不一致');
              return false;
            }
            if (expectedBytes.has(info.name)) {
              reject(info.name, '条目重复');
              return false;
            }
            const size = Math.max(info.size, info.originalSize);
            if (isManifest) {
              if (size > MAX_MANIFEST_BYTES) {
                reject(info.name, `解压后总字节超过 ${formatByteLimit(MAX_MANIFEST_BYTES)} 上限`);
                return false;
              }
              uncompressedBytes += size;
              expectedBytes.set(info.name, info.originalSize);
              return true;
            }
            if (entryCount + 1 > maxBundleEntries) {
              reject(info.name, `条目数超过 ${maxBundleEntries} 上限`);
              return false;
            }
            if (uncompressedBytes + size > maxBundleBytes) {
              reject(info.name, `解压后总字节超过 ${formatByteLimit(maxBundleBytes)} 上限`);
              return false;
            }
            if (size > maxBlobBytes) {
              reject(info.name, `单个媒体超过 ${formatByteLimit(maxBlobBytes)} 上限`);
              return false;
            }
            entryCount += 1;
            uncompressedBytes += size;
            expectedBytes.set(info.name, info.originalSize);
            return true;
          },
        });

        for (const [name, bytes] of Object.entries(files)) {
          if (bytes.byteLength === 0 || bytes.byteLength !== expectedBytes.get(name)) {
            reject(name, '解压后条目为空或大小不一致');
          }
        }
        const manifestBytes = rejectedNames.has(MEDIA_BUNDLE_MANIFEST) ? undefined : files[MEDIA_BUNDLE_MANIFEST];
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
          const scopeKey: unknown = asset.scopeKey;
          const scope = parseScopeKey(scopeKey);
          if (!scope && scopeKey !== 'global') {
            reject(rawSha, 'scopeKey 非法');
            continue;
          }
          const importedVisibility = asset.visibility;
          if (!(scopeKey === 'global' ? importedVisibility === 'public'
            : scope?.chatType === 'group' ? importedVisibility === 'group_shared'
              : importedVisibility === 'private')) {
            reject(rawSha, 'visibility 与 scopeKey 不匹配');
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
          if (rejectedNames.has(filePath)) continue;
          if (!bytes) {
            reject(filePath, '缺少文件');
            continue;
          }
          if (sha256(bytes) !== rawSha) {
            reject(filePath, 'sha 不匹配');
            continue;
          }
          const importedRoleRaw = String(asset.role);
          const importedRole = importedRoleRaw === 'meme' || importedRoleRaw === 'pinned' || importedRoleRaw === 'file'
            ? importedRoleRaw
            : 'ephemeral';
          if (importedRole === 'meme' && !collectMemes) {
            reject(filePath, '表情收藏已关闭');
            continue;
          }
          const declaredKind = asset.kind === 'image' || asset.kind === 'audio' || asset.kind === 'video' || asset.kind === 'file'
            ? asset.kind
            : kindFor(ext, declaredMime);
          const blobLimit = declaredKind === 'file' || importedRole === 'file'
            ? Math.min(maxBlobBytes, MAX_INBOUND_FILE_BYTES)
            : maxBlobBytes;
          if (bytes.byteLength > blobLimit) {
            reject(filePath, `单个媒体超过 ${formatByteLimit(blobLimit)} 上限`);
            continue;
          }
          if (!matchesBundleFormat(bytes, ext, declaredMime, declaredKind)) {
            reject(filePath, '文件内容与声明的格式不匹配');
            continue;
          }
          if (scopeKey === 'global' && (consent?.confirmPublic !== true || asset.sourceAtomId)) {
            // Reject the public entry, not the blob used by other scopes.
            reject(rawSha, '需单独确认公共库导入，带会话来源的素材不能直接公开');
            continue;
          }
          const existing = rowBySha(rawSha, String(asset.scopeKey));
          if (existing) {
            if (existing.scope_key === 'global' && shares.isCopy(existing.seq)) reject(rawSha, SharedCopyConflict.duplicate);
            else skipped += 1;
            continue;
          }
          writeBlob(rawSha, ext, bytes);
          // 导入的 meme 必须重新审核，其余角色按 put() 的默认状态写入。
          const inserted = insertRow({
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
          insertedSeqs.push(inserted);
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
        return { imported, skipped, rejected, rejectedDetails, insertedSeqs };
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
