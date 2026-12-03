import type { Database } from 'better-sqlite3';

/**
 * v2 认知账本建表 DDL（单文件 `data/memory.db`）。
 *
 * 设计红线（AGENTS.md §1、§3）：
 * - `atoms` 为 Append-Only：Utterance/Claim 正文、id、作用域、时间等列由触发器禁止原地修改，
 *   且禁止 DELETE；只允许更新 `enriched_text` / `media_sha256` / `meta` 等富化元数据，
 *   以及 Directive 的 `directive_json` 运营状态（pending → acked/cancelled）。
 * - 全局单调 `seq`（`INTEGER PRIMARY KEY AUTOINCREMENT`）同时作为 FTS5/vec0 的 rowid。
 * - **不建 `tier` 列**：v1 把层级与生命周期混用，v2 用 `kind` + `is_active` + SUPERSEDES 边表达。
 * - **不建 `persona_id` 列**：共用大脑只按 `scope_key` + `visibility` 隔离；人格只影响稳态前缀。
 * - SUPERSEDES 的激活/回滚由链接表触发器维护：插入边即停用旧 Claim，删除边即恢复，
 *   因此回滚不需要第二份状态，天然与原文字段解耦。
 * - 被更替 Claim 的原始向量字节归档在普通表 `atom_embeddings`：`vec_atoms_hot` /
 *   `vec_atoms_cold` 都是**活跃**检索表（M2 四路召回会正常检索冷表），失效向量绝不能
 *   留在其中；回滚时从归档表取回，无需重复调用 embedding API。
 * - vec0 虚表**不在这里建**：`src/ledger/indexes.ts` 负责在事务外创建/重建（见 LEDGER-02）。
 *
 * 所有 DDL 均为幂等语句，可在已有库上重复执行。
 */

/** 账本结构版本（写入 ledger_meta，用于未来的结构演进；与 CONTRACT_VERSION 独立）。 */
export const LEDGER_SCHEMA_VERSION = 4;

/** 必须存在的普通表（不含 FTS5 虚表）。 */
export const LEDGER_TABLES = [
  'atoms',
  'links',
  'core_blocks',
  'personas',
  'persona_sessions',
  'persona_evolutions',
  'member_aliases',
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
  'schema_migrations',
  'inbound_dedupe',
] as const;

/** 必须存在的 FTS5 虚表。 */
export const LEDGER_FTS_TABLES = ['fts_atoms', 'fts_media'] as const;

/** 向量表名（由 indexes.ts 在事务外按维度创建）。 */
export const VEC_HOT_TABLE = 'vec_atoms_hot';
export const VEC_COLD_TABLE = 'vec_atoms_cold';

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
  BEFORE UPDATE OF id, kind, scope_key, visibility, adapter_id, content, subject_key, anchors,
    author_id, author_name, sender_role, message_id, created_at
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
        AND new_atom.subject_key = old_atom.subject_key
        AND new_atom.subject_key IS NOT NULL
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
  ATOMS_DDL,
  LINKS_DDL,
  `
  CREATE TABLE IF NOT EXISTS core_blocks (
    scope_key TEXT NOT NULL,
    key TEXT NOT NULL,
    visibility TEXT NOT NULL CHECK (visibility IN ('public', 'group_shared', 'private')),
    label TEXT NOT NULL,
    content TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    meta TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (scope_key, key)
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS personas (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    body TEXT NOT NULL,
    begin_dialogs TEXT NOT NULL DEFAULT '[]',
    tool_mode TEXT NOT NULL DEFAULT 'all' CHECK (tool_mode IN ('all', 'selected', 'none')),
    selected_tools TEXT NOT NULL DEFAULT '[]',
    error_reply TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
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
  'CREATE INDEX IF NOT EXISTS idx_atoms_active_subject ON atoms (scope_key, visibility, subject_key, is_active);',
  'CREATE INDEX IF NOT EXISTS idx_atoms_kind_time ON atoms (kind, created_at DESC);',
  'CREATE INDEX IF NOT EXISTS idx_atoms_media ON atoms (media_sha256);',
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_atoms_adapter_message
    ON atoms (adapter_id, message_id)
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
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (scope_key, idempotency_key)
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at INTEGER NOT NULL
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
  `CREATE INDEX IF NOT EXISTS idx_atoms_scope_observed
    ON atoms (scope_key, visibility, seq DESC)
    WHERE COALESCE(CASE WHEN json_valid(meta) THEN json_extract(meta, '$.observed') END, 0) = 1;`,
  `CREATE INDEX IF NOT EXISTS idx_atoms_directive_pending
    ON atoms (kind, json_extract(directive_json, '$.dueAt'))
    WHERE kind = 'directive'
      AND COALESCE(json_extract(directive_json, '$.status'), 'pending') IN ('pending', 'sending');`,
  ...TRIGGER_DDL,
  `CREATE VIRTUAL TABLE IF NOT EXISTS fts_atoms USING fts5(content_seg, tokenize = 'unicode61');`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS fts_media USING fts5(content_seg, tokenize = 'unicode61');`,
];

