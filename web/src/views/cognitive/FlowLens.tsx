import * as React from 'react';
import {
  Background,
  BaseEdge,
  Controls,
  EdgeText,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  getBezierPath,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  fetchTopology, fetchTrace, fetchTraces, forkTrace,
  type ReplayOverrides, type StudioReplayResult, type StudioTopology, type StudioTrace,
} from '../../lib/studio-api';
import { formatScopeKey } from '../../lib/humanize';
import { friendlyError } from '../../lib/ui-errors';
import { ModelRoute } from './ModelRoute';
import type { ScopeSelection } from '../../lib/use-scope-selection';
import { emitToast as showToast } from '../../lib/use-toast';
import { Select } from '../../components/ui/coss';
import { Activity, GitBranch, History, ListOrdered, Play, RefreshCw, Search } from 'lucide-react';
import { ScopeField } from '../../components/ScopeField';
import { actionNames } from '../extensions/persona-preview';
import './diagnostic-lenses.css';

const OUTCOME_LABELS: Record<string, string> = {
  committed: '已回复', observed: '静默旁听', blocked: '已拦截', failed: '执行异常', replayed: '假设推演',
};
const NODE_LABELS: Record<string, string> = {
  ingest_enrich: '消息接收与解析',
  wake_or_pulse_gate: '唤醒与主动判断',
  governance_gate: '权限与频率校验',
  safety_gate: '安全与隐私校验',
  compile_working_memory: '组装工作记忆',
  slash_bypass_or_reason_loop: '指令分流与深度推理',
  decorate_effects: '回复润色与动作',
  atomic_commit: '提交动作与记录',
  observe_branch: '静默旁听', halt: '终止处理', done: '处理完成',
};
const ROUTE_OPTIONS = [
  { value: '', label: '全部路径' },
  { value: 'chat', label: '正常对话' },
  { value: 'observe', label: '静默旁听' },
  { value: 'pulse', label: '主动脉冲' },
  { value: 'slash', label: '快捷指令' },
  { value: 'replay', label: '假设推演' },
];
const OUTCOME_OPTIONS = [
  { value: '', label: '全部结果' },
  { value: 'committed', label: '已回复' },
  { value: 'observed', label: '静默旁听' },
  { value: 'blocked', label: '已拦截' },
  { value: 'failed', label: '执行异常' },
  { value: 'replayed', label: '假设推演' },
];
const ROUTE_LABELS: Record<string, string> = {
  chat: '正常对话', observe: '静默旁听', pulse: '主动脉冲', slash: '快捷指令', replay: '假设推演', blocked: '已拦截',
};
const PAGE_SIZE = 50;

type TelemetryStatus = 'idle' | 'pass' | 'observe' | 'block' | 'fail' | 'bypass';
interface TelemetryData extends Record<string, unknown> {
  label: string;
  index: number;
  status: TelemetryStatus;
  ms: number;
  ratio: number;
  summary: string;
  theme: 'light' | 'dark';
}
type TelemetryNodeType = Node<TelemetryData, 'telemetry'>;

const STATUS_META: Record<TelemetryStatus, { label: string; dot: string; ring: string; text: string; bar: string }> = {
  idle: { label: '未回放', dot: 'bg-[var(--coss-muted)]', ring: 'border-[var(--coss-border-strong)]', text: 'text-[var(--coss-muted)]', bar: 'bg-transparent' },
  pass: { label: '通过', dot: 'bg-emerald-600 dark:bg-emerald-400', ring: 'border-[var(--coss-border)]', text: 'text-emerald-700 dark:text-emerald-300', bar: 'bg-emerald-600 dark:bg-emerald-400' },
  observe: { label: '旁听', dot: 'bg-[#5b8a86]', ring: 'border-black/[0.09] dark:border-white/[0.1]', text: 'text-[#3f6360] dark:text-[#9fc4c0]', bar: 'bg-[#5b8a86]' },
  block: { label: '拦截', dot: 'bg-[#b04a4a]', ring: 'border-black/[0.09] dark:border-white/[0.1]', text: 'text-[#8f3a3a] dark:text-[#e8a3a3]', bar: 'bg-[#b04a4a]' },
  fail: { label: '异常', dot: 'bg-[#b45309]', ring: 'border-black/[0.09] dark:border-white/[0.1]', text: 'text-[#92400e] dark:text-[#fbbf7a]', bar: 'bg-[#b45309]' },
  bypass: { label: '跳过', dot: 'bg-[#8a8f98]', ring: 'border-black/[0.07] dark:border-white/[0.08]', text: 'text-zinc-500 dark:text-zinc-400', bar: 'bg-[#8a8f98]' },
};

