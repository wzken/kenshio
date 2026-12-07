import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Large Windows hosts can lose a fork's IPC channel at the default parallelism.
    minWorkers: 1,
    maxWorkers: 4,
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
