import type { Database } from 'better-sqlite3';
import type { ApprovalOutcome, ChatMessage, ChatType, LlmService, ModelSlotValue, QuotedMessage, ToolSpec } from '../contracts.ts';
import type { PlatformNotice } from '../runtime/platform-contracts.ts';

// ---------- 作用域 / 可见性 / 隐私墙 ----------

/** 隐私可见性：public 全局公开；group_shared 群内共享；private 仅本人。 */
export type Visibility = 'public' | 'group_shared' | 'private';

/**
 * 认知作用域：`<network>:<chatType>:<targetId>`。
 * network 是独立于适配器 ID 的逻辑记忆域，例如 `qq`、`web` 或 `telegram`。
 * Telegram 超群以带符号的 chat ID 为目标，论坛话题只影响回复的投递地址。
 */
export type ScopeKey = `${string}:${ChatType}:${string}` | `persona:${string}`;

/** 专用于角色自传记忆，不能作为真实聊天隐私墙的会话作用域。 */
export const PERSONA_SELF_SCOPE_RE = /^persona:[A-Za-z0-9_-]{1,64}$/;

export type PersonaMemoryMode = 'shared' | 'persona';

export interface PersonaContext {
  personaId: string;
  memoryMode: PersonaMemoryMode;
}

/** 传输地址：`<adapterId>:<chatType>:<targetId>`；与 scopeKey 一一解耦。 */
export type Endpoint = `${string}:${ChatType}:${string}`;

/**
 * 发送者的群角色。**仅作为聊天上下文记录**；
 * 任何权限判定都不得使用它（管理员唯一信源是 `data/admins.json`）。
 */
export type SenderRole = 'owner' | 'admin' | 'member';

/** 管理员名单唯一信源（相对数据根目录）。 */
export const ADMIN_DIRECTORY_PATH = 'data/admins.json';

/** 私聊跨群召回的成员授权 TTL：30 天（按 `member_aliases.last_seen` 计算）。 */
export const MEMBER_ALIAS_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface ScopeParts {
  network: string;
  chatType: ChatType;
  targetId: string;
}

export interface EndpointParts {
  adapterId: string;
  chatType: ChatType;
  targetId: string;
}

/**
 * 检索数据视角：scopeKey 选择私聊或群聊数据作用域，uid 标识发起检索的用户。
 * 受信任的跨会话检索中二者可以不同，不能强制 uid 与 scopeKey 的目标一致。
 * 群聊看本群与 public；私聊看本人 private、public 与有成员别名授权的群共享数据。
 */
export interface PrivacyViewer {
  scopeKey: ScopeKey;
  network: string;
  chatType: ChatType;
  /** 私聊视角的用户 uid；群聊视角可省略。 */
  uid?: string;
  /** 回放/测试注入的当前时间（ms）；缺省用系统时间。 */
  now?: number;
}

export interface PrivacyClause {
  /** 可直接拼进 `WHERE` 的 SQL 片段；所有值走 params，绝不内联。 */
  sql: string;
  params: unknown[];
}

export interface PrivacyClauseOptions {
  memberAliasTtlMs?: number;
  personaContext?: PersonaContext;
  /** 非原子表（媒体与知识库）仅使用会话可见性条件。 */
  visibilityOnly?: boolean;
}

export interface MemberAliasInput {
  uid: string;
  /** 群作用域（`<network>:group:<gid>`）。 */
  scopeKey: ScopeKey;
  alias: string;
  /** 最近一次出现时间；TTL 与收权判定都以它为准。 */
  lastSeen?: number;
}

/**
 * 隐私墙：全库检索的唯一过滤实现（`visibility` + `scope_key` 双条件）。
 * - 群聊：public 或**本群** group_shared；
 * - 私聊：public、本人 private、以及 30 天 TTL 内 `member_aliases` 授权的群 group_shared。
 * `clause()` 的 tableAlias 只接受 `[A-Za-z_][A-Za-z0-9_]*` 白名单（防 SQL 注入）；
 * `memberAliasTtlMs` 缺省 30 天，传 0 表示关闭 TTL（离线回放场景）。
 */
