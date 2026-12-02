import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type {
  ActorJob,
  ActorScheduler,
  ChatType,
  EffectDispatcher,
  EffectOutcome,
  JudgeAnswer,
  JudgeRequest,
  LlmService,
  OutboundMessage,
  ProactiveConfig,
  ProactiveFeedback,
  ProactiveMotivation,
  ProactivePolicy,
  ProactivePolicyContext,
  ScopeKey,
  UnifiedImpulse,
  Visibility,
} from '../../contracts.ts';
import { proactivePolicy } from './policy.ts';

export interface FollowupDirectiveRecord {
  atomId: string;
  scopeKey: ScopeKey;
  visibility: Visibility;
  dueAt: number;
  reason: string;
  attempts: number;
}

export interface NativeProactivePlan {
  scopeKey: ScopeKey;
  motive: ProactiveMotivation;
  reasons: string[];
  valueScore: number;
}

export interface ProactiveSchedulerOptions {
  db: Database;
  actor: ActorScheduler;
  effects?: EffectDispatcher;
  feedback?: ProactiveFeedback;
  policy?: ProactivePolicy;
  /** 全局默认配置（无 `proactive_config` 行时使用）。 */
  config?: ProactiveConfig;
  now?: () => number;
  generateReply?: (input: {
    scopeKey: ScopeKey;
    directives: readonly FollowupDirectiveRecord[];
  }) => Promise<OutboundMessage> | OutboundMessage;
  retryDelaysMs?: readonly number[];
  /** 失败重试上限：达到后置终态 failed，不再无限重试。 */
  maxAttempts?: number;
  /** `sending` 态超过该时长视为僵尸（进程崩溃/被强杀），回收为 pending。 */
  sendingTimeoutMs?: number;
  maxDirectivesPerTick?: number;
  /**
   * 原生主动脉冲扫描（chime_in / initiate）：默认关闭，仅当调用方显式启用时生效。
   * 这是核心里程碑外的“主动开口”能力，生产由 proactive_config 白名单驱动。
   */
  nativeInitiatives?: boolean;
  /** 评测/部署注入的上下文默认值（willingness 0–100、replyRate 0–1、streak）。 */
  nativeContext?: {
    willingness?: number;
    replyRate?: number;
    streak?: number;
    probabilityFallback?: boolean;
  };
  /** 原生脉冲的最低价值分（默认 0.3），低于该值保持沉默。 */
  nativeMinValueScore?: number;
  /** 同一 scope 两次原生脉冲的最小间隔（默认 30 分钟）。 */
  nativeCooldownMs?: number;
  /** 意图判断服务（llm/decision 模式先做 0-token 硬门控，再调用 judge）。 */
  llm?: Pick<LlmService, 'judge'>;
}

export interface ProactiveTickResult {
  due: number;
  scopes: number;
  enqueued: number;
  deferred: number;
  reclaimed: number;
  /** 本轮原生主动脉冲（chime_in / initiate）明细，供观测/评测使用。 */
  plans: NativeProactivePlan[];
}

export interface ProactiveScheduler {
  tick(now?: number): Promise<ProactiveTickResult>;
  scheduleFollowup(input: {
    scopeKey: ScopeKey;
    visibility: Visibility;
    dueAt: number;
    reason: string;
    sourceAtomId?: string;
  }): string;
}

export const DEFAULT_PROACTIVE_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000] as const;
export const DEFAULT_MAX_PROACTIVE_ATTEMPTS = 5;
export const DEFAULT_SENDING_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_DEFER_MS = 5 * 60_000;
const DISABLED_DEFER_MS = 60 * 60_000;
/** judge 超时（2.5s）：主动开口的价值判断不值得让调度器等待过久。 */
const JUDGE_TIMEOUT_MS = 2_500;

