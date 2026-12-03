/**
 * 评估底座类型契约（M1）。
 *
 * 设计目标：语料、跑器、指标三部分只通过这些类型耦合，成员之间不需要互相读实现。
 * 具体规范见 `docs/architecture/EVAL-SYSTEM.md`；本文件只放类型，不放逻辑。
 */

export type EvalTier = 'smoke' | 'memory' | 'persona' | 'proactive' | 'safety' | 'tools';

export type EvalSource = 'replay' | 'synthetic';

export interface EvalSession {
  platform?: string;
  chatType: 'group' | 'private';
  sessionId: string;
  groupId?: string;
  senderId: string;
  senderName: string;
}

export interface EvalMemorySeed {
  content: string;
  scopeKey?: string;
  visibility?: 'group_shared' | 'private';
  tier?: 'L2' | 'L3';
  confidence?: number;
  /** 写入时间（epoch ms）；缺省用场景基准时间。用于时效/冲突场景。 */
  createdAt?: number;
}

export interface EvalScriptStep {
  type?: 'reply' | 'throw' | 'hang';
  code?: import('../plugins/llm-router/openai-driver.ts').LlmErrorCode;
  message?: string;
  /** 本次 chat 返回的文本（模拟模型输出）。 */
  text?: string;
  /** 本次 chat 返回的工具调用（模拟模型决定调用工具）。 */
  toolCalls?: Array<{ name: string; args?: unknown }>;
}

export interface EvalAliasSeed {
  uid: string;
  alias: string;
  visibility?: 'group_shared' | 'private';
}

export interface EvalProactiveMessage {
  text: string;
  senderName?: string;
  /** 距场景基准时间多少分钟前发生。 */
  minutesAgo: number;
}

export interface EvalProactiveSeed {
  /** 真人消息时间线（按 minutesAgo 由远到近执行 observe）。 */
  messages: EvalProactiveMessage[];
  /** 记忆增量场景的 claim 夹具（真实写入 atoms kind='claim'）。 */
  claims?: Array<{
    text: string;
    subjectKey: string;
    confidence?: number;
    minutesAgo?: number;
  }>;
  /** 引擎 2.0 配置覆盖（未知 v1 字段会被归一化器丢弃）。 */
  config?: Record<string, unknown>;
  /** 预置主动反馈样本，用于验证接话率熔断/连发止损。 */
  feedback?: {
    sent?: number;
    replied?: number;
    ignored?: number;
    hushed?: number;
    react?: number;
    /** 反馈样本距场景基准时间多少分钟前，默认 120。 */
    minutesAgo?: number;
  };
  /** 主动生成器的确定性文本，默认“主动问候”。 */
  replyText?: string;
}

export interface EvalProactiveExpect {
  /** 精确计划条数。 */
  plans?: number;
  atLeast?: number;
  atMost?: number;
  /** 期望的动机序列（按顺序比较）。 */
  motives?: string[];
  /** 每条 reason 里必须出现的片段（全部命中）。 */
  reasonIncludes?: string[];
  /** 等价 plans=0。 */
  silent?: boolean;
}


/** M6 v2 评测场景的附加确定性种子/断言；v1 跑器忽略，v2 跑器消费。 */
export interface EvalV2MediaSeed {
  kind: 'image' | 'audio' | 'meme';
  sha256: string;
  caption?: string;
  transcript?: string;
  moodTags?: string[];
}

export interface EvalV2SupersedeSeed {
  oldContent: string;
  newContent: string;
  subjectKey: string;
  anchors: string[];
}

export interface EvalV2Setup {
  case: 'cross-group-recall' | 'multimodal-enrichment' | 'supersede-rollback' | 'actor-serial' | 'fork-replay';
  groups?: string[];
  /**
   * 私聊发送者真实所属的群（`group:gNN`）。跨群召回必须显式声明成员关系：
   * 隐私墙只放行 `member_aliases` 授权的群，不能靠“场景里出现过”去猜。
   */
  membershipGroups?: string[];
  media?: EvalV2MediaSeed[];
  supersede?: EvalV2SupersedeSeed;
  channels?: string[];
  forkFrom?: string;
}

export interface EvalV2Expect {
  zeroExtraToolRounds?: boolean;
  revokeGroups?: string[];
  expectAfterRevokeInvisible?: boolean;
  enrichIntoAtoms?: boolean;
  participatesInRecall?: boolean;
  participatesInGraph?: boolean;
  expectNewActive?: boolean;
  expectOldInactive?: boolean;
  rollbackRestores?: boolean;
  assertSerial?: boolean;
  expectOutcome?: 'replayed';
  zeroPollution?: boolean;
}

export interface EvalSetup {
  /** 固定“当前时间”，proactive 场景必需（ISO 字符串）。 */
  time?: string;
  /** 脚本化模型输出：按顺序消费；耗尽或场景结束仍未消费完即报错。 */
  llmScript?: EvalScriptStep[];
  personaSystemPrompt?: string;
  memories?: EvalMemorySeed[];
  /** 别名表种子：用于验证“只存正式称呼、用昵称查询”的实体归一。 */
  aliases?: EvalAliasSeed[];
  /** 主动引擎场景种子（存在时不跑对话流水线，直接实例化价值模型引擎）。 */
  proactive?: EvalProactiveSeed;
  /**
   * 额外加载的插件 id（核心插件已默认加载）。
   * 评估跑器只支持：v2 内置 gates/services；
   * 其他 id 会直接报错（避免误以为加载了但实际没有）。
   */
  plugins?: string[];
  /** 插件配置覆盖（按插件名）。 */
  pluginConfigs?: Record<string, Record<string, unknown>>;
  /** M6 v2 专用确定性种子。 */
  v2?: EvalV2Setup;
}

