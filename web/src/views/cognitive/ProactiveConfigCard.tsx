import * as React from 'react';
import {
  saveProactive,
  type StudioProactive,
  type StudioProactiveConfig,
  type StudioScope,
} from '../../lib/studio-api';
import { formatRelativeTime, formatScopeKey } from '../../lib/humanize';
import { friendlyError } from '../../lib/ui-errors';
import { useToast, InlineToast } from '../../lib/use-toast';
import { Switch } from '../../components/ui/coss';

const MOTIVATIONS = [
  { key: 'follow_up', label: '未竟话题跟进', desc: '到点后自然延续上次没聊完的话题' },
  { key: 'chime_in', label: '有问必答接话', desc: '群里有人提问且一直没人接时补位回答' },
  { key: 'initiate', label: '冷场主动破冰', desc: '群聊冷场较久时主动开口暖场' },
] as const;

const TIMEZONES = [
  { id: 'Asia/Shanghai', label: '中国标准时间（北京 / 上海）' },
  { id: 'UTC', label: '世界协调时（UTC）' },
  { id: 'Asia/Tokyo', label: '日本标准时间（东京）' },
  { id: 'Asia/Singapore', label: '新加坡时间' },
  { id: 'Europe/London', label: '英国时间（伦敦）' },
  { id: 'America/New_York', label: '美国东部时间（纽约）' },
  { id: 'system', label: '跟随本机系统时区' },
] as const;

const DEFAULT_TIMEZONE = 'Asia/Shanghai';

function systemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || DEFAULT_TIMEZONE;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

function resolveTimeZone(value: string): string {
  return value === 'system' ? systemTimeZone() : value;
}

type MotivationKey = (typeof MOTIVATIONS)[number]['key'];

function num(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}
function padHour(value: string, fallback: number): number {
  const match = /^(\d{1,2})(?::00)?$/.exec(String(value ?? '').trim());
  const hour = match ? Number(match[1]) : fallback;
  return Math.max(0, Math.min(23, Number.isFinite(hour) ? hour : fallback));
}
function hhmm(hour: number): string { return `${String(hour).padStart(2, '0')}:00`; }

function defaults(scopeKey: string): StudioProactiveConfig {
  return {
    enabled: false,
    allowedScopes: scopeKey ? [scopeKey] : [],
    quietHours: { start: '23:00', end: '08:00' },
    timezone: DEFAULT_TIMEZONE,
    hourlyQuota: 3,
    dailyQuota: 12,
    cooldownMinutes: 30,
    minSilenceMinutes: 20,
    maxUnanswered: 3,
    minValueScore: 0.35,
    mode: 'local',
    motivations: { follow_up: true, chime_in: true, initiate: true },
  };
}

function normalize(input: StudioProactiveConfig | null, scopeKey: string): StudioProactiveConfig {
  const base = defaults(scopeKey);
  const config = input ?? {};
  return {
    ...base,
    ...config,
    allowedScopes: Array.isArray(config.allowedScopes) ? [...config.allowedScopes] : base.allowedScopes,
    quietHours: config.quietHours ?? base.quietHours,
    motivations: { ...base.motivations, ...(config.motivations ?? {}) },
    followUp: config.followUp ?? {},
  };
}