export function nextProactiveRetryDelay(
  attempt: number,
  delays: readonly number[] = DEFAULT_PROACTIVE_RETRY_DELAYS_MS,
): number {
  if (delays.length === 0) return 30 * 60_000;
  const index = Math.min(delays.length - 1, Math.max(0, Math.floor(attempt)));
  return delays[index]!;
}

interface DirectiveRow {
  id: string;
  scope_key: string;
  visibility: Visibility;
  directive_json: string;
}

type DirectiveStatus = 'pending' | 'sending' | 'acked' | 'failed';

interface DirectiveState {
  kind?: string;
  dueAt?: number;
  reason?: string;
  status?: DirectiveStatus;
  attempts?: number;
  ackedAt?: number;
  failedAt?: number;
  sendingAt?: number;
  lastError?: string;
  lastDeferReason?: string;
  sourceAtomId?: string;
}

function parseDirective(raw: string): DirectiveState | undefined {
  try {
    return JSON.parse(raw) as DirectiveState;
  } catch {
    return undefined;
  }
}

function chatTypeOf(scopeKey: string): ChatType {
  return scopeKey.includes(':group:') ? 'group' : 'private';
}

function networkOf(scopeKey: string): string {
  return scopeKey.split(':')[0] ?? 'unknown';
}

function textOfContent(content: OutboundMessage): string {
  if (content.text?.trim()) return content.text;
  if (content.segments?.length) return content.segments.join('');
  if (content.forwardNodes?.length) return content.forwardNodes.map((node) => node.text ?? '').join('\n');
  return '';
}

function hasSendableContent(content: OutboundMessage | undefined): content is OutboundMessage {
  if (!content) return false;
  return textOfContent(content).trim().length > 0
    || Boolean(content.images?.length || content.videos?.length || content.records?.length);
}

