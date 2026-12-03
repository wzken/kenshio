import { afterEach, describe, expect, it } from 'vitest';
import type { ProactiveConfig, ScopeKey } from '../../src/contracts.ts';
import { normalizeProactiveConfig } from '../../src/contracts.ts';
import { evaluateProactiveRhythm } from '../../src/engine/proactive/rhythm.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const SCOPE = 'qq:group:100' as ScopeKey;
const PRIVATE = 'qq:private:u1' as ScopeKey;

function config(rhythm: Record<string, unknown>): ProactiveConfig {
  return normalizeProactiveConfig({
    enabled: true,
    allowedScopes: [SCOPE, PRIVATE],
    rhythm: { enabled: true, windowSec: 180, ...rhythm },
  });
}

function viewer(scopeKey: ScopeKey) {
  return {
    scopeKey,
    network: 'qq',
    chatType: scopeKey.includes(':group:') ? 'group' as const : 'private' as const,
    ...(scopeKey.includes(':private:') ? { uid: 'u1' } : {}),
    now: NOW,
  };
}

describe('proactive rhythm 群聊节拍门控', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup() {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    return { db, privacy: createPrivacyWall(db) };
  }

  it('counts rhythm messages inside one brain', () => {
    const { db, privacy } = setup();
    seedAtom(db, { id: 'shared', scopeKey: SCOPE, authorId: 'u', createdAt: NOW - 120_000 });
    seedAtom(db, { id: 'isolated', personaId: 'a', scopeKey: SCOPE, authorId: 'u', createdAt: NOW - 10_000 });
    const base = { db, privacy, config: config({ minPauseSec: 60 }), scopeKey: SCOPE, viewer: viewer(SCOPE), now: NOW };
    expect(evaluateProactiveRhythm(base)).toMatchObject({ state: 'breathing_gap', pauseSec: 120 });
    expect(evaluateProactiveRhythm({ ...base, personaContext: { personaId: 'a', memoryMode: 'persona' } }))
      .toMatchObject({ rejectedBy: 'rhythm_too_fresh', pauseSec: 10 });
  });

  it('热聊 busyAction=silent 直接拒绝', () => {
    const { db, privacy } = setup();
    for (let index = 0; index < 3; index += 1) {
      seedAtom(db, {
        id: `busy-${index}`,
        scopeKey: SCOPE,
        authorId: `u-${index}`,
        content: `消息 ${index}`,
        createdAt: NOW - 10_000,
      });
    }
    const report = evaluateProactiveRhythm({
      db,
      privacy,
      config: config({ windowSec: 60, busyMsgsPerMin: 3, busyAction: 'silent' }),
      scopeKey: SCOPE,
      viewer: viewer(SCOPE),
      now: NOW,
    });
    expect(report).toMatchObject({
      state: 'busy',
      rejectedBy: 'rhythm_busy',
      maxActionTier: 'silent',
    });
  });

  it('热聊 busyAction=react_only 锁死最高动作层级而不拒绝', () => {
    const { db, privacy } = setup();
    for (let index = 0; index < 3; index += 1) {
      seedAtom(db, {
        id: `hot-${index}`,
        scopeKey: SCOPE,
        authorId: `u-${index}`,
        content: `消息 ${index}`,
        createdAt: NOW - 5_000,
      });
    }
    const report = evaluateProactiveRhythm({
      db,
      privacy,
      config: config({ windowSec: 60, busyMsgsPerMin: 3, busyAction: 'react_only' }),
      scopeKey: SCOPE,
      viewer: viewer(SCOPE),
      now: NOW,
    });
    expect(report.state).toBe('busy');
    expect(report.rejectedBy).toBeUndefined();
    expect(report.maxActionTier).toBe('react');
  });

  it('刚发完消息时 too_fresh，机关枪式抢麦被拒绝', () => {
    const { db, privacy } = setup();
    seedAtom(db, {
      id: 'fresh',
      scopeKey: SCOPE,
      authorId: 'u1',
      content: '刚说完',
      createdAt: NOW - 10_000,
    });
    const report = evaluateProactiveRhythm({
      db,
      privacy,
      config: config({ windowSec: 60, busyMsgsPerMin: 60, minPauseSec: 60 }),
      scopeKey: SCOPE,
      viewer: viewer(SCOPE),
      now: NOW,
    });
    expect(report).toMatchObject({ state: 'open', rejectedBy: 'rhythm_too_fresh' });
  });

  it('自然换气窗加 0.1，长时间安静进入 quiet', () => {
    const { db, privacy } = setup();
    seedAtom(db, {
      id: 'breathing',
      scopeKey: SCOPE,
      authorId: 'u1',
      content: '上一句',
      createdAt: NOW - 120_000,
    });
    const breathing = evaluateProactiveRhythm({
      db,
      privacy,
      config: config({ windowSec: 180, minPauseSec: 60, maxPauseSec: 600 }),
      scopeKey: SCOPE,
      viewer: viewer(SCOPE),
      now: NOW,
    });
    expect(breathing).toMatchObject({ state: 'breathing_gap', boost: 0.1 });

    const quiet = evaluateProactiveRhythm({
      db,
      privacy,
      config: config({ windowSec: 30, minPauseSec: 0, maxPauseSec: 60 }),
      scopeKey: SCOPE,
      viewer: viewer(SCOPE),
      now: NOW + 20 * 60_000,
    });
    expect(quiet.state).toBe('quiet');
  });

  it('私聊与 rhythm 关闭均直接 open', () => {
    const { db, privacy } = setup();
    seedAtom(db, {
      id: 'private-message',
      scopeKey: PRIVATE,
      visibility: 'private',
      authorId: 'u1',
      content: '在吗',
      createdAt: NOW - 1_000,
    });
    const privateReport = evaluateProactiveRhythm({
      db,
      privacy,
      config: config({ windowSec: 30, minPauseSec: 3600 }),
      scopeKey: PRIVATE,
      viewer: viewer(PRIVATE),
      now: NOW,
    });
    expect(privateReport.state).toBe('open');

    const disabled = evaluateProactiveRhythm({
      db,
      privacy,
      config: normalizeProactiveConfig({ rhythm: { enabled: false } }),
      scopeKey: SCOPE,
      viewer: viewer(SCOPE),
      now: NOW,
    });
    expect(disabled.state).toBe('open');
  });
});
