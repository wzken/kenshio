import Database from 'better-sqlite3';
import type { AtomRecord, PrivacyClause, PrivacyViewer, PrivacyWall } from '../contracts.ts';
import { createPrivacyWall, SAFE_SCOPE_KEY_RE } from '../ledger/privacy.ts';

/**
 * 影子评估取样（M4）。
 *
 * v2 口径（彻底取代 v1 的归档/会话消息表直读）：
 * - 唯一数据源是 `atoms` 中 `kind = 'utterance'` 的原子；
 * - 逐 `scope_key` 取样：目标句与上下文都必须同时满足 `scope_key = ?` 与
 *   `visibility = 'group_shared'`，并再叠一层 `privacy.ts` 隐私墙片段（双条件）；
 * - 默认只取 `group_shared`：`public` / `private` 一律不取样，私聊 scope 直接返回空；
 * - 非法 / 越权 scopeKey 一律 fail-closed（返回空集），上下文永不跨 scope 混入；
 * - 三条查询（scope 发现、目标句、上下文）都带显式 `LIMIT ?` 上限，全部取值参数绑定；
 * - 样本返回前做确定性脱敏，避免把凭据 / 身份标识送给外部模型。
 *
 * 角色判定（v2 没有 v1 的 role 列）：
 * - 原生 v2 真人消息：`author_id` 非空（`graph.ts` 的 ingest 写入）；
 * - 原生 v2 机器人回复：`author_id` 为空且 `meta.source = 'reply.send'`；
 * - 历史迁移数据：`meta.role = 'user' | 'assistant'`。
 * 目标句只取“真人”utterance；上下文按同一规则标成 user / assistant。
 */

/**
 * `meta.role` 的安全读取：非法 JSON 归一成空串。
 * 不能用 `json_valid(meta) AND json_extract(...) = 'user'` 直接进 WHERE——
 * NULL 参与三值逻辑会把正常行（meta = '{}'）整条吞掉。
 */
const META_ROLE_SQL = `COALESCE(CASE WHEN json_valid(meta) THEN json_extract(meta, '$.role') END, '')`;

/** 目标句查询：`kind='utterance'` + `visibility='group_shared'` + 同 scope + 隐私墙，LIMIT 亦为占位符。 */
export const TARGET_UTTERANCE_SQL = `
SELECT
  seq, id, scope_key, visibility, author_id, content, created_at,
  CASE
    WHEN ${META_ROLE_SQL} = 'assistant' THEN 'assistant'
    WHEN author_id IS NOT NULL THEN 'user'
    WHEN ${META_ROLE_SQL} = 'user' THEN 'user'
    ELSE 'assistant'
  END AS role
FROM atoms
WHERE kind = 'utterance'
  AND is_active = 1
  AND visibility = 'group_shared'
  AND scope_key = ?
  AND created_at >= ?
  AND (
    author_id IS NOT NULL
    OR ${META_ROLE_SQL} = 'user'
  )
  AND ${META_ROLE_SQL} <> 'assistant'
  AND length(trim(content)) >= 2
  AND content NOT LIKE '[QQ事件%'
  AND /*__privacy_wall__*/
ORDER BY seq DESC
LIMIT ?`;

/** 上下文查询：同 scope + 同 visibility + 隐私墙，只回看目标句之前的原子。 */
export const CONTEXT_UTTERANCE_SQL = `
SELECT
  seq, id, scope_key, visibility, author_id, content, created_at,
  CASE
    WHEN ${META_ROLE_SQL} = 'assistant' THEN 'assistant'
    WHEN author_id IS NOT NULL THEN 'user'
    WHEN ${META_ROLE_SQL} = 'user' THEN 'user'
    ELSE 'assistant'
  END AS role
FROM atoms
WHERE kind = 'utterance'
  AND is_active = 1
  AND visibility = 'group_shared'
  AND scope_key = ?
  AND seq < ?
  AND length(trim(content)) >= 1
  AND /*__privacy_wall__*/
ORDER BY seq DESC
LIMIT ?`;

