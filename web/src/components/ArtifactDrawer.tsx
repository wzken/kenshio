import * as React from 'react';
import {
  ArrowDownToLine,
  Check,
  Copy,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  Loader2,
  PanelRightClose,
  X,
} from 'lucide-react';
import { authHeaders, cn, errorCopy } from '../lib/utils';
import { MarkdownText } from './Markdown';

export type ArtifactKind = 'markdown' | 'code' | 'image' | 'table' | 'file';

export interface ArtifactItem {
  id: string;
  title: string;
  path?: string;
  url?: string;
  mime?: string;
  kind: ArtifactKind;
  atomId?: string;
}

export interface ArtifactDrawerProps {
  open: boolean;
  onClose: () => void;
  artifacts: ArtifactItem[];
  sessionId: string;
  width: number;
  onWidthChange: (width: number) => void;
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
}

const MIN_WIDTH = 380;
const MAX_WIDTH = 520;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;

function useNarrowScreen(): boolean {
  const [narrow, setNarrow] = React.useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 1023px)').matches : false,
  );
  React.useEffect(() => {
    const query = window.matchMedia('(max-width: 1023px)');
    const onChange = () => setNarrow(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return narrow;
}

function extensionOf(name: string): string {
  const match = /\.([a-zA-Z0-9]{1,8})$/.exec(name);
  return match ? match[1]!.toLowerCase() : '';
}

function isTextKind(item: ArtifactItem): boolean {
  if (item.kind === 'markdown' || item.kind === 'code' || item.kind === 'table') return true;
  const mime = (item.mime ?? '').toLowerCase();
  if (mime.startsWith('text/') || /json|xml|javascript|typescript|yaml|csv/.test(mime)) return true;
  return ['md', 'txt', 'json', 'csv', 'ts', 'tsx', 'js', 'jsx', 'py', 'html', 'css', 'yml', 'yaml', 'log'].includes(
    extensionOf(item.title),
  );
}

function parseCsv(text: string, maxRows = 200): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length && rows.length < maxRows; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field.replace(/\r$/, ''));
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (rows.length < maxRows && (field || row.length)) {
    row.push(field.replace(/\r$/, ''));
    rows.push(row);
  }
  return rows;
}

function artifactIcon(kind: ArtifactKind): React.ComponentType<{ className?: string }> {
  if (kind === 'image') return ImageIcon;
  if (kind === 'table') return FileSpreadsheet;
  if (kind === 'code') return FileCode2;
  return FileText;
}

