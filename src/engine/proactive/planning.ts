import type {
  ChatType, JudgeAnswer, JudgeRequest, PersonaContext, PersonaStore, PrivacyViewer, PrivacyWall,
  ProactiveConfig, ProactivePolicyContext, ProactivePolicyDecision, ScopeKey,
} from '../../contracts.ts';
import type { CarePolicy } from '../../ledger/care.ts';
import { companionPaused } from '../../ledger/companion-consent.ts';
import { learnableAtomSql } from '../../ledger/learning-policy.ts';
import { memoryConsentSnapshot } from '../../ledger/memory-consent.ts';
import { personaContextOf } from '../persona-resolve.ts';
import { readTemporaryIntent } from '../temporary-intent.ts';
import { raceWithSignal } from '../timeout.ts';
import { createProactiveActionPlan, type ProactiveActionPlan } from './actions.ts';
import { assessCare, careSignal } from './care.ts';
import { evaluateProactiveRhythm } from './rhythm.ts';
import { evaluateProactiveSignals, type ProactiveSignalReport } from './signals.ts';
import type { FollowupDirectiveRecord, ProactiveSchedulerOptions } from './scheduler.ts';

const JUDGE_TIMEOUT_MS = 2_500;
const DAY_MS = 24 * 60 * 60_000;

interface FeedbackStats {
  replyRate: number;
  feedbackSamples: number;
  sentLastHour: number;
  sentLast24h: number;
  unanswered: number;
  reactSentLast24h: number;
  streak: number;
  lastDeliveredAt?: number;
  lastProactiveMessageAt?: number;
}

interface JudgeGateResult {
  skip: boolean;
  inputFiltered?: boolean;
  judge?: ProactivePolicyContext['judge'];
}

export function chatTypeOf(scopeKey: string): ChatType {
  return scopeKey.split(':', 2)[1] === 'group' ? 'group' : 'private';
}

export function networkOf(scopeKey: string): string {
  return scopeKey.split(':')[0] ?? 'unknown';
}