export interface PrivacyWall {
  clause(
    viewer: PrivacyViewer,
    tableAlias?: string,
    options?: PrivacyClauseOptions,
  ): PrivacyClause;
  canRead(viewer: PrivacyViewer, atom: AtomRecord, options?: { personaContext?: PersonaContext }): boolean;
  recallScopes(viewer: PrivacyViewer, options?: { memberAliasTtlMs?: number }): ScopeKey[];
  grantMembership(input: MemberAliasInput): void;
  /** 退群即时收权；返回删除的别名行数。 */
  revokeMembership(uid: string, groupScopeKey: ScopeKey): number;
  /** 归一化平台 notice 的安全消费入口：`group_decrease` 触发收权。 */
  handleNotice(notice: PlatformNotice): { revoked: number };
}

// ---------- 认知 DAG：atoms / links / core_blocks ----------

/** 原子类型：Utterance（原话）、Claim（长期事实）、Directive（主动跟进计划）。 */
export type AtomKind = 'utterance' | 'claim' | 'directive';

/** 边类型：RELATES（图谱）、SUPERSEDES（硬更替）、DERIVED_FROM（证据溯源）。 */
export type LinkRelation = 'RELATES' | 'SUPERSEDES' | 'DERIVED_FROM';

/** 跟进计划：以 `Directive(followup)` 原子落库，M3 由轻调度器扫描。 */
export interface FollowupDirective {
  kind: 'followup';
  /** 到期时间（ms）。 */
  dueAt: number;
  reason: string;
  sourceAtomId?: string;
  status?: 'pending' | 'acked' | 'cancelled';
  attempts?: number;
}

export interface AtomRecord {
  /** 全局单调递增序号（SQLite AUTOINCREMENT），同时是 FTS/vec 的 rowid。 */
  seq: number;
  id: string;
  kind: AtomKind;
  scopeKey: ScopeKey;
  visibility: Visibility;
  personaId?: string;
  /** 入站适配器 ID（与 messageId 组合做写级幂等）。 */
  adapterId?: string;
  content: string;
  subjectKey?: string;
  /** 规范化锚点词（小写、去重、空格连接后落库）；SUPERSEDES 的确定性依据。 */
  anchors: string[];
  authorId?: string;
  authorName?: string;
  /** 仅记录，永不用于授权。 */
  senderRole?: SenderRole;
  messageId?: string;
  /** Vision/ASR 富化文本；参与检索与构图，不覆盖原始 content。 */
  enrichedText?: string;
  mediaSha256?: string;
  directive?: FollowupDirective;
  meta: Record<string, unknown>;
  /** 是否存在有效入向 SUPERSEDES 边（由数据库触发器维护）。 */
  isActive: boolean;
  supersededAt?: number;
  /** Absolute expiration timestamp in milliseconds. Omitted for durable claims. */
  expiresAt?: number;
  accessCount?: number;
  lastAccessAt?: number;
  createdAt: number;
}

export interface UtteranceInput {
  id?: string;
  scopeKey: ScopeKey;
  visibility: Visibility;
  personaId?: string;
  adapterId?: string;
  content: string;
  enrichedText?: string;
  mediaSha256?: string;
  authorId?: string;
  authorName?: string;
  senderRole?: SenderRole;
  messageId?: string;
  createdAt?: number;
  meta?: Record<string, unknown>;
}

export interface ClaimInput {
  id?: string;
  scopeKey: ScopeKey;
  visibility: Visibility;
  personaId?: string;
  content: string;
  /** 更替匹配的实体键（如 `user:u1:favorite-drink`）。 */
  subjectKey: string;
  /** 锚点词；缺省由实现按 content 分词推导。 */
  anchors?: readonly string[];
  /** 证据来源原子：写入 DERIVED_FROM 边。 */
  sourceAtomIds?: readonly string[];
  expiresAt?: number;
  createdAt?: number;
  meta?: Record<string, unknown>;
}

