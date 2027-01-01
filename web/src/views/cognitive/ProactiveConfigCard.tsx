import * as React from 'react';
import {
  Activity,
  ChevronDown,
  MessageSquareHeart,
  Plus,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  VolumeX,
  X,
} from 'lucide-react';
import {
  saveProactive,
  type StudioProactive,
  type StudioProactiveConfig,
} from '../../lib/studio-api';
import { formatScopeKey } from '../../lib/humanize';
import { isApiStatus } from '../../lib/ui-errors';
import { emitToast as showToast } from '../../lib/use-toast';
import { Button, Modal, Select, Switch } from '../../components/ui/coss';
import { cn, errorCopy } from '../../lib/utils';
import { parseScopeKey } from '../../../../src/ledger/scope-key';
import { groupLimitSummary, newGroupDefaults } from '../../../../src/shared/group-defaults';
import { modeNames } from '../extensions/persona-preview';
import { ParticipationPicker } from './ParticipationPicker';

const DEFAULT_TIMEZONE = 'system';
const DEFAULT_QUIET_HOURS = { start: '23:00', end: '08:00' };
const DEFAULT_HUSH_KEYWORDS = ['闭嘴', '别吵', '别插嘴', '别说话', '好吵', '安静点', '退下', '滚'];
const DEFAULT_REACT_EMOJIS = ['76', '128077', '63'];

const TIMEZONES = [
  { value: 'Asia/Shanghai', label: '中国标准时间（北京 / 上海）' },
  { value: 'UTC', label: '世界协调时（UTC）' },
  { value: 'Asia/Tokyo', label: '日本标准时间（东京）' },
  { value: 'Asia/Singapore', label: '新加坡时间' },
  { value: 'Europe/London', label: '英国时间（伦敦）' },
  { value: 'America/New_York', label: '美国东部时间（纽约）' },
  { value: 'system', label: '跟随系统设置' },
] as const;

const PRESETS = [
  {
    id: 'followup',
    label: '仅跟进',
    desc: '只接已承诺的跟进，其他闲聊不主动',
  },
  {
    id: 'gentle',
    label: '温和互动',
    desc: '跟进 + 提问 + 兴趣命中，轻量表态',
  },
  {
    id: 'active',
    label: '活跃破冰',
    desc: '更积极地接话、暖场与破冰',
  },
] as const;

type PresetId = (typeof PRESETS)[number]['id'];
type SectionKey = 'base' | 'signals' | 'rhythm' | 'actions' | 'hush' | 'judge';
type DetailTab = 'base' | 'signals' | 'rhythm';

const DETAIL_TABS: ReadonlyArray<{ id: DetailTab; label: string }> = [
  { id: 'base', label: '基础与免打扰' },
  { id: 'signals', label: '触发信号' },
  { id: 'rhythm', label: '节拍与止损' },
];

function clampNum(value: unknown, fallback: number, min: number, max: number, integer = false): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  const bounded = Math.min(max, Math.max(min, parsed));
  return integer ? Math.round(bounded) : Math.round(bounded * 100) / 100;
}

function padHour(value: string, fallback: number): number {
  const match = /^(\d{1,2})(?::00)?$/.exec(String(value ?? '').trim());
  const hour = match ? Number(match[1]) : fallback;
  return Math.max(0, Math.min(23, Number.isFinite(hour) ? hour : fallback));
}

function hhmm(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}

function defaults(scopeKey: string): Required<Omit<StudioProactiveConfig, 'suppressedUntil' | 'participation' | 'quietHours'>> & {
  participation?: StudioProactiveConfig['participation'];
  quietHours?: StudioProactiveConfig['quietHours'];
  suppressedUntil: number | null;
} {
  return {
    enabled: false,
    allowedScopes: scopeKey ? [scopeKey] : [],
    quietHours: { ...DEFAULT_QUIET_HOURS },
    timezone: DEFAULT_TIMEZONE,
    suppressedUntil: null,
    hourlyQuota: 3,
    dailyQuota: 12,
    cooldownMinutes: 30,
    maxUnanswered: 3,
    minScore: 0.35,
    rhythm: {
      enabled: false,
      windowSec: 180,
      busyMsgsPerMin: 6,
      busyAction: 'react_only',
      minPauseSec: 60,
      maxPauseSec: 600,
    },
    followUp: {
      enabled: true,
      minSilenceMinutes: 20,
    },
    unansweredQuestion: {
      enabled: true,
      minSilenceSec: 90,
      boost: 0.4,
    },
    memorySurprise: {
      enabled: false,
      minRecallScore: 0.55,
      dedupRecentMessages: 12,
      boost: 0.35,
    },
    interest: {
      enabled: false,
      topics: [],
      matcher: 'auto',
      threshold: 0.58,
      boost: 0.35,
    },
    icebreak: {
      enabled: false,
      minSilenceMinutes: 180,
      boost: 0.35,
    },
    judge: {
      enabled: false,
      mode: 'worth',
      gateBySignals: true,
      maxRisk: 2.5,
    },
    actions: {
      allowReact: false,
      reactEmojiIds: [...DEFAULT_REACT_EMOJIS],
      reactDailyQuota: 15,
      reactCooldownMinutes: 5,
      allowMeme: false,
      memeMinConfidence: 0.5,
      chimeMaxChars: 60,
      followUpMaxChars: 300,
      antiAssistantTone: true,
    },
    hush: {
      enabled: false,
      windowSec: 180,
      cooldownMinutes: 180,
      keywords: [...DEFAULT_HUSH_KEYWORDS],
      maxMessageChars: 24,
    },
  };
}

type NormalizedProactive = ReturnType<typeof defaults>;

export function proactiveDraft(input: StudioProactiveConfig | null, scopeKey: string): NormalizedProactive {
  const base = defaults(scopeKey);
  if (!input) return base;
  return {
    participation: input.participation,
    enabled: input.enabled === true && input.allowedScopes?.includes(scopeKey) === true,
    allowedScopes: Array.isArray(input.allowedScopes) ? [...input.allowedScopes] : base.allowedScopes,
    // No stored interval is different from explicitly choosing the displayed suggestion.
    quietHours: input.quietHours,
    timezone: typeof input.timezone === 'string' && input.timezone.trim() ? input.timezone.trim() : base.timezone,
    suppressedUntil: typeof input.suppressedUntil === 'number' && input.suppressedUntil > 0 ? input.suppressedUntil : null,
    hourlyQuota: clampNum(input.hourlyQuota, base.hourlyQuota, 0, 1000, true),
    dailyQuota: clampNum(input.dailyQuota, base.dailyQuota, 0, 10000, true),
    cooldownMinutes: clampNum(input.cooldownMinutes, base.cooldownMinutes, 0, 10080, true),
    maxUnanswered: clampNum(input.maxUnanswered, base.maxUnanswered, 0, 1000, true),
    minScore: clampNum(input.minScore, base.minScore, 0, 1),
    rhythm: {
      ...base.rhythm,
      ...(input.rhythm ?? {}),
      enabled: input.rhythm?.enabled === true,
    },
    followUp: {
      ...base.followUp,
      ...(input.followUp ?? {}),
      enabled: input.followUp?.enabled !== false,
    },
    unansweredQuestion: {
      ...base.unansweredQuestion,
      ...(input.unansweredQuestion ?? {}),
      enabled: input.unansweredQuestion?.enabled !== false,
    },
    memorySurprise: {
      ...base.memorySurprise,
      ...(input.memorySurprise ?? {}),
      enabled: input.memorySurprise?.enabled === true,
    },
    interest: {
      ...base.interest,
      ...(input.interest ?? {}),
      enabled: input.interest?.enabled === true,
      topics: Array.isArray(input.interest?.topics) ? [...input.interest.topics] : base.interest.topics,
    },
    icebreak: {
      ...base.icebreak,
      ...(input.icebreak ?? {}),
      enabled: input.icebreak?.enabled === true,
    },
    judge: {
      ...base.judge,
      ...(input.judge ?? {}),
      enabled: input.judge?.enabled === true,
      gateBySignals: input.judge?.gateBySignals !== false,
    },
    actions: {
      ...base.actions,
      ...(input.actions ?? {}),
      allowReact: input.actions?.allowReact === true,
      allowMeme: input.actions?.allowMeme === true,
      antiAssistantTone: input.actions?.antiAssistantTone !== false,
      reactEmojiIds: Array.isArray(input.actions?.reactEmojiIds)
        ? [...input.actions.reactEmojiIds]
        : base.actions.reactEmojiIds,
    },
    hush: {
      ...base.hush,
      ...(input.hush ?? {}),
      enabled: input.hush?.enabled === true,
      keywords: Array.isArray(input.hush?.keywords) ? [...input.hush.keywords] : base.hush.keywords,
    },
  };
}

