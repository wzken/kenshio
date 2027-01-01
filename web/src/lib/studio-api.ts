import { api, authHeaders, type ApiError } from './utils.ts';
import { parseScopeKey } from '../../../src/ledger/scope-key.ts';
import type { Participation } from '../../../src/shared/social.ts';

export interface StudioScope { scopeKey: string; atoms: number; lastAt: number }
export const GRAPH_SOURCE_TRUST_LABELS = {
  admin_explicit: '人工确认',
  inbound_private: '私聊直述',
  inbound_group: '群聊本人直述',
  model_or_third_party: '模型或第三方',
  external_tool: '外部工具',
} as const;
export interface StudioGraphClaimMetadata {
  temporal?: 'current' | 'plan' | 'past';
  basis?: 'confirmed' | 'reported' | 'unknown';
  memberField?: boolean;
  temporalSourceAt?: number;
  eventWindow?: { from: number; until: number };
  category?: string;
  confidence?: number;
  lastAccessedAt?: number;
  episode?: { validFrom: number; validUntil: number };
  openLoop?: { dueAt: number; status: 'open' | 'resolved'; resolvedAt?: number };
  sourceTrust?: keyof typeof GRAPH_SOURCE_TRUST_LABELS;
}
export interface StudioGraphFilters {
  category?: 'episode' | 'open' | 'resolved';
  sourceTrust?: StudioGraphClaimMetadata['sourceTrust'];
  access?: 'accessed' | 'unaccessed';
}
export interface StudioGraphNode extends StudioGraphClaimMetadata {
  id: string; atomId: string; label: string; kind: string; scopeKey: string;
  visibility: string; seq: number; isActive: boolean; createdAt: number;
  expiresAt?: number; accessCount?: number;
  entityAnchor?: boolean; hasEdge?: boolean;
  /** 本群解析出的真人名/别名（`subject_key` 命中 `member_aliases` 时）。 */
  subjectName?: string;
  /** 原始对话流水的发言角色；长期记忆节点不返回。 */
  authorRole?: 'user' | 'bot';
  authorId?: string;
  authorName?: string;
  /** 当前返回集合内的连边数，供图谱按权重缩放节点。 */
  degree?: number;
  /** 关联媒体资产的内容指纹，对应 `/api/media/blobs/:sha256`。 */
  mediaSha256?: string;
}
export interface StudioGraphEdge {
  id: string; linkId: string; src: string; dst: string; relation: string;
  kind?: string; weight: number; evidence?: string;
}
export interface StudioGraph {
  nodes: StudioGraphNode[];
  edges: StudioGraphEdge[];
  meta: { hops: number; maxNodes: number; truncated: boolean; totalNodes?: number; maxSeq?: number; atSeq?: number };
}
export interface StudioEvidence {
  timeline?: Array<StudioGraphClaimMetadata & { id: string; seq: number; content: string; createdAt: number;
    isActive: boolean; expiresAt: number | null; supersededAt: number | null }>;
  atom: StudioGraphClaimMetadata & {
    id: string; content: string; kind: string; seq: number; createdAt: number;
    scopeKey?: string; anchors?: string[]; subjectKey?: string;
    meta?: Record<string, unknown>; confidence?: number; mediaSha256?: string;
  };
  evidence: Array<{ atomId: string; content: string; relation: string; linkId: string; seq?: number;
    createdAt?: number; kind?: string; authorId?: string; authorName?: string }>;
  supersedes: Array<{ linkId: string; src: string; dst: string; relation: string; mergeBatch: boolean }>;
}
export interface StudioMemoryReview {
  id: string;
  status?: 'pending' | 'approved' | 'rejected' | 'stale';
  createdAt?: number;
  resolvedAt?: number | null;
  kind: 'cross_subject_merge' | 'trust_conflict' | 'core_block_proposal';
  blockKey?: string;
  content: string;
  previous: Array<{ id: string; content: string; willReplace: boolean }>;
  independentAddition?: boolean;
  evidence: Array<{ id: string; content: string; createdAt?: number }>;
  proposedEvidence: Array<{ id: string; content: string; createdAt?: number }>;
}
export interface StudioCoreBlock {
  scopeKey: string; key: string; label: string; content: string; visibility: string; revision: number; updatedAt: number;
  meta?: Record<string, unknown>;
}
export interface StudioMetricSample {
  traceId: string; outcome: string; startedAt: number;
  segmentTokens: Array<{ index: number; name: string; chars: number; tokens: number }>;
  cachedTokens: number; promptTokens: number; completionTokens: number;
}
export interface StudioMetrics {
  samples: StudioMetricSample[];
  totals: { cachedTokens: number; promptTokens: number; completionTokens: number };
}
export interface StudioRecallDebug {
  paths: Array<{ path: string; candidates: number; allowed: number; added: number; ms: number; supersededDropped?: number }>;
  candidates?: number; allowed?: number; final?: number; truncated?: boolean; ms?: number;
}
export interface StudioProactiveRhythmConfig {
  enabled: boolean;
  windowSec?: number;
  busyMsgsPerMin?: number;
  busyAction?: 'silent' | 'react_only';
  minPauseSec?: number;
  maxPauseSec?: number;
}

