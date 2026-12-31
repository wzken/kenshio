export const ranges = { '1h': '1 小时', '24h': '1 天', '3d': '3 天', '7d': '1 周', '30d': '30 天' } as const;
export type Range = keyof typeof ranges;

export interface UsagePoint {
  calls: number;
  promptTokens: number;
  cachedTokens: number;
  totalTokens: number;
  attempts: number;
  failures: number;
}

export interface UsageRow extends UsagePoint {
  completionTokens: number;
  failureRate: number | null;
  avgAttemptLatencyMs: number | null;
  avgAttemptTtftMs: number | null;
  timedAttempts: number;
  firstSamples: number;
  ttftCalls: number;
  avgTtftMs: number;
  botId?: string | null;
  modelUid?: string;
  sessionId?: string;
}

export interface Summary extends UsageRow {
  range: Range;
  retentionDays: number;
  totalRequests: number;
  interceptedRequests: number;
  zeroTokenRate: number;
  trend: (UsagePoint & { start: number })[];
  byBot: UsageRow[];
  byModel: UsageRow[];
  bySession: UsageRow[];
}

export interface Messages {
  range: Range;
  platforms: { platform: string; count: number }[];
  trend: { start: number; count: number }[];
}

export const panel = 'min-w-0 rounded-[22px] border border-[var(--coss-border)] bg-[var(--coss-surface)] shadow-[var(--coss-shadow-xs)] dark:border-t-white/15 dark:bg-gradient-to-b dark:from-white/[0.035] dark:to-transparent';
export const muted = 'text-xs text-[var(--coss-muted)]';
export const pair = 'grid gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]';
export const count = (value: number) => value.toLocaleString('zh-CN');
export const time = (value: number | null) => value == null ? '—' : `${count(value)} ms`;
export const pct = (value: number | null) => value == null ? '—' : value > 0 && value < 0.001 ? '<0.1%' : `${(value * 100).toFixed(1)}%`;
export const hitRate = (row: Pick<UsagePoint, 'promptTokens' | 'cachedTokens'>) => row.promptTokens > 0 ? row.cachedTokens / row.promptTokens : null;
export const label = (row: UsageRow) => row.modelUid ?? row.sessionId ?? row.botId ?? '未归属';
