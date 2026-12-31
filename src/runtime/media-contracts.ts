import type { Database } from 'better-sqlite3';
import type { PrivacyViewer, PrivacyWall, ScopeKey, Visibility } from '../ledger/contracts.ts';

// ---------- 多模态资产库（M2 实现） ----------

export type MediaRole = 'ephemeral' | 'meme' | 'pinned' | 'file';
export type MediaReviewStatus = 'pending' | 'approved' | 'rejected';
export type MediaKind = 'image' | 'audio' | 'video' | 'file';

export interface MediaAsset {
  sha256: string;
  ext: string;
  mime: string;
  kind: MediaKind;
  bytes: number;
  role: MediaRole;
  /** 首次入库时的作用域；`ephemeral` 媒体严格绑定它。 */
  scopeKey: ScopeKey;
  visibility: Visibility;
  reviewStatus: MediaReviewStatus;
  caption?: string;
  ocrText?: string;
  moodTags: string[];
  transcript?: string;
  enrichedText?: string;
  sourceAtomId?: string;
  /** 入站时协议端已声明是（动画）表情包；用于 Vision 未判定时的保守入包依据。 */
  isAnimatedMeme?: boolean;
  /** Vision 判定的表情包结果；`undefined` 表示尚未判定（区别于明确判为 false）。 */
  isMeme?: boolean;
  /** Vision 判定的表情包置信度 0–1。 */
  memeConfidence?: number;
  createdAt: number;
  lastAccessAt?: number;
}

export interface MediaPutInput {
  data: Uint8Array;
  mime?: string;
  ext?: string;
  scopeKey: ScopeKey;
  visibility: Visibility;
  role?: MediaRole;
  caption?: string;
  ocrText?: string;
  moodTags?: readonly string[];
  transcript?: string;
  enrichedText?: string;
  sourceAtomId?: string;
  /** 协议端透传的表情包线索（QQ `sub_type=1` / `[动画表情]` / `mface`）。 */
  isAnimatedMeme?: boolean;
  /** 上传/导入方显式声明已审核通过（仅 `role='meme'` 的管理员直传使用）。 */
  reviewApproved?: boolean;
  now?: number;
}

export interface MediaSearchQuery {
  text?: string;
  moodTags?: readonly string[];
  /** 查询向量；缺省走纯 fts_media 检索。 */
  embedding?: Float32Array;
  scopeKey: ScopeKey;
  visibility: Visibility;
  viewer: PrivacyViewer;
  limit?: number;
}

export interface MediaMemeQuery {
  /** 语义/画面描述（可选）：与 `moodTags` 一起参与混合检索。 */
  text?: string;
  /** 情绪/场景关键词：作为软加分，不再要求全部命中。 */
  moodTags?: readonly string[];
  scopeKey: ScopeKey;
  viewer: PrivacyViewer;
  limit?: number;
  /** 最低相关度门槛（0–1）；低于它的候选一律丢弃，绝不"兜底发一张最新图"。 */
  minScore?: number;
}

/** `send_meme` 提示用的轻量可用表情包摘要（不含资产明细）。 */
export interface MediaMemeDigest {
  total: number;
  /** 出现次数最多的标签（已按频次降序）。 */
  topTags: readonly string[];
}

export interface MediaEnrichOptions {
  sha256: string;
  kind: 'vision' | 'asr';
  scopeKey?: string;
  signal?: AbortSignal;
  /** Inbound callers defer atom writes until SafetyGate has inspected the result. */
  backfillAtoms?: boolean;
  /** true 时忽略缓存强制重新富化（默认 false，同 sha256 0-token 复用）。 */
  force?: boolean;
  /** 缓存命中时仍需回填的目标原子（可与 sha 无关，例如转发的同一张图）。 */
  atomId?: string;
  atomSeq?: number;
}

export interface MediaEnricherInput {
  asset: MediaAsset;
  data: Uint8Array;
  signal?: AbortSignal;
}

