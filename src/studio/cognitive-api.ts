import crypto from 'node:crypto';
import type {
  AtomRecord,
  ChatType,
  CoreBlock,
  GraphTopology,
  PrivacyViewer,
  ProactiveConfig,
  ReplayOptions,
  ScopeKey,
  TurnTraceRecord,
  Visibility,
} from '../contracts.ts';
import { normalizeProactiveConfig } from '../contracts.ts';
import { createCognitiveLedger } from '../ledger/service.ts';
import { createPrivacyWall, SAFE_SCOPE_KEY_RE } from '../ledger/privacy.ts';
import { createRecallService } from '../ledger/recall.ts';
import { rollbackSupersede } from '../ledger/supersede.ts';
import { createExplicitStateGraph } from '../engine/graph.ts';
import { createReplayService } from '../engine/replay.ts';
import type { CognitiveApiOptions, StudioApi, StudioApiRequest, StudioApiResponse, StudioRouteSpec } from './types.ts';

/** `/api/cognitive/*` 路由表（全部挂主会话鉴权与同源 CSRF，由 check-api-wiring 保证 zombie === 0）。 */
export const COGNITIVE_ROUTES: readonly StudioRouteSpec[] = Object.freeze([
  { method: 'GET', path: '/api/cognitive/graph', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/cognitive/atoms/:id/evidence', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/cognitive/supersede/:linkId/rollback', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/scopes', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/cognitive/core-blocks', auth: 'session', csrf: 'none' },
  { method: 'PUT', path: '/api/cognitive/core-blocks', auth: 'session', csrf: 'same-origin' },
  { method: 'DELETE', path: '/api/cognitive/core-blocks', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/metrics', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/cognitive/recall-sandbox', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/proactive', auth: 'session', csrf: 'none' },
  { method: 'PUT', path: '/api/cognitive/proactive', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/followups', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/cognitive/topology', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/cognitive/traces', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/cognitive/traces/:id', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/cognitive/traces/:id/fork', auth: 'session', csrf: 'same-origin' },
  { method: 'POST', path: '/api/cognitive/claims', auth: 'session', csrf: 'same-origin' },
  { method: 'POST', path: '/api/cognitive/claims/:atomId/forget', auth: 'session', csrf: 'same-origin' },
  { method: 'POST', path: '/api/cognitive/distill', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/members', auth: 'session', csrf: 'none' },
  { method: 'DELETE', path: '/api/cognitive/members', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/health', auth: 'session', csrf: 'none' },
] satisfies StudioRouteSpec[]);

const SCOPE_RE = /^[A-Za-z0-9_-]+:(?:group|private):[A-Za-z0-9_.:@-]+$/;
const CORE_BLOCK_KEY_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const CLAMP = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** 核心块可见性必须与作用域自洽：群作用域写 private、私聊作用域写 group_shared 都读不回来。 */
function visibilityReadableInScope(scopeKey: string, visibility: Visibility): boolean {
  if (visibility === 'public') return true;
  if (scopeKey.includes(':group:')) return visibility === 'group_shared';
  return visibility === 'private';
}

function coreBlockVisibility(value: unknown, scopeKey: string): Visibility | undefined {
  if (value === 'public' || value === 'group_shared' || value === 'private') return value;
  if (value !== undefined && value !== null && value !== '') return undefined;
  return scopeKey.includes(':group:') ? 'group_shared' : 'private';
}

/** meta 只接受纯对象；数组 / 标量 / 非法 JSON 一律 400，避免把字符串硬塞进 JSON 列。 */
function coreBlockMeta(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function likePattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

const TRACE_OUTCOME_ALIASES: Record<string, readonly string[]> = {
  ok: ['committed'],
  error: ['failed'],
  observe: ['observed'],
  blocked: ['blocked'],
  committed: ['committed'],
  observed: ['observed'],
  failed: ['failed'],
  replayed: ['replayed'],
};
const TRACE_ROUTES = new Set(['chat', 'observe', 'pulse', 'slash', 'replay']);

/** 预演覆写只接受可解释的模拟条件；非法字段直接 400，不静默忽略。 */
function sanitizeReplayOverrides(raw: unknown): { overrides: NonNullable<ReplayOptions['overrides']> } | { error: string } {
  if (raw === undefined || raw === null) return { overrides: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'overrides must be an object' };
  const input = raw as Record<string, unknown>;
  const overrides: NonNullable<ReplayOptions['overrides']> = {};
  if (input.text !== undefined) {
    if (typeof input.text !== 'string') return { error: 'overrides.text must be a string' };
    if (input.text.length > 4000) return { error: 'overrides.text is too long (max 4000)' };
    overrides.text = input.text;
  }
  for (const key of ['isAtBot', 'isReplyToBot'] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'boolean') return { error: `overrides.${key} must be boolean` };
    overrides[key] = input[key] as boolean;
  }
  if (input.scopeKey !== undefined) {
    if (typeof input.scopeKey !== 'string' || !SCOPE_RE.test(input.scopeKey)) {
      return { error: 'overrides.scopeKey is invalid' };
    }
    overrides.scopeKey = input.scopeKey as ScopeKey;
  }
  if (input.personaId !== undefined) {
    if (typeof input.personaId !== 'string' || !input.personaId.trim() || input.personaId.length > 128) {
      return { error: 'overrides.personaId is invalid' };
    }
    overrides.personaId = input.personaId.trim();
  }
  if (input.parameters !== undefined) {
    if (!input.parameters || typeof input.parameters !== 'object' || Array.isArray(input.parameters)) {
      return { error: 'overrides.parameters must be an object' };
    }
    overrides.parameters = input.parameters as Record<string, unknown>;
  }
  return { overrides };
}

function viewerFor(scopeKey: ScopeKey): PrivacyViewer {
  const [network, chatType] = scopeKey.split(':');
  return { scopeKey, network: network ?? 'unknown', chatType: (chatType as ChatType) ?? 'group' };
}

/**
 * 把 atoms 行还原成 `PrivacyWall.canRead` 需要的记录形状。
 * `canRead` 同时检查可见性、作用域和人格分区，
 * 其余字段按行原样映射，避免为了过墙而伪造一个"看起来可信"的对象。
 */
function atomRecordOf(row: Record<string, unknown>): AtomRecord {
  return {
    seq: Number(row.seq),
    id: String(row.id),
    kind: String(row.kind) as AtomRecord['kind'],
    scopeKey: String(row.scope_key) as ScopeKey,
    ...(row.persona_id != null ? { personaId: String(row.persona_id) } : {}),
    visibility: String(row.visibility) as AtomRecord['visibility'],
    content: String(row.content),
    anchors: String(row.anchors ?? '').split(/\s+/).filter(Boolean),
    meta: {},
    isActive: Number(row.is_active ?? 1) === 1,
    createdAt: Number(row.created_at),
  };
}

function error(status: number, message: string): StudioApiResponse {
  return { status, body: { error: message } };
}

/** 图谱节点标签上限：与既有的 `content.slice(0, 80)` 保持一致，避免前端二次截断。 */
const GRAPH_LABEL_MAX = 80;

/** 换行/连续空白压成单空格：图谱标签里出现换行会直接压线。 */
function cleanGraphText(raw: unknown): string {
  return String(raw ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * 把 `content` / `subject_key` 解析成可读人名：
 * 命中本群 `member_aliases`（uid → 昵称）则用昵称，否则原样返回。
 * 只做一次 `qq:` 前缀剥离，命中失败就保留原值——绝不做模糊匹配。
 */
function resolveGraphName(raw: unknown, aliasByUid: ReadonlyMap<string, string>): string | undefined {
  const value = cleanGraphText(raw);
  if (!value) return undefined;
  const direct = aliasByUid.get(value);
  if (direct) return direct;
  const stripped = value.replace(/^qq:/i, '').trim();
  return aliasByUid.get(stripped) ?? value;
}

function matchPath(pattern: string, actual: string): Record<string, string> | undefined {
  const a = pattern.split('/').filter(Boolean);
  const b = actual.split('/').filter(Boolean);
  if (a.length !== b.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < a.length; i += 1) {
    const seg = a[i]!;
    if (seg.startsWith(':')) {
      const decoded = decodePathSegment(b[i]!);
      if (decoded === undefined) return undefined;
      params[seg.slice(1)] = decoded;
    }
    else if (seg !== b[i]) return undefined;
  }
  return params;
}

function decodePathSegment(raw: string): string | undefined {
  try {
    const decoded = decodeURIComponent(raw);
    if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      return undefined;
    }
    return decoded;
  } catch {
    return undefined;
  }
}

function hasInvalidPathEncoding(pathname: string): boolean {
  return pathname.split('/').filter(Boolean).some((segment) => decodePathSegment(segment) === undefined);
}

function coreBlockFromRow(row: Record<string, unknown>): CoreBlock {
  return {
    scopeKey: String(row.scope_key) as ScopeKey,
    key: String(row.key),
    visibility: row.visibility as CoreBlock['visibility'],
    label: String(row.label),
    content: String(row.content),
    revision: Number(row.revision),
    updatedAt: Number(row.updated_at),
    meta: row.meta ? (JSON.parse(String(row.meta)) as Record<string, unknown>) : {},
  };
}

function traceFromRow(row: Record<string, unknown>): TurnTraceRecord {
  return {
    id: String(row.id),
    impulseId: String(row.impulse_id),
    scopeKey: String(row.scope_key) as ScopeKey,
    route: String(row.route) as TurnTraceRecord['route'],
    nodePath: JSON.parse(String(row.node_path)) as TurnTraceRecord['nodePath'],
    segmentTokens: JSON.parse(String(row.segment_tokens)) as TurnTraceRecord['segmentTokens'],
    promptTokens: Number(row.prompt_tokens),
    completionTokens: Number(row.completion_tokens),
    cachedTokens: Number(row.cached_tokens),
    ...(row.recall_debug ? { recallDebug: JSON.parse(String(row.recall_debug)) as TurnTraceRecord['recallDebug'] } : {}),
    gateDecisions: JSON.parse(String(row.gate_decisions)) as TurnTraceRecord['gateDecisions'],
    effects: JSON.parse(String(row.effects)) as TurnTraceRecord['effects'],
    impulse: JSON.parse(String(row.impulse_json)) as TurnTraceRecord['impulse'],
    ...(row.persona_id ? { personaId: String(row.persona_id) } : {}),
    parameters: JSON.parse(String(row.parameters_json)) as Record<string, unknown>,
    outcome: String(row.outcome) as TurnTraceRecord['outcome'],
    ...(row.error ? { error: String(row.error) } : {}),
    startedAt: Number(row.started_at),
    finishedAt: Number(row.finished_at),
  };
}


function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

interface NumericFieldRule {
  key: string;
  min: number;
  max: number;
  integer: boolean;
}

const PROACTIVE_BOOLEAN_FIELDS: Readonly<Record<string, readonly string[]>> = {
  '': ['enabled'],
  rhythm: ['enabled'],
  followUp: ['enabled'],
  unansweredQuestion: ['enabled'],
  memorySurprise: ['enabled'],
  interest: ['enabled'],
  icebreak: ['enabled'],
  judge: ['enabled', 'gateBySignals'],
  actions: ['allowReact', 'allowMeme', 'antiAssistantTone'],
  hush: ['enabled'],
};

const PROACTIVE_NUMERIC_FIELDS: Readonly<Record<string, readonly NumericFieldRule[]>> = {
  '': [
    { key: 'maxUnanswered', min: 0, max: 1000, integer: true },
    { key: 'cooldownMinutes', min: 0, max: 10080, integer: true },
    { key: 'hourlyQuota', min: 0, max: 1000, integer: true },
    { key: 'dailyQuota', min: 0, max: 10000, integer: true },
    { key: 'minScore', min: 0, max: 1, integer: false },
  ],
  rhythm: [
    { key: 'windowSec', min: 30, max: 1800, integer: true },
    { key: 'busyMsgsPerMin', min: 1, max: 60, integer: true },
    { key: 'minPauseSec', min: 0, max: 3600, integer: true },
    { key: 'maxPauseSec', min: 60, max: 86400, integer: true },
  ],
  followUp: [
    { key: 'minSilenceMinutes', min: 0, max: 10080, integer: true },
  ],
  unansweredQuestion: [
    { key: 'minSilenceSec', min: 0, max: 86400, integer: true },
    { key: 'boost', min: 0, max: 1, integer: false },
  ],
  memorySurprise: [
    { key: 'minRecallScore', min: 0.1, max: 1, integer: false },
    { key: 'dedupRecentMessages', min: 1, max: 50, integer: true },
    { key: 'boost', min: 0, max: 1, integer: false },
  ],
  interest: [
    { key: 'threshold', min: 0.2, max: 0.95, integer: false },
    { key: 'boost', min: 0, max: 1, integer: false },
  ],
  icebreak: [
    { key: 'minSilenceMinutes', min: 10, max: 10080, integer: true },
    { key: 'boost', min: 0, max: 1, integer: false },
  ],
  judge: [
    { key: 'maxRisk', min: 0, max: 5, integer: false },
  ],
  actions: [
    { key: 'reactDailyQuota', min: 0, max: 200, integer: true },
    { key: 'reactCooldownMinutes', min: 0, max: 1440, integer: true },
    { key: 'memeMinConfidence', min: 0, max: 1, integer: false },
    { key: 'chimeMaxChars', min: 20, max: 300, integer: true },
    { key: 'followUpMaxChars', min: 40, max: 600, integer: true },
  ],
  hush: [
    { key: 'windowSec', min: 30, max: 1800, integer: true },
    { key: 'cooldownMinutes', min: 10, max: 10080, integer: true },
    { key: 'maxMessageChars', min: 6, max: 80, integer: true },
  ],
};

function proactiveClock(value: unknown): boolean {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 && value <= 23;
  if (typeof value !== 'string') return false;
  const match = /^(\d{1,2})(?::00)?$/.exec(value.trim());
  if (!match) return false;
  const hour = Number(match[1]);
  return hour >= 0 && hour <= 23;
}

function validateProactiveSection(
  input: Record<string, unknown>,
  section: string,
  errors: string[],
): Record<string, unknown> | undefined {
  const raw = input[section];
  if (raw === undefined) return undefined;
  const value = plainRecord(raw);
  if (!value) {
    errors.push(`${section} must be an object`);
    return undefined;
  }
  for (const key of PROACTIVE_BOOLEAN_FIELDS[section] ?? []) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') {
      errors.push(`${section}.${key} must be boolean`);
    }
  }
  for (const rule of PROACTIVE_NUMERIC_FIELDS[section] ?? []) {
    const field = value[rule.key];
    if (field === undefined) continue;
    if (typeof field !== 'number' || !Number.isFinite(field) || (rule.integer && !Number.isInteger(field))) {
      errors.push(`${section}.${rule.key} must be ${rule.integer ? 'an integer' : 'a number'} ${rule.min}-${rule.max}`);
      continue;
    }
    if (field < rule.min || field > rule.max) {
      errors.push(`${section}.${rule.key} must be ${rule.min}-${rule.max}`);
    }
  }
  return value;
}

/**
 * 主动回复 2.0 配置白名单校验：已知字段严格拒绝非法类型/越界；
 * v1 未知识别字段直接丢弃，保存时始终落 2.0 归一化后的完整配置。
 */
function sanitizeProactiveConfig(raw: unknown): { config: ProactiveConfig } | { error: string } {
  const input = plainRecord(raw);
  if (!input) return { error: 'config required' };
  const errors: string[] = [];

  if (input.allowedScopes !== undefined) {
    if (!Array.isArray(input.allowedScopes)) {
      errors.push('allowedScopes must be an array');
    } else if (input.allowedScopes.length > 100) {
      errors.push('allowedScopes supports at most 100 entries');
    } else {
      for (const item of input.allowedScopes) {
        if (typeof item !== 'string' || !SAFE_SCOPE_KEY_RE.test(item.trim())) {
          errors.push('allowedScopes contains invalid scopeKey');
          break;
        }
      }
    }
  }
  if (input.timezone !== undefined) {
    if (typeof input.timezone !== 'string' || input.timezone.trim().length > 64) {
      errors.push('timezone must be a string up to 64 characters');
    }
  }
  if (input.suppressedUntil !== undefined && input.suppressedUntil !== null) {
    if (
      typeof input.suppressedUntil !== 'number'
      || !Number.isSafeInteger(input.suppressedUntil)
      || input.suppressedUntil < 0
    ) {
      errors.push('suppressedUntil must be null or a non-negative integer timestamp');
    }
  }
  if (input.quietHours !== undefined) {
    const quiet = plainRecord(input.quietHours);
    if (!quiet) {
      errors.push('quietHours must be {start,end}');
    } else {
      if (!proactiveClock(quiet.start) || !proactiveClock(quiet.end)) {
        errors.push('quietHours start/end must be hours 0-23');
      }
      if (quiet.timezone !== undefined) {
        if (typeof quiet.timezone !== 'string' || quiet.timezone.trim().length > 64) {
          errors.push('quietHours.timezone must be a string up to 64 characters');
        }
      }
    }
  }

  for (const key of PROACTIVE_BOOLEAN_FIELDS[''] ?? []) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') {
      errors.push(`${key} must be boolean`);
    }
  }
  for (const rule of PROACTIVE_NUMERIC_FIELDS[''] ?? []) {
    const value = input[rule.key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || (rule.integer && !Number.isInteger(value))) {
      errors.push(`${rule.key} must be ${rule.integer ? 'an integer' : 'a number'} ${rule.min}-${rule.max}`);
    } else if (value < rule.min || value > rule.max) {
      errors.push(`${rule.key} must be ${rule.min}-${rule.max}`);
    }
  }

  const sections = new Map<string, Record<string, unknown> | undefined>();
  for (const section of [
    'rhythm',
    'followUp',
    'unansweredQuestion',
    'memorySurprise',
    'interest',
    'icebreak',
    'judge',
    'actions',
    'hush',
  ]) {
    sections.set(section, validateProactiveSection(input, section, errors));
  }

  const rhythm = sections.get('rhythm');
  if (
    rhythm &&
    typeof rhythm.minPauseSec === 'number' &&
    typeof rhythm.maxPauseSec === 'number' &&
    rhythm.maxPauseSec < rhythm.minPauseSec
  ) {
    errors.push('rhythm.maxPauseSec must be greater than or equal to rhythm.minPauseSec');
  }
  if (rhythm?.busyAction !== undefined && rhythm.busyAction !== 'silent' && rhythm.busyAction !== 'react_only') {
    errors.push('rhythm.busyAction must be silent or react_only');
  }

  const interest = sections.get('interest');
  if (interest?.matcher !== undefined && interest.matcher !== 'auto' && interest.matcher !== 'keyword') {
    errors.push('interest.matcher must be auto or keyword');
  }
  if (interest?.topics !== undefined) {
    if (!Array.isArray(interest.topics)) {
      errors.push('interest.topics must be an array');
    } else if (interest.topics.length > 30) {
      errors.push('interest.topics supports at most 30 entries');
    } else {
      for (const topic of interest.topics) {
        if (typeof topic !== 'string' || topic.trim().length < 1 || topic.trim().length > 40) {
          errors.push('interest.topics entries must be strings of 1-40 characters');
          break;
        }
      }
    }
  }

  const judge = sections.get('judge');
  if (judge?.mode !== undefined && judge.mode !== 'worth' && judge.mode !== 'risk') {
    errors.push('judge.mode must be worth or risk');
  }

  const actions = sections.get('actions');
  if (actions?.reactEmojiIds !== undefined) {
    if (!Array.isArray(actions.reactEmojiIds)) {
      errors.push('actions.reactEmojiIds must be an array');
    } else if (actions.reactEmojiIds.length > 20) {
      errors.push('actions.reactEmojiIds supports at most 20 entries');
    } else {
      for (const emoji of actions.reactEmojiIds) {
        if (typeof emoji !== 'string' || emoji.trim().length < 1 || emoji.trim().length > 64) {
          errors.push('actions.reactEmojiIds entries must be strings of 1-64 characters');
          break;
        }
      }
    }
  }

  const hush = sections.get('hush');
  if (hush?.keywords !== undefined) {
    if (!Array.isArray(hush.keywords)) {
      errors.push('hush.keywords must be an array');
    } else if (hush.keywords.length > 40) {
      errors.push('hush.keywords supports at most 40 entries');
    } else {
      for (const keyword of hush.keywords) {
        if (typeof keyword !== 'string' || keyword.trim().length < 1 || keyword.trim().length > 20) {
          errors.push('hush.keywords entries must be strings of 1-20 characters');
          break;
        }
      }
    }
  }

  if (errors.length > 0) return { error: errors[0]! };
  return { config: normalizeProactiveConfig(input) };
}

export function createCognitiveApi(options: CognitiveApiOptions): StudioApi {
  const { db } = options;
  const privacy = createPrivacyWall(db);
  const cognitive = options.cognitive ?? createCognitiveLedger(db);
  const recall = options.recall ?? createRecallService(db);
  const graph = options.graph ?? createExplicitStateGraph();

  function graphPayload(request: StudioApiRequest): StudioApiResponse {
    const scopeKey = text(request.query?.scopeKey);
    if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
    const hops = CLAMP(request.query?.hops, 1, 2, 1);
    const maxNodes = CLAMP(request.query?.maxNodes, 1, 300, 100);
    const atSeq = request.query?.atSeq === undefined ? undefined : Number(request.query.atSeq);
    const viewer = viewerFor(scopeKey as ScopeKey);
    const clause = privacy.clause(viewer, 'a');
    // 本群别名映射：严格 `scope_key = ?`，绝不跨群读取成员昵称。
    // `ORDER BY last_seen DESC` + 首见即锁，保证同一 uid 取最近一次使用的昵称。
    const aliasByUid = new Map<string, string>();
    const aliasRows = db
      .prepare(
        `SELECT uid, alias FROM member_aliases
         WHERE scope_key = ? ORDER BY last_seen DESC LIMIT 500`,
      )
      .all(scopeKey) as Array<{ uid: string; alias: string }>;
    for (const row of aliasRows) {
      const uid = String(row.uid ?? '').trim();
      const alias = String(row.alias ?? '').trim();
      if (uid && alias && !aliasByUid.has(uid)) aliasByUid.set(uid, alias);
    }
    const atFilter = Number.isFinite(atSeq) ? ' AND a.seq <= ?' : '';
    // Space Lens 优先选“有边节点 + claim/实体锚点”，再用近期孤立节点填满额度。
    // 这样大群不会被最近的 utterance 占满导致图谱看不到关系。
    const totalNodes = Number(
      (db.prepare(
        `SELECT COUNT(*) AS c FROM atoms a WHERE a.scope_key = ?${atFilter} AND ${clause.sql}`,
      ).get(scopeKey, ...(Number.isFinite(atSeq) ? [atSeq] : []), ...clause.params) as { c: number }).c,
    );
    // atSeq 滑块的合法上界：不受 maxNodes 截断影响。
    const maxSeq = Number(
      (db.prepare(
        `SELECT COALESCE(MAX(a.seq), 0) AS seq FROM atoms a WHERE a.scope_key = ? AND ${clause.sql}`,
      ).get(scopeKey, ...clause.params) as { seq: number }).seq,
    );
    const rows = db.prepare(
      `SELECT a.*,
        CASE WHEN EXISTS (SELECT 1 FROM links l WHERE l.src_id = a.id OR l.dst_id = a.id) THEN 1 ELSE 0 END AS has_edge
       FROM atoms a
       WHERE a.scope_key = ?${atFilter} AND ${clause.sql}
       ORDER BY has_edge DESC,
         CASE
           WHEN a.meta LIKE '%"entityAnchor":true%' THEN 0
           WHEN a.kind = 'claim' THEN 1
           ELSE 2
         END,
         a.seq DESC
       LIMIT ?`,
    ).all(scopeKey, ...(Number.isFinite(atSeq) ? [atSeq] : []), ...clause.params, maxNodes + 1) as Array<Record<string, unknown>>;
    let truncated = rows.length > maxNodes;
    const visibleRows = rows.slice(0, maxNodes);
    const ids = new Set(visibleRows.map((row) => String(row.id)));
    let links: Array<Record<string, unknown>> = [];
    if (ids.size > 0) {
      const placeholders = [...ids].map(() => '?').join(',');
      links = db.prepare(
        `SELECT l.* FROM links l
         JOIN atoms s ON s.id = l.src_id
         JOIN atoms d ON d.id = l.dst_id
         WHERE (l.src_id IN (${placeholders}) OR l.dst_id IN (${placeholders}))
         ORDER BY l.seq`,
      ).all(...ids, ...ids) as Array<Record<string, unknown>>;
    }
    if (hops === 2) {
      const neighborIds = new Set<string>();
      for (const link of links) {
        const src = String(link.src_id), dst = String(link.dst_id);
        if (ids.has(src) && !ids.has(dst)) neighborIds.add(dst);
        if (ids.has(dst) && !ids.has(src)) neighborIds.add(src);
      }
      if (neighborIds.size > 0) {
        const placeholders = [...neighborIds].map(() => '?').join(',');
        // 邻居是 2 跳扩展，同样受时间回溯约束：漏掉 atFilter 会把 atSeq 之后的未来节点混进历史视图。
        const neighbors = db.prepare(
          `SELECT a.* FROM atoms a WHERE a.id IN (${placeholders})${atFilter} AND ${clause.sql} ORDER BY a.seq DESC LIMIT ?`,
        ).all(...neighborIds, ...(Number.isFinite(atSeq) ? [atSeq] : []), ...clause.params, Math.max(0, maxNodes - visibleRows.length)) as Array<Record<string, unknown>>;
        for (const row of neighbors) {
          if (visibleRows.length >= maxNodes) { truncated = true; break; }
          visibleRows.push(row);
          ids.add(String(row.id));
        }
      }
    }
    const finalIds = new Set(visibleRows.map((row) => String(row.id)));
    links = links.filter((link) => finalIds.has(String(link.src_id)) && finalIds.has(String(link.dst_id)));
    // 度数：只统计**当前返回集合内**的连边，供前端按 `mapData(degree, …)` 放大节点。
    const degreeByNode = new Map<string, number>();
    for (const link of links) {
      const src = String(link.src_id);
      const dst = String(link.dst_id);
      degreeByNode.set(src, (degreeByNode.get(src) ?? 0) + 1);
      degreeByNode.set(dst, (degreeByNode.get(dst) ?? 0) + 1);
    }
    return {
      status: 200,
      body: {
        nodes: visibleRows.map((row) => {
          const id = String(row.id);
          const entityAnchor = String(row.meta ?? '').includes('"entityAnchor":true');
          const subjectName = resolveGraphName(row.subject_key, aliasByUid);
          // 实体锚点：`content` 本身即实体名，命中本群别名则换成群昵称，再退到 `subject_key`；
          // 其余类型：展示清洗换行后的正文摘要。两者皆空时才留空，由前端兜底 `类型 #seq`。
          const labelSource = entityAnchor
            ? resolveGraphName(row.content, aliasByUid) ?? cleanGraphText(row.subject_key)
            : cleanGraphText(row.content) || cleanGraphText(row.subject_key);
          return {
            id,
            atomId: id,
            label: labelSource.slice(0, GRAPH_LABEL_MAX),
            ...(subjectName ? { subjectName } : {}),
            kind: row.kind,
            scopeKey: row.scope_key,
            visibility: row.visibility,
            seq: Number(row.seq),
            isActive: Number(row.is_active) === 1,
            entityAnchor,
            hasEdge: Number(row.has_edge) === 1,
            degree: degreeByNode.get(id) ?? 0,
            createdAt: Number(row.created_at),
            ...(row.media_sha256 ? { mediaSha256: String(row.media_sha256) } : {}),
          };
        }),
        edges: links.map((link) => ({
          id: String(link.seq),
          linkId: String(link.seq),
          src: String(link.src_id),
          dst: String(link.dst_id),
          relation: String(link.relation),
          kind: String(link.relation),
          weight: Number(link.weight),
          ...(link.evidence ? { evidence: String(link.evidence) } : {}),
        })),
        meta: { hops, maxNodes, truncated, totalNodes, maxSeq, ...(Number.isFinite(atSeq) ? { atSeq } : {}) },
      },
    };
  }

  function evidencePayload(atomId: string, scopeKey: string): StudioApiResponse {
    // 作用域是授权依据，不是筛选条件：缺参数直接拒，绝不能退化成"读全库"。
    if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
    const viewer = viewerFor(scopeKey as ScopeKey);
    const row = db.prepare('SELECT * FROM atoms WHERE id = ?').get(atomId) as Record<string, unknown> | undefined;
    if (!row) return error(404, 'atom not found');
    const self = atomRecordOf(row);
    // 双条件：请求作用域必须就是该原子的作用域，且必须通过隐私墙（visibility + scope_key）。
    if (self.scopeKey !== scopeKey || !privacy.canRead(viewer, self)) {
      return error(403, 'atom is not visible in this scope');
    }
    let meta: Record<string, unknown> = {};
    try {
      const parsed = row.meta ? JSON.parse(String(row.meta)) : {};
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
    } catch {
      meta = {};
    }
    const atom = {
      id: String(row.id), kind: row.kind, scopeKey: row.scope_key, visibility: row.visibility,
      content: String(row.content), seq: Number(row.seq), createdAt: Number(row.created_at), meta,
      ...(typeof meta.confidence === 'number' ? { confidence: meta.confidence } : {}),
      ...(row.media_sha256 ? { mediaSha256: String(row.media_sha256) } : {}),
    };
    const links = db.prepare('SELECT * FROM links WHERE src_id = ? OR dst_id = ? ORDER BY seq').all(atomId, atomId) as Array<Record<string, unknown>>;
    const evidence = links
      .filter((link) => link.src_id === atomId && link.relation === 'DERIVED_FROM')
      .map((link) => {
        const source = db.prepare('SELECT * FROM atoms WHERE id = ?').get(String(link.dst_id)) as Record<string, unknown> | undefined;
        if (!source) return undefined;
        // 证据原文再校验一次：跨作用域的 DERIVED_FROM 内容一律不返回。
        if (!privacy.canRead(viewer, atomRecordOf(source))) return undefined;
        return {
          atomId: String(source.id),
          content: String(source.content),
          relation: String(link.relation),
          linkId: String(link.seq),
        };
      })
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    const supersedes = links
      .filter((link) => link.dst_id === atomId && link.relation === 'SUPERSEDES')
      .map((link) => ({ linkId: String(link.seq), src: link.src_id, dst: link.dst_id, relation: link.relation }));
    return { status: 200, body: { atom, evidence, supersedes } };
  }

  function documentKeywords(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean).slice(0, 32);
  }

  function documentSources(value: unknown, scopeKey: ScopeKey, viewer: PrivacyViewer): string[] | StudioApiResponse {
    if (!Array.isArray(value)) return [];
    const ids: string[] = [];
    for (const item of value.slice(0, 32)) {
      if (typeof item !== 'string' || !item.trim()) continue;
      const atom = cognitive.getAtom(item.trim());
      if (!atom) return error(400, 'sourceAtomId not found');
      if (atom.scopeKey !== scopeKey || !cognitive.privacy.canRead(viewer, atom)) {
        return error(403, 'sourceAtomId is outside this scope');
      }
      ids.push(atom.id);
    }
    return ids;
  }

  function visibilityOf(value: unknown, scopeKey: ScopeKey): Visibility | undefined {
    if (value === 'public' || value === 'group_shared' || value === 'private') return value;
    if (value !== undefined && value !== null && value !== '') return undefined;
    return scopeKey.includes(':group:') ? 'group_shared' : 'private';
  }

  function claimPayload(request: StudioApiRequest): StudioApiResponse {
    const body = request.body ?? {};
    const scopeKey = text(body.scopeKey) as ScopeKey;
    if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
    const content = text(body.content).trim();
    if (!content) return error(400, 'content is required');
    if (content.length > 4000) return error(400, 'content is too long (max 4000)');
    const viewer = viewerFor(scopeKey);
    const sources = documentSources(body.sourceAtomIds, scopeKey, viewer);
    if (!Array.isArray(sources)) return sources;
    const anchors = documentKeywords(body.anchors);
    const supersedeAtomId = text(body.supersedeAtomId).trim();

    if (supersedeAtomId) {
      const target = cognitive.getAtom(supersedeAtomId);
      if (!target) return error(404, 'supersedeAtomId not found');
      if (target.scopeKey !== scopeKey || !cognitive.privacy.canRead(viewer, target)) {
        return error(403, 'supersedeAtomId is outside this scope');
      }
      if (target.kind !== 'claim') return error(400, 'supersedeAtomId must reference a claim');
      if (!target.isActive) return error(409, 'supersedeAtomId is already inactive');
      if (!target.subjectKey) return error(400, 'target claim has no subjectKey');
      try {
        const result = cognitive.supersede({
          scopeKey,
          visibility: target.visibility,
          content,
          subjectKey: target.subjectKey,
          ...(anchors.length > 0 ? { anchors } : {}),
          ...(sources.length > 0 ? { sourceAtomIds: sources } : {}),
          targetAtomId: target.id,
          evidence: 'manual claim via Studio',
        });
        options.backfill?.kick(result.claim.seq);
        return {
          status: 200,
          body: { atom: result.claim, superseded: result.superseded, links: result.edges },
        };
      } catch (err) {
        return error(409, err instanceof Error ? err.message : 'supersede failed');
      }
    }

    const visibility = visibilityOf(body.visibility, scopeKey);
    if (!visibility) return error(400, 'invalid visibility');
    if (!visibilityReadableInScope(scopeKey, visibility)) {
      return error(400, 'visibility is not readable in this scope');
    }
    const subjectKey = text(body.subjectKey).trim()
      || `manual:${crypto.createHash('sha1').update(`${scopeKey}\0${content}`).digest('hex').slice(0, 16)}`;
    try {
      const atom = cognitive.appendClaim({
        scopeKey,
        visibility,
        content,
        subjectKey,
        ...(anchors.length > 0 ? { anchors } : {}),
        ...(sources.length > 0 ? { sourceAtomIds: sources } : {}),
        meta: { manual: true, source: 'studio' },
      });
      options.backfill?.kick(atom.seq);
      return { status: 200, body: { atom, superseded: [], links: [] } };
    } catch (err) {
      return error(400, err instanceof Error ? err.message : 'claim write failed');
    }
  }

  /**
   * 手工遗忘：只走 `SUPERSEDES + tombstone`，绝不物理删除 atoms。
   * 返回 linkId 供前端提示与二次确认回滚；tombstone 自身保持 inactive，不会重新进入召回。
   */
  function forgetPayload(request: StudioApiRequest, atomId: string): StudioApiResponse {
    const body = request.body ?? {};
    const scopeKey = text(body.scopeKey || request.query?.scopeKey) as ScopeKey;
    if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
    const row = db.prepare('SELECT * FROM atoms WHERE id = ?').get(atomId) as Record<string, unknown> | undefined;
    if (!row) return error(404, 'atom not found');
    const self = atomRecordOf(row);
    // 与 evidence 同一授权口径：作用域必须精确匹配，且必须过隐私墙（visibility + scope_key）。
    if (self.scopeKey !== scopeKey || !privacy.canRead(viewerFor(scopeKey), self)) {
      return error(403, 'atom is not visible in this scope');
    }
    if (self.kind !== 'claim') return error(400, 'only claims can be forgotten');
    const reason = text(body.reason).trim().slice(0, 200);
    try {
      const result = cognitive.forgetClaim({
        atomId,
        scopeKey,
        ...(reason ? { reason } : {}),
      });
      const link = result.edges.find((edge) => edge.relation === 'SUPERSEDES');
      return {
        status: 200,
        body: {
          ok: true,
          atomId,
          linkId: link ? String(link.seq) : '',
          tombstoneAtomId: result.claim.id,
          tombstoneSeq: result.claim.seq,
          supersededAt: result.claim.supersededAt ?? null,
        },
      };
    } catch (err) {
      return error(409, err instanceof Error ? err.message : 'forget failed');
    }
  }

  async function distillPayload(request: StudioApiRequest): Promise<StudioApiResponse> {
    const scopeKey = text(request.body?.scopeKey) as ScopeKey;
    if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
    if (!options.distiller) {
      return {
        status: 200,
        body: {
          ok: false,
          skipped: 'unavailable',
          message: '未配置记忆蒸馏模型：请在「模型与路由」为 distill 绑定模型后再试。',
        },
      };
    }
    try {
      const result = await options.distiller.distill(scopeKey);
      if (result.claims + result.supersedes > 0) options.backfill?.kick();
      const message = result.ok
        ? `蒸馏完成：处理 ${result.processed} 条，新增 ${result.claims} 条，更替 ${result.supersedes} 条。`
        : result.skipped === 'empty'
          ? '没有待蒸馏的新消息。'
          : result.skipped === 'budget'
            ? '今日蒸馏预算已用尽，请明日再试。'
            : result.skipped === 'backoff'
              ? '蒸馏正在退避窗口内，请稍后再试。'
              : `蒸馏失败：${result.error ?? '未知错误'}`;
      return { status: 200, body: { ...result, message } };
    } catch (err) {
      return { status: 200, body: { ok: false, error: err instanceof Error ? err.message : String(err), message: '蒸馏失败，请查看服务端日志。' } };
    }
  }

  function membersPayload(request: StudioApiRequest): StudioApiResponse {
    const scopeKey = text(request.query?.scopeKey) as ScopeKey;
    if (!SCOPE_RE.test(scopeKey) || !scopeKey.includes(':group:')) return error(400, 'group scopeKey is required');
    return { status: 200, body: { members: cognitive.listGroupMembers(scopeKey) } };
  }

  function revokeMemberPayload(request: StudioApiRequest): StudioApiResponse {
    const body = request.body ?? {};
    const scopeKey = text(body.scopeKey || request.query?.scopeKey) as ScopeKey;
    if (!SCOPE_RE.test(scopeKey) || !scopeKey.includes(':group:')) return error(400, 'group scopeKey is required');
    const uid = text(body.uid || request.query?.uid).trim();
    if (!uid) return error(400, 'uid is required');
    const removed = cognitive.withdrawGroupMembership(uid, scopeKey);
    return { status: 200, body: { ok: true, removed } };
  }

  function healthPayload(request: StudioApiRequest): StudioApiResponse {
    const scopeKey = text(request.query?.scopeKey) as ScopeKey;
    if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
    const health = cognitive.scopeHealth(scopeKey);
    return {
      status: 200,
      body: {
        ...health,
        backfill: {
          available: Boolean(options.backfill),
          running: options.backfill?.running === true,
        },
      },
    };
  }

  return {
    routes: COGNITIVE_ROUTES,
    async handle(request: StudioApiRequest): Promise<StudioApiResponse> {
      if (hasInvalidPathEncoding(request.path)) return error(400, 'invalid path encoding');
      const route = COGNITIVE_ROUTES.find((item) => item.method === request.method && matchPath(item.path, request.path));
      if (!route) {
        const methodMismatch = COGNITIVE_ROUTES.some((item) => matchPath(item.path, request.path));
        return error(methodMismatch ? 405 : 404, methodMismatch ? 'method not allowed' : 'route not found');
      }
      const params = matchPath(route.path, request.path) ?? {};
      switch (`${route.method} ${route.path}`) {
        case 'GET /api/cognitive/graph':
          return graphPayload(request);
        case 'GET /api/cognitive/atoms/:id/evidence':
          return evidencePayload(params.id ?? '', text(request.query?.scopeKey));
        case 'POST /api/cognitive/supersede/:linkId/rollback': {
          const seq = Number(params.linkId);
          if (!Number.isInteger(seq) || seq <= 0) return error(400, 'linkId must be a positive integer');
          // 回滚是写操作：必须指明作用域，且只能回滚该作用域内的 SUPERSEDES 边。
          const scopeKey = text(request.body?.scopeKey) || text(request.query?.scopeKey);
          if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
          const link = db
            .prepare('SELECT seq, relation, scope_key, src_id, dst_id FROM links WHERE seq = ?')
            .get(seq) as { seq: number; relation: string; scope_key: string; src_id: string; dst_id: string } | undefined;
          if (!link) return error(404, 'link not found');
          if (link.relation !== 'SUPERSEDES') return error(400, 'only SUPERSEDES links can be rolled back');
          if (link.scope_key !== scopeKey) return error(403, 'link is not in this scope');
          const viewer = viewerFor(scopeKey as ScopeKey);
          const source = cognitive.getAtom(link.src_id);
          const target = cognitive.getAtom(link.dst_id);
          if (!source || !target || !privacy.canRead(viewer, source) || !privacy.canRead(viewer, target)) {
            return error(403, 'link is not visible in this scope');
          }
          const result = rollbackSupersede(db, seq);
          return { status: 200, body: { ok: result.restored, result } };
        }
        case 'GET /api/cognitive/scopes': {
          // LIMIT 必须有：atoms 是 append-only，无界 GROUP BY 会在请求线程里同步阻塞事件循环。
          const rows = db.prepare(
            `SELECT scope_key, COUNT(*) AS atoms, MAX(created_at) AS lastAt FROM atoms
             WHERE persona_id IS NULL AND scope_key NOT GLOB 'persona:*'
             GROUP BY scope_key ORDER BY lastAt DESC LIMIT 200`,
          ).all() as Array<{ scope_key: string; atoms: number; lastAt: number }>;
          return { status: 200, body: { scopes: rows.map((row) => ({ scopeKey: row.scope_key, atoms: Number(row.atoms), lastAt: Number(row.lastAt) })) } };
        }
        case 'GET /api/cognitive/core-blocks': {
          // 核心块是高敏画像（群概况/成员画像）：必须指明作用域，不能退化成全库读取。
          const scopeKey = text(request.query?.scopeKey);
          if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
          const viewer = viewerFor(scopeKey as ScopeKey);
          const clause = privacy.clause(viewer, 'b');
          const rows = db
            .prepare(`SELECT b.* FROM core_blocks b WHERE b.scope_key = ? AND ${clause.sql} ORDER BY b.key`)
            .all(scopeKey, ...clause.params) as Array<Record<string, unknown>>;
          return { status: 200, body: { blocks: rows.map(coreBlockFromRow) } };
        }
        case 'PUT /api/cognitive/core-blocks': {
          const body = request.body ?? {};
          const scopeKey = text(body.scopeKey);
          const key = text(body.key).trim();
          if (!SCOPE_RE.test(scopeKey) || !CORE_BLOCK_KEY_RE.test(key)) return error(400, 'scopeKey/key required');
          const meta = coreBlockMeta(body.meta);
          if (!meta) return error(400, 'meta must be a JSON object');
          if (JSON.stringify(meta).length > 16_384) return error(400, 'meta is too large (max 16KB)');
          const visibility = coreBlockVisibility(body.visibility, scopeKey);
          if (!visibility) return error(400, 'invalid visibility');
          if (!visibilityReadableInScope(scopeKey, visibility)) {
            return error(400, 'visibility is not readable in this scope');
          }
          const content = text(body.content);
          if (content.length > 20_000) return error(400, 'content is too long (max 20000)');
          const label = (text(body.label).trim() || key).slice(0, 120);
          const expected = body.expectedRevision === undefined ? undefined : Number(body.expectedRevision);
          if (expected !== undefined && (!Number.isInteger(expected) || expected < 0)) {
            return error(400, 'expectedRevision must be a non-negative integer');
          }
          try {
            const block = cognitive.coreBlocks.upsert({
              scopeKey: scopeKey as ScopeKey,
              key,
              visibility,
              label,
              content,
              meta,
              ...(expected !== undefined ? { expectedRevision: expected } : {}),
            });
            return { status: 200, body: { block } };
          } catch (err) {
            const message = err instanceof Error ? err.message : 'core block write failed';
            return /revision conflict/.test(message) ? error(409, 'revision conflict') : error(400, message);
          }
        }
        case 'DELETE /api/cognitive/core-blocks': {
          const body = request.body ?? {};
          const scopeKey = text(body.scopeKey || request.query?.scopeKey);
          const key = text(body.key || request.query?.key).trim();
          if (!SCOPE_RE.test(scopeKey) || !CORE_BLOCK_KEY_RE.test(key)) return error(400, 'scopeKey/key required');
          const viewer = viewerFor(scopeKey as ScopeKey);
          const clause = privacy.clause(viewer, 'b');
          const visible = db
            .prepare(`SELECT 1 AS hit FROM core_blocks b WHERE b.scope_key = ? AND b.key = ? AND ${clause.sql}`)
            .get(scopeKey, key, ...clause.params);
          if (!visible) {
            const exists = db
              .prepare('SELECT 1 AS hit FROM core_blocks WHERE scope_key = ? AND key = ?')
              .get(scopeKey, key);
            return exists ? error(403, 'core block is not visible in this scope') : error(404, 'core block not found');
          }
          const removed = cognitive.coreBlocks.remove(scopeKey as ScopeKey, key);
          return { status: 200, body: { ok: removed, key } };
        }
        case 'GET /api/cognitive/metrics': {
          const scopeKey = text(request.query?.scopeKey);
          if (scopeKey && !SCOPE_RE.test(scopeKey)) return error(400, 'invalid scopeKey');
          const days = CLAMP(request.query?.days, 1, 365, 7);
          const since = Date.now() - days * 24 * 60 * 60 * 1000;
          const rows = db.prepare(
            `SELECT id, outcome, started_at, segment_tokens, cached_tokens, prompt_tokens, completion_tokens
             FROM turn_traces WHERE outcome != 'replayed' AND started_at >= ?
             ${scopeKey ? 'AND scope_key = ?' : ''}
             ORDER BY started_at DESC LIMIT 20000`,
          ).all(...(scopeKey ? [since, scopeKey] : [since])) as Array<Record<string, unknown>>;
          const samples = rows.reverse().map((row) => ({
            traceId: String(row.id),
            outcome: String(row.outcome),
            startedAt: Number(row.started_at),
            segmentTokens: JSON.parse(String(row.segment_tokens)) as TurnTraceRecord['segmentTokens'],
            cachedTokens: Number(row.cached_tokens),
            promptTokens: Number(row.prompt_tokens),
            completionTokens: Number(row.completion_tokens),
          }));
          const totals = samples.reduce(
            (acc, sample) => ({
              cachedTokens: acc.cachedTokens + sample.cachedTokens,
              promptTokens: acc.promptTokens + sample.promptTokens,
              completionTokens: acc.completionTokens + sample.completionTokens,
            }),
            { cachedTokens: 0, promptTokens: 0, completionTokens: 0 },
          );
          return { status: 200, body: { samples, totals } };
        }
        case 'POST /api/cognitive/recall-sandbox': {
          const body = request.body ?? {};
          const scopeKey = text(body.scopeKey);
          if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
          const queryText = text(body.text);
          // 沙盒必须复刻真实召回：有嵌入模型就补上向量，否则热/冷两路恒空，用户会误判"向量召回坏了"。
          let embedding: Float32Array | undefined;
          if (options.embedQuery && queryText.trim()) {
            try {
              const vector = await options.embedQuery(queryText);
              if (vector instanceof Float32Array && vector.length > 0) embedding = vector;
            } catch {
              // 嵌入侧失败不阻断沙盒：降级为 fts/graph/alias 三路，并在响应体里如实标注。
              embedding = undefined;
            }
          }
          const embeddingAvailable = embedding !== undefined;
          const result = recall.recall({
            scopeKey: scopeKey as ScopeKey,
            viewer: viewerFor(scopeKey as ScopeKey),
            text: queryText,
            limit: CLAMP(body.limit, 1, 50, 8),
            ...(embedding ? { embedding } : {}),
          });
          return { status: 200, body: { ...result, embeddingAvailable } };
        }
        case 'GET /api/cognitive/proactive': {
          const scopeKey = text(request.query?.scopeKey);
          if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
          const viewer = viewerFor(scopeKey as ScopeKey);
          const clause = privacy.clause(viewer, 'a');
          const configRow = db.prepare('SELECT config_json FROM proactive_config WHERE scope_key = ?').get(scopeKey) as { config_json: string } | undefined;
          let config: ProactiveConfig | null = null;
          if (configRow) {
            try {
              config = normalizeProactiveConfig(JSON.parse(configRow.config_json));
            } catch {
              config = normalizeProactiveConfig({});
            }
          }
          const effective = config ?? normalizeProactiveConfig({});
          const feedbackRows = db.prepare(
            "SELECT status, COUNT(*) AS count FROM proactive_feedback WHERE scope_key = ? GROUP BY status",
          ).all(scopeKey) as Array<{ status: string; count: number }>;
          const latest = db.prepare(
            `SELECT value_multiplier FROM proactive_feedback
             WHERE scope_key = ? AND action_tier != 'react'
             ORDER BY delivered_at DESC, id DESC LIMIT 1`,
          ).get(scopeKey) as { value_multiplier: number } | undefined;
          const lastAction = db.prepare(
            `SELECT action_tier FROM proactive_feedback
             WHERE scope_key = ? ORDER BY delivered_at DESC, id DESC LIMIT 1`,
          ).get(scopeKey) as { action_tier: string } | undefined;
          const now = Date.now();
          const lastHuman = db.prepare(
            `SELECT a.created_at FROM atoms a
             WHERE a.scope_key = ? AND a.kind = 'utterance' AND a.author_id IS NOT NULL AND ${clause.sql}
             ORDER BY a.seq DESC LIMIT 1`,
          ).get(scopeKey, ...clause.params) as { created_at: number } | undefined;
          const lastBot = db.prepare(
            `SELECT a.created_at FROM atoms a
             WHERE a.scope_key = ? AND a.kind = 'utterance' AND json_valid(a.meta)
               AND json_extract(a.meta, '$.source') = 'reply.send' AND ${clause.sql}
             ORDER BY a.seq DESC LIMIT 1`,
          ).get(scopeKey, ...clause.params) as { created_at: number } | undefined;
          const quota = db.prepare(
            `SELECT
               SUM(CASE WHEN action_tier != 'react' AND delivered_at >= ? THEN 1 ELSE 0 END) AS lastHour,
               SUM(CASE WHEN action_tier != 'react' AND delivered_at >= ? THEN 1 ELSE 0 END) AS lastDay,
               SUM(CASE WHEN action_tier != 'react' AND status = 'sent' AND delivered_at >= ? THEN 1 ELSE 0 END) AS unanswered,
               SUM(CASE WHEN action_tier = 'react' AND delivered_at >= ? THEN 1 ELSE 0 END) AS reactDay,
               SUM(CASE WHEN status = 'hushed' AND delivered_at >= ? THEN 1 ELSE 0 END) AS hushedDay
             FROM proactive_feedback WHERE scope_key = ?`,
          ).get(
            now - 3_600_000,
            now - 86_400_000,
            now - 86_400_000,
            now - 86_400_000,
            now - 86_400_000,
            scopeKey,
          ) as {
            lastHour: number | null;
            lastDay: number | null;
            unanswered: number | null;
            reactDay: number | null;
            hushedDay: number | null;
          } | undefined;
          const cooldown = Math.max(0, effective.cooldownMinutes ?? 30);
          const minSilence = Math.max(0, effective.followUp?.minSilenceMinutes ?? 20);
          const nextAllowedAt = Math.max(
            now,
            (lastBot?.created_at ?? 0) + cooldown * 60_000,
            (lastHuman?.created_at ?? 0) + minSilence * 60_000,
          );
          const directiveRows = db.prepare(
            `SELECT a.id, a.directive_json FROM atoms a
             WHERE a.scope_key = ? AND a.kind = 'directive' AND a.is_active = 1 AND ${clause.sql}
             ORDER BY a.seq DESC LIMIT 10`,
          ).all(scopeKey, ...clause.params) as Array<{ id: string; directive_json: string | null }>;
          const pendingDirectives = directiveRows.map((row) => {
            let directive: Record<string, unknown> = {};
            try { directive = row.directive_json ? JSON.parse(row.directive_json) as Record<string, unknown> : {}; } catch { directive = {}; }
            return {
              atomId: row.id,
              dueAt: Number(directive.dueAt ?? 0),
              reason: String(directive.reason ?? '跟进'),
              status: String(directive.status ?? 'pending'),
            };
          }).filter((item) => item.status === 'pending' || item.status === 'sending');
          return {
            status: 200,
            body: {
              config,
              feedback: {
                sent: feedbackRows.find((row) => row.status === 'sent')?.count ?? 0,
                replied: feedbackRows.find((row) => row.status === 'replied')?.count ?? 0,
                ignored: feedbackRows.find((row) => row.status === 'ignored')?.count ?? 0,
                hushed: feedbackRows.find((row) => row.status === 'hushed')?.count ?? 0,
                valueMultiplier: latest?.value_multiplier ?? 1,
              },
              telemetry: {
                valueMultiplier: latest?.value_multiplier ?? 1,
                lastHumanAt: lastHuman?.created_at ?? null,
                lastBotAt: lastBot?.created_at ?? null,
                unansweredCount: Number(quota?.unanswered ?? 0),
                sentLastHour: Number(quota?.lastHour ?? 0),
                sentLast24h: Number(quota?.lastDay ?? 0),
                hourlyQuota: Math.max(0, effective.hourlyQuota ?? 3),
                dailyQuota: Math.max(0, effective.dailyQuota ?? 12),
                nextAllowedAt,
                pendingDirectives,
                hushedCount24h: Number(quota?.hushedDay ?? 0),
                reactSentLast24h: Number(quota?.reactDay ?? 0),
                reactDailyQuota: Math.max(0, effective.actions?.reactDailyQuota ?? 15),
                suppressedUntil: config?.suppressedUntil ?? null,
                lastActionTier: lastAction?.action_tier ?? null,
              },
            },
          };
        }
        case 'PUT /api/cognitive/proactive': {
          const body = request.body ?? {};
          const scopeKey = text(body.scopeKey);
          if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
          const sanitized = sanitizeProactiveConfig(body.config);
          if ('error' in sanitized) return error(400, sanitized.error);
          db.prepare(
            `INSERT INTO proactive_config (scope_key, config_json, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(scope_key) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
          ).run(scopeKey, JSON.stringify(sanitized.config), Date.now());
          return { status: 200, body: { config: sanitized.config } };
        }
        case 'GET /api/cognitive/followups': {
          const scopeKey = text(request.query?.scopeKey);
          if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
          const viewer = viewerFor(scopeKey as ScopeKey);
          const clause = privacy.clause(viewer, 'a');
          const rows = db.prepare(
            `SELECT * FROM atoms a
             WHERE a.kind = 'directive' AND a.scope_key = ? AND ${clause.sql}
             ORDER BY a.created_at DESC`,
          ).all(scopeKey, ...clause.params) as Array<Record<string, unknown>>;
          const items = rows.flatMap((row) => {
            try {
              const directive = JSON.parse(String(row.directive_json)) as Record<string, unknown>;
              if (directive.kind !== 'followup') return [];
              return [{
                atomId: String(row.id),
                dueAt: Number(directive.dueAt ?? 0),
                reason: String(directive.reason ?? ''),
                status: String(directive.status ?? 'pending'),
                visibility: row.visibility,
                createdAt: Number(row.created_at),
              }];
            } catch { return []; }
          });
          return { status: 200, body: { items } };
        }
        case 'GET /api/cognitive/topology':
          return { status: 200, body: { topology: graph.topology as GraphTopology } };
        case 'GET /api/cognitive/traces': {
          const scopeKey = text(request.query?.scopeKey);
          if (scopeKey && !SCOPE_RE.test(scopeKey)) return error(400, 'invalid scopeKey');
          const route = text(request.query?.route).trim();
          if (route && !TRACE_ROUTES.has(route)) return error(400, 'invalid route');
          const outcomeFilter = text(request.query?.outcome).trim();
          const outcomes = outcomeFilter ? TRACE_OUTCOME_ALIASES[outcomeFilter] : undefined;
          if (outcomeFilter && !outcomes) return error(400, 'invalid outcome');
          const q = text(request.query?.q).trim().slice(0, 200);
          const limit = CLAMP(request.query?.limit, 1, 200, 50);
          const offset = CLAMP(request.query?.offset, 0, 100_000, 0);
          const conditions: string[] = [];
          const values: unknown[] = [];
          if (scopeKey) {
            conditions.push('scope_key = ?');
            values.push(scopeKey);
          }
          if (route) {
            conditions.push('route = ?');
            values.push(route);
          }
          if (outcomes && outcomes.length > 0) {
            conditions.push(`outcome IN (${outcomes.map(() => '?').join(',')})`);
            values.push(...outcomes);
          }
          if (q) {
            const pattern = likePattern(q);
            conditions.push(`(impulse_json LIKE ? ESCAPE '\\' OR COALESCE(error, '') LIKE ? ESCAPE '\\' OR route LIKE ? ESCAPE '\\')`);
            values.push(pattern, pattern, pattern);
          }
          const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
          const rows = db
            .prepare(`SELECT * FROM turn_traces ${where} ORDER BY started_at DESC LIMIT ? OFFSET ?`)
            .all(...values, limit, offset) as Array<Record<string, unknown>>;
          const total = Number(
            (db.prepare(`SELECT COUNT(*) AS c FROM turn_traces ${where}`).get(...values) as { c: number }).c,
          );
          const items = rows.map(traceFromRow);
          return { status: 200, body: { items, total, limit, offset } };
        }
        case 'GET /api/cognitive/traces/:id': {
          const row = db.prepare('SELECT * FROM turn_traces WHERE id = ?').get(params.id) as Record<string, unknown> | undefined;
          return row ? { status: 200, body: { trace: traceFromRow(row) } } : error(404, 'trace not found');
        }
        case 'POST /api/cognitive/traces/:id/fork': {
          const row = db.prepare('SELECT * FROM turn_traces WHERE id = ?').get(params.id) as Record<string, unknown> | undefined;
          if (!row) return error(404, 'trace not found');
          const body = request.body ?? {};
          const sanitized = sanitizeReplayOverrides(body.overrides);
          if ('error' in sanitized) return error(400, sanitized.error);
          // 精确 traceId 定位源轨迹：同一 impulse 的分叉链不会因为"最新一条"而自我漂移。
          const result = await createReplayService({
            db,
            ...(options.recall ? { recall: options.recall } : {}),
            ...(options.workingMemory ? { workingMemory: options.workingMemory } : {}),
            ...(options.replayGate ? { gate: options.replayGate } : {}),
          }).replay({
            traceId: String(row.id),
            fork: true,
            overrides: sanitized.overrides,
          });
          return { status: 200, body: result };
        }
        case 'POST /api/cognitive/claims':
          return claimPayload(request);
        case 'POST /api/cognitive/claims/:atomId/forget':
          return forgetPayload(request, params.atomId ?? '');
        case 'POST /api/cognitive/distill':
          return distillPayload(request);
        case 'GET /api/cognitive/members':
          return membersPayload(request);
        case 'DELETE /api/cognitive/members':
          return revokeMemberPayload(request);
        case 'GET /api/cognitive/health':
          return healthPayload(request);
        default:
          return error(404, 'route not found');
      }
    },
  };
}
