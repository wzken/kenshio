import * as React from 'react';
import ForceGraph2D, { type ForceGraphMethods } from 'react-force-graph-2d';
import { Compass, Expand, Image as ImageIcon, Minimize2, Minus, Plus, RotateCcw, Search,
  SlidersHorizontal, Sparkles, Sun, Users, Wand2, X } from 'lucide-react';
import { Button } from '../../components/ui/coss';
import { fetchGraph, GRAPH_SOURCE_TRUST_LABELS, type StudioGraph, type StudioGraphFilters } from '../../lib/studio-api';
import { cn } from '../../lib/utils';
import { friendlyError } from '../../lib/ui-errors';
import { emitToast as showToast } from '../../lib/use-toast';
import { parseScopeKey } from '../../../../src/ledger/scope-key';
import { MemoryLightbox, type MemoryActions } from './MemoryActions';
import { MemoryGraphDrawer } from './MemoryGraphDrawer';
import { MemoryGraphTimeline } from './MemoryGraphTimeline';
import { useStarLayout } from './use-star-layout';
import { useStarPainter } from './star-painter';
import type { MemorySelection } from './use-memory-selection';
import { ALL_KINDS, ALL_RELATIONS, KIND_META, clamp, isOrphan, kindOf, pct, relationLabel,
  speakerLabel, type KindFilter, type RelationFilter, type StarLink, type StarNode } from './star-model';
import './memory-graph.css';

interface GraphProps {
  theme: 'light' | 'dark';
  scopeKey: string;
  focusAtomId?: string;
  onFocusApplied: () => void;
  managementAvailable: boolean;
  distillAvailable: boolean;
  selection: MemorySelection;
  actions: MemoryActions;
  reload: number;
  refresh: () => void;
  openPortrait: (uid: string) => void;
}

