/**
 * web/src/views/cognitive/SpaceLens.tsx — 图文记忆星图（基于 react-force-graph-2d）。
 *
 * 核心体验：
 * 1) 缩放分层（LOD）：缩远呈现静谧深空星点、极细星轨与核心主题名；拉近时带 mediaSha256 的节点
 *    平滑浮现圆形裁剪微缩图 + 柔和星晕，文字标签按权重渐显不拥挤。
 * 2) 聚焦与流光：点击节点镜头平滑飞向居中，点亮 1 跳星座邻域、压暗非关联节点，并沿关联边
 *    放出克制的单向微光粒子（区分语义关联、提炼来源与记忆更新）。
 * 3) 记忆生长时间轴：底部极简悬浮时间滑块，直连后端 atSeq，拖动或播放可观察星图随时间生长。
 * 4) 图文联动磨砂抽屉：顶部高清原图预览（点击大图灯箱）+ 记忆正文 + 关联星体一键飞跃 + 证据溯源与回滚。
 */
import * as React from 'react';
import ForceGraph2D, {
  type ForceGraphMethods,
  type LinkObject,
  type NodeObject,
} from 'react-force-graph-2d';
import {
  ArrowUpRight,
  BookUser,
  BookOpen,
  ChartColumn,
  ClipboardCheck,
  Compass,
  Expand,
  Image as ImageIcon,
  Layers,
  List,
  MessageCircle,
  Minimize2,
  Minus,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  Undo2,
  Users,
  Wand2,
  X,
} from 'lucide-react';
import {
  createClaim,
  distillScope,
  fetchEvidence,
  fetchGraph,
  GRAPH_SOURCE_TRUST_LABELS,
  fetchHealth,
  fetchMembers,
  forgetClaim,
  revokeMember,
  rollbackSupersede,
  rollbackSupersedeBatch,
  type StudioEvidence,
  type StudioGraph,
  type StudioGraphClaimMetadata,
  type StudioGraphFilters,
  type StudioGraphNode,
  type StudioHealth,
  type StudioMember,
} from '../../lib/studio-api';
import { defaultClaimVisibility, type ClaimVisibility } from '../../lib/claim-visibility';
import { formatRelativeTime, formatScopeKey, formatVisibility } from '../../lib/humanize';
import { friendlyError } from '../../lib/ui-errors';
import { authHeaders, cn } from '../../lib/utils';
import type { ScopeSelection } from '../../lib/use-scope-selection';
import { emitToast as showToast } from '../../lib/use-toast';
import { ScopeField } from '../../components/ScopeField';
import { MemoryReviews } from './MemoryReviews';
import { MemoryWorkbench } from './MemoryWorkbench';
import { MemoryOverview } from './MemoryOverview';
import { MemoryPortraits } from './MemoryPortraits';
import { ProfileEditor } from './ProfileEditor';
import { ProfilePicker } from './ProfilePicker';
import { MemoryToolNav, MemoryToolView } from './MemoryToolView';
import type { MemoryTool } from '../../navigation';
import type { MemoryQuery } from './MemoryQuery';
import { parseScopeKey } from '../../../../src/ledger/scope-key';
import { Button, Modal } from '../../components/ui/coss';
import './space-lens.css';

type KindFilter = 'entity' | 'claim' | 'directive' | 'utterance';
type RelationFilter = 'RELATES' | 'SUPERSEDES' | 'DERIVED_FROM';

interface StarNode extends NodeObject, StudioGraphClaimMetadata {
  id: string;
  atomId: string;
  scopeKey: string;
  label: string;
  fullLabel: string;
  kind: KindFilter;
  rawKind: string;
  seq: number;
  isActive: boolean;
  entityAnchor: boolean;
  degree: number;
  createdAt: number;
  expiresAt?: number;
  accessCount?: number;
  visibility: string;
  subjectName?: string;
  authorRole?: 'user' | 'bot';
  authorId?: string;
  authorName?: string;
  mediaSha256?: string;
}

interface StarLink extends LinkObject {
  id: string;
  linkId: string;
  source: string | StarNode;
  target: string | StarNode;
  srcId: string;
  dstId: string;
  relation: string;
  weight: number;
  evidence?: string;
}

interface CachedBlobImage {
  status: 'loading' | 'ready' | 'error';
  img?: HTMLImageElement;
  objectUrl?: string;
}

function scopedMediaUrl(sha: string, scopeKey: string): string {
  return `/api/media/blobs/${encodeURIComponent(sha)}?scopeKey=${encodeURIComponent(scopeKey)}`;
}

interface ConfirmState {
  title: string;
  message: string;
  confirmText: string;
  danger: boolean;
  run: () => Promise<void> | void;
}

const RELATION_LABELS: Record<string, string> = {
  RELATES: '语义关联',
  SUPERSEDES: '记忆更新',
  DERIVED_FROM: '提炼来源',
};

const KIND_META: Record<
  KindFilter,
  {
    label: string;
    starTitle: string;
    starmapColor: string;
    starmapGlowRgb: string;
    classicColor: string;
    dotClass: string;
    badgeStarmap: string;
    badgeClassic: string;
  }
> = {
  entity: {
    label: '核心主题',
    starTitle: '恒星 · 核心主题',
    starmapColor: '#38bdf8',
    starmapGlowRgb: '56, 189, 248',
    classicColor: '#047857',
    dotClass: 'bg-sky-400',
    badgeStarmap: 'bg-sky-400/15 text-sky-200 border border-sky-400/35',
    badgeClassic: 'bg-[var(--coss-brand-soft)] text-[var(--coss-brand-fg)]',
  },
  claim: {
    label: '长期事实',
    starTitle: '行星 · 长期事实',
    starmapColor: '#818cf8',
    starmapGlowRgb: '129, 140, 248',
    classicColor: '#2563eb',
    dotClass: 'bg-indigo-400',
    badgeStarmap: 'bg-indigo-400/15 text-indigo-200 border border-indigo-400/35',
    badgeClassic: 'bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300',
  },
  directive: {
    label: '约定指令',
    starTitle: '星标 · 约定指令',
    starmapColor: '#fbbf24',
    starmapGlowRgb: '251, 191, 36',
    classicColor: '#b45309',
    dotClass: 'bg-amber-400',
    badgeStarmap: 'bg-amber-400/15 text-amber-200 border border-amber-400/35',
    badgeClassic: 'bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300',
  },
  utterance: {
    label: '原始对话',
    starTitle: '星尘 · 原始对话',
    starmapColor: '#94a3b8',
    starmapGlowRgb: '148, 163, 184',
    classicColor: '#64748b',
    dotClass: 'bg-slate-400',
    badgeStarmap: 'bg-slate-400/20 text-slate-200 border border-slate-400/30',
    badgeClassic: 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300',
  },
};

const ALL_KINDS: KindFilter[] = ['entity', 'claim', 'directive'];
const ALL_RELATIONS: RelationFilter[] = ['RELATES', 'SUPERSEDES', 'DERIVED_FROM'];

function relationLabel(relation: string): string {
  return RELATION_LABELS[relation] ?? relation;
}

function kindOf(kind: string, entityAnchor?: boolean): KindFilter {
  if (entityAnchor || kind === 'entity') return 'entity';
  if (kind === 'directive') return 'directive';
  if (kind === 'utterance') return 'utterance';
  return 'claim';
}

