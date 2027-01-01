import type { Database } from 'better-sqlite3';
import type {
  ExplicitStateGraph,
  GraphEdgeSpec,
  GraphNodeId,
  GraphNodeSpec,
  GraphRoute,
  GraphTerminalId,
  GraphTerminalSpec,
  GraphTopology,
  UnifiedImpulse,
} from '../contracts.ts';
import { indexAtomFts } from '../ledger/indexes.ts';
import { isMemoryRestricted } from '../ledger/memory-consent.ts';

export interface IngestResult {
  persisted: boolean;
  atomsAdded: number;
  reason: 'persisted' | 'skip_memory';
}

function frozenNode(node: GraphNodeSpec): GraphNodeSpec {
  return Object.freeze({
    ...node,
    guards: Object.freeze([...node.guards]),
  });
}

const NODE_SEEDS: readonly GraphNodeSpec[] = [
    {
      id: 'ingest_enrich',
      label: 'IngestAndEnrich',
      index: 1,
      description: '归一化入站刺激、富化媒体；斜杠/skipMemory 在此跳过 atoms 写入。',
      guards: ['slash_skip_atoms', 'skip_memory', 'media_enrich'],
    },
    {
      id: 'wake_or_pulse_gate',
      label: 'WakeOrPulseGate',
      index: 2,
      description: '检查消息唤醒前缀、群 ACL、冷却与空 @Bot 等待；未唤醒群聊进入旁听。',
      guards: ['wake_prefix', 'group_acl', 'cooldown', 'observe_branch'],
    },
    {
      id: 'governance_gate',
      label: 'GovernanceGate',
      index: 3,
      description: '会话 deny、陌生私聊日限、wakeMode、限流与连聊窗口。',
      guards: ['session_deny', 'stranger_daily_limit', 'wake_mode', 'rate_limit'],
    },
    {
      id: 'safety_gate',
      label: 'SafetyGate',
      index: 4,
      description: '入站敏感词硬拦截，任何业务插件不可绕过。',
      guards: ['sensitive_words'],
    },
    {
      id: 'compile_working_memory',
      label: 'CompileWorkingMemory',
      index: 5,
      description: '编译 4 段式工作记忆并生成尾部自动召回。',
      guards: ['four_segment_prefix', 'auto_recall'],
    },
    {
      id: 'slash_bypass_or_reason_loop',
      label: 'SlashBypass/ReasonLoop',
      index: 6,
      description: '斜杠直通（跳过 Compile，0-token）或常驻工具 ReasonLoop。',
      guards: ['slash_zero_token', 'reason_loop', 'resident_tools'],
    },
    {
      id: 'decorate_effects',
      label: 'DecorateEffects',
      index: 7,
      description: '分段/前缀/转发/情绪配图并生成声明式 KernelEffect。',
      guards: ['segmented_reply', 'reply_prefix', 'forward_merge', 'emotion_meme'],
    },
    {
      id: 'atomic_commit',
      label: 'AtomicCommit',
      index: 8,
      description: '统一执行 Effect 并写入 step_trace。',
      guards: ['effects_atomic', 'trace_commit'],
    },
];
const NODES: readonly GraphNodeSpec[] = Object.freeze(NODE_SEEDS.map(frozenNode));

const EDGE_SEEDS: readonly GraphEdgeSpec[] = [
    { from: 'ingest_enrich', to: 'wake_or_pulse_gate', when: 'always' },
    { from: 'wake_or_pulse_gate', to: 'governance_gate', when: 'wake' },
    { from: 'wake_or_pulse_gate', to: 'observe_branch', when: 'unwoken_group' },
    { from: 'governance_gate', to: 'safety_gate', when: 'allow' },
    { from: 'governance_gate', to: 'halt', when: 'deny_or_wait' },
    { from: 'safety_gate', to: 'compile_working_memory', when: 'pass' },
    { from: 'safety_gate', to: 'slash_bypass_or_reason_loop', when: 'slash_command' },
    { from: 'safety_gate', to: 'halt', when: 'blocked' },
    { from: 'compile_working_memory', to: 'slash_bypass_or_reason_loop', when: 'reason_loop' },
    { from: 'slash_bypass_or_reason_loop', to: 'decorate_effects', when: 'effects_ready' },
    { from: 'decorate_effects', to: 'atomic_commit', when: 'decorated' },
];
const EDGES: readonly GraphEdgeSpec[] = Object.freeze(
  EDGE_SEEDS.map((edge) => Object.freeze({ ...edge })),
);

