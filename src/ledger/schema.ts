import type { Database } from 'better-sqlite3';
import type { DatabaseSync } from 'node:sqlite';
import { CONVERSATION_DDL } from './conversation-index.ts';
import { MAINTENANCE_DDL, MAINTENANCE_TABLES } from './maintenance-schema.ts';
import { STATE_DDL, STATE_TABLES } from './state-schema.ts';
import { QUALITY_DDL, QUALITY_TABLES } from './quality-schema.ts';
import { CONSENT_DDL, CONSENT_TABLES } from './consent-schema.ts';
import { COMPANION_DDL, COMPANION_TABLES } from './companion-schema.ts';
import { AUDIT_DDL, AUDIT_TABLES } from './maintenance-audit-schema.ts';

/**
 * v2 认知账本建表 DDL（单文件 `data/memory.db`）。
 *
 * 设计红线（AGENTS.md §1、§3）：
 * - `atoms` 为 Append-Only：Utterance/Claim 正文、id、作用域、时间等列由触发器禁止原地修改，
 *   且禁止 DELETE；只允许更新 `enriched_text` / `media_sha256` / `meta` 等富化元数据，
 *   以及 Directive 的 `directive_json` 运营状态（pending → acked/cancelled）。
 * - 全局单调 `seq`（`INTEGER PRIMARY KEY AUTOINCREMENT`）同时作为 FTS5/vec0 的 rowid。
 * - **不建 `tier` 列**：v1 把层级与生命周期混用，v2 用 `kind` + `is_active` + SUPERSEDES 边表达。
 * - `persona_id` 为 NULL 时属于共用大脑，独立人格的分区仍须经过作用域与可见性校验。
 * - SUPERSEDES 的激活/回滚由链接表触发器维护：插入边即停用旧 Claim，删除边即恢复，
 *   因此回滚不需要第二份状态，天然与原文字段解耦。
 * - 被更替 Claim 的原始向量字节归档在普通表 `atom_embeddings`：`vec_atoms_hot` /
 *   `vec_atoms_cold` 都是**活跃**检索表（M2 四路召回会正常检索冷表），失效向量绝不能
 *   留在其中；回滚时从归档表取回，无需重复调用 embedding API。
 * - vec0 虚表**不在这里建**：`src/ledger/indexes.ts` 负责在事务外创建/重建（见 LEDGER-02）。
 *
 * 只有空账本执行 DDL；现有账本只读校验。
 */

/** 账本结构版本（写入 ledger_meta，用于未来的结构演进；与 CONTRACT_VERSION 独立）。 */
export const LEDGER_SCHEMA_VERSION = 10;

/** 必须存在的普通表（不含 FTS5 虚表）。 */
export const LEDGER_TABLES = [
  'atoms',
  'links',
  'core_blocks',
  'personas',
  'persona_sessions',
  'persona_evolutions',
  'member_aliases',
  'memory_review_queue',
  'media_assets',
  'atom_embeddings',
  'distill_cursor',
  'distill_budget',
  'distill_backoff',
  'turn_traces',
  'proactive_config',
  'proactive_feedback',
  'effect_outbox',
  'ledger_meta',
  'inbound_dedupe',
  'conversation_revisions',
  ...STATE_TABLES,
  ...MAINTENANCE_TABLES,
  ...QUALITY_TABLES,
  ...CONSENT_TABLES,
  ...COMPANION_TABLES,
  ...AUDIT_TABLES,
] as const;

/** 必须存在的 FTS5 虚表。 */
export const LEDGER_FTS_TABLES = ['fts_atoms', 'fts_media'] as const;

/** 向量表名（由 indexes.ts 在事务外按维度创建）。 */
export const VEC_HOT_TABLE = 'vec_atoms_hot';
export const VEC_COLD_TABLE = 'vec_atoms_cold';

export const VECTOR_INDEX_MARKER = 'vec_index';
export interface VectorIndexMarker {
  dimension: number;
  driver: 'better-sqlite3' | 'node:sqlite';
  type: 'float';
  modelId: string;
  generation?: string;
  degraded?: boolean;
  reason?: string;
}