export interface StudioProactiveFollowUpConfig {
  enabled: boolean;
  minSilenceMinutes?: number;
}

export interface StudioProactiveUnansweredQuestionConfig {
  enabled: boolean;
  minSilenceSec?: number;
  boost?: number;
}

export interface StudioProactiveMemorySurpriseConfig {
  enabled: boolean;
  minRecallScore?: number;
  dedupRecentMessages?: number;
  boost?: number;
}

export interface StudioProactiveInterestConfig {
  enabled: boolean;
  topics: string[];
  matcher?: 'auto' | 'keyword';
  threshold?: number;
  boost?: number;
}

export interface StudioProactiveIcebreakConfig {
  enabled: boolean;
  minSilenceMinutes?: number;
  boost?: number;
}

export interface StudioProactiveJudgeConfig {
  enabled: boolean;
  mode?: 'worth' | 'risk';
  gateBySignals?: boolean;
  maxRisk?: number;
}

export interface StudioProactiveActionsConfig {
  allowReact?: boolean;
  reactEmojiIds?: string[];
  reactDailyQuota?: number;
  reactCooldownMinutes?: number;
  allowMeme?: boolean;
  memeMinConfidence?: number;
  chimeMaxChars?: number;
  followUpMaxChars?: number;
  antiAssistantTone?: boolean;
}

export interface StudioProactiveHushConfig {
  enabled: boolean;
  windowSec?: number;
  cooldownMinutes?: number;
  keywords?: string[];
  maxMessageChars?: number;
}

export interface StudioProactiveConfig {
  participation?: Participation;
  enabled?: boolean;
  allowedScopes?: string[];
  quietHours?: { start: string; end: string; timezone?: string };
  timezone?: string;
  suppressedUntil?: number | null;
  maxUnanswered?: number;
  cooldownMinutes?: number;
  hourlyQuota?: number;
  dailyQuota?: number;
  minScore?: number;
  rhythm?: StudioProactiveRhythmConfig;
  followUp?: StudioProactiveFollowUpConfig;
  unansweredQuestion?: StudioProactiveUnansweredQuestionConfig;
  memorySurprise?: StudioProactiveMemorySurpriseConfig;
  interest?: StudioProactiveInterestConfig;
  icebreak?: StudioProactiveIcebreakConfig;
  judge?: StudioProactiveJudgeConfig;
  actions?: StudioProactiveActionsConfig;
  hush?: StudioProactiveHushConfig;
}

export interface StudioProactiveTelemetry {
  valueMultiplier: number;
  lastHumanAt: number | null;
  lastBotAt: number | null;
  unansweredCount: number;
  sentLastHour: number;
  sentLast24h: number;
  hourlyQuota: number;
  dailyQuota: number;
  nextAllowedAt: number;
  pendingDirectives: Array<{ atomId: string; dueAt: number; reason: string; status: string }>;
  hushedCount24h?: number;
  reactSentLast24h?: number;
  reactDailyQuota?: number;
  suppressedUntil?: number | null;
  lastActionTier?: string | null;
}

export interface StudioProactive {
  version: string;
  runtimeEnabled: boolean;
  config: StudioProactiveConfig | null;
  feedback: { sent: number; replied: number; ignored: number; hushed?: number; valueMultiplier: number };
  telemetry?: StudioProactiveTelemetry;
}
export interface StudioFollowup {
  atomId: string; dueAt: number; reason: string; status: string; visibility: string; createdAt: number;
}
export interface StudioTopology {
  topology: {
    version: number; entry: string;
    nodes: Array<{ id: string; label: string; index: number; description: string; guards: string[] }>;
    edges: Array<{ from: string; to: string; when: string }>;
    terminals: Array<{ id: string; label: string; description: string }>;
  };
}
export interface StudioTrace {
  id: string; impulseId: string; scopeKey: string; route: string;
  nodePath: string[]; outcome: string; startedAt: number; finishedAt: number;
  promptTokens: number; completionTokens: number; cachedTokens: number;
  segmentTokens: Array<{ index: number; name: string; tokens: number; chars: number }>;
  impulse: {
    id: string; text: string; kind: string;
    isAtBot?: boolean; isReplyToBot?: boolean; senderId?: string; scopeKey?: string;
  };
  gateDecisions?: Array<{ node: string; allowed: boolean; reason?: string; deduction?: number; detail?: Record<string, unknown> }>;
  effects?: Array<{ type: string; ok: boolean }>;
  recallDebug?: StudioRecallDebug;
  parameters?: Record<string, unknown> & { timings?: Record<string, number> };
  error?: string;
  personaId?: string;
}

