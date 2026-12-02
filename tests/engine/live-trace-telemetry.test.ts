import { afterEach, describe, expect, it } from 'vitest';
import { createLiveHarness, groupEvent, type LiveHarness } from './live-harness.ts';

/** v2.1 Flow Lens 遥测：每个节点必须落 `parameters.timings`，供节点耗时卡/占比色条使用。 */
describe('LIVE trace telemetry timings', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it('records per-node timings on the committed turn trace', async () => {
    const h: LiveHarness = await createLiveHarness();
    cleanups.push(() => h.close());
    await h.send(groupEvent({ text: '记录一次节点耗时', messageId: 'm-timing' }));

    const row = h.db.prepare('SELECT node_path, parameters_json FROM turn_traces ORDER BY started_at DESC LIMIT 1').get() as {
      node_path: string;
      parameters_json: string;
    };
    const path = JSON.parse(row.node_path) as string[];
    const parameters = JSON.parse(row.parameters_json) as { timings?: Record<string, number> };
    expect(path).toContain('ingest_enrich');
    expect(path).toContain('atomic_commit');
    expect(parameters.timings).toBeTruthy();
    for (const node of ['ingest_enrich', 'compile_working_memory', 'atomic_commit']) {
      expect(parameters.timings?.[node]).toBeTypeOf('number');
      expect(parameters.timings?.[node]).toBeGreaterThanOrEqual(0);
    }
  });
});
