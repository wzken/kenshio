#!/usr/bin/env node
/**
 * 零依赖"测试覆盖门禁"。
 *
 * 为什么不直接上 `@vitest/coverage-v8`：本项目依赖变更必须随镜像发布（A/B 更新只搬运
 * `src/` 与 `public/`），为了一个度量工具改依赖链不划算。这里用**结构覆盖**替代行覆盖：
 * 每个核心模块必须至少被一个测试文件引用（`import` 或路径字符串），否则报错。
 *
 * 用法：
 *   node scripts/check-test-coverage.mjs            # 检查并输出报告
 *   node scripts/check-test-coverage.mjs --strict   # 有缺失时退出码 1（CI 用）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTS_DIR = path.join(ROOT, 'tests');
const STRICT = process.argv.includes('--strict');

/** 明确允许"无直接测试"的模块：类型/barrel/纯常量，或有其他更合适的方式验证。 */
const ALLOW_NO_TEST = new Set([
  'src/plugins.ts', // barrel（只做 re-export）
  'src/contracts.ts', // 纯类型 + 常量声明，被所有测试间接引用
  'src/plugin-kit.ts', // 由 tests/plugin-kit.test.ts 覆盖（保留在此便于阅读历史）
]);

function listTs(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      listTs(full, out);
    } else if (entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

function collectTargets() {
  const targets = [];
  // 核心插件：src/plugins/<name>.ts（barrel）与其子目录实现
  for (const file of listTs(path.join(ROOT, 'src', 'plugins'))) targets.push(file);
  // v2 核心目录（M6 CLEAN-03）：src/ledger src/engine src/runtime src/studio src/eval
  for (const dir of ['host', 'ledger', 'engine', 'runtime', 'studio', 'eval']) {
    for (const file of listTs(path.join(ROOT, 'src', dir))) targets.push(file);
  }
  // 内核入口与基础模块
  for (const name of ['kernel.ts', 'plugin-kit.ts', 'contracts.ts']) {
    const full = path.join(ROOT, 'src', name);
    if (fs.existsSync(full)) targets.push(full);
  }
  return targets.map((full) => path.relative(ROOT, full).split(path.sep).join('/'));
}

function listTestSources() {
  return listTs(TESTS_DIR).map((full) => fs.readFileSync(full, 'utf8'));
}

const testSources = listTestSources();
const targets = collectTargets();

/**
 * 覆盖判定（桶形）：核心插件是 barrel + 子目录，测试几乎都从 barrel 导入
 * （`../src/plugins/pipeline.ts`）。因此只要测试引用了 barrel，就认为该插件目录下的
 * 子模块"被覆盖"——这是合理的：barrel 导出的行为由同一批测试驱动。
 */
function isCovered(rel) {
  const withoutExt = rel.replace(/\.ts$/, '');
  const needles = [rel, withoutExt];
  // 目录形态：src/plugins/<name>/foo.ts → 追加 barrel 形态
  const dirMatch = /^src\/plugins\/([^/]+)\//.exec(rel);
  if (dirMatch) {
    needles.push(`src/plugins/${dirMatch[1]}.ts`, `src/plugins/${dirMatch[1]}`);
  }
  return testSources.some((src) => needles.some((needle) => src.includes(needle)));
}

const missing = [];
for (const rel of targets) {
  if (ALLOW_NO_TEST.has(rel)) continue;
  if (!isCovered(rel)) missing.push(rel);
}

const total = targets.filter((rel) => !ALLOW_NO_TEST.has(rel)).length;
const covered = total - missing.length;
console.log(`[coverage-gate] 核心模块结构覆盖：${covered}/${total}`);
if (missing.length > 0) {
  console.log('[coverage-gate] 缺少测试引用的模块：');
  for (const rel of missing) console.log(`  - ${rel}`);
  if (STRICT) process.exit(1);
} else {
  console.log('[coverage-gate] 全部核心模块都有测试引用 ✅');
}
