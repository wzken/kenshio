#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const steps = [
  ['Typecheck backend', ['node_modules/typescript/bin/tsc', '--noEmit']],
  ['Typecheck WebUI', ['node_modules/typescript/bin/tsc', '-p', 'web/tsconfig.json']],
  ['Typecheck docs site', ['node_modules/typescript/bin/tsc', '-p', 'docs-site/tsconfig.json']],
  ['Unit and security tests', [
    'node_modules/vitest/vitest.mjs', 'run', '--reporter=default', '--reporter=json',
    '--outputFile.json=data/cache/vitest-report.json',
  ]],
  ['Feature manifest gate', ['scripts/check-feature-manifest.mjs', '--all', '--vitest-report=data/cache/vitest-report.json']],
  ['Eval baseline gate', ['scripts/eval-run.mjs']],
  ['Test coverage gate', ['scripts/check-test-coverage.mjs', '--strict']],
  ['Lint budget gate', ['scripts/check-lint-budget.mjs']],
  ['Plugin contract doc gate', ['scripts/gen-plugin-contract.mjs', '--check']],
  ['API wiring gate', ['scripts/check-api-wiring.mjs']],
  ['Dead wiring gate', ['scripts/check-dead-wiring.mjs']],
  ['Build WebUI', ['node_modules/vite/bin/vite.js', 'build', '--config', 'web/vite.config.ts']],
];

mkdirSync(path.join(ROOT, 'data/cache'), { recursive: true });
const startedAt = performance.now();
for (const [name, args] of steps) {
  console.log(`\n[check] >>> ${name}`);
  const stepStartedAt = performance.now();
  const result = spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
  const duration = ((performance.now() - stepStartedAt) / 1000).toFixed(1);
  if (result.error || result.status !== 0) {
    const reason = result.error?.message ?? result.signal ?? `exit ${result.status}`;
    console.error(`[check] FAILED ${name} (${duration}s, ${reason})`);
    process.exitCode = result.status ?? 1;
    break;
  }
  console.log(`[check] PASS ${name} (${duration}s)`);
}
if (!process.exitCode) {
  console.log(`\n[check] All ${steps.length} steps passed (${((performance.now() - startedAt) / 1000).toFixed(1)}s)`);
}
