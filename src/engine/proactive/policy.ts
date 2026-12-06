import type {
  ProactiveActionTier,
  ProactiveConfig,
  ProactivePolicy,
  ProactivePolicyContext,
  ProactivePolicyDecision,
  ProactiveQuietHours,
} from '../../contracts.ts';

const MINUTE = 60_000;

const SYSTEM_TIME_ZONE: string = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
})();

export function resolveProactiveTimeZone(
  quiet?: Pick<ProactiveQuietHours, 'timezone'>,
  config?: Pick<ProactiveConfig, 'timezone'>,
): string {
  return quiet?.timezone?.trim() || config?.timezone?.trim() || SYSTEM_TIME_ZONE;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

const clockFormatterCache = new Map<string, Intl.DateTimeFormat>();
function getClockFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = clockFormatterCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    if (clockFormatterCache.size >= 64) {
      const oldest = clockFormatterCache.keys().next().value;
      if (oldest !== undefined) clockFormatterCache.delete(oldest);
    }
    clockFormatterCache.set(timezone, fmt);
  }
  return fmt;
}

function localMinutes(now: number, timezone: string): number {
  try {
    const parts = getClockFormatter(timezone).formatToParts(new Date(now));
    const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? '0') % 24;
    const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? '0');
    return hour * 60 + minute;
  } catch {
    const date = new Date(now);
    return date.getUTCHours() * 60 + date.getUTCMinutes();
  }
}

function parseClock(value: string): number | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return undefined;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 24 || minute > 59 || (hour === 24 && minute > 0)) return undefined;
  return (hour % 24) * 60 + minute;
}

