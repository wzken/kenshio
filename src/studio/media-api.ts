import { error, hasInvalidPathEncoding, matchPath } from './routes.ts';
import type {
  MediaAsset,
  MediaAssetPatch,
  MediaBatchAction,
  MediaBatchOutcome,
  MediaKind,
  MediaRejectDetail,
  MediaReviewStatus,
  MediaRole,
  MediaStats,
  ScopeKey,
  Visibility,
} from '../contracts.ts';
import { parseScopeKey, SAFE_SCOPE_KEY_RE } from '../ledger/privacy.ts';
import { detectMediaFormat } from '../runtime/media-ingest.ts';
import { SharedCopyConflict } from '../runtime/meme-sharing.ts';
import type { ScopedMediaVault } from '../runtime/media-vault.ts';
import type { MediaApiOptions, StudioApi, StudioApiRequest, StudioApiResponse, StudioRouteSpec } from './types.ts';

/** `/api/media/*` 路由表（全部挂主会话鉴权与同源 CSRF，由 check-api-wiring 保证 zombie === 0）。 */
export const MEDIA_ROUTES: readonly StudioRouteSpec[] = Object.freeze([
  { method: 'GET', path: '/api/media/assets', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/media/blobs/:sha256', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/media/assets/:sha256/role', auth: 'session', csrf: 'same-origin' },
  { method: 'POST', path: '/api/media/assets/:sha256/review', auth: 'session', csrf: 'same-origin' },
  { method: 'POST', path: '/api/media/prune', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/media/export', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/media/import', auth: 'session', csrf: 'same-origin', bodyLimit: 64 * 1024 * 1024, streamUpload: true },
  { method: 'POST', path: '/api/media/upload', auth: 'session', csrf: 'same-origin', bodyLimit: 20 * 1024 * 1024, streamUpload: true },
  { method: 'PATCH', path: '/api/media/assets/:sha256', auth: 'session', csrf: 'same-origin' },
  { method: 'POST', path: '/api/media/batch', auth: 'session', csrf: 'same-origin' },
  { method: 'POST', path: '/api/media/backfill-embeddings', auth: 'session', csrf: 'same-origin' },
] satisfies StudioRouteSpec[]);

const SHA_RE = /^[a-f0-9]{64}$/i;
const ROLES = new Set<MediaRole>(['ephemeral', 'meme', 'pinned']);
const REVIEW = new Set<Exclude<MediaReviewStatus, 'pending'>>(['approved', 'rejected']);
const VISIBILITIES = new Set<Visibility>(['public', 'group_shared', 'private']);
const BATCH_ACTIONS = new Set<MediaBatchAction>(['approve', 'reject', 'set_role', 'enrich', 'add_tag', 'remove_tag']);
const MAX_UPLOAD = 64 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_AUDIO_BYTES = 15 * 1024 * 1024;
const MAX_BATCH = 100;
/** 富化要过模型，单批最多 20 条；超过直接 400，避免半批成功半批排队的含糊语义。 */
const MAX_ENRICH_BATCH = 20;
const ENRICH_CONCURRENCY = 2;
const MAX_CAPTION_CHARS = 2000;
const MAX_OCR_CHARS = 4000;
const MAX_MOOD_TAGS = 12;
const MAX_MOOD_TAG_CHARS = 32;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PRUNE_AGE_MS = 30 * DAY_MS;
const MAX_PRUNE_AGE_MS = 365 * DAY_MS;
const DEFAULT_LIST_LIMIT = 60;
const MAX_LIST_LIMIT = 200;

/** assets 列表显式列（避免 `SELECT *` 把未来新增列直接透给前端）。 */
const ASSET_COLUMNS = `sha256, ext, mime, kind, bytes, role, scope_key, visibility, review_status,
  caption, ocr_text, mood_tags, transcript, enriched_text, source_atom_id,
  is_animated_meme, is_meme, meme_confidence, created_at, last_access_at`;

/** 未打标：既没有描述也没有情绪标签（Bento 概览与筛选共用同一表达式）。 */
const UNTAGGED_SQL = `(caption IS NULL OR caption = '') AND (mood_tags IS NULL OR mood_tags = '[]' OR mood_tags = '')`;
const UNCATEGORIZED_SQL = `kind = 'image' AND json_array_length(mood_tags) = 0`;

const STATS_SQL = `SELECT
    COUNT(*) AS total,
    COALESCE(SUM(bytes), 0) AS bytes,
    COALESCE(SUM(role = 'meme'), 0) AS memes,
    COALESCE(SUM(role = 'ephemeral'), 0) AS ephemeral,
    COALESCE(SUM(role = 'pinned'), 0) AS pinned,
    COALESCE(SUM(CASE WHEN ${UNTAGGED_SQL} THEN 1 ELSE 0 END), 0) AS untagged,
    COALESCE(SUM(CASE WHEN ${UNCATEGORIZED_SQL} THEN 1 ELSE 0 END), 0) AS uncategorized,
    COALESCE(SUM(review_status = 'pending'), 0) AS pendingReview
  FROM media_assets`;

