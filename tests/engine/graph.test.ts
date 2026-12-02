import { describe, expect, it } from 'vitest';
import type { GraphNodeId } from '../../src/contracts.ts';
import {
  createExplicitStateGraph,
  validateGraphTopology,
} from '../../src/engine/graph.ts';

/**
 * ENGINE-01：8 节点显式类型化状态图与机器可读拓扑。
 */
const NODE_ORDER: GraphNodeId[] = [
  'ingest_enrich',
  'wake_or_pulse_gate',
  'governance_gate',
  'safety_gate',
  'compile_working_memory',
  'slash_bypass_or_reason_loop',
  'decorate_effects',
  'atomic_commit',
];

function graph() {
  return createExplicitStateGraph();
}

describe('ENGINE-01 8 节点显式状态图', () => {
  it('ENGINE-01: 静态声明 8 节点、入口与 ObserveBranch/Halt 终端', () => {
    const topology = graph().topology;
    expect(topology.version).toBeGreaterThanOrEqual(2);
    expect(topology.entry).toBe('ingest_enrich');
    expect(topology.nodes.map((node) => node.id)).toEqual(NODE_ORDER);
    expect(topology.nodes.map((node) => node.label)).toEqual([
      'IngestAndEnrich',
      'WakeOrPulseGate',
      'GovernanceGate',
      'SafetyGate',
      'CompileWorkingMemory',
      'SlashBypass/ReasonLoop',
      'DecorateEffects',
      'AtomicCommit',
    ]);
    expect(topology.nodes.map((node) => node.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(topology.terminals.map((terminal) => terminal.id)).toEqual(
      expect.arrayContaining(['observe_branch', 'halt']),
    );
  });

  it('ENGINE-01: 包含全部有向边，slash 旁路跳过 CompileWorkingMemory', () => {
    const stateGraph = graph();
    const edgePairs = new Set(
      stateGraph.topology.edges.map((edge) => `${edge.from}->${edge.to}`),
    );
    for (const pair of [
      'ingest_enrich->wake_or_pulse_gate',
      'wake_or_pulse_gate->governance_gate',
      'wake_or_pulse_gate->observe_branch',
      'governance_gate->safety_gate',
      'safety_gate->compile_working_memory',
      'safety_gate->slash_bypass_or_reason_loop',
      'compile_working_memory->slash_bypass_or_reason_loop',
      'slash_bypass_or_reason_loop->decorate_effects',
      'decorate_effects->atomic_commit',
    ]) {
      expect(edgePairs, `缺少边 ${pair}`).toContain(pair);
    }

    const slashPath = stateGraph.routePath('slash');
    expect(slashPath).toContain('safety_gate');
    expect(slashPath).toContain('slash_bypass_or_reason_loop');
    expect(slashPath).not.toContain('compile_working_memory');
    expect(slashPath.at(-1)).toBe('atomic_commit');
  });

  it('ENGINE-01: 未唤醒群旁听在 WakeOrPulseGate 分叉到 ObserveBranch 终止', () => {
    const stateGraph = graph();
    const observePath = stateGraph.routePath('observe');
    expect(observePath[0]).toBe('ingest_enrich');
    expect(observePath).toContain('wake_or_pulse_gate');
    expect(observePath.at(-1)).toBe('observe_branch');
    expect(observePath).not.toContain('atomic_commit');
    expect(observePath).not.toContain('safety_gate');
  });

  it('ENGINE-01: 业务插件无法插入优先级或绕过 SafetyGate，拓扑深度冻结', () => {
    const stateGraph = graph();
    const { topology } = stateGraph;
    validateGraphTopology(topology);

    expect(Object.isFrozen(topology)).toBe(true);
    expect(Object.isFrozen(topology.nodes)).toBe(true);
    expect(Object.isFrozen(topology.edges)).toBe(true);
    expect(topology.nodes.every((node) => !('priority' in node))).toBe(true);
    expect(() => (topology.nodes as unknown as unknown[]).push({})).toThrow();
    expect(
      topology.edges.some(
        (edge) =>
          edge.from === 'safety_gate' &&
          (edge.to === 'decorate_effects' || edge.to === 'atomic_commit'),
      ),
    ).toBe(false);

    for (const route of ['chat', 'pulse', 'slash', 'replay'] as const) {
      const path = stateGraph.routePath(route);
      expect(path, `${route} 路由必须经过 SafetyGate`).toContain('safety_gate');
      expect(path, `${route} 路由必须经过 AtomicCommit`).toContain('atomic_commit');
    }
  });

  it('ENGINE-01: 拓扑可 JSON 序列化并直连 Flow Lens', () => {
    const topology = graph().topology;
    const clone = JSON.parse(JSON.stringify(topology)) as typeof topology;
    expect(clone).toEqual(topology);

    const nodeIds = new Set(topology.nodes.map((node) => node.id));
    const terminalIds = new Set(topology.terminals.map((terminal) => terminal.id));
    for (const edge of topology.edges) {
      expect(nodeIds.has(edge.from)).toBe(true);
      expect(nodeIds.has(edge.to as never) || terminalIds.has(edge.to as never)).toBe(true);
    }
    expect(topology.nodes.every((node) => node.guards.length > 0)).toBe(true);
  });
});