export interface DirectiveInput {
  id?: string;
  scopeKey: ScopeKey;
  visibility: Visibility;
  personaId?: string;
  directive: FollowupDirective;
  authorId?: string;
  createdAt?: number;
  meta?: Record<string, unknown>;
}

export interface LinkRecord {
  seq: number;
  srcId: string;
  dstId: string;
  relation: LinkRelation;
  scopeKey: ScopeKey;
  visibility: Visibility;
  weight: number;
  evidence?: string;
  meta: Record<string, unknown>;
  createdAt: number;
}

export interface LinkInput {
  srcId: string;
  dstId: string;
  relation: LinkRelation;
  scopeKey: ScopeKey;
  visibility: Visibility;
  weight?: number;
  evidence?: string;
  meta?: Record<string, unknown>;
  createdAt?: number;
}

/**
 * 确定性硬更替输入：新 Claim 与候选同 `scopeKey` / `visibility` / `subjectKey`，
 * 且剔除主体词、停用词与纯数字后**至少共享 1 个锚点词**（交集非空）时写入
 * `new -> old` 的 SUPERSEDES 边。真实更新会引入新词，因此不得使用子集判定。
 * 显式传 `targetAtomId` 时跳过锚点启发式，目标必须存在、活跃且同分区同主题。
 */
export interface SupersedeInput {
  scopeKey: ScopeKey;
  visibility: Visibility;
  personaId?: string;
  content: string;
  subjectKey: string;
  anchors?: readonly string[];
  sourceAtomIds?: readonly string[];
  evidence?: string;
  newClaimId?: string;
  meta?: Record<string, unknown>;
  /** 显式指定被更替的活跃 Claim（校验 scope/visibility/persona/subject）。 */
  targetAtomId?: string;
  /** 批量显式目标，必须全部活跃且同分区同主题；与 targetAtomId 互斥。 */
  targetAtomIds?: readonly string[];
  expiresAt?: number;
  createdAt?: number;
}

export interface SupersedeResult {
  claim: AtomRecord;
  superseded: readonly AtomRecord[];
  edges: readonly LinkRecord[];
}

export interface SupersedeRollbackResult {
  edgeSeq: number;
  restored: boolean;
  restoredAtomId?: string;
  ftsRestored: boolean;
  vecRestored: boolean;
}

export type MemorySourceTrust = 'admin_explicit' | 'inbound_private' | 'inbound_group' | 'model_or_third_party' | 'external_tool';

export interface SupersedeBatchRollbackResult {
  mergedAtomId: string;
  restoredAtomIds: readonly string[];
}

/** 手工“忘记”一条 Claim：写入 tombstone + SUPERSEDES，返回 edge 供 Studio 回滚。 */
export interface ForgetClaimInput {
  atomId: string;
  scopeKey: ScopeKey;
  personaId?: string;
  /** 可审计原因；写入 SUPERSEDES evidence。 */
  reason?: string;
  now?: number;
}

/** 授权成员（member_aliases）的只读视图；lastSeen 参与 30 天跨群 TTL。 */
export interface MemberAliasRecord {
  uid: string;
  alias: string;
  scopeKey: ScopeKey;
  visibility: 'group_shared';
  firstSeen: number;
  lastSeen: number;
}

export interface LedgerKindStat {
  kind: AtomKind;
  total: number;
  active: number;
}

/** 记忆概览：聊天 `/记忆` 与 Studio Space Lens 共用。 */
export interface LedgerScopeOverview {
  scopeKey: ScopeKey;
  activeClaims: number;
  totalAtoms: number;
  activeAtoms: number;
  coreBlocks: number;
  vectorizedAtoms: number;
  vectorEligibleAtoms: number;
  vectorCoverage: number;
  persona?: { id: string; name: string };
}

