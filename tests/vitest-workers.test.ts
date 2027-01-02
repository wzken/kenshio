import { availableParallelism } from 'node:os';
import { describe, expect, it } from 'vitest';
import config, { testWorkerLimit } from '../vitest.config.ts';

describe('Vitest worker budget', () => {
  it('leaves room for coordination without forcing serial CI on small hosts', () => {
    const cores = [1, 2, 3, 4, 5, 6, 128];
    for (const CI of [undefined, '', '0', 'false']) {
      expect(cores.map(n => testWorkerLimit(n, { CI }))).toEqual([1, 2, 2, 3, 4, 4, 4]);
    }
    for (const CI of ['true', '1']) {
      expect(cores.map(n => testWorkerLimit(n, { CI }))).toEqual([2, 2, 2, 3, 4, 4, 4]);
    }
  });

  it('respects native forks precedence and explicit single-worker diagnosis', () => {
    expect(testWorkerLimit(16, { CI: 'true', KENSHIO_TEST_WORKERS: '1' })).toBe(1);
    expect(testWorkerLimit(2, { KENSHIO_TEST_WORKERS: '6' })).toBe(6);
    expect(testWorkerLimit(16, { VITEST_MAX_FORKS: '2', KENSHIO_TEST_WORKERS: '3' })).toBe(2);
    expect(testWorkerLimit(2, { VITEST_MAX_FORKS: '', KENSHIO_TEST_WORKERS: '16' })).toBe(16);
    for (const key of ['VITEST_MAX_FORKS', 'KENSHIO_TEST_WORKERS']) {
      for (const value of ['0', '-1', '2.5', '3x', '17', '1000000']) {
        expect(() => testWorkerLimit(8, { [key]: value })).toThrow(key);
      }
    }
  });

  it('applies the policy without relaxing existing timeouts or requiring parallel execution', () => {
    expect(config.test).toMatchObject({
      maxWorkers: testWorkerLimit(availableParallelism(), process.env), minWorkers: 1,
      testTimeout: 15_000, hookTimeout: 15_000,
    });
  });
});
