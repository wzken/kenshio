#!/usr/bin/env node
/**
 * 影子评估趋势：读取 data/cache/eval/shadow-*.json，按时间汇总通过率/均分/规则 flags。
 * 用法：npm run eval:shadow:trend -- [--last=10] [--json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'data', 'cache', 'eval');

function parseArgs(argv) {
  const options = { last: 10, json: false, all: false };
  for (const arg of argv) {
    if (arg === '--json') options.json = true;
    else if (arg === '--all') options.all = true;
    else if (arg.startsWith('--last=')) options.last = Math.max(1, Number(arg.slice(7)) || 10);
    else if (arg === '--help' || arg === '-h') {
      console.log('用法：npm run eval:shadow:trend -- [--last=10] [--json]');
      process.exit(0);
    } else {
      console.error(`[trend] 未知参数：${arg}`);
      process.exit(2);
    }
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(DIR)) {
    console.error('[trend] 还没有影子评估报告（先运行 npm run eval:shadow）');
    process.exit(2);
  }
  const files = fs
    .readdirSync(DIR)
    .filter((name) => /^shadow-\d+\.json$/.test(name))
    .sort((a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0))
    .slice(-options.last);
  const runs = [];
  for (const file of files) {
    try {
      const report = JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8'));
      if (!options.all && (report.judged ?? 0) === 0) continue;
      runs.push({
        at: report.generatedAt,
        generator: report.route?.model ?? '',
        judge: report.judgeModel ?? report.route?.model ?? '',
        source: report.sampleSource ?? 'history',
        samples: report.samples ?? 0,
        judged: report.judged ?? 0,
        passRate: report.passRate ?? 0,
        combinedPassRate: report.combinedPassRate ?? report.passRate ?? 0,
        overall: report.scores?.overall ?? 0,
        flags: report.ruleFlags ?? {},
        tokens: report.totalTokens ?? 0,
      });
    } catch {
      // 跳过损坏报告
    }
  }
  if (runs.length === 0) {
    console.error('[trend] 没有可读的报告');
    process.exit(2);
  }
  const latest = runs[runs.length - 1];
  if (options.json) {
    console.log(JSON.stringify({ runs, latest }, null, 2));
    return;
  }
  const pct = (value) => `${(value * 100).toFixed(0)}%`;
  console.log(`影子评估趋势（最近 ${runs.length} 次）`);
  console.log('时间                 生成模型                       judge 模型                  源       样本  通过  规则通过  overall  tokens');
  for (const run of runs) {
    console.log(
      `${String(run.at).padEnd(20)} ${String(run.generator).padEnd(28)} ${String(run.judge).padEnd(28)} ${String(run.source).padEnd(8)} ${String(run.judged).padStart(4)}  ${pct(run.passRate).padStart(4)}  ${pct(run.combinedPassRate).padStart(6)}  ${run.overall.toFixed(2).padStart(6)}  ${String(run.tokens).padStart(7)}`,
    );
  }
  const flags = Object.entries(latest.flags ?? {});
  if (flags.length > 0) console.log(`最近一次规则 flags：${flags.map(([key, count]) => `${key}=${count}`).join('，')}`);
}

main();
