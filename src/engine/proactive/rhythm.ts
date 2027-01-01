import type { Database } from 'better-sqlite3';
import { parseScopeKey } from '../../ledger/privacy.ts';
import type {
  PersonaContext,
  PrivacyViewer,
  ProactiveActionTier,
  ProactiveConfig,
  ProactiveRhythmState,
  PrivacyWall,
  ScopeKey,
} from '../../contracts.ts';

export interface ProactiveRhythmReport {
  state: ProactiveRhythmState;
  msgsPerMin: number;
  pauseSec: number | null;
  maxActionTier?: ProactiveActionTier;
  boost: number;
  rejectedBy?: string;
  reasons: readonly string[];
}

export interface ProactiveRhythmOptions {
  personaContext?: PersonaContext;
  /** Only live social candidates have a separate, short opportunity deadline. */
  trigger?: 'live';
  db: Database;
  privacy: PrivacyWall;
  config: ProactiveConfig;
  scopeKey: ScopeKey;
  viewer: PrivacyViewer;
  now: number;
}

/**
 * 群聊节拍门控只读本地 atoms，不调用模型。
 * 私聊直接放行；节拍关闭时同样放行。
 */
export function evaluateProactiveRhythm(options: ProactiveRhythmOptions): ProactiveRhythmReport {
  const config = options.config.rhythm;
  if (!config?.enabled || parseScopeKey(options.scopeKey)?.chatType !== 'group') {
    return { state: 'open', msgsPerMin: 0, pauseSec: null, boost: 0, reasons: [] };
  }

  const clause = options.privacy.clause(options.viewer, 'a', { personaContext: options.personaContext });
  const windowSec = Math.max(30, config.windowSec ?? 180);
  const since = options.now - windowSec * 1_000;
  const windowRow = options.db
    .prepare(
      `SELECT COUNT(*) AS count FROM atoms a
       WHERE a.kind = 'utterance' AND a.author_id IS NOT NULL AND a.is_active = 1
         AND a.scope_key = ? AND a.created_at >= ? AND ${clause.sql}`,
    )
    .get(options.scopeKey, since, ...clause.params) as { count: number } | undefined;
  const latest = options.db
    .prepare(
      `SELECT a.created_at FROM atoms a
       WHERE a.kind = 'utterance' AND a.author_id IS NOT NULL AND a.is_active = 1
         AND a.scope_key = ? AND ${clause.sql}
       ORDER BY a.created_at DESC, a.seq DESC LIMIT 1`,
    )
    .get(options.scopeKey, ...clause.params) as { created_at: number } | undefined;

  const count = Number(windowRow?.count ?? 0);
  const msgsPerMin = count / (windowSec / 60);
  const pauseSec = latest
    ? Math.max(0, Math.round((options.now - Number(latest.created_at)) / 1_000))
    : null;
  const minuteText = `msgs_per_min:${Math.round(msgsPerMin * 100) / 100}`;
  const pauseText = `pause_sec:${pauseSec ?? 'none'}`;

  if (msgsPerMin >= (config.busyMsgsPerMin ?? 6)) {
    if ((config.busyAction ?? 'react_only') === 'silent') {
      return {
        state: 'busy',
        msgsPerMin,
        pauseSec,
        maxActionTier: 'silent',
        boost: 0,
        rejectedBy: 'rhythm_busy',
        reasons: ['rhythm_busy', minuteText, pauseText, '热聊节拍：保持静默'],
      };
    }
    return {
      state: 'busy',
      msgsPerMin,
      pauseSec,
      maxActionTier: 'react',
      boost: 0,
      reasons: ['rhythm_busy_react_only', minuteText, pauseText, '热聊节拍：最多贴表情'],
    };
  }

  // A live candidate necessarily just recorded the latest message. Testing it
  // against a scheduled pause would reject every opportunity before expiry.
  if (options.trigger === 'live') {
    return { state: 'open', msgsPerMin, pauseSec, boost: 0, reasons: ['rhythm_live', minuteText, pauseText] };
  }

  if (pauseSec === null) {
    return {
      state: 'quiet',
      msgsPerMin,
      pauseSec,
      boost: 0,
      reasons: ['rhythm_quiet', minuteText, pauseText, '没有可参考的真人消息'],
    };
  }
  const minPauseSec = config.minPauseSec ?? 60;
  if (pauseSec < minPauseSec) {
    return {
      state: 'open',
      msgsPerMin,
      pauseSec,
      boost: 0,
      rejectedBy: 'rhythm_too_fresh',
      reasons: ['rhythm_too_fresh', minuteText, pauseText, `至少间隔 ${minPauseSec}s`],
    };
  }
  const maxPauseSec = Math.max(minPauseSec, config.maxPauseSec ?? 600);
  if (pauseSec <= maxPauseSec) {
    return {
      state: 'breathing_gap',
      msgsPerMin,
      pauseSec,
      boost: 0.1,
      reasons: ['rhythm_breathing_gap', minuteText, pauseText, '自然换气窗 +0.1'],
    };
  }
  return {
    state: 'quiet',
    msgsPerMin,
    pauseSec,
    boost: 0,
    reasons: ['rhythm_quiet', minuteText, pauseText, '长时间安静'],
  };
}