/** scope 发现：只枚举存在真人 `group_shared` utterance 的群作用域（LIMIT 上限固定）。 */
export const SCOPE_DISCOVERY_SQL = `
SELECT scope_key
FROM atoms
WHERE kind = 'utterance'
  AND is_active = 1
  AND visibility = 'group_shared'
  AND created_at >= ?
  AND (
    author_id IS NOT NULL
    OR ${META_ROLE_SQL} = 'user'
  )
  AND ${META_ROLE_SQL} <> 'assistant'
GROUP BY scope_key
ORDER BY MAX(seq) DESC
LIMIT ?`;

/** 隐私墙片段占位符：`privacy.ts` 只提供参数化片段，由 `buildQuery` 注入。 */
const PRIVACY_CLAUSE_MARKER = '/*__privacy_wall__*/';

/** 单次取样的样本数上限（与旧实现保持一致）。 */
export const MAX_SAMPLE_LIMIT = 200;
/** 每个 scope 最多取的目标句数，避免单个活跃群挤占全部样本。 */
export const MAX_TARGETS_PER_SCOPE = 5;
/** 自动发现 scope 的上限，避免全表枚举。 */
export const MAX_SCOPES = 50;
/** 目标句回看的上下文条数上限。 */
export const MAX_CONTEXT = 6;
const MAX_TEXT = 800;
const MAX_CONTEXT_CHARS = 500;
const MAX_DAYS = 365;

export type ShadowSource = 'auto' | 'atoms';

export interface ShadowSample {
  /** 兼容旧报告字段名；v2 里等于 `scopeKey`。 */
  sessionId: string;
  scopeKey: string;
  context: Array<{ role: string; content: string }>;
  userText: string;
  at: number;
}

export interface SampleResult {
  samples: ShadowSample[];
  source: 'atoms';
  /** 本次实际取样的作用域（已通过隐私墙校验，按发现顺序）。 */
  scopes: string[];
}

export interface SampleQuery {
  limit: number;
  days: number;
  /** 保留旧 CLI 参数；v2 只有 `atoms` 一种取样源。 */
  source?: ShadowSource;
  /** 请求的作用域（`<network>:group:<id>`）；缺省则按 `scope_key` 自动发现。 */
  scopeKey?: string;
}

export type SampleConversationsOptions = SampleQuery & { dbPath: string };

interface UtteranceRow {
  seq: number;
  id: string;
  scope_key: string;
  visibility: string;
  author_id: string | null;
  content: string;
  created_at: number;
  role: string;
}

interface ScopeRow {
  scope_key: string;
}

interface RedactionRule {
  readonly pattern: RegExp;
  readonly replacement: string;
}

/**
 * 确定性脱敏规则（顺序敏感，必须先抹凭据再抹邮箱/数字，避免规则互相破坏）：
 * 1. `Authorization: <scheme> <token>` 与裸 `Bearer <token>`；
 * 2. `password/passwd/pwd/secret/token/api_key/... = value` 形式的键值凭据；
 * 3. 已知前缀密钥（`sk-` / `ghp_` / `xox?-` / `AKIA` / `AIza`）；
 * 4. 邮箱（先于长串规则，保证 `local@domain` 语义可读）；
 * 5. 40+ 连续 token 字符（疑似密钥 / 哈希 / 不透明 id）；
 * 6. 5–12 位连续数字（QQ / uid / 手机号 / 验证码；13 位时间戳不会被误伤）。
 * 替换结果与顺序固定，同一输入永远得到同一输出，便于测试与报告 diff。
 */
const REDACTION_RULES: readonly RedactionRule[] = [
  { pattern: /\b(authorization\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?[A-Za-z0-9._~+/=:-]+/gi, replacement: '$1[REDACTED]' },
  { pattern: /\b(bearer\s+)[A-Za-z0-9._~+/=:-]+/gi, replacement: '$1[REDACTED]' },
  {
    pattern:
      /\b(password|passwd|pwd|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|access[_-]?key|secret[_-]?key)\b(\s*[:=]\s*)["']?[A-Za-z0-9._~+/=:@!#$%^&*()-]{3,}["']?/gi,
    replacement: '$1$2[REDACTED]',
  },
  { pattern: /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{10,}/g, replacement: '[REDACTED]' },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/g, replacement: '[REDACTED]' },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, replacement: '[REDACTED]' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED]' },
  { pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g, replacement: '[REDACTED]' },
  { pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replacement: '[EMAIL]' },
  { pattern: /\b[A-Za-z0-9+/=_-]{40,}\b/g, replacement: '[REDACTED]' },
  { pattern: /(?<!\d)\d{5,12}(?!\d)/g, replacement: '[ID]' },
];

