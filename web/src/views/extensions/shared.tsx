import * as React from 'react';
import { AlertTriangle, Loader2, RefreshCw } from 'lucide-react';
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/coss';
import { cn } from '../../lib/utils';

export interface ExtPageHeaderProps {
  icon: React.ReactNode;
  title: string;
  description: React.ReactNode;
  actions?: React.ReactNode;
}

export function ExtPageHeader({ icon, title, description, actions }: ExtPageHeaderProps) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex min-w-0 items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-black/[0.07] bg-white text-[18px] shadow-2xs dark:border-white/[0.09] dark:bg-white/[0.05]">
          {icon}
        </span>
        <div className="min-w-0 space-y-1">
          <h1 className="text-[19px] font-semibold tracking-tight text-zinc-950 dark:text-zinc-50">{title}</h1>
          <p className="max-w-3xl text-[13px] leading-relaxed text-zinc-500 dark:text-zinc-400">{description}</p>
        </div>
      </div>
      {actions && <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

export function ExtSection({
  title,
  description,
  actions,
  children,
  className,
}: {
  title?: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Card className={className}>
      {(title || description || actions) && (
        <CardHeader className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1 space-y-1">
            {title && <CardTitle>{title}</CardTitle>}
            {description && <CardDescription>{description}</CardDescription>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0">{actions}</div>}
        </CardHeader>
      )}
      <CardContent className="space-y-3 px-5 pb-5">{children}</CardContent>
    </Card>
  );
}

export function ExtKpi({
  label,
  value,
  detail,
  tone = 'default',
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  detail?: React.ReactNode;
  tone?: 'default' | 'success' | 'warning' | 'info' | 'danger';
}) {
  const toneClass = {
    default: 'text-zinc-900 dark:text-zinc-50',
    success: 'text-emerald-600 dark:text-emerald-400',
    warning: 'text-amber-600 dark:text-amber-400',
    info: 'text-sky-600 dark:text-sky-400',
    danger: 'text-red-600 dark:text-red-400',
  }[tone];
  return (
    <div className="rounded-2xl border border-black/[0.07] bg-white px-4 py-3.5 shadow-2xs dark:border-white/[0.08] dark:bg-[#14161a]">
      <div className="text-[12px] font-medium text-zinc-500 dark:text-zinc-400">{label}</div>
      <div className={cn('mt-1.5 text-2xl font-semibold tabular-nums tracking-tight', toneClass)}>{value}</div>
      {detail && <div className="mt-1 text-[12px] text-zinc-500 dark:text-zinc-400">{detail}</div>}
    </div>
  );
}

export function ExtError({
  message,
  onRetry,
}: {
  message: string;
  onRetry?: () => void;
}) {
  if (!message) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-amber-200/80 bg-amber-50/80 px-3.5 py-2.5 text-[13px] text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/35 dark:text-amber-200">
      <AlertTriangle className="size-4 shrink-0" />
      <span className="min-w-0 flex-1">{message}</span>
      {onRetry && (
        <Button variant="outline" size="xs" onClick={onRetry}>
          <RefreshCw className="size-3.5" />
          重试
        </Button>
      )}
    </div>
  );
}

export function ExtLoading({ label = '加载中…' }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 rounded-xl border border-dashed border-black/[0.08] px-4 py-10 text-[13px] text-zinc-500 dark:border-white/[0.1] dark:text-zinc-400">
      <Loader2 className="size-4 animate-spin" />
      {label}
    </div>
  );
}

export function fmtTime(value: unknown, withSeconds = false): string {
  if (value === undefined || value === null || value === '') return '—';
  const date = typeof value === 'number' || typeof value === 'string' ? new Date(value) : new Date(NaN);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' as const } : {}),
    hour12: false,
  });
}

export function fieldText(row: Record<string, unknown>, key: string, fallback = '—'): string {
  const value = row[key];
  if (value === undefined || value === null || value === '') return fallback;
  return String(value);
}