export function viewerOf(scopeKey: ScopeKey, now: number): PrivacyViewer {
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

export function withFollowupSignal(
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

/** Gather signals and feedback for the current partition. Only a scheduler may enqueue delivery. */
export function createProactivePlanner(options: ProactiveSchedulerOptions, privacy: PrivacyWall, personas: PersonaStore) {
  const { db, signal: planningSignal } = options;
  /** Capture the owner's current restrictions before consulting models. Even a remove/re-add
   * cycle invalidates plans that were queued under a different permission revision. */
  function permission(scopeKey: ScopeKey, texts: readonly string[] = []): number | undefined {
    if (companionPaused(db, scopeKey)) return;
    try {
      const snapshot = memoryConsentSnapshot(db, scopeKey);
      return texts.some(snapshot.restricted) ? undefined : snapshot.revision;
    } catch { return; }
  }

  /** Revision zero is valid. The source may expire or be superseded without changing
   * that revision; a pause followed by a resume can also invalidate a queued batch. */
  function followupsPermitted(scopeKey: ScopeKey, at: number, personaContext: PersonaContext,
    records: readonly FollowupDirectiveRecord[], status: 'pending' | 'sending') {
    if (!records.length) return true;
    const viewer = viewerOf(scopeKey, at);
    const directive = privacy.clause(viewer, 'd', { personaContext });
    const source = privacy.clause(viewer, 'a', { personaContext });
    const sourceId = `COALESCE(json_extract(d.directive_json,'$.openLoopId'),json_extract(d.directive_json,'$.sourceAtomId'))`;
    const rows = db.prepare<unknown[], { content: string | null; subject: string | null; anchors: string | null; enriched: string | null }>(`
      SELECT a.content, a.subject_key AS subject, a.anchors, a.enriched_text AS enriched FROM atoms d
      LEFT JOIN atoms a ON a.id=${sourceId} AND a.scope_key=d.scope_key AND a.visibility=d.visibility
        AND a.is_active=1 AND (a.expires_at IS NULL OR a.expires_at>?) AND ${source.sql} AND ${learnableAtomSql('a')}
      WHERE d.id IN (SELECT value FROM json_each(?)) AND d.scope_key=? AND d.kind='directive' AND d.is_active=1
        AND ${directive.sql} AND json_extract(d.directive_json,'$.kind')='followup'
        AND COALESCE(json_extract(d.directive_json,'$.status'),'pending')=? AND (${sourceId} IS NULL OR a.id IS NOT NULL)`)
      .all(at, ...source.params, JSON.stringify(records.map(r => r.atomId)), scopeKey, ...directive.params, status);
    if (rows.length !== records.length) return false;
    const { restricted } = memoryConsentSnapshot(db, scopeKey);
    return rows.every(row => ![row.content, row.subject, row.anchors, row.enriched].some(text => text !== null && restricted(text)));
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
           MAX(delivered_at) AS lastDelivered,
           MAX(CASE WHEN action_tier != 'react' THEN delivered_at END) AS lastProactiveMessage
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
        lastProactiveMessage: number | null;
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
      ...(counts?.lastProactiveMessage != null ? { lastProactiveMessageAt: Number(counts.lastProactiveMessage) } : {}),
      ...(counts?.lastDelivered !== null && counts?.lastDelivered !== undefined
        ? { lastDeliveredAt: Number(counts.lastDelivered) }
        : {}),
    };
  }

  async function judgeGate(
    config: ProactiveConfig,
    context: ProactivePolicyContext,
    report: ProactiveSignalReport,
    hideGroupId = false,
    attemptBudget?: JudgeRequest['attemptBudget'],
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
      scope: hideGroupId ? 'group' : context.scopeKey,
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
    let inputFiltered = false;
    const answers = await raceWithSignal(Promise.race([
      options.llm.judge({ state, questions, priority: 'background', ...(attemptBudget ? { attemptBudget } : {}),
        signal: planningSignal ? AbortSignal.any([planningSignal, controller.signal]) : controller.signal }).catch((err: unknown) => {
          const fault = err as { code?: string; filterStage?: string } | undefined;
          inputFiltered = fault?.code === 'CONTENT_FILTER' && fault.filterStage !== 'output';
          return undefined;
        }),
      deadline,
    ]), planningSignal).finally(() => {
      if (timer) clearTimeout(timer);
    });
    if (!answers) return inputFiltered ? { skip: true, inputFiltered } : { skip: true };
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
    trigger?: 'live',
  ): ProactivePolicyContext {
    const motive = report.motive ?? 'icebreak';
    // Only proactive messages (including explicit reminders) start the live
    // cooldown. Reactions retain their independent, persisted additional limits.
    // Scheduled work and private care keep the original all-bot activity clock.
    const lastBotAt = trigger === 'live' && chatTypeOf(scopeKey) === 'group'
      ? stats.lastProactiveMessageAt ?? 0
      : Math.max(lastBotAtomAt(scopeKey, personaContext) ?? 0, stats.lastDeliveredAt ?? 0);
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

  function temporary(scopeKey: ScopeKey, at: number, config: ProactiveConfig, personaContext: PersonaContext, lastHumanAt?: number) {
    const viewer = viewerOf(scopeKey, at);
    const clause = privacy.clause(viewer, 'a', { personaContext });
    const senderId = viewer.uid ?? db.prepare<unknown[], string>(`SELECT a.author_id FROM atoms a WHERE a.scope_key=?
      AND a.kind='utterance' AND a.author_id IS NOT NULL AND a.created_at=? AND a.is_active=1 AND ${clause.sql}
      AND ${learnableAtomSql('a')} AND json_valid(a.meta) AND json_extract(a.meta,'$.origin')='inbound'
      AND json_type(a.meta,'$.threadId') IS NULL ORDER BY a.seq DESC LIMIT 1`).pluck()
      .get(scopeKey, lastHumanAt ?? null, ...clause.params);
    if (!senderId) return;
    const adapterId = viewer.network.replace(/^qq(?=-|$)/u, 'onebot');
    return readTemporaryIntent({ db, privacy, viewer, personaContext, now: at, senderId, adapterId, timezone: config.timezone });
  }

  return { feedbackStats, judgeGate, contextFor, careProbe, signalsFor, actionFor, permission, followupsPermitted, temporary };
}