function TelemetryNode({ data }: NodeProps<TelemetryNodeType>): React.JSX.Element {
  const meta = STATUS_META[data.status];
  return (
    <div className={`w-[196px] rounded-xl border bg-white/95 p-2.5 text-left shadow-sm backdrop-blur dark:bg-zinc-950/95 ${meta.ring} ${data.status === 'bypass' ? 'opacity-55' : ''}`}>
      <Handle type="target" position={Position.Top} className="!size-1.5 !border-0 !bg-zinc-400" />
      <div className="flex items-start justify-between gap-1.5">
        <div className="min-w-0">
          <p className="truncate text-[12px] font-semibold text-zinc-900 dark:text-zinc-100">
            {data.index > 0 ? `${data.index}. ` : ''}{data.label}
          </p>
          <p className="mt-0.5 line-clamp-1 text-[12px] text-zinc-500 dark:text-zinc-400">{data.summary}</p>
        </div>
        <span className={`mt-0.5 size-2 shrink-0 rounded-full ${meta.dot}`} />
      </div>
      <div className="mt-1.5 flex items-center justify-between text-[12px]">
        <span className={meta.text}>{meta.label}</span>
        <span className="font-mono text-zinc-500 dark:text-zinc-400">{data.ms > 0 ? `${data.ms} ms` : '—'}</span>
      </div>
      <div className="mt-1 h-1 overflow-hidden rounded-full bg-zinc-200/80 dark:bg-zinc-800">
        <div className={`h-full rounded-full ${meta.bar}`} style={{ width: `${Math.max(2, Math.min(100, data.ratio * 100))}%` }} />
      </div>
      <Handle type="source" position={Position.Bottom} className="!size-1.5 !border-0 !bg-zinc-400" />
    </div>
  );
}

const NODE_TYPES = { telemetry: TelemetryNode };

const EDGE_LABELS: Record<string, string> = {
  ...Object.fromEntries(Object.entries(actionNames).map(([key, label]) => [`social:${key}`, label])),
  'social_route:casual': '轻量闲聊', 'social_route:normal': '普通对话', 'social_route:task': '认真办事',
  addressed_elsewhere: '正在和其他群友说话', social_delivery_failed: '未确认投递成功',
  not_eligible: '本群当前不满足临场参与条件', persona_quiet: '人格要求不主动发言',
  invalid_timezone: '请核对时区设置', transport_changed: '连接或账号已变化', source_unavailable: '无法核实现场或成员许可',
  policy_or_window: '不符合当前策略或已错过时机', guard_or_window: '守卫未放行或时机已过',
  turn_rule: '回合规则或现场有变化', judge_or_window: '未通过发言评估或已错过时机',
  no_generator: '没有可用的生成方式', model_silent: '模型选择不发言或未给出有效短句',
  outbound_review: '候选回复未通过发送检查', decision_changed: '发送前规则或许可已变化',
  scene_changed: '现场已变化', reaction_changed: '贴表情条件已变化', meme_changed: '素材或审核状态有变化',
  final_check: '最终发送检查未通过', opportunity_unavailable: '机会已取消或无法继续核实',
  always: '接收', wake: '唤醒', pass: '通过', blocked: '拦截', decorated: '准备提交',
  ok: '通过',
  woken: '已唤醒',
  unwoken_group: '群聊未唤醒',
  unwoken_group_observe: '群聊未唤醒，静默旁听',
  chat_wake_prefix: '已匹配聊天唤醒前缀',
  chat_wake_prefix_required: '缺少聊天唤醒前缀',
  empty_chat_wake_prefix: '只有聊天唤醒前缀，缺少正文',
  slash_command: '斜杠指令',
  allow: '放行',
  deny_or_wait: '拦截或等待',
  effects_ready: '动作就绪',
  four_segment_prefix_ready: '上下文就绪',
  sensitive_words: '敏感词',
  session_deny: '会话拒绝',
  reason_loop: '推理循环',
};

function edgeLabel(when: string): string {
  return EDGE_LABELS[when] ?? when;
}

function outcomeLabel(outcome: string): string { return OUTCOME_LABELS[outcome] ?? outcome; }
function nodeLabel(node: string): string { return NODE_LABELS[node] ?? node; }
function routeLabel(route: string): string { return ROUTE_LABELS[route] ?? route; }
function shortId(id: string, size = 10): string { return id.length > size ? `${id.slice(0, size)}…` : id; }
function formatTime(value: number): string { return new Date(value).toLocaleString('zh-CN', { hour12: false }); }
function isFailureOutcome(outcome: string | undefined): boolean {
  return outcome === 'failed' || outcome === 'blocked';
}
const EFFECT_LABELS: Record<string, string> = {
  reply: '回复',
  react: '表情',
  image: '图片',
  file: '文件',
  recall: '记忆检索',
  distill: '记忆整理',
};

const SLASH_EDGE_LABEL_OFFSET_Y = -70;

function OffsetLabelEdge(props: EdgeProps): React.JSX.Element {
  const [path, labelX, labelY] = getBezierPath({
    sourceX: props.sourceX,
    sourceY: props.sourceY,
    sourcePosition: props.sourcePosition,
    targetX: props.targetX,
    targetY: props.targetY,
    targetPosition: props.targetPosition,
  });
  const offsetY = Number((props.data as { labelOffsetY?: number } | undefined)?.labelOffsetY ?? 0);
  return (
    <>
      <BaseEdge path={path} style={props.style} interactionWidth={20} />
      {props.label ? (
        <EdgeText
          x={labelX}
          y={labelY + offsetY}
          label={String(props.label)}
          labelStyle={props.labelStyle}
          labelBgStyle={props.labelBgStyle}
          labelBgPadding={[2, 4]}
          labelBgBorderRadius={3}
        />
      ) : null}
    </>
  );
}

