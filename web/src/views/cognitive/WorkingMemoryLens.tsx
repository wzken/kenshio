import * as React from 'react';
import { Plus, Search, Trash2 } from 'lucide-react';
import {
  deleteCoreBlock,
  fetchCoreBlocks, fetchFollowups, fetchMetrics, fetchProactive, recallSandbox, saveCoreBlock,
  type StudioCoreBlock, type StudioFollowup, type StudioMetrics, type StudioProactive, type StudioRecallResult,
} from '../../lib/studio-api';
import { formatScopeKey, formatVisibility } from '../../lib/humanize';
import { defaultClaimVisibility } from '../../lib/claim-visibility';
import { friendlyError, isApiStatus } from '../../lib/ui-errors';
import type { ScopeSelection } from '../../lib/use-scope-selection';
import { emitToast as showToast } from '../../lib/use-toast';
import { ScopeField } from '../../components/ScopeField';
import { Modal, Select } from '../../components/ui/coss';
import { ProactiveConfigCard } from './ProactiveConfigCard';

const PATH_LABELS: Record<string, string> = {
  fts: '全文关键词',
  hot: '热语义向量',
  cold: '冷语义向量',
  graph: '星图关联扩散',
  alias: '成员别名匹配',
  time: '时间区间匹配',
};
const PATH_COLORS: Record<string, { bar: string; badge: string }> = {
  fts: { bar: 'bg-[var(--coss-brand)]', badge: 'bg-[var(--coss-brand-soft)] text-[var(--coss-brand-fg)]' },
  hot: { bar: 'bg-[#a98452]', badge: 'bg-[#a98452]/12 text-[#7c5c33] dark:bg-[#a98452]/20 dark:text-[#d8b98d]' },
  cold: { bar: 'bg-[#5b8a86]', badge: 'bg-[#5b8a86]/12 text-[#3f6360] dark:bg-[#5b8a86]/20 dark:text-[#9fc4c0]' },
  graph: { bar: 'bg-[#8a8f98]', badge: 'bg-black/[0.06] text-zinc-600 dark:bg-white/[0.08] dark:text-zinc-300' },
  alias: { bar: 'bg-[#b45309]', badge: 'bg-[#b45309]/10 text-[#92400e] dark:bg-[#b45309]/20 dark:text-[#fbbf7a]' },
  time: { bar: 'bg-[#736b9b]', badge: 'bg-[#736b9b]/12 text-[#534a79] dark:bg-[#736b9b]/20 dark:text-[#bdb3e4]' },
};
/** 四段上下文只用一套低饱和色：深青 → 灰青 → 赭石 → 中性灰。 */
const SEGMENT_COLORS = [
  { bar: 'bg-[var(--coss-brand)]', hex: 'var(--coss-brand)' },
  { bar: 'bg-[#5b8a86]', hex: '#5b8a86' },
  { bar: 'bg-[#a98452]', hex: '#a98452' },
  { bar: 'bg-[#8a8f98]', hex: '#8a8f98' },
];
const FOLLOWUP_LABELS: Record<string, string> = {
  pending: '待跟进', sent: '已发送', replied: '已回复', ignored: '已忽略', cancelled: '已取消',
};
const CORE_BLOCK_KEY_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

function pathLabel(path: string): string { return PATH_LABELS[path] ?? path; }
function followupLabel(status: string): string { return FOLLOWUP_LABELS[status] ?? status; }
function fmtPct(value: number): string { return `${(value * 100).toFixed(1)}%`; }

const TREND_WIDTH = 720;
const TREND_HEIGHT = 236;
const TREND_PAD = { top: 18, right: 14, bottom: 24, left: 42 };

interface TrendSeries {
  samples: StudioMetrics['samples'];
  segments: Array<{ index: number; name: string; color: string }>;
}