const TERMINAL_SEEDS: readonly GraphTerminalSpec[] = [
    {
      id: 'observe_branch',
      label: 'ObserveBranch',
      description: '未唤醒群旁听终点：静默写 meta.observed=true，不进入生成。',
    },
    { id: 'halt', label: 'Halt', description: '守卫拦截终点。' },
    { id: 'done', label: 'Done', description: '正常提交终点。' },
];
const TERMINALS: readonly GraphTerminalSpec[] = Object.freeze(
  TERMINAL_SEEDS.map((terminal) => Object.freeze({ ...terminal })),
);

const TOPOLOGY: GraphTopology = Object.freeze({
  version: 2,
  entry: 'ingest_enrich',
  nodes: NODES,
  edges: EDGES,
  terminals: TERMINALS,
});

const ROUTES: Record<GraphRoute, readonly (GraphNodeId | GraphTerminalId)[]> = {
  chat: [
    'ingest_enrich',
    'wake_or_pulse_gate',
    'governance_gate',
    'safety_gate',
    'compile_working_memory',
    'slash_bypass_or_reason_loop',
    'decorate_effects',
    'atomic_commit',
  ],
  pulse: [
    'ingest_enrich',
    'wake_or_pulse_gate',
    'governance_gate',
    'safety_gate',
    'compile_working_memory',
    'slash_bypass_or_reason_loop',
    'decorate_effects',
    'atomic_commit',
  ],
  replay: [
    'ingest_enrich',
    'wake_or_pulse_gate',
    'governance_gate',
    'safety_gate',
    'compile_working_memory',
    'slash_bypass_or_reason_loop',
    'decorate_effects',
    'atomic_commit',
  ],
  slash: [
    'ingest_enrich',
    'wake_or_pulse_gate',
    'governance_gate',
    'safety_gate',
    'slash_bypass_or_reason_loop',
    'decorate_effects',
    'atomic_commit',
  ],
  observe: ['ingest_enrich', 'wake_or_pulse_gate', 'observe_branch'],
};

const ROUTE_PATHS = Object.fromEntries(
  Object.entries(ROUTES).map(([route, path]) => [route, Object.freeze([...path])]),
) as Record<GraphRoute, readonly (GraphNodeId | GraphTerminalId)[]>;

export function validateGraphTopology(topology: GraphTopology): void {
  if (topology.nodes.length !== 8) throw new Error('graph must declare exactly 8 nodes');
  const nodeIds = new Set(topology.nodes.map((node) => node.id));
  if (!nodeIds.has(topology.entry)) throw new Error('graph entry missing');
  const terminalIds = new Set(topology.terminals.map((terminal) => terminal.id));
  for (const edge of topology.edges) {
    if (!nodeIds.has(edge.from)) throw new Error(`unknown edge source: ${edge.from}`);
    if (!nodeIds.has(edge.to as GraphNodeId) && !terminalIds.has(edge.to as GraphTerminalId)) {
      throw new Error(`unknown edge target: ${edge.to}`);
    }
  }
  const required = [
    'ingest_enrich->wake_or_pulse_gate',
    'wake_or_pulse_gate->observe_branch',
    'governance_gate->safety_gate',
    'safety_gate->compile_working_memory',
    'safety_gate->slash_bypass_or_reason_loop',
    'compile_working_memory->slash_bypass_or_reason_loop',
    'slash_bypass_or_reason_loop->decorate_effects',
    'decorate_effects->atomic_commit',
  ];
  const pairs = new Set(topology.edges.map((edge) => `${edge.from}->${edge.to}`));
  for (const pair of required) {
    if (!pairs.has(pair)) throw new Error(`graph missing edge: ${pair}`);
  }
  const bypass = topology.edges.some(
    (edge) =>
      edge.from === 'safety_gate' &&
      (edge.to === 'decorate_effects' || edge.to === 'atomic_commit'),
  );
  if (bypass) throw new Error('SafetyGate must not be bypassable');
}