/** 记忆健康度：原子类型分布 + 向量回填覆盖率 + 成员授权数。 */
export interface LedgerScopeHealth extends LedgerScopeOverview {
  generatedAt: number;
  kinds: readonly LedgerKindStat[];
  pendingVectors: number;
  members: number;
}

export interface CoreBlock {
  scopeKey: ScopeKey;
  personaId?: string;
  key: string;
  visibility: Visibility;
  label: string;
  content: string;
  revision: number;
  updatedAt: number;
  meta: Record<string, unknown>;
}

export interface CoreBlockUpsert {
  scopeKey: ScopeKey;
  personaId?: string;
  key: string;
  visibility: Visibility;
  label: string;
  content: string;
  meta?: Record<string, unknown>;
  expectedRevision?: number;
}

/** 可编辑的核心块（低频刷新，参与稳态前缀而不是尾部召回）。 */
export interface CoreBlockStore {
  get(scopeKey: ScopeKey, key: string, personaId?: string): CoreBlock | undefined;
  list(scopeKey: ScopeKey, personaId?: string): CoreBlock[];
  upsert(input: CoreBlockUpsert): CoreBlock;
  remove(scopeKey: ScopeKey, key: string, personaId?: string): boolean;
}

// ---------- 人格（SQLite 事务化） ----------

export type PersonaToolMode = 'all' | 'selected' | 'none';

export interface PersonaPreferences {
  modelUid?: string;
  fallbackUid?: string;
  knowledgeBaseIds?: number[];
  voiceProfileId?: string;
  /** Missing means all permitted memes, empty means no memes. */
  memeTags?: string[];
  proactive?: 'inherit' | 'off';
}

