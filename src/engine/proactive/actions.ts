import type { Database } from 'better-sqlite3';
import { learnableAtomSql } from '../../ledger/learning-policy.ts';
import { isMemoryRestricted, modelUseSql } from '../../ledger/memory-consent.ts';
import type {
  MediaAsset,
  MediaVault,
  PlatformManager,
  PersonaContext,
  PrivacyViewer,
  PrivacyWall,
  ProactiveActionTier,
  ProactiveConfig,
  ProactiveMotive,
  ScopeKey,
} from '../../contracts.ts';
import type { ProactiveRhythmReport } from './rhythm.ts';

export interface ProactiveReactionTarget {
  atomId: string;
  adapterId: string;
  messageId: string;
  emojiId: string;
  text: string;
}

export interface ProactiveActionPlan {
  tier: ProactiveActionTier;
  reasons: readonly string[];
  reaction?: ProactiveReactionTarget;
  meme?: MediaAsset;
}

export interface ProactiveActionOptions {
  memeTags?: readonly string[];
  personaContext?: PersonaContext;
  db: Database;
  privacy: PrivacyWall;
  config: ProactiveConfig;
  scopeKey: ScopeKey;
  viewer: PrivacyViewer;
  now: number;
  motive: ProactiveMotive;
  signalScore: number;
  signalHint?: string;
  rhythm: ProactiveRhythmReport;
  platform?: Pick<PlatformManager, 'listAdapters'>;
  media?: Pick<MediaVault, 'searchMemes'>;
}

interface HumanTargetRow {
  id: string;
  adapter_id: string | null;
  message_id: string | null;
  content: string;
}

const DAY_MS = 24 * 60 * 60_000;

