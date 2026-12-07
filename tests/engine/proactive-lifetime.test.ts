import { describe, expect, it, vi } from 'vitest';
import { normalizeProactiveConfig } from '../../src/contracts.ts';
import { createActorScheduler, DEFAULT_STOP_GRACE_MS } from '../../src/engine/actor.ts';
import { createProactiveScheduler } from '../../src/engine/proactive/scheduler.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';

const SCOPE = 'qq:group:100';
const NOW = Date.UTC(2026, 0, 1, 12);

function config(overrides: Record<string, unknown> = {}) {
  return normalizeProactiveConfig({
    enabled: true, allowedScopes: [SCOPE], minScore: 0, cooldownMinutes: 0,
    followUp: { enabled: true, minSilenceMinutes: 0 }, ...overrides,
  });
}

describe('proactive runtime shutdown', () => {
  it('cancels pending planning without claiming a directive', async () => {
    const db = openLedgerDb();
    const actor = createActorScheduler();
    const controller = new AbortController();
    const judgeStarted = Promise.withResolvers<AbortSignal | undefined>();
    const judgeResult = Promise.withResolvers<Record<string, never>>();
    try {
      const scheduler = createProactiveScheduler({
        db, actor, now: () => NOW, signal: controller.signal, config: config({ judge: { enabled: true } }),
        llm: {
          judge: ({ signal }) => { judgeStarted.resolve(signal); return judgeResult.promise; },
          embed: async () => { throw new Error('unexpected embedding request'); },
          embedProfile: () => undefined,
        },
      });
      const id = scheduler.scheduleFollowup({ scopeKey: SCOPE, visibility: 'group_shared', dueAt: NOW, reason: 'reminder' });
      const tick = scheduler.tick();
      const calledWith = await judgeStarted.promise;
      controller.abort(new Error('runtime stopped'));
      await expect(tick).rejects.toThrow('runtime stopped');
      expect(calledWith?.aborted).toBe(true);
      const bytes = db.serialize();
      judgeResult.resolve({});
      await Promise.resolve();
      expect(db.serialize()).toEqual(bytes);
      expect(db.prepare("SELECT json_extract(directive_json, '$.status') FROM atoms WHERE id = ?").pluck().get(id)).toBe('pending');
    } finally {
      judgeResult.resolve({});
      await actor.shutdown();
      db.close();
    }
  });

  it.each([true, false])('settles a running proactive delivery (receipt within grace: %s)', async (inGrace) => {
    const db = openLedgerDb();
    const actor = createActorScheduler();
    const controller = new AbortController();
    const dispatched = Promise.withResolvers<void>();
    const received = Promise.withResolvers<void>();
    vi.useFakeTimers();
    try {
      const scheduler = createProactiveScheduler({
        db, actor, now: () => NOW, signal: controller.signal, config: config(),
        generateReply: () => ({ text: 'reminder' }),
        effects: { async dispatch(effects) {
          dispatched.resolve();
          await received.promise;
          return effects.map((effect) => ({ effect, ok: false, atomIds: [], error: 'effect_delivery_unknown' }));
        } },
      });
      const id = scheduler.scheduleFollowup({ scopeKey: SCOPE, visibility: 'group_shared', dueAt: NOW, reason: 'reminder' });
      const tick = scheduler.tick().catch(() => undefined);
      await dispatched.promise;
      controller.abort(new Error('runtime stopped'));
      const stopped = actor.shutdown();
      if (inGrace) received.resolve();
      else await vi.advanceTimersByTimeAsync(DEFAULT_STOP_GRACE_MS);
      await Promise.all([stopped, tick]);
      expect(db.prepare("SELECT json_extract(directive_json, '$.status') FROM atoms WHERE id = ?").pluck().get(id))
        .toBe(inGrace ? 'acked' : 'pending');
      const bytes = db.serialize();
      received.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(db.serialize()).toEqual(bytes);
    } finally {
      received.resolve();
      await actor.shutdown();
      vi.useRealTimers();
      db.close();
    }
  });
});