function readLedgerSchemaVersion(db: Database): number | undefined {
  try {
    const row = db
      .prepare("SELECT value FROM ledger_meta WHERE key = 'schema_version'")
      .get() as { value: string } | undefined;
    const parsed = Number(row?.value);
    return Number.isFinite(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 旧版 `turn_traces.outcome` CHECK 不允许 running/interrupted。
 * `CREATE TABLE IF NOT EXISTS` 不会修改既有约束，因此这里做一次显式重建。
 */
function migrateTurnTraceOutcomeConstraint(db: Database): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'turn_traces'")
    .get() as { sql: string | null } | undefined;
  const sql = row?.sql;
  if (!sql || ["'running'", "'interrupted'", "'aborted'"].every((outcome) => sql.includes(outcome))) return;

  db.exec(`
    DROP INDEX IF EXISTS idx_turn_traces_scope_time;
    DROP INDEX IF EXISTS idx_turn_traces_impulse;
    ALTER TABLE turn_traces RENAME TO turn_traces_legacy;
  `);
  db.exec(TURN_TRACES_DDL);
  db.exec(`
    INSERT INTO turn_traces (
      id, impulse_id, scope_key, route, node_path, segment_tokens,
      prompt_tokens, completion_tokens, cached_tokens, recall_debug,
      gate_decisions, effects, impulse_json, persona_id, parameters_json,
      outcome, error, started_at, finished_at
    )
    SELECT
      id, impulse_id, scope_key, route, node_path, segment_tokens,
      prompt_tokens, completion_tokens, cached_tokens, recall_debug,
      gate_decisions, effects, impulse_json, persona_id, parameters_json,
      outcome, error, started_at, finished_at
    FROM turn_traces_legacy;
    DROP TABLE turn_traces_legacy;
  `);
}

/**
 * 2.0 反馈表同时扩展 status(hushed) 与 action_tier。
 * SQLite 无法原地修改 CHECK，因此仅在约束/列缺失时重建；重复执行完全幂等。
 */
function migrateProactiveFeedbackSchema(db: Database): void {
  const table = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'proactive_feedback'")
    .get() as { sql: string | null } | undefined;
  if (!table?.sql) return;
  const columns = db.prepare('PRAGMA table_info(proactive_feedback)').all() as Array<{ name: string }>;
  const hasActionTier = columns.some((column) => column.name === 'action_tier');
  if (table.sql.includes("'hushed'") && hasActionTier) return;

  const entering = db
    .prepare("SELECT COALESCE(MAX(id), 0) AS id FROM proactive_feedback")
    .get() as { id: number } | undefined;
  db.exec(`
    DROP INDEX IF EXISTS idx_proactive_feedback_scope;
    DROP INDEX IF EXISTS idx_proactive_feedback_delivery;
    ALTER TABLE proactive_feedback RENAME TO proactive_feedback_legacy;
  `);
  db.exec(PROACTIVE_FEEDBACK_DDL);
  const legacyColumns = new Set(
    (db.prepare('PRAGMA table_info(proactive_feedback_legacy)').all() as Array<{ name: string }>)
      .map((column) => column.name),
  );
  db.exec(`
    INSERT INTO proactive_feedback (
      id, impulse_id, scope_key, status, action_tier, value_multiplier,
      delivered_at, replied_at, swept_at
    )
    SELECT
      id, impulse_id, scope_key, status,
      ${legacyColumns.has('action_tier') ? "COALESCE(action_tier, 'text')" : "'text'"},
      value_multiplier, delivered_at, replied_at, swept_at
    FROM proactive_feedback_legacy;
    DROP TABLE proactive_feedback_legacy;
  `);
  if (entering?.id) {
    const updated = db
      .prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'proactive_feedback'")
      .run(entering.id);
    if (updated.changes === 0) {
      db.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES ('proactive_feedback', ?)").run(entering.id);
    }
  }
}

function setLedgerMeta(db: Database, key: string, value: string, now: number): void {
  db.prepare(
    `INSERT INTO ledger_meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, now);
}

/**
 * `CREATE TABLE IF NOT EXISTS` 不会给已存在的老库补列，表情包判定列必须显式 ALTER。
 * 只做**纯增列**（带默认值/nullable），幂等且可安全重复执行；不做任何数据回填。
 */
const ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  { table: 'media_assets', column: 'is_animated_meme', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'media_assets', column: 'is_meme', ddl: 'INTEGER' },
  { table: 'media_assets', column: 'meme_confidence', ddl: 'REAL' },
  {
    table: 'personas',
    column: 'tool_mode',
    ddl: "TEXT NOT NULL DEFAULT 'all' CHECK (tool_mode IN ('all', 'selected', 'none'))",
  },
  { table: 'personas', column: 'selected_tools', ddl: "TEXT NOT NULL DEFAULT '[]'" },
  { table: 'personas', column: 'error_reply', ddl: "TEXT NOT NULL DEFAULT ''" },
];

function applyAdditiveColumns(db: Database): void {
  for (const item of ADDITIVE_COLUMNS) {
    const columns = db.prepare(`PRAGMA table_info(${item.table})`).all() as Array<{ name: string }>;
    if (columns.some((column) => column.name === item.column)) continue;
    db.exec(`ALTER TABLE ${item.table} ADD COLUMN ${item.column} ${item.ddl}`);
  }
}

function migrateMediaAssetConstraints(db: Database): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'media_assets'")
    .get() as { sql: string };
  const uniqueIndexes = db.prepare('SELECT name, partial FROM pragma_index_list(?) WHERE "unique" = 1')
    .all('media_assets') as Array<{ name: string; partial: number }>;
  let hasScopedIdentity = false;
  const obsoleteIndexes = new Set<string>();
  for (const index of uniqueIndexes) {
    const columns = db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno')
      .all(index.name) as Array<{ name: string | null }>;
    if (columns.length === 1 && columns[0]?.name === 'sha256') obsoleteIndexes.add(index.name);
    if (index.partial === 0 && columns.length === 2
      && columns.some((column) => column.name === 'sha256')
      && columns.some((column) => column.name === 'scope_key')) hasScopedIdentity = true;
  }
  const allowsFile = ['kind', 'role'].every((column) => {
    const constraint = new RegExp(`CHECK\\s*\\(\\s*${column}\\s+IN\\s*\\(([^)]*)\\)`, 'i').exec(table.sql);
    return constraint?.[1]?.includes("'file'");
  });
  if (hasScopedIdentity && obsoleteIndexes.size === 0 && allowsFile) return;

  const indexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'media_assets' AND sql IS NOT NULL")
    .all() as Array<{ name: string; sql: string }>;
  const sequence = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'media_assets'")
    .get() as { seq: number } | undefined;
  const columns = db.prepare('PRAGMA table_info(media_assets)').all() as Array<{ name: string }>;
  const columnList = columns.map((column) => `"${column.name.replaceAll('"', '""')}"`).join(', ');
  db.exec(MEDIA_ASSETS_DDL.replace('IF NOT EXISTS media_assets', 'media_assets_migrated'));
  db.exec(`INSERT INTO media_assets_migrated (${columnList}) SELECT ${columnList} FROM media_assets`);
  db.exec('DROP TABLE media_assets; ALTER TABLE media_assets_migrated RENAME TO media_assets');
  for (const index of indexes) {
    if (!obsoleteIndexes.has(index.name)) db.exec(index.sql);
  }
  if (sequence) {
    const updated = db.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'media_assets'").run(sequence.seq);
    if (updated.changes === 0) {
      db.prepare("INSERT OR REPLACE INTO sqlite_sequence(name, seq) VALUES ('media_assets', ?)").run(sequence.seq);
    }
  }
}

/**
 * 初始化/升级账本结构。幂等，可安全地对已有库重复调用。
 *
 * 注意：**不要**在这里创建 vec0 虚表——vec0 的 DROP/CREATE 必须留在 SQLite 事务之外，
 * 由 `ensureVectorIndex()` 负责（见 LEDGER-02）。
 */
export function initLedgerSchema(db: Database, now: number = Date.now()): void {
  const existingVersion = readLedgerSchemaVersion(db);
  if (existingVersion !== undefined && existingVersion > LEDGER_SCHEMA_VERSION) {
    throw new Error(
      `ledger schema version ${existingVersion} is newer than supported version ${LEDGER_SCHEMA_VERSION}; refusing to overwrite`,
    );
  }
  const apply = db.transaction(() => {
    migrateTurnTraceOutcomeConstraint(db);
    migrateProactiveFeedbackSchema(db);
    for (const statement of LEDGER_DDL) {
      const trimmed = statement.trim();
      if (trimmed) db.exec(trimmed);
    }
    applyAdditiveColumns(db);
    migrateMediaAssetConstraints(db);
    // 崩溃中断的回合必须从"隐身"变成可解释的终态；在启动建表阶段统一修复。
    db.prepare(
      `UPDATE turn_traces
       SET outcome = 'interrupted',
           finished_at = CASE WHEN finished_at > 0 THEN finished_at ELSE started_at END,
           error = COALESCE(error, 'process_interrupted')
       WHERE outcome = 'running'`,
    ).run();
    setLedgerMeta(db, 'schema_version', String(LEDGER_SCHEMA_VERSION), now);
    db.prepare(
      `INSERT OR IGNORE INTO schema_migrations (version, name, applied_at)
       VALUES (?, ?, ?)`,
    ).run(LEDGER_SCHEMA_VERSION, 'p5_2_storage_hygiene', now);
    // storage-sqlite 在 ledger 初始化之前就要能拒绝高版本库，因此在它自己的 meta 表同步一份版本。
    try {
      db.prepare(
        `INSERT INTO meta (key, value) VALUES ('ledger_schema_version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(String(LEDGER_SCHEMA_VERSION));
    } catch {
      // 纯 ledger 测试库可能没有 storage meta 表；不影响核心结构。
    }
  });
  apply();
}

/** 读取账本元数据（不存在的键返回 undefined）。 */
export function getLedgerMeta(db: Database, key: string): string | undefined {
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
  setLedgerMeta(db, key, value, now);
}
