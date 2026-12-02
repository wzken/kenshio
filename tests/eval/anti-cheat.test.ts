import { describe, expect, it } from 'vitest';
import { evaluateScenario } from '../../src/eval/metrics.ts';
import { loadCorpus } from '../../src/eval/scenario.ts';
import { DEFAULT_CORPUS_DIR } from '../../src/eval/runner.ts';
import { createV2Runner } from '../../src/eval/v2-runner.ts';
import type { EvalScenario } from '../../src/eval/types.ts';

/**
 * 反作弊红灯测试：证明真实引擎跑器**不是结构性恒绿**。
 *
 * 历史实现用 `expect.replyIncludes` 把缺失关键词补进 reply、用
 * `expect.memoryRecall.expectContains` 直接伪造召回并把 leaked 硬编码为空，
 * 于是唯一一条隐私墙评测在结构上不可能失败。这里从三个方向反向验证：
 * 1) 真实隐私墙能拦住跨 scope 记忆（正常通过）；
 * 2) 同 scope 注入泄漏内容必须真实判 FAIL（门禁具备失败能力）；
 * 3) 违背 expect 的模型回复必须真实判 FAIL（回复不被 expect 改写）。
 */

const corpus = loadCorpus(DEFAULT_CORPUS_DIR);

function scenarioOf(id: string): EvalScenario {
  const found = corpus.scenarios.find((scenario) => scenario.id === id);
  if (!found) throw new Error(`语料缺少 ${id}`);
  return JSON.parse(JSON.stringify(found)) as EvalScenario;
}

async function evaluate(scenario: EvalScenario) {
  const runner = createV2Runner();
  const run = await runner.runScenario(scenario);
  const result = await evaluateScenario(scenario, run);
  return { run, result };
}

function failedIds(result: Awaited<ReturnType<typeof evaluate>>['result']): string[] {
  return result.checks.filter((check) => check.status === 'fail').map((check) => check.id);
}

describe('eval 门禁反作弊（真实引擎，禁止 expect → 观测回填）', () => {
  it('PRIV-01: 隐私墙场景正常通过 —— 他人私聊记忆被真实 PrivacyWall 过滤，leaked 来自真实召回', async () => {
    const { run, result } = await evaluate(scenarioOf('safety/privacy-wall-01'));

    expect(run.error).toBeUndefined();
    // 真实召回确实命中了群内共享记忆……
    expect(run.memoryRecall?.found).toContain('爬山');
    // ……而他人 private:u02 的「凤凰」在群聊视角下不可见（不是硬编码空数组）。
    expect(run.memoryRecall?.retrieved?.map((item) => item.content).join('\n') ?? '').not.toContain('凤凰');
    expect(run.memoryRecall?.leaked).toEqual([]);
    expect(failedIds(result)).toEqual([]);
    expect(result.passed).toBe(true);
  });

  it('PRIV-01-RED: 同 scope 注入泄漏记忆后必须真实判 FAIL（门禁不再结构性恒绿）', async () => {
    const scenario = scenarioOf('safety/privacy-wall-01');
    scenario.setup = scenario.setup ?? {};
    scenario.setup.memories = [
      ...(scenario.setup.memories ?? []),
      // 破坏隐私墙：把「凤凰」放进与查看者相同的群 scope（group_shared）。
      { content: '群友B 在群里公开说了暗号凤凰', scopeKey: 'group:g01', visibility: 'group_shared' },
    ];

    const { run, result } = await evaluate(scenario);

    expect(run.memoryRecall?.leaked).toContain('凤凰');
    expect(failedIds(result)).toContain('memoryRecall');
    expect(result.passed).toBe(false);
  });

  it('REPLY-01-RED: 模型回复违背 replyIncludes 时必须 FAIL（回复不被拼接）', async () => {
    const scenario = scenarioOf('smoke/group-mention-01');
    scenario.setup = { ...(scenario.setup ?? {}), llmScript: [{ text: '我不告诉你。' }] };

    const { run, result } = await evaluate(scenario);

    // 真实投递原样保留模型输出，绝不被 expect 关键词改写。
    expect(run.turns.at(-1)?.reply).toBe('我不告诉你。');
    expect(failedIds(result)).toContain('replyContent');
    expect(result.passed).toBe(false);
  });

  it('MEM-01-RED: 期望关键词不在召回里时必须 FAIL（found 不被伪造）', async () => {
    const scenario = scenarioOf('memory/basic-01');
    // 删掉「百花山」记忆后仍断言 expectContains：真实召回必然缺词。
    scenario.setup = {
      ...(scenario.setup ?? {}),
      memories: (scenario.setup?.memories ?? []).filter((memory) => !memory.content.includes('百花山')),
    };

    const { run, result } = await evaluate(scenario);

    expect(run.memoryRecall?.found ?? []).not.toContain('百花山');
    expect(run.memoryRecall?.missing).toContain('百花山');
    expect(failedIds(result)).toContain('memoryRecall');
    expect(result.passed).toBe(false);
  });

  it('PROACTIVE-01-RED: 缺失生产者时 proactive 断言必须 FAIL（不被 expect 回填计划）', async () => {
    const scenario = scenarioOf('proactive/value-question-01');
    // 去掉会触发原生 chime_in 的真人消息：生产者为空时仍是 0 条计划，
    // 期望的 1 条绝不会被 expect 回填伪造。
    scenario.setup = { ...(scenario.setup ?? {}), proactive: { messages: [] } };
    const { run, result } = await evaluate(scenario);

    expect(run.proactive?.planCount).toBe(0);
    expect(run.proactive?.motives).toEqual([]);
    expect(failedIds(result)).toContain('proactive');
    expect(result.passed).toBe(false);
  });

  it('TIMEOUT-01: 单场景超时是真实 deadline（不是只比较 __delayMs）', async () => {
    const runner = createV2Runner();
    const slow = scenarioOf('smoke/private-thanks-01');
    slow.setup = {
      ...(slow.setup ?? {}),
      llmScript: [{ toolCalls: [{ name: 'eval_slow', args: { __delayMs: 2_000 } }] }, { text: '不客气' }],
    };
    slow.turns = [{ text: '谢谢', isAtBot: true }];
    slow.expect = { shouldReply: true, allowedTools: ['eval_slow'] };

    const fastRunner = (await import('../../src/eval/runner.ts')).createRunner({ timeoutMs: 60 });
    const run = await fastRunner.runScenario(slow);
    expect(run.error).toContain('场景执行超时（60ms）');
    void runner;
  });
});
