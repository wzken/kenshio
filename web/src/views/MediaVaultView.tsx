import * as React from 'react';
import {
  AudioLines, Check, Copy, Download, FileArchive, FileText, Film, HardDrive,
  Image as ImageIcon, ImageOff, Loader2, Search, Sparkles, Tag, Trash2,
  Upload, Volume2, X,
} from 'lucide-react';
import {
  backfillMediaEmbeddings, batchMedia, exportMedia, fetchAssets, fetchBlob, importMedia, patchAsset, pruneMedia,
  reviewAsset, setAssetRole, uploadMedia,
  type MediaBatchAction, type MediaBatchError, type MediaImportResult, type MediaRole,
  type MediaSort, type StudioAsset, type StudioMediaStats,
} from '../lib/studio-api';
import { friendlyError, isApiStatus } from '../lib/ui-errors';
import { useScopeSelection } from '../lib/use-scope-selection';
import { useToast, InlineToast } from '../lib/use-toast';
import { ScopeField } from '../components/ScopeField';
import { Modal, Select, Switch } from '../components/ui/coss';
import { cn } from '../lib/utils';

const PAGE_SIZE = 60;
const MAX_BATCH = 100;
const MAX_ENRICH_BATCH = 20;
const DAY_MS = 86_400_000;

type ScopeMode = 'session' | 'global' | 'all';

const ROLE_LABELS: Record<MediaRole, string> = { ephemeral: '普通', meme: '表情包', pinned: '收藏' };
const REVIEW_LABELS: Record<StudioAsset['reviewStatus'], string> = { pending: '待审核', approved: '已通过', rejected: '已拒绝' };
const KIND_LABELS: Record<string, string> = { image: '图片', audio: '语音', video: '视频', file: '文件' };
const SORT_OPTIONS: Array<{ value: MediaSort; label: string }> = [
  { value: 'created_desc', label: '最近创建' },
  { value: 'last_access_desc', label: '最近使用' },
  { value: 'bytes_desc', label: '体积最大' },
];
const SCOPE_MODES: Array<{ value: ScopeMode; label: string; hint: string }> = [
  { value: 'session', label: '仅当前会话', hint: '只看当前选中会话的媒体资产' },
  { value: 'global', label: '公共表情库', hint: '跨会话共享的表情包与收藏' },
  { value: 'all', label: '全部范围', hint: '所有对话范围的媒体（不支持上传）' },
];
const ROLE_BADGES: Record<MediaRole, string> = {
  ephemeral: 'bg-zinc-950/65 text-zinc-100',
  meme: 'bg-[#0f766e]/90 text-white',
  pinned: 'bg-amber-500/90 text-zinc-950',
};
const REVIEW_BADGES: Record<StudioAsset['reviewStatus'], string> = {
  pending: 'bg-amber-400/90 text-amber-950',
  approved: 'bg-emerald-500/85 text-white',
  rejected: 'bg-red-500/90 text-white',
};
const BATCH_RESULT_LABELS: Record<MediaBatchAction, string> = {
  approve: '批量通过',
  reject: '批量拒绝',
  set_role: '批量转表情包',
  enrich: '批量 AI 打标',
};
const BATCH_BUSY_LABELS: Record<MediaBatchAction, string> = {
  approve: '正在批量通过…',
  reject: '正在批量拒绝…',
  set_role: '正在批量转表情包…',
  enrich: '正在批量 AI 打标…',
};

const BTN = 'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-zinc-300 px-2.5 py-1.5 text-[13px] text-zinc-600 transition-colors hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-900';
const BTN_PRIMARY = 'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-zinc-900 px-2.5 py-1.5 text-[13px] font-medium text-zinc-50 transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-950 dark:hover:bg-zinc-200';
const BTN_SUCCESS = 'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-emerald-300 px-2.5 py-1.5 text-[13px] text-emerald-700 transition-colors hover:bg-emerald-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-emerald-800 dark:text-emerald-300 dark:hover:bg-emerald-950/40';
const BTN_DANGER = 'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-red-300 px-2.5 py-1.5 text-[13px] text-red-700 transition-colors hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-red-800 dark:text-red-300 dark:hover:bg-red-950/40';
const BTN_AMBER = 'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-amber-300 px-2.5 py-1.5 text-[13px] text-amber-700 transition-colors hover:bg-amber-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-amber-800 dark:text-amber-300 dark:hover:bg-amber-950/40';
const ICON_BTN = 'inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200';
const INPUT = 'rounded-lg border border-zinc-300 bg-transparent px-2.5 py-1.5 text-[13px] placeholder:text-zinc-400 focus:border-zinc-400 focus:outline-none dark:border-zinc-700 dark:focus:border-zinc-600';
const TEXTAREA = 'mt-1 w-full rounded-lg border border-zinc-300 bg-transparent px-2 py-1.5 text-[12px] leading-relaxed placeholder:text-zinc-400 focus:border-zinc-400 focus:outline-none dark:border-zinc-700 dark:focus:border-zinc-600';

function shaShort(sha: string): string {
  return `${sha.slice(0, 8)}…`;
}

function displayName(name: string): string {
  return /^[a-f0-9]{64}$/i.test(name) ? shaShort(name) : name;
}

function mediaBlobUrl(sha: string, options: { touch?: boolean; scopeKey?: string } = {}): string {
  const params = new URLSearchParams();
  if (options.touch) params.set('touch', '1');
  if (options.scopeKey) params.set('scopeKey', options.scopeKey);
  const query = params.toString();
  return `/api/media/blobs/${encodeURIComponent(sha)}${query ? `?${query}` : ''}`;
}

function formatBytes(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

function formatDateTime(ts?: number): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '暂无记录';
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

function transcriptExcerpt(asset: StudioAsset): string {
  const text = (asset.transcript ?? '').trim();
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}

function assetTitle(asset: StudioAsset): string {
  const caption = asset.caption?.trim();
  if (caption) return caption;
  const excerpt = transcriptExcerpt(asset);
  if (excerpt) return excerpt;
  return `${KIND_LABELS[asset.kind] ?? '媒体'} ${shaShort(asset.sha256)}`;
}

function mergeAssets(current: StudioAsset[], incoming: StudioAsset[]): StudioAsset[] {
  const known = new Set(current.map((asset) => asset.sha256));
  return [...current, ...incoming.filter((asset) => !known.has(asset.sha256))];
}

function KpiCard({ label, value, hint }: {
  label: string; value: string; hint: string;
}): React.JSX.Element {
  return (
    <div className="flex min-w-0 flex-col gap-1 py-3">
      <p className="text-[12px] text-zinc-500 dark:text-zinc-400">{label}</p>
      <p className="truncate font-mono text-[19px] font-semibold leading-none tracking-tight text-zinc-950 dark:text-zinc-50" title={value}>{value}</p>
      <p className="truncate text-[12px] text-zinc-400 dark:text-zinc-500" title={hint}>{hint}</p>
    </div>
  );
}

function MetaRow({ label, value, mono = false }: { label: string; value: React.ReactNode; mono?: boolean }): React.JSX.Element {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="shrink-0 text-zinc-500 dark:text-zinc-400">{label}</span>
      <span
        className={cn('truncate text-right text-zinc-700 dark:text-zinc-200', mono && 'font-mono text-[12px]')}
        title={typeof value === 'string' ? value : undefined}
      >
        {value}
      </span>
    </div>
  );
}

/** 缩略图/大图统一走 `<img src>`（会话 Cookie 自动带上），避免 fetch + objectURL 占内存。 */
function MediaImage({ sha, scopeKey, alt, className, touch = false }: {
  sha: string; scopeKey?: string; alt: string; className?: string; touch?: boolean;
}): React.JSX.Element {
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => { setFailed(false); }, [sha, scopeKey, touch]);
  if (failed) {
    return (
      <div className={cn('flex flex-col items-center justify-center gap-1 bg-zinc-100 text-[12px] text-zinc-400 dark:bg-zinc-900 dark:text-zinc-500', className)}>
        <ImageOff className="size-5" />
        <span>缩略图加载失败</span>
      </div>
    );
  }
  return (
    <img
      src={mediaBlobUrl(sha, { scopeKey, touch })}
      alt={alt}
      loading="lazy"
      decoding="async"
      className={className}
      onError={() => setFailed(true)}
    />
  );
}

