import * as React from 'react';
import { ChevronDown, ChevronRight, RefreshCw, Search } from 'lucide-react';
import { Button, Input } from '../components/ui/coss';
import { api, cn, errorCopy } from '../lib/utils';

interface TraceStage {
  name: string;
  ms: number;
  note?: string;
  at?: number;
}

interface TraceRow {
  id: number;
  sessionId: string;
  ts: number;
  route?: string;
  totalMs: number;
  usage?: { modelUid?: string; promptTokens?: number; cachedTokens?: number; completionTokens?: number };
  stages: TraceStage[];
  mountedTools?: string[];
  contextSlots?: Record<string, string>;
}

interface TraceList {
  enableTrace: boolean;
  traces: TraceRow[];
}

interface TraceToggleResult {
  ok: boolean;
  enableTrace?: boolean;
  error?: string;
}

const API_ROOT = '/api/ext/ext-observability';
const traceTime = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function TraceView({ showToast }: { showToast: (text: string, type?: 'info' | 'error' | 'success') => void }) {
  const [result, setResult] = React.useState<TraceList>();
  const [query, setQuery] = React.useState('');
  const [request, setRequest] = React.useState({ query: '' });
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState('');
  const [expanded, setExpanded] = React.useState<number | null>(null);
  const [toggleBusy, setToggleBusy] = React.useState(false);

  React.useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    const params = new URLSearchParams({ limit: '50' });
    if (request.query) params.set('q', request.query);
    void api<TraceList>('GET', `${API_ROOT}/traces?${params}`)
      .then((data) => {
        if (active) setResult(data);
      })
      .catch((cause: unknown) => {
        if (active) setError(errorCopy('读取链路失败', '请刷新链路后重试', cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [request]);

  const enableTrace = result?.enableTrace ?? false;
  const toggleTrace = async () => {
    setToggleBusy(true);
    try {
      const data = await api<TraceToggleResult>('POST', `${API_ROOT}/trace-toggle`, { enabled: !enableTrace });
      if (!data.ok || typeof data.enableTrace !== 'boolean') throw new Error(data.error || '采样状态未更新');
      const { enableTrace: nextEnabled } = data;
      setResult((current) => current && { ...current, enableTrace: nextEnabled });
      setRequest((current) => ({ ...current }));
      showToast(data.enableTrace ? '已开启链路采样' : '已关闭链路采样', 'success');
    } catch (cause) {
      showToast(errorCopy('切换链路采样失败', '请刷新页面后重试', cause), 'error');
    } finally {
      setToggleBusy(false);
    }
  };

  const traces = result?.traces ?? [];
  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-[20px] font-semibold tracking-[-0.02em] text-[var(--coss-text)]">链路追踪</h1>
          <p className="text-[13px] text-[var(--coss-muted)]">查看每次采样的处理阶段与耗时</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {result && !error && (
            <span role="status" className={cn('rounded-full px-2.5 py-1 text-xs font-medium', enableTrace
              ? 'bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-300'
              : 'bg-[var(--coss-surface)] text-[var(--coss-muted)]')}>
              {enableTrace ? '采样中' : '采样已关闭'}
            </span>
          )}
          <Button type="button" variant={enableTrace ? 'outline' : 'brand'} className="min-h-10"
            disabled={!result || loading || !!error || toggleBusy} onClick={() => void toggleTrace()}>
            {enableTrace ? '关闭链路采样' : '开启链路采样'}
          </Button>
        </div>
      </div>
      <section aria-label="链路列表" className="rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] shadow-[var(--coss-shadow-xs)]">
        <form className="flex items-center gap-2 p-3 sm:p-4" onSubmit={(event) => { event.preventDefault(); setRequest({ query: query.trim() }); }}>
          <div className="relative min-w-0 flex-1 sm:max-w-sm">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-[var(--coss-muted)]" />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              aria-label="搜索链路"
              placeholder="搜索会话 / 模型 / 阶段"
              className="h-10 pl-9"
            />
          </div>
          <Button type="submit" variant="outline" className="h-10">搜索</Button>
          <Button type="button" variant="outline" size="icon" className="size-10" onClick={() => setRequest((current) => ({ ...current }))} aria-label="刷新链路" title="刷新链路">
            <RefreshCw className={cn('size-4', loading && 'motion-safe:animate-spin')} />
          </Button>
        </form>
        {error ? (
          <p role="alert" className="px-4 pb-4 text-[13px] text-red-700 dark:text-red-300">{error}</p>
        ) : loading ? (
          <p role="status" className="px-4 pb-4 text-[13px] text-[var(--coss-muted)]">正在读取链路…</p>
        ) : traces.length === 0 ? (
          <p className="px-4 pb-4 text-[13px] text-[var(--coss-muted)]">
            {request.query ? '没有匹配的链路。请更换关键词或清空后搜索。' : enableTrace ? '采样已开启。发起一次对话后即可查看阶段耗时。' : '采样已关闭。开启链路采样后可记录新样本。'}
          </p>
        ) : (
          <div className="divide-y divide-[var(--coss-border)] border-t border-[var(--coss-border)]">
            {traces.map((trace) => {
              const open = expanded === trace.id;
              const totalMs = trace.totalMs;
              return (
                <div key={trace.id}>
                  <button type="button" aria-expanded={open} onClick={() => setExpanded(open ? null : trace.id)} className="grid min-h-12 w-full cursor-pointer grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 px-3 py-2 text-left text-[13px] hover:bg-[var(--coss-surface-subtle)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--coss-ring)] sm:grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)_8.5rem_4rem] sm:gap-x-3 sm:px-4">
                    {open ? <ChevronDown aria-hidden="true" className="size-4 text-[var(--coss-muted)]" /> : <ChevronRight aria-hidden="true" className="size-4 text-[var(--coss-muted)]" />}
                    <span className="truncate font-medium text-[var(--coss-text)]" title={trace.sessionId}>{trace.sessionId || `记录 ${trace.id}`}</span>
                    <span className="col-start-2 row-start-2 truncate text-xs text-[var(--coss-muted)] sm:col-start-3 sm:row-start-1" title={trace.usage?.modelUid}>{trace.usage?.modelUid || '模型未记录'}</span>
                    <time className="col-start-2 row-start-3 text-xs tabular-nums text-[var(--coss-muted)] sm:col-start-4 sm:row-start-1" dateTime={new Date(trace.ts).toISOString()}>{traceTime.format(trace.ts)}</time>
                    <span className="col-start-3 row-start-1 text-right font-medium tabular-nums text-[var(--coss-text)] sm:col-start-5">{totalMs} ms</span>
                  </button>
                  {open && (
                    <div className="grid gap-3 border-t border-[var(--coss-border)] bg-[var(--coss-surface-subtle)]/70 px-4 py-3 text-[12px] md:grid-cols-[1.2fr_1fr]">
                      <div className="space-y-1.5">
                        <div className="text-[12px] font-medium text-[var(--coss-muted)]">阶段时间线</div>
                        {trace.stages.map((stage, index) => (
                          <div key={`${stage.name}-${index}`} className="flex items-center gap-2">
                            <span className="w-28 shrink-0 truncate font-mono text-[var(--coss-text)]">{stage.name}</span>
                            <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--coss-surface)]">
                              <div className="h-full rounded-full bg-[var(--coss-brand)]" style={{ width: `${Math.max(2, (stage.ms / Math.max(1, totalMs)) * 100)}%` }} />
                            </div>
                            <span className="w-12 shrink-0 text-right font-mono text-[var(--coss-muted)]">{stage.ms}ms</span>
                          </div>
                        ))}
                      </div>
                      <div className="space-y-1 text-[12px] text-[var(--coss-muted)]">
                        <div>类型：<span className="text-[var(--coss-text)]">{trace.route ?? 'chat'}</span></div>
                        <div>总用量：<span className="font-mono text-[var(--coss-text)]">{((trace.usage?.promptTokens ?? 0) + (trace.usage?.completionTokens ?? 0)).toLocaleString()}</span> tok</div>
                        <div>缓存：<span className="font-mono text-[var(--coss-text)]">{(trace.usage?.cachedTokens ?? 0).toLocaleString()}</span> / 输入 {(trace.usage?.promptTokens ?? 0).toLocaleString()}</div>
                        <div>工具：<span className="text-[var(--coss-text)]">{(trace.mountedTools ?? []).join('、') || '—'}</span></div>
                        {trace.contextSlots && Object.keys(trace.contextSlots).length > 0 && (
                          <div className="max-h-28 space-y-0.5 overflow-y-auto rounded-lg border border-[var(--coss-border)] bg-[var(--coss-surface)] p-2">
                            {Object.entries(trace.contextSlots).map(([slot, value]) => (
                              <div key={slot}><span className="font-mono text-[var(--coss-muted)]">{slot}:</span> {String(value).slice(0, 160)}</div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