export function ProactiveConfigCard({
  scopeKey,
  scopes,
  proactive,
  onSaved,
}: {
  scopeKey: string;
  scopes: readonly StudioScope[];
  proactive: StudioProactive | null;
  onSaved: () => void;
}): React.JSX.Element {
  const [config, setConfig] = React.useState<StudioProactiveConfig>(() => normalize(proactive?.config ?? null, scopeKey));
  const [saving, setSaving] = React.useState(false);
  const { toast, showToast } = useToast();

  React.useEffect(() => {
    setConfig(normalize(proactive?.config ?? null, scopeKey));
  }, [proactive, scopeKey]);

  const telemetry = proactive?.telemetry;
  const start = padHour(config.quietHours?.start ?? '23:00', 23);
  const end = padHour(config.quietHours?.end ?? '08:00', 8);
  const quietWrap = start > end;
  const quietSegments = quietWrap
    ? [{ left: start / 24 * 100, width: (24 - start) / 24 * 100 }, { left: 0, width: end / 24 * 100 }]
    : [{ left: start / 24 * 100, width: Math.max(0, end - start) / 24 * 100 }];
  const known = React.useMemo(() => {
    const map = new Map<string, number>();
    for (const item of scopes) map.set(item.scopeKey, item.atoms);
    for (const item of config.allowedScopes ?? []) if (!map.has(item)) map.set(item, 0);
    return [...map.entries()];
  }, [scopes, config.allowedScopes]);
  const timezoneValue = config.timezone ?? DEFAULT_TIMEZONE;
  const timezoneOptions = React.useMemo(
    () => (TIMEZONES.some((item) => item.id === timezoneValue)
      ? TIMEZONES
      : [...TIMEZONES, { id: timezoneValue, label: `${timezoneValue}（自定义）` }]),
    [timezoneValue],
  );

  const update = <K extends keyof StudioProactiveConfig>(key: K, value: StudioProactiveConfig[K]): void => {
    setConfig((current) => ({ ...current, [key]: value }));
  };
  const toggleScope = (value: string): void => {
    const current = new Set(config.allowedScopes ?? []);
    if (current.has(value)) current.delete(value); else current.add(value);
    update('allowedScopes', [...current]);
  };
  const toggleMotivation = (key: MotivationKey): void => {
    const current = { ...(config.motivations ?? {}) };
    current[key] = current[key] === false;
    update('motivations', current);
  };

  const save = async (): Promise<void> => {
    if (!scopeKey) { showToast('请先选择对话空间后再保存。', 'error'); return; }
    setSaving(true);
    try {
      const quietHours = { start: hhmm(start), end: hhmm(end) };
      const next: StudioProactiveConfig = {
        ...config,
        quietHours,
        timezone: resolveTimeZone(timezoneValue),
        hourlyQuota: Math.max(0, Math.floor(num(config.hourlyQuota, 3))),
        dailyQuota: Math.max(0, Math.floor(num(config.dailyQuota, 12))),
        cooldownMinutes: Math.max(0, Math.floor(num(config.cooldownMinutes, 30))),
        minSilenceMinutes: Math.max(0, Math.floor(num(config.minSilenceMinutes, 20))),
        maxUnanswered: Math.max(0, Math.floor(num(config.maxUnanswered, 3))),
        minValueScore: Math.max(0, Math.min(1, num(config.minValueScore, 0.35))),
      };
      await saveProactive(scopeKey, next);
      setConfig(next);
      showToast('主动互动设置已保存，下一轮调度生效。', 'success');
      onSaved();
    } catch (err) {
      showToast(`${friendlyError(err)} 请检查对话空间、安静时段与配额后重试。`, 'error');
    } finally {
      setSaving(false);
    }
  };

  const quotaUsed = telemetry?.sentLast24h ?? 0;
  const quotaMax = Math.max(1, telemetry?.dailyQuota ?? config.dailyQuota ?? 12);
  const quotaPct = Math.min(100, (quotaUsed / quotaMax) * 100);
  const nextIn = telemetry?.nextAllowedAt ? Math.max(0, telemetry.nextAllowedAt - Date.now()) : 0;

  return (
    <section className="border-t border-black/[0.07] pt-4 dark:border-white/[0.07]" data-testid="proactive-config-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">主动互动策略</h3>
          <p className="mt-0.5 text-[12px] text-zinc-500">设置允许主动搭话的对话空间、免打扰时段与频控配额</p>
        </div>
        <label className="inline-flex items-center gap-2 text-[13px] font-medium text-zinc-700 dark:text-zinc-300">
          <span>总开关</span>
          <Switch checked={config.enabled === true} onCheckedChange={(checked) => update('enabled', checked)} />
        </label>
      </div>

      {telemetry && (
        <div className="mt-3 grid gap-2 rounded-xl border border-zinc-200/80 bg-zinc-50/80 p-3 text-[12px] dark:border-zinc-800 dark:bg-zinc-900/50 sm:grid-cols-2">
          <div>互动意愿系数 <b className="font-mono text-teal-600 dark:text-teal-300">{telemetry.valueMultiplier.toFixed(2)}</b></div>
          <div>连续未回应 <b>{telemetry.unansweredCount}</b> · 熔断 {config.maxUnanswered ?? 3}</div>
          <div className="sm:col-span-2">
            <div className="mb-1 flex justify-between text-zinc-500">
              <span>今日已主动发送 {quotaUsed}/{quotaMax}</span>
              <span>{quotaPct >= 100 ? '今日配额已满' : nextIn > 0 ? `约 ${Math.ceil(nextIn / 60_000)} 分钟后可再触发` : '当前可触发'}</span>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
              <div className={`h-full rounded-full ${quotaPct >= 100 ? 'bg-rose-500' : 'bg-teal-500'}`} style={{ width: `${quotaPct}%` }} />
            </div>
          </div>
          <div>最近真人发言 <b>{formatRelativeTime(telemetry.lastHumanAt)}</b></div>
          <div>最近机器人发言 <b>{formatRelativeTime(telemetry.lastBotAt)}</b></div>
        </div>
      )}

      <div className="mt-4 space-y-4">
        <div>
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-zinc-700 dark:text-zinc-300">允许主动搭话的对话空间</span>
            <span className="text-[12px] text-zinc-400">未勾选任何空间时不会主动发消息</span>
          </div>
          {(config.allowedScopes ?? []).length === 0 && (
            <p className="rounded-xl border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[12px] text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300">
              当前白名单为空，主动互动不会实际发送，请至少勾选一个对话空间。
            </p>
          )}
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {known.length === 0 ? (
              <span className="text-[12px] text-zinc-400">暂无已知对话空间</span>
            ) : (
              known.map(([key, atoms]) => {
                const active = (config.allowedScopes ?? []).includes(key);
                const readable = formatScopeKey(key);
                return (
                  <button
                    key={key}
                    type="button"
                    title={key}
                    className={`rounded-full px-2.5 py-1 text-[12px] font-medium transition-colors ${
                      active
                        ? 'bg-teal-600 text-white shadow-sm'
                        : 'border border-zinc-200 text-zinc-600 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-900'
                    }`}
                    onClick={() => toggleScope(key)}
                  >
                    {readable.label}{atoms ? ` · ${atoms} 条` : ''}
                  </button>
                );
              })
            )}
          </div>
        </div>

        <div>
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-zinc-700 dark:text-zinc-300">免打扰时区</span>
            <span className="font-mono text-[12px] text-zinc-400">{timezoneValue === 'system' ? `保存时写入 ${systemTimeZone()}` : timezoneValue}</span>
          </div>
          <select
            className="w-full rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-[13px] dark:border-zinc-700 dark:bg-zinc-900"
            value={timezoneValue}
            onChange={(event) => update('timezone', event.target.value)}
          >
            {timezoneOptions.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </div>

        <div>
          <div className="mb-1.5 flex items-center justify-between text-[12px] text-zinc-600 dark:text-zinc-300">
            <span className="font-medium">免打扰安静时段</span>
            <span className="font-mono">{hhmm(start)} → {hhmm(end)}</span>
          </div>
          <div className="relative h-3.5 overflow-hidden rounded-full border border-zinc-200 bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900">
            <div className="absolute inset-0 bg-[repeating-linear-gradient(90deg,transparent_0,transparent_calc(4.166%-1px),rgba(127,127,127,.2)_calc(4.166%-1px),rgba(127,127,127,.2)_4.166%)]" />
            {quietSegments.map((segment, index) => (
              <div key={index} className="absolute inset-y-0 bg-teal-500/40 dark:bg-teal-400/35" style={{ left: `${segment.left}%`, width: `${segment.width}%` }} />
            ))}
          </div>
          <div className="mt-2 flex items-center gap-2 text-[12px] text-zinc-500">
            <span>开始</span>
            <input type="number" min={0} max={23} className="w-16 rounded-xl border border-zinc-200 bg-white px-2 py-1 font-mono text-[13px] dark:border-zinc-700 dark:bg-zinc-900" value={start} onChange={(event) => update('quietHours', { start: hhmm(Math.max(0, Math.min(23, Number(event.target.value) || 0))), end: hhmm(end) })} />
            <span>结束</span>
            <input type="number" min={0} max={23} className="w-16 rounded-xl border border-zinc-200 bg-white px-2 py-1 font-mono text-[13px] dark:border-zinc-700 dark:bg-zinc-900" value={end} onChange={(event) => update('quietHours', { start: hhmm(start), end: hhmm(Math.max(0, Math.min(23, Number(event.target.value) || 0))) })} />
            <span className="text-[12px] text-zinc-400">支持跨午夜自动计算</span>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
          {([['hourlyQuota', '每小时上限'], ['dailyQuota', '每日上限'], ['cooldownMinutes', '冷却(分)'], ['minSilenceMinutes', '最小静默(分)'], ['maxUnanswered', '未回应熔断']] as const).map(([key, label]) => (
            <label key={key} className="text-[12px] text-zinc-500">
              {label}
              <input
                type="number"
                min={0}
                className="mt-1 w-full rounded-xl border border-zinc-200 bg-white px-2 py-1 font-mono text-[13px] dark:border-zinc-700 dark:bg-zinc-900"
                value={String(config[key] ?? 0)}
                onChange={(event) => update(key, Math.max(0, Math.floor(Number(event.target.value) || 0)))}
              />
            </label>
          ))}
        </div>

        <label className="block text-[12px] text-zinc-600 dark:text-zinc-300">
          触发价值阈值 <b className="font-mono text-teal-700 dark:text-teal-300">{num(config.minValueScore, 0.35).toFixed(2)}</b>
          <input type="range" min={0} max={1} step={0.05} className="mt-1.5 w-full accent-teal-600" value={num(config.minValueScore, 0.35)} onChange={(event) => update('minValueScore', Number(event.target.value))} />
        </label>

        <div className="grid gap-2 sm:grid-cols-3">
          {MOTIVATIONS.map((item) => {
            const active = config.motivations?.[item.key] !== false;
            return (
              <label
                key={item.key}
                className={`flex cursor-pointer items-start gap-2 rounded-xl border p-2.5 transition-colors ${
                  active
                    ? 'border-teal-300/70 bg-teal-50/60 dark:border-teal-800 dark:bg-teal-950/25'
                    : 'border-zinc-200 dark:border-zinc-800'
                }`}
              >
                <input type="checkbox" className="mt-0.5 accent-teal-600" checked={active} onChange={() => toggleMotivation(item.key)} />
                <span>
                  <b className="block text-[12px] text-zinc-800 dark:text-zinc-200">{item.label}</b>
                  <span className="text-[12px] text-zinc-500">{item.desc}</span>
                </span>
              </label>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-200/80 pt-3 dark:border-zinc-800">
          <span className="text-[12px] text-zinc-400">
            目标空间：{scopeKey ? formatScopeKey(scopeKey).label : '未选择'}
          </span>
          <button
            type="button"
            className="rounded-xl bg-teal-600 px-3.5 py-1.5 text-[13px] font-medium text-white shadow-sm hover:bg-teal-500 disabled:opacity-45"
            disabled={saving || !scopeKey}
            onClick={() => void save()}
          >
            {saving ? '保存中…' : '保存主动策略'}
          </button>
        </div>
      </div>
      <InlineToast toast={toast} />
    </section>
  );
}