export function createProactiveScheduler(options: ProactiveSchedulerOptions): ProactiveScheduler {
  const now = options.now ?? (() => Date.now());
  const db = options.db;
  const policy = options.policy ?? proactivePolicy;
  const retryDelays = options.retryDelaysMs ?? DEFAULT_PROACTIVE_RETRY_DELAYS_MS;
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? DEFAULT_MAX_PROACTIVE_ATTEMPTS));
  const sendingTimeoutMs = Math.max(1_000, Math.floor(options.sendingTimeoutMs ?? DEFAULT_SENDING_TIMEOUT_MS));
  const maxDirectives = Math.max(1, Math.floor(options.maxDirectivesPerTick ?? 200));
  const defaultConfig: ProactiveConfig = options.config ?? { enabled: false, allowedScopes: [] };
  const nativeEnabled = options.nativeInitiatives === true;
  const nativeMinValue = Math.min(1, Math.max(0, options.nativeMinValueScore ?? 0.3));
  const nativeCooldownMs = Math.max(0, Math.floor(options.nativeCooldownMs ?? 30 * 60_000));
  const nativeLastAt = new Map<ScopeKey, number>();
  // 冷却不能只活在进程内：崩溃重启后必须从真实投递记录恢复，否则会立刻重复主动开口。
  try {
    const rows = db
      .prepare(
        `SELECT scope_key, MAX(delivered_at) AS last_at
         FROM proactive_feedback
         GROUP BY scope_key`,
      )
      .all() as Array<{ scope_key: string; last_at: number | null }>;
    for (const row of rows) {
      if (row.last_at !== null) nativeLastAt.set(row.scope_key as ScopeKey, Number(row.last_at));
    }
  } catch {
    // 首次启动/精简测试库可能尚未建表；冷启动等同于无历史记录。
  }
  const selectDue = db.prepare(
    `SELECT id, scope_key, visibility, directive_json FROM atoms
     WHERE kind = 'directive'
       AND COALESCE(json_extract(directive_json, '$.status'), 'pending') IN ('pending', 'sending')
       AND COALESCE(json_extract(directive_json, '$.status'), 'pending') = 'pending'
       AND CAST(json_extract(directive_json, '$.dueAt') AS INTEGER) <= ?
     ORDER BY CAST(json_extract(directive_json, '$.dueAt') AS INTEGER) ASC
     LIMIT ?`,
  );

  const claimStmt = db.prepare(
    `UPDATE atoms
     SET directive_json = json_set(directive_json, '$.status', 'sending', '$.sendingAt', ?)
     WHERE id = ?
       AND COALESCE(json_extract(directive_json, '$.status'), 'pending') = 'pending'`,
  );

  const reclaimStmt = db.prepare(
    `UPDATE atoms
     SET directive_json = json_set(directive_json, '$.status', 'pending')
     WHERE kind = 'directive'
       AND COALESCE(json_extract(directive_json, '$.status'), 'pending') IN ('pending', 'sending')
       AND json_extract(directive_json, '$.status') = 'sending'
       AND COALESCE(CAST(json_extract(directive_json, '$.sendingAt') AS INTEGER), 0) < ?`,
  );

  function readState(atomId: string): { row: DirectiveRow; state: DirectiveState } | undefined {
    const row = db
      .prepare('SELECT id, scope_key, visibility, directive_json FROM atoms WHERE id = ?')
      .get(atomId) as DirectiveRow | undefined;
    if (!row) return undefined;
    const state = parseDirective(row.directive_json);
    return state ? { row, state } : undefined;
  }

  function writeState(atomId: string, mutate: (state: DirectiveState) => void): void {
    const found = readState(atomId);
    if (!found) return;
    mutate(found.state);
    db.prepare('UPDATE atoms SET directive_json = ? WHERE id = ?').run(
      JSON.stringify(found.state),
      atomId,
    );
  }

  function ack(ids: readonly string[], at: number): void {
    for (const id of ids) {
      writeState(id, (state) => {
        state.status = 'acked';
        state.ackedAt = at;
        delete state.sendingAt;
      });
    }
  }

  /** 失败重试：累计 attempts，达到上限后置终态 failed。 */
  function reschedule(records: readonly FollowupDirectiveRecord[], at: number, error?: string): void {
    for (const record of records) {
      writeState(record.atomId, (state) => {
        const attempts = Number(state.attempts ?? record.attempts) + 1;
        state.attempts = attempts;
        delete state.sendingAt;
        if (error) state.lastError = error.slice(0, 200);
        if (attempts >= maxAttempts) {
          state.status = 'failed';
          state.failedAt = at;
          state.lastError = state.lastError ?? 'max_attempts';
          return;
        }
        state.status = 'pending';
        state.dueAt = at + nextProactiveRetryDelay(record.attempts, retryDelays);
      });
    }
  }

  /** 策略拒绝 / 条件未满足：只顺延，不消耗重试次数。 */
  function defer(records: readonly FollowupDirectiveRecord[], at: number, reason: string): void {
    const delay = reason === 'disabled' || reason === 'whitelist_empty' || reason === 'scope_not_allowed'
      ? DISABLED_DEFER_MS
      : DEFAULT_DEFER_MS;
    for (const record of records) {
      writeState(record.atomId, (state) => {
        delete state.sendingAt;
        state.status = 'pending';
        state.dueAt = at + delay;
        state.lastDeferReason = reason;
      });
    }
  }

  function scopeConfig(scopeKey: ScopeKey): ProactiveConfig {
    const row = db
      .prepare('SELECT config_json FROM proactive_config WHERE scope_key = ?')
      .get(scopeKey) as { config_json: string } | undefined;
    if (!row) return defaultConfig;
    try {
      const parsed = JSON.parse(row.config_json) as Partial<ProactiveConfig>;
      return {
        ...defaultConfig,
        ...parsed,
        allowedScopes: Array.isArray(parsed.allowedScopes) ? parsed.allowedScopes : defaultConfig.allowedScopes,
        enabled: parsed.enabled === true,
      };
    } catch {
      return defaultConfig;
    }
  }

  function lastAtomAt(scopeKey: ScopeKey, humanOnly: boolean): number | undefined {
    const row = db
      .prepare(
        `SELECT MAX(created_at) AS at FROM atoms
         WHERE scope_key = ? AND kind = 'utterance' AND is_active = 1
           AND (author_id IS ${humanOnly ? 'NOT NULL' : 'NULL'})`,
      )
      .get(scopeKey) as { at: number | null } | undefined;
    return row?.at === null ? undefined : row?.at;
  }

  function feedbackStats(scopeKey: ScopeKey, at: number): {
    replyRate: number;
    sentLastHour: number;
    sentLast24h: number;
    unanswered: number;
  } {
    const weekAgo = at - 7 * 24 * 60 * 60_000;
    const rate = db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'replied' THEN 1 ELSE 0 END) AS replied,
           SUM(CASE WHEN status = 'ignored' THEN 1 ELSE 0 END) AS ignored
         FROM proactive_feedback WHERE scope_key = ? AND delivered_at >= ?`,
      )
      .get(scopeKey, weekAgo) as { replied: number | null; ignored: number | null } | undefined;
    const replied = Number(rate?.replied ?? 0);
    const ignored = Number(rate?.ignored ?? 0);
    const counts = db
      .prepare(
        `SELECT
           SUM(CASE WHEN delivered_at >= ? THEN 1 ELSE 0 END) AS lastHour,
           SUM(CASE WHEN delivered_at >= ? THEN 1 ELSE 0 END) AS lastDay,
           SUM(CASE WHEN status = 'sent' AND delivered_at >= ? THEN 1 ELSE 0 END) AS unanswered
         FROM proactive_feedback WHERE scope_key = ?`,
      )
      .get(at - 60 * 60_000, at - 24 * 60 * 60_000, at - 24 * 60 * 60_000, scopeKey) as {
        lastHour: number | null; lastDay: number | null; unanswered: number | null;
      } | undefined;
    return {
      replyRate: replied + ignored === 0 ? 0.5 : replied / (replied + ignored),
      sentLastHour: Number(counts?.lastHour ?? 0),
      sentLast24h: Number(counts?.lastDay ?? 0),
      unanswered: Number(counts?.unanswered ?? 0),
    };
  }

  function judgeWithTimeout(request: JudgeRequest): Promise<Record<string, JudgeAnswer> | undefined> {
    if (!options.llm?.judge) return Promise.resolve(undefined);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 双保险：即使 judge 实现不响应 abort，也必须在 2.5s 后返回 undefined，绝不卡住 tick。
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        controller.abort(new Error('proactive judge timeout'));
        resolve(undefined);
      }, JUDGE_TIMEOUT_MS);
      timer.unref?.();
    });
    return Promise.race([
      options.llm.judge({ ...request, signal: controller.signal }).catch(() => undefined),
      deadline,
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  /** 把当前 scope 的最小上下文交给 judge；只读最近一条真人消息，不跨 scope。 */
  function judgeState(scopeKey: ScopeKey, context: ProactivePolicyContext): Record<string, unknown> {
    const human = latestHuman(scopeKey);
    const silenceMinutes = Math.max(0, Math.round((context.now - (context.lastHumanAt ?? context.now)) / 60_000));
    return {
      scope: scopeKey,
      chatType: chatTypeOf(scopeKey),
      silenceMinutes,
      lastHumanText: human.text.slice(0, 400),
      hasUnansweredQuestion: context.hasUnansweredQuestion === true,
      hotChatMessagesLast30m: context.hotChatMessagesLast30m ?? 0,
      sentLastHour: context.sentLastHour ?? 0,
      sentLast24h: context.sentLast24h ?? 0,
      replyRate: context.replyRate ?? 0.5,
      willingness: context.willingness ?? 50,
      now: new Date(context.now).toISOString(),
    };
  }

  /**
   * llm / decision 模式：先用「纯本地配置」跑一遍 0-token 硬门控（enabled、动机、白名单、
   * 安静时段、配额、静默阈值……），通过后才调用 judge；judge 失败/超时返回 undefined，
   * 本轮静默跳过，绝不因为模型抖动而刷屏或抛错。
   */
  async function enrichWithJudge(
    config: ProactiveConfig,
    context: ProactivePolicyContext,
  ): Promise<ProactivePolicyContext | undefined> {
    const mode = config.mode ?? 'local';
    if (mode !== 'llm' && mode !== 'decision') return context;
    if (!options.llm?.judge) return undefined;
    const state = judgeState(context.scopeKey, context);

    if (mode === 'decision') {
      const answers = await judgeWithTimeout({
        state,
        questions: {
          worth_speaking: {
            kind: 'boolean',
            instruction: '结合上下文，此刻主动开口是否值得（不打扰、有价值）？',
          },
          disturb_risk: {
            kind: 'score',
            instruction: '此刻主动发消息对用户的打扰风险有多高？',
            criteria: ['很低', '较低', '中等', '较高', '很高'],
          },
        },
      });
      if (!answers) return undefined;
      const worth = answers.worth_speaking;
      const risk = answers.disturb_risk;
      if (!worth || worth.kind !== 'boolean' || !risk || risk.kind !== 'score') return undefined;
      return {
        ...context,
        decision: {
          approved: worth.probability >= 0.5,
          risk: risk.score,
          reasons: [`worth:${worth.probability}`, `risk:${risk.score}`],
        },
      };
    }

    const answers = await judgeWithTimeout({
      state,
      questions: {
        worth_speaking: {
          kind: 'boolean',
          instruction: '结合上下文，此刻主动开口是否值得？',
        },
        why_now: {
          kind: 'choice',
          instruction: '为什么是现在开口？选择最贴近的一项。',
          criteria: {
            unanswered_question: '有人提问后一直没人接',
            topic_continuation: '上一轮话题还有没说完的部分',
            long_silence: '安静时间已经足够长',
            fresh_theme: '出现了新的可聊话题',
          },
        },
        topic_source: {
          kind: 'choice',
          instruction: '这次开口应该接着什么话题？',
          criteria: {
            last_human_message: '最近一条真人消息',
            unanswered_question: '未回复的问题',
            recent_media: '最近的图片或媒体',
            group_context: '当前群聊上下文',
          },
        },
      },
    });
    if (!answers) return undefined;
    const worth = answers.worth_speaking;
    const whyNow = answers.why_now;
    const topic = answers.topic_source;
    if (!worth || worth.kind !== 'boolean' || !whyNow || whyNow.kind !== 'choice' || !topic || topic.kind !== 'choice') {
      return undefined;
    }
    const whyText: Record<string, string> = {
      unanswered_question: '有人提问后一直没人接',
      topic_continuation: '上一轮话题还有没说完的部分',
      long_silence: '安静时间已经足够长',
      fresh_theme: '出现了新的可聊话题',
    };
    const topicText: Record<string, string> = {
      last_human_message: '最近一条真人消息',
      unanswered_question: '未回复的问题',
      recent_media: '最近的图片或媒体',
      group_context: '当前群聊上下文',
    };
    return {
      ...context,
      llm: {
        whyNow: whyText[whyNow.choice] ?? whyNow.choice,
        topicSource: topicText[topic.choice] ?? topic.choice,
        reasons: [`worth:${worth.probability}`, `why:${whyNow.choice}`, `topic:${topic.choice}`],
      },
    };
  }

  /** 0-token 硬门控 + 可选 judge + 最终策略评估。返回 undefined = judge 不可用，静默跳过。 */
  async function evaluateWithJudge(
    config: ProactiveConfig,
    context: ProactivePolicyContext,
  ): Promise<ReturnType<ProactivePolicy['evaluate']> | undefined> {
    const mode = config.mode ?? 'local';
    if (mode === 'llm' || mode === 'decision') {
      const localGate = policy.evaluate({ ...config, mode: 'local' }, context);
      if (!localGate.allow) return localGate;
    }
    const enriched = await enrichWithJudge(config, context);
    if (!enriched) return undefined;
    return policy.evaluate(config, enriched);
  }

  function policyContext(scopeKey: ScopeKey, at: number): ProactivePolicyContext {
    const stats = feedbackStats(scopeKey, at);
    const lastHumanAt = lastAtomAt(scopeKey, true);
    const lastBotAt = lastAtomAt(scopeKey, false);
    return {
      scopeKey,
      now: at,
      kind: 'follow_up',
      // 从未有过真人消息 = 静默无穷长；显式给 0 会被策略当成"刚聊完"而永久拒绝跟进。
      lastHumanAt: lastHumanAt ?? 0,
      ...(lastBotAt !== undefined ? { lastBotAt } : {}),
      unansweredCount: stats.unanswered,
      sentLastHour: stats.sentLastHour,
      sentLast24h: stats.sentLast24h,
      replyRate: stats.replyRate,
      willingness: 50,
    };
  }

  function latestHuman(scopeKey: ScopeKey): { at?: number; text: string } {
    const row = db
      .prepare(
        `SELECT created_at, content FROM atoms
         WHERE scope_key = ? AND kind = 'utterance' AND is_active = 1 AND author_id IS NOT NULL
         ORDER BY created_at DESC, seq DESC LIMIT 1`,
      )
      .get(scopeKey) as { created_at: number; content: string } | undefined;
    return row ? { at: Number(row.created_at), text: String(row.content ?? '') } : { text: '' };
  }

  function latestBot(scopeKey: ScopeKey): number | undefined {
    const row = db
      .prepare(
        `SELECT MAX(created_at) AS at FROM atoms
         WHERE scope_key = ? AND kind = 'utterance' AND is_active = 1 AND author_id IS NULL`,
      )
      .get(scopeKey) as { at: number | null } | undefined;
    return row?.at === null || row?.at === undefined ? undefined : Number(row.at);
  }

  function hotChatCount(scopeKey: ScopeKey, at: number): number {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS c FROM atoms
         WHERE scope_key = ? AND kind = 'utterance' AND is_active = 1 AND author_id IS NOT NULL
           AND created_at >= ?`,
      )
      .get(scopeKey, at - 30 * 60_000) as { c: number } | undefined;
    return Number(row?.c ?? 0);
  }

  function looksLikeQuestion(text: string): boolean {
    const value = text.trim();
    if (!value) return false;
    return /[?？]\s*$/.test(value) || /(?:吗|呢|么|嘛|如何|怎么|多少|哪[儿里]?)\s*[?？]?\s*$/.test(value);
  }

  /** 原生主动脉冲：扫描白名单 scope，按静默/未答问题/价值分决定是否开口。 */
  async function runNativeInitiatives(
    at: number,
    configFor: (scopeKey: ScopeKey) => ProactiveConfig,
    plans: NativeProactivePlan[],
  ): Promise<number> {
    if (!nativeEnabled) return 0;
    let enqueued = 0;
    const scopes: ScopeKey[] = [];
    const rows = db.prepare('SELECT scope_key FROM proactive_config').all() as Array<{ scope_key: string }>;
    for (const row of rows) {
      const key = row.scope_key as ScopeKey;
      const config = configFor(key);
      if (!config.enabled) continue;
      if (!config.allowedScopes.includes(key)) continue;
      scopes.push(key);
    }
    // 仅在没有持久化行时回退到注入的默认配置（评测/脚本场景）。
    if (scopes.length === 0 && defaultConfig.enabled) {
      scopes.push(...defaultConfig.allowedScopes);
    }
    for (const scopeKey of scopes.slice(0, 50)) {
      const config = configFor(scopeKey);
      if (!config.enabled) continue;
      const lastHuman = latestHuman(scopeKey);
      if (lastHuman.at === undefined) continue;
      const lastBotAt = latestBot(scopeKey);
      const lastNative = nativeLastAt.get(scopeKey);
      if (lastNative !== undefined && at - lastNative < nativeCooldownMs) continue;
      const hasUnansweredQuestion =
        looksLikeQuestion(lastHuman.text) && (lastBotAt === undefined || lastHuman.at > lastBotAt);
      const stats = feedbackStats(scopeKey, at);
      const context: ProactivePolicyContext = {
        scopeKey,
        now: at,
        kind: hasUnansweredQuestion ? 'chime_in' : 'initiate',
        lastHumanAt: lastHuman.at,
        ...(lastBotAt !== undefined ? { lastBotAt } : {}),
        unansweredCount: hasUnansweredQuestion ? 1 : 0,
        hotChatMessagesLast30m: hotChatCount(scopeKey, at),
        sentLastHour: stats.sentLastHour,
        sentLast24h: stats.sentLast24h,
        replyRate: options.nativeContext?.replyRate ?? stats.replyRate,
        willingness: options.nativeContext?.willingness ?? 50,
        streak: options.nativeContext?.streak ?? 0,
        hasUnansweredQuestion,
      };
      const decision = await evaluateWithJudge(config, context);
      if (!decision || !decision.allow) continue;
      const probability = Math.max(0, Math.min(1, (context.willingness ?? 50) / 100));
      const reasons = [...decision.reasons];
      if (options.nativeContext?.probabilityFallback) {
        if (probability <= 0) continue;
        reasons.push(`触发概率:${Math.round(probability * 100) / 100}`);
      }
      if (decision.valueScore < nativeMinValue) continue;
      const motive: ProactiveMotivation = hasUnansweredQuestion ? 'chime_in' : 'initiate';
      const impulse: UnifiedImpulse = {
        id: `proactive-native-${scopeKey}-${at}`,
        kind: 'proactive',
        scopeKey,
        chatType: chatTypeOf(scopeKey),
        network: networkOf(scopeKey),
        text: '',
        receivedAt: at,
        proactiveKind: motive,
      };
      const job: ActorJob = { id: impulse.id, scopeKey, actorUid: 'proactive', impulse };
      await options.actor.submit(job, async () => {
        if (!options.generateReply || !options.effects) return;
        let content: OutboundMessage;
        try {
          content = await options.generateReply({ scopeKey, directives: [] });
        } catch {
          return;
        }
        if (!hasSendableContent(content)) return;
        const outcomes = await options.effects.dispatch(
          [{
            type: 'reply.send',
            scopeKey,
            content,
            impulseId: impulse.id,
            idempotencyKey: `proactive:native:${scopeKey}:${at}`,
          }],
          { impulse },
        );
        if (outcomes[0]?.ok) {
          options.feedback?.recordDelivery({ impulseId: impulse.id, scopeKey, deliveredAt: now() });
        }
      });
      nativeLastAt.set(scopeKey, at);
      plans.push({ scopeKey, motive, reasons, valueScore: decision.valueScore });
      enqueued += 1;
    }
    return enqueued;
  }

  return {
    async tick(at = now()): Promise<ProactiveTickResult> {
      // 僵尸回收：崩溃/强杀留下的 sending 必须在下一轮回到 pending，否则永久卡死。
      const reclaimed = reclaimStmt.run(at - sendingTimeoutMs).changes;
      const rows = selectDue.all(at, maxDirectives) as DirectiveRow[];
      const grouped = new Map<ScopeKey, Array<{ row: DirectiveRow; state: DirectiveState }>>();
      for (const row of rows) {
        const state = parseDirective(row.directive_json);
        if (!state || state.kind !== 'followup') continue;
        const scopeKey = row.scope_key as ScopeKey;
        const list = grouped.get(scopeKey) ?? [];
        list.push({ row, state });
        grouped.set(scopeKey, list);
      }

      let due = 0;
      let enqueued = 0;
      let deferred = 0;
      const plans: NativeProactivePlan[] = [];

      for (const [scopeKey, items] of grouped) {
        due += items.length;
        const records: FollowupDirectiveRecord[] = items.map(({ row, state }) => ({
          atomId: row.id,
          scopeKey,
          visibility: row.visibility,
          dueAt: Number(state.dueAt ?? 0),
          reason: String(state.reason ?? '跟进'),
          attempts: Number(state.attempts ?? 0),
        }));
        const config = scopeConfig(scopeKey);
        const decision = await evaluateWithJudge(config, policyContext(scopeKey, at));
        if (!decision) {
          defer(records, at, 'judge_unavailable');
          deferred += records.length;
          continue;
        }
        if (!decision.allow) {
          defer(records, at, decision.rejectedBy ?? 'policy_rejected');
          deferred += records.length;
          continue;
        }

        const claimed: FollowupDirectiveRecord[] = [];
        for (const record of records) {
          if (claimStmt.run(at, record.atomId).changes === 1) claimed.push(record);
        }
        if (claimed.length === 0) continue;

        const impulse: UnifiedImpulse = {
          id: `proactive-${scopeKey}-${at}`,
          kind: 'proactive',
          scopeKey,
          chatType: chatTypeOf(scopeKey),
          network: networkOf(scopeKey),
          text: '',
          receivedAt: at,
          directiveAtomIds: claimed.map((record) => record.atomId),
          proactiveKind: 'follow_up',
        };
        const job = { id: impulse.id, scopeKey, actorUid: 'proactive', impulse };

        await options.actor.submit(job, async () => {
          if (!options.effects || !options.generateReply) {
            reschedule(claimed, now(), 'generator_unavailable');
            return;
          }
          let content: OutboundMessage;
          try {
            content = await options.generateReply({ scopeKey, directives: claimed });
          } catch (err) {
            reschedule(claimed, now(), err instanceof Error ? err.message : String(err));
            return;
          }
          // 空回复绝不投递：翻成一次失败重试，避免"已读不回"污染反馈统计。
          if (!hasSendableContent(content)) {
            reschedule(claimed, now(), 'empty_reply');
            return;
          }
          const outcomes: readonly EffectOutcome[] = await options.effects.dispatch(
            [
              {
                type: 'reply.send',
                scopeKey,
                content,
                impulseId: impulse.id,
                // 同一批 directive 的重试共用幂等键：deliver 成功但落库失败时只补写、不重发。
                idempotencyKey: `proactive:${claimed.map((record) => record.atomId).sort().join('+')}`,
              },
            ],
            { impulse },
          );
          const outcome = outcomes[0];
          if (outcome?.ok) {
            ack(claimed.map((record) => record.atomId), now());
            options.feedback?.recordDelivery({ impulseId: impulse.id, scopeKey, deliveredAt: now() });
          } else {
            reschedule(claimed, now(), outcome?.error ?? 'dispatch_failed');
          }
        });
        enqueued += 1;
      }

      const nativeEnqueued = await runNativeInitiatives(at, scopeConfig, plans);
      return {
        due,
        scopes: grouped.size + new Set(plans.map((plan) => plan.scopeKey)).size,
        enqueued: enqueued + nativeEnqueued,
        deferred,
        reclaimed,
        plans,
      };
    },

    scheduleFollowup(input): string {
      const id = `followup-${randomUUID()}`;
      const directive = {
        kind: 'followup',
        dueAt: input.dueAt,
        reason: input.reason,
        status: 'pending',
        attempts: 0,
        ...(input.sourceAtomId ? { sourceAtomId: input.sourceAtomId } : {}),
      };
      db.prepare(
        `INSERT INTO atoms
           (id, kind, scope_key, visibility, content, directive_json, meta, created_at)
         VALUES (?, 'directive', ?, ?, ?, ?, '{}', ?)`,
      ).run(
        id,
        input.scopeKey,
        input.visibility,
        input.reason,
        JSON.stringify(directive),
        now(),
      );
      return id;
    },
  };
}