function AssetThumb({ asset }: { asset: StudioAsset }): React.JSX.Element {
  if (asset.kind === 'image') {
    return (
      <MediaImage
        sha={asset.sha256}
        scopeKey={asset.scopeKey}
        alt={asset.caption || '媒体缩略图'}
        className="size-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
      />
    );
  }
  if (asset.kind === 'audio') {
    const excerpt = transcriptExcerpt(asset);
    return (
      <div className="relative flex size-full flex-col items-center justify-center gap-2 bg-zinc-100 px-3 pb-10 pt-4 text-center dark:bg-[#191c22]">
        <span className="inline-flex size-9 items-center justify-center rounded-full border border-black/[0.07] bg-white text-[#0f766e] dark:border-white/[0.08] dark:bg-[#14161a] dark:text-[#38b2ac]">
          <AudioLines className="size-4" />
        </span>
        <div className="flex h-5 items-end gap-0.5" aria-hidden="true">
          {[3, 5, 8, 6, 10, 7, 4, 9, 6, 3, 7, 5].map((height, index) => (
            <span key={index} className="w-0.5 rounded-full bg-[#0f766e]/55 dark:bg-[#38b2ac]/65" style={{ height: `${height * 2}px` }} />
          ))}
        </div>
        <p className="line-clamp-3 text-[12px] leading-snug text-zinc-600 dark:text-zinc-300">{excerpt || '语音消息 · 暂无转写'}</p>
      </div>
    );
  }
  const label = asset.kind === 'video' ? '视频资产' : `${KIND_LABELS[asset.kind] ?? '文件'} · .${asset.ext}`;
  return (
    <div className="flex size-full flex-col items-center justify-center gap-1.5 bg-zinc-100 text-zinc-400 dark:bg-zinc-900 dark:text-zinc-500">
      {asset.kind === 'video' ? <Film className="size-6" /> : <FileText className="size-6" />}
      <span className="text-[12px]">{label}</span>
    </div>
  );
}

function AssetCard({ asset, active, checked, onOpen, onToggleCheck }: {
  asset: StudioAsset;
  active: boolean;
  checked: boolean;
  onOpen: () => void;
  onToggleCheck: () => void;
}): React.JSX.Element {
  const title = assetTitle(asset);
  const tagCount = asset.moodTags?.length ?? 0;
  return (
    <div
      className={cn(
        'group relative overflow-hidden rounded-[14px] border bg-white transition-colors dark:bg-[#14161a]',
        checked
          ? 'border-[#0f766e] ring-2 ring-[#0f766e]/20 dark:border-[#38b2ac] dark:ring-[#38b2ac]/25'
          : active
            ? 'border-zinc-400 dark:border-zinc-500'
            : 'border-black/[0.08] hover:border-black/[0.16] dark:border-white/[0.08] dark:hover:border-white/[0.16]',
      )}
    >
      <button
        type="button"
        onClick={onOpen}
        aria-label={`查看「${title}」详情`}
        className="block w-full cursor-pointer text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-500/60"
      >
        <div className="relative aspect-square w-full overflow-hidden bg-zinc-100 dark:bg-zinc-900">
          <AssetThumb asset={asset} />
          <div className="pointer-events-none absolute right-1.5 top-1.5 flex flex-col items-end gap-1">
            <span className={cn('rounded-md px-1.5 py-0.5 text-[12px] font-medium backdrop-blur-sm', ROLE_BADGES[asset.role])}>
              {ROLE_LABELS[asset.role]}
            </span>
            {asset.reviewStatus !== 'approved' && (
              <span className={cn('rounded-md px-1.5 py-0.5 text-[12px] font-medium backdrop-blur-sm', REVIEW_BADGES[asset.reviewStatus])}>
                {REVIEW_LABELS[asset.reviewStatus]}
              </span>
            )}
          </div>
          <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-zinc-950/85 via-zinc-950/30 to-transparent px-2 pb-1.5 pt-8">
            <p className="truncate text-[12px] font-medium text-white">{title}</p>
            <div className="mt-0.5 flex items-center gap-1.5 text-[12px] text-zinc-200">
              <span>{KIND_LABELS[asset.kind] ?? '媒体'}</span>
              <span aria-hidden="true">·</span>
              <span>{formatBytes(asset.bytes)}</span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-0.5"><Tag className="size-2.5" />{tagCount}</span>
            </div>
          </div>
        </div>
      </button>
      <button
        type="button"
        onClick={(event) => {
          // 勾选与"打开详情"是两个相邻按钮，显式阻止冒泡，避免误触灯箱。
          event.stopPropagation();
          onToggleCheck();
        }}
        aria-pressed={checked}
        aria-label={checked ? `取消选择「${title}」` : `选择「${title}」`}
        className={cn(
          'absolute left-1.5 top-1.5 inline-flex size-6 cursor-pointer items-center justify-center rounded-md border backdrop-blur-sm transition-colors',
          checked
            ? 'border-teal-500 bg-teal-600 text-white'
            : 'border-white/70 bg-white/80 text-transparent hover:text-zinc-400 dark:border-zinc-500/60 dark:bg-zinc-900/80 dark:hover:text-zinc-300',
        )}
      >
        <Check className="size-3.5" />
      </button>
    </div>
  );
}

