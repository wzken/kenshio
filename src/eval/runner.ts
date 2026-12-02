import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runScenarioOnEngine } from './engine-harness.ts';
import { loadCorpus } from './scenario.ts';
import type {
  EvalScenario,
  Runner,
  RunnerRunOptions,
  ScenarioRun,
} from './types.ts';

export const DEFAULT_SCENARIO_TIMEOUT_MS = 30_000;
export const DEFAULT_CORPUS_DIR = fileURLToPath(new URL('../../eval/corpus', import.meta.url));
const TEMP_PREFIX = 'kenshio-eval-run-';
const KNOWN_SCENARIO_PLUGINS = new Set<string>();

export interface RunnerOptions {
  /**
   * 模拟时钟（保留签名兼容旧调用点）。真实引擎跑器以墙钟计时；
   * 场景内所有“当前时间”由 `setup.time` 或真实时间决定。
   */
  now?: () => number;
  /** 单场景**真实**超时（毫秒）：到点 abort 在途回合并记 ScenarioRun.error。 */
  timeoutMs?: number;
  corpusDir?: string;
}

/**
 * 真实引擎评测跑器：每个场景装配独立的内存账本 + 真实 8 节点 TurnRunner，
 * 只把模型/平台换成确定性替身。观测全部来自真实执行结果——跑器不读 `expect`。
 */
class EngineEvalRunner implements Runner {
  private readonly timeoutMs: number;
  private readonly corpusDir: string;
  private active = false;

  constructor(options: RunnerOptions) {
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_SCENARIO_TIMEOUT_MS);
    this.corpusDir = options.corpusDir ?? DEFAULT_CORPUS_DIR;
  }

  async runScenario(scenario: EvalScenario): Promise<ScenarioRun> {
    if (this.active) {
      return {
        scenarioId: scenario.id,
        tier: scenario.tier,
        turns: [],
        durationMs: 0,
        error: 'eval 跑器不支持并发场景：每个场景使用独立的真实引擎与内存账本',
      };
    }
    this.active = true;
    try {
      if (scenario.setup?.time && Number.isNaN(Date.parse(scenario.setup.time))) {
        return { scenarioId: scenario.id, tier: scenario.tier, turns: [], durationMs: 0, error: `setup.time 不可解析：${scenario.setup.time}` };
      }
      for (const plugin of scenario.setup?.plugins ?? []) {
        if (!KNOWN_SCENARIO_PLUGINS.has(plugin)) {
          return { scenarioId: scenario.id, tier: scenario.tier, turns: [], durationMs: 0, error: `未知场景插件 id: ${plugin}` };
        }
      }
      return await runScenarioOnEngine(scenario, { timeoutMs: this.timeoutMs });
    } catch (err) {
      return {
        scenarioId: scenario.id,
        tier: scenario.tier,
        turns: [],
        durationMs: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.active = false;
    }
  }

  async runAll(options: RunnerRunOptions = {}): Promise<ScenarioRun[]> {
    let scenarios: EvalScenario[];
    if (options.scenarios) {
      scenarios = options.scenarios;
    } else {
      // 语料解析/校验错误必须中断：静默丢弃坏场景会让“少跑了一批”伪装成通过。
      const corpus = loadCorpus(this.corpusDir);
      if (corpus.errors.length > 0) {
        throw new Error(`eval 语料加载失败（${corpus.errors.length} 个错误）：${corpus.errors.slice(0, 5).join('；')}`);
      }
      scenarios = corpus.scenarios;
    }
    const filtered = scenarios.filter((scenario) =>
      (!options.tiers || options.tiers.includes(scenario.tier)) &&
      (!options.scenarioIds || options.scenarioIds.includes(scenario.id)),
    );
    const out: ScenarioRun[] = [];
    for (const scenario of filtered) out.push(await this.runScenario(scenario));
    return out;
  }
}

export type { Runner } from './types.ts';

export function createRunner(options: RunnerOptions = {}): Runner {
  return new EngineEvalRunner(options);
}

/** 兼容旧测试对临时目录隔离的观测：真实引擎跑器使用内存库，不落临时目录。 */
export function evalTempDirs(): string[] {
  return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(TEMP_PREFIX)).sort();
}

void path;
