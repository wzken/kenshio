import * as React from 'react';
import { Activity, ArrowDown, ArrowRight, Check, Copy, Download, RefreshCw, Search, Terminal, Trash2 } from 'lucide-react';
import { Badge, Button, Input, Switch } from '../components/ui/coss';
import { api, authHeaders, cn, formatTimeShort } from '../lib/utils';
import type { LogEntry } from '../types';

type LogLevelFilter = 'all' | 'info' | 'warn' | 'error' | 'trace';

interface ParsedTraceStage {
  name: string;
  ms: number;
  note?: string;
}

interface ParsedTraceLog {
  sessionId: string;
  stages: ParsedTraceStage[];
  totalMs: number;
}

function parseTraceMessage(message: string): ParsedTraceLog | null {
  const match = message.match(/^\[trace\]\s+([^|]+?)\s*\|\s*(.+)$/);
  if (!match) return null;
  const sessionId = match[1].trim();
  const stagesRaw = match[2]
    .split(/\s*(?:->|→)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  const stages: ParsedTraceStage[] = [];
  let totalMs = 0;
  for (const seg of stagesRaw) {
    const m = seg.match(/^([^:]+):(\d+(?:\.\d+)?)ms(?:\((.+)\))?$/);
    if (m) {
      const ms = Number(m[2]);
      totalMs += Number.isFinite(ms) ? ms : 0;
      stages.push({ name: m[1].trim(), ms, note: m[3]?.trim() });
    } else {
      stages.push({ name: seg, ms: 0 });
    }
  }
  return { sessionId, stages, totalMs };
}

function stageLatencyClass(ms: number): string {
  if (ms >= 2000) return 'border-red-800/80 bg-red-950/70 text-red-300';
  if (ms >= 500) return 'border-amber-800/80 bg-amber-950/70 text-amber-300';
  if (ms >= 50) return 'border-sky-800/80 bg-sky-950/70 text-sky-300';
  return 'border-emerald-800/80 bg-emerald-950/70 text-emerald-300';
}

function logSignature(l: LogEntry): string {
  return `${l.ts}|${l.level}|${l.message}`;
}

export function LogsView({
  logs,
  onClearLogs,
  showToast,
  initialLevelFilter = 'all',
}: {
  logs: LogEntry[];
  onClearLogs: () => Promise<void>;
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
  initialLevelFilter?: LogLevelFilter;
}) {
  const [historyLogs, setHistoryLogs] = React.useState<LogEntry[]>([]);
  const [loadingHistory, setLoadingHistory] = React.useState(false);
  const [levelFilter, setLevelFilter] = React.useState<LogLevelFilter>(initialLevelFilter);
  const [keyword, setKeyword] = React.useState('');
  const [autoScroll, setAutoScroll] = React.useState(true);
  const [unseenCount, setUnseenCount] = React.useState(0);
  const [clearing, setClearing] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const [copiedLine, setCopiedLine] = React.useState<number | null>(null);
  const terminalRef = React.useRef<HTMLDivElement | null>(null);
  const prevLenRef = React.useRef(0);

  const fetchHistoryLogs = React.useCallback(async () => {
    setLoadingHistory(true);
    try {
      const res = await api<{ logs?: LogEntry[] }>('GET', '/api/logs');
      setHistoryLogs(Array.isArray(res?.logs) ? res.logs : []);
    } catch {
      // Fallback gracefully to SSE stream logs from parent
    } finally {
      setLoadingHistory(false);
    }
  }, []);

  React.useEffect(() => {
    void fetchHistoryLogs();
  }, [fetchHistoryLogs]);

  // Merge historical buffer + parent SSE realtime logs without duplicates
  const combinedLogs = React.useMemo(() => {
    const seen = new Set<string>();
    const out: LogEntry[] = [];
    for (const entry of [...historyLogs, ...logs]) {
      if (!entry || typeof entry.message !== 'string') continue;
      const sig = logSignature(entry);
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push(entry);
    }
    return out;
  }, [historyLogs, logs]);

  const counts = React.useMemo(() => {
    let info = 0;
    let warn = 0;
    let error = 0;
    let trace = 0;
    for (const l of combinedLogs) {
      const lv = String(l.level || '').toLowerCase();
      if (lv === 'error') error++;
      else if (lv === 'warn') warn++;
      else info++;
      if (l.message.includes('[trace]')) trace++;
    }
    return { all: combinedLogs.length, info, warn, error, trace };
  }, [combinedLogs]);

  const filteredLogs = React.useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return combinedLogs.filter((l) => {
      const lv = String(l.level || 'info').toLowerCase();
      if (levelFilter === 'trace' && !l.message.includes('[trace]')) return false;
      if (levelFilter === 'info' && lv !== 'info') return false;
      if (levelFilter === 'warn' && lv !== 'warn') return false;
      if (levelFilter === 'error' && lv !== 'error') return false;
      if (!q) return true;
      return (
        l.message.toLowerCase().includes(q) ||
        lv.includes(q) ||
        (l.ts || '').toLowerCase().includes(q)
      );
    });
  }, [combinedLogs, levelFilter, keyword]);

  // Auto-scroll terminal to bottom on new logs, or accumulate unseen count when user scrolled up
  React.useEffect(() => {
    const delta = filteredLogs.length - prevLenRef.current;
    prevLenRef.current = filteredLogs.length;
    if (autoScroll) {
      setUnseenCount(0);
      const el = terminalRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    } else if (delta > 0) {
      setUnseenCount((prev) => prev + delta);
    }
  }, [filteredLogs.length, autoScroll]);

  const copySingleLine = async (entry: LogEntry, idx: number) => {
    try {
      await navigator.clipboard.writeText(`${entry.ts} [${String(entry.level || 'info').toUpperCase()}] ${entry.message}`);
      setCopiedLine(idx);
      window.setTimeout(() => setCopiedLine((cur) => (cur === idx ? null : cur)), 1400);
    } catch {
      showToast('复制单行日志失败，请允许浏览器剪贴板权限后重试', 'error');
    }
  };

  const [exportingLogs, setExportingLogs] = React.useState(false);

  const handleExportLogs = async () => {
    setExportingLogs(true);
    try {
      const res = await fetch('/api/logs/export?days=7', {
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const disposition = res.headers.get('content-disposition') ?? '';
      const match = /filename="?([^";]+)"?/i.exec(disposition);
      const filename = match?.[1] || `kenshio-logs-${new Date().toISOString().slice(0, 10)}.zip`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
      showToast('已导出近 7 天脱敏日志与诊断包', 'success');
    } catch {
      showToast('导出日志诊断包失败，请确认登录状态后重试', 'error');
    } finally {
      setExportingLogs(false);
    }
  };

  const handleCopyLogs = async () => {
    if (filteredLogs.length === 0) {
      showToast('当前视图没有可复制的日志', 'info');
      return;
    }
    const text = filteredLogs
      .map((l) => `${l.ts} [${String(l.level || 'info').toUpperCase()}] ${l.message}`)
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      showToast(`已复制 ${filteredLogs.length} 条日志`, 'success');
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      showToast('复制日志失败，请允许浏览器剪贴板权限后重试，或手动选中复制', 'error');
    }
  };

  const scrollToBottom = () => {
    const el = terminalRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    setAutoScroll(true);
    setUnseenCount(0);
  };

  const handleTerminalScroll = () => {
    const el = terminalRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distance <= 28;
    setAutoScroll(atBottom);
    if (atBottom) setUnseenCount(0);
  };

  const handleClear = async () => {
    setClearing(true);
    try {
      setHistoryLogs([]);
      await onClearLogs();
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="flex flex-col gap-4 min-h-[calc(100vh-8rem)]">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <h1 className="text-[19px] font-semibold tracking-[-0.02em] text-zinc-950 dark:text-zinc-50">
              实时日志
            </h1>
            <Badge variant="success" size="xs" className="gap-1">
              <span className="size-1.5 rounded-full bg-emerald-500 animate-pulse" />
              实时推送
            </Badge>
          </div>
          <p className="mt-1 text-[13px] text-zinc-500 dark:text-zinc-400">
            系统运行日志与链路阶段耗时
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="xs"
            loading={loadingHistory}
            onClick={() => void fetchHistoryLogs()}
          >
            <RefreshCw className="size-3.5" />
            同步历史
          </Button>
          <Button variant="outline" size="xs" onClick={() => void handleCopyLogs()}>
            {copied ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
            复制当前日志
          </Button>
          <Button
            variant="outline"
            size="xs"
            loading={exportingLogs}
            onClick={() => void handleExportLogs()}
          >
            <Download className="size-3.5" />
            导出诊断包
          </Button>
          <Button
            variant="outline"
            size="xs"
            loading={clearing}
            onClick={() => void handleClear()}
            className="text-red-600 hover:text-red-700 dark:text-red-400"
          >
            <Trash2 className="size-3.5" />
            清空日志
          </Button>
        </div>
      </div>

      {/* Filter & Search Bar */}
      <div className="flex flex-col gap-3 border-y border-black/[0.07] py-3 lg:flex-row lg:items-center lg:justify-between dark:border-white/[0.07]">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: 'all', label: '全部', count: counts.all },
                { id: 'info', label: '提示', count: counts.info },
                { id: 'warn', label: '警告', count: counts.warn },
                { id: 'error', label: '错误', count: counts.error },
                { id: 'trace', label: '链路', count: counts.trace },
              ] as const
            ).map((pill) => {
              const active = levelFilter === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => setLevelFilter(pill.id)}
                  className={cn(
                    'inline-flex cursor-pointer items-center gap-1.5 text-[12.5px] transition-colors',
                    active
                      ? 'font-medium text-zinc-950 dark:text-zinc-50'
                      : 'text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100',
                  )}
                >
                  {pill.id === 'trace' && <Activity className="size-3" />}
                  <span>{pill.label}</span>
                  <span className={cn('font-mono text-[12px]', active ? 'opacity-80' : 'text-zinc-400')}>
                    {pill.count}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="relative flex-1 sm:w-60">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
              <Input
                inputSize="sm"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="按关键词或会话筛选"
                className="pl-8 font-mono"
              />
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <span className="text-[13px] text-zinc-500">自动滚动</span>
              <Switch size="sm" checked={autoScroll} onCheckedChange={setAutoScroll} />
            </div>
          </div>
      </div>

      {/* Dark High-Contrast Terminal Panel — 自然贴合视口高度 */}
      <div className="relative flex-1 flex flex-col h-[calc(100vh-17.5rem)] min-h-[440px] rounded-2xl border border-zinc-800/90 bg-[#070b14] text-zinc-200 shadow-sm overflow-hidden">
        <div className="flex items-center justify-between border-b border-zinc-800/90 bg-zinc-900/70 px-4 py-2 text-[12px] text-zinc-400 font-mono">
          <span className="flex items-center gap-2">
            <Terminal className="size-3.5 text-zinc-500" />
            <span>kenshio-runtime.log</span>
          </span>
          <span>
            显示 {filteredLogs.length} / 共 {combinedLogs.length} 条
          </span>
        </div>

        <div
          ref={terminalRef}
          onScroll={handleTerminalScroll}
          className="flex-1 overflow-y-auto p-4 font-mono text-[13px] space-y-1.5"
        >
          {filteredLogs.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center py-16 text-zinc-500 gap-2">
              <Terminal className="size-6 opacity-50" />
              <span>
                {combinedLogs.length === 0
                  ? '还没有日志：先在聊天里发一条消息或触发一次操作，日志会实时出现在这里'
                  : '当前筛选条件下暂无匹配日志'}
              </span>
            </div>
          ) : (
            filteredLogs.map((l, idx) => {
              const lv = String(l.level || 'info').toLowerCase();
              const parsedTrace = l.message.includes('[trace]') ? parseTraceMessage(l.message) : null;

              if (parsedTrace) {
                return (
                  <div
                    key={`${l.ts}-${idx}`}
                    className="space-y-1.5 rounded-lg bg-white/[0.03] px-3 py-2"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-zinc-500 shrink-0">{formatTimeShort(l.ts)}</span>
                      <span className="rounded bg-[var(--coss-brand-soft)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--coss-brand-fg)]">
                        链路
                      </span>
                      <span className="text-zinc-300 font-semibold truncate">
                        {parsedTrace.sessionId}
                      </span>
                      <span className="ml-auto rounded bg-zinc-900 px-1.5 py-0.5 text-[12px] text-zinc-400">
                        总耗时 {parsedTrace.totalMs}ms
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {parsedTrace.stages.map((st, sIdx) => (
                        <React.Fragment key={`${st.name}-${sIdx}`}>
                          <span
                            title={st.note ? `${st.name}: ${st.ms}ms (${st.note})` : `${st.name}: ${st.ms}ms`}
                            className={cn(
                              'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[12px]',
                              stageLatencyClass(st.ms),
                            )}
                          >
                            <span className="font-semibold">{st.name}</span>
                            <span className="opacity-85">{st.ms}ms</span>
                            {st.note && (
                              <span className="opacity-70 text-[12px] max-w-36 truncate">
                                ({st.note})
                              </span>
                            )}
                          </span>
                          {sIdx < parsedTrace.stages.length - 1 && (
                            <ArrowRight className="size-3 text-zinc-600 shrink-0" />
                          )}
                        </React.Fragment>
                      ))}
                    </div>
                  </div>
                );
              }

              return (
                <div
                  key={`${l.ts}-${idx}`}
                  className={cn(
                    'group flex items-start gap-2 rounded-md px-2 py-0.5 hover:bg-zinc-900/90 transition-colors',
                    lv === 'error' && 'bg-red-950/35',
                    lv === 'warn' && 'bg-amber-950/25',
                  )}
                >
                  <span className="text-zinc-500 shrink-0 select-none">
                    {formatTimeShort(l.ts)}
                  </span>
                  <span
                    className={cn(
                      'shrink-0 w-12 text-center rounded px-1 py-0.5 text-[12px] font-semibold uppercase select-none',
                      lv === 'error'
                        ? 'bg-red-500/20 text-red-300'
                        : lv === 'warn'
                          ? 'bg-amber-500/20 text-amber-300'
                          : 'bg-teal-500/15 text-teal-300',
                    )}
                  >
                    {lv === 'info' ? '提示' : lv === 'warn' ? '警告' : lv === 'error' ? '错误' : lv}
                  </span>
                  <span
                    className={cn(
                      'min-w-0 flex-1 break-all leading-relaxed',
                      lv === 'error'
                        ? 'text-red-200'
                        : lv === 'warn'
                          ? 'text-amber-200'
                          : 'text-zinc-200',
                    )}
                  >
                    {l.message}
                  </span>
                  <button
                    type="button"
                    title="复制此行日志"
                    onClick={() => void copySingleLine(l, idx)}
                    className="shrink-0 rounded p-0.5 text-zinc-500 opacity-0 transition-opacity hover:bg-zinc-800 hover:text-zinc-200 group-hover:opacity-100"
                  >
                    {copiedLine === idx ? <Check className="size-3 text-teal-400" /> : <Copy className="size-3" />}
                  </button>
                </div>
              );
            })
          )}
        </div>

        {!autoScroll && (
          <button
            type="button"
            onClick={scrollToBottom}
            data-action="logs-back-to-bottom"
            className="absolute bottom-4 right-4 z-10 inline-flex items-center gap-1.5 rounded-full border border-teal-500/40 bg-slate-900/95 px-3.5 py-1.5 text-[12px] font-medium text-teal-200 shadow-lg backdrop-blur transition-colors hover:bg-teal-600 hover:text-white"
          >
            <ArrowDown className="size-3.5" />
            {unseenCount > 0 ? `有 ${unseenCount} 条新日志 · 回到底部` : '回到底部'}
          </button>
        )}
      </div>
    </div>
  );
}