// Both the running storage driver and the read-only backup checker can inspect
// the exact same layout. Validation has no initialization or write capability.
type LedgerReader = Pick<Database | DatabaseSync, 'prepare'>;

export function readVectorMetadata(db: LedgerReader): VectorIndexMarker | undefined {
  const raw = getLedgerMeta(db, VECTOR_INDEX_MARKER);
  if (raw === undefined) return undefined;
  let marker: VectorIndexMarker | null;
  try {
    marker = JSON.parse(raw) as VectorIndexMarker | null;
  } catch {
    throw new Error('Invalid ledger vector index marker');
  }
  if (!marker || !Number.isSafeInteger(marker.dimension) || marker.dimension <= 0 || marker.type !== 'float'
    || (marker.driver !== 'better-sqlite3' && marker.driver !== 'node:sqlite') || typeof marker.modelId !== 'string'
    || (marker.generation !== undefined && (typeof marker.generation !== 'string' || !marker.generation))
    || (marker.degraded !== undefined && typeof marker.degraded !== 'boolean')) {
    throw new Error('Incompatible ledger vector index marker');
  }
  return marker;
}

export function vectorTableDdl(table: typeof VEC_HOT_TABLE | typeof VEC_COLD_TABLE, dimension: number): string {
  return `CREATE VIRTUAL TABLE ${table} USING vec0(embedding float[${dimension}] distance_metric=cosine)`;
}

const PROACTIVE_FEEDBACK_DDL = `
  CREATE TABLE IF NOT EXISTS proactive_feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    impulse_id TEXT NOT NULL UNIQUE,
    scope_key TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('sent', 'replied', 'ignored', 'hushed')),
    action_tier TEXT NOT NULL DEFAULT 'text'
      CHECK (action_tier IN ('react', 'meme', 'short_text', 'full_text', 'text')),
    value_multiplier REAL NOT NULL DEFAULT 1,
    delivered_at INTEGER NOT NULL,
    replied_at INTEGER,
    swept_at INTEGER
  );
  `;

const ATOMS_DDL = `
  CREATE TABLE IF NOT EXISTS atoms (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('utterance', 'claim', 'directive')),
    scope_key TEXT NOT NULL,
    visibility TEXT NOT NULL CHECK (visibility IN ('public', 'group_shared', 'private')),
    persona_id TEXT,
    adapter_id TEXT,
    content TEXT NOT NULL,
    subject_key TEXT,
    anchors TEXT NOT NULL DEFAULT '',
    author_id TEXT,
    author_name TEXT,
    sender_role TEXT CHECK (sender_role IN ('owner', 'admin', 'member')),
    message_id TEXT,
    enriched_text TEXT,
    media_sha256 TEXT,
    directive_json TEXT,
    meta TEXT NOT NULL DEFAULT '{}',
    is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    superseded_at INTEGER,
    created_at INTEGER NOT NULL,
    expires_at INTEGER CHECK (expires_at IS NULL OR (kind = 'claim' AND scope_key NOT LIKE 'persona:%' AND typeof(expires_at) = 'integer' AND expires_at > created_at)),
    access_count INTEGER NOT NULL DEFAULT 0,
    last_access_at INTEGER,
    CHECK (kind <> 'claim' OR subject_key IS NOT NULL),
    CHECK (kind <> 'directive' OR directive_json IS NOT NULL)
  );
`;

const LINKS_DDL = `
  CREATE TABLE IF NOT EXISTS links (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    src_id TEXT NOT NULL,
    dst_id TEXT NOT NULL,
    relation TEXT NOT NULL CHECK (relation IN ('RELATES', 'SUPERSEDES', 'DERIVED_FROM')),
    scope_key TEXT NOT NULL,
    visibility TEXT NOT NULL CHECK (visibility IN ('public', 'group_shared', 'private')),
    weight REAL NOT NULL DEFAULT 1,
    evidence TEXT,
    meta TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    CHECK (src_id <> dst_id),
    UNIQUE (src_id, dst_id, relation)
  );
`;