export interface MediaVisionResult {
  caption: string;
  moodTags?: readonly string[];
  ocrText?: string;
  enrichedText?: string;
  /** Vision 是否判定为表情包/梗图/配字反应图（缺省视为"未判定"，不等于 false）。 */
  isMeme?: boolean;
  /** 表情包判定置信度 0–1；缺省视为未判定。 */
  memeConfidence?: number;
}

export interface MediaAsrResult {
  transcript: string;
  enrichedText?: string;
}

export interface MediaEnrichers {
  vision?: (input: MediaEnricherInput) => Promise<MediaVisionResult>;
  asr?: (input: MediaEnricherInput) => Promise<MediaAsrResult>;
}

export interface MediaEnrichOutcome {
  asset: MediaAsset;
  cached: boolean;
  /** 0 表示命中缓存，没有调用模型。 */
  tokens: number;
}

export interface MediaImportResult {
  imported: number;
  skipped: number;
  /** 路径穿越/非法扩展名/sha 不匹配/host-sync 等被拒绝的条目名。 */
  rejected: readonly string[];
  /** 与 `rejected` 一一对应的中文原因（Studio 直接透传给前端展示）。 */
  rejectedDetails?: readonly MediaRejectDetail[];
}

/** 单条导入/批量操作失败明细：条目标识 + 可读中文原因。 */
export interface MediaRejectDetail {
  /** 导入包的条目路径或资产 sha256。 */
  name: string;
  reason: string;
}

/** 手动编辑资产元数据（PATCH /api/media/assets/:sha256）。 */
export interface MediaAssetPatch {
  caption?: string;
  ocrText?: string;
  moodTags?: readonly string[];
  /** 仅在管理员显式晋升公共库时使用；其余场景只允许 `'global'`。 */
  scopeKey?: ScopeKey;
}

/**
 * 清理预演结果：`dryRun` 为 true 时不删任何文件，
 * `count`/`bytes` 是本轮将清理的条数与可释放字节数。
 */
export interface MediaPruneOutcome {
  deleted: number;
  bytes: number;
  dryRun: boolean;
}

/** 资产库聚合摘要（探索/清理前的体积与构成概览）。 */
export interface MediaStats {
  total: number;
  bytes: number;
  memes: number;
  ephemeral: number;
  pinned: number;
  untagged: number;
  pendingReview: number;
  /** 图片分类按作用域统计，不受当前页、关键词或审核筛选影响。 */
  uncategorized: number;
  tagCount: number;
  tags: Array<{ tag: string; count: number; coverSha: string; scopeKey: string }>;
}

export type MediaSort = 'created_desc' | 'last_access_desc' | 'bytes_desc';

export interface MediaListQuery {
  /** 空串表示不过滤（`global` / `all` 由 API 层展开）。 */
  scopeKey?: string;
  role?: MediaRole;
  reviewStatus?: MediaReviewStatus;
  q?: string;
  untagged?: boolean;
  tag?: string;
  uncategorized?: boolean;
  sort?: MediaSort;
  limit?: number;
  offset?: number;
}

export interface MediaListResult {
  assets: MediaAsset[];
  total: number;
  /** 全量（同一筛选条件）聚合摘要；分页不影响它。 */
  stats: MediaStats;
}

export type MediaBatchAction = 'approve' | 'reject' | 'set_role' | 'enrich' | 'add_tag' | 'remove_tag';

export interface MediaBatchOutcome {
  ok: number;
  failed: number;
  errors: readonly MediaRejectDetail[];
}

/** 导出包内的单条资产元数据；文件固定放在 `blobs/<2hex>/<sha>.<ext>`。 */
export interface MediaBundleAsset {
  sha256: string;
  ext: string;
  mime: string;
  kind: MediaKind;
  bytes: number;
  role: MediaRole;
  scopeKey: ScopeKey;
  visibility: Visibility;
  reviewStatus: MediaReviewStatus;
  caption?: string;
  ocrText?: string;
  moodTags: readonly string[];
  transcript?: string;
  enrichedText?: string;
  sourceAtomId?: string;
  createdAt: number;
  lastAccessAt?: number;
}