/** 脱敏：凭据 / 邮箱 / 长数字标识一律替换成固定占位符（幂等、可预期）。 */
export function redactSensitiveText(text: string): string {
  let output = String(text ?? '');
  for (const rule of REDACTION_RULES) output = output.replace(rule.pattern, rule.replacement);
  return output;
}

/**
 * 只脱敏"可能被展示"的前缀：原文先按上限的 2 倍截断，脱敏后再截到展示上限。
 * 2 倍冗余保证截断点不会正好切断一个凭据（导致可见部分漏出密钥前缀），
 * 同时把正则处理长度钉死在千字符级，超长转发文本不会拖慢取样。
 */
function redactForDisplay(content: string, maxChars: number): string {
  return redactSensitiveText(String(content ?? '').slice(0, maxChars * 2)).slice(0, maxChars);
}

function clampInt(value: number, fallback: number, min: number, max: number): number {
  const numeric = Math.floor(Number(value));
  const base = Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
  return Math.max(min, Math.min(max, base));
}

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

/**
 * scope → 隐私墙 viewer：只接受 `<network>:group:<id>`。
 * 私聊 / 非法 scopeKey 返回 null，调用方据此 fail-closed（不查询、不返回任何行）。
 */
function viewerFor(scopeKey: string): PrivacyViewer | null {
  const raw = String(scopeKey ?? '').trim();
  if (!SAFE_SCOPE_KEY_RE.test(raw)) return null;
  const marker = ':group:';
  const index = raw.indexOf(marker);
  if (index <= 0) return null;
  const network = raw.slice(0, index);
  if (!/^[A-Za-z0-9_-]+$/.test(network)) return null;
  return {
    scopeKey: raw as PrivacyViewer['scopeKey'],
    network,
    chatType: 'group',
  };
}

/** 隐私墙片段以占位符注入，值全部走 params（隐私墙自己也不再内联用户数据）。 */
function buildQuery(
  sql: string,
  clause: PrivacyClause,
  params: unknown[],
): { sql: string; params: unknown[] } {
  if (!sql.includes(PRIVACY_CLAUSE_MARKER)) {
    throw new Error('eval sample SQL 缺少隐私墙占位符，拒绝执行');
  }
  return { sql: sql.replace(PRIVACY_CLAUSE_MARKER, clause.sql), params: [...params, ...clause.params] };
}

function toAtomRecord(row: UtteranceRow): AtomRecord {
  return {
    seq: row.seq,
    id: row.id,
    kind: 'utterance',
    scopeKey: row.scope_key as AtomRecord['scopeKey'],
    visibility: row.visibility as AtomRecord['visibility'],
    content: row.content,
    anchors: [],
    meta: {},
    isActive: true,
    createdAt: row.created_at,
    ...(row.author_id ? { authorId: row.author_id } : {}),
  };
}

/** 读目标句：隐私墙片段进 SQL，命中行再做一次 `canRead` 后置校验（双保险）。 */
function readTargets(
  db: Database.Database,
  wall: PrivacyWall,
  viewer: PrivacyViewer,
  clause: PrivacyClause,
  since: number,
  cap: number,
): UtteranceRow[] {
  const query = buildQuery(TARGET_UTTERANCE_SQL, clause, [viewer.scopeKey, since]);
  const rows = db.prepare(query.sql).all(...query.params, cap) as UtteranceRow[];
  return rows.filter((row) => wall.canRead(viewer, toAtomRecord(row)));
}

/** 读上下文：同样双条件 + 隐私墙 + 后置校验，且只回看同 scope 的原子。 */
function readContext(
  db: Database.Database,
  wall: PrivacyWall,
  viewer: PrivacyViewer,
  clause: PrivacyClause,
  target: UtteranceRow,
): UtteranceRow[] {
  const query = buildQuery(CONTEXT_UTTERANCE_SQL, clause, [viewer.scopeKey, target.seq]);
  const rows = db.prepare(query.sql).all(...query.params, MAX_CONTEXT) as UtteranceRow[];
  return rows.filter((row) => wall.canRead(viewer, toAtomRecord(row)));
}