const TURN_TRACES_DDL = `
  CREATE TABLE IF NOT EXISTS turn_traces (
    id TEXT PRIMARY KEY,
    impulse_id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    route TEXT NOT NULL,
    node_path TEXT NOT NULL DEFAULT '[]',
    segment_tokens TEXT NOT NULL DEFAULT '[]',
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens INTEGER NOT NULL DEFAULT 0,
    recall_debug TEXT,
    gate_decisions TEXT NOT NULL DEFAULT '[]',
    effects TEXT NOT NULL DEFAULT '[]',
    impulse_json TEXT NOT NULL,
    persona_id TEXT,
    parameters_json TEXT NOT NULL DEFAULT '{}',
    outcome TEXT NOT NULL CHECK (outcome IN (
      'running', 'interrupted', 'committed', 'observed', 'blocked', 'failed', 'aborted', 'replayed'
    )),
    error TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL
  );
`;

/**
 * 触发器说明：
 * 1. atoms 的更新白名单由「禁止更新的列」表达（SQLite 只支持 BEFORE UPDATE OF 列清单）；
 * 2. SUPERSEDES 插入/删除自动维护 `atoms.is_active` / `superseded_at`；
 * 3. SUPERSEDES 边必须连接同 scope/visibility/subject 的两条 Claim（数据库层兜底）；
 * 4. DERIVED_FROM 是证据链，禁止删除；SUPERSEDES 允许回滚删除；
 * 5. RELATES 允许删除（图谱重算），但禁止原地改边。
 */
const TRIGGER_DDL: readonly string[] = [
  `
  CREATE TRIGGER IF NOT EXISTS trg_atoms_append_only
  BEFORE UPDATE OF seq, rowid, _rowid_, oid, id, kind, scope_key, visibility, persona_id, adapter_id, content, subject_key, anchors,
    author_id, author_name, sender_role, message_id, created_at, expires_at
  ON atoms
  BEGIN
    SELECT RAISE(ABORT, 'atoms are append-only: content columns cannot be updated');
  END;
  `,
  `
  CREATE TRIGGER IF NOT EXISTS trg_atoms_no_delete
  BEFORE DELETE ON atoms
  BEGIN
    SELECT RAISE(ABORT, 'atoms are append-only: rows cannot be deleted');
  END;
  `,
  `
  CREATE TRIGGER IF NOT EXISTS trg_links_no_update
  BEFORE UPDATE ON links
  BEGIN
    SELECT RAISE(ABORT, 'links are append-only: edges cannot be updated');
  END;
  `,
  `
  CREATE TRIGGER IF NOT EXISTS trg_links_protect_evidence
  BEFORE DELETE ON links
  WHEN OLD.relation = 'DERIVED_FROM'
  BEGIN
    SELECT RAISE(ABORT, 'DERIVED_FROM evidence links cannot be deleted');
  END;
  `,
  `
  CREATE TRIGGER IF NOT EXISTS trg_links_supersede_scope
  BEFORE INSERT ON links
  WHEN NEW.relation = 'SUPERSEDES'
  BEGIN
    SELECT CASE WHEN (
      SELECT COUNT(*)
      FROM atoms AS new_atom, atoms AS old_atom
      WHERE new_atom.id = NEW.src_id
        AND old_atom.id = NEW.dst_id
        AND new_atom.kind = 'claim'
        AND old_atom.kind = 'claim'
        AND new_atom.scope_key = old_atom.scope_key
        AND new_atom.scope_key = NEW.scope_key
        AND new_atom.visibility = old_atom.visibility
        AND new_atom.visibility = NEW.visibility
        AND new_atom.persona_id IS old_atom.persona_id
        AND (new_atom.subject_key = old_atom.subject_key OR CASE WHEN json_valid(NEW.meta) THEN (
          json_extract(NEW.meta, '$.crossSubject') = 1
          AND json_extract(NEW.meta, '$.mergeBatch') = 1
          AND json_extract(NEW.meta, '$.reviewId') IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM memory_review_queue review
            WHERE review.id = json_extract(NEW.meta, '$.reviewId')
              AND review.scope_key = NEW.scope_key AND review.visibility = NEW.visibility
              AND review.persona_id IS new_atom.persona_id AND review.kind = 'cross_subject_merge'
              AND review.status = 'pending'
              AND json_extract(review.payload_json, '$.subjectKey') = new_atom.subject_key
              AND json_extract(review.payload_json, '$.content') = new_atom.content
              AND EXISTS (SELECT 1 FROM json_each(review.payload_json, '$.targetAtomIds') WHERE value = old_atom.id)
          )
        ) ELSE 0 END)
        AND new_atom.subject_key IS NOT NULL
        AND old_atom.subject_key IS NOT NULL
        AND new_atom.seq > old_atom.seq
        AND new_atom.expires_at IS old_atom.expires_at
        AND (old_atom.expires_at IS NULL OR old_atom.expires_at > NEW.created_at)
    ) = 0 THEN RAISE(ABORT, 'SUPERSEDES edge must join claims in the same scope/visibility/subject')
    END;
  END;
  `,
  `
  CREATE TRIGGER IF NOT EXISTS trg_links_supersede_activate
  AFTER INSERT ON links
  WHEN NEW.relation = 'SUPERSEDES'
  BEGIN
    UPDATE atoms
    SET is_active = 0, superseded_at = NEW.created_at
    WHERE id = NEW.dst_id;
  END;
  `,
  `
  CREATE TRIGGER IF NOT EXISTS trg_links_supersede_restore
  AFTER DELETE ON links
  WHEN OLD.relation = 'SUPERSEDES'
  BEGIN
    UPDATE atoms
    SET is_active = 1, superseded_at = NULL
    WHERE id = OLD.dst_id
      AND NOT EXISTS (
        SELECT 1 FROM links WHERE relation = 'SUPERSEDES' AND dst_id = OLD.dst_id
      );
  END;
  `,
];