/** Preserve the actual saved allowlist and settings not edited in this draft. */
export function mergeProactiveChanges(stored: StudioProactiveConfig, before: StudioProactiveConfig, payload: StudioProactiveConfig): StudioProactiveConfig {
  const changes = Object.entries(payload).filter(([key, value]) =>
    JSON.stringify(value) !== JSON.stringify(before[key as keyof StudioProactiveConfig]));
  const next = { ...stored, ...Object.fromEntries(changes) };
  if (!payload.participation) delete next.participation;
  if (!payload.timezone) delete next.timezone;
  return next;
}

function applyPreset(current: NormalizedProactive, preset: PresetId): NormalizedProactive {
  if (preset === 'followup') {
    return {
      ...current,
      enabled: true,
      minScore: 0.5,
      hourlyQuota: 2,
      dailyQuota: 6,
      cooldownMinutes: 45,
      rhythm: { ...current.rhythm, enabled: false },
      followUp: { ...current.followUp, enabled: true },
      unansweredQuestion: { ...current.unansweredQuestion, enabled: false },
      memorySurprise: { ...current.memorySurprise, enabled: false },
      interest: { ...current.interest, enabled: false },
      icebreak: { ...current.icebreak, enabled: false },
      judge: { ...current.judge, enabled: false },
      actions: {
        ...current.actions,
        allowReact: false,
        allowMeme: false,
        chimeMaxChars: 50,
        antiAssistantTone: true,
      },
      hush: { ...current.hush, enabled: true },
    };
  }
  if (preset === 'gentle') {
    return {
      ...current,
      enabled: true,
      minScore: 0.4,
      hourlyQuota: 3,
      dailyQuota: 12,
      cooldownMinutes: 30,
      rhythm: { ...current.rhythm, enabled: true, busyAction: 'react_only', minPauseSec: 60, maxPauseSec: 600 },
      followUp: { ...current.followUp, enabled: true },
      unansweredQuestion: { ...current.unansweredQuestion, enabled: true },
      memorySurprise: { ...current.memorySurprise, enabled: false },
      interest: { ...current.interest, enabled: true, matcher: 'auto', threshold: 0.58, boost: 0.35 },
      icebreak: { ...current.icebreak, enabled: false },
      actions: {
        ...current.actions,
        allowReact: true,
        allowMeme: false,
        chimeMaxChars: 60,
        antiAssistantTone: true,
      },
      judge: { ...current.judge, enabled: false, gateBySignals: true },
      hush: { ...current.hush, enabled: true },
    };
  }
  return {
    ...current,
    enabled: true,
    minScore: 0.3,
    hourlyQuota: 6,
    dailyQuota: 24,
    cooldownMinutes: 15,
    rhythm: { ...current.rhythm, enabled: true, busyAction: 'react_only' },
    followUp: { ...current.followUp, enabled: true },
    unansweredQuestion: { ...current.unansweredQuestion, enabled: true },
    memorySurprise: { ...current.memorySurprise, enabled: true },
    interest: { ...current.interest, enabled: true, matcher: 'auto', threshold: 0.45, boost: 0.45 },
    icebreak: { ...current.icebreak, enabled: true, minSilenceMinutes: 90, boost: 0.45 },
    actions: {
      ...current.actions,
      allowReact: true,
      allowMeme: true,
      chimeMaxChars: 80,
      followUpMaxChars: 300,
      antiAssistantTone: true,
    },
    judge: { ...current.judge, enabled: false, gateBySignals: true },
    hush: { ...current.hush, enabled: true },
  };
}

