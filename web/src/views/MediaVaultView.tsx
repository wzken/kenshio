import * as React from 'react';
import {
  AudioLines, Bookmark, Check, Clock3, CloudUpload, Copy, Download, FileArchive, FileText, Film, HardDrive,
  ImageOff, Images, LayoutGrid, Loader2, Search, SlidersHorizontal, Sparkles, SquareCheckBig, Tag, Tags, Trash2, Wrench,
  Upload, Volume2, X,
} from 'lucide-react';
import {
  backfillMediaEmbeddings, batchMedia, exportMedia, fetchAssets, fetchBlob, importMedia, patchAsset, pruneMedia,
  reviewAsset, setAssetRole, setMediaSharing, uploadMedia,
  type MediaBatchAction, type MediaBatchError, type MediaImportResult, type MediaRole, type MediaSharingAction,
  type MediaSort, type StudioAsset, type StudioMediaStats,
} from '../lib/studio-api';
import { friendlyError, isApiStatus } from '../lib/ui-errors';
import { useScopeSelection } from '../lib/use-scope-selection';
import { emitToast as showToast } from '../lib/use-toast';
import { ScopeField } from '../components/ScopeField';
import { Modal, Select, Switch } from '../components/ui/coss';
import { cn } from '../lib/utils';
import { CategoryShelf, type Category } from './media/CategoryShelf';
import { isSharedCopy, MediaSharing, PublicConfirmation, sharingLabel } from './media/MediaSharing';
import { mediaExportTarget, mediaScope, type ScopeMode } from './media/scope';
import { prepareUploads, processUploads, type UploadQueue } from './media/uploads';
import './media/vault.css';

const PAGE_SIZE = 60;
const MAX_BATCH = 100;
const MAX_ENRICH_BATCH = 20;
const DAY_MS = 86_400_000;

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
  meme: 'bg-[var(--coss-brand)] text-[var(--coss-brand-btn-fg)]',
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
  add_tag: '添加标签',
  remove_tag: '移除标签',
};
const BATCH_BUSY_LABELS: Record<MediaBatchAction, string> = {
  approve: '正在批量通过…',
  reject: '正在批量拒绝…',
  set_role: '正在批量转表情包…',
  enrich: '正在批量 AI 打标…',
  add_tag: '正在添加标签…',
  remove_tag: '正在移除标签…',
};

const BTN = 'vault-btn';
const BTN_PRIMARY = 'vault-btn vault-primary';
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

function assetKey(asset: Pick<StudioAsset, 'scopeKey' | 'sha256'>): string {
  return `${asset.scopeKey}:${asset.sha256}`;
}