export interface PersonaRecord {
  preferences?: PersonaPreferences;
  id: string;
  name: string;
  isDefault: boolean;
  /** 人格正文（对应 v1 systemPrompt）。 */
  body: string;
  memoryMode: PersonaMemoryMode;
  beginDialogs: ChatMessage[];
  /** 人格级工具范围：全部 / 仅选中 / 完全禁用。 */
  toolMode: PersonaToolMode;
  /** `toolMode === 'selected'` 时允许的工具名（规范去重后的暴露名）。 */
  selectedTools: string[];
  /** 该人格的 LLM 调用失败时优先使用的自定义回复。 */
  errorReply: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface PersonaCreateInput {
  preferences?: PersonaPreferences;
  id: string;
  name: string;
  body: string;
  memoryMode?: PersonaMemoryMode;
  beginDialogs?: readonly ChatMessage[];
  toolMode?: PersonaToolMode;
  selectedTools?: readonly string[];
  errorReply?: string;
}

export interface PersonaPatch {
  preferences?: PersonaPreferences;
  memoryMode?: PersonaMemoryMode;
  name?: string;
  body?: string;
  beginDialogs?: readonly ChatMessage[];
  toolMode?: PersonaToolMode;
  selectedTools?: readonly string[];
  errorReply?: string;
}

export interface PersonaEvolutionRecord {
  id: string;
  personaId: string;
  /** 受控演化区块：只允许 IRIS_EVOLUTION。 */
  block: 'IRIS_EVOLUTION';
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  proposedBody: string;
  rationale?: string;
  baseRevision: number;
  /** 裁决来源（只可能是 `allowed-once` 才应用）。 */
  approvalAction?: ApprovalOutcome;
  /** 审批备注（驳回原因/批准说明），持久化在 rationale 中回显。 */
  decisionNote?: string;
  createdAt: number;
  decidedAt?: number;
}

export interface PersonaEvolutionInput {
  personaId: string;
  proposedBody: string;
  rationale?: string;
  baseRevision?: number;
}

/**
 * 人格仓库：正文、会话绑定与 IRIS_EVOLUTION 演化区块统一走 SQLite 事务。
 * 更新使用 revision 乐观锁；任何一步失败必须整笔回滚。
 */
export interface PersonaStore {
  create(input: PersonaCreateInput): PersonaRecord;
  get(id: string): PersonaRecord | undefined;
  list(): PersonaRecord[];
  getDefault(): PersonaRecord | undefined;
  setDefault(id: string): PersonaRecord;
  update(id: string, patch: PersonaPatch, options?: { expectedRevision?: number }): PersonaRecord;
  listSelfMemories(id: string, limit?: number): AtomRecord[];
  addSelfMemory(id: string, input: { content: string; subjectKey?: string; origin?: 'tool_memory_save' }): AtomRecord;
  deleteSelfMemory(id: string, atomId: string): boolean;
  listSelfCoreBlocks(id: string, limit?: number): CoreBlock[];
  bindSession(scopeKey: string, personaId: string): void;
  unbindSession(scopeKey: string, expectedPersonaId: string): boolean;
  listBindings(): Array<{ scopeKey: string; personaId: string; boundAt: number }>;
  personaForSession(scopeKey: string): PersonaRecord | undefined;
  proposeEvolution(input: PersonaEvolutionInput): PersonaEvolutionRecord;
  listEvolutions(
    personaId?: string,
    status?: PersonaEvolutionRecord['status'],
  ): PersonaEvolutionRecord[];
  /** 只有 `allowed-once` 才会原子应用；`rejected` 落为 rejected，
   *  `cancelled` / `unavailable` 落为 cancelled（一律 fail-closed，不改正文）。
   *  同一条演化记录只能裁决一次（`allowed-once` 不是可复用令牌）。 */
  decideEvolution(evolutionId: string, outcome: ApprovalOutcome, note?: string): PersonaEvolutionRecord;
}

// ---------- 认知账本服务 ----------

export interface RecentAtomsOptions {
  personaContext?: PersonaContext;
  limit?: number;
  kinds?: readonly AtomKind[];
  /** 默认 false：只返回活跃原子。 */
  includeInactive?: boolean;
}

/** 可选长期提供者：宿主不缓存其权限或提示内容；撤销后回落到纯会话。 */
export interface LongTermMemoryService {
  readonly mode: 'full' | 'readonly' | 'off';
  /** 单条入站登记或按已登记 ID 复查同群近期原话及其已送达回复。不提供时不得学习。 */
  personaLearningWindow?(scopeKey: string, source: { adapterId: string; messageId: string; authorId: string } | { atomIds: readonly string[] }): {
    personaId: string;
    revision: number;
    lines: readonly (Pick<AtomRecord, 'seq' | 'id' | 'content' | 'createdAt'> & {
      authorId: string | null; impulseId: string; threadId: string | null;
    })[];
  } | undefined;
  /** 仅完整模式持有。会话账本的写权限每次调用都重新解析。 */
  readonly writer?: Pick<CognitiveLedger, 'appendClaim' | 'link' | 'supersede'> & {
    upsertBlock: CoreBlockStore['upsert'];
    addSelfMemory: PersonaStore['addSelfMemory'];
  };
  /** 只返回已通过隐私墙的当前分区内容。动态经历不得进入稳定前缀。 */
  context(input: WorkingMemoryInput, limit: number): {
    blocks: readonly Pick<CoreBlock, 'key' | 'label' | 'content'>[];
    experiences: readonly Pick<AtomRecord, 'id' | 'content'>[];
    selfBlocks: readonly Pick<CoreBlock, 'key' | 'label' | 'content'>[];
  };
}

/** 认知 DAG 账本：Append-Only 写入、确定性更替、可回滚，全部同库事务。 */
export interface CognitiveLedger {
  /** 当前长期提供者授权；未提供服务时必须是 off。 */
  readonly longTermMode: 'full' | 'readonly' | 'off';
  appendUtterance(input: UtteranceInput): AtomRecord;
  appendClaim(input: ClaimInput): AtomRecord;
  appendDirective(input: DirectiveInput): AtomRecord;
  link(input: LinkInput): LinkRecord;
  supersede(input: SupersedeInput): SupersedeResult;
  /** 归档式忘记：tombstone + SUPERSEDES，绝不物理删除原子；返回的 edges 可回滚。 */
  forgetClaim(input: ForgetClaimInput): SupersedeResult;
  rollbackSupersede(edgeSeq: number): SupersedeRollbackResult;
  rollbackSupersedeBatch(mergedAtomId: string): SupersedeBatchRollbackResult;
  getAtom(id: string): AtomRecord | undefined;
  recentAtoms(scopeKey: ScopeKey, options?: RecentAtomsOptions): AtomRecord[];
  scopeOverview(scopeKey: ScopeKey, personaContext?: PersonaContext): LedgerScopeOverview;
  scopeHealth(scopeKey: ScopeKey): LedgerScopeHealth;
  listGroupMembers(scopeKey: ScopeKey): MemberAliasRecord[];
  grantGroupMembership(input: MemberAliasInput): void;
  withdrawGroupMembership(uid: string, groupScopeKey: ScopeKey): number;
  readonly coreBlocks: CoreBlockStore;
  readonly personas: PersonaStore;
  readonly privacy: PrivacyWall;
}

// ---------- 4 段式工作记忆（M2） ----------

export type WorkingMemorySegmentName =
  | 'stable_anchor'
  | 'recent_window'
  | 'auto_memory'
  | 'current_impulse';

export interface WorkingMemorySegment {
  /** 1 稳态锚点 → 2 近期现场窗 → 3 自动工作记忆 → 4 当前刺激。 */
  index: 1 | 2 | 3 | 4;
  name: WorkingMemorySegmentName;
  text: string;
  chars: number;
}

/** 当前刺激：当前消息（含富化文本/引用元信息）+ 精确时间。 */
export interface CurrentStimulus {
  text: string;
  receivedAt?: number;
  messageId?: string;
  senderId?: string;
  senderName?: string;
  /** Platform group id, never the internal scope or a per-sender suffix. */
  groupId?: string;
  groupName?: string;
  atomId?: string;
  seq?: number;
  enrichedText?: string;
  quoted?: QuotedMessage;
}

export interface WorkingMemoryInput {
  personaId: string;
  personaContext?: PersonaContext;
  /** 常驻工具表：只序列化 `resident === true` 的 Schema，并按 name 排序。 */
  tools: readonly ToolSpec[];
  scopeKey: ScopeKey;
  viewer: PrivacyViewer;
  current: CurrentStimulus;
  /** Segment 3 的尾部自动工作记忆（由 RecallService 产出）。 */
  autoMemory?: string;
  /** 寒暄轮跳过 S3 角色自我记忆。 */
  skipAutomaticRecall?: boolean;
  /** 本轮按相关性匹配的当前角色经历，装配时与最新经历合并。 */
  matchingPersonaSelfMemories?: readonly Pick<AtomRecord, 'id' | 'content'>[];
  /** 最近活跃交互条数，默认私聊 24、群聊 16。 */
  activeLimit?: number;
  /** 唤醒前旁听原文条数，默认私聊 8、群聊 10，实现钳制在 5–10。 */
  observeLimit?: number;
  /** Segment 2 字符预算（含标题/格式），默认私聊 8000、群聊 6000。 */
  recentCharBudget?: number;
  /** Sender-local short-term history exclusion; never widens PrivacyWall. */
  boundary?: { floorSeq: number; excludedSeqs: readonly number[] };
  /** 仅在原生话题或当前群的已授权近期窗内收窄。消息号不是授权，也不据此扩大检索。 */
  recentFocus?: {
    threadId?: string;
    requester?: string;
    replyTo?: string;
    relatedIds?: readonly string[];
    groupReview?: boolean;
  };
  /** 低频 core_blocks 条数上限，默认 4。 */
  coreBlockLimit?: number;
  /** 目标模型原生支持 tools 时，S1 不重复序列化工具 parameters（默认 true）。 */
  nativeTools?: boolean;
  /** 按当前可用工具、作用域和权限选择的动态提示，仅进入 Segment 3。 */
  capabilityHints?: readonly string[];
  /** 本轮覆盖的 IANA 时区（如 `Asia/Shanghai`）；缺省沿用 assembler 时区配置。 */
  timezone?: string;
  /** 只影响 Segment 4 当前刺激；不得改变 Segment 1 / stablePrefix。 */
  segment4?: Partial<Segment4PromptOptions>;
}

export interface Segment4PromptOptions {
  datetimeSystemPrompt: boolean;
  identifier: boolean;
  groupNameDisplay: boolean;
  promptPrefix: string;
}

/**
 * 4 段式上下文帧。
 * `stablePrefix = segment1`：同 scope 逐字节确定，才能自然保持前缀缓存；
 * Segment 2 作为独立历史消息，Segment 3/4 紧随其后。
 */
export interface WorkingMemoryFrame {
  segments: readonly WorkingMemorySegment[];
  /** Persona experience claims actually included in Segment 3. */
  personaMemoryIds: readonly string[];
  /** Segment 1 的独立边界（M3 直接在此打缓存断点，不需要再解析整帧）。 */
  segment1: WorkingMemorySegment;
  text: string;
  stablePrefix: string;
  chars: number;
  activeCount: number;
  observeCount: number;
}

/**
 * 近期现场窗直接查 `atoms`：活跃交互 + `meta.observed = true` 的唤醒前旁听原文，
 * 保留完整 `content` 与 `enriched_text`，不做头删双轨、不做原地短句折叠。
 */
export interface WorkingMemoryAssembler {
  assemble(input: WorkingMemoryInput): WorkingMemoryFrame;
  readonly maxObserve: number;
}

export interface RecentHistoryWindow extends WorkingMemorySegment { activeCount: number; observeCount: number; }
export interface RecentHistoryService { readonly maxObserve: number; buildWindow(input: WorkingMemoryInput, currentSeq: number): RecentHistoryWindow; }

export interface WorkingMemoryOptions {
  recentHistory: RecentHistoryService;
  activeLimit?: number;
  observeLimit?: number;
  recentCharBudget?: number;
  coreBlockLimit?: number;
  /** 可选 IANA 时区或动态读取函数；缺省或非法时回退宿主机本地时区。 */
  timezone?: string | (() => string | undefined);
}

// ---------- 本地四路同源召回（M2） ----------

export type RecallPath = 'fts' | 'hot' | 'cold' | 'graph' | 'alias' | 'time';

export interface RecallQuery {
  personaContext?: PersonaContext;
  scopeKey: ScopeKey;
  viewer: PrivacyViewer;
  text: string;
  /** 查询向量；缺省时跳过热/冷向量两路（仍保留 FTS/图谱/别名）。 */
  embedding?: Float32Array;
  limit?: number;
  charBudget?: number;
  /** 自动回忆排除当前批次原话并对弱匹配弃权。 */
  automatic?: { inboundAtomIds: readonly string[]; boundary?: WorkingMemoryInput['boundary']; nativeThread?: string | null };
  /** 每路初始候选数（默认 30）。 */
  candidateLimit?: number;
}

export interface RecallHit {
  seq: number;
  atomId: string;
  scopeKey: ScopeKey;
  visibility: Visibility;
  content: string;
  enrichedText?: string;
  score: number;
  paths: readonly RecallPath[];
  graphStrength?: number;
}

/** 单路漏斗：候选 → 隐私墙放行 → 排除失效 → 新命中。 */
export interface RecallFunnel {
  path: RecallPath;
  candidates: number;
  allowed: number;
  added: number;
  supersededDropped: number;
  ms: number;
}

/** 供 Studio「四路 Recall 隐私墙调试漏斗」直接展示的明细。 */
export interface RecallDebug {
  paths: readonly RecallFunnel[];
  aliases: readonly string[];
  scopes: readonly ScopeKey[];
  candidates: number;
  allowed: number;
  supersededDropped: number;
  deduped: number;
  final: number;
  truncated: boolean;
  charBudget: number;
  chars: number;
  ms: number;
}

export interface RecallResult {
  hits: readonly RecallHit[];
  text: string;
  debug: RecallDebug;
}

export interface RecallService {
  recordAutoAccess?(atomIds: readonly string[]): void;
  recall(query: RecallQuery): RecallResult;
  recallAsync?(query: RecallQuery, signal: AbortSignal): Promise<RecallResult>;
  recallPersonaSelf?(personaId: string, query: Pick<RecallQuery, 'text' | 'embedding' | 'viewer'>): Pick<AtomRecord, 'id' | 'content'>[];
  queryEmbedding?(text: string, signal: AbortSignal, timeoutMs?: number): Promise<Float32Array | undefined>;
}

export interface RecallOptions {
  timezone?: string | (() => string | undefined);
  rrfK?: number;
  weights?: Partial<Record<RecallPath, number>>;
  memberAliasTtlMs?: number;
  candidateLimit?: number;
  /** 结构化告警出口（默认 console.warn）；向量层降级必须留痕，禁止静默吞错。 */
  log?: { warn(message: string, detail?: unknown): void };
}

// ---------- 单一云端 Distiller（M2） ----------

export type DistillClaimCategory = 'preference' | 'identity' | 'project_fact' | 'correction' | 'temporary';

export interface DistillClaimDraft {
  ref: string;
  content: string;
  subjectKey: string;
  category: DistillClaimCategory;
  expiresAt?: number;
  dueAt?: number;
  resolvesOpenLoopId?: string;
  confidence: number;
  anchors?: readonly string[];
  /** 证据来源 Utterance 的 seq；写入 DERIVED_FROM。 */
  sourceSeqs?: readonly number[];
}

export interface DistillRelationDraft {
  srcRef: string;
  dstRef: string;
  evidence?: string;
  weight?: number;
}

export interface DistillSupersedeDraft {
  srcRef: string;
  targetAtomId: string;
}

export interface DistillOutput {
  claims?: readonly DistillClaimDraft[];
  relations?: readonly DistillRelationDraft[];
  supersedes?: readonly DistillSupersedeDraft[];
}

export type DistillSkipReason = 'budget' | 'backoff' | 'empty';

export interface DistillBudgetSnapshot {
  /** UTC 自然日 `YYYY-MM-DD`。 */
  day: string;
  limit: number;
  spent: number;
  remaining: number;
}

export interface DistillResult {
  ok: boolean;
  skipped?: DistillSkipReason;
  error?: string;
  /** 指数退避后的下一次允许时间（ms）。 */
  retryAt?: number;
  processed: number;
  /** 只在处理成功或拒绝批次已持久搁置后推进。 */
  cursor?: number;
  claims: number;
  relations: number;
  supersedes: number;
  tokensUsed: number;
  budget: DistillBudgetSnapshot;
}

export interface Distiller {
  distill(scopeKey: ScopeKey, personaContext?: PersonaContext): Promise<DistillResult>;
  budget(): DistillBudgetSnapshot;
}

export interface DistillerOptions {
  timezone?: string | (() => string | undefined);
  db: Database;
  llm: LlmService;
  now?: () => number;
  dailyTokenBudget?: number;
  batchSize?: number;
  model?: ModelSlotValue;
  /** 指数退避基数（默认 60s；1m/2m/4m…）。 */
  backoffBaseMs?: number;
  signal?: AbortSignal;
}
