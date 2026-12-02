#!/usr/bin/env node
/**
 * 评估入口（M1）：加载语料 → headless 跑器 → 指标评分 → 基线对比。
 *
 * 契约见 `docs/architecture/EVAL-SYSTEM.md`。零运行时依赖；默认不联网
 * （judge 默认 off；`--judge=llm` 才走本地模型路由）。
 *
 * 用法：
 *   npm run eval -- [--tier=memory] [--scenario=<id>] [--json]
 *                    [--update-baseline] [--strict-judge] [--judge=off|llm]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCorpus } from '../src/eval/scenario.ts';
import { createV2Runner } from '../src/eval/v2-runner.ts';
import { evaluateScenario } from '../src/eval/metrics.ts';
import { baselineFromReport, compareBaseline, formatReport, summarizeReport } from '../src/eval/report.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORPUS_DIR = path.join(ROOT, 'eval', 'corpus');
const BASELINE_PATH = path.join(ROOT, 'eval', 'baseline.json');
const LAST_RUN_PATH = path.join(ROOT, 'data', 'cache', 'eval', 'last-run.json');

function parseArgs(argv) {
  const options = {
    tier: undefined, scenario: undefined, json: false, updateBaseline: false, strictJudge: false,
    requireAllPass: false, judge: 'off', tolerance: 1, maxSkippedRatio: 0.25,
  };
  for (const arg of argv) {
    if (arg === '--json') options.json = true;
    else if (arg === '--update-baseline') options.updateBaseline = true;
    else if (arg === '--strict-judge') options.strictJudge = true;
    else if (arg === '--require-all-pass') options.requireAllPass = true;
    else if (arg.startsWith('--tier=')) options.tier = arg.slice('--tier='.length);
    else if (arg.startsWith('--scenario=')) options.scenario = arg.slice('--scenario='.length);
    else if (arg.startsWith('--judge=')) options.judge = arg.slice('--judge='.length);
    else if (arg.startsWith('--max-skipped-ratio=')) {
      const value = Number(arg.slice('--max-skipped-ratio='.length));
      if (!Number.isFinite(value) || value < 0 || value > 1) {
        console.error('[eval] --max-skipped-ratio 必须是 0–1 之间的数字');
        process.exit(2);
      }
      options.maxSkippedRatio = value;
    }
    else if (arg.startsWith('--tolerance=')) options.tolerance = Number(arg.slice('--tolerance='.length)) || 0;
    else if (arg === '--help' || arg === '-h') {
      console.log('用法：npm run eval -- [--tier=<tier>] [--scenario=<id>] [--json] [--update-baseline] [--strict-judge] [--judge=off|llm] [--max-skipped-ratio=0.25]');
      process.exit(0);
    } else {
      console.error(`[eval] 未知参数：${arg}`);
      process.exit(2);
    }
  }
  if (options.judge !== 'off' && options.judge !== 'llm') {
    console.error(`[eval] --judge 只支持 off / llm，收到 ${options.judge}`);
    process.exit(2);
  }
  return options;
}

function readBaseline() {
  try {
    return JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  } catch {
    return undefined;
  }
}

function writeJsonAtomicCli(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/** `--judge=llm`：起一个最小 llm-router，用本机 endpoints.json 的模型做结构化判断。 */
async function createLlmJudge() {
  try {
    const { Context } = await import('../src/contracts.ts');
    const routerPlugin = await import('../src/plugins/llm-router.ts');
    const ctx = new Context();
    await ctx.plugin(routerPlugin, { dataDir: path.join(ROOT, 'data') });
    const llm = ctx.get('llm');
    if (!llm || typeof llm.judge !== 'function') {
      await ctx.root.fiber.dispose();
      return { judge: undefined, dispose: async () => {} };
    }
    return {
      judge: async (req) => llm.judge(req),
      dispose: async () => { await ctx.root.fiber.dispose(); },
    };
  } catch (err) {
    console.warn(`[eval] llm judge 初始化失败（按 unjudged 处理）：${err instanceof Error ? err.message : String(err)}`);
    return { judge: undefined, dispose: async () => {} };
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const startedAt = Date.now();
  const corpus = loadCorpus(CORPUS_DIR);
  if (corpus.errors.length > 0) {
    console.error('[eval] 语料非法：');
    for (const error of corpus.errors.slice(0, 20)) console.error(`  - ${error}`);
    process.exit(2);
  }
  let scenarios = corpus.scenarios;
  if (options.tier) scenarios = scenarios.filter((scenario) => scenario.tier === options.tier);
  if (options.scenario) scenarios = scenarios.filter((scenario) => scenario.id === options.scenario);
  if (scenarios.length === 0) {
    console.error('[eval] 过滤后没有可运行的场景');
    process.exit(2);
  }

  const llmJudge = options.judge === 'llm' ? await createLlmJudge() : { judge: undefined, dispose: async () => {} };
  const judgeStatus = options.judge === 'llm' ? (llmJudge.judge ? 'used' : 'unavailable') : 'off';
  const judgeFn = llmJudge.judge
    ? async (req) => {
        const timeout = AbortSignal.timeout(15_000);
        return llmJudge.judge({ ...req, signal: req.signal ? AbortSignal.any([req.signal, timeout]) : timeout });
      }
    : undefined;

  try {
    const runner = createV2Runner();
    const results = [];
    for (const scenario of scenarios) {
      const run = await runner.runScenario(scenario);
      results.push(await evaluateScenario(scenario, run, { judge: judgeFn, strictJudge: options.strictJudge }));
    }
    const report = summarizeReport(results, { judge: judgeStatus, durationMs: Date.now() - startedAt });
    const baseline = readBaseline();
    // fail-closed：基线缺失绝不是“初始基线自动通过”，必须显式重建。
    if (!baseline && !options.updateBaseline) {
      console.error('[eval] 基线文件缺失：拒绝静默放行（先跑 --update-baseline 生成基线）');
      process.exit(2);
    }
    const partial = Boolean(options.tier || options.scenario);
    const comparison = compareBaseline(report, baseline, { tolerancePct: options.tolerance, partial });
    writeJsonAtomicCli(LAST_RUN_PATH, { report, comparison });

    if (options.json) {
      console.log(JSON.stringify({ report: { total: report.total, tiers: report.tiers, judge: report.judge }, comparison }, null, 2));
    } else {
      for (const line of formatReport(report, comparison)) console.log(line);
      for (const result of results) {
        const failures = result.checks.filter((check) => check.status === 'fail');
        if (failures.length === 0) continue;
        console.log(`  FAIL ${result.scenarioId}: ${failures.map((check) => `${check.id}${check.detail ? `(${check.detail})` : ''}`).join('；')}`);
      }
      if (report.total.failed > 0) console.log(`\n明细已写入 ${path.relative(ROOT, LAST_RUN_PATH)}`);
    }

    if (options.updateBaseline) {
      writeJsonAtomicCli(BASELINE_PATH, baselineFromReport(report));
      console.log(`[eval] 基线已更新：${path.relative(ROOT, BASELINE_PATH)}（失败检查 ${report.total.failed} 个会作为已记录缺口）`);
    }

    // 默认门禁 = “不许比基线更差”（pass→fail 回归或 tier 回退）；
    // 已知缺口可以留在基线里，用 --require-all-pass 才要求全绿退出。
    // 可观测的 skip 上限守卫：skip 不进入通过率分母，但“全跳过/大面积跳过”必须拦下。
    const totalChecks = report.total.checks;
    const skippedRatio = totalChecks === 0 ? 1 : report.total.skipped / totalChecks;
    if (totalChecks === 0) {
      console.error('[eval] 本次没有任何可执行检查：0 项可执行检查不得视为通过');
      process.exit(1);
    }
    if (skippedRatio > options.maxSkippedRatio) {
      console.error(`[eval] skip 比例 ${(skippedRatio * 100).toFixed(1)}% 超过上限 ${(options.maxSkippedRatio * 100).toFixed(1)}%（${report.total.skipped}/${totalChecks}）`);
      process.exit(1);
    }
    if (!comparison.ok) process.exit(1);
    if (options.requireAllPass && report.total.failed > 0) {
      console.error(`[eval] --require-all-pass：仍有 ${report.total.failed} 个失败检查`);
      process.exit(1);
    }
    process.exit(0);
  } finally {
    await llmJudge.dispose();
  }
}

main().catch((err) => {
  console.error(`[eval] 运行失败：${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(2);
});