export type ReplayPredictedRoute = 'chat' | 'observe' | 'blocked';

export interface StudioReplaySegment {
  index: 1 | 2 | 3 | 4;
  name: string;
  chars: number;
  tokens: number;
}

export interface StudioReplayRecallHit {
  atomId: string;
  seq: number;
  scopeKey: string;
  content: string;
  score: number;
  paths: string[];
}

export interface StudioReplaySegmentDiff {
  index: 1 | 2 | 3 | 4;
  name: string;
  originalChars: number;
  previewChars: number;
  originalTokens: number;
  previewTokens: number;
  deltaChars: number;
  deltaTokens: number;
}

export interface StudioReplayGateDiff {
  node: string;
  original?: { allowed: boolean; reason?: string };
  preview?: { allowed: boolean; reason?: string };
}

export interface StudioReplayResult {
  dryRun: true;
  persisted: false;
  sourceTraceId: string;
  predictedRoute: ReplayPredictedRoute;
  gateDecisions: Array<{ node: string; allowed: boolean; reason?: string; deduction?: number }>;
  segments: StudioReplaySegment[];
  recallHits: StudioReplayRecallHit[];
  diffSummary: {
    originalRoute: string;
    predictedRoute: ReplayPredictedRoute;
    routeChanged: boolean;
    originalRecallHits: number;
    previewRecallHits: number;
    recallDelta: number;
    segments: StudioReplaySegmentDiff[];
    gateDecisionsChanged: boolean;
    gateDiffs: StudioReplayGateDiff[];
  };
  assumptions: string[];
  compileError?: string;
}

export interface StudioMember {
  uid: string; alias: string; scopeKey: string; visibility: 'group_shared';
  firstSeen: number; lastSeen: number;
}
export interface StudioHealth {
  scopeKey: string;
  generatedAt: number;
  activeClaims: number;
  totalAtoms: number;
  activeAtoms: number;
  coreBlocks: number;
  vectorizedAtoms: number;
  vectorEligibleAtoms: number;
  pendingVectors: number;
  vectorCoverage: number;
  members: number;
  kinds: Array<{ kind: string; total: number; active: number }>;
  persona?: { id: string; name: string };
  backfill: { available: boolean; running: boolean };
}
export interface StudioClaimResult {
  atom: StudioGraphNode & { meta?: Record<string, unknown> };
  superseded: StudioGraphNode[];
  links: Array<{ seq: number; relation: string; srcId?: string; dstId?: string; src_id?: string; dst_id?: string }>;
}
export interface StudioDistillResult {
  ok: boolean;
  skipped?: string;
  message: string;
  processed?: number;
  claims?: number;
  supersedes?: number;
  relations?: number;
  tokensUsed?: number;
  budget?: { day: string; limit: number; spent: number; remaining: number };
}
export type MediaRole = 'ephemeral' | 'meme' | 'pinned';
export type MediaReviewStatus = 'pending' | 'approved' | 'rejected';
export type MediaSort = 'created_desc' | 'last_access_desc' | 'bytes_desc';

export interface StudioMediaSharing {
  state: 'local' | 'candidate' | 'shared' | 'public';
  reason: string;
  version: string;
  canPublish: boolean;
  canWithdraw: boolean;
}

export type MediaSharingAction = 'publish' | 'withdraw';

export interface StudioAsset {
  sha256: string; ext: string; mime: string; kind: string; bytes: number;
  role: MediaRole; scopeKey: string; visibility: string;
  reviewStatus: MediaReviewStatus; caption?: string; moodTags: string[];
  transcript?: string; createdAt: number; enrichedText?: string; ocrText?: string;
  sourceAtomId?: string; lastAccessAt?: number;
  /** 入站时协议端已声明是（动画）表情包。 */
  isAnimatedMeme?: boolean;
  /** Vision 判定的表情包结果（undefined = 尚未判定）。 */
  isMeme?: boolean;
  memeConfidence?: number;
  sharing?: StudioMediaSharing;
}