function compactNodeLabel(node: StudioGraphNode): string {
  const entity = Boolean(node.entityAnchor);
  const text = node.label.replace(/\s+/g, ' ').trim();
  if (!text) return `${KIND_META[kindOf(node.kind, entity)].label} #${node.seq}`;
  const limit = entity ? 14 : 18;
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function speakerLabel(node: StarNode): string {
  if (node.kind !== 'utterance') return '';
  if (node.authorRole === 'bot') return 'Bot';
  return `用户${node.authorName || node.authorId ? ` · ${node.authorName ?? node.authorId}` : ''}`;
}

function isOrphan(node: StudioGraphNode): boolean {
  return node.hasEdge === undefined ? (node.degree ?? 0) === 0 : !node.hasEdge;
}

function endpointId(endpoint: string | StarNode): string {
  return typeof endpoint === 'string' ? endpoint : endpoint.id;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function formatTime(value: number): string {
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function baseRadiusOf(node: StarNode): number {
  const deg = Math.min(12, node.degree || 0);
  if (node.kind === 'entity') return 7 + deg * 0.35;
  if (node.kind === 'directive') return 5.2 + deg * 0.22;
  if (node.kind === 'claim') return 4.6 + deg * 0.22;
  return 3.2 + deg * 0.14;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function drawStarSpikes(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  armLen: number,
  thickness: number,
  glowRgb: string,
  intensity: number,
  withDiagonal: boolean,
): void {
  const drawAxis = (dx: number, dy: number, len: number, width: number, alpha: number) => {
    const grad = ctx.createLinearGradient(x - dx * len, y - dy * len, x + dx * len, y + dy * len);
    grad.addColorStop(0, `rgba(${glowRgb}, 0)`);
    grad.addColorStop(0.42, `rgba(${glowRgb}, ${(alpha * 0.65).toFixed(3)})`);
    grad.addColorStop(0.5, `rgba(255, 255, 255, ${Math.min(1, alpha * 1.15).toFixed(3)})`);
    grad.addColorStop(0.58, `rgba(${glowRgb}, ${(alpha * 0.65).toFixed(3)})`);
    grad.addColorStop(1, `rgba(${glowRgb}, 0)`);
    ctx.strokeStyle = grad;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(x - dx * len, y - dy * len);
    ctx.lineTo(x + dx * len, y + dy * len);
    ctx.stroke();
  };
  drawAxis(1, 0, armLen, thickness, intensity);
  drawAxis(0, 1, armLen, thickness, intensity);
  if (withDiagonal) {
    const diag = armLen * 0.56;
    const inv = Math.SQRT1_2;
    drawAxis(inv, inv, diag, thickness * 0.72, intensity * 0.58);
    drawAxis(inv, -inv, diag, thickness * 0.72, intensity * 0.58);
  }
}

function drawOrbitalRing(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  glowRgb: string,
  alpha: number,
  lineWidth: number,
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(-0.34);
  ctx.strokeStyle = `rgba(${glowRgb}, ${alpha.toFixed(3)})`;
  ctx.lineWidth = lineWidth;
  ctx.beginPath();
  ctx.ellipse(0, 0, radius * 1.85, radius * 0.64, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

type MemoryView = 'overview' | 'list' | 'portraits' | 'graph' | 'reviews';

interface SpaceProps {
  theme: 'light' | 'dark';
  tool?: MemoryTool;
  onToolChange?: (tool?: MemoryTool) => void;
  onProactive?: () => void;
  onOpenAtom?: (id: string) => void;
  proactiveAvailable?: boolean;
  recallAvailable?: boolean;
  initialView?: MemoryView;
  scope: ScopeSelection;
  focusAtomId?: string;
  onFocusApplied?: () => void;
  distillAvailable: boolean;
  managementAvailable: boolean;
}

export function SpaceLens(props: SpaceProps): React.JSX.Element {
  const { scope, managementAvailable, distillAvailable } = props;
  const [view, rememberView] = React.useState<MemoryView>(props.initialView ?? 'overview');
  const [choosing, setChoosing] = React.useState(false);
  const [openSeq, nextOpen] = React.useReducer(n => n + 1, 0);
  const [retentionFocus, setRetentionFocus] = React.useState<{ key: string; seq: number }>();
  const parsed = parseScopeKey(scope.scopeKey);
  const valid = parsed && parsed.network !== 'persona';
  const writable = managementAvailable && distillAvailable;
  const tool = managementAvailable ? props.tool : undefined;
  React.useEffect(() => {
    // A palette command or bookmark can change the route without going through navigate().
    setRetentionFocus(focus => tool === 'retention' && focus?.key === scope.scopeKey ? focus : undefined);
  }, [tool, scope.scopeKey]);
  const navigate = (next?: MemoryTool) => {
    props.onToolChange?.(next);
  };
  return <div className="memory-space">
    {managementAvailable && <MemoryToolNav tool={tool} navigate={navigate} />}
    <div className="memory-scope">
      <h2><MessageCircle size={16} />对话空间</h2>
      <ScopeField compact scopes={scope.scopes} value={scope.scopeKey} onChange={scope.setScopeKey}
        loading={scope.loading} error={scope.error} manual={scope.manual} onManualChange={scope.setManual} onReload={scope.reload} />
      {(tool || valid) && managementAvailable && <Button variant="outline" size="sm" onClick={() => setChoosing(true)}><BookUser size={14} />{tool ? '按账号选择' : '按账号找画像'}</Button>}
      {valid && <div className="memory-access">
        <strong><ShieldCheck size={14} />共享分区 · {writable ? '允许学习' : managementAvailable ? '禁止新增与修正' : '仅浏览记忆'}</strong>
        <p>{scope.scopeKey} · 不含独立人格记忆</p>
      </div>}
    </div>
    {managementAvailable && choosing && <ProfilePicker conversation={!!tool} close={() => setChoosing(false)} choose={key => {
      props.onFocusApplied?.(); scope.setScopeKey(key); scope.setManual(false); if (!tool) rememberView('portraits'); nextOpen(); setChoosing(false);
    }} />}
    {tool ? <MemoryToolView key={JSON.stringify([tool, scope.scopeKey, writable, openSeq])}
      tool={tool} scopeKey={valid ? scope.scopeKey : ''} writable={writable} recallAvailable={!!props.recallAvailable}
      proactiveAvailable={!!props.proactiveAvailable} onProactive={() => props.onProactive?.()}
      choose={() => setChoosing(true)} onJump={id => props.onOpenAtom?.(id)} navigate={navigate}
      onReviews={() => { rememberView('reviews'); navigate(); }}
      initialSeq={retentionFocus?.key === scope.scopeKey ? retentionFocus.seq : undefined}
      onRetention={seq => { setRetentionFocus({ key: scope.scopeKey, seq }); props.onToolChange?.('retention'); }}
      onRefresh={scope.reload} /> : valid ? <ScopedSpace key={JSON.stringify([scope.scopeKey, managementAvailable, writable, openSeq])} {...props} distillAvailable={writable}
      initialView={!managementAvailable && (view === 'portraits' || view === 'reviews') ? 'overview' : view} rememberView={rememberView} />
      : scope.loading ? <p role="status" className="memory-empty">正在加载对话空间…</p>
      : <section className="memory-start" aria-label="选择记忆范围">
          <div>
            <BookOpen size={24} />
            <h3>{scope.scopeKey ? '请检查对话空间标识' : '选择要查看的对话空间'}</h3>
            <p>{scope.manual ? '按「平台:类型:目标」输入完整标识。群聊使用 group，私聊使用 private，目标填写实际群号或会话 ID。'
              : '可以从上方选择已有会话。网页试聊默认不写记忆，需在「插件 → 网页聊天」开启允许写入记忆，确认学习模式后再发送消息。'}</p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="brand" onClick={() => scope.setManual(!scope.manual)}>{scope.manual ? '从列表选择' : '手填空间标识'}</Button>
              {managementAvailable && <Button size="sm" variant="outline" onClick={() => setChoosing(true)}><BookUser size={14} />画像管理</Button>}
              <Button size="sm" variant="outline" onClick={scope.reload}>刷新空间列表</Button>
            </div>
          </div>
          <ul>
            {managementAvailable && <li><BookUser size={17} /><div><strong>管理画像</strong><p>查看私聊偏好、群内约定和成员的发言依据，不与机器人人格混用。</p></div></li>}
            <li><List size={17} /><div><strong>按内容查找</strong><p>用关键词、日期或信源筛选事实和原始对话。</p></div></li>
            <li><Compass size={17} /><div><strong>在星图追溯</strong><p>沿连线核对记忆来源，回放不同时间的关系。</p></div></li>
            <li><ShieldCheck size={17} /><div><strong>按空间隔离</strong><p>只显示所选会话的共享记忆，不含独立人格记忆。</p></div></li>
          </ul>
        </section>}
  </div>;
}

// 作用域或权限变化时整体卸载，隔离草稿、确认回调、证据、媒体缓存与上次撤销。
function ScopedSpace({ theme, scope, focusAtomId: externalFocus, onFocusApplied: clearExternalFocus,
  initialView, rememberView, distillAvailable, managementAvailable }: SpaceProps & { rememberView: (view: MemoryView) => void }): React.JSX.Element {
  const [jump, setJump] = React.useState<string>();
  const [graphAnchor, setGraphAnchor] = React.useState(externalFocus);
  const focusAtomId = externalFocus ?? jump;
  const onFocusApplied = React.useCallback(() => {
    setJump(undefined);
    if (externalFocus) clearExternalFocus?.();
  }, [externalFocus, clearExternalFocus]);
  const [loadedGraph, setLoadedGraph] = React.useState<{ anchor?: string; data: StudioGraph } | null>(null);
  const graph = loadedGraph && loadedGraph.anchor === graphAnchor ? loadedGraph.data : null;
  const [health, setHealth] = React.useState<StudioHealth | null>(null);
  const [members, setMembers] = React.useState<StudioMember[]>([]);
  const [membersOpen, setMembersOpen] = React.useState(false);
  const [claimOpen, setClaimOpen] = React.useState(false);
  const [correction, setCorrection] = React.useState<StudioEvidence['atom']>();
  const [claimDraft, setClaimDraft] = React.useState<{
    content: string;
    subjectKey: string;
    visibility: ClaimVisibility;
    temporal?: StudioGraphClaimMetadata['temporal'];
  }>(() => ({ content: '', subjectKey: '', visibility: defaultClaimVisibility(scope.scopeKey) }));
  const [claiming, setClaiming] = React.useState(false);
  const [distilling, setDistilling] = React.useState(false);

  const [hops, setHops] = React.useState(1);
  const [maxNodes, setMaxNodes] = React.useState(120);
  const [atSeq, setAtSeq] = React.useState<number | null>(null);
  const [playing, setPlaying] = React.useState(false);

  const [visualMode, setVisualMode] = React.useState<'starmap' | 'classic'>(() => {
    try {
      return localStorage.getItem('kenshio:space-visual-mode') === 'classic' ? 'classic' : 'starmap';
    } catch {
      return 'starmap';
    }
  });
  const [viewMode, setViewMode] = React.useState<MemoryView>(externalFocus ? 'graph' : initialView ?? 'overview');
  const [browse, setBrowse] = React.useState<{ filter?: Partial<MemoryQuery>; key: number }>({ key: 0 });
  const [portraitUid, setPortraitUid] = React.useState<string>();
  const [profileReview, setProfileReview] = React.useState(false);
  const isGroup = parseScopeKey(scope.scopeKey)?.chatType === 'group';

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
  const [selectedId, setSelectedId] = React.useState<string | undefined>();
  const [hoveredId, setHoveredId] = React.useState<string | undefined>();
  const [detail, setEvidence] = React.useState<StudioEvidence | null>(null);
  const evidence = detail?.atom.id === selectedId ? detail : null;
  const [evidenceError, setEvidenceError] = React.useState('');
  const [evidenceLoading, setEvidenceLoading] = React.useState(false);
  const [lightboxUrl, setLightboxUrl] = React.useState<string | null>(null);
  const [lastForget, setLastForget] = React.useState<{ atomId: string; linkId: string } | null>(null);
  const [confirmState, setConfirmState] = React.useState<ConfirmState | null>(null);
  const [confirming, setConfirming] = React.useState(false);

  const [loading, setLoading] = React.useState(false);
  const [reload, setReload] = React.useState(0);
  const [error, setError] = React.useState('');
  const [stageSize, setStageSize] = React.useState<{ width: number; height: number }>({
    width: 960,
    height: 620,
  });
  const [imageCacheTick, setImageCacheTick] = React.useState(0);


  const wrapRef = React.useRef<HTMLDivElement | null>(null);
  const stageRef = React.useRef<HTMLDivElement | null>(null);
  const fgRef = React.useRef<ForceGraphMethods<StarNode, StarLink> | undefined>(undefined);
  const posCacheRef = React.useRef<Map<string, { x: number; y: number }>>(new Map());
  const imageCacheRef = React.useRef<Map<string, CachedBlobImage>>(new Map());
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

  const refresh = React.useCallback(() => setReload((v) => v + 1), []);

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
  }, [fullscreen, viewMode]);

  // 卸载时释放全部已创建的 Blob ObjectURL，避免内存泄漏。
  React.useEffect(() => {
    const cache = imageCacheRef.current;
    return () => {
      for (const entry of cache.values()) {
        if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl);
      }
      cache.clear();
    };
  }, []);

  // 带鉴权加载 `/api/media/blobs/:sha256` 并缓存为 HTMLImageElement（供星图微缩图与抽屉原图共用）。
  const ensureBlobImage = React.useCallback((sha: string, scopeKey: string) => {
    const url = scopedMediaUrl(sha, scopeKey);
    const cache = imageCacheRef.current;
    if (cache.has(url)) return;
    cache.set(url, { status: 'loading' });
    fetch(url, {
      headers: authHeaders(),
      credentials: 'same-origin',
    })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.blob();
      })
      .then((blob) => {
        if (!cache.has(url)) return;
        const objectUrl = URL.createObjectURL(blob);
        cache.set(url, { status: 'loading', objectUrl });
        const img = new Image();
        img.decoding = 'async';
        img.onload = () => {
          if (!cache.has(url)) return;
          cache.set(url, { status: 'ready', img, objectUrl });
          setImageCacheTick((n) => n + 1);
        };
        img.onerror = () => {
          URL.revokeObjectURL(objectUrl);
          cache.set(url, { status: 'error' });
        };
        img.src = objectUrl;
      })
      .catch(() => {
        cache.set(url, { status: 'error' });
      });
  }, []);

  React.useEffect(() => {
    if (externalFocus) {
      setGraphAnchor(externalFocus);
      setViewMode('graph');
    }
  }, [externalFocus]);

  // 拉取图谱数据（支持 atSeq 历史切片）
  React.useEffect(() => {
    if (viewMode !== 'graph') {
      setLoadedGraph(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError('');
    fetchGraph(scope.scopeKey, {
      hops,
      maxNodes,
      focusAtomId: graphAnchor,
      category,
      sourceTrust,
      access,
      ...(atSeq !== null ? { atSeq } : {}),
    })
      .then((next) => {
        if (next.nodes.some(node => node.scopeKey !== scope.scopeKey)) throw new Error('星图作用域不匹配');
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
  }, [scope.scopeKey, hops, maxNodes, atSeq, reload, category, sourceTrust, access, viewMode, graphAnchor]);

  // 拉取记忆健康度
  React.useEffect(() => {
    if (!scope.scopeKey || (viewMode !== 'list' && viewMode !== 'graph')) {
      setHealth(null);
      return;
    }
    let cancelled = false;
    fetchHealth(scope.scopeKey)
      .then((next) => {
        if (!cancelled) setHealth(next.scopeKey === scope.scopeKey ? next : null);
      })
      .catch(() => {
        if (!cancelled) setHealth(null);
      });
    return () => {
      cancelled = true;
    };
  }, [scope.scopeKey, reload, viewMode]);

  // 拉取群成员别名（弹窗展开时）
  React.useEffect(() => {
    if (!membersOpen || !scope.scopeKey) return;
    let cancelled = false;
    fetchMembers(scope.scopeKey)
      .then((next) => {
        if (!cancelled) setMembers(next);
      })
      .catch((err: unknown) => {
        if (!cancelled) showToast(`${friendlyError(err)} 请稍后重试或刷新页面。`, 'error');
      });
    return () => {
      cancelled = true;
    };
  }, [membersOpen, scope.scopeKey, reload, showToast]);

  // 选中节点时加载证据溯源与关联详情
  React.useEffect(() => {
    setEvidenceError('');
    setEvidence(null);
    if (!selectedId || !scope.scopeKey) {
      setEvidenceLoading(false);
      return;
    }
    let cancelled = false;
    setEvidenceLoading(true);
    fetchEvidence(selectedId, scope.scopeKey)
      .then((next) => {
        if (cancelled) return;
        if (next.atom.id !== selectedId || !('scopeKey' in next.atom) || next.atom.scopeKey !== scope.scopeKey) {
          throw new Error('记忆详情与当前选择不匹配');
        }
        setEvidence(next);
        if (next.atom.mediaSha256) ensureBlobImage(next.atom.mediaSha256, scope.scopeKey);
      })
      .catch((err: unknown) => {
        if (!cancelled) setEvidenceError(friendlyError(err));
      })
      .finally(() => {
        if (!cancelled) setEvidenceLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, scope.scopeKey, reload, ensureBlobImage]);

  // 预取当前图谱里所有带 mediaSha256 的节点图片
  React.useEffect(() => {
    if (!graph) return;
    for (const node of graph.nodes) {
      if (node.mediaSha256) ensureBlobImage(node.mediaSha256, node.scopeKey);
    }
  }, [graph, ensureBlobImage]);

  // 记忆生长时间轴自动播放
  const maxSeq = graph?.meta?.maxSeq ?? 0;
  React.useEffect(() => {
    if (!playing || maxSeq <= 1) return;
    const step = Math.max(1, Math.ceil(maxSeq / 24));
    const timer = window.setInterval(() => {
      setAtSeq((prev) => {
        const cur = prev ?? 1;
        if (cur >= maxSeq) {
          setPlaying(false);
          return null;
        }
        return Math.min(maxSeq, cur + step);
      });
    }, 850);
    return () => window.clearInterval(timer);
  }, [playing, maxSeq]);

  // 构造稳定且带坐标缓存的 ForceGraph2D 数据集
  const graphData = React.useMemo<{ nodes: StarNode[]; links: StarLink[] }>(() => {
    if (!graph) return { nodes: [], links: [] };
    const visibleNodes: StarNode[] = [];
    const visibleIds = new Set<string>();

    for (const raw of graph.nodes) {
      const kind = kindOf(raw.kind, raw.entityAnchor);
      if (!kindFilters[kind]) continue;
      if (kind === 'utterance' && !showUtterances) continue;
      if (!showOrphans && !category && !sourceTrust && !access && isOrphan(raw) && !raw.entityAnchor && !raw.mediaSha256) continue;
      const cached = posCacheRef.current.get(raw.id);
      visibleIds.add(raw.id);
      visibleNodes.push({
        id: raw.id,
        atomId: raw.atomId,
        scopeKey: raw.scopeKey,
        label: compactNodeLabel(raw),
        fullLabel: raw.label || compactNodeLabel(raw),
        kind,
        rawKind: raw.kind,
        seq: raw.seq,
        isActive: raw.isActive,
        entityAnchor: Boolean(raw.entityAnchor),
        degree: raw.degree ?? 0,
        createdAt: raw.createdAt,
        expiresAt: raw.expiresAt,
        accessCount: raw.accessCount,
        episode: raw.episode,
        openLoop: raw.openLoop,
        sourceTrust: raw.sourceTrust,
        visibility: raw.visibility,
        ...(raw.subjectName ? { subjectName: raw.subjectName } : {}),
        ...(raw.authorRole ? { authorRole: raw.authorRole } : {}),
        ...(raw.authorId ? { authorId: raw.authorId } : {}),
        ...(raw.authorName ? { authorName: raw.authorName } : {}),
        ...(raw.mediaSha256 ? { mediaSha256: raw.mediaSha256 } : {}),
        ...(cached ? { x: cached.x, y: cached.y } : {}),
      });
    }

    const visibleLinks: StarLink[] = [];
    for (const edge of graph.edges) {
      const rel = edge.relation as RelationFilter;
      if (ALL_RELATIONS.includes(rel) && !relationFilters[rel]) continue;
      if (!visibleIds.has(edge.src) || !visibleIds.has(edge.dst)) continue;
      visibleLinks.push({
        id: edge.id,
        linkId: edge.linkId,
        source: edge.src,
        target: edge.dst,
        srcId: edge.src,
        dstId: edge.dst,
        relation: edge.relation,
        weight: edge.weight,
        ...(edge.evidence ? { evidence: edge.evidence } : {}),
      });
    }

    return { nodes: visibleNodes, links: visibleLinks };
  }, [graph, kindFilters, relationFilters, showOrphans, showUtterances, category, sourceTrust, access]);

  // 计算 1 跳邻接表（用于点亮星座邻域 & 抽屉里的一键飞跃）
  const adjacencyMap = React.useMemo(() => {
    const map = new Map<string, Array<{ targetId: string; relation: string; linkId: string }>>();
    for (const link of graphData.links) {
      const s = link.srcId;
      const t = link.dstId;
      if (!map.has(s)) map.set(s, []);
      if (!map.has(t)) map.set(t, []);
      map.get(s)!.push({ targetId: t, relation: link.relation, linkId: link.linkId });
      map.get(t)!.push({ targetId: s, relation: link.relation, linkId: link.linkId });
    }
    return map;
  }, [graphData.links]);

  const nodeById = React.useMemo(() => {
    const map = new Map<string, StarNode>();
    for (const node of graphData.nodes) map.set(node.id, node);
    return map;
  }, [graphData.nodes]);

  const activeFocusId = selectedId ?? hoveredId;
  const focusNeighbors = React.useMemo(() => {
    const set = new Set<string>();
    if (!activeFocusId) return set;
    set.add(activeFocusId);
    for (const edge of adjacencyMap.get(activeFocusId) ?? []) {
      set.add(edge.targetId);
    }
    return set;
  }, [activeFocusId, adjacencyMap]);

  // 调整力导向物理参数，让星图分布舒展透气
  React.useEffect(() => {
    const fg = fgRef.current;
    if (!fg || viewMode !== 'graph') return;
    const charge = fg.d3Force('charge') as { strength?: (n: number) => void } | undefined;
    charge?.strength?.(-150);
    const link = fg.d3Force('link') as { distance?: (n: number) => void } | undefined;
    link?.distance?.(66);
  }, [graphData, viewMode]);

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
    if (viewMode === 'list') {
      settledNodesRef.current = null;
      setViewMode('graph');
    } else {
      setSelectedId(focusAtomId);
      if (settledNodesRef.current === graphData.nodes) applyFocus();
    }
  }, [focusAtomId, graphAnchor, graph, loading, error, nodeById, kindFilters, showToast, onFocusApplied, viewMode, graphData.nodes, applyFocus]);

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
    for (const node of graphData.nodes) {
      if (typeof node.x === 'number' && typeof node.y === 'number') {
        posCacheRef.current.set(node.id, { x: node.x, y: node.y });
      }
    }
    if (applyFocus()) return;
    if (!initialFitDoneRef.current && graphData.nodes.length > 0 && fgRef.current) {
      initialFitDoneRef.current = true;
      fgRef.current.zoomToFit(420, 64);
    }
  }, [graphData.nodes, applyFocus]);

  // 自定义节点绘制：实现缩放分层 LOD + 圆形裁剪微缩图 + 柔和星晕
  const paintNode = React.useCallback(
    (nodeObj: NodeObject, ctx: CanvasRenderingContext2D, globalScale: number) => {
      void imageCacheTick;
      const node = nodeObj as StarNode;
      if (typeof node.x !== 'number' || typeof node.y !== 'number') return;

      const x = node.x;
      const y = node.y;
      const isSelected = selectedId === node.id;
      const isHovered = hoveredId === node.id;
      const inFocus = !activeFocusId || focusNeighbors.has(node.id);
      const alpha = inFocus ? (node.isActive ? 1 : 0.45) : 0.16;

      const meta = KIND_META[node.kind];
      const baseColor = isDarkCanvas ? meta.starmapColor : meta.classicColor;
      const baseR = baseRadiusOf(node);
      const hasMedia = Boolean(node.mediaSha256);
      const cachedImg = node.mediaSha256 ? imageCacheRef.current.get(scopedMediaUrl(node.mediaSha256, node.scopeKey)) : undefined;
      const imgReady = Boolean(
        cachedImg?.status === 'ready' && cachedImg.img && cachedImg.img.complete && cachedImg.img.naturalWidth > 0,
      );

      // 图文节点拉近平滑浮现圆形微缩图
      const thumbMix = hasMedia
        ? isSelected
          ? 1
          : clamp((globalScale - 1.0) / 0.72, 0, 1)
        : 0;
      const radius = baseR + thumbMix * 8.5 + (isSelected ? 1.8 : isHovered ? 1 : 0);

      ctx.save();
      ctx.globalAlpha = alpha;

      const glowRgb = meta.starmapGlowRgb;
      const isHubStar = node.kind === 'entity' || node.degree >= 4;

      // 1) 深空多层恒星日冕光晕 + 枢纽星环 + 十字星芒（零 shadowBlur，纯渐变 60fps）
      if (isStarmap) {
        const haloScale = isSelected ? 4.4 : isHovered ? 3.8 : isHubStar ? 3.4 : node.kind === 'utterance' ? 2.1 : 2.7;
        const haloR = radius * haloScale;
        const outerAlpha = isSelected ? 0.42 : isHovered ? 0.34 : isHubStar ? 0.28 : node.kind === 'utterance' ? 0.14 : 0.21;
        const grad = ctx.createRadialGradient(x, y, radius * 0.18, x, y, haloR);
        grad.addColorStop(0, `rgba(255, 255, 255, ${(outerAlpha * 0.9).toFixed(3)})`);
        grad.addColorStop(0.28, `rgba(${glowRgb}, ${outerAlpha.toFixed(3)})`);
        grad.addColorStop(0.65, `rgba(${glowRgb}, ${(outerAlpha * 0.26).toFixed(3)})`);
        grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(x, y, haloR, 0, Math.PI * 2);
        ctx.fill();

        if ((node.kind === 'entity' && node.degree >= 2) || isSelected) {
          drawOrbitalRing(
            ctx,
            x,
            y,
            radius,
            glowRgb,
            isSelected ? 0.55 : 0.3,
            (isSelected ? 1.15 : 0.8) / Math.max(0.75, globalScale * 0.6),
          );
        }

        if (isSelected || isHovered || node.kind === 'entity' || node.kind === 'directive' || node.degree >= 4) {
          const spikeLen = radius * (isSelected ? 3.9 : isHovered ? 3.2 : node.kind === 'entity' ? 2.9 : 2.3);
          const spikeWidth = (isSelected ? 1.35 : 0.95) / Math.max(0.7, globalScale * 0.55);
          drawStarSpikes(
            ctx,
            x,
            y,
            spikeLen,
            spikeWidth,
            glowRgb,
            isSelected ? 0.92 : isHovered ? 0.8 : 0.62,
            isSelected || node.kind === 'entity',
          );
        }
      }

      // 2) 星体核心 / 图文圆形微缩图
      if (thumbMix > 0.05 && imgReady && cachedImg?.img) {
        const img = cachedImg.img;
        const side = Math.min(img.naturalWidth, img.naturalHeight);
        const sx = (img.naturalWidth - side) / 2;
        const sy = (img.naturalHeight - side) / 2;

        // 底层圆盘兜底
        ctx.fillStyle = isDarkCanvas ? '#11172a' : '#e4e7ec';
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();

        // 圆形裁剪微缩图
        ctx.save();
        ctx.globalAlpha = alpha * thumbMix;
        ctx.beginPath();
        ctx.arc(x, y, Math.max(1, radius - 0.8), 0, Math.PI * 2);
        ctx.clip();
        ctx.drawImage(img, sx, sy, side, side, x - radius, y - radius, radius * 2, radius * 2);
        ctx.restore();

        // 星光发光边框环
        ctx.strokeStyle = isSelected
          ? '#7dd3fc'
          : isDarkCanvas
            ? `rgba(${glowRgb}, 0.88)`
            : 'rgba(37, 99, 235, 0.55)';
        ctx.lineWidth = (isSelected ? 2.2 : 1.35) / Math.max(0.8, globalScale * 0.6);
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        // 星体球面立体渐变内核（深空模式呈星辰辉光，清爽模式保持利落实色）
        if (isStarmap) {
          const sphere = ctx.createRadialGradient(
            x - radius * 0.28,
            y - radius * 0.28,
            radius * 0.08,
            x,
            y,
            radius,
          );
          sphere.addColorStop(0, '#ffffff');
          sphere.addColorStop(0.38, baseColor);
          sphere.addColorStop(1, `rgba(${glowRgb}, 0.72)`);
          ctx.fillStyle = sphere;
        } else {
          ctx.fillStyle = baseColor;
        }
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();

        // 恒星与高亮节点的炽白核心
        if (isStarmap && (node.kind === 'entity' || node.kind === 'directive' || isSelected)) {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
          ctx.beginPath();
          ctx.arc(x, y, radius * 0.34, 0, Math.PI * 2);
          ctx.fill();
        }

        // 远景下的图文记忆双圈提示环，提示放大可看图
        if (hasMedia) {
          ctx.strokeStyle = isDarkCanvas ? 'rgba(56, 189, 248, 0.82)' : 'rgba(37, 99, 235, 0.55)';
          ctx.lineWidth = 1.0 / Math.max(0.7, globalScale * 0.5);
          ctx.beginPath();
          ctx.arc(x, y, radius + 2.6, 0, Math.PI * 2);
          ctx.stroke();
        }

        if (isSelected || isHovered) {
          ctx.strokeStyle = isSelected
            ? isDarkCanvas ? '#7dd3fc' : '#2563eb'
            : isDarkCanvas ? `rgba(${glowRgb}, 0.85)` : 'rgba(15,23,42,0.5)';
          ctx.lineWidth = (isSelected ? 1.7 : 1.35) / Math.max(0.7, globalScale * 0.5);
          ctx.beginPath();
          ctx.arc(x, y, radius + 2.6, 0, Math.PI * 2);
          ctx.stroke();
          if (isSelected && isStarmap) {
            ctx.strokeStyle = `rgba(${glowRgb}, 0.35)`;
            ctx.lineWidth = 1.0 / Math.max(0.7, globalScale * 0.5);
            ctx.beginPath();
            ctx.arc(x, y, radius + 5.2, 0, Math.PI * 2);
            ctx.stroke();
          }
        }
      }

      // 3) 缩放分级文字标签（防拥挤）
      const shouldShowLabel =
        isSelected ||
        isHovered ||
        (activeFocusId && inFocus && globalScale >= 0.7) ||
        (node.kind === 'entity' && globalScale >= 0.45) ||
        (hasMedia && globalScale >= 1.05) ||
        (node.degree >= 2 && globalScale >= 1.15) ||
        (node.kind !== 'utterance' && globalScale >= 1.65) ||
        globalScale >= 2.35;

      if (shouldShowLabel) {
        const screenFontSize = isSelected || node.kind === 'entity' ? 11.5 : 10.5;
        const fontSize = screenFontSize / globalScale;
        const labelAlpha =
          isSelected || isHovered || node.kind === 'entity'
            ? alpha
            : alpha * clamp((globalScale - 0.85) / 0.65, 0.35, 0.92);

        ctx.globalAlpha = labelAlpha;
        ctx.font = `${isSelected || node.kind === 'entity' ? '600' : '500'} ${fontSize}px Inter, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';

        const labelText = node.label;
        const textWidth = ctx.measureText(labelText).width;
        const padX = 4.5 / globalScale;
        const padY = 2.2 / globalScale;
        const labelY = y + radius + 3.5 / globalScale;

        if (isSelected || isHovered || node.kind === 'entity' || thumbMix > 0.5) {
          ctx.fillStyle = isDarkCanvas ? 'rgba(10, 13, 20, 0.74)' : 'rgba(255, 255, 255, 0.86)';
          drawRoundedRect(
            ctx,
            x - textWidth / 2 - padX,
            labelY - padY * 0.5,
            textWidth + padX * 2,
            fontSize + padY * 1.6,
            4 / globalScale,
          );
          ctx.fill();
        }

        ctx.fillStyle = isSelected
          ? isDarkCanvas
            ? '#f8fafc'
            : '#0f172a'
          : isDarkCanvas
            ? '#cbd5e1'
            : '#334155';
        ctx.fillText(labelText, x, labelY);
      }

      ctx.restore();
    },
    [selectedId, hoveredId, activeFocusId, focusNeighbors, isDarkCanvas, isStarmap, imageCacheTick],
  );

  // 点击热区与绘制半径严格同步
  const paintPointerArea = React.useCallback(
    (nodeObj: NodeObject, color: string, ctx: CanvasRenderingContext2D, globalScale: number) => {
      const node = nodeObj as StarNode;
      if (typeof node.x !== 'number' || typeof node.y !== 'number') return;
      const baseR = baseRadiusOf(node);
      const thumbBoost = node.mediaSha256 ? clamp((globalScale - 1.0) / 0.72, 0, 1) * 8.5 : 0;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(node.x, node.y, baseR + thumbBoost + 4, 0, Math.PI * 2);
      ctx.fill();
    },
    [],
  );

  const isEdgeHighlighted = React.useCallback(
    (linkObj: LinkObject): boolean => {
      if (!activeFocusId) return false;
      const link = linkObj as StarLink;
      const s = endpointId(link.source);
      const t = endpointId(link.target);
      return s === activeFocusId || t === activeFocusId;
    },
    [activeFocusId],
  );

  const linkColor = React.useCallback(
    (linkObj: LinkObject): string => {
      const link = linkObj as StarLink;
      const highlighted = isEdgeHighlighted(link);
      const dimmed = Boolean(activeFocusId) && !highlighted;
      if (link.relation === 'SUPERSEDES') {
        if (dimmed) return isDarkCanvas ? 'rgba(251, 191, 36, 0.08)' : 'rgba(217, 119, 6, 0.1)';
        return highlighted
          ? isDarkCanvas ? 'rgba(251, 191, 36, 0.92)' : 'rgba(217, 119, 6, 0.85)'
          : isDarkCanvas ? 'rgba(251, 191, 36, 0.38)' : 'rgba(217, 119, 6, 0.38)';
      }
      if (link.relation === 'DERIVED_FROM') {
        if (dimmed) return isDarkCanvas ? 'rgba(167, 139, 250, 0.07)' : 'rgba(79, 70, 229, 0.08)';
        return highlighted
          ? isDarkCanvas ? 'rgba(196, 181, 253, 0.86)' : 'rgba(79, 70, 229, 0.75)'
          : isDarkCanvas ? 'rgba(167, 139, 250, 0.28)' : 'rgba(79, 70, 229, 0.24)';
      }
      if (dimmed) return isDarkCanvas ? 'rgba(148, 163, 184, 0.06)' : 'rgba(15, 23, 42, 0.06)';
      return highlighted
        ? isDarkCanvas ? 'rgba(56, 189, 248, 0.90)' : 'rgba(37, 99, 235, 0.75)'
        : isDarkCanvas ? 'rgba(129, 140, 248, 0.30)' : 'rgba(15, 23, 42, 0.16)';
    },
    [activeFocusId, isEdgeHighlighted, isDarkCanvas],
  );

  // 业务操作：手动录入记忆、触发整理、回滚版本、遗忘记忆、收权成员
  const openEditor = (target?: StudioEvidence['atom']) => {
    if (!distillAvailable || (target && target.kind !== 'claim')) return;
    setCorrection(target);
    setClaimDraft({ content: target?.content ?? '', subjectKey: '', visibility: defaultClaimVisibility(scope.scopeKey), temporal: target?.temporal });
    setClaimOpen(true);
  };
  const handleCreateClaim = async () => {
    if (!distillAvailable || claiming || !claimDraft.content.trim() || claimDraft.content.length > 4000
      || (correction?.content.trim() === claimDraft.content.trim() && correction.temporal === claimDraft.temporal)) return;
    setClaiming(true);
    try {
      const res = await createClaim({
        scopeKey: scope.scopeKey,
        content: claimDraft.content.trim(),
        temporal: claimDraft.temporal,
        ...(correction ? { supersedeAtomId: correction.id } : {
          subjectKey: claimDraft.subjectKey.trim() || undefined, visibility: claimDraft.visibility,
        }),
      });
      setClaimOpen(false);
      setClaimDraft({ content: '', subjectKey: '', visibility: defaultClaimVisibility(scope.scopeKey) });
      showToast(correction ? '已追加新版本，原记忆保留在历史中' : '已录入长期记忆', 'success');
      refresh();
      setSelectedId(viewMode === 'graph' ? res.atom.id : undefined);
      if (viewMode === 'graph') setGraphAnchor(res.atom.id);
    } catch (err) {
      showToast(`${friendlyError(err)} 请检查内容后重试。`, 'error');
    } finally {
      setClaiming(false);
    }
  };

  const handleDistill = async () => {
    if (!distillAvailable || distilling) return;
    setDistilling(true);
    try {
      const res = await distillScope(scope.scopeKey);
      showToast(res.message || (res.ok ? '记忆整理已完成' : '本次没有完成整理'), res.ok ? 'success' : 'info');
      refresh();
    } catch (err) {
      showToast(`${friendlyError(err)} 请稍后重试或检查模型路由。`, 'error');
    } finally {
      setDistilling(false);
    }
  };

  const confirmDistill = () => setConfirmState({
    title: '整理当前空间的记忆？', message: '将调用蒸馏模型处理待整理的消息，可能新增或更替长期事实，并消耗模型预算。',
    confirmText: '开始整理', danger: false, run: handleDistill,
  });

  const handleRollback = (linkId: string, mergedAtomId?: string) => {
    if (!managementAvailable) return;
    setConfirmState({
      title: mergedAtomId ? '撤销整个合并批次？' : '撤销这次记忆更新？',
      message: mergedAtomId ? '撤销合并后将恢复这一批次的旧记忆。' : '撤销后将恢复上一版本的记忆为当前生效状态，历史留痕仍完整保留。',
      confirmText: '确认撤销',
      danger: false,
      run: async () => {
        try {
          if (mergedAtomId) await rollbackSupersedeBatch(mergedAtomId, scope.scopeKey);
          else await rollbackSupersede(linkId, scope.scopeKey);
          showToast('已撤销该次记忆更新', 'success');
          setLastForget(null);
          refresh();
        } catch (err) {
          showToast(`${friendlyError(err)} 请刷新页面后重试。`, 'error');
        }
      },
    });
  };

  const handleForget = (atomId: string, seq: number) => {
    if (!managementAvailable) return;
    setConfirmState({
      title: `归档记忆 #${seq}？`,
      message: '归档会让这条记忆停止参与召回，保留原文和版本记录。可通过撤销遗忘恢复。',
      confirmText: '确认归档',
      danger: true,
      run: async () => {
        try {
          const res = await forgetClaim(atomId, scope.scopeKey, '用户手动遗忘');
          setLastForget({ atomId, linkId: res.linkId });
          setSelectedId(undefined);
          showToast('已遗忘该条记忆（可点击顶部撤销按钮恢复）', 'info');
          refresh();
        } catch (err) {
          showToast(`${friendlyError(err)} 请稍后重试。`, 'error');
        }
      },
    });
  };

  const handleRevokeMember = (member: StudioMember) => {
    setConfirmState({
      title: `移除成员「${member.alias || member.uid}」别名？`,
      message: '撤销此成员凭群成员记录从私聊召回本群共享信息的授权。不会删除画像或聊天原话，新的有效成员事件可重新建立授权。',
      confirmText: '确认移除',
      danger: true,
      run: async () => {
        try {
          await revokeMember(scope.scopeKey, member.uid);
          setMembers((prev) => prev.filter((item) => item.uid !== member.uid));
          showToast('已收回该成员别名记录', 'success');
          refresh();
        } catch (err) {
          showToast(`${friendlyError(err)} 请稍后重试。`, 'error');
        }
      },
    });
  };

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
    if ((claimOpen || confirmState || membersOpen) && document.fullscreenElement === wrapRef.current && wrapRef.current) {
      void document.exitFullscreen();
    }
  }, [claimOpen, confirmState, membersOpen]);

  const selectedNode = selectedId ? nodeById.get(selectedId) : undefined;
  const memberTarget = evidence?.atom.meta?.portrait === true ? evidence.atom.subjectKey?.match(/^user:([A-Za-z0-9_.@-]{1,128}):portrait\./)?.[1] : undefined;
  const selectedMediaSha = selectedNode?.mediaSha256 ?? evidence?.atom?.mediaSha256;
  const selectedMediaUrl = selectedMediaSha ? scopedMediaUrl(selectedMediaSha, selectedNode?.scopeKey ?? scope.scopeKey) : '';
  const selectedMediaSrc = imageCacheRef.current.get(selectedMediaUrl)?.objectUrl ?? selectedMediaUrl;
  const selectedNeighbors = selectedId ? adjacencyMap.get(selectedId) ?? [] : [];
  const mediaNodeCount = graphData.nodes.filter((n) => Boolean(n.mediaSha256)).length;
  const switchView = (next: typeof viewMode) => {
    if (next === viewMode) return;
    if (next === 'portraits') setPortraitUid(undefined);
    if (next === 'reviews') setProfileReview(false);
    rememberView(next);
    setPlaying(false);
    setSelectedId(undefined);
    setHoveredId(undefined);
    setHudOpen(false);
    if (next === 'graph') setGraphAnchor(undefined);
    else onFocusApplied();
    setViewMode(next);
  };
  const jumpToGraph = (id: string) => {
    switchView('graph');
    setGraphAnchor(id);
    setJump(id);
    setMemoryFilters({});
    setAtSeq(null);
  };
  const openPortrait = (uid: string) => {
    switchView('portraits');
    setPortraitUid(isGroup ? uid : undefined);
  };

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
          {fullscreen && <span className="break-all text-xs text-white">共享分区 · {scope.scopeKey}</span>}
          {!fullscreen && <div role="group" aria-label="记忆视图" className="memory-switch">
            <button type="button" aria-pressed={viewMode === 'overview'} onClick={() => switchView('overview')}><ChartColumn className="size-4" />记忆概览</button>
            <button type="button" aria-pressed={viewMode === 'list'} onClick={() => switchView('list')}><List className="size-4" />记忆清单</button>
            {managementAvailable && <button type="button" aria-pressed={viewMode === 'portraits'} onClick={() => switchView('portraits')}><BookUser className="size-4" />画像管理</button>}
            <button type="button" aria-pressed={viewMode === 'graph'} onClick={() => switchView('graph')}><Compass className="size-4" />星图</button>
            {managementAvailable && <button type="button" aria-pressed={viewMode === 'reviews'} onClick={() => switchView('reviews')}><ClipboardCheck className="size-4" />记忆审核</button>}
          </div>}
          {/* 星体搜索直达 */}
          {viewMode === 'graph' && <div className="relative w-full sm:w-56"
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
          </div>}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {lastForget && viewMode !== 'reviews' && (
            <Button
              variant="outline"
              size="xs"
              onClick={() => handleRollback(lastForget.linkId)}
            >
              <Undo2 className="size-3" />
              撤销遗忘
            </Button>
          )}

          {/* 星图 / 清爽模式切换 */}
          {viewMode === 'graph' && <>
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
          </>}
          {viewMode === 'portraits' && isGroup && <Button variant="outline" size="sm" onClick={() => setMembersOpen(true)}><Users size={14} />成员授权</Button>}
          {(viewMode === 'overview' || viewMode === 'list') && distillAvailable && <Button variant="outline" size="sm" loading={distilling} onClick={confirmDistill}>
            <Wand2 className="size-3.5" />整理记忆
          </Button>}
          {viewMode !== 'reviews' && viewMode !== 'portraits' && distillAvailable && <Button variant="brand" size="sm" onClick={() => openEditor()}>
            <Plus className="size-3" />
            录入记忆
          </Button>}
        </div>
      </div>

      {viewMode === 'overview' && <MemoryOverview scopeKey={scope.scopeKey} revision={reload} health={health}
        managementAvailable={managementAvailable} onJump={jumpToGraph} onRefresh={refresh} onOpen={switchView}
        onBrowse={filter => { setBrowse(prev => ({ filter, key: prev.key + 1 })); switchView('list'); }} />}
      {managementAvailable && viewMode === 'portraits' && <MemoryPortraits scopeKey={scope.scopeKey} revision={reload}
        onRefresh={refresh} onJump={jumpToGraph} initialUid={portraitUid}
        onReviews={() => { switchView('reviews'); setProfileReview(true); }}
        renderEditor={target => <ProfileEditor {...target} scopeKey={scope.scopeKey} revision={reload}
          writable={distillAvailable} onRefresh={() => { refresh(); scope.reload(); }} onJump={jumpToGraph} />} />}
      {managementAvailable && <MemoryReviews active={viewMode === 'reviews'} scopeKey={scope.scopeKey} onApproved={refresh}
        revision={reload} initialKind={profileReview ? 'core_block_proposal' : undefined} writable={distillAvailable} />}
      {viewMode === 'graph' && <div role="group" aria-label="长期记忆筛选" className="memory-graph-filters">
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
      </div>}

      <MemoryWorkbench key={browse.key} initialFilter={browse.filter} active={viewMode === 'list'} scopeKey={scope.scopeKey} revision={reload}
        onPortrait={managementAvailable ? openPortrait : undefined}
        health={health} selectedId={selectedId} evidence={evidence} error={evidenceError}
        mediaSrc={imageCacheRef.current.get(selectedMediaUrl)?.objectUrl} onPreview={setLightboxUrl}
        onSelect={setSelectedId} onRefresh={refresh}
        onCreate={distillAvailable ? () => openEditor() : undefined}
        onCorrect={distillAvailable ? openEditor : undefined}
        onArchive={managementAvailable ? handleForget : undefined}
        onRollback={managementAvailable ? handleRollback : undefined}
        onJump={jumpToGraph} />
      {viewMode === 'graph' && (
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
                    <Button size="sm" variant="outline" onClick={() => { setMemoryFilters({}); setPlaying(false); setAtSeq(null); }}>清除筛选并回到最新</Button>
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
                <Button variant="outline" size="xs" className="flex-1" onClick={() => setMembersOpen(true)}>
                  <Users className="size-3" />
                  群成员
                </Button>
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

          {/* 底部极简记忆生长时间轴（直连后端 atSeq） */}
          {maxSeq > 1 && (
            <div
              className={cn(
                'memory-timeline absolute bottom-3 left-1/2 z-10 flex w-[min(25rem,calc(100%-17rem))] -translate-x-1/2 items-center gap-2.5 rounded-full px-3.5 py-2 text-[12px]',
                isStarmap ? 'starmap-hud' : 'classic-hud text-zinc-700 dark:text-zinc-200',
              )}
            >
              <button
                type="button"
                aria-label={playing ? '暂停记忆生长回放' : '播放记忆生长回放'}
                title={playing ? '暂停生长回放' : '播放记忆生长'}
                onClick={() => {
                  if (!playing && (atSeq === null || atSeq >= maxSeq)) {
                    setAtSeq(1);
                  }
                  setPlaying((v) => !v);
                }}
                className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[var(--coss-brand-soft)] text-[var(--coss-brand-fg)] transition-colors hover:bg-[var(--coss-brand)]/25"
              >
                {playing ? <Pause className="size-3" /> : <Play className="size-3 translate-x-[0.5px]" />}
              </button>
              <input
                type="range"
                min={1}
                max={maxSeq}
                value={atSeq ?? maxSeq}
                aria-label="记忆生长时间轴"
                onChange={(e) => {
                  setPlaying(false);
                  const val = Number(e.target.value);
                  setAtSeq(val >= maxSeq ? null : val);
                }}
                className={cn('starmap-slider flex-1', !isStarmap && 'classic-slider')}
              />
              <span className="shrink-0 font-mono text-[12px] opacity-80">
                #{atSeq ?? maxSeq}/{maxSeq}
              </span>
              {atSeq !== null && (
                <button
                  type="button"
                  onClick={() => {
                    setPlaying(false);
                    setAtSeq(null);
                  }}
                  className="shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-[12px] font-medium text-[var(--coss-brand-fg)] hover:bg-[var(--coss-brand-soft)]"
                >
                  最新
                </button>
              )}
            </div>
          )}

          {/* 右侧图文联动半透明磨砂详情抽屉 */}
          {selectedNode && (
            <aside
              className={cn(
                'absolute bottom-3 right-3 top-3 z-20 flex w-[min(22rem,calc(100%-1.5rem))] flex-col overflow-hidden rounded-[16px]',
                isStarmap ? 'starmap-drawer' : 'classic-drawer text-zinc-800 dark:text-zinc-100',
              )}
            >
              {/* 抽屉头部 */}
              <div className="flex items-center justify-between gap-2 border-b border-current/10 px-4 py-3">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className={cn(
                      'shrink-0 rounded-md px-2 py-0.5 text-[12px] font-medium',
                      isStarmap ? KIND_META[selectedNode.kind].badgeStarmap : KIND_META[selectedNode.kind].badgeClassic,
                    )}
                  >
                    {isStarmap ? KIND_META[selectedNode.kind].starTitle : KIND_META[selectedNode.kind].label}
                  </span>
                  <span className="truncate font-mono text-[12px] opacity-55">#{selectedNode.seq}</span>
                </div>
                <button
                  type="button"
                  onClick={() => { onFocusApplied(); setSelectedId(undefined); }}
                  aria-label="关闭详情抽屉"
                  className="cursor-pointer rounded-lg p-1 opacity-70 transition-opacity hover:bg-current/10 hover:opacity-100"
                >
                  <X className="size-4" />
                </button>
              </div>

              {/* 抽屉主体：高清原图 + 正文 + 关联飞跃 + 证据溯源 */}
              <div className="flex-1 space-y-4 overflow-y-auto p-4 text-[13px]">
                {/* 顶部高清原图预览（点击看大图） */}
                {selectedMediaSha && selectedMediaSrc && (
                  <button
                    type="button"
                    onClick={() => setLightboxUrl(selectedMediaSrc)}
                    className="group relative block w-full cursor-pointer overflow-hidden rounded-xl border border-current/10 bg-black/25"
                    title="点击查看高清原图"
                  >
                    <img
                      src={selectedMediaSrc}
                      alt={selectedNode.fullLabel}
                      className="max-h-52 w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
                    />
                    <span className="absolute bottom-2 right-2 inline-flex items-center gap-1 rounded-md bg-black/65 px-2 py-0.5 text-[12px] text-white backdrop-blur-sm">
                      <Expand className="size-2.5" />
                      查看大图
                    </span>
                  </button>
                )}

                {/* 记忆正文 */}
                <div className="space-y-1.5">
                  <p className="text-[13px] font-medium leading-relaxed whitespace-pre-wrap break-words">
                    {evidence?.atom.content || selectedNode.fullLabel}
                  </p>
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12px] opacity-65">
                    {selectedNode.kind === 'utterance' && (
                      <>
                        <span
                          className={cn(
                            'rounded px-1.5 py-0.5 font-medium',
                            selectedNode.authorRole === 'bot'
                              ? 'bg-zinc-300/20 text-inherit'
                              : 'bg-teal-500/15 text-[#2dd4bf]',
                          )}
                        >
                          {speakerLabel(selectedNode)}
                        </span>
                        <span>·</span>
                      </>
                    )}
                    <span>{formatRelativeTime(selectedNode.createdAt)}</span>
                    {evidence?.atom.temporal === 'plan' && <span>计划 · 未证实完成</span>}
                    {evidence?.atom.temporal === 'past' && <span>过去的情况</span>}
                    {evidence?.atom.basis === 'reported' && <span>转述或推断</span>}
                    {selectedNode.expiresAt !== undefined && <span>· {selectedNode.expiresAt <= Date.now() ? "已过期" : "有效至"} {formatTime(selectedNode.expiresAt)}</span>}
                    {selectedNode.rawKind === 'claim' && selectedNode.accessCount !== undefined && <span>· 访问 {selectedNode.accessCount} 次</span>}
                    <span>·</span>
                    <span>{formatVisibility(selectedNode.visibility)}</span>
                    {selectedNode.subjectName && (
                      <>
                        <span>·</span>
                        <span>对象：{selectedNode.subjectName}</span>
                      </>
                    )}
                    {typeof evidence?.atom.confidence === 'number' && (
                      <>
                        <span>·</span>
                        <span className="font-mono">置信 {Math.round(evidence.atom.confidence * 100)}%</span>
                      </>
                    )}
                  </div>
                </div>

                {(selectedNode.episode || selectedNode.openLoop || selectedNode.sourceTrust) && (
                  <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-[12px]">
                    {selectedNode.episode && (
                      <>
                        <dt className="opacity-65">情景区间</dt>
                        <dd>{formatTime(selectedNode.episode.validFrom)} 至 {formatTime(selectedNode.episode.validUntil)}</dd>
                      </>
                    )}
                    {selectedNode.openLoop && (
                      <>
                        <dt className="opacity-65">承诺</dt>
                        <dd>
                          {selectedNode.openLoop.status === 'resolved' ? '已结案' : '待闭环'} · 到期 {formatTime(selectedNode.openLoop.dueAt)}
                          {selectedNode.openLoop.resolvedAt !== undefined && ` · 结案 ${formatTime(selectedNode.openLoop.resolvedAt)}`}
                        </dd>
                      </>
                    )}
                    {selectedNode.sourceTrust && (
                      <>
                        <dt className="opacity-65">信源</dt>
                        <dd>{GRAPH_SOURCE_TRUST_LABELS[selectedNode.sourceTrust]}</dd>
                      </>
                    )}
                  </dl>
                )}

                {/* 关联节点一键飞跃跳转 */}
                {selectedNeighbors.length > 0 && (
                  <div className="space-y-2 border-t border-current/10 pt-3">
                    <div className="flex items-center justify-between text-[12px] font-medium opacity-75">
                      <span>关联记忆（点击飞跃）</span>
                      <span className="font-mono text-[12px]">{selectedNeighbors.length}</span>
                    </div>
                    <div className="space-y-1.5">
                      {selectedNeighbors.slice(0, 10).map((edge) => {
                        const target = nodeById.get(edge.targetId);
                        if (!target) return null;
                        return (
                          <button
                            key={`${edge.linkId}-${edge.targetId}`}
                            type="button"
                            onClick={() => flyToNode(target.id, { select: true })}
                            className="flex w-full cursor-pointer items-center gap-2 rounded-[10px] border border-current/10 bg-current/[0.04] px-2.5 py-2 text-left transition-colors hover:border-[var(--coss-brand-border)] hover:bg-[var(--coss-brand-soft)]"
                          >
                            <span className={cn('size-2 shrink-0 rounded-full', KIND_META[target.kind].dotClass)} />
                            <span className="min-w-0 flex-1 truncate text-[12px] font-medium">{target.label}</span>
                            <span className="shrink-0 rounded bg-current/10 px-1.5 py-0.5 text-[11px] opacity-75">
                              {relationLabel(edge.relation)}
                            </span>
                            <ArrowUpRight className="size-3 shrink-0 opacity-60" />
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* 证据溯源 */}
                <div className="space-y-2 border-t border-current/10 pt-3">
                  <div className="flex items-center gap-1.5 text-[12px] font-medium opacity-75">
                    <Layers className="size-3.5" />
                    <span>证据溯源与版本演进</span>
                  </div>
                  {evidenceError ? <p role="alert">{evidenceError}</p> : evidenceLoading ? (
                    <div className="space-y-1.5">
                      <div className="h-8 animate-pulse rounded-lg bg-current/10" />
                      <div className="h-8 animate-pulse rounded-lg bg-current/10" />
                    </div>
                  ) : (
                    <>
                      {evidence?.evidence && evidence.evidence.length > 0 ? (
                        <div className="space-y-1.5">
                          {evidence.evidence.map((ev) => (
                            <div
                              key={ev.linkId}
                              className="rounded-[10px] border border-current/10 bg-current/[0.03] px-2.5 py-2 text-[12px] leading-relaxed"
                            >
                              <div className="mb-0.5 flex items-center justify-between text-[12px] opacity-60">
                                <span>{relationLabel(ev.relation)}</span>
                                {nodeById.has(ev.atomId) && (
                                  <button
                                    type="button"
                                    onClick={() => flyToNode(ev.atomId, { select: true })}
                                    className="cursor-pointer text-[var(--coss-brand-fg)] hover:underline"
                                  >
                                    定位节点 →
                                  </button>
                                )}
                              </div>
                              <p className="opacity-90">{ev.content}</p>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <p className="text-[12px] opacity-55">暂无衍生证据记录</p>
                      )}

                      {!evidence?.atom.memberField && evidence?.supersedes && evidence.supersedes.length > 0 && (
                        <div className="space-y-1.5 pt-1">
                          {evidence.supersedes.map((sup) => (
                            <div
                              key={sup.linkId}
                              className="flex items-center justify-between gap-2 rounded-[10px] border border-amber-400/30 bg-amber-500/10 px-2.5 py-2 text-[12px]"
                            >
                              <span className="truncate opacity-90">已被新版本更新替代</span>
                              {managementAvailable && <button
                                type="button"
                                onClick={() => handleRollback(sup.linkId, sup.mergeBatch ? sup.src : undefined)}
                                className="shrink-0 cursor-pointer rounded-md bg-amber-500/20 px-2 py-0.5 text-[12px] font-medium text-amber-300 hover:bg-amber-500/30"
                              >
                                {sup.mergeBatch ? '撤销整批合并' : '回滚此版本'}
                              </button>}
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>

              {/* 抽屉底部操作 */}
              <div className="flex items-center justify-between gap-2 border-t border-current/10 px-4 py-2.5 text-[12px]">
                <span className="truncate font-mono text-[12px] opacity-55" title={formatTime(selectedNode.createdAt)}>
                  {formatScopeKey(scope.scopeKey).label}
                </span>
                {distillAvailable && selectedNode.isActive && !selectedNode.entityAnchor && selectedNode.rawKind === 'claim' && evidence
                  && (memberTarget || (!evidence.atom.memberField && evidence.atom.meta?.portrait !== true)) && (
                  <button type="button" className="shrink-0 underline" onClick={() => {
                    if (!memberTarget) return openEditor(evidence.atom);
                    if (fullscreen) void document.exitFullscreen().catch(() => {});
                    openPortrait(memberTarget);
                  }}>{memberTarget ? '编辑画像' : '修正'}</button>
                )}
                {managementAvailable && selectedNode.isActive && selectedNode.rawKind === 'claim' && evidence && !evidence.atom.memberField && (
                  <button
                    type="button"
                    onClick={() => handleForget(selectedNode.id, selectedNode.seq)}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-red-400/30 px-2.5 py-1 text-[12px] text-red-400 transition-colors hover:bg-red-500/15"
                  >
                    <Trash2 className="size-3" />
                    归档
                  </button>
                )}
              </div>
            </aside>
          )}
        </div>
      )}

      {/* 原图大图灯箱 */}
      {lightboxUrl && (
        <div
          className="fixed inset-0 z-[75] flex items-center justify-center bg-black/82 p-5 backdrop-blur-sm"
          onClick={() => setLightboxUrl(null)}
        >
          <button
            type="button"
            aria-label="关闭原图预览"
            onClick={() => setLightboxUrl(null)}
            className="absolute right-5 top-5 cursor-pointer rounded-full bg-white/15 p-2 text-white hover:bg-white/25"
          >
            <X className="size-5" />
          </button>
          <img
            src={lightboxUrl}
            alt="记忆原图"
            onClick={(e) => e.stopPropagation()}
            className="max-h-[88vh] max-w-[92vw] rounded-2xl object-contain shadow-2xl"
          />
        </div>
      )}

      {/* 手动录入记忆弹窗 */}
      <Modal
        open={claimOpen}
        onClose={() => !claiming && setClaimOpen(false)}
        preventClose={claiming}
        size="sm"
        className="[overflow-wrap:anywhere]"
        title={correction ? `修正记忆 #${correction.seq}` : '录入长期记忆'}
        description={`共享分区 · ${scope.scopeKey}`}
        footer={
          <>
            <Button variant="outline" size="sm" disabled={claiming} onClick={() => setClaimOpen(false)}>
              取消
            </Button>
            <Button
              variant="brand"
              size="sm"
              loading={claiming}
              disabled={!claimDraft.content.trim() || claimDraft.content.length > 4000 || (correction?.content.trim() === claimDraft.content.trim() && correction.temporal === claimDraft.temporal)}
              onClick={() => void handleCreateClaim()}
            >
              {correction ? '确认修正' : '确认录入'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          {correction && <div className="text-xs">
            <p>追加新版本，沿用原主题、可见范围和有效期。旧版停止生效，原文与来源保留在历史中。</p>
            <blockquote className="mt-2 max-h-28 overflow-auto whitespace-pre-wrap break-words border-l-2 pl-2 opacity-75">{correction.content}</blockquote>
          </div>}
          <div className="space-y-1">
            <label className="text-[13px] font-medium text-zinc-700 dark:text-zinc-300">记忆正文</label>
            <textarea
              rows={3}
              aria-label="记忆正文"
              maxLength={4000}
              required
              value={claimDraft.content}
              onChange={(e) => setClaimDraft((d) => ({ ...d, content: e.target.value }))}
              placeholder="例如：阿明周末喜欢去海边拍日落，最常带胶片相机"
              className="w-full rounded-[10px] border border-[var(--coss-border-strong)] bg-transparent p-2.5 text-[13px] outline-none focus:border-[var(--coss-brand)]"
            />
          </div>
          <label className="block space-y-1 text-[13px] font-medium">时间性质
            <select aria-label="时间性质" className="block h-9 w-full rounded-lg border border-[var(--coss-border-strong)] bg-[var(--coss-surface)] px-2"
              value={claimDraft.temporal ?? ''} onChange={event => setClaimDraft({ ...claimDraft, temporal: (event.target.value || undefined) as StudioGraphClaimMetadata['temporal'] })}>
              <option value="">根据表述识别</option><option value="current">一般陈述</option>
              <option value="plan" disabled={correction?.temporal === 'current'}>计划或意向</option>
              <option value="past" disabled={correction?.temporal === 'current'}>过去的情况</option>
            </select>
          </label>
          <p className="text-xs text-[var(--coss-muted)]">计划到期不代表已完成。{correction ? '要保留原来的现状并补充计划，请单独录入。' : '明确的计划、历史措辞优先于一般陈述。'}</p>
          {!correction && <div className="grid gap-2.5 sm:grid-cols-2">
            <div className="space-y-1">
              <label className="text-[13px] font-medium text-zinc-700 dark:text-zinc-300">关联主题（可选）</label>
              <input
                type="text"
                aria-label="关联主题"
                value={claimDraft.subjectKey}
                onChange={(e) => setClaimDraft((d) => ({ ...d, subjectKey: e.target.value }))}
                placeholder="例如：阿明 / 摄影"
                className="h-8 w-full rounded-[10px] border border-[var(--coss-border-strong)] bg-transparent px-2.5 text-[13px] outline-none focus:border-[var(--coss-brand)]"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[13px] font-medium text-zinc-700 dark:text-zinc-300">可见范围</label>
              <select
                aria-label="可见范围"
                value={claimDraft.visibility}
                onChange={(e) => setClaimDraft((d) => ({ ...d, visibility: e.target.value as ClaimVisibility }))}
                className="h-8 w-full rounded-[10px] border border-black/[0.1] bg-white px-2 text-[13px] outline-none dark:border-white/[0.12] dark:bg-[#14161a]"
              >
                {defaultClaimVisibility(scope.scopeKey) === 'private'
                  ? <option value="private">仅当前私聊可见</option>
                  : <option value="group_shared">当前群共享</option>}
                <option value="public">公开记忆</option>
              </select>
            </div>
          </div>}
          {!correction && claimDraft.visibility === 'public' && <p className="text-xs text-amber-600">公开记忆可能在其他对话空间被召回，请勿写入私密信息。</p>}
        </div>
      </Modal>

      {/* 群成员别名管理弹窗 */}
      <Modal
        open={membersOpen}
        onClose={() => setMembersOpen(false)}
        size="sm"
        title="本群成员授权与别名"
        description="记录用于识别群内别名和私聊跨群召回授权，不是实时成员名单。移除不会清空画像或原话。"
      >
        {members.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-zinc-400">暂无已记录的群成员别名</p>
        ) : (
          <div className="max-h-72 divide-y divide-black/[0.06] overflow-y-auto dark:divide-white/[0.06]">
            {members.map((m) => (
              <div key={m.uid} className="flex items-center justify-between gap-2 py-2.5 text-[13px]">
                <div className="min-w-0">
                  <div className="truncate font-medium text-zinc-900 dark:text-zinc-100">{m.alias || m.uid}</div>
                  <div className="truncate font-mono text-[12px] text-zinc-400">{m.uid}</div>
                </div>
                <Button variant="ghost" size="xs" onClick={() => handleRevokeMember(m)}>
                  移除
                </Button>
              </div>
            ))}
          </div>
        )}
      </Modal>

      {/* 通用二次确认弹窗 */}
      <Modal
        open={Boolean(confirmState)}
        onClose={() => !confirming && setConfirmState(null)}
        preventClose={confirming}
        size="sm"
        title={confirmState?.title}
        description={confirmState?.message}
        footer={
          <>
            <Button variant="outline" size="sm" disabled={confirming} onClick={() => setConfirmState(null)}>
              取消
            </Button>
            <Button
              variant={confirmState?.danger ? 'destructive' : 'brand'}
              loading={confirming}
              size="sm"
              onClick={async () => {
                if (!confirmState || confirming) return;
                setConfirming(true);
                try { await confirmState.run(); }
                finally { setConfirming(false); setConfirmState(null); }
              }}
            >
              {confirmState?.confirmText ?? '确认'}
            </Button>
          </>
        }
      >
        <p className="break-all text-[13px] text-zinc-500 dark:text-zinc-400">对话空间：{scope.scopeKey}</p>
      </Modal>
    </div>
  );
}
