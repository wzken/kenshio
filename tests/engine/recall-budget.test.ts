import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRecallBudgetRunner } from '../../src/engine/recall-budget.ts';
import { groupEvent } from './live-harness.ts';

describe('request-local memory tool budget', () => {
  afterEach(() => vi.useRealTimers());

  it('shares four calls across tools and resets on a new turn', async () => {
    const run = createRecallBudgetRunner();
    const event = groupEvent();
    const signal = new AbortController().signal;
    const recall = vi.fn(async () => 'recall');
    const evidence = vi.fn(async () => 'evidence');
    for (let i = 0; i < 2; i++) {
      expect(await run(event, signal, recall)).toBe('recall');
      expect(await run(event, signal, evidence)).toBe('evidence');
    }
    expect(await run(event, signal, recall)).toContain('预算已耗尽');
    expect(recall).toHaveBeenCalledTimes(2);
    expect(await run(groupEvent(), signal, recall)).toBe('recall');
  });

  it('bounds cumulative output and refuses another expensive read', async () => {
    const run = createRecallBudgetRunner();
    const event = groupEvent();
    const signal = new AbortController().signal;
    const read = vi.fn(async () => 'x'.repeat(5000));
    expect(await run(event, signal, read)).toHaveLength(5000);
    expect(await run(event, signal, read)).toHaveLength(3000);
    expect(await run(event, signal, read)).toContain('预算已耗尽');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('counts elapsed execution time and interrupts a non-cooperative read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const run = createRecallBudgetRunner();
    const event = groupEvent();
    const signal = new AbortController().signal;
    const first = run(event, signal, () => new Promise<string>((resolve) => setTimeout(() => resolve('ok'), 10_000)));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await first).toBe('ok');
    let readSignal: AbortSignal | undefined;
    const second = run(event, signal, (active) => {
      readSignal = active;
      return new Promise<string>(() => {});
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await second).toContain('预算已耗尽');
    expect(readSignal?.aborted).toBe(true);
    expect(await run(event, signal, async () => 'later')).toContain('预算已耗尽');
  });

  it('propagates turn cancellation and rejects concurrent calls', async () => {
    const run = createRecallBudgetRunner();
    const event = groupEvent();
    const controller = new AbortController();
    const pending = run(event, controller.signal, () => new Promise<string>(() => {}));
    expect(await run(event, controller.signal, async () => 'unexpected')).toContain('预算已耗尽');
    controller.abort(new Error('turn cancelled'));
    await expect(pending).rejects.toThrow('turn cancelled');
  });
});