/** `/api/media/assets` 的聚合统计；只随 scopeKey 变化，不受 role/review/q/untagged 影响。 */
export interface StudioMediaStats {
  total: number; bytes: number; memes: number; ephemeral: number;
  pinned: number; untagged: number; pendingReview: number;
  uncategorized: number; tagCount: number;
  tags: Array<{ tag: string; count: number; coverSha: string; scopeKey: string }>;
}

export interface MediaAssetQuery {
  scopeKey: string;
  role?: string;
  reviewStatus?: string;
  q?: string;
  untagged?: boolean;
  tag?: string;
  uncategorized?: boolean;
  sort?: MediaSort;
  limit?: number;
  offset?: number;
}

export interface MediaAssetsResult {
  assets: StudioAsset[];
  total: number;
  stats: StudioMediaStats;
}

export interface MediaUploadOptions {
  scopeKey: string;
  confirmPublic?: boolean;
  tag?: string;
  role?: MediaRole;
  autoEnrich?: boolean;
  visibility?: string;
}

export interface MediaUploadResult {
  asset: StudioAsset;
  tagError?: string;
  enriched: boolean;
  enrichError?: string;
}

export interface MediaAssetPatch {
  caption?: string;
  ocrText?: string;
  moodTags?: string[];
  reEnrich?: boolean;
}

export interface MediaPatchResult {
  asset: StudioAsset;
  reEnriched?: boolean;
  enrichError?: string;
}

export type MediaBatchAction = 'approve' | 'reject' | 'set_role' | 'enrich' | 'add_tag' | 'remove_tag';

export interface MediaBatchError { name: string; reason: string }

export interface MediaBatchResult {
  ok: number;
  failed: number;
  errors: MediaBatchError[];
}

export interface MediaPruneResult { deleted: number; bytes: number; dryRun: boolean }

export interface MediaImportRejection { name: string; reason: string }

export interface MediaImportResult {
  imported: number;
  skipped: number;
  rejected: string[];
  rejectedDetails?: MediaImportRejection[];
  /** 本次导入是否触发了自动 AI 打标。 */
  autoEnrich?: boolean;
  /** 实际完成打标的条数。 */
  enriched?: number;
  enrichErrors?: string[];
}

function finiteCount(value: unknown): number | undefined {
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

/** 二进制上传/导入：`api()` 只解析 JSON，这里保留原始 body 并补齐 status 供 friendlyError 使用。 */
async function mediaBinaryRequest<T>(url: string, body: Blob, contentType: string): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': contentType }),
    credentials: 'same-origin',
    body,
  });
  if (res.status === 401) window.dispatchEvent(new CustomEvent('kenshio:unauthorized'));
  const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const message = typeof payload.error === 'string' ? payload.error : '';
    const err = new Error(message || `HTTP ${res.status}`) as ApiError;
    err.status = res.status;
    err.data = payload;
    throw err;
  }
  return payload as T;
}

