import { Lock } from 'lucide-react';
import { Card, CardContent } from '../../components/ui/coss';

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function numeric(value: unknown, fallback: number, min = 0): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? Math.max(min, parsed) : fallback;
}

export function BootStateVisualViewer({ data }: { data: Record<string, unknown> }): React.JSX.Element {
  const safeMode = Boolean(data.safeMode);
  const crashCount = Math.floor(numeric(data.crashCount, 0));
  const justUpdated = Boolean(data.justUpdated);
  const backoffMs = Math.floor(numeric(data.backoffMs, 0));
  const rolledBack = isPlainObj(data.rolledBack)
    && (typeof data.rolledBack.at === 'string' || typeof data.rolledBack.reason === 'string')
    ? {
        at: typeof data.rolledBack.at === 'string' ? data.rolledBack.at : '',
        reason: typeof data.rolledBack.reason === 'string' ? data.rolledBack.reason : '',
      }
    : null;
  const cards = [
    { label: '运行模式', value: safeMode ? '安全模式' : '正常模式', detail: safeMode ? '已跳过业务插件，仅核心底座运行。' : '核心底座与业务插件均正常运行。' },
    { label: '连续崩溃', value: `${crashCount} / 3`, detail: '连续 15 秒内崩溃 3 次会触发回滚或安全模式。' },
    { label: '热更新观察', value: justUpdated ? '刚完成更新' : '稳定运行', detail: justUpdated ? '正在健康观察期内。' : '已通过启动存活检验。' },
    { label: '退避等待', value: backoffMs > 0 ? `${Math.round(backoffMs / 1000)} 秒` : '无退避', detail: '安全模式下按指数退避重启，避免刷爆日志。' },
  ];

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 rounded-xl border border-zinc-200/80 bg-zinc-50/70 px-3.5 py-2.5 text-[13px] text-zinc-600 dark:border-zinc-800 dark:bg-zinc-950/50 dark:text-zinc-400">
        <Lock className="size-3.5 shrink-0 text-zinc-400" />
        <span>该状态由外层守护进程 <code className="font-mono">boot.mjs</code> 独占维护，只读。</span>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {cards.map((card) => (
          <Card key={card.label}>
            <CardContent className="space-y-1.5 px-4 py-4">
              <div className="text-[12px] font-medium text-zinc-500">{card.label}</div>
              <div className="text-lg font-semibold tracking-tight">{card.value}</div>
              <p className="text-[12px] text-zinc-500 dark:text-zinc-400">{card.detail}</p>
            </CardContent>
          </Card>
        ))}
      </div>
      <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/60 px-3.5 py-3 text-[13px] dark:border-zinc-800 dark:bg-zinc-950/40">
        <div className="mb-1 font-medium text-zinc-700 dark:text-zinc-300">上次自动回滚</div>
        {rolledBack ? (
          <p className="break-all font-mono text-[12px] text-amber-700 dark:text-amber-300">
            {rolledBack.at || '时间未知'} · {rolledBack.reason || '未提供原因'}
          </p>
        ) : (
          <p className="text-zinc-500">暂无自动回滚记录。</p>
        )}
      </div>
    </div>
  );
}