const MEDIA_ASSETS_DDL = `
  CREATE TABLE IF NOT EXISTS media_assets (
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
  );
`;

/** 幂等建表语句；顺序有意义（表 → 索引 → 触发器 → FTS5）。 */
export const LEDGER_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS memory_review_queue (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('cross_subject_merge', 'trust_conflict', 'core_block_proposal')),
    scope_key TEXT NOT NULL,
    persona_id TEXT,
    visibility TEXT NOT NULL CHECK (visibility IN ('public', 'group_shared', 'private')),
    dedupe_key TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    evidence_json TEXT NOT NULL DEFAULT '[]',
    expected_revision INTEGER,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'stale')),
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  );`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_memory_review_pending
    ON memory_review_queue (scope_key, COALESCE(persona_id, ''), kind, dedupe_key) WHERE status = 'pending';`,
  `CREATE INDEX IF NOT EXISTS idx_memory_review_scope
    ON memory_review_queue (scope_key, persona_id, status, created_at DESC);`,
  ATOMS_DDL,
  LINKS_DDL,
  `
  CREATE TABLE IF NOT EXISTS core_blocks (
    scope_key TEXT NOT NULL,
    persona_id TEXT,
    key TEXT NOT NULL,
    visibility TEXT NOT NULL CHECK (visibility IN ('public', 'group_shared', 'private')),
    label TEXT NOT NULL,
    content TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    meta TEXT NOT NULL DEFAULT '{}'
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS personas (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    body TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
    memory_mode TEXT NOT NULL DEFAULT 'shared' CHECK (memory_mode IN ('shared', 'persona')),
    begin_dialogs TEXT NOT NULL DEFAULT '[]',
    tool_mode TEXT NOT NULL DEFAULT 'all' CHECK (tool_mode IN ('all', 'selected', 'none')),
    selected_tools TEXT NOT NULL DEFAULT '[]',
    error_reply TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    preferences_json TEXT NOT NULL DEFAULT '{}'
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS persona_sessions (
    session_id TEXT PRIMARY KEY,
    persona_id TEXT NOT NULL REFERENCES personas(id) ON DELETE CASCADE,
    bound_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS persona_evolutions (
    id TEXT PRIMARY KEY,
    persona_id TEXT NOT NULL REFERENCES personas(id) ON DELETE CASCADE,
    block TEXT NOT NULL DEFAULT 'IRIS_EVOLUTION' CHECK (block = 'IRIS_EVOLUTION'),
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
    proposed_body TEXT NOT NULL,
    rationale TEXT,
    base_revision INTEGER NOT NULL,
    approval_action TEXT,
    created_at INTEGER NOT NULL,
    decided_at INTEGER
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS member_aliases (
    uid TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    alias TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'group_shared' CHECK (visibility = 'group_shared'),
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    PRIMARY KEY (uid, scope_key, alias)
  );
  `,
  MEDIA_ASSETS_DDL,
  `
  CREATE TABLE IF NOT EXISTS ledger_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS atom_embeddings (
    atom_seq INTEGER PRIMARY KEY,
    model_id TEXT NOT NULL DEFAULT '',
    dim INTEGER NOT NULL,
    embedding BLOB NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
  TURN_TRACES_DDL,
  `
  CREATE TABLE IF NOT EXISTS proactive_config (
    scope_key TEXT PRIMARY KEY,
    config_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  PROACTIVE_FEEDBACK_DDL,
  `
  CREATE TABLE IF NOT EXISTS distill_cursor (
    scope_key TEXT PRIMARY KEY,
    last_seq INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS distill_budget (
    day TEXT PRIMARY KEY,
    tokens INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS distill_backoff (
    scope_key TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    updated_at INTEGER NOT NULL
  );
  `,
  'CREATE INDEX IF NOT EXISTS idx_atoms_scope_time ON atoms (scope_key, visibility, created_at DESC);',
  `CREATE INDEX IF NOT EXISTS idx_atoms_wm_observed
    ON atoms (scope_key, is_active, (COALESCE(CASE WHEN json_valid(meta) THEN json_extract(meta, '$.observed') END, 0) = 1), seq DESC);`,
  'CREATE INDEX IF NOT EXISTS idx_atoms_active_subject ON atoms (scope_key, visibility, subject_key, is_active);',
  'CREATE INDEX IF NOT EXISTS idx_atoms_kind_time ON atoms (kind, created_at DESC);',
  'CREATE INDEX IF NOT EXISTS idx_atoms_media ON atoms (media_sha256);',
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_atoms_adapter_scope_message
    ON atoms (adapter_id, scope_key, message_id)
    WHERE adapter_id IS NOT NULL AND message_id IS NOT NULL;`,
  'CREATE INDEX IF NOT EXISTS idx_links_dst_relation ON links (dst_id, relation);',
  'CREATE INDEX IF NOT EXISTS idx_links_src_relation ON links (src_id, relation);',
  'CREATE INDEX IF NOT EXISTS idx_links_scope ON links (scope_key, visibility, relation);',
  'CREATE INDEX IF NOT EXISTS idx_core_blocks_scope ON core_blocks (scope_key, updated_at DESC);',
  'CREATE INDEX IF NOT EXISTS idx_persona_sessions_persona ON persona_sessions (persona_id);',
  'CREATE INDEX IF NOT EXISTS idx_persona_evolutions_status ON persona_evolutions (persona_id, status, created_at DESC);',
  'CREATE INDEX IF NOT EXISTS idx_member_aliases_uid_seen ON member_aliases (uid, visibility, last_seen DESC);',
  'CREATE INDEX IF NOT EXISTS idx_member_aliases_scope ON member_aliases (scope_key, uid);',
  'CREATE INDEX IF NOT EXISTS idx_media_scope ON media_assets (scope_key, visibility, role, created_at DESC);',
  'CREATE INDEX IF NOT EXISTS idx_media_review ON media_assets (role, review_status, created_at DESC);',
  'CREATE INDEX IF NOT EXISTS idx_turn_traces_scope_time ON turn_traces (scope_key, started_at DESC);',
  'CREATE INDEX IF NOT EXISTS idx_turn_traces_impulse ON turn_traces (impulse_id);',
  'CREATE INDEX IF NOT EXISTS idx_proactive_feedback_scope ON proactive_feedback (scope_key, status, delivered_at DESC);',
  'CREATE INDEX IF NOT EXISTS idx_proactive_feedback_delivery ON proactive_feedback (status, delivered_at);',
  `
  CREATE TABLE IF NOT EXISTS effect_outbox (
    scope_key TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'sending',
    message_id TEXT,
    atom_id TEXT,
    reply_snapshot TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (scope_key, idempotency_key)
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS inbound_dedupe (
    adapter_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    PRIMARY KEY (adapter_id, message_id)
  );
  `,
  'CREATE INDEX IF NOT EXISTS idx_inbound_dedupe_received ON inbound_dedupe (received_at);',
  'CREATE INDEX IF NOT EXISTS idx_effect_outbox_status ON effect_outbox (status, updated_at);',
  `CREATE INDEX IF NOT EXISTS idx_effect_outbox_transport
    ON effect_outbox (updated_at)
    WHERE idempotency_key GLOB 'message.deliver:*';`,
  `CREATE INDEX IF NOT EXISTS idx_atoms_scope_observed
    ON atoms (scope_key, visibility, seq DESC)
    WHERE COALESCE(CASE WHEN json_valid(meta) THEN json_extract(meta, '$.observed') END, 0) = 1;`,
  `CREATE INDEX IF NOT EXISTS idx_atoms_directive_pending
    ON atoms (kind, json_extract(directive_json, '$.dueAt'))
    WHERE kind = 'directive'
      AND COALESCE(json_extract(directive_json, '$.status'), 'pending') IN ('pending', 'sending');`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_personas_default ON personas (is_default) WHERE is_default = 1;`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_core_blocks_partition
    ON core_blocks(scope_key, key, COALESCE(persona_id, ''));`,
  `CREATE INDEX IF NOT EXISTS idx_atoms_scope_persona ON atoms(scope_key, persona_id, is_active, seq DESC);`,
  ...CONVERSATION_DDL,
  ...STATE_DDL,
  ...MAINTENANCE_DDL,
  ...QUALITY_DDL,
  ...CONSENT_DDL,
  ...COMPANION_DDL,
  ...AUDIT_DDL,
  ...TRIGGER_DDL,
  `CREATE VIRTUAL TABLE IF NOT EXISTS fts_atoms USING fts5(content_seg, tokenize = 'unicode61');`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS fts_media USING fts5(content_seg, tokenize = 'unicode61');`,
];

// SQLite removes IF NOT EXISTS and the final semicolon in sqlite_schema. Preserve
// quoted text: even a change in whitespace within a CHECK literal can change its meaning.
function normalizeDdl(sql: string): string {
  const ddl = sql.trim().replace(/;$/, '').replace(/^(CREATE (?:VIRTUAL |UNIQUE )?(?:TABLE|INDEX|TRIGGER)) IF NOT EXISTS /, '$1 ')
    .replace(/'(?:''|[^'])*'|\s*[,()]\s*|\s+/g, (token) => token.trim() || ' ');
  // Ordinary tables use named columns. Compare whole declarations, never reorder
  // components of a composite key, CHECK, expression index or trigger body.
  if (!ddl.startsWith('CREATE TABLE ') || !ddl.endsWith(')')) return ddl;
  const start = ddl.indexOf('(') + 1;
  const body = ddl.slice(start, -1);
  const declarations: string[] = [];
  let depth = 0;
  let offset = 0;
  for (const token of body.matchAll(/'(?:''|[^'])*'|[(),]/g)) {
    if (token[0] === '(') depth++;
    if (token[0] === ')') depth--;
    if (token[0] === ',' && depth === 0) {
      declarations.push(body.slice(offset, token.index));
      offset = token.index + 1;
    }
  }
  declarations.push(body.slice(offset));
  return `${ddl.slice(0, start)}${declarations.sort().join(',')})`;
}