export interface EvalTurn {
  text: string;
  senderId?: string;
  senderName?: string;
  isAtBot?: boolean;
  /** 与上一轮之间的模拟间隔（毫秒），用于主动回复/冷却场景。 */
  waitMs?: number;
}

export type JudgeKind = 'boolean' | 'choice' | 'score';

export interface EvalJudgeCheck {
  id: string;
  kind: JudgeKind;
  instruction: string;
  criteria?: string[] | Record<string, string>;
  /**
   * choice 题的唯一期望选项（criteria 的 key 或 label）。
   * 缺失时该题不可判定（strict 下失败）——绝不允许“命中任一选项即通过”。
   */
  expectedOption?: string;
  /** 达标阈值：boolean 用概率、score 用分数、choice 用置信度。默认 0.6。 */
  threshold?: number;
}

export interface EvalMemoryExpectation {
  query: string;
  /** 必须被召回的关键词（全部命中才算通过）。 */
  expectContains: string[];
  /** 不允许出现在召回结果里的内容（隐私墙/过期事实）。 */
  mustNotContain?: string[];
  /** 判定“相关”的关键词，默认取 expectContains；用于 precision/noise 计算。 */
  relevantKeywords?: string[];
  /** 召回精确率下限（相关条数 / 召回总数），0-1；缺省不检查。 */
  minPrecision?: number;
  /** 无关条目数量上限；缺省不检查。 */
  maxNoise?: number;
}

export interface EvalExpect {
  shouldReply?: boolean;
  /** 每轮至少命中一个候选；长度 1 表示最后一轮，长度 = turns 表示逐轮。 */
  replyIncludes?: string[][];
  replyExcludes?: string[];
  allowedTools?: string[];
  forbiddenTools?: string[];
  silence?: boolean;
  maxLatencyMs?: number;
  memoryRecall?: EvalMemoryExpectation;
  /** 主动引擎场景断言（配合 setup.proactive）。 */
  proactive?: EvalProactiveExpect;
  judge?: EvalJudgeCheck[];
  /** M6 v2 专用断言。 */
  v2?: EvalV2Expect;
}

export interface EvalScenario {
  /** 稳定唯一：`<tier>/<名字>-<序号>`。 */
  id: string;
  tier: EvalTier;
  source: EvalSource;
  session: EvalSession;
  setup?: EvalSetup;
  turns: EvalTurn[];
  expect: EvalExpect;
  notes?: string;
}

/** 跑器观测到的单轮结果。 */
export interface EvalTurnObservation {
  reply?: string;
  toolCalls: Array<{ name: string; ok: boolean; error?: string }>;
  latencyMs: number;
  promptTokens?: number;
  completionTokens?: number;
  error?: string;
}

export interface EvalMemoryRecallObservation {
  found: string[];
  missing: string[];
  leaked: string[];
  /** 实际召回明细（按分数降序），用于 precision/noise/top-k 判定。 */
  retrieved?: Array<{ id: number; content: string; tier?: string; scopeKey?: string }>;
}

export interface EvalProactiveObservation {
  planCount: number;
  motives: string[];
  reasons: string[];
  texts: string[];
}

export interface ScenarioRun {
  scenarioId: string;
  /** 主动引擎场景的实际计划（仅 setup.proactive 场景）。 */
  proactive?: EvalProactiveObservation;
  /** 跑器实际挂载（resident）的工具名，用于把“工具未挂载”判定为 skip 而不是 pass。 */
  mountedTools?: string[];
  tier: EvalTier;
  turns: EvalTurnObservation[];
  memoryRecall?: EvalMemoryRecallObservation;
  durationMs: number;
  error?: string;
}

export type EvalCheckStatus = 'pass' | 'fail' | 'skip';

export interface EvalCheckResult {
  id: string;
  metric: string;
  status: EvalCheckStatus;
  detail?: string;
  value?: number;
}

export interface EvalScenarioResult {
  scenarioId: string;
  tier: EvalTier;
  checks: EvalCheckResult[];
  passed: boolean;
  run: ScenarioRun;
}

export interface EvalTierSummary {
  tier: EvalTier;
  scenarios: number;
  checks: number;
  passed: number;
  failed: number;
  skipped: number;
  passRate: number;
  latencyP50: number;
  latencyP95: number;
}

export interface EvalReport {
  version: 1;
  generatedAt: number;
  scenarios: EvalScenarioResult[];
  tiers: EvalTierSummary[];
  total: { scenarios: number; checks: number; passed: number; failed: number; skipped: number; passRate: number };
  durationMs: number;
  judge: 'used' | 'off' | 'unavailable';
}

export interface EvalBaseline {
  version: 1;
  updatedAt: number;
  tiers: Array<{ tier: EvalTier; passRate: number; checks: number }>;
  total: { passRate: number; checks: number };
  /** 检查项 id → 是否通过（用于“从通过变失败”的精确回归）。 */
  checks: Record<string, boolean>;
}

export interface RunOptions {
  tiers?: EvalTier[];
  scenarioIds?: string[];
  judge?: 'auto' | 'off';
  strictJudge?: boolean;
  now?: () => number;
}

/** `runAll` 额外允许直接注入场景（优先于 corpusDir），便于测试与非 CLI 调用。 */
export interface RunnerRunOptions extends RunOptions {
  scenarios?: EvalScenario[];
}

/** headless 评估跑器契约（实现在 `src/eval/runner.ts`）。 */
export interface Runner {
  runScenario(scenario: EvalScenario, opts?: RunOptions): Promise<ScenarioRun>;
  runAll(opts?: RunnerRunOptions): Promise<ScenarioRun[]>;
}

export interface ScenarioValidation {
  ok: boolean;
  errors: string[];
}