function TrendChart({ samples, segments }: TrendSeries): React.JSX.Element {
  const visible = samples.slice(-36);
  const innerW = TREND_WIDTH - TREND_PAD.left - TREND_PAD.right;
  const innerH = TREND_HEIGHT - TREND_PAD.top - TREND_PAD.bottom;
  const tokenTotals = visible.map((sample) =>
    (sample.segmentTokens ?? []).reduce((sum, segment) => sum + (segment.tokens || 0), 0),
  );
  const maxValue = Math.max(1, ...tokenTotals, ...visible.map((sample) => sample.cachedTokens || 0));
  const xAt = (index: number) =>
    TREND_PAD.left + (visible.length <= 1 ? innerW / 2 : (innerW * index) / (visible.length - 1));
  const yAt = (value: number) =>
    TREND_PAD.top + innerH * (1 - Math.max(0, Math.min(1, value / maxValue)));
  const cumulative = visible.map((sample) => {
    let sum = 0;
    return segments.map((segment) => {
      sum += sample.segmentTokens?.[segment.index - 1]?.tokens ?? 0;
      return { bottom: sum - (sample.segmentTokens?.[segment.index - 1]?.tokens ?? 0), top: sum };
    });
  });
  const linePoints = visible
    .map((sample, index) => `${xAt(index).toFixed(1)},${yAt(sample.cachedTokens || 0).toFixed(1)}`)
    .join(' ');
  const lastIndex = visible.length - 1;

  return (
    <svg
      role="img"
      aria-label="四段工作记忆与前缀缓存命中趋势"
      viewBox={`0 0 ${TREND_WIDTH} ${TREND_HEIGHT}`}
      className="h-[240px] w-full overflow-visible"
      data-testid="wm-trend-chart"
    >
      {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
        const y = TREND_PAD.top + innerH * (1 - ratio);
        return (
          <g key={ratio}>
            <line
              x1={TREND_PAD.left}
              x2={TREND_WIDTH - TREND_PAD.right}
              y1={y}
              y2={y}
              className="stroke-zinc-200/80 dark:stroke-zinc-800/80"
              strokeWidth="1"
            />
            <text x={TREND_PAD.left - 8} y={y + 3.5} textAnchor="end" className="fill-zinc-400 text-[10px]">
              {Math.round(maxValue * ratio).toLocaleString()}
            </text>
          </g>
        );
      })}
      {segments.map((segment, segmentIndex) => {
        const upper = cumulative
          .map((stack, index) => `${xAt(index).toFixed(1)},${yAt(stack[segmentIndex]?.top ?? 0).toFixed(1)}`)
          .join(' L ');
        const lower = cumulative
          .map((stack, index) => `${xAt(index).toFixed(1)},${yAt(stack[segmentIndex]?.bottom ?? 0).toFixed(1)}`)
          .reverse()
          .join(' L ');
        return (
          <path
            key={segment.index}
            d={`M ${upper} L ${lower} Z`}
            fill={`url(#wm-seg-${segment.index})`}
            className="opacity-90"
          />
        );
      })}
      <defs>
        {segments.map((segment) => (
          <linearGradient key={segment.index} id={`wm-seg-${segment.index}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={segment.color} stopOpacity="0.9" />
            <stop offset="100%" stopColor={segment.color} stopOpacity="0.52" />
          </linearGradient>
        ))}
      </defs>
      {visible.length > 1 && (
        <polyline
          points={linePoints}
          fill="none"
          className="stroke-amber-600 dark:stroke-amber-400"
          strokeWidth="2"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      )}
      {visible.map((sample, index) => (
        <g key={`${sample.startedAt}-${index}`}>
          <rect
            x={xAt(index) - innerW / Math.max(1, visible.length) / 2}
            y={TREND_PAD.top}
            width={Math.max(6, innerW / Math.max(1, visible.length))}
            height={innerH}
            fill="transparent"
          >
            <title>
              {new Date(sample.startedAt).toLocaleString('zh-CN', { hour12: false })}
              {`\n四段估算 ${tokenTotals[index]} tokens`}
              {`\n前缀缓存命中 ${sample.cachedTokens ?? 0} / ${sample.promptTokens ?? 0}`}
            </title>
          </rect>
          {index === 0 || index === lastIndex ? (
            <text
              x={xAt(index)}
              y={TREND_HEIGHT - 6}
              textAnchor={index === 0 ? 'start' : 'end'}
              className="fill-zinc-400 text-[10px]"
            >
              {new Date(sample.startedAt).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })}
            </text>
          ) : null}
        </g>
      ))}
      {visible.length > 0 && (
        <circle
          cx={xAt(lastIndex)}
          cy={yAt(visible[lastIndex]?.cachedTokens || 0)}
          r="3.5"
          className="fill-amber-600 dark:fill-amber-400"
        />
      )}
    </svg>
  );
}

function CacheGauge({ ratio }: { ratio: number }): React.JSX.Element {
  const percent = Math.max(0, Math.min(100, ratio * 100));
  const point = (degrees: number): [number, number] => {
    const radians = (degrees * Math.PI) / 180;
    return [64 + 50 * Math.cos(radians), 62 - 50 * Math.sin(radians)];
  };
  const [startX, startY] = point(220);
  const [endX, endY] = point(-40);
  const arc = `M ${startX.toFixed(2)} ${startY.toFixed(2)} A 50 50 0 1 1 ${endX.toFixed(2)} ${endY.toFixed(2)}`;

  return (
    <svg
      role="img"
      aria-label={`最近一轮缓存命中率 ${percent.toFixed(1)}%`}
      viewBox="0 0 128 112"
      className="h-[118px] w-full"
      data-testid="wm-gauge"
    >
      <path d={arc} fill="none" strokeWidth="11" strokeLinecap="round" pathLength={100}
        className="stroke-zinc-200 dark:stroke-zinc-800" />
      <path d={arc} fill="none" strokeWidth="11" strokeLinecap="round" pathLength={100}
        strokeDasharray={`${percent} 100`} className="stroke-teal-600 transition-[stroke-dasharray] duration-500 dark:stroke-teal-400" />
      <text x="64" y="60" textAnchor="middle" className="fill-zinc-900 text-[24px] font-semibold dark:fill-zinc-50">
        {percent.toFixed(1)}%
      </text>
      <text x="64" y="80" textAnchor="middle" className="fill-zinc-500 text-[10px] dark:fill-zinc-400">
        缓存命中率
      </text>
    </svg>
  );
}

interface BlockDraft {
  mode: 'create' | 'edit';
  key: string;
  label: string;
  visibility: string;
  content: string;
  metaText: string;
}

interface ConfirmState {
  title: string;
  message: string;
  confirmText: string;
  run: () => Promise<void> | void;
}

function draftOf(block: StudioCoreBlock | undefined): BlockDraft {
  if (!block) {
    return { mode: 'create', key: '', label: '', visibility: 'group_shared', content: '', metaText: '{}' };
  }
  return {
    mode: 'edit',
    key: block.key,
    label: block.label,
    visibility: block.visibility,
    content: block.content,
    metaText: JSON.stringify(block.meta ?? {}, null, 2),
  };
}

export function WorkingMemoryLens({
  scope,
  onOpenAtomInSpace,
  recallAvailable,
  proactiveAvailable,
}: {
  scope: ScopeSelection;
  recallAvailable: boolean;
  proactiveAvailable: boolean;
  onOpenAtomInSpace?: (atomId: string) => void;
}): React.JSX.Element {
  const [blocks, setBlocks] = React.useState<StudioCoreBlock[]>([]);
  const [selectedKey, setSelectedKey] = React.useState<string>('');
  const [draft, setDraft] = React.useState<BlockDraft>(() => draftOf(undefined));
  const [metrics, setMetrics] = React.useState<StudioMetrics | null>(null);
  const [proactive, setProactive] = React.useState<StudioProactive | null>(null);
  const [followups, setFollowups] = React.useState<StudioFollowup[]>([]);
  const [recallText, setRecallText] = React.useState('');
  const [recall, setRecall] = React.useState<StudioRecallResult | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [recallLoading, setRecallLoading] = React.useState(false);
  const [confirmState, setConfirmState] = React.useState<ConfirmState | null>(null);
  const [error, setError] = React.useState('');

  const loadSeqRef = React.useRef(0);
  const loadedScopeRef = React.useRef('');
  const load = React.useCallback(() => {
    if (!scope.scopeKey) return;
    const seq = ++loadSeqRef.current;
    const requestScope = scope.scopeKey;
    setLoading(true);
    setError('');
    Promise.all([
      fetchCoreBlocks(requestScope),
      fetchMetrics(requestScope),
      proactiveAvailable ? fetchProactive(requestScope) : null,
      proactiveAvailable ? fetchFollowups(requestScope) : [],
    ])
      .then(([items, nextMetrics, nextProactive, nextFollowups]) => {
        if (seq !== loadSeqRef.current) return;
        loadedScopeRef.current = requestScope;
        // 契约漂移兜底：以下字段在旧版后端/降级缓存里可能缺省，任何一处 undefined
        // 都会在渲染期抛错把整页打成白屏，因此统一归一化成安全空值。
        const safeItems = Array.isArray(items) ? items : [];
        setBlocks(safeItems);
        setSelectedKey((current) =>
          safeItems.some((item) => item.key === current) ? current : safeItems[0]?.key ?? '',
        );
        setMetrics(
          nextMetrics
            ? {
                samples: Array.isArray(nextMetrics.samples) ? nextMetrics.samples : [],
                totals: nextMetrics.totals ?? {
                  cachedTokens: 0,
                  promptTokens: 0,
                  completionTokens: 0,
                },
              }
            : null,
        );
        setProactive(nextProactive ?? null);
        setFollowups(Array.isArray(nextFollowups) ? nextFollowups : []);
      })
      .catch((err: unknown) => { if (seq === loadSeqRef.current) setError(friendlyError(err)); })
      .finally(() => { if (seq === loadSeqRef.current) setLoading(false); });
  }, [scope.scopeKey, proactiveAvailable]);

  React.useEffect(() => { setSelectedKey(''); setRecall(null); load(); }, [load]);

  const selected = React.useMemo(
    () => blocks.find((block) => block.key === selectedKey),
    [blocks, selectedKey],
  );

  React.useEffect(() => {
    setDraft((current) => (current.mode === 'create' ? current : draftOf(selected)));
  }, [selected]);

  const startCreate = () => {
    setSelectedKey('');
    setDraft({
      mode: 'create',
      key: '',
      label: '',
      visibility: defaultClaimVisibility(scope.scopeKey),
      content: '',
      metaText: '{}',
    });
  };

  // 所有图表数据都从归一化后的 samples 派生，避免 `metrics.samples` 缺省时直接崩。
  const samples = metrics?.samples ?? [];
  const latest = samples.at(-1);
  const latestSegments = Array.isArray(latest?.segmentTokens) ? latest.segmentTokens : [];
  const segmentsTotal = Math.max(1, latestSegments.reduce((sum, segment) => sum + segment.tokens, 0));
  const segments = [0, 1, 2, 3].map((offset) => {
    const segment = latestSegments.find((item) => item.index === offset + 1) ?? latestSegments[offset];
    const tokens = segment?.tokens ?? 0;
    return {
      index: offset + 1,
      name: segment?.name ?? `分段 ${offset + 1}`,
      chars: segment?.chars ?? 0,
      tokens,
      ratio: tokens / segmentsTotal,
      color: SEGMENT_COLORS[offset]!.hex,
      bar: SEGMENT_COLORS[offset]!.bar,
    };
  });
  const estimatedTokens = segments.reduce((sum, segment) => sum + segment.tokens, 0);
  const cacheRatio = latest && latest.promptTokens > 0 ? latest.cachedTokens / latest.promptTokens : 0;

  const save = async () => {
    if (!scope.scopeKey) return;
    if (loadedScopeRef.current !== scope.scopeKey) {
      showToast('对话空间已切换，正在重新载入最新画像卡，请确认后再保存。', 'error');
      load();
      return;
    }
    const key = draft.key.trim();
    if (!CORE_BLOCK_KEY_RE.test(key)) {
      showToast('唯一标识只允许字母、数字、下划线、点、冒号或连字符（1–64 位），请修改后重试。', 'error');
      return;
    }
    let meta: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(draft.metaText.trim() || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      meta = parsed as Record<string, unknown>;
    } catch {
      showToast('高级元数据必须是合法的 JSON 对象，请修正后重试。', 'error');
      return;
    }
    setSaving(true);
    try {
      await saveCoreBlock({
        scopeKey: scope.scopeKey,
        key,
        label: draft.label.trim() || key,
        content: draft.content,
        visibility: draft.visibility,
        meta,
        ...(draft.mode === 'edit' && selected ? { expectedRevision: selected.revision } : {}),
      });
      showToast(draft.mode === 'create' ? '长期画像卡已创建。' : '长期画像卡已保存并生效。', 'success');
      setSelectedKey(key);
      load();
    } catch (err) {
      showToast(
        isApiStatus(err, 409)
          ? '这张画像卡刚刚被更新过，请刷新后重新编辑。'
          : `${friendlyError(err)} 请稍后重试或刷新页面。`,
        'error',
      );
      if (isApiStatus(err, 409)) load();
    } finally { setSaving(false); }
  };

  const askDelete = (block: StudioCoreBlock) => {
    setConfirmState({
      title: '删除这张长期画像卡？',
      message: `将删除「${formatScopeKey(block.scopeKey).label}」下的「${block.label}」（标识 ${block.key}）。删除后会立即从对话稳定背景中移除，但不影响记忆星图中的历史事实。`,
      confirmText: '确认删除',
      run: async () => {
        try {
          await deleteCoreBlock(block.scopeKey, block.key);
          showToast(`已删除画像卡「${block.label}」。`, 'success');
          setSelectedKey('');
          load();
        } catch (err) {
          showToast(`${friendlyError(err)} 请稍后重试或刷新页面。`, 'error');
        }
      },
    });
  };

  const runRecall = async () => {
    if (!scope.scopeKey || !recallText.trim()) { showToast('请先输入想测试回忆的问题或关键词。', 'info'); return; }
    setRecallLoading(true);
    try { setRecall(await recallSandbox({ scopeKey: scope.scopeKey, text: recallText.trim(), limit: 8 })); }
    catch (err) { showToast(`${friendlyError(err)} 请稍后重试或刷新页面。`, 'error'); }
    finally { setRecallLoading(false); }
  };

  const maxCandidates = Math.max(1, ...(recall?.debug?.paths ?? []).map((path) => path.candidates ?? 0));
  const maxScore = Math.max(0.0001, ...(recall?.hits ?? []).map((hit) => hit.score ?? 0));

  return (
    <section className="space-y-4" data-lens="wm">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-black/[0.07] pb-3 dark:border-white/[0.07]">
        <ScopeField
          compact
          scopes={scope.scopes}
          value={scope.scopeKey}
          onChange={scope.setScopeKey}
          loading={scope.loading}
          error={scope.error}
          manual={scope.manual}
          onManualChange={scope.setManual}
          reloadTitle="刷新对话空间与数据"
          onReload={() => {
            scope.reload();
            load();
          }}
        />
        {error && <span className="text-[12.5px] text-rose-600 dark:text-rose-400">{error}</span>}
      </div>

      {!scope.scopeKey ? (
        <div className="py-10 text-center text-[13px] text-zinc-500">
          先选择一个对话空间，查看它的工作记忆占用、长期画像卡与回忆测试台。
        </div>
      ) : (
        <>
          {/* 顶部：四段上下文结构 + 缓存命中仪表 */}
          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_260px]">
            <div className="border-t border-black/[0.07] pt-4 dark:border-white/[0.07]">
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <p className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">上下文占用估算</p>
                <span className="font-mono text-[12px] text-zinc-500">
                  {latest ? `约 ${estimatedTokens}` : '暂无对话样本'}
                </span>
              </div>
              <div className="flex h-8 overflow-hidden rounded-full border border-zinc-200/80 bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900">
                {segments.map((segment) => (
                  <div
                    key={segment.index}
                    className={`h-full ${segment.bar} kenshio-bar-grow`}
                    style={{ width: `${segment.tokens > 0 ? Math.max(3, segment.ratio * 100) : 0}%` }}
                    title={`${segment.name}: ${segment.tokens}（${segment.chars} 字）`}
                  />
                ))}
              </div>
              <div className="mt-2.5 flex flex-wrap gap-3">
                {segments.map((segment) => (
                  <span key={segment.index} className="inline-flex items-center gap-1.5 text-[12px] text-zinc-600 dark:text-zinc-400">
                    <span className={`size-2 rounded-full ${segment.bar}`} />
                    {segment.index}. {segment.name} · <b className="font-mono font-medium">{segment.tokens}</b>
                  </span>
                ))}
              </div>
              <p className="mt-3 border-t border-zinc-200/70 pt-2.5 text-[12px] text-zinc-500 dark:border-zinc-800/70">
                实际用量：输入 <b>{latest?.promptTokens ?? 0}</b> · 缓存命中 <b>{latest?.cachedTokens ?? 0}</b> · 输出 <b>{latest?.completionTokens ?? 0}</b>
              </p>
            </div>
            <div className="flex flex-col justify-center border-t border-black/[0.07] pt-4 dark:border-white/[0.07] lg:border-l lg:border-t-0 lg:pl-5 lg:pt-0">
              <CacheGauge ratio={cacheRatio} />
              <p className="-mt-1 text-center text-[12px] text-zinc-500">
                {latest ? '最近一轮缓存命中率' : '等待对话样本'}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2 [&>*]:min-w-0">
            {/* 长期画像卡编辑器 */}
            <div className="border-t border-black/[0.07] pt-4 dark:border-white/[0.07]">
              <div className="mb-3 flex items-center justify-between gap-2">
                <div>
                  <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">长期画像卡</p>
                  <p className="text-[12px] text-zinc-500">常驻对话背景的稳定档案，修改后立刻对后续聊天生效</p>
                </div>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded-lg border border-black/[0.1] px-2.5 py-1.5 text-[12.5px] font-medium text-zinc-700 transition-colors hover:bg-black/[0.03] dark:border-white/[0.12] dark:text-zinc-200 dark:hover:bg-white/[0.05]"
                  onClick={startCreate}
                >
                  <Plus className="size-3.5" /> 新建画像卡
                </button>
              </div>
              {loading && <p className="text-[13px] text-zinc-500">正在加载画像卡…</p>}
              {!loading && blocks.length === 0 && (
                <p className="py-3 text-[12.5px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                  当前对话空间还没有长期画像卡。可以点右上角手动新建，或聊天一段时间后由系统自动整理。
                </p>
              )}
              {blocks.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {blocks.map((block) => (
                    <button
                      key={block.key}
                      type="button"
                      className={`rounded-xl px-2.5 py-1 text-[13px] font-medium transition-colors ${
                        selectedKey === block.key
                          ? 'bg-teal-600 text-white shadow-sm'
                          : 'bg-zinc-100 text-zinc-700 hover:bg-zinc-200/70 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800'
                      }`}
                      onClick={() => { setSelectedKey(block.key); setDraft(draftOf(block)); }}
                    >
                      {block.label} <span className="opacity-70">v{block.revision}</span>
                    </button>
                  ))}
                </div>
              )}

              <div className="mt-3 grid gap-2.5 sm:grid-cols-3">
                <label className="block text-[12px] font-medium text-zinc-600 dark:text-zinc-400">
                  唯一标识
                  <input
                    className="mt-1 w-full rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 font-mono text-[13px] disabled:opacity-55 dark:border-zinc-700 dark:bg-zinc-900"
                    value={draft.key}
                    disabled={draft.mode === 'edit'}
                    onChange={(event) => setDraft((current) => ({ ...current, key: event.target.value }))}
                    placeholder="例如 group.profile"
                  />
                </label>
                <label className="block text-[12px] font-medium text-zinc-600 dark:text-zinc-400">
                  卡片名称
                  <input
                    className="mt-1 w-full rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-[13px] dark:border-zinc-700 dark:bg-zinc-900"
                    value={draft.label}
                    onChange={(event) => setDraft((current) => ({ ...current, label: event.target.value }))}
                    placeholder="例如 群聊概况"
                  />
                </label>
                <div className="block text-[12px] font-medium text-zinc-600 dark:text-zinc-400">
                  <span className="mb-1 block">可见范围</span>
                  <Select
                    selectSize="sm"
                    aria-label="画像可见范围"
                    value={draft.visibility}
                    onValueChange={(next) => setDraft((current) => ({ ...current, visibility: next }))}
                  >
                    <option value="group_shared">{formatVisibility('group_shared')}</option>
                    <option value="private">{formatVisibility('private')}</option>
                    <option value="public">{formatVisibility('public')}</option>
                  </Select>
                </div>
              </div>

              <label className="mt-3 block text-[12px] font-medium text-zinc-600 dark:text-zinc-400">
                画像内容
                <textarea
                  className="mt-1 min-h-32 w-full rounded-xl border border-zinc-200 bg-white p-2.5 text-[13px] leading-relaxed outline-none focus:border-teal-500 dark:border-zinc-700 dark:bg-zinc-900"
                  value={draft.content}
                  onChange={(event) => setDraft((current) => ({ ...current, content: event.target.value }))}
                  placeholder="记录这个群或用户的稳定背景信息、常用昵称、偏好与默契…"
                />
              </label>

              <details className="mt-2.5">
                <summary className="cursor-pointer select-none text-[12px] text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300">
                  更多属性（JSON）
                </summary>
                <textarea
                  className="mt-1.5 h-16 w-full resize-y rounded-xl border border-zinc-200 bg-zinc-50/70 p-2 font-mono text-[12px] dark:border-zinc-700 dark:bg-zinc-900"
                  value={draft.metaText}
                  onChange={(event) => setDraft((current) => ({ ...current, metaText: event.target.value }))}
                  placeholder='{"source":"studio"}'
                />
              </details>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="rounded-xl bg-teal-600 px-3.5 py-1.5 text-[13px] font-medium text-white shadow-sm hover:bg-teal-500 disabled:opacity-45"
                  disabled={saving || !draft.key.trim()}
                  onClick={() => void save()}
                >
                  {saving ? '保存中…' : draft.mode === 'create' ? '创建画像卡' : `保存修改（v${selected?.revision ?? '—'}）`}
                </button>
                {draft.mode === 'create' && (
                  <button
                    type="button"
                    className="rounded-xl border border-zinc-200 px-3 py-1.5 text-[13px] text-zinc-600 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-900"
                    onClick={() => { setDraft(draftOf(selected)); setSelectedKey(selected?.key ?? ''); }}
                  >
                    取消新建
                  </button>
                )}
                {draft.mode === 'edit' && selected && (
                  <button
                    type="button"
                    className="ml-auto inline-flex items-center gap-1 rounded-xl border border-rose-200 px-3 py-1.5 text-[13px] text-rose-700 hover:bg-rose-50 dark:border-rose-900/60 dark:text-rose-300 dark:hover:bg-rose-950/30"
                    onClick={() => askDelete(selected)}
                  >
                    <Trash2 className="size-3.5" /> 删除
                  </button>
                )}
              </div>
            </div>

            {/* 用量趋势图 */}
            <div className="border-t border-black/[0.07] pt-4 dark:border-white/[0.07]">
              <p className="mb-1 text-sm font-semibold text-zinc-900 dark:text-zinc-100">记忆上下文与缓存趋势</p>
              <p className="mb-2 text-[12px] text-zinc-500">展示每轮真实对话的四段构成与前缀缓存命中走势</p>
              <div className="mb-1 flex flex-wrap gap-x-3 gap-y-1">
                {segments.map((segment) => (
                  <span key={segment.index} className="inline-flex items-center gap-1.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                    <span className={`size-2 rounded-[3px] ${segment.bar}`} />
                    {segment.name}
                  </span>
                ))}
                <span className="inline-flex items-center gap-1.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                  <span className="h-0.5 w-4 rounded-full bg-amber-600 dark:bg-amber-400" />
                  真实缓存命中
                </span>
              </div>
              {samples.length > 0 ? (
                <TrendChart samples={samples} segments={segments} />
              ) : (
                <div className="flex h-[236px] items-center justify-center rounded-xl border border-dashed border-zinc-200/80 text-[13px] text-zinc-500 dark:border-zinc-800">
                  暂无对话统计，产生一轮对话后将自动绘制曲线。
                </div>
              )}
            </div>

            {/* 记忆回忆测试台（五路召回漏斗） */}
            {recallAvailable && <div className="border-t border-black/[0.07] pt-4 dark:border-white/[0.07]">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">回忆测试台</p>
                  <p className="text-[12px] text-zinc-500">模拟一次提问，查看五路记忆检索引擎的筛选与命中</p>
                </div>
                <span className="text-[12px] text-zinc-400">点命中可跳到星图</span>
              </div>
              <div className="flex gap-2">
                <div className="relative min-w-0 flex-1">
                  <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
                  <input
                    className="w-full rounded-xl border border-zinc-200 bg-white py-1.5 pl-8 pr-3 text-[13px] outline-none focus:border-teal-500 dark:border-zinc-700 dark:bg-zinc-900"
                    placeholder="输入一句提问或关键词，测试能回忆起哪些记忆…"
                    value={recallText}
                    onChange={(event) => setRecallText(event.target.value)}
                    onKeyDown={(event) => { if (event.key === 'Enter') void runRecall(); }}
                  />
                </div>
                <button
                  type="button"
                  className="rounded-xl bg-teal-600 px-3.5 py-1.5 text-[13px] font-medium text-white shadow-sm hover:bg-teal-500 disabled:opacity-45"
                  onClick={() => void runRecall()}
                  disabled={recallLoading}
                >
                  {recallLoading ? '检索中…' : '测试回忆'}
                </button>
              </div>

              {!recall && (
                <p className="mt-3 text-[13px] text-zinc-500">
                  支持同时透视全文关键词、热/冷语义向量、星图扩散与成员别名五路候选和隐私放行情况。
                </p>
              )}

              {recall && (
                <div className="mt-3.5 space-y-2.5 text-[13px]">
                  <div className="flex flex-wrap items-center gap-2.5 text-[12px] text-zinc-500">
                    <span>命中 <b className="text-zinc-900 dark:text-zinc-100">{recall.hits.length}</b> 条</span>
                    <span>候选 {recall.debug?.candidates ?? '—'}</span>
                    <span>隐私放行 {recall.debug?.allowed ?? '—'}</span>
                    <span>耗时 {recall.debug?.ms?.toFixed(1) ?? '—'} ms</span>
                    {recall.debug?.truncated && <span className="text-amber-600 dark:text-amber-400">已按预算截断</span>}
                  </div>
                  {recall.embeddingAvailable === false && (
                    <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300">
                      未配置文本语义模型，热/冷语义向量两路暂未启用（可前往「模型提供商」为向量检索绑定模型）。
                    </p>
                  )}
                  {(recall.debug?.paths ?? []).length === 0 ? (
                    <p className="text-zinc-500">本次没有检索路径明细。</p>
                  ) : (
                    <div className="space-y-1.5">
                      {(recall.debug?.paths ?? []).map((path) => {
                        const blocked = Math.max(0, path.candidates - path.allowed);
                        const color = PATH_COLORS[path.path] ?? { bar: 'from-zinc-400 to-zinc-500', badge: 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300' };
                        const width = (path.candidates / maxCandidates) * 100;
                        const allowedWidth = path.candidates > 0 ? (path.allowed / path.candidates) * 100 : 0;
                        return (
                          <div
                            key={path.path}
                            className="space-y-1"
                            title={`${pathLabel(path.path)}：候选 ${path.candidates} · 放行 ${path.allowed} · 拦截 ${blocked}（${path.candidates > 0 ? fmtPct(blocked / path.candidates) : '0.0%'}）`}
                          >
                            <div className="flex items-center justify-between text-[12px]">
                              <span className="font-medium text-zinc-700 dark:text-zinc-300">{pathLabel(path.path)}</span>
                              <span className="font-mono text-[12px] text-zinc-500">
                                放行 {path.allowed}/{path.candidates} · 拦截 {blocked} · {path.ms.toFixed(1)}ms
                              </span>
                            </div>
                            <div className="h-2 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-900" style={{ width: `${Math.max(10, width)}%` }}>
                              <div className="flex h-full">
                                <div className={`h-full ${color.bar}`} style={{ width: `${allowedWidth}%` }} />
                                <div className="h-full flex-1 bg-rose-300/75 dark:bg-rose-900/60" />
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  <div className="space-y-1.5 border-t border-zinc-200/80 pt-2.5 dark:border-zinc-800">
                    {recall.hits.map((hit, index) => (
                      <button
                        key={hit.atomId}
                        type="button"
                        className="block w-full rounded-xl border border-zinc-200/80 p-2.5 text-left transition-[background-color,border-color,color,box-shadow,opacity,transform] hover:border-teal-400/60 hover:bg-teal-50/50 dark:border-zinc-800 dark:hover:border-teal-700 dark:hover:bg-teal-950/25"
                        onClick={() => onOpenAtomInSpace?.(hit.atomId)}
                        title="在记忆星图中聚光定位这条记忆"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <p className="line-clamp-2 min-w-0 text-[13px] text-zinc-800 dark:text-zinc-200">{index + 1}. {hit.content}</p>
                          <span className="shrink-0 font-mono text-[12px] text-zinc-500">相关度 {hit.score.toFixed(3)}</span>
                        </div>
                        <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-900">
                          <div className="h-full rounded-full bg-[var(--coss-brand)]/85" style={{ width: `${Math.max(4, (hit.score / maxScore) * 100)}%` }} />
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-1">
                          {(hit.paths ?? []).map((path) => (
                            <span key={path} className={`rounded-full px-2 py-0.5 text-[12px] ${PATH_COLORS[path]?.badge ?? 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300'}`}>
                              {pathLabel(path)}
                            </span>
                          ))}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>}

            {proactiveAvailable && <div className="space-y-4">
              <ProactiveConfigCard scopeKey={scope.scopeKey} proactive={proactive} onSaved={load} />
              <div className="border-t border-black/[0.07] pt-4 dark:border-white/[0.07]">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">待跟进话题队列</p>
                  <span className="text-[12px] text-zinc-500">
                    已接话 {proactive?.feedback?.replied ?? 0} / 忽略 {proactive?.feedback?.ignored ?? 0}
                  </span>
                </div>
                <div className="max-h-36 space-y-1.5 overflow-y-auto text-[13px]">
                  {followups.length === 0 ? (
                    <p className="text-zinc-500">当前没有待跟进的话题约定。</p>
                  ) : (
                    followups.map((item) => (
                      <div key={item.atomId} className="flex items-center justify-between gap-2 rounded-lg bg-zinc-50 px-2.5 py-1.5 dark:bg-zinc-900/70">
                        <span className="min-w-0 truncate text-zinc-700 dark:text-zinc-300">
                          <b className="mr-1.5 text-teal-700 dark:text-teal-300">{followupLabel(item.status)}</b>
                          {item.reason}
                        </span>
                        <span className="shrink-0 font-mono text-[12px] text-zinc-400">
                          {new Date(item.dueAt).toLocaleString('zh-CN', { hour12: false })}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>}
          </div>
        </>
      )}

      <Modal
        open={Boolean(confirmState)}
        onClose={() => setConfirmState(null)}
        title={confirmState?.title ?? ''}
        size="sm"
        footer={
          confirmState && (
            <>
              <button
                type="button"
                className="rounded-xl border border-zinc-200 px-3.5 py-1.5 text-[13px] font-medium text-zinc-700 dark:border-zinc-700 dark:text-zinc-300"
                onClick={() => setConfirmState(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="rounded-xl bg-rose-600 px-3.5 py-1.5 text-[13px] font-medium text-white hover:bg-rose-500"
                onClick={() => {
                  const action = confirmState.run;
                  setConfirmState(null);
                  void action();
                }}
              >
                {confirmState.confirmText}
              </button>
            </>
          )
        }
      >
        <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-zinc-600 dark:text-zinc-300">
          {confirmState?.message}
        </p>
      </Modal>

    </section>
  );
}