function qs(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

export async function fetchScopes(): Promise<StudioScope[]> {
  const data = await api<{ scopes?: StudioScope[] }>('GET', '/api/cognitive/scopes');
  if (!Array.isArray(data?.scopes)) throw new Error('作用域列表响应格式无效');
  return data.scopes.filter((item) => typeof item?.scopeKey === 'string' && item.scopeKey.trim().length > 0);
}

export function fetchGraph(scopeKey: string, options: StudioGraphFilters & { hops?: number; maxNodes?: number; atSeq?: number; focusAtomId?: string } = {}): Promise<StudioGraph> {
  return api<StudioGraph>('GET', `/api/cognitive/graph${qs({ scopeKey, ...options })}`);
}

export type MemoryPageKind = 'claim' | 'directive' | 'utterance' | 'entity';
export interface MemoryPageQuery extends StudioGraphFilters {
  q?: string; from?: number; to?: number; sort?: 'newest' | 'oldest' | 'access';
  status?: 'active' | 'inactive' | 'all'; kind?: MemoryPageKind; page: number; pageSize: number;
}
export interface StudioMemoryPage {
  nodes: StudioGraphNode[];
  total: number;
  counts: Record<MemoryPageKind, number>;
}

export async function fetchMemoryPage(scopeKey: string, options: MemoryPageQuery): Promise<StudioMemoryPage> {
  const result = await api<StudioMemoryPage>('GET', `/api/cognitive/memories${qs({ ...options, scopeKey })}`);
  if (!result?.counts || ![result.total, result.counts.claim, result.counts.directive, result.counts.utterance, result.counts.entity]
    .every(n => Number.isSafeInteger(n) && n >= 0) || !Array.isArray(result.nodes) || result.nodes.length > options.pageSize
    || !result.nodes.every(node => node?.scopeKey === scopeKey && typeof node.id === 'string' && node.atomId === node.id)) {
    throw new Error('记忆清单响应格式或作用域无效');
  }
  return result;
}

export function fetchEvidence(atomId: string, scopeKey: string): Promise<StudioEvidence> {
  // scopeKey 是服务端授权依据（隐私墙双条件），缺失会被 400 拒绝。
  return api<StudioEvidence>(
    'GET',
    `/api/cognitive/atoms/${encodeURIComponent(atomId)}/evidence${qs({ scopeKey })}`,
  );
}

export function rollbackSupersede(linkId: string, scopeKey: string, personaId?: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(
    'POST',
    `/api/cognitive/supersede/${encodeURIComponent(linkId)}/rollback`,
    { scopeKey, personaId },
  );
}

export function rollbackSupersedeBatch(atomId: string, scopeKey: string, personaId?: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>('POST', `/api/cognitive/supersede/batch/${encodeURIComponent(atomId)}/rollback`, { scopeKey, personaId });
}

export async function fetchMemoryReviews(scopeKey: string, personaId?: string,
  status: NonNullable<StudioMemoryReview['status']> = 'pending'): Promise<StudioMemoryReview[]> {
  const data = await api<{ reviews: StudioMemoryReview[] }>('GET', `/api/cognitive/reviews${qs({ scopeKey, personaId, status })}`);
  return data.reviews;
}

export function resolveMemoryReview(id: string, scopeKey: string, personaId: string, action: 'approve' | 'reject'): Promise<{ status: string }> {
  return api<{ status: string }>('POST', `/api/cognitive/reviews/${encodeURIComponent(id)}/resolve`, { scopeKey, personaId, action });
}

export async function fetchCoreBlocks(scopeKey: string): Promise<StudioCoreBlock[]> {
  const data = await api<{ blocks: StudioCoreBlock[] }>('GET', `/api/cognitive/core-blocks${qs({ scopeKey })}`);
  return data.blocks;
}

export function saveCoreBlock(input: {
  scopeKey: string; key: string; label: string; content: string; visibility?: string;
  meta?: Record<string, unknown>; expectedRevision?: number;
}): Promise<{ block: StudioCoreBlock }> {
  return api<{ block: StudioCoreBlock }>('PUT', '/api/cognitive/core-blocks', input);
}

export function deleteCoreBlock(scopeKey: string, key: string): Promise<{ ok: boolean; key: string }> {
  return api<{ ok: boolean; key: string }>('DELETE', '/api/cognitive/core-blocks', { scopeKey, key });
}

export async function fetchMetrics(scopeKey: string, days = 7): Promise<StudioMetrics> {
  const data = await api<StudioMetrics>('GET', `/api/cognitive/metrics${qs({ scopeKey, days })}`);
  if (!Array.isArray(data?.samples) || !data.samples.every(sample => Array.isArray(sample?.segmentTokens))
    || !data.totals || ![data.totals.cachedTokens, data.totals.promptTokens, data.totals.completionTokens].every(Number.isFinite)) {
    throw new Error('工作记忆统计响应格式无效');
  }
  return data;
}

export async function fetchProactive(scopeKey: string): Promise<StudioProactive> {
  const data = await api<StudioProactive>('GET', `/api/cognitive/proactive${qs({ scopeKey })}`);
  if (!data || !data.version || typeof data.version !== 'string' || typeof data.runtimeEnabled !== 'boolean'
    || (data.config !== null && (!data.config || typeof data.config !== 'object' || Array.isArray(data.config)))
    || (data.config?.participation !== undefined && !['called', 'natural', 'lively'].includes(data.config.participation))) {
    throw new Error('无法核对主动策略版本，请刷新。');
  }
  return data;
}

export async function saveProactive(scopeKey: string, config: StudioProactiveConfig, version: string, confirmParticipation: boolean, resetTimezone = false) {
  if (!version) throw new Error('请先重新读取主动策略。');
  const saved = await api<{ config: StudioProactiveConfig; version: string }>('PUT', '/api/cognitive/proactive', {
    scopeKey, config, version, ...(confirmParticipation ? { confirmParticipation: true } : {}), ...(resetTimezone ? { resetTimezone: true } : {}),
  });
  if (!saved?.config || !saved.version || typeof saved.version !== 'string') throw new Error('未收到有效的保存结果，请刷新核对。');
  return saved;
}

export async function fetchFollowups(scopeKey: string): Promise<StudioFollowup[]> {
  const data = await api<{ items: StudioFollowup[] }>('GET', `/api/cognitive/followups${qs({ scopeKey })}`);
  return data.items;
}

export async function fetchTopology(): Promise<StudioTopology> {
  const data = await api<StudioTopology>('GET', '/api/cognitive/topology');
  const topology = data?.topology;
  if (!Array.isArray(topology?.nodes) || !Array.isArray(topology.edges) || !Array.isArray(topology.terminals)
    || !topology.nodes.every(node => Array.isArray(node?.guards) && Number.isInteger(node.index))) {
    throw new Error('决策链路拓扑响应格式无效');
  }
  return data;
}

export interface TraceQuery {
  scopeKey?: string;
  route?: string;
  outcome?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export async function fetchTraces(query: TraceQuery = {}): Promise<{
  items: StudioTrace[];
  total: number;
  limit: number;
  offset: number;
}> {
  return api<{
    items: StudioTrace[];
    total: number;
    limit: number;
    offset: number;
  }>('GET', `/api/cognitive/traces${qs({ ...query })}`);
}

export async function fetchTrace(id: string): Promise<StudioTrace> {
  const data = await api<{ trace: StudioTrace }>('GET', `/api/cognitive/traces/${encodeURIComponent(id)}`);
  return data.trace;
}

export interface ReplayOverrides {
  text?: string;
  isAtBot?: boolean;
  isReplyToBot?: boolean;
  personaId?: string;
  scopeKey?: string;
  parameters?: Record<string, unknown>;
}

export function forkTrace(id: string, overrides: ReplayOverrides): Promise<StudioReplayResult> {
  return api<StudioReplayResult>('POST', `/api/cognitive/traces/${encodeURIComponent(id)}/fork`, { overrides });
}

export async function fetchAssets(params: MediaAssetQuery): Promise<MediaAssetsResult> {
  const data = await api<MediaAssetsResult>(
    'GET',
    `/api/media/assets${qs({
      scopeKey: params.scopeKey,
      role: params.role,
      reviewStatus: params.reviewStatus,
      q: params.q,
      untagged: params.untagged ? 1 : undefined,
      tag: params.tag,
      uncategorized: params.uncategorized ? 1 : undefined,
      sort: params.sort,
      limit: params.limit,
      offset: params.offset,
    })}`,
  );
  const stats = data?.stats;
  if (!Array.isArray(data?.assets) || !stats || ![data.total, stats.total, stats.bytes, stats.memes,
    stats.ephemeral, stats.pinned, stats.untagged, stats.pendingReview, stats.uncategorized, stats.tagCount].every(n => Number.isSafeInteger(n) && n >= 0)
    || !Array.isArray(stats.tags) || stats.tags.length !== Math.min(stats.tagCount, 200)
    || !stats.tags.every(item => typeof item?.tag === 'string' && item.tag && Number.isSafeInteger(item.count) && item.count > 0
      && typeof item.scopeKey === 'string' && (params.scopeKey === 'all' || params.scopeKey === item.scopeKey)
      && /^[a-f0-9]{64}$/i.test(item.coverSha))) {
    throw new Error('媒体资产列表或统计响应格式无效');
  }
  return data;
}

/** 缩略图/灯箱直接走 `<img src>`；音频等需要 Blob 播放的场景才用本函数。`touch` 会刷新最近访问时间。 */
export async function fetchBlob(
  sha256: string,
  options: { touch?: boolean; scopeKey?: string } = {},
): Promise<Blob> {
  const res = await fetch(`/api/media/blobs/${encodeURIComponent(sha256)}${qs({
    touch: options.touch ? 1 : undefined,
    scopeKey: options.scopeKey,
  })}`, {
    headers: authHeaders(), credentials: 'same-origin', cache: 'no-store',
  });
  if (res.status === 401) window.dispatchEvent(new CustomEvent('kenshio:unauthorized'));
  if (!res.ok) {
    const err = new Error(`媒体加载失败 HTTP ${res.status}`) as ApiError;
    err.status = res.status;
    throw err;
  }
  return res.blob();
}

/** 直接上传原始字节（非 FormData），服务端按 `Content-Type: application/octet-stream` 解析。 */
export function uploadMedia(file: Blob, opts: MediaUploadOptions): Promise<MediaUploadResult> {
  if (opts.scopeKey === 'global' && opts.confirmPublic !== true) {
    return Promise.reject(new Error('请先核对素材并确认公开上传。'));
  }
  return mediaBinaryRequest<MediaUploadResult>(
    `/api/media/upload${qs({
      scopeKey: opts.scopeKey,
      confirmPublic: opts.scopeKey === 'global' && opts.confirmPublic === true ? 1 : undefined,
      tag: opts.tag,
      role: opts.role,
      visibility: opts.visibility,
      autoEnrich: opts.autoEnrich === undefined ? undefined : opts.autoEnrich ? 1 : 0,
    })}`,
    file,
    'application/octet-stream',
  );
}

export async function setAssetRole(
  sha256: string,
  role: StudioAsset['role'],
  scopeKey: string,
): Promise<StudioAsset> {
  const data = await api<{ asset: StudioAsset }>(
    'POST',
    `/api/media/assets/${encodeURIComponent(sha256)}/role${qs({ scopeKey })}`,
    { role },
  );
  return data.asset;
}

export async function reviewAsset(
  sha256: string,
  reviewStatus: 'approved' | 'rejected',
  scopeKey: string,
): Promise<StudioAsset> {
  const data = await api<{ asset: StudioAsset }>(
    'POST',
    `/api/media/assets/${encodeURIComponent(sha256)}/review${qs({ scopeKey })}`,
    { reviewStatus },
  );
  return data.asset;
}

export function patchAsset(
  sha256: string,
  patch: MediaAssetPatch,
  scopeKey: string,
): Promise<MediaPatchResult> {
  return api<MediaPatchResult>(
    'PATCH',
    `/api/media/assets/${encodeURIComponent(sha256)}${qs({ scopeKey })}`,
    patch,
  );
}

export function mediaSharingAction(asset: StudioAsset): MediaSharingAction | undefined {
  const { sharing, sha256, scopeKey } = asset;
  if (!sharing || typeof sharing.version !== 'string' || !/^[a-f0-9]{64}$/.test(sharing.version) || !/^[a-f0-9]{64}$/.test(sha256)) return;
  const group = parseScopeKey(scopeKey)?.chatType === 'group' && asset.visibility === 'group_shared';
  if (sharing.state === 'shared' && sharing.canWithdraw === true && (group || scopeKey === 'global')) return 'withdraw';
  if (sharing.state === 'candidate' && sharing.canPublish === true && group
    && asset.kind === 'image' && asset.role === 'meme' && asset.reviewStatus === 'approved') return 'publish';
}

/** Publishing and withdrawal are distinct from editing metadata or approving an image. */
export async function setMediaSharing(asset: StudioAsset, action: MediaSharingAction, confirm: boolean): Promise<void> {
  const { sharing, sha256, scopeKey } = asset;
  if (confirm !== true || !sharing || !action || mediaSharingAction(asset) !== action) {
    throw new Error('无法核对共享许可，请刷新后重新确认。');
  }
  const result = await api<{ asset?: StudioAsset; withdrawn?: boolean }>('PATCH', `/api/media/assets/${encodeURIComponent(sha256)}${qs({ scopeKey })}`,
    { sharing: action, shareVersion: sharing.version, confirm: true });
  if (scopeKey === 'global' ? result?.withdrawn !== true
    : result?.asset?.sha256 !== sha256 || result.asset.scopeKey !== scopeKey
      || !result.asset.sharing || (result.asset.sharing.state === 'shared') !== (action === 'publish')) {
    throw new Error('未收到有效的共享结果，请刷新核对。');
  }
}

export async function batchMedia(
  action: MediaBatchAction,
  sha256s: readonly string[],
  scopeKey: string,
  role?: MediaRole,
  tag?: string,
): Promise<MediaBatchResult> {
  const data = await api<{ ok?: number; failed?: number; errors?: MediaBatchError[] }>(
    'POST',
    '/api/media/batch',
    { action, sha256s: [...sha256s], scopeKey, ...(role ? { role } : {}), ...(tag !== undefined ? { tag } : {}) },
  );
  const errors = Array.isArray(data.errors) ? data.errors : [];
  return {
    ok: finiteCount(data.ok) ?? 0,
    failed: finiteCount(data.failed) ?? errors.length,
    errors,
  };
}

export interface MediaBackfillResult {
  scanned: number;
  embedded: number;
  skipped: number;
}

/** 为存量未向量化图片补建图文向量（按批，最多 200 条/次）。 */
export function backfillMediaEmbeddings(limit = 50): Promise<MediaBackfillResult> {
  return api<MediaBackfillResult>('POST', '/api/media/backfill-embeddings', { limit });
}

export function pruneMedia(ephemeralMaxAgeMs?: number, dryRun?: boolean): Promise<MediaPruneResult> {
  return api<MediaPruneResult>('POST', '/api/media/prune', {
    ...(ephemeralMaxAgeMs !== undefined ? { ephemeralMaxAgeMs } : {}),
    ...(dryRun !== undefined ? { dryRun } : {}),
  });
}

/**
 * 导出媒体 zip：默认只导当前作用域；`all` 为 true 时全库导出（服务端要求显式 all=1）。
 * 服务端对"全库导出"还要求 `confirmAll=1` 二次确认（v2.1.10），这里随 `all` 一并透传。
 */
export async function exportMedia(
  sha256s: readonly string[] | undefined,
  options: { scopeKey?: string; all?: boolean } = {},
): Promise<Blob> {
  const res = await fetch(
    `/api/media/export${qs({
      sha256: sha256s?.join(','),
      scopeKey: options.all ? undefined : options.scopeKey,
      all: options.all ? '1' : undefined,
      confirmAll: options.all ? '1' : undefined,
    })}`,
    { headers: authHeaders(), credentials: 'same-origin' },
  );
  if (res.status === 401) window.dispatchEvent(new CustomEvent('kenshio:unauthorized'));
  if (!res.ok) throw new Error(`导出失败 HTTP ${res.status}`);
  return res.blob();
}

export async function importMedia(
  file: Blob,
  options: { autoEnrich?: boolean; confirmPublic?: boolean } = {},
): Promise<MediaImportResult> {
  const data = await mediaBinaryRequest<{
    imported?: number; skipped?: number; rejected?: unknown; rejectedDetails?: unknown;
    autoEnrich?: unknown; enriched?: unknown; enrichErrors?: unknown;
  }>(
    `/api/media/import${qs({ autoEnrich: options.autoEnrich ? 1 : undefined, confirmPublic: options.confirmPublic === true ? 1 : undefined })}`,
    file,
    'application/zip',
  );
  const rejected = Array.isArray(data.rejected) ? data.rejected.map((item) => String(item)) : [];
  const rejectedDetails = Array.isArray(data.rejectedDetails)
    ? data.rejectedDetails
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .map((item) => ({ name: String(item.name ?? ''), reason: String(item.reason ?? '') }))
    : [];
  const enrichErrors = Array.isArray(data.enrichErrors)
    ? data.enrichErrors.map((item) => String(item))
    : [];
  return {
    imported: finiteCount(data.imported) ?? 0,
    skipped: finiteCount(data.skipped) ?? 0,
    rejected,
    ...(rejectedDetails.length > 0 ? { rejectedDetails } : {}),
    ...(data.autoEnrich === true || data.autoEnrich === 1 ? { autoEnrich: true } : {}),
    ...(finiteCount(data.enriched) !== undefined ? { enriched: finiteCount(data.enriched) } : {}),
    ...(enrichErrors.length > 0 ? { enrichErrors } : {}),
  };
}


export async function fetchHealth(scopeKey: string): Promise<StudioHealth> {
  return api<StudioHealth>('GET', `/api/cognitive/health${qs({ scopeKey })}`);
}

export async function createClaim(input: {
  scopeKey: string;
  content: string;
  temporal?: StudioGraphClaimMetadata['temporal'];
  subjectKey?: string;
  anchors?: string[];
  sourceAtomIds?: string[];
  supersedeAtomId?: string;
  visibility?: string;
}): Promise<StudioClaimResult> {
  return api<StudioClaimResult>('POST', '/api/cognitive/claims', input);
}

export async function distillScope(scopeKey: string): Promise<StudioDistillResult> {
  return api<StudioDistillResult>('POST', '/api/cognitive/distill', { scopeKey });
}

export async function fetchMembers(scopeKey: string): Promise<StudioMember[]> {
  const data = await api<{ members: StudioMember[] }>('GET', `/api/cognitive/members${qs({ scopeKey })}`);
  return data.members;
}

export async function revokeMember(scopeKey: string, uid: string): Promise<number> {
  const data = await api<{ ok: boolean; removed: number }>('DELETE', '/api/cognitive/members', { scopeKey, uid });
  return data.removed;
}

export function forgetClaim(
  atomId: string,
  scopeKey: string,
  reason?: string,
): Promise<{ ok: boolean; atomId: string; linkId: string; tombstoneAtomId: string }> {
  return api<{ ok: boolean; atomId: string; linkId: string; tombstoneAtomId: string }>(
    'POST',
    `/api/cognitive/claims/${encodeURIComponent(atomId)}/forget`,
    { scopeKey, ...(reason ? { reason } : {}) },
  );
}