interface ScopeReadFilter {
  /** SQL 双条件：`scope_key = ?` 且 `visibility` 与作用域类型自洽。 */
  sql: string;
  binds: string[];
  /** JS 口径（与 SQL 逐字一致）：混合检索的命中在返回前按它再过滤一次。 */
  matches(asset: Pick<MediaAsset, 'scopeKey' | 'visibility'>): boolean;
}

/**
 * 具体作用域的"可读"双条件（v2.1.10）。
 *
 * 此前同一请求里并存两套口径：主 SQL 只按 `scope_key = ?`，混合检索按
 * `MediaVault.isScopeReadable`（global/public/任意同作用域），`LIKE` 兜底完全
 * 不过滤——于是带 `q` 的群视图会把 `qq:private:*` 私聊图片的 caption/OCR 混进结果。
 *
 * 现在列表 / FTS+向量混合检索 / `LIKE` 兜底 / 统计吃**同一段**双条件：
 * 群、私聊和公共库分别只接受 group_shared、private、public。
 *
 * 注意：这里刻意不把"其它作用域的 global/public 资产"并进本作用域视图
 * （那是「公共表情库」单独模式的职责），跨作用域可读性由 `isScopeReadable`
 * 在发送/召回侧负责。
 */
function scopedReadFilter(scopeKey: string): ScopeReadFilter | undefined {
  if (!scopeKey || scopeKey === 'all') return undefined;
  const scope = parseScopeKey(scopeKey);
  if (!scope && scopeKey !== 'global') return { sql: '1 = 0', binds: [], matches: () => false };
  const visibility = !scope ? 'public' : scope.chatType === 'private' ? 'private' : 'group_shared';
  return {
    sql: '(scope_key = ? AND visibility = ?)',
    binds: [scopeKey, visibility],
    matches: (asset) => String(asset.scopeKey) === scopeKey && visibility === asset.visibility,
  };
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const validTag = (tag: string) => tag.length > 0 && tag.length <= MAX_MOOD_TAG_CHARS && !/[\u0000-\u001f\u007f]/.test(tag);

function changeTag(media: ScopedMediaVault, sha: string, scopeKey: string, tag: string, add: boolean): MediaAsset {
  const asset = media.get(sha, scopeKey);
  if (!asset || asset.kind !== 'image' || !scopedReadFilter(scopeKey)?.matches(asset)) {
    throw new Error('当前范围没有该图片');
  }
  if (scopeKey === 'global' && media.sharing(sha, scopeKey)?.state === 'shared') throw new SharedCopyConflict();
  const tags = asset.moodTags;
  if (tags.includes(tag) === add) return asset;
  const moodTags = add ? [...tags, tag] : tags.filter(t => t !== tag);
  if (moodTags.length > MAX_MOOD_TAGS) throw new RangeError(`每张图片最多 ${MAX_MOOD_TAGS} 个分类`);
  return media.update(sha, { moodTags }, scopeKey);
}

function queryInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function sortClause(raw: string): string {
  if (raw === 'last_access_desc') return 'COALESCE(last_access_at, created_at) DESC, seq DESC';
  if (raw === 'bytes_desc') return 'bytes DESC, seq DESC';
  return 'created_at DESC, seq DESC';
}

function assetFromRow(row: Record<string, unknown>): MediaAsset {
  return {
    sha256: String(row.sha256),
    ext: String(row.ext),
    mime: String(row.mime),
    kind: String(row.kind) as MediaKind,
    bytes: Number(row.bytes),
    role: String(row.role) as MediaRole,
    scopeKey: String(row.scope_key) as ScopeKey,
    visibility: String(row.visibility) as Visibility,
    reviewStatus: String(row.review_status) as MediaReviewStatus,
    ...(row.caption ? { caption: String(row.caption) } : {}),
    ...(row.ocr_text ? { ocrText: String(row.ocr_text) } : {}),
    moodTags: row.mood_tags ? (JSON.parse(String(row.mood_tags)) as string[]) : [],
    ...(row.transcript ? { transcript: String(row.transcript) } : {}),
    ...(row.enriched_text ? { enrichedText: String(row.enriched_text) } : {}),
    ...(row.source_atom_id ? { sourceAtomId: String(row.source_atom_id) } : {}),
    ...(Number(row.is_animated_meme) === 1 ? { isAnimatedMeme: true } : {}),
    ...(row.is_meme === null || row.is_meme === undefined ? {} : { isMeme: Number(row.is_meme) === 1 }),
    ...(row.meme_confidence === null || row.meme_confidence === undefined
      ? {}
      : { memeConfidence: Number(row.meme_confidence) }),
    createdAt: Number(row.created_at),
    ...(row.last_access_at !== null && row.last_access_at !== undefined
      ? { lastAccessAt: Number(row.last_access_at) }
      : {}),
  };
}

function mediaStats(db: MediaApiOptions['db'], filter?: ScopeReadFilter): MediaStats {
  const where = filter ? `WHERE ${filter.sql}` : '';
  const binds = filter?.binds ?? [];
  const row = db.prepare(`${STATS_SQL} ${where}`).get(...binds) as Record<string, number>;
  // Count each scoped asset once per tag. Join the cover by its unique seq,
  // not just by digest: the same bytes can have different owners and tags.
  const groups = db.prepare<string[], MediaStats['tags'][number] & { total: number }>(`
    WITH categories AS (
      SELECT t.value AS tag, COUNT(DISTINCT m.seq) AS count, MAX(m.seq) AS cover
      FROM media_assets m, json_each(m.mood_tags) t
      WHERE m.kind='image' AND t.type='text' AND t.value<>'' ${filter ? `AND ${filter.sql}` : ''}
      GROUP BY t.value
    )
    SELECT c.tag, c.count, m.sha256 AS coverSha, m.scope_key AS scopeKey, COUNT(*) OVER () AS total
    FROM categories c JOIN media_assets m ON m.seq=c.cover
    ORDER BY c.count DESC, c.tag LIMIT 200`).all(...binds);
  return {
    total: Number(row.total ?? 0),
    bytes: Number(row.bytes ?? 0),
    memes: Number(row.memes ?? 0),
    ephemeral: Number(row.ephemeral ?? 0),
    pinned: Number(row.pinned ?? 0),
    untagged: Number(row.untagged ?? 0),
    pendingReview: Number(row.pendingReview ?? 0),
    uncategorized: row.uncategorized,
    tagCount: groups[0]?.total ?? 0,
    tags: groups.map(({ tag, count, coverSha, scopeKey }) => ({ tag, count, coverSha, scopeKey })),
  };
}

export function createMediaApi(options: MediaApiOptions): StudioApi {
  const { db } = options;
  const now = options.now ?? (() => Date.now());

  function requireMedia(): StudioApiResponse | undefined {
    return options.media ? undefined : error(503, 'media vault unavailable');
  }

  return {
    routes: MEDIA_ROUTES,
    async handle(request: StudioApiRequest): Promise<StudioApiResponse> {
      if (request.path.split('/').includes('..') || request.path.includes('\\') || request.path.includes('%2e')) {
        return error(400, 'invalid media path');
      }
      if (hasInvalidPathEncoding(request.path)) return error(400, 'invalid path encoding');
      const route = MEDIA_ROUTES.find((item) => item.method === request.method && matchPath(item.path, request.path));
      if (!route) {
        const methodMismatch = MEDIA_ROUTES.some((item) => matchPath(item.path, request.path));
        return error(methodMismatch ? 405 : 404, methodMismatch ? 'method not allowed' : 'route not found');
      }
      const params = matchPath(route.path, request.path) ?? {};
      const missing = requireMedia();
      if (missing) return missing;
      const media = options.media! as ScopedMediaVault;
      const describe = (asset: MediaAsset) => asset.kind === 'image'
        ? { ...asset, sharing: media.sharing(asset.sha256, asset.scopeKey) } : asset;

      switch (`${route.method} ${route.path}`) {
        case 'GET /api/media/assets': {
          const scopeKey = text(request.query?.scopeKey);
          // 作用域口径：`global` 是字面作用域，`all`/空表示全库（Studio 已登录会话）。
          // 具体 scopeKey 时统一走 `scope_key + visibility` 双条件，不只看 scope_key。
          if (scopeKey && scopeKey !== 'all' && scopeKey !== 'global' && !SAFE_SCOPE_KEY_RE.test(scopeKey)) {
            return error(400, 'invalid scopeKey');
          }
          const scopeFilter = scopedReadFilter(scopeKey);
          const scopeConditions: string[] = scopeFilter ? [scopeFilter.sql] : [];
          const scopeBinds: string[] = scopeFilter ? [...scopeFilter.binds] : [];
          const conditions = [...scopeConditions];
          const binds = [...scopeBinds];
          const role = text(request.query?.role);
          if (role && ROLES.has(role as MediaRole)) { conditions.push('role = ?'); binds.push(role); }
          const reviewStatus = text(request.query?.reviewStatus);
          if (reviewStatus === 'pending' || reviewStatus === 'approved' || reviewStatus === 'rejected') {
            conditions.push('review_status = ?'); binds.push(reviewStatus);
          }
          const tag = request.query?.tag?.trim();
          const uncategorized = request.query?.uncategorized;
          if (uncategorized !== undefined && uncategorized !== '1' && uncategorized !== '0') return error(400, 'invalid uncategorized');
          if (tag !== undefined) {
            if (!validTag(tag) || uncategorized === '1') return error(400, 'invalid tag');
            conditions.push("kind='image' AND EXISTS (SELECT 1 FROM json_each(mood_tags) t WHERE t.type='text' AND t.value=?)");
            binds.push(tag);
          }
          if (uncategorized === '1') conditions.push(UNCATEGORIZED_SQL);
          const q = text(request.query?.q);
          /**
           * 关键词搜索走后端混合检索（FTS5 bm25 + vec_media KNN + RRF），
           * 并保留 SQL LIKE 作为并集兜底——保证"库里有、只是没向量"的资产也能搜到。
           * 命中集合有界（`MAX_LIST_LIMIT`），因此语义排序与分页在 JS 侧完成。
           */
          let searchRank: Map<string, number> | undefined;
          if (q) {
            const like = `%${q}%`;
            // LIKE 兜底必须与混合检索吃同一段作用域条件，否则"库里有、只是没向量"的
            // 私聊资产会从这条旁路漏进群视图。
            const likeScopeWhere = conditions.length ? `AND ${conditions.join(' AND ')}` : '';
            const likeHits = db
              .prepare(
                `SELECT sha256 FROM media_assets
                 WHERE (caption LIKE ? OR ocr_text LIKE ? OR enriched_text LIKE ?
                    OR transcript LIKE ? OR mood_tags LIKE ?)
                    ${likeScopeWhere}
                 LIMIT ?`,
              )
              .all(
                like,
                like,
                like,
                like,
                like,
                ...binds,
                MAX_LIST_LIMIT,
              ) as Array<{ sha256: string }>;
            let ranked: string[] = [];
            try {
              const searchScopes = scopeFilter
                ? [scopeKey]
                : (
                    db
                      .prepare('SELECT DISTINCT scope_key FROM media_assets ORDER BY scope_key LIMIT 200')
                      .all() as Array<{ scope_key: string }>
                  ).map((row) => row.scope_key);
              const embedding = searchScopes.length > 0 ? await media.embedQueryText(q) : null;
              const batches = searchScopes.flatMap((effectiveScope) => {
                const scope = parseScopeKey(effectiveScope);
                if (!scope && effectiveScope !== 'global') return [];
                return media.search({
                  text: q,
                  ...(embedding ? { embedding } : {}),
                  scopeKey: effectiveScope as ScopeKey,
                  visibility: scope?.chatType === 'private' ? 'private' : scope ? 'group_shared' : 'public',
                  viewer: { scopeKey: effectiveScope as ScopeKey, network: scope?.network ?? 'global', chatType: scope?.chatType ?? 'group' },
                  limit: MAX_LIST_LIMIT,
                });
              });
              // 混合检索内部按 isScopeReadable（含 global/public）取候选；本接口的
              // 作用域视图要求"同作用域 + 可见性自洽"，因此在返回前再按同一段
              // 双条件过滤，保证与 LIKE 兜底/主查询结果集完全一致。
              ranked = [
                ...new Set(
                  batches
                    .filter((asset) => !scopeFilter || scopeFilter.matches(asset))
                    .map((asset) => asset.sha256),
                ),
              ];
            } catch {
              // 嵌入/向量不可用时无缝退回 LIKE 并集。
              ranked = [];
            }
            const union = [...new Set([...ranked, ...likeHits.map((row) => row.sha256)])];
            if (union.length === 0) {
              return { status: 200, body: { assets: [], total: 0, stats: mediaStats(db, scopeFilter) } };
            }
            searchRank = new Map(ranked.map((sha, index) => [sha, index]));
            conditions.push(`sha256 IN (${union.map(() => '?').join(',')})`);
            binds.push(...union);
          }
          if (text(request.query?.untagged) === '1') conditions.push(UNTAGGED_SQL);
          const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

          // 刻意不同口径：total 吃全部筛选条件（与列表一致），stats 只吃 scope，
          // 这样 Bento 概览不会被 role/q/untagged 筛选影响。不要"优化"成同一个 WHERE。
          const limit = queryInt(request.query?.limit, DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT);
          const offset = queryInt(request.query?.offset, 0, 0, 1_000_000);
          let rows: Array<Record<string, unknown>>;
          let total: number;
          if (searchRank) {
            // 语义排名优先：榜单内部按 RRF 顺序，未进榜的 LIKE 命中排在其后。
            const all = db
              .prepare(`SELECT ${ASSET_COLUMNS} FROM media_assets ${where}`)
              .all(...binds) as Array<Record<string, unknown>>;
            const rankOf = (row: Record<string, unknown>): number =>
              searchRank?.get(String(row.sha256)) ?? Number.MAX_SAFE_INTEGER;
            all.sort((a, b) => rankOf(a) - rankOf(b));
            total = all.length;
            rows = all.slice(offset, offset + limit);
          } else {
            total = Number(
              (db.prepare(`SELECT COUNT(*) AS c FROM media_assets ${where}`).get(...binds) as { c: number }).c,
            );
            rows = db
              .prepare(
                `SELECT ${ASSET_COLUMNS} FROM media_assets ${where}
                 ORDER BY ${sortClause(text(request.query?.sort))} LIMIT ? OFFSET ?`,
              )
              .all(...binds, limit, offset) as Array<Record<string, unknown>>;
          }
          return { status: 200, body: { assets: rows.map(row => describe(assetFromRow(row))), total, stats: mediaStats(db, scopeFilter) } };
        }
        case 'GET /api/media/blobs/:sha256': {
          const sha = (params.sha256 ?? '').toLowerCase();
          if (!SHA_RE.test(sha)) return error(400, 'sha256 must be 64 hex chars');
          // 传了具体作用域就必须校验可读性：否则 scopeKey 形同虚设，任何会话都能
          // 用 sha256 直接拉走别的群/私聊的原始字节。缺失 scopeKey = 已登录 Studio
          // 全库视图（与 assets/all 同一口径）。
          const blobScope = text(request.query?.scopeKey);
          if (blobScope && blobScope !== 'all') {
            if (blobScope !== 'global' && !SAFE_SCOPE_KEY_RE.test(blobScope)) {
              return error(400, 'invalid scopeKey');
            }
          }
          const asset = blobScope && blobScope !== 'all'
            ? (
                db.prepare('SELECT * FROM media_assets WHERE sha256 = ? ORDER BY seq ASC').all(sha) as Array<
                  Record<string, unknown>
                >
              )
                .map(assetFromRow)
                .find((candidate) => media.readable(sha, candidate.scopeKey, blobScope))
            : media.get(sha);
          if (!asset) return error(404, 'asset not found');
          let bytes: Uint8Array;
          try {
            bytes = await media.readBlob(asset);
          } catch (err) {
            // 元数据在、文件被手工删除/磁盘丢失：明确 404，而不是 500。
            const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
            if (code === 'ENOENT') return error(404, 'asset file missing');
            throw err;
          }
          if (blobScope && blobScope !== 'all' && !media.readable(sha, asset.scopeKey, blobScope)) return error(404, 'asset not found');
          if (text(request.query?.touch) === '1') {
            media.touch(sha, now(), blobScope && blobScope !== 'all' ? asset.scopeKey : undefined);
          }
          return {
            status: 200,
            body: bytes,
            headers: {
              'Content-Type': asset.mime,
              'X-Content-Type-Options': 'nosniff',
              'Content-Security-Policy': 'sandbox',
              'Cache-Control': 'private, no-store',
            },
          };
        }
        case 'POST /api/media/assets/:sha256/role': {
          const sha = (params.sha256 ?? '').toLowerCase();
          if (!SHA_RE.test(sha)) return error(400, 'sha256 must be 64 hex chars');
          const scopeKey = text(request.query?.scopeKey);
          if (!scopeKey) return error(400, 'scopeKey is required');
          if (scopeKey !== 'global' && !SAFE_SCOPE_KEY_RE.test(scopeKey)) {
            return error(400, 'invalid scopeKey');
          }
          const role = text(request.body?.role);
          if (!ROLES.has(role as MediaRole)) return error(400, 'invalid role');
          try {
            return {
              status: 200,
              body: { asset: describe(media.setRole(sha, role as MediaRole, scopeKey)) },
            };
          } catch (err) { return err instanceof SharedCopyConflict ? error(409, err.message) : error(404, 'asset not found'); }
        }
        case 'POST /api/media/assets/:sha256/review': {
          const sha = (params.sha256 ?? '').toLowerCase();
          if (!SHA_RE.test(sha)) return error(400, 'sha256 must be 64 hex chars');
          const scopeKey = text(request.query?.scopeKey);
          if (!scopeKey) return error(400, 'scopeKey is required');
          if (scopeKey !== 'global' && !SAFE_SCOPE_KEY_RE.test(scopeKey)) {
            return error(400, 'invalid scopeKey');
          }
          const decision = text(request.body?.reviewStatus);
          if (!REVIEW.has(decision as 'approved' | 'rejected')) return error(400, 'reviewStatus must be approved/rejected');
          try {
            return {
              status: 200,
              body: {
                asset: describe(media.review(
                  sha,
                  decision as 'approved' | 'rejected',
                  'studio',
                  scopeKey,
                )),
              },
            };
          } catch (err) { return err instanceof SharedCopyConflict ? error(409, err.message) : error(404, 'asset not found'); }
        }
        case 'PATCH /api/media/assets/:sha256': {
          const sha = (params.sha256 ?? '').toLowerCase();
          if (!SHA_RE.test(sha)) return error(400, 'sha256 must be 64 hex chars');
          const scopeKey = text(request.query?.scopeKey);
          if (!scopeKey) return error(400, 'scopeKey is required');
          if (scopeKey !== 'global' && !SAFE_SCOPE_KEY_RE.test(scopeKey)) {
            return error(400, 'invalid scopeKey');
          }
          const body = request.body ?? {};
          if (body.sharing !== undefined) {
            if ((body.sharing !== 'publish' && body.sharing !== 'withdraw') || body.confirm !== true
              || typeof body.shareVersion !== 'string' || !SHA_RE.test(body.shareVersion)
              || Object.keys(body).some(key => !['sharing','shareVersion','confirm'].includes(key))) {
              return error(400, '请单独核对图片、共享范围与许可，再确认操作');
            }
            if (!media.get(sha, scopeKey)) return error(404, '未找到当前范围的图片');
            try {
              const asset = media.changeSharing(sha, scopeKey, body.sharing, body.shareVersion);
              // A public-library request must not receive metadata from the original group.
              if (scopeKey === 'global') return { status: 200, body: { withdrawn: true } };
              return { status: 200, body: { asset: describe(asset) } };
            } catch { return error(409, '共享条件或素材已变化，请刷新后重新核对'); }
          }
          if (Object.keys(body).some(key => !['caption','ocrText','moodTags','reEnrich'].includes(key))) {
            return error(400, '普通编辑不能改变共享范围，请在图片详情单独确认');
          }
          const patch: MediaAssetPatch = {};
          if (body.caption !== undefined) {
            if (typeof body.caption !== 'string') return error(400, 'caption 必须是字符串');
            if (body.caption.length > MAX_CAPTION_CHARS) return error(400, `caption 最多 ${MAX_CAPTION_CHARS} 字符`);
            patch.caption = body.caption;
          }
          if (body.ocrText !== undefined) {
            if (typeof body.ocrText !== 'string') return error(400, 'ocrText 必须是字符串');
            if (body.ocrText.length > MAX_OCR_CHARS) return error(400, `ocrText 最多 ${MAX_OCR_CHARS} 字符`);
            patch.ocrText = body.ocrText;
          }
          if (body.moodTags !== undefined) {
            if (!Array.isArray(body.moodTags)) return error(400, 'moodTags 必须是字符串数组');
            if (body.moodTags.length > MAX_MOOD_TAGS) return error(400, `moodTags 最多 ${MAX_MOOD_TAGS} 个`);
            const tags: string[] = [];
            const seen = new Set<string>();
            for (const item of body.moodTags) {
              if (typeof item !== 'string') return error(400, 'moodTags 必须是字符串数组');
              const tag = item.trim();
              if (!tag || seen.has(tag)) continue;
              if (tag.length > MAX_MOOD_TAG_CHARS) return error(400, `单个 moodTag 最多 ${MAX_MOOD_TAG_CHARS} 字符`);
              seen.add(tag);
              tags.push(tag);
            }
            patch.moodTags = tags;
          }
          if (!media.get(sha, scopeKey)) return error(404, 'asset not found');
          let updated: MediaAsset;
          try {
            updated = media.update(sha, patch, scopeKey);
          } catch (err) {
            return error(409, err instanceof Error ? err.message : 'media update failed');
          }
          let reEnriched = false;
          let enrichError: string | undefined;
          if (body.reEnrich === true) {
            try {
              const kind = updated.kind === 'audio' ? 'asr' : 'vision';
              const outcome = await media.enrich({
                sha256: sha,
                kind,
                force: true,
                scopeKey: updated.scopeKey,
              });
              updated = outcome.asset;
              reEnriched = true;
            } catch (err) {
              // 富化是增强：失败不回滚手动编辑，也不整体 500。
              enrichError = err instanceof Error ? err.message : String(err);
            }
          }
          return {
            status: 200,
            body: { asset: describe(updated), reEnriched, ...(enrichError ? { enrichError } : {}) },
          };
        }
        case 'POST /api/media/upload': {
          const rawBody = request.rawBody;
          if (!rawBody || rawBody.byteLength === 0) return error(400, '上传内容为空');
          const scopeKey = text(request.query?.scopeKey);
          if (!scopeKey) return error(400, 'scopeKey 必填');
          const scope = parseScopeKey(scopeKey);
          if (scopeKey !== 'global' && !scope) return error(400, 'invalid scopeKey');
          if (scopeKey === 'global' && request.query?.confirmPublic !== '1') return error(400, '上传到公共库前请明确确认公开许可');
          const detected = detectMediaFormat(rawBody);
          if (!detected) return error(415, '无法识别的媒体编码');
          if (detected.kind === 'image' && rawBody.byteLength > MAX_IMAGE_BYTES) return error(413, '图片超过 10MB 上限');
          if (detected.kind === 'audio' && rawBody.byteLength > MAX_AUDIO_BYTES) return error(413, '音频超过 15MB 上限');
          const roleRaw = text(request.query?.role);
          if (roleRaw && !ROLES.has(roleRaw as MediaRole)) return error(400, 'invalid role');
          const tag = request.query?.tag?.trim();
          if (tag !== undefined && !validTag(tag)) return error(400, 'invalid tag');
          const visibilityRaw = text(request.query?.visibility);
          if (visibilityRaw && !VISIBILITIES.has(visibilityRaw as Visibility)) return error(400, 'invalid visibility');
          const role = (roleRaw || 'ephemeral') as MediaRole;
          // 全局库只允许 public，避免"全局私有资产"这种既不共享又占用全局 scope 的歧义状态。
          const visibility: Visibility = scopeKey === 'global' ? 'public' : scope?.chatType === 'private' ? 'private' : 'group_shared';
          if (visibilityRaw && visibilityRaw !== visibility) return error(400, '素材可见性必须与会话范围一致');
          let asset: MediaAsset;
          try {
            asset = await media.put({
              data: rawBody, ext: detected.ext, mime: detected.mime, role, scopeKey: scopeKey as ScopeKey, visibility,
              // 仅管理员直传的新表情视为已审核，不改变同图既有记录。
              ...(role === 'meme' ? { reviewApproved: true } : {}),
            });
          } catch (err) {
            if (err instanceof SharedCopyConflict) return { status: 409, body: { code: 'MEDIA_SHARED_COPY', error: err.message } };
            throw err;
          }
          let enriched = false;
          let enrichError: string | undefined;
          if (text(request.query?.autoEnrich) === '1') {
            try {
              const kind = detected.kind === 'audio' ? 'asr' : 'vision';
              const outcome = await media.enrich({ sha256: asset.sha256, kind, scopeKey });
              asset = outcome.asset;
              enriched = true;
            } catch (err) {
              enrichError = err instanceof Error ? err.message : String(err);
            }
          }
          // Explicit classification comes after optional automatic tagging. Never
          // follow a promotion into a different scope, even for an identical blob.
          let tagError: string | undefined;
          if (tag && detected.kind === 'image') {
            try { asset = changeTag(media, asset.sha256, scopeKey, tag, true); }
            catch { tagError = '图片已入库，未添加分类，请检查范围和标签上限'; }
          }
          return {
            status: 200,
            body: { asset: describe(asset), enriched, ...(enrichError ? { enrichError } : {}), ...(tagError ? { tagError } : {}) },
          };
        }
        case 'POST /api/media/batch': {
          const scopeKey = text(request.body?.scopeKey);
          if (!scopeKey) return error(400, 'scopeKey is required');
          if (scopeKey !== 'global' && !SAFE_SCOPE_KEY_RE.test(scopeKey)) {
            return error(400, 'invalid scopeKey');
          }
          const actionRaw = text(request.body?.action);
          if (!BATCH_ACTIONS.has(actionRaw as MediaBatchAction)) {
            return error(400, 'action 必须是 approve/reject/set_role/enrich/add_tag/remove_tag');
          }
          const action = actionRaw as MediaBatchAction;
          const rawShas = request.body?.sha256s;
          if (!Array.isArray(rawShas)) return error(400, 'sha256s 必须是数组');
          const shaList: string[] = [];
          const seen = new Set<string>();
          for (const item of rawShas) {
            if (typeof item !== 'string' || !SHA_RE.test(item)) return error(400, `sha256 非法: ${String(item)}`);
            const sha = item.toLowerCase();
            if (seen.has(sha)) continue;
            seen.add(sha);
            shaList.push(sha);
          }
          if (shaList.length === 0) return error(400, 'sha256s 不能为空');
          if (shaList.length > MAX_BATCH) return error(400, `sha256s 单批最多 ${MAX_BATCH} 条`);
          if (action === 'enrich' && shaList.length > MAX_ENRICH_BATCH) {
            return error(400, `enrich 单批最多 ${MAX_ENRICH_BATCH} 条`);
          }
          const errors: MediaRejectDetail[] = [];
          let ok = 0;
          if (action === 'add_tag' || action === 'remove_tag') {
            const tag = text(request.body?.tag).trim();
            if (!validTag(tag)) return error(400, '分类名称应为 1 至 32 个可见字符');
            for (const sha of shaList) {
              try {
                changeTag(media, sha, scopeKey, tag, action === 'add_tag');
                ok += 1;
              } catch (err) {
                errors.push({ name: sha, reason: err instanceof SharedCopyConflict || err instanceof RangeError
                  ? err.message : '当前范围没有该图片或分类更新失败' });
              }
            }
          } else if (action === 'set_role') {
            const role = text(request.body?.role);
            if (!ROLES.has(role as MediaRole)) return error(400, 'invalid role');
            for (const sha of shaList) {
              try {
                media.setRole(sha, role as MediaRole, scopeKey);
                ok += 1;
              } catch (err) {
                errors.push({ name: sha, reason: err instanceof SharedCopyConflict ? err.message : '资产不存在或角色切换失败' });
              }
            }
          } else if (action === 'enrich') {
            // 简单工作池：最多 2 条并发，单条失败只进 errors，不影响整批。
            const queue = [...shaList];
            const worker = async (): Promise<void> => {
              for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
                try {
                  const asset = media.get(next, scopeKey);
                  if (!asset) throw new Error('资产不存在');
                  await media.enrich({
                    sha256: next,
                    kind: asset.kind === 'audio' ? 'asr' : 'vision',
                    force: true,
                    scopeKey,
                  });
                  ok += 1;
                } catch (err) {
                  errors.push({ name: next, reason: err instanceof Error ? err.message : String(err) });
                }
              }
            };
            await Promise.all(
              Array.from({ length: Math.min(ENRICH_CONCURRENCY, queue.length) }, () => worker()),
            );
          } else {
            const decision = action === 'approve' ? 'approved' : 'rejected';
            for (const sha of shaList) {
              try {
                media.review(sha, decision, 'studio', scopeKey);
                ok += 1;
              } catch (err) {
                errors.push({ name: sha, reason: err instanceof SharedCopyConflict ? err.message : '资产不存在' });
              }
            }
          }
          const outcome: MediaBatchOutcome = { ok, failed: errors.length, errors };
          return { status: 200, body: outcome };
        }
        case 'POST /api/media/backfill-embeddings': {
          const limit = Math.min(200, Math.max(1, Math.floor(Number(request.body?.limit) || 50)));
          const result = await media.backfillEmbeddings({ limit });
          return { status: 200, body: result };
        }
        case 'POST /api/media/prune': {
          const rawAge = request.body?.ephemeralMaxAgeMs;
          let ephemeralMaxAgeMs = DEFAULT_PRUNE_AGE_MS;
          if (rawAge !== undefined && rawAge !== null) {
            const parsed = Number(rawAge);
            if (!Number.isInteger(parsed)) return error(400, 'ephemeralMaxAgeMs 必须是整数毫秒');
            if (parsed < DAY_MS) return error(400, 'ephemeralMaxAgeMs 必须 ≥ 1 天（0 会清空全部普通媒体）');
            if (parsed > MAX_PRUNE_AGE_MS) return error(400, 'ephemeralMaxAgeMs 必须 ≤ 365 天');
            ephemeralMaxAgeMs = parsed;
          }
          const rawDryRun = request.body?.dryRun;
          if (rawDryRun !== undefined && typeof rawDryRun !== 'boolean') return error(400, 'dryRun 必须是布尔值');
          const outcome = await media.prune({ now: now(), ephemeralMaxAgeMs, dryRun: rawDryRun === true });
          return { status: 200, body: outcome };
        }
        case 'GET /api/media/export': {
          const shas = request.query?.sha256?.split(',').map((item) => item.trim().toLowerCase());
          if (shas?.some((sha) => !SHA_RE.test(sha))) return error(400, 'invalid sha256 filter');
          // 导出是高危批量读取：必须限定作用域，或由操作者对"全库导出"做显式确认（all=1）。
          const scopeKey = text(request.query?.scopeKey);
          const exportAll = text(request.query?.all) === '1';
          const confirmAll = text(request.query?.confirmAll) === '1';
          if (scopeKey && scopeKey !== 'global' && !SAFE_SCOPE_KEY_RE.test(scopeKey)) {
            return error(400, 'invalid scopeKey');
          }
          if (!scopeKey && !exportAll) {
            return error(400, 'scopeKey is required（全库导出需显式 all=1）');
          }
          // 全库导出必须二次确认：单个 all=1 参数太容易被前端误触发/被链接诱导。
          if (exportAll && !shas?.length && !confirmAll) {
            return error(400, '全库导出需要显式二次确认参数 confirmAll=1');
          }
          if (scopeKey === 'global' && shas?.some(sha => media.sharing(sha, scopeKey)?.state === 'shared')) {
            return error(403, '共享副本不可导出，请到原会话核对');
          }
          const bundle = await media.exportBundle(shas && [...new Set(shas)], scopeKey ? { scopeKey: scopeKey as ScopeKey } : undefined);
          return {
            status: 200,
            body: bundle,
            headers: {
              'Content-Type': 'application/zip',
              'Content-Disposition': `attachment; filename="kenshio-media-${now()}.zip"`,
              'X-Content-Type-Options': 'nosniff',
            },
          };
        }
        case 'POST /api/media/import': {
          const contentType = String(
            request.headers?.['content-type'] ??
            request.headers?.['Content-Type'] ??
            '',
          ).split(';')[0]!.trim().toLowerCase();
          if (contentType !== 'application/zip' && contentType !== 'application/octet-stream') {
            return error(415, 'Content-Type must be application/zip or application/octet-stream');
          }
          const bundle = request.rawBody
            ?? (request.body?.bundle instanceof Uint8Array ? request.body.bundle : undefined);
          if (!bundle) return error(400, 'binary bundle required');
          if (bundle.byteLength > MAX_UPLOAD) return error(413, 'bundle exceeds 64MB');
          try {
            const result = await media.importBundle(bundle, { confirmPublic: request.query?.confirmPublic === '1' });
            const autoEnrich = text(request.query?.autoEnrich) === '1';
            let enriched = 0;
            const enrichErrors: string[] = [];
            if (autoEnrich) {
              // 只给"本次导入 + 未打标"的图片补标；上限 20 条 / 并发 2 / 单条 20s（由 vision enricher 兜底）。
              // Only the exact rows inserted by this import. Another chat may already own the same bytes.
              const queue = db.prepare<[string, number], { sha256: string; scope_key: string; kind: MediaKind }>(
                `SELECT sha256, scope_key, kind FROM media_assets WHERE seq IN (SELECT value FROM json_each(?))
                 AND kind IN ('image','audio') AND ${UNTAGGED_SQL} ORDER BY seq DESC LIMIT ?`,
              ).all(JSON.stringify(result.insertedSeqs), MAX_ENRICH_BATCH);
              const worker = async (): Promise<void> => {
                for (;;) {
                  const next = queue.shift();
                  if (!next) return;
                  try {
                    await media.enrich({
                      sha256: next.sha256,
                      scopeKey: next.scope_key,
                      backfillAtoms: false,
                      kind: next.kind === 'audio' ? 'asr' : 'vision',
                    });
                    enriched += 1;
                  } catch (err) {
                    if (enrichErrors.length < 3) {
                      enrichErrors.push(err instanceof Error ? err.message : String(err));
                    }
                  }
                }
              };
              await Promise.all(
                Array.from({ length: Math.min(ENRICH_CONCURRENCY, queue.length) }, () => worker()),
              );
            }
            return {
              status: 200,
              body: {
                imported: result.imported,
                skipped: result.skipped,
                rejected: result.rejected,
                rejectedDetails: result.rejectedDetails ?? [],
                autoEnrich,
                enriched,
                ...(enrichErrors.length ? { enrichErrors } : {}),
              },
            };
          } catch (err) {
            const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
            if (code === 'MEDIA_IMPORT_BUSY') return error(409, '已有导入任务在进行，请稍后再试');
            return error(400, err instanceof Error ? err.message : String(err));
          }
        }
        default:
          return error(404, 'route not found');
      }
    },
  };
}