export function MediaVaultView(props: {
  theme?: 'light' | 'dark';
  /** 扩展页跨页跳转带入的作用域；切到「仅当前会话」并预填。 */
  initialScopeKey?: string;
  navigationSeq?: number;
}): React.JSX.Element {
  const scope = useScopeSelection();
  const appliedNavigationRef = React.useRef(0);
  const [scopeMode, setScopeMode] = React.useState<ScopeMode>('session');
  React.useEffect(() => {
    if (!props.initialScopeKey) return;
    const seq = props.navigationSeq ?? 0;
    if (seq > 0 && seq === appliedNavigationRef.current) return;
    appliedNavigationRef.current = seq;
    setScopeMode('session');
    scope.setScopeKey(props.initialScopeKey);
  }, [props.initialScopeKey, props.navigationSeq, scope.setScopeKey]);
  const [role, setRole] = React.useState('');
  const [reviewStatus, setReviewStatus] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [debouncedQuery, setDebouncedQuery] = React.useState('');
  const [untaggedOnly, setUntaggedOnly] = React.useState(false);
  const [sort, setSort] = React.useState<MediaSort>('created_desc');
  const [assets, setAssets] = React.useState<StudioAsset[]>([]);
  const [total, setTotal] = React.useState(0);
  const [stats, setStats] = React.useState<StudioMediaStats | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [error, setError] = React.useState('');
  const [selectedSha, setSelectedSha] = React.useState<string | null>(null);
  const [lightboxSha, setLightboxSha] = React.useState<string | null>(null);
  const [selection, setSelection] = React.useState<Set<string>>(() => new Set());
  const [captionDraft, setCaptionDraft] = React.useState('');
  const [ocrDraft, setOcrDraft] = React.useState('');
  const [tagsDraft, setTagsDraft] = React.useState<string[]>([]);
  const [newTag, setNewTag] = React.useState('');
  const [audioUrl, setAudioUrl] = React.useState('');
  const [audioError, setAudioError] = React.useState('');
  const [batchResult, setBatchResult] = React.useState<{ action: MediaBatchAction; ok: number; failed: number; errors: MediaBatchError[] } | null>(null);
  const [batchExpanded, setBatchExpanded] = React.useState(false);
  const [importSummary, setImportSummary] = React.useState<MediaImportResult | null>(null);
  /** ZIP 导入弹窗：勾选后对本次新导入的素材自动跑 Vision 打标（后端上限 20 条）。 */
  const [importOpen, setImportOpen] = React.useState(false);
  const [importAutoEnrich, setImportAutoEnrich] = React.useState(true);
  const [pruneDays, setPruneDays] = React.useState(30);
  const [prunePreview, setPrunePreview] = React.useState<{ days: number; deleted: number; bytes: number } | null>(null);
  const [pruneRunning, setPruneRunning] = React.useState(false);
  const [uploadRole, setUploadRole] = React.useState<MediaRole>('ephemeral');
  const [autoEnrich, setAutoEnrich] = React.useState(true);
  const [busyLabel, setBusyLabel] = React.useState('');
  const { toast, showToast } = useToast();

  const busy = busyLabel !== '';
  const busyRef = React.useRef(false);
  const loadSeqRef = React.useRef(0);
  const offsetRef = React.useRef(0);
  const appliedKeyRef = React.useRef('');
  const uploadInputRef = React.useRef<HTMLInputElement | null>(null);
  const importInputRef = React.useRef<HTMLInputElement | null>(null);

  const activeScopeKey = scopeMode === 'session' ? scope.scopeKey : scopeMode;
  const uploadScope = scopeMode === 'all' ? '' : activeScopeKey;
  const selected = React.useMemo(
    () => (selectedSha ? assets.find((asset) => asset.sha256 === selectedSha) ?? null : null),
    [assets, selectedSha],
  );
  const lightboxAsset = React.useMemo(
    () => (lightboxSha ? assets.find((asset) => asset.sha256 === lightboxSha) ?? null : null),
    [assets, lightboxSha],
  );
  const hasFilters = Boolean(role || reviewStatus || query.trim() || untaggedOnly || sort !== 'created_desc');

  const runBusy = React.useCallback(async (label: string, task: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyLabel(label);
    try {
      await task();
    } finally {
      busyRef.current = false;
      setBusyLabel('');
    }
  }, []);

  // 作用域/筛选切换竞态：只认最后一次请求，旧响应不得覆盖新列表。
  const load = React.useCallback((mode: 'replace' | 'append' = 'replace') => {
    const targetScope = scopeMode === 'session' ? scope.scopeKey : scopeMode;
    if (!targetScope) {
      loadSeqRef.current += 1;
      offsetRef.current = 0;
      setAssets([]);
      setTotal(0);
      setStats(null);
      setError('');
      setLoading(false);
      setLoadingMore(false);
      return;
    }
    const seq = ++loadSeqRef.current;
    const requestOffset = mode === 'append' ? offsetRef.current : 0;
    if (mode === 'append') setLoadingMore(true);
    else setLoading(true);
    setError('');
    fetchAssets({
      scopeKey: targetScope,
      ...(role ? { role } : {}),
      ...(reviewStatus ? { reviewStatus } : {}),
      ...(debouncedQuery.trim() ? { q: debouncedQuery.trim() } : {}),
      ...(untaggedOnly ? { untagged: true } : {}),
      sort,
      limit: PAGE_SIZE,
      offset: requestOffset,
    })
      .then((data) => {
        if (seq !== loadSeqRef.current) return;
        setStats(data.stats);
        setTotal(data.total);
        setAssets((prev) => (mode === 'append' ? mergeAssets(prev, data.assets) : data.assets));
        offsetRef.current = requestOffset + data.assets.length;
      })
      .catch((err: unknown) => {
        if (seq !== loadSeqRef.current) return;
        setError(`${friendlyError(err)} 请稍后重试或刷新页面。`);
      })
      .finally(() => {
        if (seq !== loadSeqRef.current) return;
        if (mode === 'append') setLoadingMore(false);
        else setLoading(false);
      });
  }, [scopeMode, scope.scopeKey, role, reviewStatus, debouncedQuery, untaggedOnly, sort]);

  React.useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query), 260);
    return () => window.clearTimeout(timer);
  }, [query]);

  React.useEffect(() => {
    const key = [activeScopeKey, role, reviewStatus, debouncedQuery, untaggedOnly ? '1' : '0', sort].join('|');
    if (appliedKeyRef.current !== key) {
      appliedKeyRef.current = key;
      offsetRef.current = 0;
      setAssets([]);
      setTotal(0);
      setSelection(new Set());
      setSelectedSha(null);
      setLightboxSha(null);
      setError('');
    }
    load('replace');
  }, [activeScopeKey, debouncedQuery, load, role, reviewStatus, sort, untaggedOnly]);

  React.useEffect(() => { setStats(null); }, [activeScopeKey]);

  // 公共表情库视图：上传默认就是"表情包 + global"，省掉两步手动选择。
  React.useEffect(() => {
    if (scopeMode !== 'global') return;
    setUploadRole('meme');
    setAutoEnrich(true);
  }, [scopeMode]);

  // 以资产 sha 为界重置草稿：上传后资产晚一步进入列表时也能正确回填，
  // 同一资产的列表刷新（对象换新但 sha 不变）则保留用户正在输入的内容。
  React.useEffect(() => {
    setCaptionDraft(selected?.caption ?? '');
    setOcrDraft(selected?.ocrText ?? '');
    setTagsDraft(selected?.moodTags ?? []);
    setNewTag('');
  }, [selected?.sha256, selected?.scopeKey]);

  const audioSha = selected?.kind === 'audio' ? selected.sha256 : '';
  const audioScopeKey = selected?.kind === 'audio' ? selected.scopeKey : '';
  React.useEffect(() => {
    if (!audioSha) {
      setAudioUrl('');
      setAudioError('');
      return;
    }
    let cancelled = false;
    let objectUrl = '';
    setAudioUrl('');
    setAudioError('');
    fetchBlob(audioSha, { touch: true, scopeKey: audioScopeKey })
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setAudioUrl(objectUrl);
      })
      .catch((err: unknown) => {
        if (!cancelled) setAudioError(friendlyError(err));
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [audioSha, audioScopeKey]);

  // 资产被清理/刷新出当前页时自动收起灯箱，避免遮罩消失但滚动锁没释放。
  const lightboxMissing = Boolean(lightboxSha) && !lightboxAsset;
  React.useEffect(() => {
    if (lightboxMissing) setLightboxSha(null);
  }, [lightboxMissing]);

  React.useEffect(() => {
    if (!lightboxAsset) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setLightboxSha(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [lightboxAsset]);

  const applyAsset = React.useCallback((next: StudioAsset) => {
    setAssets((prev) => {
      const index = prev.findIndex((item) => item.sha256 === next.sha256);
      if (index === -1) return prev;
      const copy = prev.slice();
      copy[index] = next;
      return copy;
    });
  }, []);

  const resetFilters = () => {
    setRole('');
    setReviewStatus('');
    setQuery('');
    setUntaggedOnly(false);
    setSort('created_desc');
  };

  const toggleSelect = (sha: string) => {
    const checked = selection.has(sha);
    if (!checked && selection.size >= MAX_BATCH) {
      showToast(`批量操作单次上限 ${MAX_BATCH} 条，请先取消部分选择。`, 'info');
      return;
    }
    setSelection((prev) => {
      const next = new Set(prev);
      if (checked) next.delete(sha);
      else next.add(sha);
      return next;
    });
  };

  const selectAllLoaded = () => {
    const shas = assets.slice(0, MAX_BATCH).map((asset) => asset.sha256);
    setSelection(new Set(shas));
    if (assets.length > MAX_BATCH) {
      showToast(`批量操作单次上限 ${MAX_BATCH} 条，已选择前 ${MAX_BATCH} 条。`, 'info');
    }
  };

  const addTag = () => {
    const value = newTag.trim().replace(/^#+/, '').trim();
    if (!value) return;
    if (tagsDraft.some((tag) => tag.toLowerCase() === value.toLowerCase())) {
      setNewTag('');
      return;
    }
    if (tagsDraft.length >= 24) {
      showToast('情绪标签最多 24 个，请先删除一些。', 'info');
      return;
    }
    setTagsDraft((prev) => [...prev, value]);
    setNewTag('');
  };

  const removeTag = (tag: string) => {
    setTagsDraft((prev) => prev.filter((item) => item !== tag));
  };

  const copySha = async (sha: string) => {
    try {
      await navigator.clipboard.writeText(sha);
      showToast('已复制完整 sha256。', 'success');
    } catch {
      showToast('复制失败，请手动选择文本复制。', 'error');
    }
  };

  const saveEdit = () => {
    if (!selected || busy) return;
    const target = selected.sha256;
    const targetScope = selected.scopeKey;
    void runBusy('正在保存…', async () => {
      try {
        const result = await patchAsset(target, {
          caption: captionDraft.trim(),
          ocrText: ocrDraft.trim(),
          moodTags: tagsDraft,
        }, targetScope);
        applyAsset(result.asset);
        setTagsDraft(result.asset.moodTags ?? []);
        // 说明：改角色/审核态会影响顶部 KPI（未打标、待审），保存后顺带刷新一次统计。
        load('replace');
        if (result.enrichError) showToast(`已保存，但 AI 打标失败，请稍后点「重新 AI 打标」重试（${result.enrichError}）`, 'error');
        else showToast('素材信息已保存。', 'success');
      } catch (err) {
        showToast(`${friendlyError(err)} 修改未保存，请重试。`, 'error');
      }
    });
  };

  const reEnrich = () => {
    if (!selected || busy) return;
    const target = selected.sha256;
    const targetScope = selected.scopeKey;
    void runBusy('正在 AI 打标…', async () => {
      try {
        const result = await patchAsset(target, { reEnrich: true }, targetScope);
        applyAsset(result.asset);
        setCaptionDraft(result.asset.caption ?? '');
        setOcrDraft(result.asset.ocrText ?? '');
        setTagsDraft(result.asset.moodTags ?? []);
        if (result.enrichError) showToast(`已提交重新打标，但 AI 打标失败，请稍后重试（${result.enrichError}）`, 'error');
        else showToast(result.reEnriched === false ? '素材内容已是最新，无需重新打标。' : 'AI 打标完成，描述与标签已更新。', 'success');
      } catch (err) {
        showToast(`${friendlyError(err)} AI 打标未完成，请稍后重试。`, 'error');
      }
    });
  };

  const quickReview = (status: 'approved' | 'rejected') => {
    if (!selected || busy) return;
    const target = selected.sha256;
    const targetScope = selected.scopeKey;
    void runBusy(status === 'approved' ? '正在通过…' : '正在拒绝…', async () => {
      try {
        applyAsset(await reviewAsset(target, status, targetScope));
        // 顶部 KPI（待审/表情包计数）必须跟着单条操作走，不能等下一次整页加载。
        load('replace');
        showToast(status === 'approved' ? '已通过审核。' : '已拒绝该素材。', 'success');
      } catch (err) {
        showToast(`${friendlyError(err)} 操作未完成，请稍后重试。`, 'error');
      }
    });
  };

  const quickRole = (nextRole: MediaRole) => {
    if (!selected || busy) return;
    const target = selected.sha256;
    const targetScope = selected.scopeKey;
    void runBusy('正在更新角色…', async () => {
      try {
        applyAsset(await setAssetRole(target, nextRole, targetScope));
        load('replace');
        showToast(nextRole === 'meme' ? '已转为表情包。' : nextRole === 'pinned' ? '已转为收藏。' : '已转为普通媒体。', 'success');
      } catch (err) {
        showToast(`${friendlyError(err)} 操作未完成，请稍后重试。`, 'error');
      }
    });
  };

  /** 把非 global 的表情包一键晋升到全群公共库（后端只接受 `scopeKey: 'global'`）。 */
  const promoteToGlobal = () => {
    if (!selected || busy) return;
    const target = selected.sha256;
    const targetScope = selected.scopeKey;
    void runBusy('正在晋升到公共库…', async () => {
      try {
        const result = await patchAsset(target, { scopeKey: 'global' }, targetScope);
        applyAsset(result.asset);
        load('replace');
        showToast('已晋升至全群公共库，所有群都可检索使用。', 'success');
      } catch (err) {
        showToast(`${friendlyError(err)} 晋升未完成，请稍后重试。`, 'error');
      }
    });
  };

  const runBatch = (action: MediaBatchAction, batchRole?: MediaRole) => {
    if (busy || selection.size === 0) return;
    if (scopeMode === 'all') {
      showToast('「全部范围」下无法确定元数据归属，请切到具体会话或公共表情库后再批量操作。', 'info');
      return;
    }
    if (!activeScopeKey) {
      showToast('请先选择具体会话。', 'info');
      return;
    }
    if (action === 'enrich' && selection.size > MAX_ENRICH_BATCH) {
      showToast(`AI 打标单批上限 ${MAX_ENRICH_BATCH} 条，请先减少选择。`, 'info');
      return;
    }
    const shas = [...selection];
    void runBusy(BATCH_BUSY_LABELS[action], async () => {
      try {
        const result = await batchMedia(action, shas, activeScopeKey, batchRole);
        setBatchResult({ action, ok: result.ok, failed: result.failed, errors: result.errors });
        setBatchExpanded(false);
        setSelection(new Set());
        showToast(
          result.failed > 0
            ? `${BATCH_RESULT_LABELS[action]}完成：成功 ${result.ok} 条，失败 ${result.failed} 条。`
            : `${BATCH_RESULT_LABELS[action]}完成：成功 ${result.ok} 条。`,
          result.failed > 0 ? 'info' : 'success',
        );
        load('replace');
      } catch (err) {
        showToast(
          isApiStatus(err, 400)
            ? '批量请求被拒绝，请确认选择数量（AI 打标 ≤20 条，其它 ≤100 条）。'
            : `${friendlyError(err)} 批量操作未完成，请稍后重试。`,
          'error',
        );
      }
    });
  };

  const pickUpload = (file: File | undefined) => {
    if (!file) return;
    if (!uploadScope) {
      showToast(
        scopeMode === 'all'
          ? '「全部作用域」模式不支持上传，请先切回具体会话或公共表情库。'
          : '请先选择或输入作用域，再上传素材。',
        'info',
      );
      return;
    }
    const mime = file.type.toLowerCase();
    const lower = file.name.toLowerCase();
    const isImage = mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|avif|heic|heif)$/.test(lower);
    const isAudio = mime.startsWith('audio/') || /\.(mp3|wav|ogg|oga|m4a|aac|flac|opus|amr|silk)$/.test(lower);
    if (!isImage && !isAudio) {
      showToast('仅支持图片或音频文件，请重新选择。', 'error');
      return;
    }
    const limitBytes = isAudio ? 15 * 1024 * 1024 : 10 * 1024 * 1024;
    if (file.size > limitBytes) {
      showToast('文件超过上限：图片 10MB / 音频 15MB，请压缩后重试。', 'error');
      return;
    }
    void runBusy('正在上传…', async () => {
      try {
        const result = await uploadMedia(file, { scopeKey: uploadScope, role: uploadRole, autoEnrich });
        setSelectedSha(result.asset.sha256);
        load('replace');
        if (result.enrichError) showToast(`已入库但 AI 打标失败，请稍后重试重新打标（${result.enrichError}）`, 'error');
        else showToast(result.enriched ? `已上传「${assetTitle(result.asset)}」并完成 AI 打标。` : `已上传「${assetTitle(result.asset)}」。`, 'success');
      } catch (err) {
        if (isApiStatus(err, 413)) showToast('文件过大：图片上限 10MB、音频上限 15MB，请压缩后重试。', 'error');
        else if (isApiStatus(err, 415)) showToast('编码无法识别，请选择常见格式后重试（PNG/JPEG/WebP/MP3/WAV/OGG）。', 'error');
        else showToast(`${friendlyError(err)} 上传未完成，请稍后重试。`, 'error');
      }
    });
  };

  const pickImport = (file: File | undefined) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.zip')) {
      showToast('仅支持 .zip 媒体包，请重新选择。', 'error');
      return;
    }
    if (!file.size) {
      showToast('文件为空，请重新选择。', 'error');
      return;
    }
    void runBusy('正在导入 ZIP…', async () => {
      try {
        const result = await importMedia(file, { autoEnrich: importAutoEnrich });
        setImportSummary(result);
        setImportOpen(false);
        showToast(
          `ZIP 导入完成：成功 ${result.imported} 条，跳过 ${result.skipped} 条${result.rejected.length ? `，拒绝 ${result.rejected.length} 条` : ''}` +
            `${result.autoEnrich ? `，自动打标 ${result.enriched ?? 0} 条` : ''}。`,
          result.rejected.length > 0 ? 'info' : 'success',
        );
        load('replace');
      } catch (err) {
        showToast(isApiStatus(err, 409) ? '已有导入正在进行，请稍后再查看结果。' : `${friendlyError(err)} 导入未完成，请稍后重试。`, 'error');
      }
    });
  };

  const exportZip = () => {
    if (busy) return;
    const shas = [...selection];
    const scopedExport = scopeMode === 'session' && Boolean(activeScopeKey);
    if (shas.length === 0 && !scopedExport) {
      showToast('请先勾选要导出的素材（公共库 / 全部作用域不支持整库导出）。', 'info');
      return;
    }
    void runBusy('正在导出 ZIP…', async () => {
      try {
        const blob = shas.length
          ? await exportMedia(shas, scopedExport ? { scopeKey: activeScopeKey } : { all: true })
          : await exportMedia(undefined, { scopeKey: activeScopeKey });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'kenshio-media.zip';
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        showToast(shas.length ? `已导出 ${shas.length} 个素材。` : '当前作用域素材已导出。', 'success');
      } catch (err) {
        showToast(`${friendlyError(err)} 导出未完成，请稍后重试。`, 'error');
      }
    });
  };

  const backfillVectors = () => {
    if (busy) return;
    void runBusy('正在补建图文向量…', async () => {
      try {
        const result = await backfillMediaEmbeddings(50);
        if (result.scanned === 0) {
          showToast('没有需要补建的图片；如果尚未配置视觉向量引擎，请先到「模型与路由 → 向量引擎」启用。', 'info');
          return;
        }
        showToast(`已补建 ${result.embedded} 条图文向量，跳过 ${result.skipped} 条。`, 'success');
        load('replace');
      } catch (err) {
        showToast(`${friendlyError(err)} 补建未完成，请稍后重试。`, 'error');
      }
    });
  };

  const startPrune = () => {
    if (busy) return;
    void runBusy('正在预演清理…', async () => {
      try {
        const preview = await pruneMedia(pruneDays * DAY_MS, true);
        if (preview.deleted === 0) {
          showToast(`最近 ${pruneDays} 天没有可清理的长期未用素材。`, 'info');
          return;
        }
        setPrunePreview({ days: pruneDays, deleted: preview.deleted, bytes: preview.bytes });
      } catch (err) {
        showToast(`${friendlyError(err)} 清理预演未完成，请稍后重试。`, 'error');
      }
    });
  };

  const confirmPrune = () => {
    if (!prunePreview) return;
    const preview = prunePreview;
    void runBusy('正在清理长期未用…', async () => {
      setPruneRunning(true);
      try {
        const result = await pruneMedia(preview.days * DAY_MS, false);
        setPrunePreview(null);
        setSelection(new Set());
        if (selectedSha) {
          const stillAlive = assets.some((asset) => asset.sha256 === selectedSha);
          if (!stillAlive) setSelectedSha(null);
        }
        showToast(`已清理 ${result.deleted} 条长期未用素材，释放 ${formatBytes(result.bytes)}。`, 'success');
        load('replace');
      } catch (err) {
        showToast(`${friendlyError(err)} 清理未完成，请稍后重试。`, 'error');
      } finally {
        setPruneRunning(false);
      }
    });
  };

  const kpis = [
    {
      label: '总资产',
      value: stats ? String(stats.total) : '—',
      hint: stats ? `普通 ${stats.ephemeral} · 收藏 ${stats.pinned}` : '等待统计',
    },
    {
      label: '存储占用',
      value: stats ? formatBytes(stats.bytes) : '—',
      hint: '相同文件只存一份',
    },
    {
      label: '表情包',
      value: stats ? String(stats.memes) : '—',
      hint: '跨会话可复用',
    },
    {
      label: '待审核',
      value: stats ? String(stats.pendingReview) : '—',
      hint: stats?.pendingReview ? '需要人工确认' : '暂无待审核',
    },
    {
      label: '未打标',
      value: stats ? String(stats.untagged) : '—',
      hint: '可批量 AI 打标',
    },
  ];

  return (
    <section className="space-y-4" data-view="media-vault" data-theme={props.theme}>
      <header className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-[17px] font-semibold tracking-[-0.01em] text-zinc-900 dark:text-zinc-50">媒体与表情包</h1>
          <p className="mt-0.5 text-[12px] text-zinc-500 dark:text-zinc-400">图片与表情包库：预览、审核、打标与长期未用清理</p>
        </div>
        {busy && (
          <span className="inline-flex items-center gap-1.5 text-[12px] text-blue-600 dark:text-blue-300" aria-live="polite">
            <Loader2 className="size-3 animate-spin" />{busyLabel}
          </span>
        )}
      </header>

      <div role="group" aria-label="媒体概览" className="grid grid-cols-2 gap-x-6 border-y border-black/[0.08] sm:grid-cols-3 xl:grid-cols-5 dark:border-white/[0.08]">
        {kpis.map((kpi) => <KpiCard key={kpi.label} {...kpi} />)}
      </div>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="数据范围" className="flex items-center gap-1 text-[12.5px]">
            {SCOPE_MODES.map((mode) => (
              <button
                key={mode.value}
                type="button"
                onClick={() => setScopeMode(mode.value)}
                aria-pressed={scopeMode === mode.value}
                title={mode.hint}
                className={cn(
                  'cursor-pointer px-1.5 py-1 transition-colors',
                  scopeMode === mode.value
                    ? 'font-medium text-zinc-950 dark:text-zinc-50'
                    : 'text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100',
                )}
              >
                {mode.label}
              </button>
            ))}
          </div>
        </div>
        <ScopeField
          compact
          scopes={scope.scopes}
          value={scope.scopeKey}
          onChange={scope.setScopeKey}
          loading={scope.loading}
          error={scope.error}
          manual={scope.manual}
          onManualChange={scope.setManual}
          reloadTitle="刷新对话范围与媒体列表"
          onReload={() => {
            scope.reload();
            if (activeScopeKey) load('replace');
          }}
        />
        {scopeMode !== 'session' && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg bg-[#0f766e]/[0.06] px-3 py-2 text-[12px] text-zinc-600 dark:bg-[#38b2ac]/[0.08] dark:text-zinc-300">
            <HardDrive className="size-3.5" />
            {scopeMode === 'global'
              ? '当前查看公共表情库（global），上传将直接进入公共库；上方作用域仅用于「仅当前会话」模式。'
              : '当前查看全部作用域的媒体；上传需先切回具体会话或公共表情库；上方作用域仅用于「仅当前会话」模式。'}
          </div>
        )}
      </div>

      <div className="space-y-2 border-b border-black/[0.08] pb-3 text-[13px] dark:border-white/[0.08]">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1.5 text-zinc-500 dark:text-zinc-400">
            <span className="shrink-0">角色</span>
            <Select selectSize="sm" wrapperClassName="w-24" className="h-8 text-[12px]" value={role} onValueChange={setRole} aria-label="按角色筛选">
              <option value="">全部</option>
              {Object.entries(ROLE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </Select>
          </div>
          <div className="inline-flex items-center gap-1.5 text-zinc-500 dark:text-zinc-400">
            <span className="shrink-0">审核</span>
            <Select selectSize="sm" wrapperClassName="w-24" className="h-8 text-[12px]" value={reviewStatus} onValueChange={setReviewStatus} aria-label="按审核状态筛选">
              <option value="">全部</option>
              {Object.entries(REVIEW_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </Select>
          </div>
          <div className="inline-flex items-center gap-1.5 text-zinc-500 dark:text-zinc-400">
            <span className="shrink-0">排序</span>
            <Select selectSize="sm" wrapperClassName="w-28" className="h-8 text-[12px]" value={sort} onValueChange={(next) => setSort(next as MediaSort)} aria-label="排序方式">
              {SORT_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </Select>
          </div>
          <label className="inline-flex items-center gap-1.5 text-zinc-500 dark:text-zinc-400">
            <Switch size="sm" checked={untaggedOnly} onCheckedChange={setUntaggedOnly} aria-label="仅显示未打标资产" />
            仅未打标
          </label>
          <label className="relative min-w-40 flex-1 sm:max-w-64">
            <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
            <input
              className={cn(INPUT, 'w-full pl-7')}
              placeholder="搜索描述 / 文字 / 标签"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              aria-label="搜索媒体资产"
            />
          </label>
          {hasFilters && (
            <button type="button" className={BTN} onClick={resetFilters} aria-label="重置筛选条件">
              重置筛选
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-zinc-100 pt-2 dark:border-zinc-800/80">
          <div className="inline-flex items-center gap-1.5 text-zinc-500 dark:text-zinc-400">
            <span className="shrink-0">上传角色</span>
            <Select selectSize="sm" wrapperClassName="w-28" className="h-8 text-[12px]" value={uploadRole} onValueChange={(next) => setUploadRole(next as MediaRole)} aria-label="上传后的资产角色">
              <option value="ephemeral">普通媒体</option>
              <option value="meme">表情包</option>
            </Select>
          </div>
          <label className="inline-flex items-center gap-1.5 text-zinc-500 dark:text-zinc-400">
            <Switch size="sm" checked={autoEnrich} onCheckedChange={setAutoEnrich} aria-label="上传后自动进行 AI 打标" />
            自动 AI 打标
          </label>
          <button
            type="button"
            className={BTN_PRIMARY}
            onClick={() => uploadInputRef.current?.click()}
            disabled={busy || !uploadScope}
            aria-label="上传图片或音频素材"
            title={uploadScope ? `上传至 ${uploadScope}` : '请先选定作用域'}
          >
            <Upload className="size-3.5" />直接上传
          </button>
          <button type="button" className={BTN} onClick={() => setImportOpen(true)} disabled={busy} aria-label="导入 ZIP 媒体包">
            <FileArchive className="size-3.5" />导入 ZIP
          </button>
          <button
            type="button"
            className={BTN}
            onClick={exportZip}
            disabled={busy || (scopeMode !== 'session' && selection.size === 0)}
            aria-label="导出素材 ZIP"
            title={selection.size ? `导出选中的 ${selection.size} 个素材` : '导出当前作用域的素材'}
          >
            <Download className="size-3.5" />导出 ZIP
          </button>
          <span className="inline-flex items-center gap-1 text-zinc-500 dark:text-zinc-400">
            <Trash2 className="size-3.5" />
            <Select
              selectSize="sm"
              wrapperClassName="w-28"
              className="h-8 text-[12px]"
              value={String(pruneDays)}
              onValueChange={(next) => setPruneDays(Number(next))}
              aria-label="长期未用保留天数"
            >
              {[7, 30, 90].map((days) => <option key={days} value={days}>保留 {days} 天</option>)}
            </Select>
            <button type="button" className={BTN} onClick={startPrune} disabled={busy} aria-label={`预演清理超过 ${pruneDays} 天的长期未用素材`}>
              清理长期未用
            </button>
            <button
              type="button"
              className={BTN}
              onClick={backfillVectors}
              disabled={busy}
              aria-label="为存量图片补建图文向量"
              title="为尚未向量化的图片按当前视觉向量配置补建索引"
            >
              <Sparkles className="size-3.5" />
              补建图文向量
            </button>
          </span>
          <span className="ml-auto text-[12px] text-zinc-500 dark:text-zinc-400">
            上传至 <code className="font-mono">{uploadScope || '未选定'}</code>
            {scopeMode === 'all' && <span className="ml-1 text-amber-600 dark:text-amber-400">请先选定作用域</span>}
          </span>
        </div>
        <input
          ref={uploadInputRef}
          type="file"
          accept="image/*,audio/*"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            pickUpload(file);
          }}
        />
        <input
          ref={importInputRef}
          type="file"
          accept=".zip,application/zip"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            pickImport(file);
          }}
        />
      </div>

      {busy && (
        <div className="h-0.5 w-full overflow-hidden rounded-full bg-blue-100 dark:bg-blue-950" role="progressbar" aria-label={busyLabel}>
          <div className="h-full w-1/3 animate-pulse rounded-full bg-blue-500" />
        </div>
      )}

      {importSummary && (
        <div className="rounded-2xl border border-zinc-200/90 bg-white/85 p-3 text-[13px] shadow-sm dark:border-zinc-800/90 dark:bg-zinc-900/60">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-zinc-800 dark:text-zinc-100">
                <FileArchive className="mr-1 inline size-3.5" />ZIP 导入结果
              </span>
              <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[12px] text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">成功 {importSummary.imported}</span>
              <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[12px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">跳过 {importSummary.skipped}</span>
              {importSummary.rejected.length > 0 && (
                <span className="rounded-full bg-red-50 px-2 py-0.5 text-[12px] text-red-700 dark:bg-red-950/50 dark:text-red-300">拒绝 {importSummary.rejected.length}</span>
              )}
            </div>
            <button type="button" className={ICON_BTN} onClick={() => setImportSummary(null)} aria-label="关闭导入结果">
              <X className="size-3.5" />
            </button>
          </div>
          {(importSummary.rejected.length > 0 || (importSummary.rejectedDetails?.length ?? 0) > 0) && (
            <details className="mt-2 border-t border-zinc-100 pt-2 dark:border-zinc-800">
              <summary className="cursor-pointer text-[12px] text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200">查看被拒绝明细</summary>
              {importSummary.rejectedDetails?.length ? (
                <ul className="mt-1.5 max-h-40 space-y-1 overflow-y-auto">
                  {importSummary.rejectedDetails.map((item, index) => (
                    <li key={`${item.name}-${index}`} className="flex items-start justify-between gap-2 rounded-lg bg-zinc-50 px-2 py-1 dark:bg-zinc-950/40">
                      <span className="truncate font-mono text-[12px] text-zinc-600 dark:text-zinc-300" title={item.name}>{item.name}</span>
                      <span className="shrink-0 text-[12px] text-red-600 dark:text-red-400">{item.reason}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <ul className="mt-1.5 space-y-0.5 text-[12px] text-zinc-500">
                  {importSummary.rejected.map((name, index) => (
                    <li key={`${name}-${index}`} className="truncate font-mono">{name}</li>
                  ))}
                </ul>
              )}
            </details>
          )}
        </div>
      )}

      {!activeScopeKey ? (
        <div className="py-10 text-center text-[13px] text-zinc-500 dark:text-zinc-400">
          请选择一个对话范围，或在顶部切换到「公共表情库 / 全部范围」。
        </div>
      ) : (
        <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_350px]">
          <div className="min-w-0 space-y-3">
            {error && (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                <span>{error}</span>
                <button type="button" className={BTN} onClick={() => load('replace')} disabled={loading}>重试</button>
              </div>
            )}

            {loading && assets.length === 0 ? (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                {Array.from({ length: 8 }, (_, index) => (
                  <div key={index} className="aspect-square animate-pulse rounded-2xl bg-zinc-100 dark:bg-zinc-900" />
                ))}
              </div>
            ) : assets.length === 0 && !error ? (
              <div className="flex flex-col items-center justify-center gap-1.5 px-6 py-10 text-center">
                <p className="text-[13.5px] font-medium text-zinc-800 dark:text-zinc-100">
                  {hasFilters ? '当前筛选没有素材' : '素材库还是空的'}
                </p>
                <p className="max-w-md text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                  {hasFilters
                    ? '调整角色、审核或未打标筛选后再试。'
                    : '用上方「直接上传」添加第一张图片或语音，聊天中的媒体也会自动进入这里。'}
                </p>
                {hasFilters && (
                  <button type="button" className={cn(BTN, 'mt-1')} onClick={resetFilters}>
                    清除筛选
                  </button>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                {assets.map((asset) => (
                  <AssetCard
                    key={asset.sha256}
                    asset={asset}
                    active={selectedSha === asset.sha256}
                    checked={selection.has(asset.sha256)}
                    onOpen={() => {
                      setSelectedSha(asset.sha256);
                      if (asset.kind === 'image') setLightboxSha(asset.sha256);
                    }}
                    onToggleCheck={() => toggleSelect(asset.sha256)}
                  />
                ))}
              </div>
            )}

            {assets.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200/90 bg-white/70 px-3 py-2 text-[13px] dark:border-zinc-800 dark:bg-zinc-900/50">
                <span className="text-zinc-500 dark:text-zinc-400">
                  已显示 <b className="text-zinc-800 dark:text-zinc-100">{assets.length}</b> / 共 <b className="text-zinc-800 dark:text-zinc-100">{total}</b> 条
                  {loadingMore && <span className="ml-2 text-blue-600 dark:text-blue-300">正在加载…</span>}
                </span>
                {assets.length < total ? (
                  <button type="button" className={BTN} onClick={() => load('append')} disabled={loadingMore || loading}>
                    加载更多（剩余 {Math.max(0, total - assets.length)} 条）
                  </button>
                ) : (
                  <span className="text-[12px] text-zinc-400 dark:text-zinc-500">已全部加载</span>
                )}
              </div>
            )}
          </div>

          <aside className={cn('min-w-0 space-y-3 self-start border-t border-black/[0.07] pt-4 text-[13px] dark:border-white/[0.07] xl:sticky xl:top-4 xl:max-h-[calc(100vh-2rem)] xl:overflow-y-auto xl:border-l xl:border-t-0 xl:pl-5 xl:pt-0', selection.size > 0 && 'pb-24')}>
            <div className="flex items-center justify-between gap-2">
              <p className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">资产详情</p>
              {selected && (
                <button type="button" className={ICON_BTN} onClick={() => setSelectedSha(null)} aria-label="关闭资产详情">
                  <X className="size-3.5" />
                </button>
              )}
            </div>

            {!selected ? (
              <div className="space-y-2 py-4 text-center">
                <ImageIcon className="mx-auto size-6 text-zinc-300 dark:text-zinc-600" />
                <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">点开任意素材查看预览、元信息与内联编辑。</p>
              </div>
            ) : (
              <>
                {selected.kind === 'image' && (
                  <button
                    type="button"
                    onClick={() => setLightboxSha(selected.sha256)}
                    className="group relative block w-full cursor-pointer overflow-hidden rounded-xl border border-zinc-200/80 bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-950"
                    aria-label="打开大图灯箱"
                  >
                    <MediaImage
                      sha={selected.sha256}
                      scopeKey={selected.scopeKey}
                      alt={selected.caption || '素材预览'}
                      className="max-h-60 w-full object-contain"
                    />
                    <span className="pointer-events-none absolute bottom-1.5 right-1.5 rounded-md bg-zinc-950/65 px-1.5 py-0.5 text-[12px] text-white opacity-0 transition-opacity group-hover:opacity-100">查看大图</span>
                  </button>
                )}
                {selected.kind === 'video' && (
                  <video
                    controls
                    preload="metadata"
                    src={mediaBlobUrl(selected.sha256, { scopeKey: selected.scopeKey })}
                    className="max-h-52 w-full rounded-xl bg-black"
                    aria-label="视频预览"
                  />
                )}
                {selected.kind === 'audio' && (
                  <div className="space-y-1.5 rounded-xl border border-violet-200/70 bg-violet-50/50 p-2.5 dark:border-violet-900/50 dark:bg-violet-950/20">
                    <div className="flex items-center gap-1.5 text-[12px] font-medium text-violet-700 dark:text-violet-300">
                      <Volume2 className="size-3.5" />语音资产
                    </div>
                    {audioError ? (
                      <p className="text-[12px] text-red-600 dark:text-red-400">{audioError}</p>
                    ) : audioUrl ? (
                      <audio controls src={audioUrl} className="w-full" aria-label="资产音频播放" />
                    ) : (
                      <p className="text-[12px] text-zinc-500 dark:text-zinc-400">正在加载音频…</p>
                    )}
                  </div>
                )}
                {selected.kind !== 'image' && selected.kind !== 'audio' && selected.kind !== 'video' && (
                  <div className="flex h-24 flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-zinc-200 bg-zinc-50 text-[12px] text-zinc-400 dark:border-zinc-800 dark:bg-zinc-950/40">
                    <FileText className="size-5" />{KIND_LABELS[selected.kind] ?? '文件'}资产暂不支持内联预览
                  </div>
                )}

                <div className="space-y-1 rounded-xl border border-zinc-200/80 p-2.5 dark:border-zinc-800">
                  <MetaRow label="类型" value={`${KIND_LABELS[selected.kind] ?? selected.kind} · ${selected.mime || selected.ext}`} />
                  <MetaRow label="体积" value={formatBytes(selected.bytes)} />
                  <MetaRow label="角色" value={ROLE_LABELS[selected.role]} />
                  <MetaRow label="审核" value={REVIEW_LABELS[selected.reviewStatus]} />
                  <MetaRow label="创建" value={formatDateTime(selected.createdAt)} />
                  <MetaRow label="最近访问" value={formatDateTime(selected.lastAccessAt)} />
                  <div className="flex items-center justify-between gap-2">
                    <span className="shrink-0 text-zinc-500 dark:text-zinc-400">sha256</span>
                    <button
                      type="button"
                      onClick={() => void copySha(selected.sha256)}
                      className="inline-flex min-w-0 cursor-pointer items-center gap-1 font-mono text-[12px] text-zinc-600 hover:text-zinc-900 hover:underline dark:text-zinc-300 dark:hover:text-zinc-100"
                      title={selected.sha256}
                      aria-label="复制完整 sha256"
                    >
                      <span className="truncate">{shaShort(selected.sha256)}</span>
                      <Copy className="size-3 shrink-0" />
                    </button>
                  </div>
                  <MetaRow label="作用域" value={selected.scopeKey} mono />
                </div>

                <div className="flex flex-wrap gap-1.5">
                  <button type="button" className={BTN_SUCCESS} onClick={() => quickReview('approved')} disabled={busy || selected.reviewStatus === 'approved'}>通过</button>
                  <button type="button" className={BTN_DANGER} onClick={() => quickReview('rejected')} disabled={busy || selected.reviewStatus === 'rejected'}>拒绝</button>
                  <button type="button" className={BTN} onClick={() => quickRole('meme')} disabled={busy || selected.role === 'meme'}>转表情包</button>
                  <button type="button" className={BTN} onClick={() => quickRole('pinned')} disabled={busy || selected.role === 'pinned'}>转收藏</button>
                  {selected.role === 'meme' && selected.scopeKey !== 'global' && (
                    <button
                      type="button"
                      className={BTN}
                      onClick={promoteToGlobal}
                      disabled={busy}
                      title="把这个表情包放进全群公共库，所有群都能检索使用"
                    >
                      晋升至全群公共库
                    </button>
                  )}
                </div>

                {(selected.caption || selected.ocrText || selected.transcript) && (
                  <div className="space-y-1.5 rounded-xl border border-zinc-200/80 p-2.5 dark:border-zinc-800">
                    <p className="text-[12px] font-medium text-zinc-700 dark:text-zinc-300">识别文本</p>
                    {selected.caption && <p className="whitespace-pre-wrap leading-relaxed text-zinc-600 dark:text-zinc-300">{selected.caption}</p>}
                    {selected.ocrText && (
                      <p className="max-h-24 overflow-y-auto whitespace-pre-wrap text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">{selected.ocrText}</p>
                    )}
                    {selected.transcript && (
                      <div className="space-y-1">
                        <p className="text-[12px] text-zinc-500 dark:text-zinc-400">语音转写</p>
                        <p className="max-h-28 overflow-y-auto whitespace-pre-wrap text-[12px] leading-relaxed text-zinc-600 dark:text-zinc-300">{selected.transcript}</p>
                      </div>
                    )}
                  </div>
                )}

                <div className="space-y-2 rounded-xl border border-zinc-200/80 p-2.5 dark:border-zinc-800">
                  <p className="text-[12px] font-medium text-zinc-700 dark:text-zinc-300">内联编辑</p>
                  <label className="block text-[12px] text-zinc-500 dark:text-zinc-400">
                    描述 caption
                    <textarea
                      className={TEXTAREA}
                      rows={2}
                      value={captionDraft}
                      onChange={(event) => setCaptionDraft(event.target.value)}
                      placeholder="为这个素材写一句描述"
                    />
                  </label>
                  <label className="block text-[12px] text-zinc-500 dark:text-zinc-400">
                    OCR 文本
                    <textarea
                      className={TEXTAREA}
                      rows={2}
                      value={ocrDraft}
                      onChange={(event) => setOcrDraft(event.target.value)}
                      placeholder="图片中的文字（可留空）"
                    />
                  </label>
                  <div>
                    <div className="flex items-center justify-between text-[12px] text-zinc-500 dark:text-zinc-400">
                      <span>情绪标签</span>
                      <span className="text-[12px] text-zinc-400">{tagsDraft.length}</span>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1">
                      {tagsDraft.length === 0 && <span className="text-[12px] text-zinc-400">暂无标签，回车即可添加</span>}
                      {tagsDraft.map((tag) => (
                        <span key={tag} className="inline-flex items-center gap-1 rounded-full bg-zinc-100 px-2 py-0.5 text-[12px] text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">
                          {tag}
                          <button type="button" onClick={() => removeTag(tag)} aria-label={`移除标签 ${tag}`} className="cursor-pointer text-zinc-400 transition-colors hover:text-red-500">
                            <X className="size-2.5" />
                          </button>
                        </span>
                      ))}
                    </div>
                    <div className="mt-1.5 flex gap-1">
                      <input
                        className={cn(INPUT, 'min-w-0 flex-1 py-1 text-[12px]')}
                        value={newTag}
                        onChange={(event) => setNewTag(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            addTag();
                          }
                        }}
                        placeholder="输入标签后回车"
                        aria-label="新增情绪标签"
                      />
                      <button type="button" className={BTN} onClick={addTag} disabled={!newTag.trim() || busy} aria-label="添加情绪标签">添加</button>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    <button type="button" className={BTN_PRIMARY} onClick={saveEdit} disabled={busy} aria-label="保存素材信息">保存</button>
                    <button type="button" className={BTN} onClick={reEnrich} disabled={busy} aria-label="重新进行 AI 打标">
                      <Sparkles className="size-3.5" />重新 AI 打标
                    </button>
                  </div>
                </div>
              </>
            )}
          </aside>
        </div>
      )}

      {selection.size > 0 && (
        <div
          role="region"
          aria-label="批量操作"
          className="fixed bottom-4 left-1/2 z-30 w-[min(94vw,900px)] -translate-x-1/2 rounded-2xl border border-zinc-200/90 bg-white/95 p-2.5 shadow-[0_18px_50px_-12px_rgba(9,9,11,0.35)] backdrop-blur dark:border-zinc-700/80 dark:bg-zinc-900/95"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[13px] font-medium text-zinc-800 dark:text-zinc-100">已选 {selection.size} 项</span>
            <button type="button" className={BTN} onClick={selectAllLoaded} disabled={busy} aria-label="全选已加载素材">全选已加载</button>
            <button type="button" className={BTN_SUCCESS} onClick={() => runBatch('approve')} disabled={busy}>批量通过</button>
            <button type="button" className={BTN_DANGER} onClick={() => runBatch('reject')} disabled={busy}>批量拒绝</button>
            <button type="button" className={BTN} onClick={() => runBatch('set_role', 'meme')} disabled={busy}>批量转表情包</button>
            <button type="button" className={BTN_AMBER} onClick={() => runBatch('enrich')} disabled={busy} title={`单批上限 ${MAX_ENRICH_BATCH} 条`}>批量 AI 打标</button>
            <button type="button" className={cn(BTN, 'ml-auto')} onClick={() => setSelection(new Set())} disabled={busy} aria-label="取消选择">取消选择</button>
          </div>
        </div>
      )}

      {lightboxAsset && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/80 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label="媒体大图预览"
          onClick={() => setLightboxSha(null)}
        >
          <div
            className="relative flex max-h-[94vh] w-full max-w-5xl flex-col items-center gap-2.5"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              autoFocus
              onClick={() => setLightboxSha(null)}
              className="absolute -top-1 right-0 z-10 inline-flex size-8 cursor-pointer items-center justify-center rounded-full bg-zinc-900/80 text-zinc-200 transition-colors hover:bg-zinc-800"
              aria-label="关闭大图"
            >
              <X className="size-4" />
            </button>
            <MediaImage
              sha={lightboxAsset.sha256}
              scopeKey={lightboxAsset.scopeKey}
              alt={lightboxAsset.caption || '媒体大图'}
              touch
              className="max-h-[85vh] w-auto max-w-full rounded-2xl object-contain shadow-2xl"
            />
            <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 rounded-2xl border border-white/10 bg-zinc-900/85 px-3.5 py-2.5 text-[12px] text-zinc-300">
              <span className="max-w-full truncate font-medium text-zinc-100">{assetTitle(lightboxAsset)}</span>
              <span>{ROLE_LABELS[lightboxAsset.role]}</span>
              <span>{REVIEW_LABELS[lightboxAsset.reviewStatus]}</span>
              <span>{formatBytes(lightboxAsset.bytes)}</span>
              <span>{formatDateTime(lightboxAsset.createdAt)}</span>
              {lightboxAsset.moodTags?.length > 0 && (
                <span className="flex flex-wrap gap-1">
                  {lightboxAsset.moodTags.map((tag) => (
                    <span key={tag} className="rounded-full bg-white/10 px-1.5 py-0.5 text-[12px] text-zinc-200">{tag}</span>
                  ))}
                </span>
              )}
            </div>
          </div>
        </div>
      )}

      <Modal
        open={importOpen}
        onOpenChange={setImportOpen}
        title="导入 ZIP 媒体包"
        description="清单里的审核态由服务端重算，表情包一律先落待审"
        size="sm"
        footer={
          <>
            <button type="button" className={BTN} onClick={() => setImportOpen(false)}>取消</button>
            <button
              type="button"
              className={BTN_PRIMARY}
              onClick={() => importInputRef.current?.click()}
              disabled={busy}
            >
              选择 ZIP 并导入
            </button>
          </>
        }
      >
        <label className="flex items-start gap-2 text-[13px] text-zinc-600 dark:text-zinc-300">
          <input
            type="checkbox"
            className="mt-0.5 size-3.5 accent-emerald-600"
            checked={importAutoEnrich}
            onChange={(event) => setImportAutoEnrich(event.target.checked)}
            aria-label="导入后自动 AI 打标"
          />
          <span>
            导入后自动 AI 打标（最多 20 张）
            <span className="mt-0.5 block text-[12px] text-zinc-500 dark:text-zinc-400">
              对本次新导入、尚无描述的图片跑一次 Vision；已打标的历史素材不会重复消耗额度。
            </span>
          </span>
        </label>
      </Modal>

      <Modal
        open={batchResult !== null}
        onOpenChange={(open) => { if (!open) setBatchResult(null); }}
        title="批量操作结果"
        description={batchResult ? `成功 ${batchResult.ok} 条 · 失败 ${batchResult.failed} 条` : undefined}
        footer={<button type="button" className={BTN} onClick={() => setBatchResult(null)}>知道了</button>}
      >
        {batchResult && batchResult.errors.length > 0 ? (
          <div className="space-y-2 text-[13px]">
            <p className="text-zinc-500 dark:text-zinc-400">以下素材未能完成操作，可刷新后重试：</p>
            <ul className="space-y-1">
              {(batchExpanded ? batchResult.errors : batchResult.errors.slice(0, 5)).map((item, index) => (
                <li key={`${item.name}-${index}`} className="flex items-start justify-between gap-2 rounded-lg border border-zinc-200/80 px-2 py-1.5 dark:border-zinc-800">
                  <span className="truncate font-mono text-[12px] text-zinc-700 dark:text-zinc-300" title={item.name}>{displayName(item.name)}</span>
                  <span className="shrink-0 text-[12px] text-red-600 dark:text-red-400">{item.reason}</span>
                </li>
              ))}
            </ul>
            {batchResult.errors.length > 5 && (
              <button type="button" className="cursor-pointer text-[12px] text-blue-600 hover:underline dark:text-blue-400" onClick={() => setBatchExpanded((value) => !value)}>
                {batchExpanded ? '收起明细' : `展开全部 ${batchResult.errors.length} 条`}
              </button>
            )}
          </div>
        ) : (
          <p className="text-[13px] text-zinc-500 dark:text-zinc-400">全部完成，没有需要重试的素材。</p>
        )}
      </Modal>

      <Modal
        open={prunePreview !== null}
        onOpenChange={(open) => { if (!open && !pruneRunning) setPrunePreview(null); }}
        title="清理长期未用预演"
        description="表情包与收藏永不清理"
        size="sm"
        preventClose={pruneRunning}
        footer={(
          <div className="flex gap-2">
            <button type="button" className={BTN} onClick={() => setPrunePreview(null)} disabled={pruneRunning}>取消</button>
            <button type="button" className={BTN_DANGER} onClick={confirmPrune} disabled={pruneRunning}>
              {pruneRunning ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
              {pruneRunning ? '清理中…' : '确认清理'}
            </button>
          </div>
        )}
      >
        <div className="space-y-2 text-[13px] text-zinc-600 dark:text-zinc-300">
          <p>
            将清理 <b className="text-zinc-900 dark:text-zinc-50">{prunePreview?.deleted ?? 0}</b> 条超过{' '}
            <b className="text-zinc-900 dark:text-zinc-50">{prunePreview?.days ?? pruneDays}</b> 天未访问的普通媒体，
            释放约 <b className="text-zinc-900 dark:text-zinc-50">{formatBytes(prunePreview?.bytes ?? 0)}</b>。
          </p>
          <p className="rounded-lg bg-amber-50 p-2 text-[12px] leading-relaxed text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
            表情包与收藏不受影响；删除后无法恢复，请确认后再继续。
          </p>
        </div>
      </Modal>

      <InlineToast toast={toast} />
    </section>
  );
}
