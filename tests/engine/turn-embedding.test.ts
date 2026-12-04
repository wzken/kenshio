import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeLlm, createLiveHarness, groupEvent, type LiveHarness } from './live-harness.ts';
import type { RecallFunnel } from '../../src/contracts.ts';
import { seedAtom } from '../ledger/ledger-test-utils.ts';

/**
 * TURN-EMBED：主链召回必须**真实携带查询向量**，热/冷两路才能命中候选；
 * 嵌入失败/超时/未配置时必须安全降级纯 FTS，并且告警可定位（不静默吞错）。
 */

function lastRecallFunnels(h: LiveHarness): RecallFunnel[] {
  const row = h.db
    .prepare('SELECT recall_debug, outcome FROM turn_traces ORDER BY rowid DESC LIMIT 1')
    .get() as { recall_debug: string | null; outcome: string } | undefined;
  if (!row) throw new Error('缺少 turn_traces');
  if (!row.recall_debug) throw new Error('缺少 recall_debug（回合未进入召回阶段）');
  return (JSON.parse(row.recall_debug) as { paths: RecallFunnel[] }).paths;
}

describe('TURN-EMBED: 主链真实传入查询向量', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length) await cleanups.pop()!();
  });

  it('TURN-EMBED: 嵌入可用时热向量路真实命中（查询文本与历史条目无关）', async () => {
    const h = await createLiveHarness({ vector: true });
    cleanups.push(() => h.close());

    await h.send(groupEvent({ text: '历史条目：百花山在门头沟', messageId: 'm-embed-1' }));
    seedAtom(h.db, {
      id: 'claim-embed-mountain',
      kind: 'claim',
      scopeKey: 'qq:group:100',
      content: '百花山在门头沟',
      subjectKey: 'location',
      createdAt: Date.now(),
    });
    if (!h.backfill) throw new Error('backfill missing');
    expect(await h.backfill.runOnce()).toBeGreaterThan(0);

    await h.send(groupEvent({ text: '另一次完全无关的对话', messageId: 'm-embed-2' }));
    const paths = lastRecallFunnels(h);
    const hot = paths.find((path) => path.path === 'hot')!;
    // FTS 不可能命中（查询完全不同），候选只可能来自真实查询向量。
    expect(hot.candidates).toBeGreaterThan(0);
  }, 20_000);

  it('TURN-EMBED: 嵌入失败时安全降级纯 FTS，回复照常且告警可定位', async () => {
    const llm = createFakeLlm({ failEmbed: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = await createLiveHarness({ llm });
    cleanups.push(() => h.close());

    await h.send(groupEvent({ text: '今天吃什么', messageId: 'm-embed-fail-1' }));

    // 回复不受影响（真实走完推理链并投递）。
    expect(h.llm.calls.length).toBeGreaterThan(0);
    expect(h.delivered.at(-1)).toBeTruthy();
    // 查询向量失败被记录：不是静默 catch。
    expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).toContain('查询向量生成失败');
    const paths = lastRecallFunnels(h);
    expect(paths.find((path) => path.path === 'hot')!.candidates).toBe(0);
    expect(paths.find((path) => path.path === 'fts')).toBeTruthy();
  });

  it('TURN-EMBED: 超时同样降级（短超时预算不拖垮回合）', async () => {
    const controllerWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const llm = createFakeLlm();
    const originalEmbed = llm.service.embed.bind(llm.service);
    // 模拟上游挂起：不响应 signal 的 embed 实现（只用于验证跑器侧的超时兜底）。
    llm.service.embed = (() => new Promise(() => {})) as typeof llm.service.embed;
    void originalEmbed;

    const h = await createLiveHarness({ llm, runnerConfig: { recallEmbedTimeoutMs: 40 } });
    cleanups.push(() => h.close());

    const started = Date.now();
    await h.send(groupEvent({ text: '超时也要回复', messageId: 'm-embed-timeout-1' }));
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(h.delivered.at(-1)).toBeTruthy();
    expect(controllerWarn.mock.calls.map((call) => String(call[0])).join('\n')).toContain('查询向量生成失败');
    expect(lastRecallFunnels(h).find((path) => path.path === 'hot')!.candidates).toBe(0);
  });
});