export function createExplicitStateGraph(): ExplicitStateGraph {
  validateGraphTopology(TOPOLOGY);
  return {
    topology: TOPOLOGY,
    nodeIds: () => Object.freeze(TOPOLOGY.nodes.map((node) => node.id)),
    next(node: GraphNodeId): GraphNodeId | null {
      if (node === 'atomic_commit') return null;
      const byId: Partial<Record<GraphNodeId, GraphNodeId>> = {
        ingest_enrich: 'wake_or_pulse_gate',
        wake_or_pulse_gate: 'governance_gate',
        governance_gate: 'safety_gate',
        safety_gate: 'compile_working_memory',
        compile_working_memory: 'slash_bypass_or_reason_loop',
        slash_bypass_or_reason_loop: 'decorate_effects',
        decorate_effects: 'atomic_commit',
      };
      return byId[node] ?? null;
    },
    routePath: (route: GraphRoute) => ROUTE_PATHS[route] ?? ROUTE_PATHS.chat,
  };
}

/**
 * 已注册指令在 ingress 的控制面被消费，进入状态图的消息只按显式 skipMemory 判断。
 * 聊天正文可能以指令前缀起头，不能凭字符串形状跳过入账。
 */
export function shouldPersistImpulse(impulse: UnifiedImpulse): boolean {
  return impulse.skipMemory !== true;
}

/** Node 0：IngestAndEnrich。斜杠/skipMemory 不写 atoms；普通消息落 utterance，仅允许学习的回合建 FTS。 */
export function ingestAndEnrich(db: Database, impulse: UnifiedImpulse, personaId?: string, mediaShas: readonly string[] = [], learning = true): IngestResult {
  if (!shouldPersistImpulse(impulse)) {
    return { persisted: false, atomsAdded: 0, reason: 'skip_memory' };
  }
  const visibility = impulse.chatType === 'group' ? 'group_shared' : 'private';
  // atoms 落库与 FTS 必须同一事务：崩在两步之间会留下"有原子、召回不到"的幽灵消息。
  const write = db.transaction((): number => {
    const sessionOnly = !learning || impulse.meta?.sessionOnly === true
      || isMemoryRestricted(db, impulse.scopeKey, `${impulse.text}\n${impulse.enrichedText ?? ''}`);
    const info = db
      .prepare(
        `INSERT OR IGNORE INTO atoms
           (id, kind, scope_key, visibility, adapter_id, content, author_id, author_name,
            sender_role, message_id, enriched_text, media_sha256, meta, created_at, persona_id)
         VALUES (?, 'utterance', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        impulse.id,
        impulse.scopeKey,
        visibility,
        impulse.adapterId ?? null,
        impulse.text,
        impulse.senderId ?? null,
        impulse.senderName ?? null,
        impulse.senderRole ?? null,
        impulse.messageId ?? null,
        impulse.enrichedText ?? null,
        mediaShas[0] ?? null,
        JSON.stringify({ ...(impulse.meta ?? {}), impulseId: impulse.id,
          ...(impulse.quoted?.messageId && !impulse.meta?.replyToMessageId ? { replyToMessageId: impulse.quoted.messageId } : {}),
          ...(sessionOnly ? { sessionOnly: true } : {}),
          ...(mediaShas.length ? { inboundMediaShas: mediaShas } : {}),
          origin: impulse.kind === 'message' && impulse.senderId && impulse.meta?.origin === 'inbound' ? 'inbound' : 'synthetic' }),
        impulse.receivedAt,
        personaId ?? null,
      );
    if (!sessionOnly && info.changes > 0) {
      indexAtomFts(db, {
        seq: Number(info.lastInsertRowid),
        content: impulse.text,
        ...(impulse.enrichedText ? { enrichedText: impulse.enrichedText } : {}),
      });
    }
    return info.changes;
  });
  const changes = write();
  return { persisted: changes > 0, atomsAdded: changes, reason: 'persisted' };
}