const EDGE_TYPES = { offsetLabel: OffsetLabelEdge };

function effectSummary(effects: StudioTrace['effects']): string {
  if (!effects || effects.length === 0) return '无附加动作';
  return effects
    .map((effect) => `${EFFECT_LABELS[effect.type] ?? effect.type}${effect.ok ? '成功' : '失败'}`)
    .join(' · ');
}
function routeTone(route: string): string {
  if (route === 'blocked') return 'bg-rose-100 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300';
  if (route === 'observe') return 'bg-sky-100 text-sky-700 dark:bg-sky-950/50 dark:text-sky-300';
  return 'bg-teal-100 text-teal-800 dark:bg-teal-950/50 dark:text-teal-300';
}

/** 空字符串阻止请求；只有用户明确选择全部时才省略范围参数。 */
export function traceScope(mode: 'current' | 'all', key: string): string | undefined {
  return mode === 'all' ? undefined : key.trim();
}

export function FlowLens({ theme, scope }: { theme: 'light' | 'dark'; scope: ScopeSelection }): React.JSX.Element {
  const [scopeMode, setScopeMode] = React.useState<'current' | 'all'>('current');
  const [revision, refresh] = React.useReducer((n: number) => n + 1, 0);
  const effectiveScope = traceScope(scopeMode, scope.scopeKey);
  return <section className="dx" data-lens="flow">
    <header className="dx-head">
      <h2>决策链路</h2>
      <div className="dx-scope">
          <Select
            selectSize="sm"
            wrapperClassName="w-32"
            className="h-8 rounded-xl text-[12px]"
            aria-label="对话空间范围"
            value={scopeMode}
            onValueChange={(next) => setScopeMode(next === 'all' ? 'all' : 'current')}
          >
            <option value="current">当前对话空间</option>
            <option value="all">全部对话空间</option>
          </Select>
          {scopeMode === 'current' ? <ScopeField compact scopes={scope.scopes} value={scope.scopeKey}
            onChange={scope.setScopeKey} loading={scope.loading} error={scope.error} manual={scope.manual}
            onManualChange={scope.setManual} reloadTitle="刷新会话与决策记录" onReload={() => { scope.reload(); refresh(); }} />
            : <button className="dx-btn" onClick={refresh}><RefreshCw size={14} />刷新</button>}
      </div>
    </header>
    <TraceWorkspace key={`${scopeMode}:${effectiveScope}`} theme={theme} effectiveScope={effectiveScope} revision={revision} />
  </section>;
}

