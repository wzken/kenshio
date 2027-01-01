#!/usr/bin/env node
import { runLongMemoryEval } from '../src/eval/long-memory.ts';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('node scripts/eval-long-memory.mjs [--json]\n仅评测本地合成语料的自动检索，不接触用户数据或模型。');
} else if (args.some(arg => arg !== '--json')) {
  console.error('不支持此参数，请使用 --help 查看用法。');
  process.exitCode = 2;
} else {
  const report = await runLongMemoryEval();
  if (args.includes('--json')) console.log(JSON.stringify(report));
  else {
    console.log(`${report.suite} · ${report.days} 天 / ${report.scopes} 个空间 / ${report.atoms} 条记录 / ${report.queries} 题 · ${report.durationMs} ms`);
    console.log('本地自动召回：全文、别名、时间、图谱。分数不是模型回答准确率。');
    console.table(report.strategies.map(({ id, limit, charBudget, overall: row, train, holdout }) => ({
      策略: id, 条数: limit, 字符预算: charBudget, 校准: `${train.passed}/${train.queries}`, 留出: `${holdout.passed}/${holdout.queries}`,
      命中: `${row.hits}/${row.targets}`, 噪声: row.noise, 越界: row.leaks, 正确弃答: `${row.correctAbstentions}/${row.abstentions}`,
      注入字符: row.chars, '估算 token': row.estimatedTokens, P95毫秒: row.p95Ms,
    })));
    console.log(`建议：${report.recommendedId ?? '保持基准'}。${report.reason}`);
    console.log('运行 --json 可查看分类明细与失败样本。');
  }
  if (report.strategies.some(row => row.overall.leaks)) process.exitCode = 1;
}
