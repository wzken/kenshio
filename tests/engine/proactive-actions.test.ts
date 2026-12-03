import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  MediaAsset,
  MediaVault,
  PlatformManager,
  ProactiveConfig,
  ScopeKey,
} from '../../src/contracts.ts';
import { normalizeProactiveConfig } from '../../src/contracts.ts';
import {
  createProactiveActionPlan,
  sendProactiveReaction,
} from '../../src/engine/proactive/actions.ts';
import type { ProactiveRhythmReport } from '../../src/engine/proactive/rhythm.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const SCOPE = 'qq:group:100' as ScopeKey;

function config(overrides: Record<string, unknown> = {}): ProactiveConfig {
  return normalizeProactiveConfig({
    enabled: true,
    allowedScopes: [SCOPE],
    minScore: 0,
    ...overrides,
  });
}

function viewer() {
  return {
    scopeKey: SCOPE,
    network: 'qq',
    chatType: 'group' as const,
    now: NOW,
  };
}

function rhythm(overrides: Partial<ProactiveRhythmReport> = {}): ProactiveRhythmReport {
  return {
    state: 'open',
    msgsPerMin: 1,
    pauseSec: 120,
    boost: 0,
    reasons: [],
    ...overrides,
  };
}

function reactionPlatform(supported = true): Pick<PlatformManager, 'listAdapters'> & {
  callRawAction: ReturnType<typeof vi.fn>;
} {
  return {
    listAdapters: () => [{
      id: 'onebot',
      capabilities: {
        actions: supported ? ['set_msg_emoji_like'] : [],
      },
    }],
    callRawAction: vi.fn(async () => ({ ok: true })),
  } as unknown as Pick<PlatformManager, 'listAdapters'> & {
    callRawAction: ReturnType<typeof vi.fn>;
  };
}

const memeAsset: MediaAsset = {
  sha256: 'a'.repeat(64),
  ext: 'png',
  mime: 'image/png',
  kind: 'image',
  bytes: 128,
  role: 'meme',
  scopeKey: SCOPE,
  visibility: 'group_shared',
  reviewStatus: 'approved',
  moodTags: ['开心'],
  memeConfidence: 0.9,
  createdAt: NOW - 60_000,
};