function ArtifactPreview({
  item,
  sessionId,
  showToast,
}: {
  item: ArtifactItem;
  sessionId: string;
  showToast: ArtifactDrawerProps['showToast'];
}) {
  const [state, setState] = React.useState<
    | { status: 'loading' }
    | { status: 'error'; message: string }
    | { status: 'text'; text: string }
    | { status: 'image'; url: string }
    | { status: 'binary' }
  >({ status: 'loading' });
  const [copied, setCopied] = React.useState(false);
  const [zoom, setZoom] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    let objectUrl = '';
    setCopied(false);
    setZoom(false);
    if (!item.path) {
      if (item.url && item.kind === 'image') {
        setState({ status: 'image', url: item.url });
      } else {
        setState({ status: 'binary' });
      }
      return () => {
        cancelled = true;
      };
    }
    const load = async () => {
      setState({ status: 'loading' });
      try {
        const query = new URLSearchParams({ sessionId, path: item.path!, name: item.title, inline: '1' });
        const res = await fetch(`/api/ext/ext-webchat/file?${query.toString()}`, {
          headers: authHeaders(),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (item.kind === 'image') {
          const blob = await res.blob();
          if (cancelled) return;
          objectUrl = URL.createObjectURL(blob);
          setState({ status: 'image', url: objectUrl });
          return;
        }
        if (!isTextKind(item)) {
          setState({ status: 'binary' });
          return;
        }
        const blob = await res.blob();
        if (blob.size > MAX_TEXT_BYTES) {
          setState({ status: 'error', message: '文件超过 2MB，请直接下载查看' });
          return;
        }
        const text = await blob.text();
        if (!cancelled) setState({ status: 'text', text });
      } catch (err) {
        if (!cancelled) {
          setState({
            status: 'error',
            message: errorCopy('产物读取失败', '请确认文件仍在会话工作区后重试', err),
          });
          showToast(errorCopy('产物读取失败', '请确认文件仍在会话工作区后重试', err), 'error');
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [item, sessionId, showToast]);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      showToast('复制失败，请允许剪贴板权限后重试', 'error');
    }
  };

  if (state.status === 'loading') {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-[12.5px] text-zinc-500 dark:text-zinc-400">
        <Loader2 className="size-4 animate-spin" /> 正在加载产物…
      </div>
    );
  }
  if (state.status === 'error') {
    return (
      <div className="flex flex-1 items-center justify-center px-6 text-center text-[12.5px] leading-relaxed text-rose-600 dark:text-rose-400">
        {state.message}
      </div>
    );
  }
  if (state.status === 'binary') {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <FileText className="size-8 text-zinc-300 dark:text-zinc-600" />
        <p className="text-[12.5px] text-zinc-500 dark:text-zinc-400">
          该类型不支持内嵌预览，请使用上方「安全下载」获取原文件。
        </p>
      </div>
    );
  }
  if (state.status === 'image') {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-3">
        <button
          type="button"
          onClick={() => setZoom((value) => !value)}
          className={cn(
            'cursor-zoom-in overflow-auto rounded-xl border border-black/[0.07] bg-black/[0.02] dark:border-white/[0.08] dark:bg-white/[0.03]',
            zoom && 'cursor-zoom-out',
          )}
          title={zoom ? '点击缩小' : '点击放大'}
        >
          <img
            src={state.url}
            alt={item.title}
            className={cn('object-contain transition-transform', zoom ? 'max-h-none max-w-none scale-150' : 'max-h-[60vh] max-w-full')}
          />
        </button>
      </div>
    );
  }

  const text = state.text;
  if (item.kind === 'table' || extensionOf(item.title) === 'csv') {
    const rows = parseCsv(text);
    const header = rows[0] ?? [];
    const body = rows.slice(1);
    return (
      <div className="min-h-0 flex-1 overflow-auto p-2">
        <table className="w-full border-collapse text-left text-[12px]">
          <thead className="sticky top-0 bg-zinc-100/95 dark:bg-zinc-800/95">
            <tr>
              {header.map((cell, index) => (
                <th key={index} className="whitespace-nowrap border-b border-black/[0.08] px-2 py-1.5 font-semibold dark:border-white/[0.08]">
                  {cell}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {body.map((row, rowIndex) => (
              <tr key={rowIndex} className="odd:bg-black/[0.015] dark:odd:bg-white/[0.02]">
                {row.map((cell, cellIndex) => (
                  <td key={cellIndex} className="max-w-[240px] truncate border-b border-black/[0.05] px-2 py-1.5 text-zinc-600 dark:border-white/[0.05] dark:text-zinc-300">
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length >= 200 && (
          <p className="px-2 py-2 text-[11.5px] text-zinc-400">仅预览前 200 行，下载可查看完整文件。</p>
        )}
      </div>
    );
  }

  if (item.kind === 'markdown') {
    return (
      <div className="relative min-h-0 flex-1 overflow-y-auto p-4">
        <button
          type="button"
          onClick={() => void copy(text)}
          className="absolute right-3 top-3 inline-flex items-center gap-1 rounded-lg border border-black/[0.08] bg-white/90 px-2 py-1 text-[11.5px] text-zinc-500 shadow-2xs hover:text-zinc-900 dark:border-white/[0.1] dark:bg-[#1a1d23]/90 dark:text-zinc-400 dark:hover:text-zinc-100"
        >
          {copied ? <Check className="size-3 text-teal-500" /> : <Copy className="size-3" />}
          {copied ? '已复制' : '复制'}
        </button>
        <MarkdownText text={text} />
      </div>
    );
  }

  return (
    <div className="relative min-h-0 flex-1 overflow-auto p-3">
      <button
        type="button"
        onClick={() => void copy(text)}
        className="absolute right-3 top-3 z-10 inline-flex items-center gap-1 rounded-lg border border-black/[0.08] bg-white/90 px-2 py-1 text-[11.5px] text-zinc-500 shadow-2xs hover:text-zinc-900 dark:border-white/[0.1] dark:bg-[#1a1d23]/90 dark:text-zinc-400 dark:hover:text-zinc-100"
      >
        {copied ? <Check className="size-3 text-teal-500" /> : <Copy className="size-3" />}
        {copied ? '已复制' : '复制'}
      </button>
      <pre className="whitespace-pre-wrap break-words rounded-xl bg-zinc-950 p-3 font-mono text-[12px] leading-relaxed text-zinc-100">
        {text}
      </pre>
    </div>
  );
}

export function ArtifactDrawer({
  open,
  onClose,
  artifacts,
  sessionId,
  width,
  onWidthChange,
  showToast,
}: ArtifactDrawerProps) {
  const narrow = useNarrowScreen();
  const [selectedId, setSelectedId] = React.useState('');
  const active = artifacts.find((item) => item.id === selectedId) ?? artifacts[0];

  React.useEffect(() => {
    if (!artifacts.length) {
      setSelectedId('');
      return;
    }
    setSelectedId((current) =>
      artifacts.some((item) => item.id === current) ? current : artifacts[0]!.id,
    );
  }, [artifacts]);

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (narrow) return;
    event.preventDefault();
    const onMove = (moveEvent: PointerEvent) => {
      const next = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, window.innerWidth - moveEvent.clientX));
      onWidthChange(next);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const download = (item: ArtifactItem) => {
    if (!item.path) {
      if (item.url && /^https?:\/\//i.test(item.url)) {
        window.open(item.url, '_blank', 'noopener,noreferrer');
      } else {
        showToast('该产物没有可下载的来源', 'info');
      }
      return;
    }
    const query = new URLSearchParams({ sessionId, path: item.path, name: item.title });
    const anchor = document.createElement('a');
    anchor.href = `/api/ext/ext-webchat/file?${query.toString()}`;
    anchor.download = item.title;
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  };

  if (!open) return null;

  const body = (
    <>
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-black/[0.07] px-3.5 py-3 dark:border-white/[0.08]">
        <div className="min-w-0">
          <p className="truncate text-[13px] font-semibold text-zinc-900 dark:text-zinc-50">产物抽屉</p>
          <p className="mt-0.5 text-[11.5px] text-zinc-400">
            {artifacts.length ? `${artifacts.length} 个产物 · 单栏预览` : '本轮暂无产物'}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="收起产物抽屉"
          className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-900 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
        >
          {narrow ? <X className="size-4" /> : <PanelRightClose className="size-4" />}
        </button>
      </header>

      {artifacts.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <FileText className="size-8 text-zinc-300 dark:text-zinc-600" />
          <p className="text-[12.5px] leading-relaxed text-zinc-500 dark:text-zinc-400">
            模型交稿后会在这里打开 Markdown、代码、图片或表格预览。
          </p>
        </div>
      ) : (
        <>
          <div className="shrink-0 overflow-x-auto border-b border-black/[0.06] px-2 py-2 dark:border-white/[0.06]">
            <div className="flex gap-1.5">
              {artifacts.map((item) => {
                const Icon = artifactIcon(item.kind);
                const selected = active?.id === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSelectedId(item.id)}
                    title={item.title}
                    className={cn(
                      'inline-flex max-w-[180px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2 py-1 text-[11.5px] transition-colors',
                      selected
                        ? 'border-teal-500/40 bg-teal-50 text-teal-800 dark:border-teal-400/30 dark:bg-teal-950/40 dark:text-teal-200'
                        : 'border-transparent text-zinc-500 hover:bg-black/[0.04] dark:text-zinc-400 dark:hover:bg-white/[0.05]',
                    )}
                  >
                    <Icon className="size-3 shrink-0" />
                    <span className="truncate">{item.title}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {active && (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex shrink-0 items-center justify-between gap-2 px-3.5 py-2">
                <div className="min-w-0">
                  <p className="truncate text-[12.5px] font-medium text-zinc-800 dark:text-zinc-100">{active.title}</p>
                  <p className="mt-0.5 flex items-center gap-1.5 text-[11px] text-zinc-400">
                    <span className="rounded bg-black/[0.05] px-1 font-mono dark:bg-white/[0.07]">
                      {active.kind}
                    </span>
                    {active.mime && <span className="truncate">{active.mime}</span>}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => download(active)}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-black/[0.08] bg-white px-2.5 py-1.5 text-[11.5px] font-medium text-zinc-700 hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-[#1a1d23] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
                >
                  <ArrowDownToLine className="size-3" />
                  安全下载
                </button>
              </div>
              <ArtifactPreview item={active} sessionId={sessionId} showToast={showToast} />
            </div>
          )}
        </>
      )}
    </>
  );

  if (narrow) {
    return (
      <div className="fixed inset-0 z-40 flex justify-end bg-black/35 backdrop-blur-sm" onClick={onClose}>
        <aside
          className="flex h-dvh w-[min(92vw,520px)] flex-col bg-[#fbfbfc] shadow-2xl dark:bg-[#101216]"
          onClick={(event) => event.stopPropagation()}
        >
          {body}
        </aside>
      </div>
    );
  }

  return (
    <aside
      className="relative flex min-h-0 shrink-0 flex-col overflow-hidden rounded-2xl border border-black/[0.07] bg-white dark:border-white/[0.08] dark:bg-[#101216]"
      style={{ width }}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        title="拖动调整产物抽屉宽度"
        onPointerDown={startResize}
        className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize touch-none hover:bg-teal-500/25"
      />
      {body}
    </aside>
  );
}

export const ARTIFACT_DRAWER_MIN_WIDTH = MIN_WIDTH;
export const ARTIFACT_DRAWER_MAX_WIDTH = MAX_WIDTH;