function emojiFor(config: ProactiveConfig, atomId: string): string | undefined {
  const emojis = config.actions?.reactEmojiIds ?? [];
  if (emojis.length === 0) return undefined;
  let hash = 0;
  for (const char of atomId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return emojis[hash % emojis.length];
}

export function reactionQuotaAllows(options: Pick<ProactiveActionOptions, 'db' | 'scopeKey' | 'now' | 'config'>): boolean {
  const count = options.db
    .prepare(
      `SELECT COUNT(*) AS count FROM proactive_feedback
       WHERE scope_key = ? AND action_tier = 'react' AND delivered_at >= ?`,
    )
    .get(options.scopeKey, options.now - DAY_MS) as { count: number } | undefined;
  if (Number(count?.count ?? 0) >= (options.config.actions?.reactDailyQuota ?? 15)) return false;
  const latest = options.db
    .prepare(
      `SELECT MAX(delivered_at) AS at FROM proactive_feedback
       WHERE scope_key = ? AND action_tier = 'react'`,
    )
    .get(options.scopeKey) as { at: number | null } | undefined;
  if (latest?.at === null || latest?.at === undefined) return true;
  return options.now - Number(latest.at) >= (options.config.actions?.reactCooldownMinutes ?? 5) * 60_000;
}

function latestHumanTarget(options: ProactiveActionOptions): HumanTargetRow | undefined {
  const clause = options.privacy.clause(options.viewer, 'a', { personaContext: options.personaContext });
  const target = options.db
    .prepare(
      `SELECT a.id, a.adapter_id, a.message_id, a.content
       FROM atoms a
       WHERE a.kind = 'utterance' AND a.author_id IS NOT NULL AND a.is_active = 1
         AND a.scope_key = ? AND a.adapter_id IS NOT NULL AND a.message_id IS NOT NULL
         AND ${clause.sql} AND ${options.viewer.chatType === 'private' ? learnableAtomSql('a') : modelUseSql('a')}
       ORDER BY a.created_at DESC, a.seq DESC LIMIT 1`,
    )
    .get(options.scopeKey, ...clause.params) as HumanTargetRow | undefined;
  return target && !isMemoryRestricted(options.db, options.scopeKey, target.content) ? target : undefined;
}

function resolveReaction(options: ProactiveActionOptions): ProactiveReactionTarget | undefined {
  if (options.config.actions?.allowReact !== true) return undefined;
  if (!reactionQuotaAllows(options)) return undefined;
  const target = latestHumanTarget(options);
  if (!target?.adapter_id || !target.message_id) return undefined;
  const adapter = options.platform?.listAdapters().find((item) => item.id === target.adapter_id);
  if (!adapter?.capabilities.actions.includes('set_msg_emoji_like')) return undefined;
  const emojiId = emojiFor(options.config, target.id);
  if (!emojiId) return undefined;
  return {
    atomId: target.id,
    adapterId: target.adapter_id,
    messageId: target.message_id,
    emojiId,
    text: target.content,
  };
}

function findMeme(options: ProactiveActionOptions): MediaAsset | undefined {
  if (options.config.actions?.allowMeme !== true || !options.media) return undefined;
  if (options.motive !== 'interest' && options.motive !== 'icebreak') return undefined;
  const minConfidence = options.config.actions.memeMinConfidence ?? 0.5;
  try {
    const assets = options.media.searchMemes({
      text: options.signalHint?.trim() || latestHumanTarget(options)?.content || '',
      scopeKey: options.scopeKey,
      viewer: options.viewer,
      limit: 8,
      minScore: minConfidence,
    });
    return assets
      .filter(asset => !options.memeTags || options.memeTags.some(tag => asset.moodTags.includes(tag)))
      .filter((asset) => (asset.memeConfidence ?? 0) >= minConfidence)
      .sort((left, right) => (right.memeConfidence ?? 0) - (left.memeConfidence ?? 0))[0];
  } catch {
    return undefined;
  }
}

/**
 * L0–L4 动作阶梯：只返回可执行计划，真正的副作用由调度器在 Actor 串行槽内执行。
 * 热聊 `react_only` 是硬锁：Follow-Up 直接顺延，其余信号最多降级到 L1。
 */
export function createProactiveActionPlan(options: ProactiveActionOptions): ProactiveActionPlan {
  const reasons: string[] = [];
  const lockedToReact = options.rhythm.maxActionTier === 'react';
  const react = resolveReaction(options);
  reasons.push(`rhythm:${options.rhythm.state}`);

  if (lockedToReact) {
    if (options.motive === 'follow_up') {
      return {
        tier: 'silent',
        reasons: [...reasons, 'follow_up_deferred_hot_chat'],
      };
    }
    if (react) {
      return { tier: 'react', reasons: [...reasons, 'hot_chat_react_only'], reaction: react };
    }
    return { tier: 'silent', reasons: [...reasons, 'hot_chat_react_unavailable'] };
  }

  const meme = findMeme(options);
  if (meme) {
    return { tier: 'meme', reasons: [...reasons, 'meme_match'], meme };
  }

  const informative = options.motive === 'follow_up'
    || options.motive === 'unanswered_question';
  if (!informative && options.signalScore < 0.6 && react) {
    return { tier: 'react', reasons: [...reasons, 'light_signal_react'], reaction: react };
  }
  if (informative) {
    return { tier: 'full_text', reasons: [...reasons, 'full_text_followup'] };
  }
  return { tier: 'short_text', reasons: [...reasons, 'short_text_chime'] };
}

export async function sendProactiveReaction(input: {
  platform: Pick<PlatformManager, 'callRawAction'>;
  reaction: ProactiveReactionTarget;
  signal?: AbortSignal;
}): Promise<boolean> {
  try {
    await input.platform.callRawAction(
      input.reaction.adapterId,
      'set_msg_emoji_like',
      {
        message_id: input.reaction.messageId,
        emoji_id: input.reaction.emojiId,
        set: true,
      },
      { timeoutMs: 5_000, ...(input.signal ? { signal: input.signal } : {}) },
    );
    return true;
  } catch {
    return false;
  }
}
