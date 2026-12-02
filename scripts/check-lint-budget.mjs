#!/usr/bin/env node
/**
 * ESLint 预算门禁（ratchet）。
 *
 * 为什么不是"一次性清零"：项目里有 100+ 处 `any`，其中相当一部分是**模板允许**的写法
 * （插件四段式的 `config: Record<string, any>`、JSON-RPC 返回）。一次性全改风险大于收益，
 * 所以改成"锁死当前水位、只许下降"：
 *
 *   node scripts/check-lint-budget.mjs            # 超基线即失败（CI/check 用）
 *   node scripts/check-lint-budget.mjs --update   # 清理完一批后下调基线
 *
 * 基线文件：scripts/lint-baseline.json（按规则计数，人可读、diff 友好）。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE = path.join(ROOT, 'scripts', 'lint-baseline.json');
const ESLINT_CLI = path.join(ROOT, 'node_modules', 'eslint', 'bin', 'eslint.js');
const update = process.argv.includes('--update');

function runLint() {
  try {
    return execFileSync(
      process.execPath,
      [ESLINT_CLI, 'src', 'plugins', 'tests', '-f', 'json', '--cache', '--cache-location', 'data/cache/eslint-budget'],
      { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (err) {
    // eslint 有报错时 exit code=1，但 stdout 仍是完整 JSON
    if (typeof err.stdout === 'string' && err.stdout.trim().startsWith('[')) return err.stdout;
    throw err;
  }
}

const raw = runLint();
const results = JSON.parse(raw);
const counts = {};
for (const file of results) {
  for (const message of file.messages) {
    const rule = message.ruleId ?? 'parse-error';
    counts[rule] = (counts[rule] ?? 0) + 1;
  }
}

const previous = fs.existsSync(BASELINE) ? JSON.parse(fs.readFileSync(BASELINE, 'utf8')) : { counts: {} };
const total = Object.values(counts).reduce((a, b) => a + b, 0);

if (update) {
  fs.writeFileSync(BASELINE, `${JSON.stringify({ updatedAt: new Date().toISOString(), counts }, null, 2)}\n`, 'utf8');
  console.log(`[lint-budget] 基线已更新：${total} 个问题`);
  process.exit(0);
}

const regressions = [];
for (const [rule, count] of Object.entries(counts)) {
  const allowed = previous.counts[rule] ?? 0;
  if (count > allowed) regressions.push(`${rule}: ${count} > 基线 ${allowed}`);
}
for (const [rule, allowed] of Object.entries(previous.counts)) {
  if (!(rule in counts)) console.log(`[lint-budget] ${rule} 已清零，可以 --update 下调基线`);
}
if (regressions.length > 0) {
  console.error('[lint-budget] ESLint 问题超出基线（不要新增，改完请下调基线）：');
  for (const line of regressions) console.error('  - ' + line);
  process.exit(1);
}
console.log(`[lint-budget] 通过：${total} 个问题 ≤ 基线上限`);