export interface MediaBundleManifest {
  version: 1;
  assets: readonly MediaBundleAsset[];
}

/** 导出包固定清单文件名；不接受 host-sync / host-cloud 等外来自定义清单。 */
export const MEDIA_BUNDLE_MANIFEST = 'manifest.json';

/** `vec_media` 与热/冷原子向量表同规则：DDL 必须在事务外，扩展不可用时降级纯 FTS。 */
export interface MediaVectorIndexOptions {
  db: Database;
  dimension: number;
  vecAvailable?: boolean;
  loadExtension?: (db: Database) => void;
}

export interface MediaVectorStatus {
  available: boolean;
  table: string;
  dimension: number;
  created: boolean;
  rebuilt: boolean;
  reason?: string;
}

export interface MediaEmbedDocumentInput {
  text: string;
  kind: MediaKind;
  mime: string;
  sha256: string;
  /** 本地资产路径（图片配合视觉向量模型可走图文混合嵌入）。 */
  blobPath: string;
}

export interface MediaVaultOptions {
  db: Database;
  dataDir: string;
  privacy?: PrivacyWall;
  now?: () => number;
  enrichers?: MediaEnrichers;
  /** `vec_media` 维度；缺省 1024。 */
  dimension?: number;
  vecAvailable?: boolean;
  loadExtension?: (db: Database) => void;
  /**
   * 文本嵌入器：用于 `vec_media` 写入与 KNN 召回。
   * 缺省或返回 null 时无缝降级为纯 FTS5（绝不抛错阻断主链）。
   */
  embedder?: (text: string) => Promise<Float32Array | null>;
  /**
   * 文档侧多模态嵌入器（优先于 `embedder` 用于写入 `vec_media`）：
   * 配置 EmbeddingGemma 2 等图文同空间模型时，可将图片路径与配文联合编码入库；
   * 未提供或返回 null 时自动回退 `embedder(text)` 或纯 FTS5。
   */
  documentEmbedder?: (input: MediaEmbedDocumentInput) => Promise<Float32Array | null>;
  /** 嵌入维度；缺省与 `dimension` 一致。 */
  embedDim?: number;
  /** 不允许收藏时，显式写入、导入、改角色和自动入库均不得新增表情。 */
  memeCollectionEnabled?: boolean;
  /** 全局主动表情许可；会话仍须单独允许。 */
  proactiveMemeEnabled?: boolean;
  /** 允许富化回写会话 FTS；与媒体库自身索引无关。 */
  indexConversation?: boolean;
  /** 入站图片经 Vision 确认后自动转 `role='meme'`（默认 true）。 */
  autoIntakeMemes?: boolean;
  /** 高置信表情包自动审核通过（默认 true）；关闭后一律落 `pending`。 */
  autoApproveMemes?: boolean;
  /**
   * 群聊来源的表情包自动晋升 `scope_key='global'` 公共库（默认 true）。
   * 私聊（`:private:`）来源**永不**自动晋升——严守私聊不外泄。
   */
  autoPromoteGroupMemesToGlobal?: boolean;
  maxBlobBytes?: number;
  /** 导入包最多条目数（默认 500；2GB 容器下的防压缩炸弹上限）。 */
  maxBundleEntries?: number;
  /** 导入包解压后总字节上限（默认 64MB；与 2GB 容器内存预算对齐）。 */
  maxBundleUncompressedBytes?: number;
}

/**
 * 内容寻址资产库：`data/media/blobs/<2hex>/<sha256>.<ext>` + 单表 media_assets。
 * 普通聊天媒体（ephemeral）严禁跨群当表情包发出；meme/pinned 永久免 GC。
 */
