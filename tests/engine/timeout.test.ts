import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDeadline, createIdleWatchdog, raceWithSignal, timeoutOf, TimeoutReason } from '../../src/engine/timeout.ts';

afterEach(() => vi.useRealTimers());
const pending = (): Promise<never> => new Promise(() => {});

describe('stage timeout primitives', () => {
  it('attributes only the matching stage, and unreferences its timer', async () => {
    vi.useFakeTimers();
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const deadline = createDeadline(undefined, 20, 'LLM_CALL');
    expect(timers.mock.results[0]?.value.hasRef()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(20);
    expect(timeoutOf(deadline.signal, 'LLM_CALL')).toMatchObject({ code: 'LLM_CALL', timeoutMs: 20 });
    expect(timeoutOf(deadline.signal, 'TOOL_EXECUTE')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    deadline.dispose();
    deadline.dispose();
  });

  it('preserves external cancellation and removes the local deadline', async () => {
    vi.useFakeTimers();
    const upstream = new AbortController();
    const deadline = createDeadline(upstream.signal, 20, 'LLM_CALL');
    const reason = new Error('user stop');
    upstream.abort(reason);
    expect(deadline.signal.reason).toBe(reason);
    expect(timeoutOf(deadline.signal, 'LLM_CALL')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(50);
    expect(deadline.signal.reason).toBe(reason);
  });

  it('does not start a timer for pre-cancelled signals or disabled deadlines', async () => {
    vi.useFakeTimers();
    const reason = new Error('already stopped');
    const upstream = AbortSignal.abort(reason);
    const deadline = createDeadline(upstream, 20, 'LLM_CALL');
    const idle = createIdleWatchdog(upstream, 20, 'LLM_STREAM_IDLE');
    await expect(idle.raceNext(pending())).rejects.toBe(reason);
    expect(deadline.signal.reason).toBe(reason);
    const disabled = createDeadline(undefined, 0, 'DISABLED');
    expect(vi.getTimerCount()).toBe(0);
    idle.dispose();
    disabled.dispose();
  });

  it('times only outstanding reads and resets their idle interval on pulse', async () => {
    vi.useFakeTimers();
    const idle = createIdleWatchdog(undefined, 60, 'LLM_STREAM_IDLE');
    await vi.advanceTimersByTimeAsync(100);
    expect(idle.signal.aborted).toBe(false);
    let resolve!: (value: string) => void;
    const next = idle.raceNext(new Promise<string>((done) => { resolve = done; }));
    await vi.advanceTimersByTimeAsync(50);
    idle.pulse();
    await vi.advanceTimersByTimeAsync(50);
    expect(idle.signal.aborted).toBe(false);
    resolve('frame');
    await expect(next).resolves.toBe('frame');
    expect(vi.getTimerCount()).toBe(0);
    idle.pulse();
    await vi.advanceTimersByTimeAsync(100);
    expect(idle.signal.aborted).toBe(false);
    const timedOut = expect(idle.raceNext(pending())).rejects.toBeInstanceOf(TimeoutReason);
    await vi.advanceTimersByTimeAsync(60);
    await timedOut;
    expect(timeoutOf(idle.signal, 'LLM_STREAM_IDLE')).toBeDefined();
    idle.dispose();
  });

  it('cleans up failed reads and external abort listeners', async () => {
    vi.useFakeTimers();
    const upstream = new AbortController();
    const idle = createIdleWatchdog(upstream.signal, 50, 'LLM_STREAM_IDLE');
    const remove = vi.spyOn(idle.signal, 'removeEventListener');
    await expect(idle.raceNext(Promise.reject(new Error('read failed')))).rejects.toThrow('read failed');
    expect(vi.getTimerCount()).toBe(0);
    const reason = new Error('cancel read');
    const aborted = expect(idle.raceNext(pending())).rejects.toBe(reason);
    upstream.abort(reason);
    await aborted;
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
    expect(timeoutOf(idle.signal, 'LLM_STREAM_IDLE')).toBeUndefined();
    idle.dispose();
  });

  it('does not leak listeners after success or let late rejection escape', async () => {
    const upstream = new AbortController();
    const remove = vi.spyOn(upstream.signal, 'removeEventListener');
    await expect(raceWithSignal(Promise.resolve(1), upstream.signal)).resolves.toBe(1);
    let reject!: (error: Error) => void;
    const raced = raceWithSignal(new Promise<never>((_resolve, fail) => { reject = fail; }), upstream.signal);
    const reason = new Error('cancel');
    upstream.abort(reason);
    await expect(raced).rejects.toBe(reason);
    reject(new Error('late failure'));
    await Promise.resolve();
    expect(remove).toHaveBeenCalledTimes(2);
  });
});