const expectedLayout = new Map(LEDGER_DDL.map((ddl) => {
  const sql = normalizeDdl(ddl);
  const name = /^CREATE (?:VIRTUAL |UNIQUE )?(?:TABLE|INDEX|TRIGGER) (\w+)/.exec(sql)?.[1];
  if (!name) throw new Error(`Unexpected ledger DDL: ${sql}`);
  return [name, sql];
}));
const ledgerTables = new Set<string>([...LEDGER_TABLES, ...LEDGER_FTS_TABLES, VEC_HOT_TABLE, VEC_COLD_TABLE]);

/** Storage calls this before its first write, even before loading sqlite-vec. */
export function assertLedgerLayout(db: LedgerReader): 'empty' | 'current' {
  const rows = db.prepare(
    'SELECT name, tbl_name, sql FROM main.sqlite_schema WHERE sql IS NOT NULL',
  ).all() as Array<{ name: string; tbl_name: string; sql: string }>;
  const actual = new Map(rows.map(({ name, sql }) => [name.toLowerCase(), sql]));
  if (![...ledgerTables].some((name) => actual.has(name))) return 'empty';
  if (!actual.has('ledger_meta')) throw new Error('Missing ledger schema version (ledger_meta)');
  if (normalizeDdl(actual.get('ledger_meta')!) !== expectedLayout.get('ledger_meta')) {
    throw new Error('Incompatible ledger schema object: ledger_meta');
  }
  const version = getLedgerMeta(db, 'schema_version');
  if (version !== String(LEDGER_SCHEMA_VERSION)) {
    throw new Error(`Unsupported ledger schema version ${version ?? '(missing)'}; expected ${LEDGER_SCHEMA_VERSION}`);
  }
  for (const [name, sql] of expectedLayout) {
    const existing = actual.get(name);
    if (!existing || normalizeDdl(existing) !== sql) throw new Error(`Missing or incompatible ledger schema object: ${name}`);
  }
  for (const { name, tbl_name, sql } of rows) {
    if (ledgerTables.has(tbl_name) && /^CREATE UNIQUE INDEX /i.test(sql) && !expectedLayout.has(name)) {
      throw new Error(`Unexpected ledger unique index: ${name}`);
    }
  }
  const marker = readVectorMetadata(db);
  // An unavailable extension can leave a degraded marker before the first creation.
  const hasVectors = actual.has(VEC_HOT_TABLE) || actual.has(VEC_COLD_TABLE);
  if (hasVectors || marker?.generation || (marker && !marker.degraded)) {
    for (const name of [VEC_HOT_TABLE, VEC_COLD_TABLE] as const) {
      if (!marker?.generation || normalizeDdl(actual.get(name) ?? '') !== normalizeDdl(vectorTableDdl(name, marker.dimension))) {
        throw new Error(`Missing or incompatible ledger vector index: ${name}`);
      }
    }
  }
  return 'current';
}