export interface MediaVault {
  readonly proactiveMemeEnabled?: boolean;
  /** Whether a protocol hint may turn an incoming image into a collection candidate. */
  readonly autoIntakeMemes?: boolean;
  put(input: MediaPutInput): Promise<MediaAsset>;
  get(sha256: string): MediaAsset | undefined;
  blobPath(sha256: string, ext: string): string;
  readBlob(asset: MediaAsset): Promise<Uint8Array>;
  /**
   * 运行期注册/覆盖富化器（内核在 llm 就绪后注册 vision/asr）。
   * 返回注销函数；注销时仅当仍是本次注册的实现才移除。
   */
  registerEnricher(
    kind: 'vision',
    enricher: (input: MediaEnricherInput) => Promise<MediaVisionResult>,
  ): () => void;
  registerEnricher(
    kind: 'asr',
    enricher: (input: MediaEnricherInput) => Promise<MediaAsrResult>,
  ): () => void;
  /** 一次富化全局复用：同 sha256 后续命中直接返回缓存结果（0 token）。 */
  enrich(input: MediaEnrichOptions): Promise<MediaEnrichOutcome>;
  /** 为存量未向量化图片按当前 vision/text 嵌入器补建 vec_media 行（分批调用）。 */
  backfillEmbeddings(input?: { limit?: number }): Promise<{
    scanned: number;
    embedded: number;
    skipped: number;
  }>;
  search(query: MediaSearchQuery): MediaAsset[];
  /**
   * 混合语义检索：注入 `embedder` 时把查询词编码后与 FTS5 做 RRF 融合。
   * 无嵌入能力时与 `search` 完全等价（纯 FTS5），不会抛错。
   */
  searchHybrid(query: MediaSearchQuery): Promise<MediaAsset[]>;
  /**
   * `send_meme` 的检索入口：只返回 `role='meme' AND review_status='approved'`，
   * 且仅限全局库（`scope_key='global'` / `visibility='public'`）或调用方自己的作用域。
   */
  searchMemes(query: MediaMemeQuery): MediaAsset[];
  /** `searchMemes` 的混合语义版本；`send_meme` 走这条以提升"语义贴题"命中率。 */
  searchMemesHybrid(query: MediaMemeQuery): Promise<MediaAsset[]>;
  /**
   * 当前作用域 + `global` 可见的已审核表情包摘要（`send_meme` 提示用）。
   * 只返回计数与 Top 标签，绝不下发资产明细或其它群的内容。
   */
  memeDigest(query: { scopeKey: ScopeKey; viewer: PrivacyViewer }): MediaMemeDigest;
  /** 提升为 `meme` 时会把审核态复位为 `pending`，必须重新审核才能下发。 */
  setRole(sha256: string, role: MediaRole): MediaAsset;
  review(
    sha256: string,
    decision: Exclude<MediaReviewStatus, 'pending'>,
    reviewerId?: string,
  ): MediaAsset;
  /** 与 `searchMemes` 同口径：meme + approved，且仅全局库或调用方自己的作用域。 */
  canSendAsMeme(sha256: string, viewer: PrivacyViewer): boolean;
  /** 手动编辑描述/OCR/情绪标签（同事务重建 fts_media 行）。 */
  update(sha256: string, patch: MediaAssetPatch): MediaAsset;
  /** 记录一次使用（预览/发送/批量处理）：仅在有 `last_access_at` 语义时刷新。 */
  touch(sha256: string, at?: number): void;
  /**
   * 只清理超期冷 ephemeral；meme/pinned 永不清理。
   * `dryRun: true` 只统计条数与字节数，不删除任何文件。
   */
  prune(options?: { now?: number; ephemeralMaxAgeMs?: number; dryRun?: boolean }): Promise<MediaPruneOutcome>;
  /** 导出 zip；传 `scopeKey` 时只导出该作用域，未传则导出全库（调用方必须自行确认权限）。 */
  exportBundle(
    sha256s?: readonly string[],
    options?: { scopeKey?: ScopeKey },
  ): Promise<Uint8Array>;
  importBundle(bundle: Uint8Array): Promise<MediaImportResult>;
}

/** 媒体向量表名（rowid = media_assets.rowid）。 */
export const MEDIA_VEC_TABLE = 'vec_media';
/** 媒体全文索引表名（rowid = media_assets.rowid）。 */
export const MEDIA_FTS_TABLE = 'fts_media';
