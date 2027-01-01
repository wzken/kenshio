import { openLoopKey, openLoopIsDue } from '../../ledger/open-loops.ts';
import { readCare, type CarePolicy } from '../../ledger/care.ts';
import { connectionFollowupDone } from '../../ledger/connection.ts';
import { assessCare, careKey, careSignal, careText, invalidCareTimezone, type CareInspector, type CareToken } from './care.ts';
import { ProactiveTimezoneError, validProactiveTimezone } from './validation.ts';
import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type {
  ActorJob,
  ActorScheduler,
  ChatType,
  EffectDispatcher,
  EffectOutcome,
  GraphNodeId,
  JudgeAnswer,
  JudgeRequest,
  LlmService,
  MediaVault,
  OutboundMessage,
  PersonaContext,
  PersonaStore,
  PlatformManager,
  PrivacyViewer,
  PrivacyWall,
  ProactiveActionTier,
  ProactiveConfig,
  ProactiveFeedback,
  ProactiveMotive,
  ProactivePolicyContext,
  ProactivePolicyDecision,
  RecallService,
  ScopeKey,
  UnifiedImpulse,
  Visibility,
} from '../../contracts.ts';
import { createProactiveConfigStore } from '../../ledger/proactive-config.ts';
import { createPersonaStore } from '../../ledger/personas.ts';
import { createPersonaResolver, personaContextOf } from '../persona-resolve.ts';
import { createPrivacyWall } from '../../ledger/privacy.ts';
import { createExplicitStateGraph } from '../graph.ts';
import { reviewOutboundContent, type OutboundSafetyPolicy } from '../outbound-safety.ts';
import { recordTurnTrace } from '../replay.ts';
import { raceWithSignal } from '../timeout.ts';
import {
  createProactiveActionPlan,
  sendProactiveReaction,
  type ProactiveActionPlan,
} from './actions.ts';
import {
  evaluateProactiveHardGates,
  evaluateProactivePolicy,
} from './policy.ts';
import { evaluateProactiveRhythm } from './rhythm.ts';
import {
  evaluateProactiveSignals,
  type ProactiveSignalReport,
} from './signals.ts';

export interface FollowupDirectiveRecord {
  personaId?: string;
  atomId: string;
  scopeKey: ScopeKey;
  visibility: Visibility;
  dueAt: number;
  reason: string;
  attempts: number;
}

export interface NativeProactivePlan {
  scopeKey: ScopeKey;
  motive: ProactiveMotive;
  tier: ProactiveActionTier;
  reasons: readonly string[];
  valueScore: number;
  signalHint?: string;
}

export interface ProactiveReplyInput {
  personaContext?: PersonaContext;
  scopeKey: ScopeKey;
  motive: ProactiveMotive;
  actionTier: Extract<ProactiveActionTier, 'short_text' | 'full_text'>;
  maxChars: number;
  antiAssistantTone?: boolean;
  signalHint?: string;
  directives: readonly FollowupDirectiveRecord[];
  signal?: AbortSignal;
}

export interface ProactiveSchedulerOptions {
  db: Database;
  signal?: AbortSignal;
  personas?: PersonaStore;
  actor: ActorScheduler;
  effects?: EffectDispatcher;
  feedback?: ProactiveFeedback;
  privacy?: PrivacyWall;
  getRecall?: () => Pick<RecallService, 'recall'> | undefined;
  /** 由长期事实生成的提醒与普通会话提醒分开处理。 */
  allowOpenLoops?: boolean;
  /** Live capability: only a writable memory provider and an enabled scheduler may deliver care. */
  allowCare?: boolean;
  media?: MediaVault;
  platform?: PlatformManager;
  llm?: Pick<LlmService, 'judge' | 'embed' | 'embedProfile'>;
  /** 全局默认配置（无 `proactive_config` 行时使用）。 */
  config?: ProactiveConfig;
  getTimezone?: () => string;
  /** 每轮读取的最新出站安全策略；pipeline 在 scheduler 之后装配，因此必须延迟读取。 */
  getOutboundSafety?: () => (OutboundSafetyPolicy & { alsoUseInResponse: boolean }) | undefined;
  now?: () => number;
  generateReply?: (input: ProactiveReplyInput) => Promise<OutboundMessage> | OutboundMessage;
  retryDelaysMs?: readonly number[];
  maxAttempts?: number;
  sendingTimeoutMs?: number;
  maxDirectivesPerTick?: number;
}

export interface ProactiveTickResult {
  due: number;
  scopes: number;
  enqueued: number;
  deferred: number;
  reclaimed: number;
  plans: readonly NativeProactivePlan[];
}

export interface ProactiveScheduler {
  inspectCare: CareInspector;
  tick(now?: number): Promise<ProactiveTickResult>;
  scheduleFollowup(input: {
    scopeKey: ScopeKey;
    visibility: Visibility;
    dueAt: number;
    reason: string;
    sourceAtomId?: string;
    personaContext?: PersonaContext;
  }): string;
}

export const DEFAULT_PROACTIVE_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000] as const;
export const DEFAULT_MAX_PROACTIVE_ATTEMPTS = 5;
export const DEFAULT_SENDING_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_DEFER_MS = 5 * 60_000;
const DISABLED_DEFER_MS = 60 * 60_000;
const JUDGE_TIMEOUT_MS = 2_500;
const DAY_MS = 24 * 60 * 60_000;

interface ProactiveActionResult {
  ok: boolean;
  blocked?: boolean;
  error?: string;
  deferReason?: string;
}

interface ProactiveExecution {
  care?: CareToken;
  lifetime: AbortSignal;
  openLoopId?: string;
  personaContext: PersonaContext;
  scopeKey: ScopeKey;
  at: number;
  motive: ProactiveMotive;
  plan: ProactiveActionPlan;
  impulse: UnifiedImpulse;
  directives: readonly FollowupDirectiveRecord[];
  report: ProactiveSignalReport;
  config: ProactiveConfig;
  idempotencyKey: string;
  signal: AbortSignal;
}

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
  scope_key: ScopeKey;
  persona_id: string | null;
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
  openLoopId?: string;
  deliveryKey?: string;
}

