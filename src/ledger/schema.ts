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
 * - `persona_id` 为 NULL 时属于共用大脑，独立人格的分区仍须经过作用域与可见性校验。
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
export const LEDGER_SCHEMA_VERSION = 9;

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
  `CREATE INDEX IF NOT EXISTS idx_atoms_wm_observed
    ON atoms (scope_key, is_active, (COALESCE(CASE WHEN json_valid(meta) THEN json_extract(meta, '$.observed') END, 0) = 1), seq DESC);`,
  'CREATE INDEX IF NOT EXISTS idx_atoms_active_subject ON atoms (scope_key, visibility, subject_key, is_active);',
  'CREATE INDEX IF NOT EXISTS idx_atoms_kind_time ON atoms (kind, created_at DESC);',
  'CREATE INDEX IF NOT EXISTS idx_atoms_media ON atoms (media_sha256);',
  'DROP INDEX IF EXISTS uq_atoms_adapter_message;',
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

function setLedgerMeta(db: Database, key: string, value: string, now: number): void {
  db.prepare(
    `INSERT INTO ledger_meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, now);
}

/**
 * `CREATE TABLE IF NOT EXISTS` 不会给已存在的人格表补列，因此显式添加能力配置列。
 * 只做**纯增列**（带默认值/nullable），幂等且可安全重复执行；不做任何数据回填。
 */
const ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  {
    table: 'personas',
    column: 'memory_mode',
    ddl: "TEXT NOT NULL DEFAULT 'shared' CHECK (memory_mode IN ('shared', 'persona'))",
  },
  { table: 'atoms', column: 'persona_id', ddl: 'TEXT' },
  { table: 'atoms', column: 'expires_at', ddl: "INTEGER CHECK (expires_at IS NULL OR (kind = 'claim' AND scope_key NOT LIKE 'persona:%' AND typeof(expires_at) = 'integer' AND expires_at > created_at))" },
  { table: 'atoms', column: 'access_count', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'atoms', column: 'last_access_at', ddl: 'INTEGER' },
  { table: 'core_blocks', column: 'persona_id', ddl: 'TEXT' },
  { table: 'effect_outbox', column: 'reply_snapshot', ddl: 'TEXT' },
  {
    table: 'personas',
    column: 'tool_mode',
    ddl: "TEXT NOT NULL DEFAULT 'all' CHECK (tool_mode IN ('all', 'selected', 'none'))",
  },
  { table: 'personas', column: 'selected_tools', ddl: "TEXT NOT NULL DEFAULT '[]'" },
  { table: 'personas', column: 'error_reply', ddl: "TEXT NOT NULL DEFAULT ''" },
  { table: 'personas', column: 'is_default', ddl: 'INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1))' },
];

function applyAdditiveColumns(db: Database): void {
  for (const item of ADDITIVE_COLUMNS) {
    const columns = db.prepare(`PRAGMA table_info(${item.table})`).all() as Array<{ name: string }>;
    if (columns.some((column) => column.name === item.column)) continue;
    db.exec(`ALTER TABLE ${item.table} ADD COLUMN ${item.column} ${item.ddl}`);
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
    const normalizeDdl = (sql: string): string => sql.replace(/IF NOT EXISTS/gi, '').replace(/(CREATE TABLE\s+)"(\w+)"/i, '$1$2').replace(/\s+/g, ' ').trim().replace(/;$/, '');
    for (const [table, ddl] of [['turn_traces', TURN_TRACES_DDL], ['proactive_feedback', PROACTIVE_FEEDBACK_DDL], ['media_assets', MEDIA_ASSETS_DDL]] as const) {
      const existing = db.prepare<[string], { sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      const extraUnique = table === 'media_assets' && db.prepare("SELECT 1 FROM pragma_index_list(?) WHERE \"unique\" = 1 AND origin = 'c'").get(table);
      if (existing && (normalizeDdl(existing.sql) !== normalizeDdl(ddl) || extraUnique)) {
        db.exec(`DROP TABLE ${table}`);
        if (table === 'media_assets') db.exec('DROP TABLE IF EXISTS fts_media');
      }
    }
    for (const statement of LEDGER_DDL) {
      const trimmed = statement.trim();
      if (trimmed) db.exec(trimmed);
    }
    applyAdditiveColumns(db);
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_personas_default ON personas (is_default) WHERE is_default = 1;
      UPDATE personas SET is_default = 1
      WHERE NOT EXISTS (SELECT 1 FROM personas WHERE is_default = 1)
        AND id = (
          SELECT id FROM personas ORDER BY (id = 'kenshio') DESC, created_at ASC, id ASC LIMIT 1
        );
    `);
    const coreColumns = db.prepare('PRAGMA table_info(core_blocks)').all() as Array<{ name: string; pk: number }>;
    if (coreColumns.some((column) => column.pk > 0)) {
      db.exec(`
        CREATE TABLE core_blocks_partitioned (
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
        INSERT INTO core_blocks_partitioned
          (scope_key, persona_id, key, visibility, label, content, revision, updated_at, meta)
        SELECT scope_key, persona_id, key, visibility, label, content, revision, updated_at, meta
        FROM core_blocks;
        DROP TABLE core_blocks;
        ALTER TABLE core_blocks_partitioned RENAME TO core_blocks;
      `);
    }
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_core_blocks_partition
        ON core_blocks(scope_key, key, COALESCE(persona_id, ''));
      CREATE INDEX IF NOT EXISTS idx_core_blocks_scope ON core_blocks(scope_key, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_atoms_scope_persona ON atoms(scope_key, persona_id, is_active, seq DESC);
      DROP TRIGGER IF EXISTS trg_atoms_append_only;
      DROP TRIGGER IF EXISTS trg_links_supersede_scope;
    `);
    for (const statement of TRIGGER_DDL) db.exec(statement);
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
    ).run(LEDGER_SCHEMA_VERSION, 'memory_review_queue', now);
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