function mergeAssets(current: StudioAsset[], incoming: StudioAsset[]): StudioAsset[] {
  const known = new Set(current.map(assetKey));
  return [...current, ...incoming.filter((asset) => !known.has(assetKey(asset)))];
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
      draggable={false}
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
      <div className="relative flex size-full flex-col items-center justify-center gap-2 bg-[var(--coss-surface-subtle)] px-3 text-center">
        <span className="inline-flex size-9 items-center justify-center rounded-full border border-[var(--coss-border)] bg-[var(--coss-surface)] text-[var(--coss-brand-fg)]">
          <AudioLines className="size-4" />
        </span>
        <div className="flex h-5 items-end gap-0.5" aria-hidden="true">
          {[3, 5, 8, 6, 10, 7, 4, 9, 6, 3, 7, 5].map((height, index) => (
            <span key={index} className="w-0.5 rounded-full bg-[var(--coss-brand)]/60" style={{ height: `${height * 2}px` }} />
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

function AssetCard({ asset, active, checked, onOpen, onToggleCheck, selecting, onDrag }: {
  asset: StudioAsset;
  active: boolean;
  checked: boolean;
  onOpen: () => void;
  onToggleCheck: () => void;
  selecting: boolean;
  onDrag?: (start: boolean) => void;
}): React.JSX.Element {
  const title = assetTitle(asset);
  const tagCount = asset.moodTags?.length ?? 0;
  return (
    <div
      className={cn(
        'vault-card group', checked && 'is-checked', active && 'is-active',
      )}
    >
      <button
        type="button"
        draggable={Boolean(onDrag)}
        onDragStart={event => {
          event.dataTransfer.effectAllowed = 'copy';
          event.dataTransfer.setData('application/x-kenshio-asset', 'image');
          onDrag?.(true);
        }}
        onDragEnd={() => onDrag?.(false)}
        onClick={selecting ? onToggleCheck : onOpen}
        aria-pressed={selecting ? checked : undefined}
        aria-label={selecting ? `切换选择「${title}」` : `查看「${title}」详情`}
        className="block w-full cursor-pointer text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--coss-ring)]"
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
        </div>
        <div className="vault-caption">
          <p className="truncate text-[13px] font-medium">{title}</p>
          {asset.kind === 'image' && asset.role === 'meme' && <p className="truncate text-[12px] text-[var(--coss-muted)]">{sharingLabel(asset)}</p>}
          <div className="mt-0.5 flex items-center justify-between gap-1 whitespace-nowrap text-[12px] text-[var(--coss-muted)]">
            <span className="inline-flex min-w-0 items-center gap-1"><Tag className="size-3 shrink-0" /><span className="truncate">{asset.moodTags?.[0] || (asset.kind === 'image' ? '未分类' : KIND_LABELS[asset.kind] ?? '媒体')}</span>{tagCount > 1 && ` +${tagCount - 1}`}</span>
            <span className="shrink-0">{formatBytes(asset.bytes)}</span>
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
        className={cn('vault-check', selecting && 'is-selecting')}
      >
        <Check className="size-3.5" />
      </button>
    </div>
  );
}

export function MediaVaultView(props: {
  theme?: 'light' | 'dark';
  memoryAvailable: boolean;
  /** 扩展页跨页跳转带入的作用域；切到「仅当前会话」并预填。 */
  initialScopeKey?: string;
  navigationSeq?: number;
}): React.JSX.Element {
  const scope = useScopeSelection(props.memoryAvailable);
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
  const [category, setCategory] = React.useState<Category>(null);
  const [batchTag, setBatchTag] = React.useState('');
  const [filtersOpen, setFiltersOpen] = React.useState(false);
  const [categoriesOpen, setCategoriesOpen] = React.useState(false);
  const [toolsOpen, setToolsOpen] = React.useState(false);
  const [uploadFiles, setUploadFiles] = React.useState<File[] | null>(null);
  // Bind consent to the actual selection. Replacing files (including drag & drop)
  // must not reuse confirmation from an earlier batch or a different scope.
  const [approvedUpload, setApprovedUpload] = React.useState<File[] | null>(null);
  const [multiSelect, setMultiSelect] = React.useState(false);
  const [dragged, setDragged] = React.useState<string[]>([]);
  const [queue, setQueue] = React.useState<UploadQueue | null>(null);
  const uploadEpoch = React.useRef(0);
  const [sort, setSort] = React.useState<MediaSort>('created_desc');
  const [assets, setAssets] = React.useState<StudioAsset[]>([]);
  const [total, setTotal] = React.useState(0);
  const [stats, setStats] = React.useState<StudioMediaStats | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [error, setError] = React.useState('');
  const [selectedKey, setSelectedKey] = React.useState<string | null>(null);
  const [lightboxKey, setLightboxKey] = React.useState<string | null>(null);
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
  const [importPublic, setImportPublic] = React.useState(false);
  const [pruneDays, setPruneDays] = React.useState(30);
  const [prunePreview, setPrunePreview] = React.useState<{ days: number; deleted: number; bytes: number } | null>(null);
  const [pruneRunning, setPruneRunning] = React.useState(false);
  const [uploadRole, setUploadRole] = React.useState<MediaRole>('ephemeral');
  const [autoEnrich, setAutoEnrich] = React.useState(true);
  const [busyLabel, setBusyLabel] = React.useState('');

  const busy = busyLabel !== '';
  const busyRef = React.useRef(false);
  const loadSeqRef = React.useRef(0);
  const offsetRef = React.useRef(0);
  const appliedKeyRef = React.useRef('');
  const uploadInputRef = React.useRef<HTMLInputElement | null>(null);
  const importInputRef = React.useRef<HTMLInputElement | null>(null);
  const detailRef = React.useRef<HTMLElement | null>(null);

  const activeScopeKey = mediaScope(scopeMode, scope.scopeKey);
  const uploadScope = activeScopeKey === 'all' ? '' : activeScopeKey;
  const exportTarget = mediaExportTarget(activeScopeKey, selection.size);
  const selected = React.useMemo(
    () => (selectedKey ? assets.find((asset) => assetKey(asset) === selectedKey) ?? null : null),
    [assets, selectedKey],
  );
  const sharedCopy = selected !== null && isSharedCopy(selected);
  const hasEdits = (asset: StudioAsset) => captionDraft !== (asset.caption ?? '') || ocrDraft !== (asset.ocrText ?? '')
    || newTag.trim() !== '' || JSON.stringify(tagsDraft) !== JSON.stringify(asset.moodTags);
  const protectedSelection = assets.some(asset => selection.has(asset.sha256) && isSharedCopy(asset));
  const sharedSelection = assets.some(asset => selection.has(asset.sha256) && asset.sharing?.state === 'shared');
  const lightboxAsset = React.useMemo(
    () => (lightboxKey ? assets.find((asset) => assetKey(asset) === lightboxKey) ?? null : null),
    [assets, lightboxKey],
  );
  const hasFilters = Boolean(role || reviewStatus || query.trim() || category || untaggedOnly || sort !== 'created_desc');
  const selecting = multiSelect || selection.size > 0;
  const canBatch = Boolean(uploadScope) && !busy && !loading && !protectedSelection;
  const imagesSelected = selection.size > 0 && assets.filter(a => selection.has(a.sha256) && a.kind === 'image').length === selection.size;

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
    const targetScope = activeScopeKey;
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
      ...category,
      sort,
      limit: PAGE_SIZE,
      offset: requestOffset,
    })
      .then((data) => {
        if (seq !== loadSeqRef.current) return;
        setStats(data.stats);
        if (mode === 'replace') {
          const visible = new Set(data.assets.map(asset => asset.sha256));
          setSelection(prev => new Set([...prev].filter(sha => visible.has(sha))));
        }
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
        setLoadingMore(false);
        setLoading(false);
      });
  }, [activeScopeKey, role, reviewStatus, debouncedQuery, untaggedOnly, sort, category]);

  const reload = React.useRef(load);
  const editTarget = React.useRef(selectedKey);
  React.useLayoutEffect(() => {
    reload.current = load;
    editTarget.current = selectedKey;
  }, [load, selectedKey]);
  React.useLayoutEffect(() => {
    setQueue(null);
    setUploadFiles(null);
    setApprovedUpload(null);
    setImportOpen(false);
    setImportPublic(false);
    setCategoriesOpen(false);
    setStats(null);
    setCategory(null);
    setBatchTag('');
    return () => { uploadEpoch.current += 1; };
  }, [activeScopeKey]);

  React.useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query), 260);
    return () => window.clearTimeout(timer);
  }, [query]);

  React.useLayoutEffect(() => {
    const key = JSON.stringify([activeScopeKey, role, reviewStatus, debouncedQuery, untaggedOnly, sort, category]);
    if (appliedKeyRef.current !== key) {
      appliedKeyRef.current = key;
      offsetRef.current = 0;
      setAssets([]);
      setTotal(0);
      setSelection(new Set());
      setMultiSelect(false);
      setDragged([]);
      setBatchTag(category && 'tag' in category ? category.tag : '');
      setSelectedKey(null);
      setLightboxKey(null);
      setError('');
    }
    load('replace');
  }, [activeScopeKey, debouncedQuery, load, role, reviewStatus, sort, untaggedOnly, category]);

  // 离开公共库后，不把直接审核通过的表情包角色带回会话。
  React.useEffect(() => {
    setUploadRole(scopeMode === 'global' ? 'meme' : 'ephemeral');
  }, [scopeMode]);

  // Refresh a clean draft with the server's actual metadata after a version
  // conflict. Never turn the old caption into a pending overwrite or erase edits.
  const previousAsset = React.useRef<StudioAsset | null>(null);
  React.useLayoutEffect(() => {
    const previous = previousAsset.current;
    previousAsset.current = selected;
    if (previous && selected && assetKey(previous) === assetKey(selected) && hasEdits(previous)) return;
    setCaptionDraft(selected?.caption ?? '');
    setOcrDraft(selected?.ocrText ?? '');
    setTagsDraft(selected?.moodTags ?? []);
    setNewTag('');
  }, [selected]);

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
  const lightboxMissing = Boolean(lightboxKey) && !lightboxAsset;
  React.useEffect(() => {
    if (lightboxMissing) setLightboxKey(null);
  }, [lightboxMissing]);

  React.useEffect(() => {
    if (!lightboxAsset) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setLightboxKey(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [lightboxAsset]);

  const applyAsset = React.useCallback((next: StudioAsset) => {
    setAssets((prev) => {
      const index = prev.findIndex((item) => assetKey(item) === assetKey(next));
      if (index === -1) return prev;
      const copy = prev.slice();
      copy[index] = next;
      return copy;
    });
  }, []);

  const resetFilters = () => {
    setCategory(null);
    setRole('');
    setReviewStatus('');
    setQuery('');
    setDebouncedQuery('');
    setUntaggedOnly(false);
    setSort('created_desc');
  };

  const toggleSelect = (sha: string) => {
    if (busy || loading) return;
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
    if (tagsDraft.length >= 12 || value.length > 32) {
      showToast('情绪标签最多 12 个，每个不超过 32 个字符。', 'info');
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
    if (!selected || sharedCopy || busy) return;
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
        if (editTarget.current === selectedKey) setTagsDraft(result.asset.moodTags ?? []);
        // 说明：改角色/审核态会影响顶部 KPI（未打标、待审），保存后顺带刷新一次统计。
        reload.current();
        if (result.enrichError) showToast(`已保存，但 AI 打标失败，请稍后点「重新 AI 打标」重试（${result.enrichError}）`, 'error');
        else showToast('素材信息已保存。', 'success');
      } catch (err) {
        showToast(`${friendlyError(err)} 修改未保存，请重试。`, 'error');
      }
    });
  };

  const reEnrich = () => {
    if (!selected || sharedCopy || busy) return;
    const target = selected.sha256;
    const targetScope = selected.scopeKey;
    void runBusy('正在 AI 打标…', async () => {
      try {
        const result = await patchAsset(target, { reEnrich: true }, targetScope);
        applyAsset(result.asset);
        reload.current();
        if (editTarget.current !== selectedKey) return;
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
    if (!selected || sharedCopy || busy) return;
    const target = selected.sha256;
    const targetScope = selected.scopeKey;
    void runBusy(status === 'approved' ? '正在通过…' : '正在拒绝…', async () => {
      try {
        applyAsset(await reviewAsset(target, status, targetScope));
        // 顶部 KPI（待审/表情包计数）必须跟着单条操作走，不能等下一次整页加载。
        reload.current();
        showToast(status === 'approved' ? '已通过审核。' : '已拒绝该素材。', 'success');
      } catch (err) {
        showToast(`${friendlyError(err)} 操作未完成，请稍后重试。`, 'error');
      }
    });
  };

  const quickRole = (nextRole: MediaRole) => {
    if (!selected || sharedCopy || busy) return;
    const target = selected.sha256;
    const targetScope = selected.scopeKey;
    void runBusy('正在更新角色…', async () => {
      try {
        applyAsset(await setAssetRole(target, nextRole, targetScope));
        reload.current();
        showToast(nextRole === 'meme' ? '已转为表情包。' : nextRole === 'pinned' ? '已转为收藏。' : '已转为普通媒体。', 'success');
      } catch (err) {
        showToast(`${friendlyError(err)} 操作未完成，请稍后重试。`, 'error');
      }
    });
  };

  const share = async (action: MediaSharingAction) => {
    if (!selected || busy || loading || error || editTarget.current !== selectedKey) return;
    const key = appliedKeyRef.current;
    await runBusy(action === 'publish' ? '正在共享…' : '正在撤回…', async () => {
      try {
        await setMediaSharing(selected, action, true);
        if (key !== appliedKeyRef.current) return;
        if (sharedCopy && editTarget.current === selectedKey) setSelectedKey(null);
        showToast(action === 'publish' ? '已添加公共副本，原图保留在本群。' : '已撤回共享，原群素材不变。', 'success');
      } catch (err) {
        if (key !== appliedKeyRef.current) return;
        showToast(isApiStatus(err, 409) ? '素材或共享条件已变化，请核对刷新后的详情再操作。'
          : `${friendlyError(err)} 请刷新并核对共享状态。`, 'error');
      } finally {
        reload.current();
      }
    });
  };

  const runBatch = (action: MediaBatchAction, batchRole?: MediaRole, tag?: string, shas = [...selection]) => {
    if (busy || loading || shas.length === 0 || assets.some(asset => shas.includes(asset.sha256) && isSharedCopy(asset))) return;
    if (activeScopeKey.trim() === 'all') {
      showToast('「全部范围」下无法确定元数据归属，请切到具体会话或公共表情库后再批量操作。', 'info');
      return;
    }
    if (!activeScopeKey) {
      showToast('请先选择具体会话。', 'info');
      return;
    }
    if (action === 'enrich' && shas.length > MAX_ENRICH_BATCH) {
      showToast(`AI 打标单批上限 ${MAX_ENRICH_BATCH} 条，请先减少选择。`, 'info');
      return;
    }
    if ((action === 'add_tag' || action === 'remove_tag') && (!tag?.trim() || !shas.every(sha =>
      assets.some(asset => asset.sha256 === sha && asset.kind === 'image' && asset.scopeKey === activeScopeKey)))) return;
    const key = appliedKeyRef.current;
    void runBusy(BATCH_BUSY_LABELS[action], async () => {
      try {
        const result = await batchMedia(action, shas, activeScopeKey, batchRole, tag?.trim());
        reload.current();
        if (key !== appliedKeyRef.current) return;
        if (result.failed) setBatchResult({ action, ok: result.ok, failed: result.failed, errors: result.errors });
        if (selected && shas.includes(selected.sha256)) setSelectedKey(null);
        setBatchExpanded(false);
        setSelection(new Set());
        setMultiSelect(false);
        showToast(
          result.failed > 0
            ? `${BATCH_RESULT_LABELS[action]}完成：成功 ${result.ok} 条，失败 ${result.failed} 条。`
            : `${BATCH_RESULT_LABELS[action]}完成：成功 ${result.ok} 条。`,
          result.failed > 0 ? 'info' : 'success',
        );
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

  const runUploads = (next: UploadQueue) => {
    if (busy || !uploadScope || uploadScope !== next.options.scopeKey) return;
    const epoch = uploadEpoch.current;
    const current = () => epoch === uploadEpoch.current;
    void runBusy('正在上传…', async () => {
      const saved = await processUploads(next, uploadMedia, setQueue, current);
      if (current() && saved.length) {
        if (next.items.length === 1 && saved[0]?.sha) setSelectedKey(assetKey({ scopeKey: uploadScope, sha256: saved[0].sha }));
        reload.current();
      }
    });
  };

  const pickUploads = (files: File[]) => {
    if (busy || !files.length) return;
    if (uploadScope === 'global' && files !== approvedUpload) return;
    try {
      runUploads(prepareUploads(files, { scopeKey: uploadScope, role: uploadRole, autoEnrich,
        ...(uploadScope === 'global' && files === approvedUpload ? { confirmPublic: true } : {}),
        ...(category && 'tag' in category ? { tag: category.tag } : {}),
      }));
      setUploadFiles(null);
      setApprovedUpload(null);
    } catch (err) {
      showToast(`${friendlyError(err)} 请检查上传范围和文件数量后重试。`, 'error');
    }
  };

  const closeUpload = () => {
    setUploadFiles(null);
    setApprovedUpload(null);
  };

  const pickImport = (file: File | undefined) => {
    if (!file || !importOpen) return;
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
        const result = await importMedia(file, { autoEnrich: importAutoEnrich, confirmPublic: importPublic });
        setImportSummary(result);
        setImportOpen(false);
        showToast(
          `ZIP 导入完成：成功 ${result.imported} 条，跳过 ${result.skipped} 条${result.rejected.length ? `，拒绝 ${result.rejected.length} 条` : ''}` +
            `${result.autoEnrich ? `，自动打标 ${result.enriched ?? 0} 条` : ''}。`,
          result.rejected.length > 0 ? 'info' : 'success',
        );
        reload.current();
      } catch (err) {
        showToast(isApiStatus(err, 409) ? '已有导入正在进行，请稍后再查看结果。' : `${friendlyError(err)} 导入未完成，请稍后重试。`, 'error');
      }
    });
  };

  const exportZip = () => {
    if (busy || protectedSelection) return;
    const shas = [...selection];
    if (!exportTarget) {
      showToast('请先勾选要导出的素材（公共库 / 全部作用域不支持整库导出）。', 'info');
      return;
    }
    void runBusy('正在导出 ZIP…', async () => {
      try {
        const blob = await exportMedia(shas.length ? shas : undefined, exportTarget);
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
        reload.current();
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
        setSelectedKey(null);
        showToast(`已清理 ${result.deleted} 条长期未用素材，释放 ${formatBytes(result.bytes)}。`, 'success');
        reload.current();
      } catch (err) {
        showToast(`${friendlyError(err)} 清理未完成，请稍后重试。`, 'error');
      } finally {
        setPruneRunning(false);
      }
    });
  };

  const showLibrary = Boolean(stats?.total || hasFilters);
  const categoryName = category && ('tag' in category ? category.tag : '未分类');
  const filters = [ROLE_LABELS[role as MediaRole], REVIEW_LABELS[reviewStatus as StudioAsset['reviewStatus']],
    untaggedOnly && '未打标', categoryName, sort !== 'created_desc' && SORT_OPTIONS.find(item => item.value === sort)?.label].filter(Boolean);
  const completed = queue?.items.filter(item => item.state !== 'waiting' && item.state !== 'uploading').length ?? 0;
  const failed = queue?.items.filter(item => item.state === 'failed').length ?? 0;

  return (
    <section className={cn('vault', selecting && 'pb-60')} data-view="media-vault"
      onDragOver={event => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = uploadScope && !busy ? 'copy' : 'none';
      }}
      onDrop={event => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        if (uploadScope && !busy) setUploadFiles(Array.from(event.dataTransfer.files));
        else if (!uploadScope) showToast('请先选择具体会话或公共表情库。', 'info');
      }}>
      <header className="vault-heading">
        <div className="min-w-0">
          <h1>媒体库</h1>
          {stats && <p>{stats.total} 项素材 · {formatBytes(stats.bytes)}</p>}
        </div>
        <div className="vault-actions">
          {busy && <span className="inline-flex items-center gap-1.5" role="status"><Loader2 className="size-4 animate-spin" />{busyLabel}</span>}
          <button type="button" className={BTN} aria-expanded={toolsOpen} aria-controls="vault-tools" onClick={() => setToolsOpen(!toolsOpen)}>
            <Wrench className="size-4" />工具
          </button>
          {scopeMode !== 'all' && <button type="button" className={BTN_PRIMARY} onClick={() => setUploadFiles([])}
            disabled={busy || !uploadScope} aria-label="上传图片或音频素材" title={uploadScope ? `上传至 ${uploadScope}` : '请先选择会话'}>
            <Upload className="size-4" />上传素材
          </button>}
        </div>
      </header>
      <div id="vault-tools" hidden={!toolsOpen}>
        <div className="vault-actions vault-tools">
          <button type="button" className={BTN} onClick={() => setImportOpen(true)} disabled={busy} aria-label="导入 ZIP 媒体包">
            <FileArchive className="size-3.5" />导入 ZIP
          </button>
          <button
            type="button"
            className={BTN}
            onClick={exportZip}
            disabled={busy || !exportTarget || protectedSelection}
            aria-label="导出素材 ZIP"
            title={selection.size ? `导出选中的 ${selection.size} 个素材` : '导出当前作用域的素材'}
          >
            <Download className="size-3.5" />导出 ZIP
          </button>
          <span className="inline-flex flex-wrap items-center gap-1 text-zinc-500 dark:text-zinc-400">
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
              预演全库清理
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
        </div>
      </div>
      <div hidden>
        <input
          ref={uploadInputRef}
          type="file"
          multiple
          accept="image/*,audio/*"
          className="hidden"
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = '';
            if (files.length && uploadFiles && uploadScope) setUploadFiles(files);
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
            setImportPublic(false);
          }}
        />
      </div>

      {queue && <section aria-label="上传队列" className="space-y-1 rounded-xl border border-[var(--coss-border)] p-3 text-[12px]">
        <div className="flex flex-wrap items-center gap-2">
          <span role="status">已处理 {completed} / {queue.items.length} · 入库 {queue.items.filter(item => item.state === 'saved').length}</span>
          {failed > 0 && <button type="button" className={BTN} disabled={busy} onClick={() => {
            if (queue.options.scopeKey === 'global') setUploadFiles(queue.items.filter(item => item.state === 'failed').map(item => item.file));
            else runUploads(queue);
          }}>重试失败项 ({failed})</button>}
          {completed === queue.items.length && <button type="button" className={cn(ICON_BTN, 'ml-auto')} aria-label="关闭上传队列" onClick={() => setQueue(null)}><X className="size-4" /></button>}
        </div>
        <progress aria-label="文件处理进度" className="h-1 w-full" value={completed} max={queue.items.length} />
        <ul className="max-h-36 overflow-y-auto">{queue.items.map((item, index) => (
          <li className="flex justify-between gap-3 py-0.5" key={index}>
            <span className="min-w-0 truncate" title={item.file.name}>{item.file.name}</span>
            <span className={cn('max-w-[70%] break-words', (item.state === 'failed' || item.state === 'invalid') && 'text-red-500')}>{item.message || (item.state === 'waiting' ? '等待上传' : '上传中…')}</span>
          </li>
        ))}</ul>
      </section>}
      {busy && (!queue || completed === queue.items.length) && (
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

      <div className="vault-panel">
        <div className="vault-scope">
          <div role="group" aria-label="数据范围" className="vault-modes">
            {SCOPE_MODES.map(mode => <button key={mode.value} type="button" title={mode.hint}
              onClick={() => setScopeMode(mode.value)} aria-pressed={scopeMode === mode.value}>{mode.label}</button>)}
          </div>
          {scopeMode === 'session' && <ScopeField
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
          />}
          {scopeMode !== 'session' && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg bg-[var(--coss-brand-soft)] px-3 py-2 text-[12px] text-[var(--coss-muted)]">
              <HardDrive className="size-3.5" />
              {scopeMode === 'global'
                ? '直接上传对所有会话公开；来自群聊的共享副本仅供群聊，可撤回。'
                : '勾选导出包含相同文件的所有范围记录。上传和批量修改请切换到具体会话或公共表情库。'}
            </div>
          )}
        </div>

        <div className="vault-workspace">
          {activeScopeKey && showLibrary && stats && <aside className="vault-rail" data-open={categoriesOpen || dragged.length > 0}>
            <div role="group" aria-label="媒体概览" className="vault-nav">
              <button type="button" aria-pressed={!hasFilters} onClick={resetFilters}><LayoutGrid />全部素材<span>{stats.total}</span></button>
              <button type="button" aria-pressed={role === 'meme'} onClick={() => { resetFilters(); setRole('meme'); }}><Images />表情包<span>{stats.memes}</span></button>
              <button type="button" aria-pressed={role === 'ephemeral'} onClick={() => { resetFilters(); setRole('ephemeral'); }}><FileText />普通媒体<span>{stats.ephemeral}</span></button>
              <button type="button" aria-pressed={role === 'pinned'} onClick={() => { resetFilters(); setRole('pinned'); }}><Bookmark />收藏<span>{stats.pinned}</span></button>
              <button type="button" aria-pressed={reviewStatus === 'pending'} onClick={() => { resetFilters(); setReviewStatus('pending'); }}><Clock3 />待审核<span>{stats.pendingReview}</span></button>
              <button type="button" aria-pressed={untaggedOnly} onClick={() => setUntaggedOnly(!untaggedOnly)}><Tag />未打标<span>{stats.untagged}</span></button>
            </div>
            <CategoryShelf key={activeScopeKey} stats={stats} category={category} select={setCategory} dragging={dragged.length}
              preview={(sha, scopeKey) => <MediaImage sha={sha} scopeKey={scopeKey} alt="" className="pointer-events-none size-8 shrink-0 overflow-hidden rounded-md object-cover" />}
              drop={canBatch ? tag => { runBatch('add_tag', undefined, tag, dragged); setDragged([]); } : undefined} />
          </aside>}
          <div className="vault-main">
            {activeScopeKey && showLibrary && <div className="vault-toolbar">
              <label className="vault-search">
                <Search className="size-4 shrink-0" />
                <input type="search" placeholder="搜索描述、文字或标签" value={query} onChange={event => setQuery(event.target.value)} aria-label="搜索媒体资产" />
              </label>
              {stats && <button type="button" className="vault-btn vault-category-toggle" aria-expanded={categoriesOpen} onClick={() => setCategoriesOpen(!categoriesOpen)}><Tags className="size-4" />分类</button>}
              <button type="button" className={BTN} aria-expanded={filtersOpen} onClick={() => setFiltersOpen(!filtersOpen)}><SlidersHorizontal className="size-4" />筛选</button>
              <button type="button" className={BTN} aria-pressed={selecting} disabled={busy || !assets.length}
                onClick={() => { setMultiSelect(!selecting); setSelection(new Set()); }}><SquareCheckBig className="size-4" />{selecting ? '退出多选' : '多选'}</button>
            </div>}
            {filtersOpen && activeScopeKey && showLibrary && <div className="vault-actions vault-filters">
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
            </div>}
            {activeScopeKey && hasFilters && <div className="vault-actions vault-summary">
              <span>{loading ? '正在检索…' : `${total} 项`}{filters.length > 0 && ` · ${filters.join(' / ')}`}</span>
              <button type="button" onClick={resetFilters} aria-label="重置筛选条件">重置筛选</button>
            </div>}
            {!activeScopeKey ? (
              <div className="vault-empty">
                <Images aria-hidden="true" />
                <h2>{scope.loading ? '正在加载会话…' : '选择会话以查看媒体'}</h2>
                {!scope.loading && <p>也可以切换到公共表情库，或浏览全部范围。</p>}
              </div>
            ) : (
              <div className={cn('vault-content', selected && 'has-detail')}>
                <div className="min-w-0 space-y-3">
                  {error && (
                    <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                      <span>{error}</span>
                      <button type="button" className={BTN} onClick={() => load('replace')} disabled={loading}>重试</button>
                    </div>
                  )}

                  {loading && assets.length === 0 ? (
                    <div className="vault-grid">
                      {Array.from({ length: 8 }, (_, index) => (
                        <div key={index} className="aspect-square animate-pulse rounded-2xl bg-zinc-100 dark:bg-zinc-900" />
                      ))}
                    </div>
                  ) : assets.length === 0 && !error ? (
                    <div className="vault-empty">
                      {hasFilters ? <Search aria-hidden="true" /> : <Images aria-hidden="true" />}
                      <h2>{hasFilters ? '没有匹配的素材' : '这里还没有素材'}</h2>
                      {hasFilters ? <button type="button" className={BTN} onClick={resetFilters}>清除筛选</button>
                        : uploadScope ? <>
                          <p>拖入图片或音频，或从设备中选择文件。</p>
                          <button type="button" className={BTN} disabled={busy} onClick={() => setUploadFiles([])}><CloudUpload className="size-4" />选择文件</button>
                        </> : <p>切换到具体会话或公共表情库后即可上传。</p>}
                    </div>
                  ) : (
                    <div className="vault-grid">
                      {assets.map((asset) => (
                        <AssetCard
                          key={assetKey(asset)}
                          asset={asset}
                          active={selectedKey === assetKey(asset)}
                          checked={selection.has(asset.sha256)}
                          selecting={selecting}
                          onDrag={canBatch && !isSharedCopy(asset) && asset.kind === 'image' && (!selection.size || (imagesSelected && selection.has(asset.sha256)))
                            ? start => setDragged(start ? selection.size ? [...selection] : [asset.sha256] : []) : undefined}
                          onOpen={() => {
                            setSelectedKey(assetKey(asset));
                            if (asset.kind === 'image') setLightboxKey(assetKey(asset));
                            else window.requestAnimationFrame(() => detailRef.current?.scrollIntoView({ block: 'nearest' }));
                          }}
                          onToggleCheck={() => toggleSelect(asset.sha256)}
                        />
                      ))}
                    </div>
                  )}

                  {assets.length > 0 && (
                    <div className="vault-footer">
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

                {selected && <aside ref={detailRef} className={cn('vault-detail min-w-0 space-y-3 self-start', selection.size > 0 && 'pb-24')}>
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">资产详情</p>
                    <button type="button" className={ICON_BTN} onClick={() => setSelectedKey(null)} aria-label="关闭资产详情">
                      <X className="size-3.5" />
                    </button>
                  </div>

                      {selected.kind === 'image' && (
                        <button
                          type="button"
                          onClick={() => setLightboxKey(assetKey(selected))}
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

                      <div className="space-y-1.5">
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

                      {selected.kind === 'image' && selected.role === 'meme' && <MediaSharing
                        key={JSON.stringify([selected.scopeKey, selected.sha256, selected.sharing?.version])}
                        asset={selected} preview={mediaBlobUrl(selected.sha256, { scopeKey: selected.scopeKey })}
                        busy={busy || loading || !!error} dirty={hasEdits(selected)} onConfirm={share} />}
                      {!sharedCopy && <div className="flex flex-wrap gap-1.5">
                        <button type="button" className={BTN_SUCCESS} onClick={() => quickReview('approved')} disabled={busy || selected.reviewStatus === 'approved'}>通过</button>
                        <button type="button" className={BTN_DANGER} onClick={() => quickReview('rejected')} disabled={busy || selected.reviewStatus === 'rejected'}>拒绝</button>
                        <button type="button" className={BTN} onClick={() => quickRole('meme')} disabled={busy || selected.role === 'meme'}>转表情包</button>
                        <button type="button" className={BTN} onClick={() => quickRole('pinned')} disabled={busy || selected.role === 'pinned'}>转收藏</button>
                      </div>}

                      {(selected.caption || selected.ocrText || selected.transcript) && (
                        <div className="space-y-1.5 border-t border-[var(--coss-border)] pt-3">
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

                      {!sharedCopy && <div className="space-y-2 border-t border-[var(--coss-border)] pt-3">
                        <p className="font-medium">编辑素材</p>
                        <label className="block text-[12px] text-zinc-500 dark:text-zinc-400">
                          描述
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
                      </div>}
                </aside>}
              </div>
            )}

          </div>
        </div>
      </div>

      {selecting && (
        <div
          role="region"
          aria-label="批量操作"
          className="vault-batch fixed left-1/2 z-30 max-h-[45dvh] w-[min(94vw,680px)] -translate-x-1/2 overflow-y-auto rounded-2xl border border-[var(--coss-border-strong)] bg-[var(--coss-surface)] p-3 shadow-[var(--coss-shadow-md)]"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span role="status" className="mr-1 font-medium text-[var(--coss-brand-fg)]">已选 {selection.size} 项</span>
            <button type="button" className={BTN} onClick={selectAllLoaded} disabled={busy} aria-label="全选已加载素材">全选已加载</button>
            <button type="button" className={cn(BTN, 'ml-auto')} onClick={() => { setSelection(new Set()); setMultiSelect(false); }} disabled={busy} aria-label="取消选择">取消选择</button>
            {selection.size > 0 && <button type="button" className={BTN} disabled={busy || protectedSelection} onClick={exportZip}>导出选中项</button>}
          </div>
          {protectedSelection ? <p className="mt-2">已选共享副本不可导出或批量修改，请取消勾选后重试。</p>
            : sharedSelection && scopeMode !== 'all' && <p className="mt-2">批量修改已共享的群内表情会撤回对应的公共副本。</p>}
          {selection.size > 0 && scopeMode !== 'all' && <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-[var(--coss-border)] pt-2">
              <button type="button" className={BTN_SUCCESS} onClick={() => runBatch('approve')} disabled={!canBatch}>批量通过</button>
              <button type="button" className={BTN_DANGER} onClick={() => runBatch('reject')} disabled={!canBatch}>批量拒绝</button>
              <button type="button" className={BTN} onClick={() => runBatch('set_role', 'meme')} disabled={!canBatch}>批量转表情包</button>
              <button type="button" className={BTN_AMBER} onClick={() => runBatch('enrich')} disabled={!canBatch} title={`单批上限 ${MAX_ENRICH_BATCH} 条`}>批量 AI 打标</button>
          </div>}
          {scopeMode !== 'all' && imagesSelected && <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <input className={cn(INPUT, 'min-w-20 flex-1')} aria-label="批量情绪标签" placeholder="选择或输入标签" value={batchTag} maxLength={32}
              list="media-batch-tags" onChange={event => setBatchTag(event.target.value)} />
            <datalist id="media-batch-tags">{stats?.tags.map(({ tag }) => <option key={tag} value={tag} />)}</datalist>
            <button type="button" className={BTN_PRIMARY} disabled={!canBatch || !batchTag.trim()} onClick={() => runBatch('add_tag', undefined, batchTag)}>添加标签</button>
            <button type="button" className={BTN} disabled={!canBatch || !batchTag.trim()} onClick={() => runBatch('remove_tag', undefined, batchTag)}>移除标签</button>
          </div>}
        </div>
      )}

      {lightboxAsset && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/80 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label="媒体大图预览"
          onClick={() => setLightboxKey(null)}
        >
          <div
            className="relative flex max-h-[94dvh] w-full max-w-5xl flex-col items-center gap-2.5 overflow-y-auto"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              autoFocus
              onClick={() => setLightboxKey(null)}
              className="absolute right-0 top-0 z-10 inline-flex size-9 cursor-pointer items-center justify-center rounded-full bg-zinc-900/80 text-zinc-200 transition-colors hover:bg-zinc-800"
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
              <button type="button" className="rounded-lg bg-white/10 px-3 py-2 text-white" onClick={() => {
                setLightboxKey(null);
                window.requestAnimationFrame(() => detailRef.current?.scrollIntoView({ block: 'start' }));
              }}>编辑详情</button>
              {lightboxAsset.role === 'meme' && <span>{sharingLabel(lightboxAsset)}</span>}
              {lightboxAsset.reviewStatus === 'pending' && selected === lightboxAsset && !sharedCopy && <>
                <button type="button" className="rounded-lg bg-emerald-700 px-3 py-2 text-white" disabled={busy} onClick={() => { quickReview('approved'); setLightboxKey(null); }}>通过</button>
                <button type="button" className="rounded-lg bg-red-700 px-3 py-2 text-white" disabled={busy} onClick={() => { quickReview('rejected'); setLightboxKey(null); }}>拒绝</button>
              </>}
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

      <Modal open={uploadFiles !== null} onClose={closeUpload}
        title="上传素材" description={scopeMode === 'global' ? '上传到公共表情库，所有会话都可使用。' : `上传至会话 ${uploadScope}`}
        footer={<>
          <button type="button" className={BTN} onClick={closeUpload}>取消</button>
          <button type="button" className={BTN_PRIMARY} disabled={!uploadScope || busy || !uploadFiles?.length || (scopeMode === 'global' && uploadFiles !== approvedUpload)}
            onClick={() => uploadFiles && pickUploads(uploadFiles)}><Upload className="size-4" />{scopeMode === 'global' ? '确认公开上传' : '开始上传'}</button>
        </>}>
        <div className="space-y-4 text-[13px]">
          <button type="button" className="vault-drop" onClick={() => uploadInputRef.current?.click()} disabled={busy || !uploadScope}>
            <CloudUpload className="size-6" />
            {uploadFiles?.length ? `已选择 ${uploadFiles.length} 个文件 · 重新选择` : '拖入或选择图片、音频'}
            <span>一次最多 100 个 · 图片 10 MB / 音频 15 MB</span>
          </button>
          {uploadFiles && uploadFiles.length > 0 && <ul className="max-h-32 overflow-y-auto">{uploadFiles.map((file, i) => <li className="truncate" key={i}>{file.name}</li>)}</ul>}
          <div className="vault-actions">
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
          </div>
          {uploadRole === 'meme' && <p>以表情包上传将直接通过审核。</p>}
          {category && 'tag' in category && <p>图片将加入「{category.tag}」分类。</p>}
          {scopeMode === 'global' && <PublicConfirmation checked={!!uploadFiles?.length && approvedUpload === uploadFiles}
            disabled={!uploadFiles?.length || busy} onChange={checked => setApprovedUpload(checked ? uploadFiles : null)}>
            我已核实全部文件是通用素材，不含截图、人像、群内梗或私人信息，并有权向所有会话公开。
          </PublicConfirmation>}
        </div>
      </Modal>

      <Modal
        open={importOpen}
        onOpenChange={open => { setImportOpen(open); setImportPublic(false); }}
        title="导入 ZIP 媒体包"
        description="清单里的审核态由服务端重算，表情包一律先落待审"
        size="sm"
        footer={
          <>
            <button type="button" className={BTN} onClick={() => { setImportOpen(false); setImportPublic(false); }}>取消</button>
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
        <div className="mb-4"><PublicConfirmation checked={importPublic} disabled={busy} onChange={setImportPublic}>
          同时导入包中的公共素材。我已核实它们适合所有会话并有权共享。未勾选时不导入公共项。
        </PublicConfirmation></div>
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

    </section>
  );
}
