import type {
  ProactiveConfig,
  ProactivePolicy,
  ProactivePolicyContext,
  ProactivePolicyDecision,
  ProactiveQuietHours,
} from '../../contracts.ts';

const MINUTE = 60_000;
const BASE_SILENCE_MINUTES = 120;

/**
 * 系统时区（进程启动时的 Intl 时区），只解析一次：
 * 安静时段门控每轮调度都会走到，不能反复走 ICU；容器/CI 若拿不到时区名，
 * 用 Asia/Shanghai 兜底，绝不硬编码 'UTC'（否则东八区的深夜会被当成白天照常发言）。
 */
const SYSTEM_TIME_ZONE: string = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
})();

/**
 * 安静时段判定使用的时区：quietHours.timezone > config.timezone > 系统时区。
 * 空白字符串按"未配置"处理（Intl 对空 timeZone 会抛 RangeError，静默退化成 UTC）。
 */
export function resolveProactiveTimeZone(
  quiet?: Pick<ProactiveQuietHours, 'timezone'>,
  config?: Pick<ProactiveConfig, 'timezone'>,
): string {
  return quiet?.timezone?.trim() || config?.timezone?.trim() || SYSTEM_TIME_ZONE;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function localMinutes(now: number, timezone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(now));
    const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? '0') % 24;
    const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? '0');
    return hour * 60 + minute;
  } catch {
    return new Date(now).getUTCHours() * 60 + new Date(now).getUTCMinutes();
  }
}

function parseClock(value: string): number {
  const [hour, minute] = value.split(':').map(Number);
  return ((hour ?? 0) % 24) * 60 + (minute ?? 0);
}