function TraceWorkspace({ theme, effectiveScope, revision }: {
  theme: 'light' | 'dark'; effectiveScope: string | undefined; revision: number;
}): React.JSX.Element {
  const [mode, setMode] = React.useState<'timeline' | 'graph' | 'preview'>('timeline');
  const [graphError, setGraphError] = React.useState('');
  const request = React.useRef(0);
  const selection = React.useRef(0);
  const [topology, setTopology] = React.useState<StudioTopology['topology'] | null>(null);
  const [traces, setTraces] = React.useState<StudioTrace[]>([]);
  const [total, setTotal] = React.useState(0);
  const [selected, setSelected] = React.useState<StudioTrace | null>(null);
  const [detailNode, setDetailNode] = React.useState<string | undefined>();
  const [routeFilter, setRouteFilter] = React.useState('');
  const [outcomeFilter, setOutcomeFilter] = React.useState('');
  const [queryDraft, setQueryDraft] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [offset, setOffset] = React.useState(0);
  const [replayText, setReplayText] = React.useState('');
  const [replayAt, setReplayAt] = React.useState(false);
  const [replayReply, setReplayReply] = React.useState(false);
  const [preview, setPreview] = React.useState<StudioReplayResult | null>(null);
  const [loading, setLoading] = React.useState(effectiveScope !== '');
  const [traceLoading, setTraceLoading] = React.useState(false);
  const [forking, setForking] = React.useState(false);
  const [error, setError] = React.useState('');

  React.useEffect(() => {
    let cancelled = false;
    setGraphError('');
    fetchTopology()
      .then(({ topology }) => { if (!cancelled) setTopology(topology); })
      .catch((err: unknown) => { if (!cancelled) setGraphError(friendlyError(err)); });
    return () => { cancelled = true; };
  }, [revision]);

  const activate = React.useCallback((trace: StudioTrace | null) => {
    selection.current++;
    setSelected(trace);
    setPreview(null);
    setForking(false);
    setTraceLoading(false);
    setReplayText(trace?.impulse?.text ?? '');
    setReplayAt(trace?.impulse?.isAtBot === true);
    setReplayReply(trace?.impulse?.isReplyToBot === true);
    setDetailNode(undefined);
  }, []);

  const loadTraces = React.useCallback(async () => {
    const seq = ++request.current;
    activate(null);
    setTraces([]);
    setTotal(0);
    setError('');
    if (effectiveScope === '') { setLoading(false); return; }
    setLoading(true);
    try {
      const result = await fetchTraces({
        ...(effectiveScope ? { scopeKey: effectiveScope } : {}),
        ...(routeFilter ? { route: routeFilter } : {}),
        ...(outcomeFilter ? { outcome: outcomeFilter } : {}),
        ...(query ? { q: query } : {}),
        limit: PAGE_SIZE,
        offset,
      });
      if (!Array.isArray(result?.items) || !Number.isFinite(result.total)) throw new Error('决策链路列表响应格式无效');
      if (seq !== request.current) return;
      if (offset > 0 && result.total <= offset) {
        setOffset(Math.max(0, Math.floor((result.total - 1) / PAGE_SIZE) * PAGE_SIZE));
        return;
      }
      setTraces(result.items);
      setTotal(result.total);
      activate(result.items[0] ?? null);
    } catch (err) {
      if (seq === request.current) setError(friendlyError(err));
    } finally {
      if (seq === request.current) setLoading(false);
    }
  }, [effectiveScope, routeFilter, outcomeFilter, query, offset, activate]);

  React.useEffect(() => {
    void loadTraces();
    return () => { request.current++; selection.current++; };
  }, [loadTraces, revision]);

  const activeTrace = selected;
  const path = Array.isArray(activeTrace?.nodePath) ? activeTrace.nodePath : [];
  const timings = activeTrace?.parameters?.timings ?? {};
  const totalMs = Math.max(
    1,
    path.reduce((sum, id) => sum + (timings[id] ?? 0), 0)
      || (activeTrace ? activeTrace.finishedAt - activeTrace.startedAt : 0),
  );

  const statusOf = React.useCallback((nodeId: string): TelemetryStatus => {
    if (!activeTrace) return 'idle';
    if (!path.includes(nodeId)) return 'bypass';
    if (activeTrace.outcome === 'observed' && (nodeId === 'wake_or_pulse_gate' || nodeId === 'observe_branch')) return 'observe';
    const gate = activeTrace.gateDecisions?.find((item) => item.node === nodeId);
    if (gate && gate.allowed === false) return 'block';
    const isLast = path[path.length - 1] === nodeId;
    if (isLast && activeTrace.outcome === 'blocked') return 'block';
    if (isLast && activeTrace.outcome === 'failed') return 'fail';
    return 'pass';
  }, [activeTrace, path]);

  const nodes: Node[] = React.useMemo(() => {
    if (!topology) return [];
    const traceNodes = topology.nodes.map((node) => {
      const ms = Number(timings[node.id] ?? 0);
      const gate = activeTrace?.gateDecisions?.find((item) => item.node === node.id);
      const column = (node.index - 1) % 3;
      const row = Math.floor((node.index - 1) / 3);
      return {
        id: node.id,
        type: 'telemetry',
        position: { x: 50 + column * 234, y: 50 + row * 195 },
        data: {
          label: nodeLabel(node.id),
          index: node.index,
          status: statusOf(node.id),
          ms,
          ratio: ms / totalMs,
          summary: gate?.reason ? edgeLabel(gate.reason) : node.description,
          theme,
        } satisfies TelemetryData,
        draggable: false,
      } satisfies Node;
    });
    const terminalNodes = topology.terminals.map((terminal, index) => ({
      id: terminal.id,
      type: 'telemetry',
      position: { x: 50 + index * 224, y: 640 },
      data: {
        label: nodeLabel(terminal.id),
        index: 0,
        status: statusOf(terminal.id),
        ms: Number(timings[terminal.id] ?? 0),
        ratio: Number(timings[terminal.id] ?? 0) / totalMs,
        summary: terminal.description,
        theme,
      } satisfies TelemetryData,
      draggable: false,
    } satisfies Node));
    return [...traceNodes, ...terminalNodes];
  }, [topology, activeTrace, path, statusOf, theme, timings, totalMs]);

  const edges: Edge[] = React.useMemo(() => topology?.edges.map((edge) => {
    const active = path.includes(edge.from) && path.includes(edge.to);
    const fromIndex = path.indexOf(edge.from);
    const toIndex = path.indexOf(edge.to);
    const traveled = active && toIndex === fromIndex + 1;
    return {
      id: `${edge.from}-${edge.to}`,
      source: edge.from,
      target: edge.to,
      label: edgeLabel(edge.when),
      ...(edge.when === 'slash_command'
        ? { type: 'offsetLabel', data: { labelOffsetY: SLASH_EDGE_LABEL_OFFSET_Y } }
        : {}),
      animated: traveled,
      style: {
        stroke: traveled ? (theme === 'dark' ? '#2dd4bf' : '#0d9488') : (theme === 'dark' ? '#334155' : '#cbd5e1'),
        strokeWidth: traveled ? 2.4 : 1.3,
        strokeDasharray: traveled ? undefined : '5 5',
      },
      labelStyle: { fontSize: 12, fill: theme === 'dark' ? '#94a3b8' : '#475569' },
      labelBgStyle: { fill: theme === 'dark' ? '#090e1a' : '#ffffff', fillOpacity: 0.8 },
    } satisfies Edge;
  }) ?? [], [topology, path, theme]);

  const detail = React.useMemo(() => {
    if (!detailNode) return null;
    const node = topology?.nodes.find((item) => item.id === detailNode)
      ?? topology?.terminals.find((item) => item.id === detailNode);
    const gate = activeTrace?.gateDecisions?.find((item) => item.node === detailNode);
    return { node, gate, ms: timings[detailNode] };
  }, [detailNode, topology, activeTrace, timings]);

  const selectTrace = async (trace: StudioTrace) => {
    activate(trace);
    const seq = selection.current;
    setTraceLoading(true);
    try {
      const record = await fetchTrace(trace.id);
      if (seq === selection.current) activate(record);
    } catch (err) {
      if (seq === selection.current) showToast(`${friendlyError(err)} 请稍后重试或刷新页面。`, 'error');
    } finally {
      if (seq === selection.current) setTraceLoading(false);
    }
  };

  const runPreview = async () => {
    if (!selected) return;
    const seq = selection.current;
    setPreview(null);
    setForking(true);
    try {
      const overrides: ReplayOverrides = {
        ...(replayText.trim() && replayText.trim() !== (selected.impulse?.text ?? '') ? { text: replayText.trim() } : {}),
        isAtBot: replayAt,
        isReplyToBot: replayReply,
      };
      const result = await forkTrace(selected.id, overrides);
      if (seq !== selection.current) return;
      setPreview(result);
      showToast('推演完成：未调用模型，也未写入决策记录。', 'success');
    } catch (err) {
      if (seq !== selection.current) return;
      showToast(`${friendlyError(err)} 请稍后重试或刷新页面。`, 'error');
    } finally {
      if (seq === selection.current) setForking(false);
    }
  };

  const gateDeductions = (trace: StudioTrace | null): string => {
    const gates = (trace?.gateDecisions ?? []).filter((gate) => typeof gate.deduction === 'number');
    if (gates.length === 0) return '无扣分';
    return gates.map((gate) => `${nodeLabel(gate.node)} -${gate.deduction}`).join(' · ');
  };

  const inspector = detail && (
    <div className="dx-pad dx-detail">
      <div className="flex items-center justify-between gap-2">
        <p className="font-semibold text-zinc-900 dark:text-zinc-100">{nodeLabel(detailNode ?? '')}</p>
        <button type="button" className="rounded-lg px-2 py-0.5 text-[12px] text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-900" onClick={() => setDetailNode(undefined)}>收起</button>
      </div>
      <p className="text-zinc-500">{detail.node?.description}</p>
      {activeTrace && <div className="grid grid-cols-2 gap-1.5 text-[12px]">
        <span className="text-zinc-500">状态 <b className={STATUS_META[statusOf(detailNode ?? '')].text}>{STATUS_META[statusOf(detailNode ?? '')].label}</b></span>
        <span className="text-zinc-500">耗时 <b>{detail.ms === undefined ? '—' : `${detail.ms} ms`}</b></span>
        <span className="text-zinc-500">占比 <b>{detail.ms === undefined ? '—' : `${((detail.ms / totalMs) * 100).toFixed(1)}%`}</b></span>
        <span className="text-zinc-500">输入 / 输出 <b>{activeTrace?.promptTokens ?? 0} / {activeTrace?.completionTokens ?? 0}</b></span>
      </div>}
      {detail.gate && (
        <p className={`rounded-xl p-2 text-[12px] ${
          detail.gate.allowed
            ? 'bg-teal-50 text-teal-800 dark:bg-teal-950/40 dark:text-teal-300'
            : activeTrace?.outcome === 'observed'
              ? 'bg-sky-50 text-sky-700 dark:bg-sky-950/40 dark:text-sky-300'
              : 'bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300'
        }`}>
          {activeTrace?.outcome === 'observed'
            ? '旁听判断：群聊未唤醒，已静默旁听'
            : `规则判断：${detail.gate.allowed ? '放行' : '拦截'} · ${edgeLabel(detail.gate.reason ?? '—')}`}
          {typeof detail.gate.deduction === 'number' ? ` · 扣分 ${detail.gate.deduction}` : ''}
        </p>
      )}
      {activeTrace && <details>
        <summary className="cursor-pointer text-[12px] text-zinc-500">查看完整原始数据（JSON）</summary>
        <pre className="mt-1.5 max-h-60 overflow-auto rounded-xl bg-zinc-50 p-2.5 text-[12px] leading-relaxed dark:bg-zinc-900">{JSON.stringify(activeTrace, null, 2)}</pre>
      </details>}
    </div>
  );

  const filtered = Boolean(query || routeFilter || outcomeFilter);
  const reset = () => { setQueryDraft(''); setQuery(''); setRouteFilter(''); setOutcomeFilter(''); setOffset(0); };
  const graph = mode === 'graph' || !activeTrace;
  return (
    <div className="dx-panel dx-flow">
      <aside className="dx-rail">
        <div className="dx-row"><h3><History size={16} />决策记录</h3><span>共 {total} 条</span></div>
        <form className="dx-search" onSubmit={event => { event.preventDefault(); setQuery(queryDraft.trim()); setOffset(0); }}>
          <input aria-label="关键词筛选" maxLength={200} placeholder="搜索消息、路径或错误" value={queryDraft}
            onChange={event => setQueryDraft(event.target.value)} />
          <button aria-label="搜索决策记录" className="dx-btn"><Search size={15} /></button>
        </form>
        <div className="dx-filters">
          <Select
            selectSize="sm"
            wrapperClassName="min-w-0"
            className="h-8 rounded-xl text-[12px]"
            aria-label="路径筛选"
            value={routeFilter}
            onValueChange={value => { setRouteFilter(value); setOffset(0); }}
          >
            {ROUTE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </Select>
          <Select
            selectSize="sm"
            wrapperClassName="min-w-0"
            className="h-8 rounded-xl text-[12px]"
            aria-label="结果筛选"
            value={outcomeFilter}
            onValueChange={value => { setOutcomeFilter(value); setOffset(0); }}
          >
            {OUTCOME_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </Select>
          <button type="button" className="dx-btn" onClick={reset}>重置</button>
        </div>
        <div className="dx-records" key={`${offset}:${query}:${outcomeFilter}:${routeFilter}`}>
          {loading ? <p className="dx-note" role="status">正在加载决策记录…</p> : error ? (
            <div className="dx-alert" role="alert">{error}<button className="dx-btn" onClick={() => void loadTraces()}>重试</button></div>
          ) : !traces.length && <div className="dx-empty">
            <Activity size={23} />
            <strong>{effectiveScope === '' ? '尚未选择会话' : filtered ? '没有匹配的记录' : '暂无决策记录'}</strong>
            <p>{effectiveScope === '' ? '选择一个对话空间，或明确切换到全部对话空间。' : filtered ? '试试其他关键词或重置筛选。' : '完成一轮对话后刷新，即可回放每步判断。'}</p>
          </div>}
          {traces.map((trace) => {
            const isActive = selected?.id === trace.id;
            return (
              <button
                key={trace.id}
                type="button"
                className="dx-record" aria-pressed={isActive}
                onClick={() => void selectTrace(trace)}
              >
                <span className="flex flex-wrap items-center gap-1.5">
                  <span className={`rounded px-1.5 py-0.5 text-[12px] font-medium ${routeTone(trace.route)}`}>
                    {routeLabel(trace.route)}
                  </span>
                  <span className="rounded bg-black/[0.04] px-1.5 py-0.5 text-[12px] text-zinc-600 dark:bg-white/[0.06] dark:text-zinc-300">
                    {outcomeLabel(trace.outcome)}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-zinc-900 dark:text-zinc-100">{trace.impulse?.text || shortId(trace.impulseId)}</span>
                </span>
                <span className="mt-1 block truncate text-[12px] text-zinc-500 dark:text-zinc-400">
                  {formatScopeKey(trace.scopeKey).label} · {formatTime(trace.startedAt)} · 缓存命中 {trace.cachedTokens}
                </span>
                {trace.error && (
                  <span className={`mt-0.5 block truncate text-[12px] ${
                    isFailureOutcome(trace.outcome)
                      ? 'text-rose-600 dark:text-rose-400'
                      : 'text-sky-700 dark:text-sky-300'
                  }`}>
                    {isFailureOutcome(trace.outcome)
                      ? `异常信息：${trace.error}`
                      : `原因：${edgeLabel(trace.error)}`}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {total > PAGE_SIZE && <div className="dx-row dx-pages">
          <button type="button" className="rounded-lg border border-zinc-200 px-2.5 py-1 disabled:opacity-40 dark:border-zinc-700" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>上一页</button>
          <span>{total === 0 ? '0' : `${offset + 1}–${Math.min(offset + PAGE_SIZE, total)}`} / {total}</span>
          <button type="button" className="rounded-lg border border-zinc-200 px-2.5 py-1 disabled:opacity-40 dark:border-zinc-700" disabled={offset + PAGE_SIZE >= total} onClick={() => setOffset(offset + PAGE_SIZE)}>下一页</button>
        </div>}
      </aside>
      <div className="dx-main">
        <div className="dx-switch">
          <button aria-pressed={!graph && mode === 'timeline'} disabled={!activeTrace} onClick={() => setMode('timeline')}><ListOrdered size={15} />执行时间线</button>
          <button aria-pressed={graph} onClick={() => setMode('graph')}><GitBranch size={15} />流程图</button>
          <button aria-pressed={!graph && mode === 'preview'} disabled={!activeTrace} onClick={() => setMode('preview')}><Play size={15} />假设推演</button>
        </div>
        {graphError && <div className="dx-alert" role="alert">流程图加载失败：{graphError}</div>}
        {activeTrace && <div className="dx-pad dx-summary">
          <div className="dx-row"><h3>{outcomeLabel(activeTrace.outcome)} · {routeLabel(activeTrace.route)}</h3>
            <span>{formatTime(activeTrace.startedAt)} · {Math.max(0, activeTrace.finishedAt - activeTrace.startedAt)} ms</span>
          </div>
          <p className="dx-message">{activeTrace.impulse?.text || shortId(activeTrace.impulseId)}</p>
          <p className="dx-note">{formatScopeKey(activeTrace.scopeKey).label} · {activeTrace.personaId && activeTrace.personaId !== 'default' ? activeTrace.personaId : '默认人格'} · 缓存命中 {activeTrace.cachedTokens} token</p>
            <ModelRoute value={activeTrace.parameters?.modelRoute} />
            {activeTrace.gateDecisions?.filter(gate => gate.reason?.startsWith('social:')).map(gate => (
              <p className="dx-note" key={gate.reason}>临场判断：{edgeLabel(gate.reason!)} · {edgeLabel(String(gate.detail?.reason ?? ''))}</p>
            ))}
            {activeTrace.error && !activeTrace.gateDecisions?.some(gate => gate.reason?.startsWith('social:') && activeTrace.outcome === 'observed') && (
              <p className={`rounded-xl border px-2.5 py-1.5 text-[12px] ${
                isFailureOutcome(activeTrace.outcome)
                  ? 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300'
                  : 'border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-900/60 dark:bg-sky-950/40 dark:text-sky-300'
              }`}>
                {isFailureOutcome(activeTrace.outcome)
                  ? `异常信息：${activeTrace.error}`
                  : `原因：${edgeLabel(activeTrace.error)}`}
              </p>
            )}
            <p className="text-[12px] text-zinc-500">规则扣分：{gateDeductions(activeTrace)} · 产生动作：{effectSummary(activeTrace.effects)}</p>
        </div>}
        {!activeTrace && !loading && <p className="dx-note dx-pad">当前展示系统流程，选择决策记录后可查看实际执行路径。</p>}
        {mode === 'timeline' && activeTrace && <ol className="dx-timeline" data-testid="flow-timeline">
          {!path.length && <li className="dx-note">这条记录没有节点轨迹。</li>}
          {path.map((id, i) => {
            const gate = activeTrace.gateDecisions?.find(g => g.node === id);
            const status = STATUS_META[statusOf(id)];
            const ms = timings[id];
            return <li key={`${id}:${i}`}>
              <button aria-pressed={detailNode === id} onClick={() => setDetailNode(detailNode === id ? undefined : id)}>
                <b>{i + 1}</b><span>{nodeLabel(id)}{gate?.reason && <small>{edgeLabel(gate.reason)}</small>}</span>
                <span className={status.text}>{status.label}</span>
                <i><span style={{ width: `${Math.min(100, (ms ?? 0) / totalMs * 100)}%` }} /></i>
                <span>{ms === undefined ? '—' : `${ms} ms`}</span>
              </button>
              {detailNode === id && inspector}
            </li>;
          })}
        </ol>}
        {graph && <div className="dx-canvas">
        {topology ? (
          <ReactFlowProvider>
          <ReactFlow
            data-testid="flow-canvas"
            nodes={nodes}
            edges={edges}
            nodeTypes={NODE_TYPES}
            edgeTypes={EDGE_TYPES}
            fitView
            minZoom={0.35}
            maxZoom={1.5}
            nodesDraggable={false}
            nodesConnectable={false}
            elementsSelectable
            onNodeClick={(_event, node) => setDetailNode(node.id)}
          >
            <Background color={theme === 'dark' ? '#1e293b' : '#cbd5e1'} gap={24} />
            <Controls showInteractive={false} />
            <MiniMap
              pannable
              zoomable
              nodeColor={(node) => {
                const status = (node.data as TelemetryData | undefined)?.status ?? 'bypass';
                return status === 'pass' ? '#14b8a6' : status === 'block' ? '#f43f5e' : status === 'fail' ? '#f59e0b' : status === 'observe' ? '#0ea5e9' : (theme === 'dark' ? '#334155' : '#cbd5e1');
              }}
              maskColor={theme === 'dark' ? 'rgba(8,11,18,0.72)' : 'rgba(248,250,252,0.72)'}
              style={{ width: 150, height: 100, background: theme === 'dark' ? '#0f141f' : '#ffffff', border: `1px solid ${theme === 'dark' ? '#1e293b' : '#e2e8f0'}` }}
            />
          </ReactFlow>
          </ReactFlowProvider>
        ) : (
          <div className="flex h-full items-center justify-center text-[13px] text-zinc-500">
            {graphError ? '决策流程图暂不可用。' : '正在绘制决策流程图…'}
          </div>
        )}
        </div>}
        {graph && inspector}
        {mode === 'preview' && activeTrace && <div className="dx-pad space-y-3" data-testid="flow-replay">
          <fieldset disabled={forking || traceLoading} className="min-w-0 space-y-3" onChange={() => setPreview(null)}>
          <div>
            <p className="font-semibold text-zinc-900 dark:text-zinc-100">修改条件后对比原记录</p>
            <p className="mt-0.5 text-[12px] text-zinc-500">不调用模型，只回放规则与工作记忆，不写决策记录</p>
          </div>
          <textarea aria-label="改写测试消息" maxLength={4000} rows={3}
            className="w-full rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-[13px] outline-none focus:border-teal-500 dark:border-zinc-700 dark:bg-zinc-900"
            placeholder="改写测试消息（留空则沿用原消息）"
            value={replayText}
            onChange={(event) => setReplayText(event.target.value)}
          />
          <div className="flex flex-wrap items-center gap-3 text-[12px] text-zinc-600 dark:text-zinc-300">
            <label className="inline-flex items-center gap-1.5"><input type="checkbox" className="accent-teal-600" checked={replayAt} onChange={(event) => setReplayAt(event.target.checked)} /> 模拟 @机器人</label>
            <label className="inline-flex items-center gap-1.5"><input type="checkbox" className="accent-teal-600" checked={replayReply} onChange={(event) => setReplayReply(event.target.checked)} /> 模拟引用回复</label>
          </div>
          <button
            type="button"
            className="dx-btn dx-primary"
            onClick={() => void runPreview()}
            disabled={forking || !selected}
          >
            {forking ? '预演中…' : '运行假设推演'}
          </button>
          </fieldset>

          {preview && (
            <div className="space-y-2 border-t border-teal-200/70 pt-2.5 dark:border-teal-900/40">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className={`rounded-full px-2 py-0.5 text-[12px] ${routeTone(preview.diffSummary.originalRoute)}`}>原 {routeLabel(preview.diffSummary.originalRoute)}</span>
                <span className="text-[12px] text-zinc-400">→</span>
                <span className={`rounded-full px-2 py-0.5 text-[12px] ${routeTone(preview.predictedRoute)}`}>预演 {routeLabel(preview.predictedRoute)}</span>
                {preview.diffSummary.routeChanged && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[12px] text-amber-700 dark:bg-amber-950/50 dark:text-amber-300">路径变化</span>}
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="rounded-xl border border-zinc-200/80 bg-white/80 p-2 dark:border-zinc-800 dark:bg-zinc-950/50">
                  <p className="mb-1 text-[12px] font-medium text-zinc-500">原记录</p>
                  <p className="text-[12px]">记忆命中 <b>{preview.diffSummary.originalRecallHits}</b></p>
                  <p className="mt-1 whitespace-pre-wrap text-[12px] text-zinc-500">
                    {(preview.diffSummary.gateDiffs ?? []).map((diff) => `${nodeLabel(diff.node)}: ${diff.original ? `${diff.original.allowed ? '通过' : '拦截'} ${edgeLabel(diff.original.reason ?? '')}` : '未执行'}`).join('\n')}
                  </p>
                </div>
                <div className="rounded-xl border border-zinc-200/80 bg-white/80 p-2 dark:border-zinc-800 dark:bg-zinc-950/50">
                  <p className="mb-1 text-[12px] font-medium text-zinc-500">预演结果</p>
                  <p className="text-[12px]">记忆命中 <b>{preview.diffSummary.previewRecallHits}</b>（Δ{preview.diffSummary.recallDelta >= 0 ? '+' : ''}{preview.diffSummary.recallDelta}）</p>
                  <p className="mt-1 whitespace-pre-wrap text-[12px] text-zinc-500">
                    {preview.gateDecisions.map((gate) => `${nodeLabel(gate.node)}: ${gate.allowed ? '通过' : '拦截'} ${edgeLabel(gate.reason ?? '')}${typeof gate.deduction === 'number' ? ` -${gate.deduction}` : ''}`).join('\n')}
                  </p>
                </div>
              </div>
              <div>
                <p className="mb-1 text-[12px] font-medium text-zinc-500">上下文估算（按字符数折算）</p>
                <div className="space-y-0.5">
                  {preview.diffSummary.segments.map((segment) => (
                    <p key={segment.index} className="flex items-center justify-between text-[12px]">
                      <span>{segment.index}. {segment.name}</span>
                      <span className="font-mono text-zinc-500">
                        {segment.originalChars} → {segment.previewChars} 字
                        <span className={segment.deltaChars === 0 ? 'text-zinc-400' : segment.deltaChars > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-teal-600 dark:text-teal-400'}>
                          {' '}({segment.deltaChars >= 0 ? '+' : ''}{segment.deltaChars})
                        </span>
                      </span>
                    </p>
                  ))}
                </div>
              </div>
              {preview.recallHits.length > 0 && (
                <div>
                  <p className="mb-1 text-[12px] font-medium text-zinc-500">预演召回命中</p>
                  <div className="max-h-24 space-y-0.5 overflow-y-auto">
                    {preview.recallHits.slice(0, 8).map((hit) => (
                      <p key={hit.atomId} className="truncate text-[12px] text-zinc-500">
                        <span className="font-mono">{hit.score.toFixed(3)}</span> · {hit.content}
                      </p>
                    ))}
                  </div>
                </div>
              )}
              {preview.compileError && <p className="text-[12px] text-amber-600 dark:text-amber-400">编译提示：{preview.compileError}</p>}
              <details>
                <summary className="cursor-pointer text-[12px] text-zinc-500">推演说明</summary>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[12px] text-zinc-500">
                  {preview.assumptions.map((item) => <li key={item}>{item}</li>)}
                </ul>
              </details>
            </div>
          )}
        </div>}
      </div>
    </div>
  );
}