/** This module and the force engine are imported on first graph entry only. */
export function MemoryGraph({ scopeKey, theme, focusAtomId, onFocusApplied, managementAvailable, distillAvailable,
  selection, actions, reload, refresh, openPortrait }: GraphProps) {
  const { distilling, setMembersOpen, openEditor, confirmDistill, modalOpen } = actions;
  const { health, selectedId, setSelectedId, ensureBlobImage, imageCacheRef, imageCacheTick, lightboxUrl, setLightboxUrl } = selection;
  const [graphAnchor, setGraphAnchor] = React.useState(focusAtomId);
  const [loadedGraph, setLoadedGraph] = React.useState<{ anchor?: string; data: StudioGraph } | null>(null);
  const graph = loadedGraph && loadedGraph.anchor === graphAnchor ? loadedGraph.data : null;
  const [hops, setHops] = React.useState(1);
  const [maxNodes, setMaxNodes] = React.useState(120);
  const [atSeq, setAtSeq] = React.useState<number | null>(null);

  const [visualMode, setVisualMode] = React.useState<'starmap' | 'classic'>(() => {
    try {
      return localStorage.getItem('kenshio:space-visual-mode') === 'classic' ? 'classic' : 'starmap';
    } catch {
      return 'starmap';
    }
  });
  const [kindFilters, setKindFilters] = React.useState<Record<KindFilter, boolean>>({
    entity: true,
    claim: true,
    directive: true,
    utterance: true,
  });
  const [relationFilters, setRelationFilters] = React.useState<Record<RelationFilter, boolean>>({
    RELATES: true,
    SUPERSEDES: true,
    DERIVED_FROM: true,
  });
  const [showOrphans, setShowOrphans] = React.useState(false);
  const [showUtterances, setShowUtterances] = React.useState(false);
  const [memoryFilters, setMemoryFilters] = React.useState<StudioGraphFilters>({});
  const { category, sourceTrust, access } = memoryFilters;
  const [hudOpen, setHudOpen] = React.useState(false);
  const [fullscreen, setFullscreen] = React.useState(false);

  const [searchQuery, setSearchQuery] = React.useState('');
  const [searchFocused, setSearchFocused] = React.useState(false);
  const [zoomPct, setZoomPct] = React.useState(100);
  const [hoveredId, setHoveredId] = React.useState<string | undefined>();
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState('');
  const [stageSize, setStageSize] = React.useState<{ width: number; height: number }>({
    width: 960,
    height: 620,
  });
  const wrapRef = React.useRef<HTMLDivElement | null>(null);
  const stageRef = React.useRef<HTMLDivElement | null>(null);
  const fgRef = React.useRef<ForceGraphMethods<StarNode, StarLink> | undefined>(undefined);
  const currentZoomRef = React.useRef(1);
  const lastZoomPctRef = React.useRef(100);
  const initialFitDoneRef = React.useRef(false);
  const settledNodesRef = React.useRef<StarNode[] | null>(null);

  const isStarmap = visualMode === 'starmap';
  const isDarkCanvas = isStarmap || theme === 'dark';

  const toggleVisualMode = React.useCallback(() => {
    setVisualMode((current) => {
      const next = current === 'starmap' ? 'classic' : 'starmap';
      try {
        localStorage.setItem('kenshio:space-visual-mode', next);
      } catch {}
      return next;
    });
  }, []);

  // 监听舞台尺寸变化，驱动 ForceGraph2D 自适应画布宽高（带阈值防抖，避免 ResizeObserver 递归抖动）。
  React.useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      const nextW = Math.round(rect.width);
      const nextH = Math.round(rect.height);
      if (nextW > 0 && nextH > 0) {
        setStageSize((prev) =>
          Math.abs(prev.width - nextW) >= 2 || Math.abs(prev.height - nextH) >= 2
            ? { width: nextW, height: nextH }
            : prev,
        );
      }
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [fullscreen]);

  React.useEffect(() => {
    if (!focusAtomId) return;
    setGraphAnchor(focusAtomId);
    setAtSeq(null);
    setMemoryFilters({});
  }, [focusAtomId]);

  // 拉取图谱数据（支持 atSeq 历史切片）
  React.useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    fetchGraph(scopeKey, {
      hops,
      maxNodes,
      focusAtomId: graphAnchor,
      category,
      sourceTrust,
      access,
      ...(atSeq !== null ? { atSeq } : {}),
    })
      .then((next) => {
        if (next.nodes.some(node => node.scopeKey !== scopeKey)) throw new Error('星图作用域不匹配');
        if (!cancelled) setLoadedGraph({ anchor: graphAnchor, data: next });
      })
      .catch((err: unknown) => {
        if (!cancelled) { setLoadedGraph(null); setError(friendlyError(err)); }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [scopeKey, hops, maxNodes, atSeq, reload, category, sourceTrust, access, graphAnchor]);
  // 预取当前图谱里所有带 mediaSha256 的节点图片
  React.useEffect(() => {
    if (!graph) return;
    for (const node of graph.nodes) {
      if (node.mediaSha256) ensureBlobImage(node.mediaSha256, node.scopeKey);
    }
  }, [graph, ensureBlobImage]);

  const activeFocusId = selectedId ?? hoveredId;
  const { graphData, nodeById, adjacencyMap, focusNeighbors, rememberLayout } = useStarLayout({
    graph, kindFilters, relationFilters, showOrphans, showUtterances, memoryFilters, activeFocusId,
  });

  // 调整力导向物理参数，让星图分布舒展透气
  React.useEffect(() => {
    const fg = fgRef.current;
    if (!fg) return;
    const charge = fg.d3Force('charge') as { strength?: (n: number) => void } | undefined;
    charge?.strength?.(-150);
    const link = fg.d3Force('link') as { distance?: (n: number) => void } | undefined;
    link?.distance?.(66);
  }, [graphData]);

  // 平滑飞跃聚焦到指定星体（右侧抽屉展开时自动向左微偏，让焦点星体与微缩图落在视野正中）
  const flyToNode = React.useCallback(
    (nodeId: string, opts: { select?: boolean } = {}) => {
      const target = nodeById.get(nodeId);
      const willSelect = opts.select !== false;
      if (willSelect) setSelectedId(nodeId);
      if (target?.x === undefined || target.y === undefined || !Number.isFinite(target.x) || !Number.isFinite(target.y)) return false;
      const fg = fgRef.current;
      if (!fg) return false;
      const nextZoom = clamp(Math.max(2.15, currentZoomRef.current), 1.8, 3.6);
      const drawerOffsetX = willSelect && stageSize.width >= 768 ? 110 / nextZoom : 0;
      fg.centerAt(target.x + drawerOffsetX, target.y, 420);
      fg.zoom(nextZoom, 420);
      currentZoomRef.current = nextZoom;
      const pctNext = Math.round(nextZoom * 100);
      lastZoomPctRef.current = pctNext;
      setZoomPct(pctNext);
      return true;
    },
    [nodeById, stageSize.width],
  );

  // Show the matching record immediately. Cold or throttled canvases can take
  // seconds to settle; the camera still gets the final physics coordinates.
  const applyFocus = React.useCallback(() => {
    if (!focusAtomId || loading || error || !nodeById.has(focusAtomId) || !flyToNode(focusAtomId)) return false;
    initialFitDoneRef.current = true;
    onFocusApplied?.();
    return true;
  }, [focusAtomId, loading, error, nodeById, flyToNode, onFocusApplied]);

  React.useEffect(() => {
    if (!focusAtomId || focusAtomId !== graphAnchor || !graph || loading || error) return;
    if (!nodeById.has(focusAtomId)) {
      const target = graph.nodes.find((node) => node.id === focusAtomId);
      if (target) {
        const kind = kindOf(target.kind, target.entityAnchor);
        if (!kindFilters[kind]) setKindFilters((current) => ({ ...current, [kind]: true }));
        if (kind === 'utterance') setShowUtterances(true);
        if (isOrphan(target)) setShowOrphans(true);
        return;
      }
      showToast('当前星图未包含这条记忆。可尝试清除筛选或提高节点上限。', 'info');
      onFocusApplied?.();
      return;
    }
    setSelectedId(focusAtomId);
    if (settledNodesRef.current === graphData.nodes) applyFocus();
  }, [focusAtomId, graphAnchor, graph, loading, error, nodeById, kindFilters, showToast, onFocusApplied, graphData.nodes, applyFocus]);

  // 搜索候选（支持按正文、主题名、序号快速飞跃）
  const searchResults = React.useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    return graphData.nodes
      .filter((n) =>
        `${n.fullLabel} ${n.subjectName ?? ''} #${n.seq} ${KIND_META[n.kind].label}`
          .toLowerCase()
          .includes(q),
      )
      .slice(0, 8);
  }, [graphData.nodes, searchQuery]);

  // 记录物理稳定后的星体坐标，保证拖动时间轴时不乱跳
  const handleEngineStop = React.useCallback(() => {
    settledNodesRef.current = graphData.nodes;
    rememberLayout();
    if (applyFocus()) return;
    if (!initialFitDoneRef.current && graphData.nodes.length > 0 && fgRef.current) {
      initialFitDoneRef.current = true;
      fgRef.current.zoomToFit(420, 64);
    }
  }, [graphData.nodes, applyFocus, rememberLayout]);

  const { paintNode, paintPointerArea, isEdgeHighlighted, linkColor } = useStarPainter({ selectedId, hoveredId,
    activeFocusId, focusNeighbors, isDarkCanvas, isStarmap, imageCacheTick, imageCacheRef });
  // 全屏切换
  const toggleFullscreen = () => {
    const el = wrapRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      void el.requestFullscreen?.();
    }
  };
  React.useEffect(() => {
    const onFs = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  // 通用弹窗挂在 body，浏览器全屏时不属于可见子树。
  React.useEffect(() => {
    if (modalOpen && document.fullscreenElement === wrapRef.current && wrapRef.current) {
      void document.exitFullscreen();
    }
  }, [modalOpen]);

  const selectedNode = selectedId ? nodeById.get(selectedId) : undefined;
  const selectedNeighbors = selectedId ? adjacencyMap.get(selectedId) ?? [] : [];
  const mediaNodeCount = graphData.nodes.filter((n) => Boolean(n.mediaSha256)).length;
  return (
    <div
      ref={wrapRef}
      className={cn(
        'flex flex-col gap-2.5',
        fullscreen ? 'h-screen bg-[#090c12] p-4' : '',
      )}
    >
      <div className="memory-toolbar">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {fullscreen && <span className="break-all text-xs text-white">共享分区 · {scopeKey}</span>}
          {/* 星体搜索直达 */}
          <div className="relative w-full sm:w-56"
            onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setSearchFocused(false); }}
            onKeyDown={event => { if (event.key === 'Escape') setSearchFocused(false); }}>
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
            <input
              type="search"
              value={searchQuery}
              onFocus={() => setSearchFocused(true)}
              onChange={(e) => { setSearchFocused(true); setSearchQuery(e.target.value); }}
              placeholder="搜索正文、主题或 #序号"
              aria-label="搜索记忆节点"
              className="h-8 w-full rounded-[10px] border border-[var(--coss-border-strong)] bg-[var(--coss-input-bg)] pl-8 pr-2.5 text-[13px] text-[var(--coss-text)] outline-none transition-colors placeholder:text-[var(--coss-muted)] focus:border-[var(--coss-brand)]"
            />
            {searchFocused && searchResults.length > 0 && (
              <div className="absolute left-0 right-0 top-9 z-40 overflow-hidden rounded-[12px] border border-black/[0.1] bg-white/96 p-1 shadow-lg backdrop-blur-xl dark:border-white/[0.12] dark:bg-[#161920]/96">
                {searchResults.map((node) => (
                  <button
                    key={node.id}
                    type="button"
                    onMouseDown={event => event.preventDefault()}
                    onClick={() => {
                      setHudOpen(false);
                      flyToNode(node.id, { select: true });
                      setSearchQuery('');
                      setSearchFocused(false);
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-zinc-700 transition-colors hover:bg-black/[0.05] dark:text-zinc-200 dark:hover:bg-white/[0.07]"
                  >
                    <span className={cn('size-2 shrink-0 rounded-full', KIND_META[node.kind].dotClass)} />
                    <span className="min-w-0 flex-1 truncate">{node.fullLabel}</span>
                    {node.kind === 'utterance' && (
                      <span className="shrink-0 rounded bg-current/10 px-1.5 py-0.5 text-[11px] font-medium opacity-75">
                        {speakerLabel(node)}
                      </span>
                    )}
                    {node.mediaSha256 && <ImageIcon className="size-3 shrink-0 text-[var(--coss-brand-fg)]" />}
                    <span className="shrink-0 font-mono text-[12px] text-zinc-400">#{node.seq}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* 星图 / 清爽模式切换 */}
          <Button
            variant="outline"
            size="xs"
            data-action="toggle-starmap"
            onClick={toggleVisualMode}
            title={isStarmap ? '切换为清爽白底视图' : '切换为深空星图模式'}
          >
            {isStarmap ? <Sun className="size-3" /> : <Sparkles className="size-3" />}
            {isStarmap ? '清爽模式' : '星图模式'}
          </Button>

          {/* 筛选与健康浮层 */}
          <Button
            variant={hudOpen ? 'secondary' : 'outline'}
            aria-expanded={hudOpen}
            size="xs"
            onClick={() => setHudOpen((v) => !v)}
          >
            <SlidersHorizontal className="size-3" />
            筛选
          </Button>
          {distillAvailable && <Button variant="brand" size="sm" onClick={() => openEditor()}>
            <Plus className="size-3" />
            录入记忆
          </Button>}
        </div>
      </div>
      <div role="group" aria-label="长期记忆筛选" className="memory-graph-filters">
        <select
          aria-label="情景与承诺"
          value={category ?? ''}
          onChange={(event) => {
            const value = event.target.value as NonNullable<StudioGraphFilters['category']> | '';
            setMemoryFilters((prev) => ({ ...prev, category: value || undefined }));
          }}
          className="h-8 rounded-[10px] border border-[var(--coss-border-strong)] bg-[var(--coss-input-bg)] px-2 text-[13px] text-[var(--coss-text)]"
        >
          <option value="">不限情景与承诺</option>
          <option value="episode">情景摘要</option>
          <option value="open">待闭环承诺</option>
          <option value="resolved">已结案承诺</option>
        </select>
        <select
          aria-label="记忆信源"
          value={sourceTrust ?? ''}
          onChange={(event) => {
            const value = event.target.value as NonNullable<StudioGraphFilters['sourceTrust']> | '';
            setMemoryFilters((prev) => ({ ...prev, sourceTrust: value || undefined }));
          }}
          className="h-8 rounded-[10px] border border-[var(--coss-border-strong)] bg-[var(--coss-input-bg)] px-2 text-[13px] text-[var(--coss-text)]"
        >
          <option value="">不限信源</option>
          {Object.entries(GRAPH_SOURCE_TRUST_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <select
          aria-label="记忆访问"
          value={access ?? ''}
          onChange={(event) => {
            const value = event.target.value as NonNullable<StudioGraphFilters['access']> | '';
            setMemoryFilters((prev) => ({ ...prev, access: value || undefined }));
          }}
          className="h-8 rounded-[10px] border border-[var(--coss-border-strong)] bg-[var(--coss-input-bg)] px-2 text-[13px] text-[var(--coss-text)]"
        >
          <option value="">不限访问次数</option>
          <option value="accessed">已访问</option>
          <option value="unaccessed">未访问</option>
        </select>
        {(category || sourceTrust || access) && <Button variant="ghost" size="sm" onClick={() => setMemoryFilters({})}>清除筛选</Button>}
        <span className="ml-auto">选择节点查看来源 · 拖动画布或缩放探索</span>
      </div>
      <div
        ref={stageRef}
        data-testid="space-canvas"
        className={cn(
          'space-lens-stage relative overflow-hidden border',
          fullscreen ? 'flex-1 min-h-0' : 'memory-graph-stage',
          isStarmap
            ? 'is-starmap border-white/[0.1]'
            : 'is-classic border-black/[0.08] dark:border-white/[0.08]',
        )}
      >
        {/* 浩瀚深空星云与双层闪烁星野背景层（非交互） */}
        {isStarmap && (
          <div className="starmap-atmosphere" aria-hidden="true">
            <div className="starmap-nebula" />
            <div className="starmap-nebula-accent" />
            <div className="starmap-stars-far" />
            <div className="starmap-stars-near" />
            <div className="starmap-vignette" />
          </div>
        )}

        {/* ForceGraph2D 交互式图文星图画布（绝对定位贴合容器，彻底避免尺寸撑爆与 ResizeObserver 循环） */}
        <div className="absolute inset-0 z-[2]">
          {graphData.nodes.length > 0 && (
            <ForceGraph2D
              ref={fgRef}
              width={stageSize.width}
              height={stageSize.height}
              backgroundColor="rgba(0,0,0,0)"
              graphData={graphData}
              nodeCanvasObject={paintNode}
              nodePointerAreaPaint={paintPointerArea}
              linkColor={linkColor}
              linkWidth={(link) => (isEdgeHighlighted(link) ? 2.1 : isStarmap ? 0.95 : 0.75)}
              linkLineDash={(link) => ((link as StarLink).relation === 'SUPERSEDES' ? [4, 3] : null)}
              linkCurvature={(link) => ((link as StarLink).relation === 'SUPERSEDES' ? 0.18 : 0.06)}
              linkDirectionalParticles={(link) => {
                if (isEdgeHighlighted(link)) return isStarmap ? 3 : 2;
                if (isStarmap && !activeFocusId && graphData.links.length <= 160) {
                  const rel = (link as StarLink).relation;
                  return rel === 'RELATES' || rel === 'SUPERSEDES' ? 1 : 0;
                }
                return 0;
              }}
              linkDirectionalParticleSpeed={(link) => (isEdgeHighlighted(link) ? 0.0065 : 0.0022)}
              linkDirectionalParticleWidth={(link) => (isEdgeHighlighted(link) ? 2.8 : 1.7)}
              linkDirectionalParticleColor={(link) =>
                (link as StarLink).relation === 'SUPERSEDES'
                  ? '#fbbf24'
                  : (link as StarLink).relation === 'DERIVED_FROM'
                    ? '#c4b5fd'
                    : '#38bdf8'
              }
              cooldownTicks={140}
              warmupTicks={32}
              d3AlphaDecay={0.032}
              d3VelocityDecay={0.34}
              onEngineStop={handleEngineStop}
              onNodeHover={(node) => setHoveredId(node ? String(node.id) : undefined)}
              onNodeClick={(node) => {
                if (node?.id) flyToNode(String(node.id), { select: true });
              }}
              onBackgroundClick={() => { onFocusApplied(); setSelectedId(undefined); }}
              onZoom={({ k }) => {
                currentZoomRef.current = k;
                const nextPct = Math.round(k * 100);
                if (Math.abs(nextPct - lastZoomPctRef.current) >= 4) {
                  lastZoomPctRef.current = nextPct;
                  setZoomPct(nextPct);
                }
              }}
            />
          )}
        </div>

        {/* 空态 / 错误态 / 加载态 */}
        {loading && !graph && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
            <div className={cn('rounded-xl px-4 py-2.5 text-[13px]', isStarmap ? 'starmap-hud' : 'classic-hud')}>
              正在展开记忆星图…
            </div>
          </div>
        )}

        {error && !loading && (
          <div className="absolute inset-0 z-10 flex items-center justify-center p-4">
            <div className={cn('max-w-sm space-y-2 rounded-2xl p-5 text-center text-[13px]', isStarmap ? 'starmap-hud' : 'classic-hud')}>
              <p className="font-medium text-red-400">星图加载受阻</p>
              <p className="opacity-80">{error}</p>
              <Button variant="outline" size="xs" onClick={refresh}>
                重新加载
              </Button>
            </div>
          </div>
        )}

        {!loading && !error && graph && graphData.nodes.length === 0 && (
          <div className="absolute inset-0 z-10 flex items-center justify-center p-4">
            <div className={cn('max-w-sm space-y-2.5 p-4 text-center text-[13px]', isStarmap && 'text-slate-100')}>
              <Compass className="mx-auto size-7" />
              <p className="text-base font-semibold">当前视野没有可见节点</p>
              <p className="opacity-75">
                {graph.nodes.length > 0 ? '部分节点已隐藏，可显示原始对话和无连线的记忆。'
                  : category || sourceTrust || access || atSeq !== null ? '试试清除筛选，回到最新的记忆。'
                  : distillAvailable ? '先录入一条长期事实，或在当前空间开始对话。' : '可切换对话空间，或返回清单查看原始对话。'}
              </p>
              <div className="flex flex-wrap justify-center gap-2 pt-1">
                {graph.nodes.length > 0 ? (
                  <Button variant="outline" size="sm" onClick={() => {
                    setKindFilters({ entity: true, claim: true, directive: true, utterance: true });
                    setShowOrphans(true); setShowUtterances(true);
                  }}>
                    显示全部已加载节点
                  </Button>
                ) : category || sourceTrust || access || atSeq !== null ? (
                  <Button size="sm" variant="outline" onClick={() => { setMemoryFilters({}); setAtSeq(null); }}>清除筛选并回到最新</Button>
                ) : distillAvailable ? (
                  <Button variant="brand" size="sm" onClick={() => openEditor()}>
                    录入记忆
                  </Button>
                ) : <Button size="sm" variant="outline" onClick={refresh}>刷新星图</Button>}
              </div>
            </div>
          </div>
        )}

        {/* 左上角轻量图例与图文提示胶囊 */}
        <div className="pointer-events-none absolute left-3 top-3 z-10 flex flex-wrap items-center gap-1.5">
          <div
            className={cn(
              'pointer-events-auto flex items-center gap-2.5 rounded-xl px-3 py-1.5 text-[12px]',
              isStarmap ? 'starmap-hud' : 'classic-hud text-zinc-600 dark:text-zinc-300',
            )}
          >
            <span className="font-mono font-medium">{graphData.nodes.length} 星体</span>
            <span className="opacity-35">·</span>
            <span className="font-mono">{graphData.links.length} 星轨</span>
            {mediaNodeCount > 0 && (
              <>
                <span className="opacity-35">·</span>
                <span className="inline-flex items-center gap-1 text-[var(--coss-brand-fg)]">
                  <ImageIcon className="size-3" />
                  {mediaNodeCount} 图文
                </span>
              </>
            )}
            <span className="hidden opacity-35 sm:inline">·</span>
            <span className="hidden font-mono opacity-65 sm:inline">{zoomPct}%</span>
          </div>
          {mediaNodeCount > 0 && zoomPct < 125 && (
            <div
              className={cn(
                'hidden rounded-xl px-2.5 py-1.5 text-[12px] opacity-80 md:block',
                isStarmap ? 'starmap-hud' : 'classic-hud text-zinc-500 dark:text-zinc-400',
              )}
            >
              滚轮拉近可浮现圆形图文微缩图
            </div>
          )}
        </div>

        {/* 筛选与健康弹出面板（按需展开，不遮挡画布） */}
        {hudOpen && (
          <div
            className={cn(
              'absolute left-3 top-14 z-30 max-h-[calc(100%-4.25rem)] w-72 max-w-[calc(100%-1.5rem)] space-y-3 overflow-y-auto rounded-2xl p-3.5 text-[13px]',
              isStarmap ? 'starmap-hud' : 'classic-hud text-zinc-800 dark:text-zinc-100',
            )}
          >
            <div className="flex items-center justify-between">
              <span className="font-semibold">星图筛选与维护</span>
              <button
                type="button"
                onClick={() => setHudOpen(false)}
                aria-label="关闭筛选面板"
                className="cursor-pointer rounded-md p-1 opacity-70 hover:opacity-100"
              >
                <X className="size-3.5" />
              </button>
            </div>

            <div className="space-y-1.5">
              <div className="text-[12px] opacity-60">记忆类型</div>
              <div className="grid grid-cols-2 gap-1.5">
                {ALL_KINDS.map((kind) => {
                  const active = kindFilters[kind];
                  return (
                    <button
                      key={kind}
                      type="button"
                      onClick={() => setKindFilters((prev) => ({ ...prev, [kind]: !prev[kind] }))}
                      className={cn(
                        'flex cursor-pointer items-center gap-1.5 rounded-lg border px-2 py-1 text-[12px] transition-colors',
                        active
                          ? 'border-[var(--coss-brand-border)] bg-[var(--coss-brand-soft)]'
                          : 'border-transparent opacity-45 hover:opacity-80',
                      )}
                    >
                      <span className={cn('size-2 rounded-full', KIND_META[kind].dotClass)} />
                      <span>{KIND_META[kind].label}</span>
                    </button>
                  );
                })}
              </div>
              <label className="flex cursor-pointer items-center justify-between rounded-lg border border-current/10 px-2 py-1.5 text-[12px]">
                <span>显示原始对话流水</span>
                <input
                  type="checkbox"
                  checked={showUtterances}
                  onChange={(e) => setShowUtterances(e.target.checked)}
                  className="accent-[var(--coss-brand)]"
                />
              </label>
            </div>

            <div className="space-y-1.5">
              <div className="text-[12px] opacity-60">星轨关系</div>
              <div className="flex flex-wrap gap-1.5">
                {ALL_RELATIONS.map((rel) => {
                  const active = relationFilters[rel];
                  return (
                    <button
                      key={rel}
                      type="button"
                      onClick={() => setRelationFilters((prev) => ({ ...prev, [rel]: !prev[rel] }))}
                      className={cn(
                        'cursor-pointer rounded-lg border px-2 py-1 text-[12px] transition-colors',
                        active
                          ? 'border-[var(--coss-brand-border)] bg-[var(--coss-brand-soft)]'
                          : 'border-transparent opacity-45 hover:opacity-80',
                      )}
                    >
                      {relationLabel(rel)}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 border-t border-white/10 pt-2.5 text-[12px]">
              <label className="space-y-1">
                <span className="opacity-65">展开跳数</span>
                <select
                  value={hops}
                  onChange={(e) => setHops(Number(e.target.value))}
                  className="h-7 w-full rounded-lg border border-white/15 bg-black/20 px-2 text-[13px]"
                >
                  <option value={1}>1 跳核心</option>
                  <option value={2}>2 跳邻域</option>
                  <option value={3}>3 跳广域</option>
                </select>
              </label>
              <label className="space-y-1">
                <span className="opacity-65">节点上限</span>
                <select
                  value={maxNodes}
                  onChange={(e) => setMaxNodes(Number(e.target.value))}
                  className="h-7 w-full rounded-lg border border-white/15 bg-black/20 px-2 text-[13px]"
                >
                  <option value={80}>80 节点</option>
                  <option value={120}>120 节点</option>
                  <option value={240}>240 节点</option>
                </select>
              </label>
            </div>

            <label className="flex cursor-pointer items-center justify-between text-[12px]">
              <span>显示无连线的孤立记忆</span>
              <input
                type="checkbox"
                checked={showOrphans}
                onChange={(e) => setShowOrphans(e.target.checked)}
                className="accent-[var(--coss-brand)]"
              />
            </label>

            {health && (
              <div className="space-y-1.5 border-t border-white/10 pt-2.5 text-[12px]">
                <div className="flex items-center justify-between opacity-75">
                  <span>向量覆盖率</span>
                  <span className="font-mono">{pct(health.vectorCoverage)}</span>
                </div>
                <div className="flex items-center justify-between opacity-75">
                  <span>生效记忆 / 总数</span>
                  <span className="font-mono">{health.activeAtoms} / {health.totalAtoms}</span>
                </div>
              </div>
            )}

            <div className="flex items-center gap-1.5 border-t border-white/10 pt-2.5">
              {distillAvailable && <Button variant="outline" size="xs" className="flex-1" loading={distilling} onClick={confirmDistill}>
                <Wand2 className="size-3" />
                整理记忆
              </Button>}
              {parseScopeKey(scopeKey)?.chatType === 'group' && <Button variant="outline" size="xs" className="flex-1" onClick={() => setMembersOpen(true)}>
                <Users className="size-3" />
                群成员
              </Button>}
            </div>
          </div>
        )}

        {/* 左下角微缩缩放控件 */}
        <div
          className={cn(
            'absolute bottom-3 left-3 z-10 flex items-center gap-0.5 rounded-xl p-1',
            isStarmap ? 'starmap-hud' : 'classic-hud',
          )}
        >
          <button
            type="button"
            title="放大"
            aria-label="放大星图"
            onClick={() => {
              const next = Math.min(8, currentZoomRef.current * 1.35);
              fgRef.current?.zoom(next, 260);
            }}
            className="cursor-pointer rounded-lg p-1.5 opacity-80 transition-opacity hover:bg-white/10 hover:opacity-100"
          >
            <Plus className="size-3.5" />
          </button>
          <button
            type="button"
            title="缩小"
            aria-label="缩小星图"
            onClick={() => {
              const next = Math.max(0.25, currentZoomRef.current / 1.35);
              fgRef.current?.zoom(next, 260);
            }}
            className="cursor-pointer rounded-lg p-1.5 opacity-80 transition-opacity hover:bg-white/10 hover:opacity-100"
          >
            <Minus className="size-3.5" />
          </button>
          <button
            type="button"
            title="重置视野"
            aria-label="重置视野"
            onClick={() => fgRef.current?.zoomToFit(420, 64)}
            className="cursor-pointer rounded-lg p-1.5 opacity-80 transition-opacity hover:bg-white/10 hover:opacity-100"
          >
            <RotateCcw className="size-3.5" />
          </button>
          <button
            type="button"
            title={fullscreen ? '退出全屏' : '全屏探索'}
            aria-label={fullscreen ? '退出全屏' : '全屏探索'}
            onClick={toggleFullscreen}
            className="cursor-pointer rounded-lg p-1.5 opacity-80 transition-opacity hover:bg-white/10 hover:opacity-100"
          >
            {fullscreen ? <Minimize2 className="size-3.5" /> : <Expand className="size-3.5" />}
          </button>
        </div>

        <MemoryGraphTimeline maxSeq={graph?.meta?.maxSeq ?? 0} atSeq={atSeq} setAtSeq={setAtSeq} isStarmap={isStarmap} />
        {selectedNode && <MemoryGraphDrawer scopeKey={scopeKey} selectedNode={selectedNode} selection={selection}
          actions={actions} selectedNeighbors={selectedNeighbors} nodeById={nodeById} isStarmap={isStarmap}
          fullscreen={fullscreen} managementAvailable={managementAvailable} distillAvailable={distillAvailable}
          flyToNode={flyToNode} openPortrait={openPortrait} onFocusApplied={onFocusApplied} />}
      </div>
      <MemoryLightbox lightboxUrl={lightboxUrl} setLightboxUrl={setLightboxUrl} />
    </div>
  );
}