interface FeedbackStats {
  replyRate: number;
  feedbackSamples: number;
  sentLastHour: number;
  sentLast24h: number;
  unanswered: number;
  reactSentLast24h: number;
  streak: number;
  lastDeliveredAt?: number;
}

interface JudgeGateResult {
  skip: boolean;
  judge?: ProactivePolicyContext['judge'];
}

function parseDirective(raw: string): DirectiveState | undefined {
  try {
    return JSON.parse(raw) as DirectiveState;
  } catch {
    return undefined;
  }
}

function chatTypeOf(scopeKey: string): ChatType {
  return scopeKey.split(':', 2)[1] === 'group' ? 'group' : 'private';
}

function networkOf(scopeKey: string): string {
  return scopeKey.split(':')[0] ?? 'unknown';
}

function viewerOf(scopeKey: ScopeKey, now: number): PrivacyViewer {
  const [network, chatType, ...target] = String(scopeKey).split(':');
  const isPrivate = chatType === 'private';
  return {
    scopeKey,
    network: network ?? 'unknown',
    chatType: isPrivate ? 'private' : 'group',
    ...(isPrivate ? { uid: target.join(':') } : {}),
    now,
  };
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

function withFollowupSignal(
  report: ProactiveSignalReport,
  config: ProactiveConfig,
  records: readonly FollowupDirectiveRecord[],
): ProactiveSignalReport {
  if (config.followUp?.enabled === false || report.signals.some((signal) => signal.motive === 'follow_up')) {
    return report;
  }
  const signal = {
    motive: 'follow_up' as const,
    score: 0.4,
    hint: `跟进事项：${records.map((record) => record.reason).join('；').slice(0, 160)}`,
  };
  const signals = [...report.signals, signal];
  return {
    ...report,
    signals,
    motive: 'follow_up',
    totalScore: Math.min(1, report.totalScore + signal.score),
    signalHint: [report.signalHint, signal.hint].filter(Boolean).join('；').slice(0, 500),
    hasSignal: true,
  };
}

export function createProactiveScheduler(options: ProactiveSchedulerOptions): ProactiveScheduler {
  const now = options.now ?? (() => Date.now());
  const planningSignal = options.signal;
  const db = options.db;
  const graph = createExplicitStateGraph();
  const pulsePath = graph.routePath('pulse') as readonly GraphNodeId[];
  const privacy = options.privacy ?? createPrivacyWall(db);
  const personas = options.personas ?? createPersonaStore(db);
  const resolver = createPersonaResolver({ personas });
  function activePersona(scopeKey: ScopeKey): PersonaContext {
    const id = resolver.resolve({ scopeKey });
    const persona = personas.get(id);
    if (!persona) throw new Error('proactive persona unavailable');
    return personaContextOf(persona);
  }
  function samePersona(scopeKey: ScopeKey, context: PersonaContext): boolean {
    const current = activePersona(scopeKey);
    return current.personaId === context.personaId && current.memoryMode === context.memoryMode;
  }
  const retryDelays = options.retryDelaysMs ?? DEFAULT_PROACTIVE_RETRY_DELAYS_MS;
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? DEFAULT_MAX_PROACTIVE_ATTEMPTS));
  const sendingTimeoutMs = Math.max(1_000, Math.floor(options.sendingTimeoutMs ?? DEFAULT_SENDING_TIMEOUT_MS));
  const maxDirectives = Math.max(1, Math.floor(options.maxDirectivesPerTick ?? 200));
  const configStore = createProactiveConfigStore(db, options.config, options.getTimezone);
  const { defaultConfig } = configStore;
  const activeClaims = new Set<string>();
  const careInFlight = new Set<ScopeKey>();

  const directive = '(CASE WHEN json_valid(directive_json) THEN directive_json END)';
  const selectDue = db.prepare(
    `SELECT id, scope_key, persona_id, visibility, directive_json FROM atoms
     WHERE kind = 'directive'
       ${options.allowOpenLoops === false ? `AND json_extract(${directive}, '$.openLoopId') IS NULL` : ''}
       AND COALESCE(json_extract(${directive}, '$.status'), 'pending') = 'pending'
       AND CAST(json_extract(${directive}, '$.dueAt') AS INTEGER) <= ?
     ORDER BY CAST(json_extract(${directive}, '$.dueAt') AS INTEGER) ASC
     LIMIT ?`,
  );
  const claimStmt = db.prepare(
    `UPDATE atoms
     SET directive_json = json_set(directive_json, '$.status', 'sending', '$.sendingAt', ?)
     WHERE id = ?
       AND COALESCE(json_extract(${directive}, '$.status'), 'pending') = 'pending'
       AND CAST(json_extract(${directive}, '$.dueAt') AS INTEGER) <= ?`,
  );
  const reclaimStmt = db.prepare(
    `UPDATE atoms
     SET directive_json = json_set(directive_json, '$.status', 'pending')
     WHERE kind = 'directive'
       AND json_extract(${directive}, '$.status') = 'sending'
       AND id NOT IN (SELECT value FROM json_each(?))
       AND COALESCE(CAST(json_extract(${directive}, '$.sendingAt') AS INTEGER), 0) < ?`,
  );

  function readState(atomId: string): { row: DirectiveRow; state: DirectiveState } | undefined {
    const row = db
      .prepare('SELECT id, scope_key, persona_id, visibility, directive_json FROM atoms WHERE id = ?')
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

  function defer(records: readonly FollowupDirectiveRecord[], at: number, reason: string, claimed = false): void {
    const delay = reason === 'disabled'
      || reason === 'whitelist_empty'
      || reason === 'scope_not_allowed'
      || reason === 'foundation_disabled'
      ? DISABLED_DEFER_MS
      : DEFAULT_DEFER_MS;
    for (const record of records) {
      writeState(record.atomId, (state) => {
        if ((state.status ?? 'pending') !== (claimed ? 'sending' : 'pending')) return;
        delete state.sendingAt;
        state.status = 'pending';
        state.dueAt = at + delay;
        state.lastDeferReason = reason;
      });
    }
  }

  function releaseClaims(records: readonly FollowupDirectiveRecord[], reason: string): void {
    try {
      defer(records, now(), reason, true);
    } finally {
      for (const record of records) activeClaims.delete(record.atomId);
    }
  }

  function scopeConfig(scopeKey: ScopeKey): ProactiveConfig | undefined {
    try {
      const { effective } = configStore.get(scopeKey);
      // The runtime system zone can come from a separate, hot-reloaded configuration.
      if (effective.timezone !== undefined && !validProactiveTimezone(effective.timezone)) return;
      return effective;
    } catch (error) {
      if (!(error instanceof ProactiveTimezoneError)) throw error;
      return undefined;
    }
  }

  function lastBotAtomAt(scopeKey: ScopeKey, personaContext: PersonaContext): number | undefined {
    const row = db
      .prepare(
        `SELECT MAX(created_at) AS at FROM atoms
         WHERE scope_key = ? AND persona_id IS ? AND kind = 'utterance' AND is_active = 1 AND author_id IS NULL`,
      )
      .get(scopeKey, personaContext.memoryMode === 'persona' ? personaContext.personaId : null) as { at: number | null } | undefined;
    return row?.at === null || row?.at === undefined ? undefined : Number(row.at);
  }

  function feedbackStats(scopeKey: ScopeKey, at: number): FeedbackStats {
    const weekAgo = at - 7 * DAY_MS;
    const outcome = db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'replied' THEN 1 ELSE 0 END) AS replied,
           SUM(CASE WHEN status IN ('ignored', 'hushed') THEN 1 ELSE 0 END) AS negative
         FROM proactive_feedback
         WHERE scope_key = ? AND action_tier != 'react' AND delivered_at >= ?`,
      )
      .get(scopeKey, weekAgo) as { replied: number | null; negative: number | null } | undefined;
    const replied = Number(outcome?.replied ?? 0);
    const negative = Number(outcome?.negative ?? 0);
    const counts = db
      .prepare(
        `SELECT
           SUM(CASE WHEN action_tier != 'react' AND delivered_at >= ? THEN 1 ELSE 0 END) AS lastHour,
           SUM(CASE WHEN action_tier != 'react' AND delivered_at >= ? THEN 1 ELSE 0 END) AS lastDay,
           SUM(CASE WHEN action_tier != 'react' AND status = 'sent' AND delivered_at >= ? THEN 1 ELSE 0 END) AS unanswered,
           SUM(CASE WHEN action_tier = 'react' AND delivered_at >= ? THEN 1 ELSE 0 END) AS reactDay,
           MAX(delivered_at) AS lastDelivered
         FROM proactive_feedback WHERE scope_key = ?`,
      )
      .get(
        at - 60 * 60_000,
        at - DAY_MS,
        at - DAY_MS,
        at - DAY_MS,
        scopeKey,
      ) as {
        lastHour: number | null;
        lastDay: number | null;
        unanswered: number | null;
        reactDay: number | null;
        lastDelivered: number | null;
      } | undefined;
    const recent = db
      .prepare(
        `SELECT status FROM proactive_feedback
         WHERE scope_key = ? AND action_tier != 'react'
         ORDER BY delivered_at DESC, id DESC LIMIT 10`,
      )
      .all(scopeKey) as Array<{ status: string }>;
    let streak = 0;
    for (const row of recent) {
      if (row.status === 'replied') break;
      streak += 1;
    }
    return {
      replyRate: replied + negative === 0 ? 0.5 : replied / (replied + negative),
      feedbackSamples: replied + negative,
      sentLastHour: Number(counts?.lastHour ?? 0),
      sentLast24h: Number(counts?.lastDay ?? 0),
      unanswered: Number(counts?.unanswered ?? 0),
      reactSentLast24h: Number(counts?.reactDay ?? 0),
      streak,
      ...(counts?.lastDelivered !== null && counts?.lastDelivered !== undefined
        ? { lastDeliveredAt: Number(counts.lastDelivered) }
        : {}),
    };
  }

  async function judgeGate(
    config: ProactiveConfig,
    context: ProactivePolicyContext,
    report: ProactiveSignalReport,
  ): Promise<JudgeGateResult> {
    if (config.judge?.enabled !== true) return { skip: false, judge: {} };
    if (!options.llm?.judge) return { skip: true };
    if ((config.judge.gateBySignals ?? true) && !report.hasSignal) {
      return { skip: false, judge: {} };
    }
    const mode = config.judge.mode ?? 'worth';
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        controller.abort(new Error('proactive judge timeout'));
        resolve(undefined);
      }, JUDGE_TIMEOUT_MS);
      timer.unref?.();
    });
    const questions: JudgeRequest['questions'] = mode === 'risk'
      ? {
          disturb_risk: {
            kind: 'score',
            instruction: '此刻主动发言对群聊的打扰风险有多高？',
            criteria: ['很低', '较低', '中等', '较高', '很高'],
          },
        }
      : {
          worth_speaking: {
            kind: 'boolean',
            instruction: '结合当前信号，此刻主动开口是否值得？',
          },
        };
    const state = {
      scope: context.scopeKey,
      motive: context.motive,
      signalScore: context.signalScore ?? 0,
      signalHint: context.signalHint ?? '',
      lastHumanText: report.latestHumanText.slice(0, 400),
      pauseSec: report.pauseSec,
      unanswered: context.unansweredCount ?? 0,
      sentLastHour: context.sentLastHour ?? 0,
      sentLast24h: context.sentLast24h ?? 0,
      replyRate: context.replyRate ?? 0.5,
      rhythm: context.rhythmState ?? 'open',
      now: new Date(context.now).toISOString(),
    };
    const answers = await raceWithSignal(Promise.race([
      options.llm.judge({ state, questions, priority: 'background',
        signal: planningSignal ? AbortSignal.any([planningSignal, controller.signal]) : controller.signal }).catch(() => undefined),
      deadline,
    ]), planningSignal).finally(() => {
      if (timer) clearTimeout(timer);
    });
    if (!answers) return { skip: true };
    if (mode === 'risk') {
      const answer: JudgeAnswer | undefined = answers.disturb_risk;
      if (!answer || answer.kind !== 'score') return { skip: true };
      return {
        skip: false,
        judge: {
          risk: answer.score,
          reasons: [`judge_risk:${answer.score}`],
        },
      };
    }
    const answer: JudgeAnswer | undefined = answers.worth_speaking;
    if (!answer || answer.kind !== 'boolean') return { skip: true };
    return {
      skip: false,
      judge: {
        approved: answer.probability >= 0.5,
        reasons: [`judge_worth:${answer.probability}`],
      },
    };
  }

  function contextFor(
    scopeKey: ScopeKey,
    at: number,
    report: ProactiveSignalReport,
    stats: FeedbackStats,
    rhythm: ReturnType<typeof evaluateProactiveRhythm>,
    personaContext: PersonaContext,
  ): ProactivePolicyContext {
    const motive = report.motive ?? 'icebreak';
    const lastBotAt = Math.max(lastBotAtomAt(scopeKey, personaContext) ?? 0, stats.lastDeliveredAt ?? 0);
    return {
      scopeKey,
      now: at,
      motive,
      ...(report.lastHumanAt !== undefined ? { lastHumanAt: report.lastHumanAt } : {}),
      ...(lastBotAt > 0 ? { lastBotAt } : {}),
      unansweredCount: stats.unanswered,
      sentLastHour: stats.sentLastHour,
      sentLast24h: stats.sentLast24h,
      reactSentLast24h: stats.reactSentLast24h,
      replyRate: stats.replyRate,
      feedbackSamples: stats.feedbackSamples,
      streak: stats.streak,
      signalScore: report.totalScore,
      signalHint: report.signalHint,
      rhythmState: rhythm.state,
      rhythmBoost: rhythm.boost,
      ...(rhythm.rejectedBy ? { rhythmRejectedBy: rhythm.rejectedBy } : {}),
      ...(rhythm.maxActionTier ? { maxActionTier: rhythm.maxActionTier } : {}),
    };
  }

  function careProbe(scopeKey: ScopeKey, at: number, config: ProactiveConfig, draft?: CarePolicy) {
    // A preview is read-only: unlike resolve(), it must never create a missing default persona.
    const persona = personas.personaForSession(scopeKey) ?? personas.personaForSession(`bot:${networkOf(scopeKey)}`)
      ?? personas.getDefault() ?? personas.get('kenshio') ?? personas.list()[0];
    const viewer = viewerOf(scopeKey, at);
    const wall = privacy.clause(viewer, 'a');
    const lastHuman = db.prepare<unknown[], { at: number | null }>(`SELECT MAX(a.created_at) AS at FROM atoms a
      WHERE a.scope_key=? AND a.kind='utterance' AND a.author_id IS NOT NULL AND a.is_active=1 AND ${wall.sql}`)
      .get(scopeKey, ...wall.params)?.at;
    const report = careSignal(at, lastHuman ?? undefined);
    const personaContext = persona ? personaContextOf(persona) : { personaId: 'kenshio', memoryMode: 'shared' as const };
    const rhythm = evaluateProactiveRhythm({ db, privacy, config, scopeKey, viewer, personaContext, now: at });
    const context = contextFor(scopeKey, at, report, feedbackStats(scopeKey, at), rhythm, personaContext);
    return { ...assessCare(db, privacy, scopeKey, config, context, options.allowCare === true && !planningSignal?.aborted,
      personaContext.memoryMode === 'shared' && persona?.preferences?.proactive !== 'off', draft), report };
  }

  async function signalsFor(
    scopeKey: ScopeKey,
    config: ProactiveConfig,
    at: number,
    personaContext: PersonaContext,
  ): Promise<ProactiveSignalReport> {
    return raceWithSignal(evaluateProactiveSignals({
      db,
      privacy,
      config,
      scopeKey,
      viewer: viewerOf(scopeKey, at),
      personaContext,
      now: at,
      recall: options.getRecall?.(),
      ...(options.llm ? { llm: options.llm } : {}),
    }), planningSignal);
  }

  async function actionFor(
    scopeKey: ScopeKey,
    config: ProactiveConfig,
    at: number,
    report: ProactiveSignalReport,
    decision: ProactivePolicyDecision,
    rhythm: ReturnType<typeof evaluateProactiveRhythm>,
    personaContext: PersonaContext,
  ): Promise<ProactiveActionPlan> {
    return createProactiveActionPlan({
      memeTags: personas.get(personaContext.personaId)?.preferences?.memeTags,
      db,
      privacy,
      config,
      scopeKey,
      viewer: viewerOf(scopeKey, at),
      personaContext,
      now: at,
      motive: decision.motive,
      signalScore: report.totalScore,
      signalHint: report.signalHint,
      rhythm,
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.media ? { media: options.media } : {}),
    });
  }

  function recordDelivery(
    impulseId: string,
    scopeKey: ScopeKey,
    actionTier: ProactiveActionTier,
    at: number,
  ): void {
    if (!options.feedback || actionTier === 'silent') return;
    try {
      options.feedback.recordDelivery({ impulseId, scopeKey, actionTier, deliveredAt: at });
    } catch {
      // 反馈写失败不重发消息；下一轮统计会自然偏低，但不会刷屏。
    }
  }

  function recordPulseTrace(input: {
    personaContext: PersonaContext;
    scopeKey: ScopeKey;
    motive: ProactiveMotive;
    plan: ProactiveActionPlan;
    impulse: UnifiedImpulse;
    report: ProactiveSignalReport;
    startedAt: number;
    finishedAt: number;
    result: ProactiveActionResult;
  }): void {
    const outcome = input.result.ok
      ? input.result.blocked
        ? 'blocked'
        : 'committed'
      : 'failed';
    try {
      recordTurnTrace(db, {
        id: `pulse-trace-${input.impulse.id}`,
        impulseId: input.impulse.id,
        scopeKey: input.scopeKey,
        route: 'pulse',
        nodePath: pulsePath,
        segmentTokens: [],
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        gateDecisions: input.result.blocked
          ? [{ node: 'safety_gate', allowed: false, reason: 'blocked_words' }]
          : [],
        effects: input.plan.tier === 'react'
          ? []
          : [{ type: 'reply.send', ok: input.result.ok }],
        impulse: input.impulse,
        ...(input.personaContext.memoryMode === 'persona'
          ? { personaId: input.personaContext.personaId }
          : {}),
        parameters: {
          motive: input.motive,
          targetScope: input.scopeKey,
          actionTier: input.plan.tier,
          triggerSignal: input.report.motive ?? input.motive,
          ...(input.report.signalHint ? { signalHint: input.report.signalHint } : {}),
          result: outcome,
          ...(input.result.error ? { error: input.result.error } : {}),
        },
        outcome,
        ...(input.result.error ? { error: input.result.error } : {}),
        startedAt: input.startedAt,
        finishedAt: input.finishedAt,
      });
    } catch {
      // trace 写失败不能触发重发；投递结果已经确定，重复主动消息的代价更高。
    }
  }

  function checkCurrentGates(input: ProactiveExecution, config: ProactiveConfig): string | undefined {
    if (input.signal.aborted) return 'actor_cancelled';
    const preferences = personas.get(input.personaContext.personaId)?.preferences;
    if (preferences?.proactive === 'off') return 'persona_disabled';
    if (input.plan.meme && preferences?.memeTags && !preferences.memeTags.some(tag => input.plan.meme?.moodTags.includes(tag))) return 'persona_meme_disabled';
    const at = Math.max(input.at, now());
    if (!input.directives.length && chatTypeOf(input.scopeKey) === 'private') {
      const settings = readCare(db, input.scopeKey);
      if (settings.managed !== Boolean(input.care)) return 'care_mode_changed';
      if (input.care) {
        const { token } = careProbe(input.scopeKey, at, config);
        if (!token || token.revision !== input.care.revision || token.event.id !== input.care.event.id
          || token.event.sourceId !== input.care.event.sourceId || token.event.content !== input.care.event.content
          || token.event.dueAt !== input.care.event.dueAt || token.event.expiresAt !== input.care.event.expiresAt) return 'care_withdrawn';
      }
    }
    if (input.openLoopId && (options.allowOpenLoops === false || !openLoopIsDue(db, input.openLoopId, at) || config.followUp?.enabled === false)) return 'open_loop_unavailable';
    const viewer = viewerOf(input.scopeKey, at);
    const rhythm = evaluateProactiveRhythm({
      db, privacy, config, scopeKey: input.scopeKey, viewer, personaContext: input.personaContext, now: at,
    });
    const context = contextFor(input.scopeKey, at, input.report, feedbackStats(input.scopeKey, at), rhythm, input.personaContext);
    const gate = evaluateProactiveHardGates(config, { ...context, motive: input.motive });
    if (!gate.allow) return gate.rejectedBy ?? 'policy_rejected';
    if (rhythm.maxActionTier === 'silent' || (rhythm.maxActionTier === 'react' && input.plan.tier !== 'react')) {
      return 'rhythm_busy';
    }
    if (JSON.stringify(config) !== JSON.stringify(input.config)) return 'config_changed';
    const clause = privacy.clause(viewer, 'a', { personaContext: input.personaContext });
    const latest = db.prepare(
      `SELECT MAX(a.created_at) AS at FROM atoms a
       WHERE a.kind = 'utterance' AND a.author_id IS NOT NULL AND a.is_active = 1
         AND a.scope_key = ? AND ${clause.sql}`,
    ).get(input.scopeKey, ...clause.params) as { at: number | null };
    return (latest.at ?? undefined) !== input.report.lastHumanAt ? 'conversation_changed' : undefined;
  }

  async function executeAction(input: ProactiveExecution): Promise<ProactiveActionResult> {
    input.lifetime.throwIfAborted();
    if (!samePersona(input.scopeKey, input.personaContext)) return { ok: false, error: 'persona_changed' };
    const config = scopeConfig(input.scopeKey);
    if (!config) return { ok: false, deferReason: 'invalid_timezone', error: 'invalid_timezone' };
    const deferReason = checkCurrentGates(input, config);
    if (deferReason) return { ok: false, deferReason, error: deferReason };
    if (input.plan.tier === 'silent') return { ok: false, error: 'silent' };
    if (input.plan.tier === 'react') {
      if (!options.platform || !input.plan.reaction) return { ok: false, error: 'react_unavailable' };
      const ok = await sendProactiveReaction({
        platform: options.platform,
        reaction: input.plan.reaction,
        signal: input.signal,
      });
      input.lifetime.throwIfAborted();
      if (ok) recordDelivery(input.impulse.id, input.scopeKey, 'react', now());
      if (!ok && input.signal.aborted) return { ok: false, deferReason: 'actor_cancelled', error: 'actor_cancelled' };
      return ok ? { ok } : { ok: false, error: 'react_failed' };
    }
    if (!options.effects) return { ok: false, error: 'effects_unavailable' };
    let content: OutboundMessage;
    if (input.care) {
      // No model, retrieval or raw event text: this is the exact sentence shown in the preview.
      content = { text: careText(input.care.event) };
    } else if (input.plan.tier === 'meme') {
      const { media } = options;
      const { meme } = input.plan;
      if (!media || !meme || config.actions?.allowMeme !== true) return { ok: false, error: 'meme_unavailable' };
      // 等待 Actor 时素材可能已经撤审；发送前再按当前会话复核。
      try {
        if (media.canSendAsMeme(meme.sha256, viewerOf(input.scopeKey, now())) !== true) {
          return { ok: false, error: 'meme_unavailable' };
        }
        content = { text: '', images: [media.blobPath(meme.sha256, meme.ext)] };
      } catch {
        return { ok: false, error: 'meme_unavailable' };
      }
    } else {
      if (!options.generateReply) return { ok: false, error: 'generator_unavailable' };
      const maxChars = input.plan.tier === 'short_text'
        ? config.actions?.chimeMaxChars ?? 60
        : config.actions?.followUpMaxChars ?? 300;
      try {
        content = await raceWithSignal(Promise.resolve(options.generateReply({
          scopeKey: input.scopeKey,
          personaContext: input.personaContext,
          motive: input.motive,
          actionTier: input.plan.tier,
          maxChars,
          antiAssistantTone: config.actions?.antiAssistantTone ?? true,
          ...(input.report.signalHint ? { signalHint: input.report.signalHint } : {}),
          directives: input.directives,
          signal: input.signal,
        })), input.signal);
      } catch (error) {
        if (input.signal.aborted) return { ok: false, deferReason: 'actor_cancelled', error: 'actor_cancelled' };
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      if (!hasSendableContent(content)) return { ok: false, error: 'empty_reply' };
    }
    input.lifetime.throwIfAborted();
    if (!samePersona(input.scopeKey, input.personaContext)) return { ok: false, error: 'persona_changed' };
    const latest = scopeConfig(input.scopeKey);
    const deliveryDeferReason = latest ? checkCurrentGates(input, latest) : 'invalid_timezone';
    if (deliveryDeferReason) return { ok: false, deferReason: deliveryDeferReason, error: deliveryDeferReason };
    let blocked = false;
    try {
      const safety = options.getOutboundSafety?.();
      if (safety?.alsoUseInResponse === true) {
        const reviewed = reviewOutboundContent(content, safety);
        if (input.care && reviewed.blocked) return { ok: false, error: 'care_safety_blocked' };
        content = reviewed.content;
        blocked = reviewed.blocked;
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const outcomes: readonly EffectOutcome[] = await options.effects.dispatch(
      [{
        type: 'reply.send',
        ...(input.personaContext.memoryMode === 'persona' ? { personaId: input.personaContext.personaId } : {}),
        scopeKey: input.scopeKey,
        content,
        impulseId: input.impulse.id,
        idempotencyKey: input.idempotencyKey,
        followupAtomIds: input.directives.map((item) => item.atomId),
      }],
      { impulse: input.impulse, signal: input.signal },
    );
    const outcome = outcomes[0];
    if (input.care && (outcome?.ok || outcome?.error === 'effect_delivery_unknown')) {
      // A settled platform receipt survives actor teardown. The durable outbox remains
      // authoritative even if a damaged connection book cannot be updated.
      const settledAt = Math.max(input.at, now());
      try { connectionFollowupDone(db, input.scopeKey, input.care.event.id, settledAt, outcome.ok ? 'sent' : 'unknown'); }
      catch { /* Do not lose delivery feedback or retry a settled send. */ }
      if (!outcome.ok) return { ok: false, error: 'effect_delivery_unknown' };
      recordDelivery(input.impulse.id, input.scopeKey, input.plan.tier, settledAt);
      return { ok: true };
    }
    input.lifetime.throwIfAborted();
    if (outcome?.error === 'effect_delivery_unknown') {
      return { ok: false, error: 'effect_delivery_unknown' };
    }
    if (!outcome?.ok && input.signal.aborted) return { ok: false, deferReason: 'actor_cancelled', error: 'actor_cancelled' };
    if (!outcome?.ok) return { ok: false, error: outcome?.error ?? 'dispatch_failed' };
    recordDelivery(input.impulse.id, input.scopeKey, input.plan.tier, now());
    return { ok: true, ...(blocked ? { blocked } : {}) };
  }

  async function executeAndTrace(input: ProactiveExecution): Promise<ProactiveActionResult> {
    const startedAt = now();
    const result = await executeAction(input);
    if (!input.care || (!result.ok && result.error !== 'effect_delivery_unknown')) input.lifetime.throwIfAborted();
    recordPulseTrace({
      personaContext: input.personaContext,
      scopeKey: input.scopeKey,
      motive: input.motive,
      plan: input.plan,
      impulse: input.impulse,
      report: input.report,
      startedAt,
      finishedAt: Math.max(startedAt, now()),
      result,
    });
    return result;
  }

  async function nativeScopes(): Promise<ScopeKey[]> {
    const scopes = new Set<ScopeKey>();
    if (defaultConfig.enabled) {
      for (const scope of defaultConfig.allowedScopes) scopes.add(scope);
    }
    const rows = db.prepare('SELECT scope_key FROM proactive_config').all() as Array<{ scope_key: string }>;
    for (const row of rows) {
      const scope = row.scope_key as ScopeKey;
      const config = scopeConfig(scope);
      if (config?.enabled && config.allowedScopes.includes(scope)) scopes.add(scope);
    }
    return [...scopes].slice(0, 50);
  }

  async function runNativeScope(
    scopeKey: ScopeKey,
    at: number,
    plans: NativeProactivePlan[],
  ): Promise<number> {
    planningSignal?.throwIfAborted();
    const config = scopeConfig(scopeKey);
    if (!config?.enabled || !config.allowedScopes.includes(scopeKey)) return 0;
    let probe: ReturnType<typeof careProbe> | undefined;
    if (chatTypeOf(scopeKey) === 'private') {
      try {
        const settings = readCare(db, scopeKey);
        if (settings.managed) {
          if (!settings.policy.enabled || !options.allowCare) return 0;
          probe = careProbe(scopeKey, at, config);
          if (!probe.token) return 0;
        }
      } catch {
        // Never downgrade an unreadable private policy to unrestricted automatic chatter.
        return 0;
      }
    }
    const personaContext = activePersona(scopeKey);
    if (personas.get(personaContext.personaId)?.preferences?.proactive === 'off') return 0;
    const rhythm = evaluateProactiveRhythm({
      db,
      privacy,
      config,
      scopeKey,
      viewer: viewerOf(scopeKey, at),
      personaContext,
      now: at,
    });
    if (rhythm.rejectedBy) return 0;
    const care = probe?.token;
    const report = probe?.report ?? await signalsFor(scopeKey, config, at, personaContext);
    if (!report.hasSignal || !report.motive) return 0;
    const stats = feedbackStats(scopeKey, at);
    const context = contextFor(scopeKey, at, report, stats, rhythm, personaContext);
    if (!evaluateProactiveHardGates(config, context).allow) return 0;
    const judge = await judgeGate(config, context, report);
    if (judge.skip) return 0;
    const decision = evaluateProactivePolicy(config, {
      ...context,
      ...(judge.judge ? { judge: judge.judge } : {}),
    });
    if (!decision.allow) return 0;
    const action = await actionFor(scopeKey, config, at, report, decision, rhythm, personaContext);
    planningSignal?.throwIfAborted();
    if (action.tier === 'silent') return 0;
    const impulse: UnifiedImpulse = {
      id: care ? `care-attempt:${randomUUID()}` : `proactive-native-${scopeKey}-${at}`,
      kind: 'proactive',
      scopeKey,
      chatType: chatTypeOf(scopeKey),
      network: networkOf(scopeKey),
      text: '',
      receivedAt: at,
      proactiveKind: decision.motive,
    };
    const job: ActorJob = { id: impulse.id, scopeKey, actorUid: 'proactive', impulse, signal: planningSignal };
    let delivered = false;
    const lifetime = new AbortController();
    const result = await options.actor.submit(job, async ({ signal }) => {
      lifetime.signal.throwIfAborted();
      const outcome = await executeAndTrace({
        scopeKey,
        personaContext,
        at,
        motive: decision.motive,
        plan: action,
        impulse,
        directives: [],
        report,
        config,
        signal,
        lifetime: lifetime.signal,
        care,
        idempotencyKey: care ? careKey(care.event.id) : `proactive:${decision.motive}:${scopeKey}:${at}`,
      });
      delivered = outcome.ok;
    }).finally(() => lifetime.abort());
    if (result.status !== 'completed' || !delivered) return 0;
    plans.push({
      scopeKey,
      motive: decision.motive,
      tier: action.tier,
      reasons: [...decision.reasons, ...action.reasons],
      valueScore: decision.valueScore,
      ...(report.signalHint ? { signalHint: report.signalHint } : {}),
    });
    return 1;
  }

  return {
    inspectCare(scopeKey, at, draft) {
      const config = scopeConfig(scopeKey);
      return config ? careProbe(scopeKey, at, config, draft).view : invalidCareTimezone(db, scopeKey, at, draft).view;
    },
    async tick(at = now()): Promise<ProactiveTickResult> {
      planningSignal?.throwIfAborted();
      const reclaimed = reclaimStmt.run(JSON.stringify([...activeClaims]), at - sendingTimeoutMs).changes;
      const rows = selectDue.all(at, maxDirectives) as DirectiveRow[];
      const grouped = new Map<string, Array<{ row: DirectiveRow; state: DirectiveState }>>();
      const loopBatches: Array<Array<{ row: DirectiveRow; state: DirectiveState }>> = [];
      for (const row of rows) {
        const state = parseDirective(row.directive_json);
        if (!state || state.kind !== 'followup') continue;
        const scopeKey = row.scope_key as ScopeKey;
        if (state.openLoopId) {
          if (!openLoopIsDue(db, state.openLoopId, at)) {
            ack([row.id], at);
            continue;
          }
          loopBatches.push([{ row, state }]);
          continue;
        }
        // Keep previously claimed directives separate from newly due reminders on retry.
        const group = JSON.stringify([scopeKey, state.deliveryKey]);
        const list = grouped.get(group) ?? [];
        list.push({ row, state });
        grouped.set(group, list);
      }

      let due = 0;
      let enqueued = 0;
      let deferred = 0;
      const plans: NativeProactivePlan[] = [];

      const batches = [...grouped.values(), ...loopBatches];
      for (const items of batches) {
        const scopeKey = items[0]!.row.scope_key;
        const openLoopId = items[0]?.state.openLoopId;
        due += items.length;
        const personaContext = activePersona(scopeKey);
        const brainId = personaContext.memoryMode === 'persona' ? personaContext.personaId : null;
        const allRecords: FollowupDirectiveRecord[] = items.map(({ row, state }) => ({
          atomId: row.id,
          ...(row.persona_id === null ? {} : { personaId: row.persona_id }),
          scopeKey,
          visibility: row.visibility,
          dueAt: Number(state.dueAt ?? 0),
          reason: String(state.reason ?? '跟进'),
          attempts: Number(state.attempts ?? 0),
        }));
        const records = allRecords.filter((record) => (record.personaId ?? null) === brainId);
        const inactive = allRecords.filter((record) => (record.personaId ?? null) !== brainId);
        defer(inactive, at, 'persona_inactive');
        deferred += inactive.length;
        if (records.length === 0) continue;
        if (personas.get(personaContext.personaId)?.preferences?.proactive === 'off') {
          defer(records, at, 'persona_disabled');
          deferred += records.length;
          continue;
        }
        if (openLoopId) {
          const visible = privacy.clause(viewerOf(scopeKey, at), 'a', { personaContext });
          if (!db.prepare(`SELECT 1 FROM atoms a WHERE a.id = ? AND a.scope_key = ? AND a.visibility = ? AND ${visible.sql}`)
              .get(openLoopId, scopeKey, records[0]!.visibility, ...visible.params)) {
            defer(records, at, 'source_unavailable');
            deferred += records.length;
            continue;
          }
        }
        const config = scopeConfig(scopeKey);
        if (!config) {
          defer(records, at, 'invalid_timezone');
          deferred += records.length;
          continue;
        }
        const rhythm = evaluateProactiveRhythm({
          db,
          privacy,
          config,
          scopeKey,
          viewer: viewerOf(scopeKey, at),
          personaContext,
          now: at,
        });
        if (rhythm.rejectedBy || rhythm.maxActionTier === 'silent') {
          defer(records, at, rhythm.rejectedBy ?? 'rhythm_busy');
          deferred += records.length;
          continue;
        }
        const stats = feedbackStats(scopeKey, at);
        const report = withFollowupSignal(await signalsFor(scopeKey, config, at, personaContext), config, records);
        planningSignal?.throwIfAborted();
        const context: ProactivePolicyContext = {
          ...contextFor(scopeKey, at, report, stats, rhythm, personaContext),
          motive: 'follow_up',
        };
        const hard = evaluateProactiveHardGates(config, context);
        if (!hard.allow) {
          defer(records, at, hard.rejectedBy ?? 'policy_rejected');
          deferred += records.length;
          continue;
        }
        const judge = await judgeGate(config, context, report);
        planningSignal?.throwIfAborted();
        if (judge.skip) {
          defer(records, at, 'judge_unavailable');
          deferred += records.length;
          continue;
        }
        const decision = evaluateProactivePolicy(config, {
          ...context,
          ...(judge.judge ? { judge: judge.judge } : {}),
        });
        if (!decision.allow) {
          defer(records, at, decision.rejectedBy ?? 'policy_rejected');
          deferred += records.length;
          continue;
        }
        const action = await actionFor(scopeKey, config, at, report, decision, rhythm, personaContext);
        planningSignal?.throwIfAborted();
        if (action.tier === 'silent' || (openLoopId && (action.tier === 'react' || action.tier === 'meme'))) {
          defer(records, at, action.reasons[action.reasons.length - 1] ?? 'action_silent');
          deferred += records.length;
          continue;
        }

        const claimAt = Math.max(at, now());
        const { claimed, deliveryKey } = db.transaction(() => {
          const claimed = records.filter((record) => claimStmt.run(claimAt, record.atomId, at).changes === 1);
          const ids = claimed.map((record) => record.atomId);
          const deliveryKey = openLoopId ? openLoopKey(openLoopId) : items[0]!.state.deliveryKey ?? `proactive:${randomUUID()}`;
          if (!openLoopId) {
            for (const id of ids) writeState(id, (state) => { state.deliveryKey = deliveryKey; });
          }
          return { claimed, deliveryKey };
        })();
        if (claimed.length === 0) continue;
        const ids = claimed.map((record) => record.atomId);
        for (const id of ids) activeClaims.add(id);
        const impulse: UnifiedImpulse = {
          id: `proactive-${scopeKey}-${randomUUID()}`,
          kind: 'proactive',
          scopeKey,
          chatType: chatTypeOf(scopeKey),
          network: networkOf(scopeKey),
          text: '',
          receivedAt: at,
          directiveAtomIds: ids,
          proactiveKind: 'follow_up',
        };
        const job: ActorJob = { id: impulse.id, scopeKey, actorUid: 'proactive', impulse, signal: planningSignal };
        enqueued += 1;
        const lifetime = new AbortController();
        let finished = false;
        try {
          await options.actor.submit(job, async ({ signal }) => {
            if (lifetime.signal.aborted) return;
            try {
              const outcome = await executeAndTrace({
                scopeKey,
                personaContext,
                at,
                motive: 'follow_up',
                plan: action,
                impulse,
                directives: claimed,
                report,
                config,
                signal,
                lifetime: lifetime.signal,
                openLoopId,
                idempotencyKey: deliveryKey,
              });
              if (lifetime.signal.aborted) return;
              if (outcome.ok || outcome.error === 'effect_delivery_unknown') ack(ids, now());
              else if (outcome.deferReason) {
                defer(claimed, now(), outcome.deferReason, true);
                deferred += claimed.length;
              } else reschedule(claimed, now(), outcome.error);
            } finally {
              if (!lifetime.signal.aborted) {
                finished = true;
                releaseClaims(claimed, signal.aborted ? 'actor_cancelled' : 'actor_failed');
              }
            }
          });
        } finally {
          lifetime.abort();
          if (!finished) {
            releaseClaims(claimed, 'actor_cancelled');
            deferred += claimed.length;
          }
        }
      }

      planningSignal?.throwIfAborted();
      for (const scopeKey of await nativeScopes()) {
        if (chatTypeOf(scopeKey) !== 'private') {
          enqueued += await runNativeScope(scopeKey, at, plans);
          continue;
        }
        if (careInFlight.has(scopeKey)) continue;
        careInFlight.add(scopeKey);
        try {
          enqueued += await runNativeScope(scopeKey, at, plans);
        } finally { careInFlight.delete(scopeKey); }
      }
      return {
        due,
        scopes: new Set([...batches.map((items) => items[0]!.row.scope_key), ...plans.map((plan) => plan.scopeKey)]).size,
        enqueued,
        deferred,
        reclaimed,
        plans,
      };
    },

    scheduleFollowup(input): string {
      planningSignal?.throwIfAborted();
      const personaContext = input.personaContext ?? activePersona(input.scopeKey);
      const personaId = personaContext.memoryMode === 'persona' ? personaContext.personaId : null;
      if (input.sourceAtomId && !db.prepare('SELECT 1 FROM atoms WHERE id = ? AND scope_key = ? AND visibility = ? AND persona_id IS ?')
        .get(input.sourceAtomId, input.scopeKey, input.visibility, personaId)) {
        throw new Error('followup source scope/visibility/persona mismatch');
      }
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
           (id, kind, scope_key, visibility, content, directive_json, meta, created_at, persona_id)
         VALUES (?, 'directive', ?, ?, ?, ?, '{}', ?, ?)`,
      ).run(id, input.scopeKey, input.visibility, input.reason, JSON.stringify(directive), now(), personaId);
      return id;
    },
  };
}