/** 枚举候选群作用域；非法 / 私聊 scope 在 `viewerFor` 处被丢掉。 */
function discoverScopes(db: Database.Database, since: number): string[] {
  const rows = db.prepare(SCOPE_DISCOVERY_SQL).all(since, MAX_SCOPES) as ScopeRow[];
  return rows.map((row) => row.scope_key);
}

/** 单 scope 取样：目标句 + 上下文都限制在同 scope、同 visibility，且过隐私墙。 */
function collectScopedSamples(
  db: Database.Database,
  wall: PrivacyWall,
  viewer: PrivacyViewer,
  since: number,
  targetCap: number,
  seen: Set<string>,
): ShadowSample[] {
  const clause = wall.clause(viewer);
  const scopeKey = String(viewer.scopeKey);
  const samples: ShadowSample[] = [];
  for (const target of readTargets(db, wall, viewer, clause, since, targetCap)) {
    const userText = redactForDisplay(target.content, MAX_TEXT).trim();
    if (userText.length < 2 || userText.startsWith('[QQ事件')) continue;
    const dedupe = `${scopeKey}|${userText}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const context: Array<{ role: string; content: string }> = [];
    for (const row of readContext(db, wall, viewer, clause, target).reverse()) {
      context.push({
        role: row.role === 'assistant' ? 'assistant' : 'user',
        content: redactForDisplay(row.content, MAX_CONTEXT_CHARS),
      });
    }
    samples.push({
      sessionId: scopeKey,
      scopeKey,
      context,
      userText,
      at: Number(target.created_at),
    });
  }
  return samples;
}

/**
 * 在已打开的账本连接上取样（测试用内存库；生产走 `sampleConversations`）。
 *
 * fail-closed 约定：
 * - 非法 / 私聊 / 越权 scopeKey → 立即返回空集，绝不回退成“取全部 scope”；
 * - 缺 `atoms` 表 → 显式抛错（v1 库必须先迁移，绝不静默换源）。
 */
export function sampleFromDb(db: Database.Database, options: SampleQuery): SampleResult {
  const limit = clampInt(options.limit, 20, 1, MAX_SAMPLE_LIMIT);
  const days = clampInt(options.days, 30, 1, MAX_DAYS);
  const since = Date.now() - days * 86_400_000;

  if (!tableExists(db, 'atoms')) {
    throw new Error('eval sample 需要 v2 账本 atoms 表：v1 表不再读取，请先执行 v1→v2 迁移');
  }

  const requestedRaw = String(options.scopeKey ?? '').trim();
  const requested = requestedRaw ? viewerFor(requestedRaw) : null;
  // 显式请求了作用域但不合法（含私聊 scope）→ fail-closed，不返回任何行。
  if (requestedRaw && !requested) return { samples: [], source: 'atoms', scopes: [] };

  const wall = createPrivacyWall(db);
  const viewers: PrivacyViewer[] = [];
  if (requested) {
    viewers.push(requested);
  } else {
    for (const scopeKey of discoverScopes(db, since)) {
      const viewer = viewerFor(scopeKey);
      if (viewer) viewers.push(viewer);
    }
  }

  const seen = new Set<string>();
  const samples: ShadowSample[] = [];
  for (const viewer of viewers) {
    samples.push(
      ...collectScopedSamples(db, wall, viewer, since, Math.min(MAX_TARGETS_PER_SCOPE, limit), seen),
    );
  }
  samples.sort((a, b) => a.at - b.at);
  return {
    samples: samples.slice(-limit),
    source: 'atoms',
    scopes: viewers.map((viewer) => String(viewer.scopeKey)),
  };
}

/** 生产入口：只读打开 `data/memory.db`（或调用方指定的 v2 账本）。 */
export function sampleConversations(options: SampleConversationsOptions): SampleResult {
  const db = new Database(options.dbPath, { readonly: true, fileMustExist: true });
  try {
    return sampleFromDb(db, options);
  } finally {
    db.close();
  }
}
