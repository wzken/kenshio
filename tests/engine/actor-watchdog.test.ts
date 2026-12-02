import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActorJob, ScopeKey } from '../../src/contracts.ts';
import { createActorScheduler } from '../../src/engine/actor.ts';

const SCOPE = 'qq:group:100' as ScopeKey;
function job(id: string, scopeKey: ScopeKey = SCOPE): ActorJob {
  return {
    id, scopeKey, actorUid: id,
    impulse: { id, kind: 'message', scopeKey, chatType: 'group', network: 'qq', text: id, receivedAt: 0 },
  };
}
afterEach(() => vi.useRealTimers());

describe('Actor watchdog and cooperative stop', () => {
  it('aborts on deadline, gives 5s grace, and retains the slot until the old runner exits', async () => {
    vi.useFakeTimers();
    const scheduler = createActorScheduler({ timeoutMs: 40, debounceMs: 0 });
    let release!: () => void;
    let signal!: AbortSignal;
    const nextRun = vi.fn(async () => {});
    const first = scheduler.submit(job('slow'), (context) => {
      signal = context.signal;
      return new Promise<void>((resolve) => { release = resolve; });
    });
    const firstSettled = vi.fn();
    void first.then(firstSettled);
    const next = scheduler.submit(job('next'), nextRun);
    await vi.advanceTimersByTimeAsync(40);
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toMatchObject({ code: 'ACTOR_WATCHDOG', timeoutMs: 40 });
    await vi.advanceTimersByTimeAsync(4999);
    expect(firstSettled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await first).toMatchObject({ status: 'aborted', error: 'watchdog_timeout:40ms' });
    expect(nextRun).not.toHaveBeenCalled();
    expect(scheduler.pending(SCOPE)).toBe(1);
    expect(scheduler.running(SCOPE)).toBeTruthy();
    release();
    expect((await next).status).toBe('completed');
    await scheduler.flush();
    expect(nextRun).toHaveBeenCalledTimes(1);
    expect(scheduler.running(SCOPE)).toBeUndefined();
  });

  it('/stop reports the true elapsed time and retains isolation after grace expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const scheduler = createActorScheduler({ timeoutMs: 10_000, debounceMs: 0 });
    let release!: () => void;
    const first = scheduler.submit(job('stopped'), () => new Promise<void>((resolve) => { release = resolve; }));
    await vi.advanceTimersByTimeAsync(200);
    expect(scheduler.stop(SCOPE)).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await first).toMatchObject({ status: 'aborted', error: 'stopped', startedAt: 1000, finishedAt: 6200 });
    const nextRun = vi.fn(async () => {});
    const next = scheduler.submit(job('next'), nextRun);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(nextRun).not.toHaveBeenCalled();
    release();
    expect((await next).status).toBe('completed');
    await scheduler.flush();
  });

  it('settles thrown errors and continues the queue', async () => {
    const scheduler = createActorScheduler({ timeoutMs: 1000, debounceMs: 0 });
    const failed = await scheduler.submit(job('boom'), async () => { throw new Error('exploded'); });
    expect(failed).toMatchObject({ status: 'failed', error: 'exploded' });
    expect((await scheduler.submit(job('ok'), async () => {})).status).toBe('completed');
    await scheduler.flush();
  });

  it('does not block independent scopes and clears deadline handles after success', async () => {
    vi.useFakeTimers();
    const scheduler = createActorScheduler({ timeoutMs: 40, debounceMs: 0 });
    let release!: () => void;
    const hung = scheduler.submit(job('hung'), () => new Promise<void>((resolve) => { release = resolve; }));
    const other = scheduler.submit(job('other', 'web:private:u9' as ScopeKey), async () => {});
    expect((await other).status).toBe('completed');
    await vi.advanceTimersByTimeAsync(5040);
    expect((await hung).status).toBe('aborted');
    release();
    await scheduler.flush();
    expect(vi.getTimerCount()).toBe(0);
  });
});