function TagInput({
  values,
  onChange,
  placeholder,
  maxItems,
  maxChars,
  emptyHint,
}: {
  values: string[];
  onChange: (next: string[]) => void;
  placeholder: string;
  maxItems: number;
  maxChars: number;
  emptyHint: string;
}) {
  const [draft, setDraft] = React.useState('');

  const add = () => {
    const parts = draft
      .split(/[,，\n]/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0 && item.length <= maxChars);
    if (parts.length === 0) return;
    const next = [...values];
    for (const part of parts) {
      if (next.length >= maxItems) break;
      if (!next.includes(part)) next.push(part);
    }
    onChange(next);
    setDraft('');
  };

  const remove = (target: string) => {
    onChange(values.filter((item) => item !== target));
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5">
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              add();
            }
          }}
          placeholder={placeholder}
          maxLength={maxChars * 2}
          className="h-8 min-w-0 flex-1 rounded-[10px] border border-[var(--coss-border-strong)] bg-[var(--coss-input-bg)] px-2.5 text-[12px] text-[var(--coss-text)] outline-none transition-colors placeholder:text-[var(--coss-muted)] focus:border-[var(--coss-brand)] focus:ring-2 focus:ring-[var(--coss-ring)]"
        />
        <Button variant="outline" size="xs" onClick={add} disabled={!draft.trim() || values.length >= maxItems}>
          <Plus className="size-3" />
          添加
        </Button>
      </div>
      {values.length === 0 ? (
        <p className="text-[12px] text-zinc-400">{emptyHint}</p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {values.map((item) => (
            <span
              key={item}
              className="inline-flex items-center gap-1 rounded-lg border border-black/[0.08] bg-zinc-100/80 px-2 py-0.5 text-[12px] text-zinc-700 dark:border-white/[0.09] dark:bg-white/[0.06] dark:text-zinc-200"
            >
              <span className="max-w-[14rem] truncate">{item}</span>
              <button
                type="button"
                aria-label={`移除 ${item}`}
                onClick={() => remove(item)}
                className="inline-flex size-4 cursor-pointer items-center justify-center rounded text-zinc-400 transition-colors hover:bg-black/[0.06] hover:text-zinc-700 dark:hover:bg-white/[0.1] dark:hover:text-zinc-100"
              >
                <X className="size-3" />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function CollapsibleModule({
  title,
  desc,
  icon,
  open,
  onToggleOpen,
  enabled,
  onToggleEnabled,
  statusText,
  className,
  children,
}: {
  title: string;
  desc: string;
  icon: React.ReactNode;
  open: boolean;
  onToggleOpen: () => void;
  enabled?: boolean;
  onToggleEnabled?: (next: boolean) => void;
  statusText?: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={cn('rounded-xl border border-black/[0.08] bg-white dark:border-white/[0.08] dark:bg-[#14161a]', className)}>
      <div className="flex items-center justify-between gap-3 px-3.5 py-3">
        <button
          type="button"
          onClick={onToggleOpen}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left"
        >
          <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg bg-zinc-100 text-zinc-600 dark:bg-white/[0.06] dark:text-zinc-300">
            {icon}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">{title}</span>
              {statusText && (
                <span className="text-[12px] text-zinc-400 dark:text-zinc-500">{statusText}</span>
              )}
            </div>
            <p className="mt-0.5 text-[12px] leading-snug text-zinc-500 dark:text-zinc-400">{desc}</p>
          </div>
          <ChevronDown
            className={cn(
              'size-4 shrink-0 text-zinc-400 transition-transform duration-[180ms] ease-[var(--ease-out)] motion-reduce:transition-none',
              open && 'rotate-180',
            )}
          />
        </button>
        {onToggleEnabled && enabled !== undefined && (
          <div className="shrink-0 pl-1" onClick={(e) => e.stopPropagation()}>
            <Switch
              size="sm"
              checked={enabled}
              aria-label={`开关${title}`}
              onCheckedChange={(checked) => {
                onToggleEnabled(checked);
                if (checked && !open) onToggleOpen();
              }}
            />
          </div>
        )}
      </div>

      <div className="kenshio-collapse" data-open={open ? 'true' : 'false'}>
        <div className="kenshio-collapse-inner">
          <div className="space-y-3 border-t border-black/[0.06] px-3.5 py-3.5 dark:border-white/[0.07]">
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}

const NUM_INPUT_CLS =
  'mt-1 h-8 w-full rounded-[10px] border border-[var(--coss-border-strong)] bg-[var(--coss-input-bg)] px-2.5 font-mono text-[13px] text-[var(--coss-text)] outline-none transition-colors focus:border-[var(--coss-brand)] focus:ring-2 focus:ring-[var(--coss-ring)]';

export function ProactiveConfigCard({
  scopeKey,
  learningEnabled,
  proactive,
  onSaved,
}: {
  scopeKey: string;
  learningEnabled: boolean;
  proactive: StudioProactive | null;
  onSaved: () => void;
}): React.JSX.Element {
  const [config, setConfig] = React.useState<NormalizedProactive>(() => proactiveDraft(proactive?.config ?? null, scopeKey));
  const [saving, setSaving] = React.useState(false);
  const [review, setReview] = React.useState<StudioProactiveConfig>();
  const [conflict, setConflict] = React.useState(false);
  const scope = parseScopeKey(scopeKey);
  const group = scope?.chatType === 'group';
  const supportsLive = /^(?:qq|telegram)(?:-[a-z][a-z0-9_]{0,23})?$/.test(scope?.network ?? '');
  const saved = React.useMemo(() => proactiveDraft(proactive?.config ?? null, scopeKey), [proactive, scopeKey]);
  const dirty = JSON.stringify(config) !== JSON.stringify(saved);
  const touched = React.useRef(new Set<keyof NormalizedProactive>());
  const live = group && (config.participation === 'natural' || config.participation === 'lively');
  const [activePreset, setActivePreset] = React.useState<PresetId | null>(null);
  const [detailOpen, setDetailOpen] = React.useState(false);
  const [detailTab, setDetailTab] = React.useState<DetailTab>('base');
  const [openSections, setOpenSections] = React.useState<Record<SectionKey, boolean>>({
    base: true,
    signals: true,
    rhythm: false,
    actions: false,
    hush: false,
    judge: false,
  });

  React.useEffect(() => {
    touched.current.clear();
    setConfig(saved);
    setActivePreset(null);
    setReview(undefined);
    setConflict(false);
  }, [saved]);

  const toggleSection = (key: SectionKey) => {
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const telemetry = proactive?.telemetry;
  const quietDraft = config.quietHours ?? DEFAULT_QUIET_HOURS;
  const start = padHour(quietDraft.start, 23);
  const end = padHour(quietDraft.end, 8);
  const quietWrap = start > end;
  const quietSegments = quietWrap
    ? [{ left: (start / 24) * 100, width: ((24 - start) / 24) * 100 }, { left: 0, width: (end / 24) * 100 }]
    : [{ left: (start / 24) * 100, width: (Math.max(0, end - start) / 24) * 100 }];

  const timezoneValue = config.timezone ?? DEFAULT_TIMEZONE;
  const timezoneOptions = React.useMemo(
    () => (TIMEZONES.some((item) => item.value === timezoneValue)
      ? [...TIMEZONES]
      : [...TIMEZONES, { value: timezoneValue, label: `${timezoneValue}（自定义）` }]),
    [timezoneValue],
  );

  const update = <K extends keyof NormalizedProactive>(key: K, value: NormalizedProactive[K]): void => {
    touched.current.add(key);
    setActivePreset(null);
    setConfig((current) => ({ ...current, [key]: value }));
  };

  const selectParticipation = (participation: NormalizedProactive['participation']) => {
    setActivePreset(null);
    const next = { ...config, participation };
    if (proactive?.config === null) {
      // Only untouched initial draft fields follow the style card. Changes in
      // the advanced editor win, even if they equal an earlier preset value.
      const limits = newGroupDefaults(participation) ?? saved;
      for (const key of ['hourlyQuota', 'dailyQuota', 'cooldownMinutes'] as const) {
        if (!touched.current.has(key)) next[key] = limits[key];
      }
      if (!touched.current.has('quietHours')) next.quietHours = limits.quietHours;
      if (!touched.current.has('rhythm')) next.rhythm = { ...config.rhythm, enabled: limits.rhythm.enabled };
      if (!touched.current.has('hush')) next.hush = { ...config.hush, enabled: limits.hush.enabled };
    }
    setConfig(next);
  };

  const buildPayload = (source: NormalizedProactive): StudioProactiveConfig => {
    const minPause = clampNum(source.rhythm.minPauseSec, 60, 0, 3600, true);
    const maxPause = Math.max(minPause, clampNum(source.rhythm.maxPauseSec, 600, 60, 86400, true));
    return {
      ...(group && source.participation ? { participation: source.participation } : {}),
      enabled: source.enabled === true,
      // 主动互动卡只服务当前空间；总开关即本空间白名单，不再维护全站多选列表。
      allowedScopes: source.enabled === true && scopeKey ? [scopeKey] : [],
      ...(source.quietHours ? { quietHours: source.quietHours } : {}),
      ...(source.timezone === 'system' ? {} : { timezone: source.timezone }),
      suppressedUntil: source.suppressedUntil,
      hourlyQuota: clampNum(source.hourlyQuota, 3, 0, 1000, true),
      dailyQuota: clampNum(source.dailyQuota, 12, 0, 10000, true),
      cooldownMinutes: clampNum(source.cooldownMinutes, 30, 0, 10080, true),
      maxUnanswered: clampNum(source.maxUnanswered, 3, 0, 1000, true),
      minScore: clampNum(source.minScore, 0.35, 0, 1),
      rhythm: {
        enabled: source.rhythm.enabled === true,
        windowSec: clampNum(source.rhythm.windowSec, 180, 30, 1800, true),
        busyMsgsPerMin: clampNum(source.rhythm.busyMsgsPerMin, 6, 1, 60, true),
        busyAction: source.rhythm.busyAction === 'silent' ? 'silent' : 'react_only',
        minPauseSec: minPause,
        maxPauseSec: maxPause,
      },
      followUp: {
        enabled: source.followUp.enabled === true,
        minSilenceMinutes: clampNum(source.followUp.minSilenceMinutes, 20, 0, 10080, true),
      },
      unansweredQuestion: {
        enabled: source.unansweredQuestion.enabled === true,
        minSilenceSec: clampNum(source.unansweredQuestion.minSilenceSec, 90, 0, 86400, true),
        boost: clampNum(source.unansweredQuestion.boost, 0.4, 0, 1),
      },
      memorySurprise: {
        enabled: source.memorySurprise.enabled === true,
        minRecallScore: clampNum(source.memorySurprise.minRecallScore, 0.55, 0.1, 1),
        dedupRecentMessages: clampNum(source.memorySurprise.dedupRecentMessages, 12, 1, 50, true),
        boost: clampNum(source.memorySurprise.boost, 0.35, 0, 1),
      },
      interest: {
        enabled: source.interest.enabled === true,
        topics: source.interest.topics.slice(0, 30),
        matcher: source.interest.matcher === 'keyword' ? 'keyword' : 'auto',
        threshold: clampNum(source.interest.threshold, 0.58, 0.2, 0.95),
        boost: clampNum(source.interest.boost, 0.35, 0, 1),
      },
      icebreak: {
        enabled: source.icebreak.enabled === true,
        minSilenceMinutes: clampNum(source.icebreak.minSilenceMinutes, 180, 10, 10080, true),
        boost: clampNum(source.icebreak.boost, 0.35, 0, 1),
      },
      judge: {
        enabled: source.judge.enabled === true,
        mode: source.judge.mode === 'risk' ? 'risk' : 'worth',
        gateBySignals: source.judge.gateBySignals !== false,
        maxRisk: clampNum(source.judge.maxRisk, 2.5, 0, 5),
      },
      actions: {
        allowReact: source.actions.allowReact === true,
        reactEmojiIds: (source.actions.reactEmojiIds ?? []).slice(0, 20),
        reactDailyQuota: clampNum(source.actions.reactDailyQuota, 15, 0, 200, true),
        reactCooldownMinutes: clampNum(source.actions.reactCooldownMinutes, 5, 0, 1440, true),
        allowMeme: source.actions.allowMeme === true,
        memeMinConfidence: clampNum(source.actions.memeMinConfidence, 0.5, 0, 1),
        chimeMaxChars: clampNum(source.actions.chimeMaxChars, 60, 20, 300, true),
        followUpMaxChars: clampNum(source.actions.followUpMaxChars, 300, 40, 600, true),
        antiAssistantTone: source.actions.antiAssistantTone !== false,
      },
      hush: {
        enabled: source.hush.enabled === true,
        windowSec: clampNum(source.hush.windowSec, 180, 30, 1800, true),
        cooldownMinutes: clampNum(source.hush.cooldownMinutes, 180, 10, 10080, true),
        keywords: (source.hush.keywords ?? []).slice(0, 40),
        maxMessageChars: clampNum(source.hush.maxMessageChars, 24, 6, 80, true),
      },
    };
  };

  const reviewChanges = () => {
    if (!scopeKey || saving || !proactive || conflict) return;
    const payload = buildPayload(config);
    setReview(proactive.config ? mergeProactiveChanges(proactive.config, buildPayload(saved), payload) : payload);
  };

  const save = async (): Promise<void> => {
    if (!scopeKey || !review || saving || !proactive || conflict) return;
    setSaving(true);
    try {
      await saveProactive(scopeKey, review, proactive.version, group, !!proactive.config?.timezone && !review.timezone);
      showToast('当前对话空间的互动设置已保存。', 'success');
      onSaved();
    } catch (err) {
      if (isApiStatus(err, 409)) setConflict(true);
      showToast(errorCopy('未能确认保存结果', '请刷新后核对策略', err), 'error');
    } finally {
      setSaving(false);
      setReview(undefined);
    }
  };

  const applyPresetToDraft = (preset: PresetId) => {
    for (const key of ['hourlyQuota', 'dailyQuota', 'cooldownMinutes', 'rhythm', 'hush'] as const) touched.current.add(key);
    setConfig({ ...applyPreset(config, preset), enabled: config.enabled });
    setActivePreset(preset);
    showToast('已一键应用到草稿；不改变本空间总开关。请核对后再保存。', 'info');
  };

  const quotaUsed = telemetry?.sentLast24h ?? 0;
  const quotaMax = Math.max(0, dirty ? config.dailyQuota : telemetry?.dailyQuota ?? config.dailyQuota);
  const reactUsed = telemetry?.reactSentLast24h ?? 0;
  const reactMax = Math.max(0, telemetry?.reactDailyQuota ?? config.actions.reactDailyQuota ?? 15);
  const nextIn = telemetry?.nextAllowedAt ? Math.max(0, telemetry.nextAllowedAt - Date.now()) : 0;
  const suppressedUntil = saved.suppressedUntil;
  const inCooldown = typeof suppressedUntil === 'number' && suppressedUntil > Date.now();
  const suppressedMinutesLeft = inCooldown ? Math.ceil((suppressedUntil - Date.now()) / 60_000) : 0;

  const activeSignalsCount = [
    config.followUp.enabled,
    config.unansweredQuestion.enabled,
    config.memorySurprise.enabled,
    config.interest.enabled,
    config.icebreak.enabled,
  ].filter(Boolean).length;

  return (
    <section className="min-w-0" data-testid="proactive-config-card" data-config-dirty={dirty || saving}>
      <fieldset className="min-w-0 space-y-3" disabled={saving || !proactive}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold">{group ? '本群相处方式' : '主动互动策略'}</h3>
            <p className="mt-1 text-[12px] text-[var(--coss-muted)]">{formatScopeKey(scopeKey).label} · {saved.enabled ? '本空间已允许' : '本空间未开启'}{group && ` · ${saved.participation ? modeNames[saved.participation] : '定时策略'}`}{dirty && ' · 有未保存的修改'}</p>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-2 text-[13px] font-medium">
            <span>本空间总开关</span>
            <Switch aria-label="本空间总开关" checked={config.enabled} onCheckedChange={(checked) => update('enabled', checked)} />
          </label>
        </div>

        {group && <ParticipationPicker mode={config.participation} enabled={config.enabled} runtimeEnabled={proactive?.runtimeEnabled === true}
          supportsLive={supportsLive} learningEnabled={learningEnabled}
          onChange={selectParticipation} />}
        {live && <div className="group-policy-summary" role="status">
          <p>{groupLimitSummary(config)}</p>
          <p>{config.rhythm.enabled ? '热聊时退让' : '热聊保护关闭'} · {config.hush.enabled ? '收到明确制止会暂停' : '负反馈暂停关闭'} · {config.quietHours
            ? `${config.quietHours.start}–${config.quietHours.end} 免打扰` : '未设免打扰'}</p>
          {proactive?.config && config.participation !== saved.participation && <p>切换相处方式不会改动已保存的频率限制，可在「详细参数」另行调整。</p>}
        </div>}
        {!config.participation && <details open={!group}>
          <summary className="cursor-pointer text-[12px] font-medium text-[var(--coss-muted)]">定时互动预设 · 只填入草稿</summary>
        <div className="mt-2 grid grid-cols-3 gap-1.5" role="group" aria-label="主动互动场景预设">
          {PRESETS.map((preset) => {
            const active = activePreset === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                title={`${preset.desc}；点击一键应用到草稿`}
                aria-pressed={active}
                disabled={saving}
                onClick={() => applyPresetToDraft(preset.id)}
                className={cn(
                  'cursor-pointer rounded-full border px-2.5 py-1.5 text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60',
                  active
                    ? 'border-[var(--coss-brand-border)] bg-[var(--coss-brand-soft)] text-[var(--coss-brand-fg)]'
                    : 'border-[var(--coss-border)] text-[var(--coss-muted)] hover:text-[var(--coss-brand-fg)]',
                )}
              >
                {preset.label}
              </button>
            );
          })}
        </div></details>}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--coss-border)] pt-3 text-[12px] text-[var(--coss-muted)]">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>
              近 24 小时 <b className="font-mono text-zinc-700 dark:text-zinc-200">{quotaUsed}/{quotaMax}</b>
              {config.actions.allowReact && (
                <span className="ml-2">贴表情 <b className="font-mono text-zinc-700 dark:text-zinc-200">{reactUsed}/{reactMax}</b></span>
              )}
            </span>
            <span className={cn(inCooldown && 'text-amber-700 dark:text-amber-300')}>
              {inCooldown
                ? `冷静期约 ${suppressedMinutesLeft} 分钟`
                : quotaUsed >= quotaMax
                  ? '配额已满'
                  : !saved.enabled || !proactive?.runtimeEnabled || group
                    ? ''
                  : nextIn > 0
                    ? `约 ${Math.ceil(nextIn / 60_000)} 分钟后可再触发`
                    : ''}
            </span>
            {inCooldown && (
              <button
                type="button"
                className="cursor-pointer text-amber-700 underline-offset-2 hover:underline disabled:opacity-60 dark:text-amber-300"
                disabled={dirty || conflict}
                onClick={() => { if (proactive?.config) setReview({ ...proactive.config, suppressedUntil: null }); }}
              >
                解除冷静期
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" disabled={!scopeKey} onClick={() => setDetailOpen(true)}>
            <SlidersHorizontal className="size-3" />
            详细参数
          </Button>
          {dirty && <Button variant="ghost" size="sm" onClick={() => { touched.current.clear(); setConfig(saved); setActivePreset(null); }}>还原草稿</Button>}
          <Button variant="brand" size="sm" onClick={reviewChanges} disabled={!dirty || conflict}>{group ? '保存相处方式' : '保存设置'}</Button>
          </div>
        </div>
        {conflict && <p role="alert" className="text-sm text-[var(--coss-warning-fg)]">策略已更新，草稿未覆盖其他人的修改。<Button variant="outline" size="xs" onClick={onSaved}>放弃草稿并刷新</Button></p>}
      </fieldset>

      <Modal open={Boolean(review)} title="确认互动设置" size="sm" preventClose={saving}
        onOpenChange={open => { if (!open) setReview(undefined); }}
        footer={<><Button variant="outline" size="sm" disabled={saving} onClick={() => setReview(undefined)}>取消</Button>
          <Button variant="brand" size="sm" loading={saving} onClick={() => void save()}>确认保存</Button></>}>
        {review && <div className="space-y-2.5 text-[13px] leading-relaxed wrap-anywhere">
          <p>仅修改 <strong>{formatScopeKey(scopeKey).label}</strong>{group ? ` · ${review.participation ? modeNames[review.participation] : '定时策略'}` : ''}</p>
          {review.enabled && review.allowedScopes?.includes(scopeKey)
            ? <p>{saved.enabled ? '保留' : '开启'}本空间主动互动并{saved.enabled ? '保留' : '加入'}当前空间白名单。{proactive?.runtimeEnabled ? '实际发送仍受人格、权限与频率限制。' : '整机功能尚未开启，设置将保留。'}</p>
            : <p>本空间主动互动将保持关闭或暂停，不主动发言。</p>}
          {group && <p>{review.participation ? '停止本群定时自动搭话。' : '按定时策略判断是否主动搭话。'}明确安排的跟进仍受总开关和跟进策略约束，不更改私聊、联网或记忆许可。</p>}
          {group && review.participation && review.participation !== 'called' && (!supportsLive || !learningEnabled)
            && <p>实时接话只适用于已开启「读写与学习」的 OneBot 或 Telegram 真实群聊；当前仅保留相处设置。</p>}
          {live && <p>{groupLimitSummary(config)}热聊保护：{review.rhythm?.enabled ? '开启' : '关闭'} · 负反馈暂停：{review.hush?.enabled ? '开启' : '关闭'}。</p>}
          {review.quietHours && <p>免打扰 {review.quietHours.start} – {review.quietHours.end}（{review.quietHours.timezone ?? review.timezone ?? '系统时区'}）</p>}
          {inCooldown && review.suppressedUntil === null && <p>本次将解除冷静期。</p>}
          <p className="text-[var(--coss-muted)]">贴表情：{review.actions?.allowReact ? '允许' : '关闭'} · 表情包：{review.actions?.allowMeme ? '允许' : '关闭'} · 跟进：{review.followUp?.enabled ? '开启' : '关闭'}</p>
        </div>}
      </Modal>

      {detailOpen && (
        <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label="主动互动详细参数">
          <button
            type="button"
            aria-label="关闭详细参数"
            className="absolute inset-0 cursor-default bg-black/35 backdrop-blur-[1px]"
            onClick={() => setDetailOpen(false)}
          />
          <aside className="relative flex h-full w-full max-w-2xl flex-col border-l border-black/[0.08] bg-[#f7f8f8] shadow-2xl dark:border-white/[0.09] dark:bg-[#0d0f12]">
            <div className="flex items-start justify-between gap-3 border-b border-black/[0.07] px-4 py-3 dark:border-white/[0.07]">
              <div>
                <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">主动互动 · 详细参数</h3>
                <p className="mt-0.5 text-[12px] text-zinc-500">
                  {scopeKey ? formatScopeKey(scopeKey).label : '未选择对话空间'} · {config.participation ? '已选相处方式时，定时搭话信号不会触发。' : '保存前可核对修改'}
                </p>
              </div>
              <button
                type="button"
                aria-label="关闭详细参数"
                className="inline-flex size-8 cursor-pointer items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
                onClick={() => setDetailOpen(false)}
              >
                <X className="size-4" />
              </button>
            </div>
            <div className="flex gap-1 overflow-x-auto border-b border-black/[0.06] px-4 py-2 dark:border-white/[0.07]" role="tablist">
              {DETAIL_TABS.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={detailTab === tab.id}
                  onClick={() => setDetailTab(tab.id)}
                  className={cn(
                    'shrink-0 cursor-pointer rounded-full px-3 py-1.5 text-[12px] font-medium transition-colors',
                    detailTab === tab.id
                      ? 'bg-teal-600 text-white'
                      : 'text-zinc-600 hover:bg-black/[0.05] dark:text-zinc-300 dark:hover:bg-white/[0.07]',
                  )}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <div className="flex-1 space-y-2.5 overflow-y-auto px-4 py-3">
        {/* 1. 基础门控与免打扰 */}
        <CollapsibleModule
          title="基础门控与免打扰"
          desc="当前空间白名单由总开关自动维护，并配置免打扰时段与基础频控"
          icon={<SlidersHorizontal className="size-3.5" />}
          open={openSections.base}
          onToggleOpen={() => toggleSection('base')}
          statusText="仅当前空间"
          className={detailTab !== 'base' ? 'hidden' : undefined}
        >
          <div className="rounded-lg border border-black/[0.06] bg-zinc-50/70 px-3 py-2 text-[12px] text-zinc-500 dark:border-white/[0.06] dark:bg-white/[0.02]">
            当前空间：<b className="font-medium text-zinc-800 dark:text-zinc-100">{scopeKey ? formatScopeKey(scopeKey).label : '未选择'}</b>
                <span className="ml-2">总开关开启时自动写入白名单，关闭时清空。</span>
                {live && <p>正常对话不占用临场发言间隔。贴表情另有额度和冷却。</p>}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="text-[12px] font-medium text-zinc-700 dark:text-zinc-300">免打扰时区</span>
                <span className="font-mono text-[11px] text-zinc-400">
                  {timezoneValue === 'system' ? '系统设置' : timezoneValue}
                </span>
              </div>
              <Select
                selectSize="sm"
                searchable
                searchPlaceholder="搜索时区…"
                aria-label="免打扰时区"
                value={timezoneValue}
                onValueChange={(next) => update('timezone', next)}
                options={timezoneOptions}
              />
            </div>

            <div>
              <div className="mb-1 flex flex-wrap items-center justify-between gap-1 text-[12px] text-zinc-600 dark:text-zinc-300">
                <span className="font-medium">{config.quietHours ? '免打扰安静时段' : '未设免打扰'}</span>
                {config.quietHours
                  ? <span className="font-mono">{quietDraft.start} → {quietDraft.end}</span>
                  : <Button variant="outline" size="xs" onClick={() => update('quietHours', { ...quietDraft })}>
                      使用 {quietDraft.start}–{quietDraft.end}
                    </Button>}
              </div>
              <div className="relative h-3 overflow-hidden rounded-full border border-zinc-200 bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900">
                <div className="absolute inset-0 bg-[repeating-linear-gradient(90deg,transparent_0,transparent_calc(4.166%-1px),rgba(127,127,127,.2)_calc(4.166%-1px),rgba(127,127,127,.2)_4.166%)]" />
                {config.quietHours && quietSegments.map((segment, index) => (
                  <div
                    key={index}
                    className="absolute inset-y-0 bg-teal-500/45 dark:bg-teal-400/40"
                    style={{ left: `${segment.left}%`, width: `${segment.width}%` }}
                  />
                ))}
              </div>
              <div className="mt-1.5 flex items-center gap-2 text-[12px] text-zinc-500">
                <span>起</span>
                <input
                  aria-label="免打扰开始小时"
                  type="number"
                  min={0}
                  max={23}
                  className="h-7 w-14 rounded-lg border border-black/[0.1] bg-white px-2 font-mono text-[12px] dark:border-white/[0.1] dark:bg-[#101216]"
                  value={start}
                  onChange={(e) => update('quietHours', { ...quietDraft, start: hhmm(clampNum(e.target.value, 23, 0, 23, true)) })}
                />
                <span>止</span>
                <input
                  aria-label="免打扰结束小时"
                  type="number"
                  min={0}
                  max={23}
                  className="h-7 w-14 rounded-lg border border-black/[0.1] bg-white px-2 font-mono text-[12px] dark:border-white/[0.1] dark:bg-[#101216]"
                  value={end}
                  onChange={(e) => update('quietHours', { ...quietDraft, end: hhmm(clampNum(e.target.value, 8, 0, 23, true)) })}
                />
                <span className="text-[11px] text-zinc-400">支持跨午夜</span>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            {(
              [
                ['hourlyQuota', '每小时上限', 0, 1000],
                ['dailyQuota', '每日文本上限', 0, 10000],
                ['cooldownMinutes', '发言冷却（分）', 0, 10080],
                ['maxUnanswered', '连续未回熔断', 0, 1000],
              ] as const
            ).map(([key, label, min, max]) => (
              <label key={key} className="text-[12px] text-zinc-500">
                {label}
                <input
                  type="number"
                  min={min}
                  max={max}
                  className={NUM_INPUT_CLS}
                  value={config[key]}
                  onChange={(e) => update(key, clampNum(e.target.value, 0, min, max, true))}
                />
              </label>
            ))}
          </div>

          <label className="block text-[12px] text-zinc-600 dark:text-zinc-300">
            综合触发门槛 <b className="font-mono text-teal-700 dark:text-teal-300">{config.minScore.toFixed(2)}</b>
            <span className="ml-2 text-zinc-400">越高越克制，仅在高价值信号命中时才触发</span>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              className="mt-1.5 w-full accent-teal-600"
              value={config.minScore}
              onChange={(e) => update('minScore', Number(e.target.value))}
            />
          </label>
        </CollapsibleModule>

        {/* 2. 触发信号（5 项独立开关） */}
        <details className={cn('rounded-xl border border-black/[0.08] bg-white dark:border-white/[0.08] dark:bg-[#14161a]', detailTab !== 'signals' && 'hidden')}>
          <summary className="cursor-pointer px-3.5 py-3 text-[12.5px] font-semibold text-zinc-800 dark:text-zinc-100">
            {config.participation ? '已安排的定时跟进' : '触发信号与权重 / 阈值（高级，默认折叠）'}
          </summary>
          <div className="border-t border-black/[0.06] p-2 dark:border-white/[0.07]">
        <CollapsibleModule
          title="触发信号"
          desc={config.participation ? '仅影响已约定的跟进，不决定临场接话。' : '决定什么情况下值得主动搭话：未竟跟进、未答提问、记忆增量、兴趣雷达与破冰'}
          icon={<Sparkles className="size-3.5" />}
          open={openSections.signals}
          onToggleOpen={() => toggleSection('signals')}
          statusText={config.participation ? (config.followUp.enabled ? '已开启' : '已关闭') : `已开 ${activeSignalsCount}/5 项`}
          className={detailTab !== 'signals' ? 'hidden' : undefined}
        >
          <div className="space-y-2.5">
            {/* 未竟话题跟进 */}
            <div className="rounded-lg border border-black/[0.06] bg-zinc-50/50 p-3 dark:border-white/[0.06] dark:bg-white/[0.02]">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-[12.5px] font-medium text-zinc-800 dark:text-zinc-100">未竟话题定时跟进</div>
                  <p className="text-[12px] text-zinc-500">到达预定跟进时间后，自然延续上次没聊完的事</p>
                </div>
                <Switch
                  size="sm"
                  checked={config.followUp.enabled}
                  onCheckedChange={(checked) => update('followUp', { ...config.followUp, enabled: checked })}
                />
              </div>
              {config.followUp.enabled && (
                <div className="mt-2.5 grid max-w-xs gap-2">
                  <label className="text-[12px] text-zinc-500">
                    最少安静时长（分钟）
                    <input
                      type="number"
                      min={0}
                      max={10080}
                      className={NUM_INPUT_CLS}
                      value={config.followUp.minSilenceMinutes ?? 20}
                      onChange={(e) =>
                        update('followUp', {
                          ...config.followUp,
                          minSilenceMinutes: clampNum(e.target.value, 20, 0, 10080, true),
                        })
                      }
                    />
                  </label>
                </div>
              )}
            </div>

            {!config.participation && <>
            {/* 未答提问补位 */}
            <div className="rounded-lg border border-black/[0.06] bg-zinc-50/50 p-3 dark:border-white/[0.06] dark:bg-white/[0.02]">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-[12.5px] font-medium text-zinc-800 dark:text-zinc-100">未答提问补位</div>
                  <p className="text-[12px] text-zinc-500">有人提问且一段时间无人回应时主动补位作答</p>
                </div>
                <Switch
                  size="sm"
                  checked={config.unansweredQuestion.enabled}
                  onCheckedChange={(checked) =>
                    update('unansweredQuestion', { ...config.unansweredQuestion, enabled: checked })
                  }
                />
              </div>
              {config.unansweredQuestion.enabled && (
                <div className="mt-2.5 grid grid-cols-2 gap-2.5">
                  <label className="text-[12px] text-zinc-500">
                    最少等待（秒）
                    <input
                      type="number"
                      min={0}
                      max={86400}
                      className={NUM_INPUT_CLS}
                      value={config.unansweredQuestion.minSilenceSec ?? 90}
                      onChange={(e) =>
                        update('unansweredQuestion', {
                          ...config.unansweredQuestion,
                          minSilenceSec: clampNum(e.target.value, 90, 0, 86400, true),
                        })
                      }
                    />
                  </label>
                  <label className="text-[12px] text-zinc-500">
                    信号加分（0–1）
                    <input
                      type="number"
                      min={0}
                      max={1}
                      step={0.05}
                      className={NUM_INPUT_CLS}
                      value={config.unansweredQuestion.boost ?? 0.4}
                      onChange={(e) =>
                        update('unansweredQuestion', {
                          ...config.unansweredQuestion,
                          boost: clampNum(e.target.value, 0.4, 0, 1),
                        })
                      }
                    />
                  </label>
                </div>
              )}
            </div>

            {/* 本地记忆增量 */}
            <div className="rounded-lg border border-black/[0.06] bg-zinc-50/50 p-3 dark:border-white/[0.06] dark:bg-white/[0.02]">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-[12.5px] font-medium text-zinc-800 dark:text-zinc-100">本地记忆增量探测</div>
                  <p className="text-[12px] text-zinc-500">当新消息命中高置信记忆且近期未提过时，顺口补充关键信息</p>
                </div>
                <Switch
                  size="sm"
                  checked={config.memorySurprise.enabled}
                  onCheckedChange={(checked) =>
                    update('memorySurprise', { ...config.memorySurprise, enabled: checked })
                  }
                />
              </div>
              {config.memorySurprise.enabled && (
                <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <label className="text-[12px] text-zinc-500">
                    最低召回分
                    <input
                      type="number"
                      min={0.1}
                      max={1}
                      step={0.05}
                      className={NUM_INPUT_CLS}
                      value={config.memorySurprise.minRecallScore ?? 0.55}
                      onChange={(e) =>
                        update('memorySurprise', {
                          ...config.memorySurprise,
                          minRecallScore: clampNum(e.target.value, 0.55, 0.1, 1),
                        })
                      }
                    />
                  </label>
                  <label className="text-[12px] text-zinc-500">
                    去重窗口（条）
                    <input
                      type="number"
                      min={1}
                      max={50}
                      className={NUM_INPUT_CLS}
                      value={config.memorySurprise.dedupRecentMessages ?? 12}
                      onChange={(e) =>
                        update('memorySurprise', {
                          ...config.memorySurprise,
                          dedupRecentMessages: clampNum(e.target.value, 12, 1, 50, true),
                        })
                      }
                    />
                  </label>
                  <label className="text-[12px] text-zinc-500">
                    信号加分
                    <input
                      type="number"
                      min={0}
                      max={1}
                      step={0.05}
                      className={NUM_INPUT_CLS}
                      value={config.memorySurprise.boost ?? 0.35}
                      onChange={(e) =>
                        update('memorySurprise', {
                          ...config.memorySurprise,
                          boost: clampNum(e.target.value, 0.35, 0, 1),
                        })
                      }
                    />
                  </label>
                </div>
              )}
            </div>

            {/* 兴趣话题雷达 */}
            <div className="rounded-lg border border-black/[0.06] bg-zinc-50/50 p-3 dark:border-white/[0.06] dark:bg-white/[0.02]">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-[12.5px] font-medium text-zinc-800 dark:text-zinc-100">兴趣话题雷达</div>
                  <p className="text-[12px] text-zinc-500">聊到设定兴趣主题时提高搭话意愿，支持本地语义与关键词匹配</p>
                </div>
                <Switch
                  size="sm"
                  checked={config.interest.enabled}
                  onCheckedChange={(checked) => update('interest', { ...config.interest, enabled: checked })}
                />
              </div>
              {config.interest.enabled && (
                <div className="mt-2.5 space-y-2.5">
                  <TagInput
                    values={config.interest.topics}
                    onChange={(topics) => update('interest', { ...config.interest, topics })}
                    placeholder="输入兴趣话题后回车，如：机械键盘、摄影、科幻（逗号可批量添加）"
                    maxItems={30}
                    maxChars={40}
                    emptyHint="尚未设置兴趣话题，请至少添加 1 个主题词。"
                  />
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    <div>
                      <span className="mb-1 block text-[12px] text-zinc-500">匹配方式</span>
                      <Select
                        selectSize="sm"
                        aria-label="兴趣话题匹配方式"
                        value={config.interest.matcher ?? 'auto'}
                        onValueChange={(next) =>
                          update('interest', { ...config.interest, matcher: next === 'keyword' ? 'keyword' : 'auto' })
                        }
                        options={[
                          { value: 'auto', label: '语义优先（自动回退词法）' },
                          { value: 'keyword', label: '纯关键词匹配' },
                        ]}
                      />
                    </div>
                    <label className="text-[12px] text-zinc-500">
                      语义阈值（0.2–0.95）
                      <input
                        type="number"
                        min={0.2}
                        max={0.95}
                        step={0.02}
                        className={NUM_INPUT_CLS}
                        value={config.interest.threshold ?? 0.58}
                        onChange={(e) =>
                          update('interest', {
                            ...config.interest,
                            threshold: clampNum(e.target.value, 0.58, 0.2, 0.95),
                          })
                        }
                      />
                    </label>
                    <label className="text-[12px] text-zinc-500">
                      信号加分
                      <input
                        type="number"
                        min={0}
                        max={1}
                        step={0.05}
                        className={NUM_INPUT_CLS}
                        value={config.interest.boost ?? 0.35}
                        onChange={(e) =>
                          update('interest', {
                            ...config.interest,
                            boost: clampNum(e.target.value, 0.35, 0, 1),
                          })
                        }
                      />
                    </label>
                  </div>
                </div>
              )}
            </div>

            {/* 冷场主动破冰 */}
            <div className="rounded-lg border border-black/[0.06] bg-zinc-50/50 p-3 dark:border-white/[0.06] dark:bg-white/[0.02]">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-[12.5px] font-medium text-zinc-800 dark:text-zinc-100">冷场主动破冰</div>
                  <p className="text-[12px] text-zinc-500">长时间无人发言时主动开启轻话题暖场</p>
                </div>
                <Switch
                  size="sm"
                  checked={config.icebreak.enabled}
                  onCheckedChange={(checked) => update('icebreak', { ...config.icebreak, enabled: checked })}
                />
              </div>
              {config.icebreak.enabled && (
                <div className="mt-2.5 grid grid-cols-2 gap-2.5">
                  <label className="text-[12px] text-zinc-500">
                    冷场门槛（分钟）
                    <input
                      type="number"
                      min={10}
                      max={10080}
                      className={NUM_INPUT_CLS}
                      value={config.icebreak.minSilenceMinutes ?? 180}
                      onChange={(e) =>
                        update('icebreak', {
                          ...config.icebreak,
                          minSilenceMinutes: clampNum(e.target.value, 180, 10, 10080, true),
                        })
                      }
                    />
                  </label>
                  <label className="text-[12px] text-zinc-500">
                    信号加分
                    <input
                      type="number"
                      min={0}
                      max={1}
                      step={0.05}
                      className={NUM_INPUT_CLS}
                      value={config.icebreak.boost ?? 0.35}
                      onChange={(e) =>
                        update('icebreak', {
                          ...config.icebreak,
                          boost: clampNum(e.target.value, 0.35, 0, 1),
                        })
                      }
                    />
                  </label>
                </div>
              )}
            </div>
            </>}
          </div>
        </CollapsibleModule>
          </div>
        </details>

        {/* 3. 群聊节拍门控 */}
        <CollapsibleModule
          title="群聊节拍门控"
          desc={live ? '临场接话只看热聊保护，不等换气窗。换气窗只用于定时策略和跟进。' : '热聊高峰期自动退让不抢麦，瞄准话题自然停顿的换气窗再接话（仅群聊生效）'}
          icon={<Activity className="size-3.5" />}
          open={openSections.rhythm}
          onToggleOpen={() => toggleSection('rhythm')}
          enabled={config.rhythm.enabled}
          onToggleEnabled={(checked) => update('rhythm', { ...config.rhythm, enabled: checked })}
          statusText={config.rhythm.enabled ? '已开启' : '已关闭'}
          className={detailTab !== 'rhythm' ? 'hidden' : undefined}
        >
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <label className="text-[12px] text-zinc-500">
              统计滑窗（秒）
              <input
                type="number"
                min={30}
                max={1800}
                className={NUM_INPUT_CLS}
                value={config.rhythm.windowSec ?? 180}
                onChange={(e) =>
                  update('rhythm', { ...config.rhythm, windowSec: clampNum(e.target.value, 180, 30, 1800, true) })
                }
              />
            </label>
            <label className="text-[12px] text-zinc-500">
              热聊阈值（条/分）
              <input
                type="number"
                min={1}
                max={60}
                className={NUM_INPUT_CLS}
                value={config.rhythm.busyMsgsPerMin ?? 6}
                onChange={(e) =>
                  update('rhythm', { ...config.rhythm, busyMsgsPerMin: clampNum(e.target.value, 6, 1, 60, true) })
                }
              />
            </label>
            <label className="text-[12px] text-zinc-500">
              换气窗下限（秒）
              <input
                type="number"
                min={0}
                max={3600}
                className={NUM_INPUT_CLS}
                value={config.rhythm.minPauseSec ?? 60}
                onChange={(e) => {
                  const minPause = clampNum(e.target.value, 60, 0, 3600, true);
                  update('rhythm', {
                    ...config.rhythm,
                    minPauseSec: minPause,
                    maxPauseSec: Math.max(minPause, config.rhythm.maxPauseSec ?? 600),
                  });
                }}
              />
            </label>
            <label className="text-[12px] text-zinc-500">
              换气窗上限（秒）
              <input
                type="number"
                min={60}
                max={86400}
                className={NUM_INPUT_CLS}
                value={config.rhythm.maxPauseSec ?? 600}
                onChange={(e) =>
                  update('rhythm', {
                    ...config.rhythm,
                    maxPauseSec: Math.max(config.rhythm.minPauseSec ?? 60, clampNum(e.target.value, 600, 60, 86400, true)),
                  })
                }
              />
            </label>
          </div>
          <div className="max-w-xs">
            <span className="mb-1 block text-[12px] text-zinc-500">热聊期处理方式</span>
            <Select
              selectSize="sm"
              aria-label="热聊期处理方式"
              value={config.rhythm.busyAction ?? 'react_only'}
              onValueChange={(next) =>
                update('rhythm', { ...config.rhythm, busyAction: next === 'silent' ? 'silent' : 'react_only' })
              }
              options={[
                { value: 'react_only', label: '降级为仅贴表情（不发文字）' },
                { value: 'silent', label: '完全保持静默' },
              ]}
            />
          </div>
        </CollapsibleModule>

        {/* 4. 表达方式阶梯 */}
        <CollapsibleModule
          title="表达方式阶梯"
          desc="从轻量贴表情、单发表情包到口语短接话与完整跟进，逐项控制打扰度与篇幅"
          icon={<MessageSquareHeart className="size-3.5" />}
          open={openSections.actions}
          onToggleOpen={() => toggleSection('actions')}
          statusText={`短句 ≤${config.actions.chimeMaxChars ?? 60} 字`}
          className={detailTab !== 'rhythm' ? 'hidden' : undefined}
        >
          {/* 贴表情 */}
          <div className="rounded-lg border border-black/[0.06] bg-zinc-50/50 p-3 dark:border-white/[0.06] dark:bg-white/[0.02]">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-[12.5px] font-medium text-zinc-800 dark:text-zinc-100">贴表情回应</div>
                <p className="text-[12px] text-zinc-500">给消息贴一个轻量表态表情（不刷屏、不计入文本配额与未回应次数）</p>
              </div>
              <Switch
                size="sm"
                checked={config.actions.allowReact === true}
                onCheckedChange={(checked) => update('actions', { ...config.actions, allowReact: checked })}
              />
            </div>
            {config.actions.allowReact && (
              <div className="mt-2.5 space-y-2.5">
                <div className="grid grid-cols-2 gap-2.5">
                  <label className="text-[12px] text-zinc-500">
                    每日贴表情上限
                    <input
                      type="number"
                      min={0}
                      max={200}
                      className={NUM_INPUT_CLS}
                      value={config.actions.reactDailyQuota ?? 15}
                      onChange={(e) =>
                        update('actions', {
                          ...config.actions,
                          reactDailyQuota: clampNum(e.target.value, 15, 0, 200, true),
                        })
                      }
                    />
                  </label>
                  <label className="text-[12px] text-zinc-500">
                    贴表情冷却（分）
                    <input
                      type="number"
                      min={0}
                      max={1440}
                      className={NUM_INPUT_CLS}
                      value={config.actions.reactCooldownMinutes ?? 5}
                      onChange={(e) =>
                        update('actions', {
                          ...config.actions,
                          reactCooldownMinutes: clampNum(e.target.value, 5, 0, 1440, true),
                        })
                      }
                    />
                  </label>
                </div>
                <div>
                  <span className="mb-1 block text-[12px] text-zinc-500">候选表情编号</span>
                  <TagInput
                    values={config.actions.reactEmojiIds ?? []}
                    onChange={(reactEmojiIds) => update('actions', { ...config.actions, reactEmojiIds })}
                    placeholder="输入表情编号，如 76、128077、63"
                    maxItems={20}
                    maxChars={64}
                    emptyHint="为空时将使用默认温和表态表情。"
                  />
                </div>
              </div>
            )}
          </div>

          {/* 单发表情包 */}
          <div className="rounded-lg border border-black/[0.06] bg-zinc-50/50 p-3 dark:border-white/[0.06] dark:bg-white/[0.02]">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-[12.5px] font-medium text-zinc-800 dark:text-zinc-100">单发表情包回应</div>
                <p className="text-[12px] text-zinc-500">从已审核表情库中挑一张高匹配梗图直接回应，不附带废话文字</p>
              </div>
              <Switch
                size="sm"
                checked={config.actions.allowMeme === true}
                onCheckedChange={(checked) => update('actions', { ...config.actions, allowMeme: checked })}
              />
            </div>
            {config.actions.allowMeme && (
              <div className="mt-2.5 max-w-xs">
                <label className="text-[12px] text-zinc-500">
                  最低匹配置信度（0–1）
                  <input
                    type="number"
                    min={0}
                    max={1}
                    step={0.05}
                    className={NUM_INPUT_CLS}
                    value={config.actions.memeMinConfidence ?? 0.5}
                    onChange={(e) =>
                      update('actions', {
                        ...config.actions,
                        memeMinConfidence: clampNum(e.target.value, 0.5, 0, 1),
                      })
                    }
                  />
                </label>
              </div>
            )}
          </div>

          {/* 短句与跟进篇幅 */}
          <div className="grid grid-cols-2 gap-2.5">
            <label className="text-[12px] text-zinc-500">
              口语短接话上限（字）
              <input
                type="number"
                min={20}
                max={300}
                className={NUM_INPUT_CLS}
                value={config.actions.chimeMaxChars ?? 60}
                onChange={(e) =>
                  update('actions', {
                    ...config.actions,
                    chimeMaxChars: clampNum(e.target.value, 60, 20, 300, true),
                  })
                }
              />
            </label>
            <label className="text-[12px] text-zinc-500">
              完整跟进上限（字）
              <input
                type="number"
                min={40}
                max={600}
                className={NUM_INPUT_CLS}
                value={config.actions.followUpMaxChars ?? 300}
                onChange={(e) =>
                  update('actions', {
                    ...config.actions,
                    followUpMaxChars: clampNum(e.target.value, 300, 40, 600, true),
                  })
                }
              />
            </label>
          </div>

          <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-black/[0.06] px-3 py-2 dark:border-white/[0.06]">
            <div>
              <div className="text-[12.5px] font-medium text-zinc-800 dark:text-zinc-100">自然口语风格约束</div>
              <div className="text-[12px] text-zinc-500">避免分点列表与客服式自我介绍，更像熟人顺口搭话</div>
            </div>
            <Switch
              size="sm"
              checked={config.actions.antiAssistantTone !== false}
              onCheckedChange={(checked) => update('actions', { ...config.actions, antiAssistantTone: checked })}
            />
          </label>
        </CollapsibleModule>

        {/* 5. 负反馈即刻止损 */}
        <CollapsibleModule
          title="负反馈即刻止损"
          desc={live ? '针对机器人的明确制止才会暂停主动发言，不把群友互相说话当成制止。' : '主动发言后若收到“闭嘴/别吵”等短负反馈，立刻静音冷静、不顶嘴也不误判为好评'}
          icon={<VolumeX className="size-3.5" />}
          open={openSections.hush}
          onToggleOpen={() => toggleSection('hush')}
          enabled={config.hush.enabled}
          onToggleEnabled={(checked) => update('hush', { ...config.hush, enabled: checked })}
          statusText={config.hush.enabled ? `冷静 ${config.hush.cooldownMinutes ?? 180} 分` : '已关闭'}
          className={detailTab !== 'rhythm' ? 'hidden' : undefined}
        >
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <label className="text-[12px] text-zinc-500">
              检测窗口（秒）
              <input
                type="number"
                min={30}
                max={1800}
                className={NUM_INPUT_CLS}
                value={config.hush.windowSec ?? 180}
                onChange={(e) =>
                  update('hush', { ...config.hush, windowSec: clampNum(e.target.value, 180, 30, 1800, true) })
                }
              />
            </label>
            <label className="text-[12px] text-zinc-500">
              冷静期（分钟）
              <input
                type="number"
                min={10}
                max={10080}
                className={NUM_INPUT_CLS}
                value={config.hush.cooldownMinutes ?? 180}
                onChange={(e) =>
                  update('hush', { ...config.hush, cooldownMinutes: clampNum(e.target.value, 180, 10, 10080, true) })
                }
              />
            </label>
            <label className="text-[12px] text-zinc-500">
              最大消息字数
              <input
                type="number"
                min={6}
                max={80}
                className={NUM_INPUT_CLS}
                value={config.hush.maxMessageChars ?? 24}
                onChange={(e) =>
                  update('hush', { ...config.hush, maxMessageChars: clampNum(e.target.value, 24, 6, 80, true) })
                }
              />
            </label>
          </div>
          <div>
            <span className="mb-1 block text-[12px] text-zinc-500">负反馈触发词</span>
            <TagInput
              values={config.hush.keywords ?? []}
              onChange={(keywords) => update('hush', { ...config.hush, keywords })}
              placeholder="输入触发词后回车，如：闭嘴、别插嘴"
              maxItems={40}
              maxChars={20}
              emptyHint="列表为空时不会匹配任何负反馈词。"
            />
          </div>
        </CollapsibleModule>

        {/* 6. 智能复核闸门 */}
        <CollapsibleModule
          title="智能复核闸门"
          desc="开启后，候选发言可能额外调用模型，发送会话标识和近期文字并产生费用。无法判断时不发言。"
          icon={<ShieldAlert className="size-3.5" />}
          open={openSections.judge}
          onToggleOpen={() => toggleSection('judge')}
          enabled={config.judge.enabled}
          onToggleEnabled={(checked) => update('judge', { ...config.judge, enabled: checked })}
          statusText={config.judge.enabled ? (config.judge.mode === 'risk' ? '风险模式' : '价值模式') : '已关闭'}
          className={detailTab !== 'base' ? 'hidden' : undefined}
        >
          <div className="grid gap-2.5 sm:grid-cols-2">
            <div>
              <span className="mb-1 block text-[12px] text-zinc-500">复核模式</span>
              <Select
                selectSize="sm"
                aria-label="智能复核模式"
                value={config.judge.mode ?? 'worth'}
                onValueChange={(next) =>
                  update('judge', { ...config.judge, mode: next === 'risk' ? 'risk' : 'worth' })
                }
                options={[
                  { value: 'worth', label: '开口价值评估（值得再说）' },
                  { value: 'risk', label: '打扰风险评估（超阈值否决）' },
                ]}
              />
            </div>
            {config.judge.mode === 'risk' && (
              <label className="text-[12px] text-zinc-500">
                最大允许打扰风险（0–5）
                <input
                  type="number"
                  min={0}
                  max={5}
                  step={0.1}
                  className={NUM_INPUT_CLS}
                  value={config.judge.maxRisk ?? 2.5}
                  onChange={(e) =>
                    update('judge', { ...config.judge, maxRisk: clampNum(e.target.value, 2.5, 0, 5) })
                  }
                />
              </label>
            )}
          </div>
          <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-black/[0.06] px-3 py-2 dark:border-white/[0.06]">
            <div>
              <div className="text-[12.5px] font-medium text-zinc-800 dark:text-zinc-100">仅在命中信号时复核</div>
              <div className="text-[12px] text-zinc-500">没有提问、记忆增量或兴趣命中时直接跳过复核，节省闲置开销</div>
            </div>
            <Switch
              size="sm"
              checked={config.judge.gateBySignals !== false}
              onCheckedChange={(checked) => update('judge', { ...config.judge, gateBySignals: checked })}
            />
          </label>
        </CollapsibleModule>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-black/[0.07] bg-white/85 px-4 py-3 dark:border-white/[0.07] dark:bg-[#111419]">
              <span className="text-[12px] text-zinc-400">
                目标空间：{scopeKey ? formatScopeKey(scopeKey).label : '未选择'}
              </span>
              <Button
                variant="brand"
                size="sm"
                loading={saving}
                disabled={!scopeKey || !dirty || conflict}
                onClick={() => { setDetailOpen(false); reviewChanges(); }}
              >
                {saving ? '保存中…' : '核对并保存'}
              </Button>
            </div>
          </aside>
        </div>
      )}

    </section>
  );
}