function inQuietHours(config: ProactiveConfig, now: number): boolean {
  const quiet = config.quietHours;
  if (!quiet) return false;
  if (!Number.isFinite(now)) return true;
  const minutes = localMinutes(now, resolveProactiveTimeZone(quiet, config));
  const start = parseClock(quiet.start);
  const end = parseClock(quiet.end);
  if (start === undefined || end === undefined) return true;
  if (start === end) return true;
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

function suggestedTier(context: ProactivePolicyContext): ProactiveActionTier {
  if (context.maxActionTier === 'react') return 'react';
  if (context.motive === 'follow_up' || context.motive === 'unanswered_question') {
    return 'full_text';
  }
  return 'short_text';
}

export interface ProactiveHardGateResult {
  allow: boolean;
  rejectedBy?: string;
  reasons: readonly string[];
}

/**
 * Judge 之前的纯硬门控。调度器必须在调用任何模型前先过这一层；
 * `evaluateProactivePolicy` 会再次执行，保证外部直接调用也无法绕过。
 */
export function evaluateProactiveHardGates(
  config: ProactiveConfig,
  context: ProactivePolicyContext,
): ProactiveHardGateResult {
  const reasons: string[] = [];
  const reject = (reason: string): ProactiveHardGateResult => ({
    allow: false,
    rejectedBy: reason,
    reasons: [...reasons, reason],
  });
  if (!config.enabled) return reject('disabled');
  if (config.allowedScopes.length === 0) return reject('whitelist_empty');
  if (!config.allowedScopes.includes(context.scopeKey)) return reject('scope_not_allowed');
  if (context.rhythmRejectedBy) return reject(context.rhythmRejectedBy);
  if (inQuietHours(config, context.now)) return reject('quiet_hours');
  if (config.suppressedUntil !== undefined && config.suppressedUntil > context.now) {
    return reject('suppressed_until');
  }
  if (config.maxUnanswered !== undefined) {
    const unanswered = context.unansweredCount ?? 0;
    if (!Number.isFinite(unanswered) || unanswered >= config.maxUnanswered) return reject('max_unanswered');
  }
  if ((context.feedbackSamples ?? 0) > 0) {
    const rate = context.replyRate ?? 0.5;
    if (!Number.isFinite(rate) || rate < 0.1) return reject('reply_rate_too_low');
  }
  if (config.cooldownMinutes !== undefined && context.lastBotAt !== undefined) {
    const elapsed = context.now - context.lastBotAt;
    if (!Number.isFinite(elapsed) || elapsed < config.cooldownMinutes * MINUTE) return reject('cooldown');
  }
  if (config.hourlyQuota !== undefined) {
    const sentHour = context.sentLastHour ?? 0;
    if (!Number.isFinite(sentHour) || sentHour >= config.hourlyQuota) return reject('hourly_quota');
  }
  if (config.dailyQuota !== undefined) {
    const sent24h = context.sentLast24h ?? 0;
    if (!Number.isFinite(sent24h) || sent24h >= config.dailyQuota) return reject('daily_quota');
  }
  if (context.motive === 'follow_up' && config.followUp?.enabled === false) {
    return reject('follow_up_disabled');
  }
  return { allow: true, reasons };
}

/**
 * 硬门控是 2.0 的不变量：顺序固定，任何一项失败都不得调用生成器或降级为另一种动机。
 */
export function evaluateProactivePolicy(
  config: ProactiveConfig,
  context: ProactivePolicyContext,
): ProactivePolicyDecision {
  const reasons: string[] = [];
  const tier = suggestedTier(context);
  const reject = (reason: string, valueScore = 0): ProactivePolicyDecision => ({
    allow: false,
    motive: context.motive,
    reasons: [...reasons, reason],
    valueScore,
    suggestedTier: tier,
    rejectedBy: reason,
  });

  const hard = evaluateProactiveHardGates(config, context);
  if (!hard.allow) return reject(hard.rejectedBy ?? 'hard_gate_rejected');
  if (context.judge?.approved === false) {
    reasons.push(...(context.judge.reasons ?? []));
    return reject('judge_rejected');
  }
  if (
    context.judge?.risk !== undefined &&
    (config.judge?.mode ?? 'worth') === 'risk' &&
    context.judge.risk > (config.judge?.maxRisk ?? 2.5)
  ) {
    reasons.push(...(context.judge.reasons ?? []));
    return reject('judge_risk');
  }
  if (context.judge?.reasons) reasons.push(...context.judge.reasons);

  if (context.signalScore !== undefined && !Number.isFinite(context.signalScore)) {
    return reject('value_score_below_threshold', 0);
  }
  const signalScore = clamp01(context.signalScore ?? 0);
  const rawBoost = context.rhythmBoost ?? (context.rhythmState === 'breathing_gap' ? 0.1 : 0);
  const rhythmBoost = Number.isFinite(rawBoost) ? Math.max(0, rawBoost) : 0;
  const rawStreak = context.streak ?? 0;
  const streakPenalty = Number.isFinite(rawStreak) ? Math.min(0.3, Math.max(0, rawStreak) * 0.15) : 0.3;
  const replyRate = clamp01(context.replyRate ?? 0.5);
  const rateMultiplier = 0.7 + 0.6 * replyRate;
  const valueScore = round3(clamp01((signalScore + rhythmBoost - streakPenalty) * rateMultiplier));
  reasons.push(
    `signal:${round3(signalScore)}`,
    `motive:${context.motive}`,
    `rhythm:${context.rhythmState ?? 'open'}`,
    `rhythm_boost:${round3(rhythmBoost)}`,
    `streak_penalty:${round3(streakPenalty)}`,
    `reply_rate:${round3(replyRate)}`,
    `reply_rate_multiplier:${round3(rateMultiplier)}`,
    `value_score:${valueScore}`,
  );
  if (context.signalHint?.trim()) reasons.push(`signal_hint:${context.signalHint.trim()}`);
  if (context.motive === 'follow_up') reasons.push('follow_up_due');
  if (context.motive === 'unanswered_question') reasons.push('未回答的问题');
  if (context.rhythmState === 'breathing_gap') reasons.push('breathing_gap');
  if (context.rhythmState === 'quiet') reasons.push('quiet_gap');

  if (valueScore < (config.minScore ?? 0.35)) {
    return reject('value_score_below_threshold', valueScore);
  }
  return {
    allow: true,
    motive: context.motive,
    reasons,
    valueScore,
    suggestedTier: tier,
  };
}

export const proactivePolicy: ProactivePolicy = {
  evaluate: evaluateProactivePolicy,
};