function inQuietHours(config: ProactiveConfig, now: number): boolean {
  const quiet = config.quietHours;
  if (!quiet) return false;
  const minutes = localMinutes(now, resolveProactiveTimeZone(quiet, config));
  const start = parseClock(quiet.start);
  const end = parseClock(quiet.end);
  if (start === end) return true;
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

export function evaluateProactivePolicy(
  config: ProactiveConfig,
  context: ProactivePolicyContext,
): ProactivePolicyDecision {
  const mode = config.mode ?? 'local';
  const reasons: string[] = [];
  const reject = (reason: string, valueScore = 0): ProactivePolicyDecision => ({
    allow: false,
    kind: context.kind,
    reasons: [...reasons, reason],
    valueScore,
    mode,
    rejectedBy: reason,
  });

  if (mode === 'watch' || context.kind === 'watch') {
    return {
      allow: false,
      kind: context.kind,
      reasons: ['watch_mode_short_circuit'],
      valueScore: 0,
      mode,
      rejectedBy: 'watch_mode',
    };
  }
  if (!config.enabled) return reject('disabled');
  if (config.motivations?.[context.kind] === false) return reject('motivation_disabled');
  if (config.allowedScopes.length === 0) return reject('whitelist_empty');
  if (!config.allowedScopes.includes(context.scopeKey)) return reject('scope_not_allowed');
  if (inQuietHours(config, context.now)) return reject('quiet_hours');
  if (config.suppressedUntil !== undefined && config.suppressedUntil > context.now) {
    return reject('suppressed_until');
  }
  if (
    config.maxUnanswered !== undefined &&
    (context.unansweredCount ?? 0) >= config.maxUnanswered
  ) {
    return reject('max_unanswered');
  }
  if (
    config.maxUnanswered !== undefined &&
    (context.streak ?? 0) >= config.maxUnanswered
  ) {
    return reject('max_unanswered');
  }
  // 主动意愿过低（<20）时不打扰用户；接话率过低说明历史主动发言基本被无视，同样收敛。
  if ((context.willingness ?? 50) < 20) return reject('willingness_too_low');
  if (context.replyRate !== undefined && context.replyRate < 0.1) return reject('reply_rate_too_low');
  if (
    config.cooldownMinutes !== undefined &&
    context.lastBotAt !== undefined &&
    context.now - context.lastBotAt < config.cooldownMinutes * MINUTE
  ) {
    return reject('cooldown');
  }
  if (config.hourlyQuota !== undefined && (context.sentLastHour ?? 0) >= config.hourlyQuota) {
    return reject('hourly_quota');
  }
  if (config.dailyQuota !== undefined && (context.sentLast24h ?? 0) >= config.dailyQuota) {
    return reject('daily_quota');
  }

  const silenceMinutes = Math.max(
    0,
    (context.now - (context.lastHumanAt ?? context.now)) / MINUTE,
  );
  const minSilence =
    config.followUp?.minSilenceMinutes ?? config.minSilenceMinutes ?? 30;
  const askCooldown =
    config.followUp?.askCooldownMinutes ?? config.askCooldownMinutes;

  if (context.kind === 'follow_up') {
    reasons.push('follow_up_due');
    if (silenceMinutes < minSilence) return reject('follow_up_silence_not_met');
    if (
      askCooldown !== undefined &&
      context.lastBotAt !== undefined &&
      context.now - context.lastBotAt < askCooldown * MINUTE
    ) {
      return reject('follow_up_ask_cooldown');
    }
  } else {
    const threshold = Math.max(BASE_SILENCE_MINUTES, minSilence * 4);
    if (context.kind === 'chime_in') {
      reasons.push('chime_in');
      // 有未回答的提问时允许“接话”，即使静默已超过破冰阈值——此时回答比重新起话题更有价值。
      if (silenceMinutes >= threshold && context.hasUnansweredQuestion !== true) {
        return reject('initiate_required');
      }
    } else if (context.kind === 'initiate') {
      reasons.push('initiate');
      if (silenceMinutes < threshold) return reject('initiate_too_early');
    }
  }

  if (mode === 'llm') {
    if (!context.llm?.whyNow || !context.llm?.topicSource) {
      return reject('llm_missing_why_now_or_topic_source');
    }
    if (context.llm.reasons) reasons.push(...context.llm.reasons);
  }
  if (mode === 'decision') {
    if (context.decision?.risk !== undefined && context.decision.risk >= 2.5) {
      return reject('decision_risk_veto');
    }
    if (context.decision?.approved === false) return reject('decision_rejected');
    if (context.decision?.reasons) reasons.push(...context.decision.reasons);
  }

  const willingness = clamp01((context.willingness ?? 50) / 100) * 100;
  const willingnessTerm = (willingness / 100) * 0.45;
  const silenceTerm = Math.min(0.25, Math.max(0, (silenceMinutes - 30) / 180) * 0.25);
  const unansweredTerm = context.hasUnansweredQuestion === true ? 0.25 : 0;
  const hotChatMessages = context.hotChatMessagesLast30m ?? 0;
  const hotChatPenalty = hotChatMessages >= 4 ? 0.2 : hotChatMessages >= 2 ? 0.1 : 0;
  const streakPenalty = Math.min(0.3, Math.max(0, context.streak ?? 0) * 0.15);
  const rate = clamp01(context.replyRate ?? 0.5);
  const rateMultiplier = 0.7 + 0.6 * rate;
  const raw =
    willingnessTerm + silenceTerm + unansweredTerm - hotChatPenalty - streakPenalty;
  const valueScore = round3(clamp01(raw * rateMultiplier));

  reasons.push(
    `willingness:${round3(willingnessTerm)}`,
    `silence:${round3(silenceTerm)}`,
    `unanswered_question:${unansweredTerm}`,
    `未回答的问题:${context.hasUnansweredQuestion === true ? '是' : '否'}`,
    `hot_chat_penalty:${hotChatPenalty}`,
    `streak_penalty:${round3(streakPenalty)}`,
    `reply_rate_multiplier:${round3(rateMultiplier)}`,
    `历史接话率:${round3(rate)}`,
    `value_score:${valueScore}`,
    `价值评分:${valueScore}`,
  );

  if (valueScore < (config.minValueScore ?? 0)) {
    return reject('value_score_below_threshold', valueScore);
  }
  return {
    allow: true,
    kind: context.kind,
    reasons,
    valueScore,
    mode,
  };
}

export const proactivePolicy: ProactivePolicy = {
  evaluate: evaluateProactivePolicy,
};