/** Maintenance must reject an incompatible archive before it closes the live connection. */
export function assertBackupLedger(db: DatabaseSync): void {
  if (assertLedgerLayout(db) !== 'current') throw new Error('备份未包含当前账本结构');
  if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('备份账本关联不完整');
}

/** Create the entire current layout atomically, never repair existing data. */
export function initLedgerSchema(db: Database, now: number = Date.now()): void {
  db.transaction(() => {
    if (assertLedgerLayout(db) === 'current') return;
    for (const ddl of LEDGER_DDL) db.exec(ddl);
    setLedgerMetaValue(db, 'schema_version', String(LEDGER_SCHEMA_VERSION), now);
    assertLedgerLayout(db);
  })();
}

/** Kernel startup only: settle interrupted work, not part of schema initialization. */
export function recoverInterruptedTurns(db: Database, now: number): void {
  // An interrupted model call is not proof of acceptance. Release the
  // partition's processing barrier without making that input learnable.
  db.prepare(`UPDATE atoms SET meta=json_set(meta,'$.modelUse','uncertain')
    WHERE kind='utterance' AND instr(meta,'"modelUse"')>0
      AND CASE WHEN json_valid(meta) THEN json_extract(meta,'$.modelUse')='pending' END`).run();
  db.prepare(`UPDATE turn_traces
    SET outcome = 'interrupted',
        finished_at = CASE WHEN finished_at > 0 THEN finished_at ELSE MAX(started_at, ?) END,
        error = COALESCE(error, 'process_interrupted')
    WHERE outcome = 'running'`).run(now);
}

/** 读取账本元数据（不存在的键返回 undefined）。 */
export function getLedgerMeta(db: LedgerReader, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM ledger_meta WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

/** 写入账本元数据（供 indexes.ts 的幂等重建标记使用）。 */
export function setLedgerMetaValue(
  db: Database,
  key: string,
  value: string,
  now: number = Date.now(),
): void {
  db.prepare(
    `INSERT INTO ledger_meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, now);
}
