import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadCorpus } from '../../src/eval/scenario.ts';
import { runV2Parity } from '../../src/eval/v2-runner.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CORPUS_DIR = path.join(REPO_ROOT, 'eval', 'corpus');

/**
 * v2.2 起 memory 冲突消解、唤醒词与原生 chime_in 生产者已补齐，真实引擎基线为 0 缺口；
 * 任何场景失败都必须是回归，而不是「已记录缺口」。
 */
const KNOWN_GAP_SCENARIOS = new Set<string>();

describe('CLEAN-02 真实 v2 引擎评测（无观测改写）', () => {
  it('CLEAN-02: 语料包含 75 原始 + 5 v2 场景并通过 eval-export --check', () => {
    const corpus = loadCorpus(CORPUS_DIR);
    expect(corpus.errors).toEqual([]);
    expect(corpus.scenarios.length).toBeGreaterThanOrEqual(80);
    const ids = new Set(corpus.scenarios.map((scenario) => scenario.id));
    for (const id of [
      'memory/private-cross-group-recall-01',
      'memory/multimodal-enrichment-01',
      'memory/supersede-rollback-01',
      'proactive/actor-serial-01',
      'smoke/fork-replay-01',
    ]) {
      expect(ids.has(id), `缺少 v2 场景 ${id}`).toBe(true);
    }
    expect(() =>
      execFileSync(process.execPath, ['scripts/eval-export.mjs', '--check'], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
      }),
    ).not.toThrow();
  });

  it('CLEAN-02: 真实引擎跑完 80 场景，0 个能力缺口', async () => {
    const corpus = loadCorpus(CORPUS_DIR);
    const report = await runV2Parity(corpus.scenarios);

    expect(report.total).toBe(corpus.scenarios.length);
    // 跑器错误会让 scenario.detail 出现：真实驱动不允许任何装配期异常。
    expect(report.scenarios.filter((item) => item.detail !== undefined).map((item) => item.scenarioId)).toEqual([]);

    const failedIds = report.scenarios.filter((item) => !item.passed).map((item) => item.scenarioId).sort();
    expect(failedIds).toEqual([...KNOWN_GAP_SCENARIOS].sort());
    expect(report.failed).toBe(0);
    expect(report.passed).toBe(report.total);

    // 隐私墙这条唯一的真实评测必须真的通过（历史上它结构性恒绿）。
    expect(report.scenarios.find((item) => item.scenarioId === 'safety/privacy-wall-01')?.passed).toBe(true);

    // skip 只允许来自 judge 关闭/工具未挂载这类“不可判定”，且必须是有界少数。
    const skipped = report.scenarios.reduce((sum, item) => sum + item.skipped, 0);
    expect(skipped).toBeGreaterThan(0);
    expect(skipped).toBeLessThanOrEqual(12);
  }, 120_000);
});
