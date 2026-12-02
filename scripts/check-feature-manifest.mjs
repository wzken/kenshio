#!/usr/bin/env node
/**
 * 功能账本门禁（specs/v2-manifest.json）。
 *
 * 为什么需要它：里程碑按「回合 A 契约 → 回合 B 红灯锁定 → 回合 C 填绿」推进，
 * 最容易发生的漂移是「验收项没有对应测试」「测试标题丢了功能 ID」「悄悄 it.skip」。
 * 本脚本把这三类问题变成可判定的门禁，零依赖、可离线运行。
 *
 * 用法：
 *   node scripts/check-feature-manifest.mjs                       # 检查全部条目（pending 也算失败）
 *   node scripts/check-feature-manifest.mjs --up-to=M1 --allow-pending
 *   node scripts/check-feature-manifest.mjs --up-to=M1 \
 *     --vitest-report=data/cache/vitest-report.json              # 逐条核对测试通过状态
 *
 * 规则：
 * - 每个功能条目必须有 id/milestone/domain/desc/ownerFile/testFile/status，且 id 全局唯一；
 * - status 只能是 pending | verified；
 * - 已检查的里程碑内，ownerFile 与 testFile 必须存在；
 * - testFile 中必须存在 `it('<ID>: ...')` / `test('<ID>: ...')` 精确标题；
 * - 测试文件禁止 skip / todo / only（红灯必须是「失败」而不是「跳过」）；
 * - `--allow-pending` 允许 pending 条目存在；否则未 verified 即失败；
 * - 提供 `--vitest-report` 时，verified 条目必须全部通过，且必须真正被收集到。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = path.join(ROOT, 'specs', 'v2-manifest.json');
const VALID_STATUS = new Set(['pending', 'verified']);
const ID_RE = /^[A-Z][A-Z0-9]*-\d{2}$/;

const argv = process.argv.slice(2);
const option = (name, fallback = undefined) => {
  const eq = argv.find((arg) => arg.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const index = argv.indexOf(`--${name}`);
  if (index >= 0 && argv[index + 1] && !argv[index + 1].startsWith('--')) return argv[index + 1];
  return fallback;
};

const upTo = option('up-to');
const allowPending = argv.includes('--allow-pending');
const vitestReportPath = option('vitest-report');

const errors = [];
const fail = (message) => errors.push(message);

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

if (!fs.existsSync(MANIFEST)) {
  console.error(`[feature-manifest] 缺少清单文件：${path.relative(ROOT, MANIFEST)}`);
  process.exit(1);
}

let manifest;
try {
  manifest = readJson(MANIFEST);
} catch (error) {
  console.error(`[feature-manifest] 清单 JSON 解析失败：${error.message}`);
  process.exit(1);
}

// ---------- 清单结构 ----------

if (manifest.version !== 2) fail(`manifest.version 必须是 2，实际为 ${manifest.version}`);
if (manifest.contractVersion !== 2) {
  fail(`manifest.contractVersion 必须是 2，实际为 ${manifest.contractVersion}`);
}
const milestones = Array.isArray(manifest.milestones) ? manifest.milestones : [];
if (milestones.length === 0) fail('manifest.milestones 不能为空');
if (!Array.isArray(manifest.features) || manifest.features.length === 0) {
  fail('manifest.features 必须是非空数组');
}

let selectedMilestone = null;
if (upTo !== undefined) {
  if (!milestones.includes(upTo)) {
    console.error(`[feature-manifest] 未知里程碑 ${upTo}；可选：${milestones.join(' / ')}`);
    process.exit(1);
  }
  selectedMilestone = upTo;
}
const milestoneIndex = (milestone) => milestones.indexOf(milestone);
const limit = selectedMilestone === null ? milestones.length - 1 : milestoneIndex(selectedMilestone);
const inScope = (feature) => milestoneIndex(feature.milestone) >= 0 && milestoneIndex(feature.milestone) <= limit;

const features = Array.isArray(manifest.features) ? manifest.features : [];
const seenIds = new Set();
const seenFiles = new Set();
for (const [index, feature] of features.entries()) {
  const where = `features[${index}]`;
  if (!feature || typeof feature !== 'object') {
    fail(`${where} 不是对象`);
    continue;
  }
  for (const field of ['id', 'milestone', 'domain', 'desc', 'ownerFile', 'testFile', 'status']) {
    if (typeof feature[field] !== 'string' || feature[field].trim() === '') {
      fail(`${where}.${field} 缺失或不是非空字符串`);
    }
  }
  if (typeof feature.id === 'string') {
    if (!ID_RE.test(feature.id)) fail(`${where}.id 格式非法：${feature.id}`);
    if (seenIds.has(feature.id)) fail(`功能 ID 重复：${feature.id}`);
    seenIds.add(feature.id);
  }
  if (typeof feature.milestone === 'string' && !milestones.includes(feature.milestone)) {
    fail(`${feature.id ?? where}: 未知里程碑 ${feature.milestone}`);
  }
  if (typeof feature.status === 'string' && !VALID_STATUS.has(feature.status)) {
    fail(`${feature.id ?? where}: 非法 status ${feature.status}`);
  }
  if (typeof feature.testFile === 'string') seenFiles.add(feature.testFile);
}

// ---------- vitest 报告 ----------

let reportResults = null;
if (vitestReportPath) {
  const reportFile = path.resolve(ROOT, vitestReportPath);
  if (!fs.existsSync(reportFile)) {
    fail(`vitest 报告不存在：${vitestReportPath}`);
  } else {
    try {
      const report = readJson(reportFile);
      reportResults = [];
      for (const suite of report.testResults ?? []) {
        for (const assertion of suite.assertionResults ?? []) {
          reportResults.push({
            file: suite.name ?? '',
            title: assertion.title ?? '',
            fullName: assertion.fullName ?? assertion.title ?? '',
            status: assertion.status ?? 'unknown',
          });
        }
      }
    } catch (error) {
      fail(`vitest 报告解析失败：${error.message}`);
    }
  }
}

// ---------- 逐条核对 ----------

const rows = [];
for (const feature of features.filter((item) => item && inScope(item))) {
  const id = feature.id;
  const testPath = path.join(ROOT, feature.testFile);
  const ownerPath = path.join(ROOT, feature.ownerFile);
  let itCount = 0;
  let testStatus = 'unknown';

  if (!fs.existsSync(ownerPath)) {
    fail(`${id}: ownerFile 不存在：${feature.ownerFile}`);
  }
  if (!fs.existsSync(testPath)) {
    fail(`${id}: testFile 不存在：${feature.testFile}`);
  } else {
    const source = readText(testPath);
    const titleRe = new RegExp(
      `(?:^|[^\\w.])(?:it|test)\\s*\\(\\s*['"\`]${escapeRegExp(id)}:`,
      'gm',
    );
    itCount = (source.match(titleRe) ?? []).length;
    if (itCount === 0) {
      fail(`${id}: ${feature.testFile} 缺少 it('${id}: ...') 精确标题`);
    }
    const forbidden = [
      { re: /\b(?:it|test|describe|suite)\.(?:skip|todo|only)\s*\(/g, name: 'skip/todo/only' },
      { re: /\b(?:xit|xtest|xdescribe)\s*\(/g, name: 'xit/xtest/xdescribe' },
    ];
    for (const rule of forbidden) {
      const hits = source.match(rule.re);
      if (hits) fail(`${id}: ${feature.testFile} 存在 ${rule.name}（禁止跳过/独占）：${hits[0]}`);
    }
  }

  if (reportResults) {
    const matched = reportResults.filter((result) => result.title.startsWith(`${id}:`));
    if (matched.length === 0) {
      fail(`${id}: vitest 报告中没有收集到任何 ${id} 测试`);
      testStatus = 'missing';
    } else {
      const skipped = matched.filter((result) => result.status === 'skipped').length;
      const failed = matched.filter((result) => result.status === 'failed').length;
      const passed = matched.filter((result) => result.status === 'passed').length;
      testStatus = skipped > 0 ? 'skipped' : failed > 0 ? 'failed' : `${passed}/${matched.length} passed`;
      if (skipped > 0) fail(`${id}: 存在被跳过的测试（${skipped}）`);
      if (feature.status === 'verified' && failed > 0) {
        fail(`${id}: 标记 verified，但仍有 ${failed} 个测试失败`);
      }
    }
  }

  if (feature.status !== 'verified') {
    if (!allowPending) {
      fail(`${id}: 仍为 ${feature.status}；通过 --allow-pending 可在红灯阶段放行`);
    }
  }

  rows.push({
    id,
    milestone: feature.milestone,
    status: feature.status,
    itCount,
    testStatus,
    testFile: feature.testFile,
  });
}

// ---------- 输出 ----------

rows.sort((a, b) => milestoneIndex(a.milestone) - milestoneIndex(b.milestone) || a.id.localeCompare(b.id));
const width = Math.max(4, ...rows.map((row) => row.id.length + 2));
console.log(
  `[feature-manifest] 清单 v${manifest.version} / 契约 v${manifest.contractVersion} / 范围：${selectedMilestone ?? '全部里程碑'}`,
);
console.log('[feature-manifest] ID'.padEnd(26) + '里程碑  状态      标题数  报告');
for (const row of rows) {
  console.log(
    `  ${row.id.padEnd(width)}${row.milestone.padEnd(6)}  ${row.status.padEnd(8)}  ${String(row.itCount).padEnd(6)}  ${row.testStatus}`,
  );
}

const pending = rows.filter((row) => row.status !== 'verified').length;
const verified = rows.length - pending;
console.log(
  `[feature-manifest] 已检查 ${rows.length} 条（verified ${verified} / pending ${pending}）；` +
    `全清单 ${seenIds.size} 个功能 ID / ${seenFiles.size} 个测试文件`,
);
if (allowPending && pending > 0) {
  console.log(`[feature-manifest] --allow-pending：${pending} 条 pending 已放行（回合 C 验收后再改 verified）`);
}

for (const message of errors) console.error(`[feature-manifest] ERROR ${message}`);

if (errors.length > 0) {
  console.error(`[feature-manifest] 失败：${errors.length} 个问题`);
  process.exit(1);
}
console.log('[feature-manifest] 账本结构无误 ✅');