describe('proactive actions L0–L4 动作阶梯', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup() {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    seedAtom(db, {
      id: 'human-react-target',
      scopeKey: SCOPE,
      authorId: 'u1',
      adapterId: 'onebot',
      messageId: 'm-1',
      content: '这个表情好可爱',
      createdAt: NOW - 30_000,
    });
    return { db, privacy: createPrivacyWall(db) };
  }

  it('reaction targets follow the selected brain and shared targets exclude isolated messages', () => {
    const { db, privacy } = setup();
    seedAtom(db, { id: 'a-target', personaId: 'a', scopeKey: SCOPE, authorId: 'u1', adapterId: 'onebot', messageId: 'a-message', createdAt: NOW - 1000 });
    const base = {
      db, privacy, config: config({ actions: { allowReact: true, reactCooldownMinutes: 0 } }),
      scopeKey: SCOPE, viewer: viewer(), now: NOW, motive: 'interest' as const,
      signalScore: 0.3, rhythm: rhythm(), platform: reactionPlatform(),
    };
    expect(createProactiveActionPlan(base).reaction?.messageId).toBe('m-1');
    expect(createProactiveActionPlan({ ...base, personaContext: { personaId: 'a', memoryMode: 'persona' } }).reaction?.messageId).toBe('a-message');
    expect(createProactiveActionPlan({ ...base, personaContext: { personaId: 'b', memoryMode: 'persona' } }).reaction).toBeUndefined();
  });

  it('L1 react 只在适配器支持、存在消息 id、配额/冷却允许时产生', async () => {
    const { db, privacy } = setup();
    const platform = reactionPlatform();
    const plan = createProactiveActionPlan({
      db,
      privacy,
      config: config({ actions: { allowReact: true, reactDailyQuota: 2, reactCooldownMinutes: 0 } }),
      scopeKey: SCOPE,
      viewer: viewer(),
      now: NOW,
      motive: 'interest',
      signalScore: 0.3,
      rhythm: rhythm(),
      platform,
    });
    expect(plan).toMatchObject({
      tier: 'react',
      reaction: {
        adapterId: 'onebot',
        messageId: 'm-1',
      },
    });
    expect(await sendProactiveReaction({
      platform: platform as unknown as Pick<PlatformManager, 'callRawAction'>,
      reaction: plan.reaction!,
    })).toBe(true);
    expect(platform.callRawAction).toHaveBeenCalledWith(
      'onebot',
      'set_msg_emoji_like',
      expect.objectContaining({ message_id: 'm-1' }),
      { timeoutMs: 5_000 },
    );
  });

  it('react 配额/冷却独立；不支持适配器时静默降级为文字而非刷表情', () => {
    const { db, privacy } = setup();
    db.prepare(
      `INSERT INTO proactive_feedback
         (impulse_id, scope_key, status, action_tier, value_multiplier, delivered_at)
       VALUES ('react-used', ?, 'sent', 'react', 1, ?)`,
    ).run(SCOPE, NOW - 60_000);
    const quotaBlocked = createProactiveActionPlan({
      db,
      privacy,
      config: config({ actions: { allowReact: true, reactDailyQuota: 1 } }),
      scopeKey: SCOPE,
      viewer: viewer(),
      now: NOW,
      motive: 'interest',
      signalScore: 0.3,
      rhythm: rhythm(),
      platform: reactionPlatform(),
    });
    expect(quotaBlocked.tier).toBe('short_text');

    const unsupported = createProactiveActionPlan({
      db,
      privacy,
      config: config({ actions: { allowReact: true, reactDailyQuota: 5 } }),
      scopeKey: SCOPE,
      viewer: viewer(),
      now: NOW,
      motive: 'interest',
      signalScore: 0.3,
      rhythm: rhythm(),
      platform: reactionPlatform(false),
    });
    expect(unsupported.tier).toBe('short_text');
  });

  it('热聊 react_only 锁死层级：follow_up 顺延，其它信号最多 react', () => {
    const { db, privacy } = setup();
    const hot = rhythm({ state: 'busy', maxActionTier: 'react' });
    const follow = createProactiveActionPlan({
      db,
      privacy,
      config: config({ actions: { allowReact: true, reactCooldownMinutes: 0 } }),
      scopeKey: SCOPE,
      viewer: viewer(),
      now: NOW,
      motive: 'follow_up',
      signalScore: 0.5,
      rhythm: hot,
      platform: reactionPlatform(),
    });
    expect(follow.tier).toBe('silent');

    const interest = createProactiveActionPlan({
      db,
      privacy,
      config: config({ actions: { allowReact: true, reactCooldownMinutes: 0 } }),
      scopeKey: SCOPE,
      viewer: viewer(),
      now: NOW,
      motive: 'interest',
      signalScore: 0.5,
      rhythm: hot,
      platform: reactionPlatform(),
    });
    expect(interest.tier).toBe('react');
  });

  it('L2 meme 只给 interest/icebreak，并采用已审核可见表情包', () => {
    const { db, privacy } = setup();
    const searchMemes = vi.fn(() => [memeAsset]);
    const media = { searchMemes } as unknown as Pick<MediaVault, 'searchMemes'>;
    const plan = createProactiveActionPlan({
      db,
      privacy,
      config: config({ actions: { allowMeme: true, memeMinConfidence: 0.5 } }),
      scopeKey: SCOPE,
      viewer: viewer(),
      now: NOW,
      motive: 'interest',
      signalScore: 0.4,
      signalHint: '聊到开心的事',
      rhythm: rhythm(),
      media,
    });
    expect(plan).toMatchObject({ tier: 'meme', meme: memeAsset });
    expect(searchMemes).toHaveBeenCalledWith(expect.objectContaining({
      scopeKey: SCOPE,
      minScore: 0.5,
      text: '聊到开心的事',
    }));

    const informative = createProactiveActionPlan({
      db,
      privacy,
      config: config({ actions: { allowMeme: true } }),
      scopeKey: SCOPE,
      viewer: viewer(),
      now: NOW,
      motive: 'unanswered_question',
      signalScore: 0.6,
      rhythm: rhythm(),
      media,
    });
    expect(informative.tier).toBe('full_text');

    const memory = createProactiveActionPlan({
      db,
      privacy,
      config: config({ actions: { allowMeme: true } }),
      scopeKey: SCOPE,
      viewer: viewer(),
      now: NOW,
      motive: 'memory_surprise',
      signalScore: 0.4,
      rhythm: rhythm(),
      media,
    });
    expect(memory.tier).toBe('short_text');
  });
});
