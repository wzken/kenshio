import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

export function testWorkerLimit(parallelism: number, env: NodeJS.ProcessEnv): number {
  // In Vitest 3 the forks pool reads VITEST_MAX_FORKS before maxWorkers.
  const key = env.VITEST_MAX_FORKS ? 'VITEST_MAX_FORKS' : 'KENSHIO_TEST_WORKERS';
  const override = env[key];
  if (override) {
    if (!/^(?:[1-9]|1[0-6])$/.test(override)) throw new Error(`${key} must be an integer from 1 to 16`);
    return Number(override);
  }
  // Reserve a slot for the coordinator where possible. Avoid serializing the
  // entire CI matrix on small runners; the job also builds and checks types.
  const ci = env.CI && !/^(false|0)$/i.test(env.CI);
  const slots = parallelism > 2 ? parallelism - 1 : parallelism;
  return Math.max(ci ? 2 : 1, Math.min(4, slots));
}

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Large Windows hosts can lose a fork's IPC channel at the default parallelism.
    minWorkers: 1,
    maxWorkers: testWorkerLimit(availableParallelism(), process.env),
    // CI runners and containerized filesystems can be noticeably slower than a
    // local dev box; individual integration tests still assert their own logic.
    testTimeout: 15_000,
    hookTimeout: 15_000,
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'json-summary'],
      reportsDirectory: 'data/cache/coverage',
      // 只统计内核与业务插件源码；barrel/类型声明不参与
      include: ['src/**/*.ts', 'plugins/**/*.ts'],
      exclude: ['src/plugins.ts', 'src/contracts.ts', '**/*.d.ts', 'plugins/.copy-*/**'],
    },
  },
});
