import * as React from 'react';
import { Popover } from '@base-ui/react/popover';
import { Check, ChevronDown, Cpu, RotateCcw, Search, SlidersHorizontal, X } from 'lucide-react';
import { cn, formatContextWindow } from '../../lib/utils';
import type { ModelCallParams, ModelsPayload } from '../../types';
import { Badge, Button, fieldBaseClass, Input, Slider } from './primitives';
/* -------------------------------------------------------------------------- */
/* Particle: ModelPicker (AstrBot-style Friendly Model Selector + Params)     */
/* -------------------------------------------------------------------------- */

export interface ModelPickerProps {
  value?: { uid?: string; params?: ModelCallParams };
  onChange: (val: { uid: string; params?: ModelCallParams }) => void;
  modelsData: ModelsPayload;
  filter?: { vision?: boolean; tools?: boolean; embedding?: boolean; decision?: boolean };
  placeholder?: string;
  ariaLabel?: string;
  /** 设置后仅能选择指定的目录项，手动输入和键盘确认也受同一限制。 */
  allowedUids?: ReadonlySet<string>;
  excludeUid?: string;
  showParams?: boolean;
  disabled?: boolean;
  className?: string;
}

interface EffectiveModelItem {
  uid: string;
  endpointId: string;
  modelId: string;
  contextWindow?: number;
  defaultParams?: ModelCallParams;
  capabilities: {
    vision: boolean;
    tools: boolean;
    jsonMode: boolean;
    reasoning: boolean;
    embedding: boolean;
    decision?: boolean;
  };
}

function getEffectiveModelList(
  modelsData: ModelsPayload,
  filter?: { vision?: boolean; tools?: boolean; embedding?: boolean; decision?: boolean },
): { groups: Array<{ endpointId: string; protocol?: string; models: EffectiveModelItem[] }>; byUid: Map<string, EffectiveModelItem> } {
  const endpoints = modelsData?.endpoints?.endpoints ?? [];
  const endpointProto = new Map(endpoints.map((ep) => [ep.id, ep.protocol]));
  const catalog = modelsData?.catalog ?? {};
  const overrides = modelsData?.overrides ?? {};

  const byUid = new Map<string, EffectiveModelItem>();
  const grouped = new Map<string, EffectiveModelItem[]>();

  for (const ep of endpoints) {
    if (ep.enabled !== false && ep.id) {
      grouped.set(ep.id, []);
    }
  }

  for (const [key, entry] of Object.entries(catalog)) {
    if (!entry?.endpointId || !entry.modelId || entry.uid !== key || key !== `${entry.endpointId}/${entry.modelId}`) continue;
    const { uid, endpointId, modelId } = entry;
    const ov = overrides[uid];
    if (ov?.enabled === false) continue;
    if (!grouped.has(endpointId)) continue;

    const caps = {
      vision: Boolean(ov?.capabilities?.vision ?? entry.capabilities?.vision),
      tools: Boolean(ov?.capabilities?.tools ?? entry.capabilities?.tools),
      jsonMode: Boolean(ov?.capabilities?.jsonMode ?? entry.capabilities?.jsonMode),
      reasoning: Boolean(ov?.capabilities?.reasoning ?? entry.capabilities?.reasoning),
      embedding: Boolean(ov?.capabilities?.embedding ?? entry.capabilities?.embedding),
      decision: Boolean(ov?.capabilities?.decision ?? entry.capabilities?.decision),
    };

    const item: EffectiveModelItem = {
      uid,
      endpointId,
      modelId,
      contextWindow: entry.contextWindow,
      // 目录默认参数 < 模型覆盖默认参数（与 llm-router 的参数优先级一致），仅用于展示/继承提示
      ...((entry.defaultParams || ov?.defaultParams)
        ? { defaultParams: { ...(entry.defaultParams ?? {}), ...(ov?.defaultParams ?? {}) } }
        : {}),
      capabilities: caps,
    };
    byUid.set(uid, item);

    if (filter?.vision && !caps.vision) continue;
    if (filter?.tools && !caps.tools) continue;
    if (filter?.embedding !== undefined && caps.embedding !== filter.embedding) continue;
    if (filter?.decision !== undefined && caps.decision !== filter.decision) continue;

    const list = grouped.get(endpointId) ?? [];
    list.push(item);
    grouped.set(endpointId, list);
  }

  const groups: Array<{ endpointId: string; protocol?: string; models: EffectiveModelItem[] }> = [];
  for (const [endpointId, models] of grouped.entries()) {
    if (models.length === 0) continue;
    models.sort((a, b) => a.modelId.localeCompare(b.modelId));
    groups.push({ endpointId, protocol: endpointProto.get(endpointId), models });
  }
  return { groups, byUid };
}

function CapabilityBadges({
  caps,
  contextWindow,
}: {
  caps: EffectiveModelItem['capabilities'];
  contextWindow?: number;
}) {
  const ctxText = formatContextWindow(contextWindow);
  return (
    <span className="flex flex-wrap items-center gap-1">
      {ctxText && (
        <Badge variant="outline" size="xs" className="font-mono">
          {ctxText}
        </Badge>
      )}
      {caps.vision && (
        <Badge variant="info" size="xs">
          Vision
        </Badge>
      )}
      {caps.tools && (
        <Badge variant="secondary" size="xs">
          Tools
        </Badge>
      )}
      {caps.reasoning && (
        <Badge variant="warning" size="xs">
          Reasoning
        </Badge>
      )}
      {caps.jsonMode && (
        <Badge variant="outline" size="xs">
          JSON
        </Badge>
      )}
      {caps.embedding && (
        <Badge variant="success" size="xs">
          Embed
        </Badge>
      )}
      {caps.decision && (
        <Badge variant="warning" size="xs">
          决策模型
        </Badge>
      )}
    </span>
  );
}

/** 思考程度的通用快捷档（provider-specific：其他档位可在输入框自定义）。 */
export const REASONING_EFFORT_PRESETS = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const;
/** 与后端 models-store 校验保持一致：思考程度最多 32 字符。 */
export const MAX_REASONING_EFFORT_LENGTH = 32;

export interface ReasoningEffortPickerProps {
  value?: string;
  onChange: (next: string | undefined) => void;
  className?: string;
  /** value 为空时展示的继承提示（例如「继承模型目录默认 high」）。 */
  inheritedHint?: string;
}

/**
 * 思考程度选择器（AstrBot 式）：minimal…xhigh 快捷档 + 自定义输入。
 *
 * `reasoningEffort` 在 contracts 里是 provider-specific 字符串（OpenAI 支持
 * minimal/none，Anthropic 用 low/medium/high 映射推理预算，自建网关可能自定义），
 * 所以这里不做白名单，只限制非空与 ≤32 字符（与后端校验一致）。
 */
export function ReasoningEffortPicker({
  value,
  onChange,
  className,
  inheritedHint,
}: ReasoningEffortPickerProps) {
  const current = value ?? '';
  const presetLabels: Record<(typeof REASONING_EFFORT_PRESETS)[number], string> = {
    minimal: 'minimal 极简',
    low: 'low 快速',
    medium: 'medium 均衡',
    high: 'high 深入',
    xhigh: 'xhigh 极深',
  };
  return (
    <div className={cn('space-y-1', className)}>
      <div className="flex flex-wrap items-center gap-1" role="group" aria-label="思考程度快捷档">
        <button
          type="button"
          onClick={() => onChange(undefined)}
          aria-pressed={current === ''}
          className={cn(
            'rounded-md border px-2 py-1 text-[12px] font-medium transition-colors cursor-pointer',
            current === ''
              ? 'border-zinc-900 bg-zinc-900 text-zinc-50 dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-950'
              : 'border-zinc-200 text-zinc-500 hover:text-zinc-900 dark:border-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-100',
          )}
        >
          默认
        </button>
        {REASONING_EFFORT_PRESETS.map((preset) => {
          const active = current === preset;
          return (
            <button
              key={preset}
              type="button"
              onClick={() => onChange(preset)}
              aria-pressed={active}
              className={cn(
                'rounded-md border px-2 py-1 text-[12px] font-medium transition-colors cursor-pointer',
                active
                  ? 'border-zinc-900 bg-zinc-900 text-zinc-50 dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-950'
                  : 'border-zinc-200 text-zinc-500 hover:text-zinc-900 dark:border-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-100',
              )}
            >
              {presetLabels[preset]}
            </button>
          );
        })}
      </div>
      <Input
        inputSize="sm"
        value={current}
        maxLength={MAX_REASONING_EFFORT_LENGTH}
        placeholder="自定义档位（如 none / max）"
        aria-label="自定义思考程度"
        className="font-mono"
        onChange={(event) => {
          const next = event.target.value;
          onChange(next.trim() === '' ? undefined : next);
        }}
        onBlur={(event) => {
          const trimmed = event.target.value.trim();
          if (trimmed !== event.target.value) onChange(trimmed === '' ? undefined : trimmed);
        }}
      />
      <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
        {current ? `当前档位：${current}` : (inheritedHint ?? '留空 = 继承模型目录/角色默认')}
        。minimal/low/medium/high/xhigh 是通用快捷档；不同服务商可能支持其他档位（如 none、max），仅对支持思考的模型生效。
      </p>
    </div>
  );
}

export function ModelPicker({
  value,
  onChange,
  modelsData,
  filter,
  ariaLabel,
  allowedUids,
  excludeUid,
  placeholder = '选择模型或手动输入 endpointId/modelId',
  showParams = true,
  disabled = false,
  className,
}: ModelPickerProps) {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [paramsOpen, setParamsOpen] = React.useState(false);

  const currentUid = value?.uid ?? '';
  const currentParams = value?.params ?? {};
  const hasCustomParams =
    currentParams.temperature !== undefined ||
    currentParams.maxTokens !== undefined ||
    currentParams.topP !== undefined ||
    currentParams.reasoningEffort !== undefined;

  // 路由页同时展示十二个选择器，打开时再对候选进行分组和排序。
  const needList = open || !allowedUids;
  const { groups, byUid } = React.useMemo(
    () => needList ? getEffectiveModelList(modelsData, filter) : { groups: [], byUid: new Map<string, EffectiveModelItem>() },
    [needList, modelsData, filter?.vision, filter?.tools, filter?.embedding, filter?.decision],
  );

  const selectedEntry = currentUid ? byUid.get(currentUid) : undefined;

  const filteredGroups = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q && !allowedUids && !excludeUid) return groups;
    return groups
      .map((g) => ({
        ...g,
        models: g.models.filter(({ uid }) => uid !== excludeUid &&
          (!allowedUids || allowedUids.has(uid)) && uid.toLowerCase().includes(q)),
      }))
      .filter((g) => g.models.length > 0);
  }, [groups, query, allowedUids, excludeUid]);

  const emitChange = (nextUid: string, nextParams?: ModelCallParams) => {
    const cleaned: ModelCallParams = {};
    if (nextParams) {
      if (typeof nextParams.temperature === 'number' && Number.isFinite(nextParams.temperature)) {
        cleaned.temperature = nextParams.temperature;
      }
      if (typeof nextParams.maxTokens === 'number' && Number.isFinite(nextParams.maxTokens) && nextParams.maxTokens > 0) {
        cleaned.maxTokens = Math.floor(nextParams.maxTokens);
      }
      if (typeof nextParams.topP === 'number' && Number.isFinite(nextParams.topP)) {
        cleaned.topP = nextParams.topP;
      }
      if (nextParams.reasoningEffort) {
        cleaned.reasoningEffort = nextParams.reasoningEffort;
      }
    }
    onChange({
      uid: nextUid,
      ...(Object.keys(cleaned).length > 0 ? { params: cleaned } : {}),
    });
  };

  const updateParam = <K extends keyof ModelCallParams>(key: K, val: ModelCallParams[K] | undefined) => {
    const next: ModelCallParams = { ...currentParams };
    if (val === undefined) {
      delete next[key];
    } else {
      next[key] = val;
    }
    emitChange(currentUid, next);
  };

  const selectModel = (uid: string) => {
    if (disabled || (uid && (uid === excludeUid || (allowedUids && !allowedUids.has(uid))))) return;
    emitChange(uid, currentParams);
    setOpen(false);
    setQuery('');
  };

  return (
    <div className={cn('space-y-2', className)}>
      <div className="flex items-center gap-1.5">
        <Popover.Root open={open} onOpenChange={setOpen}>
          <Popover.Trigger
            disabled={disabled}
            aria-label={ariaLabel}
            title={currentUid || placeholder}
            className={cn(
              fieldBaseClass,
              'flex h-9 min-w-0 flex-1 items-center justify-between gap-2 px-3 text-left text-[13px] cursor-pointer',
              !currentUid && 'text-zinc-400 dark:text-zinc-500',
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              <Cpu className="size-3.5 shrink-0 text-zinc-400" />
              {currentUid ? (
                <span className="truncate font-mono text-zinc-900 dark:text-zinc-100">
                  {currentUid}
                </span>
              ) : (
                <span className="truncate">{placeholder}</span>
              )}
            </span>
            <span className="flex shrink-0 items-center gap-1">
              {selectedEntry && !allowedUids && (
                <span className="hidden sm:inline-flex">
                  <CapabilityBadges
                    caps={selectedEntry.capabilities}
                    contextWindow={selectedEntry.contextWindow}
                  />
                </span>
              )}
              <ChevronDown className="size-3.5 text-zinc-400" />
            </span>
          </Popover.Trigger>

          <Popover.Portal>
            <Popover.Positioner align="start" sideOffset={6} className="z-50">
              <Popover.Popup className="coss-popup-transition w-[min(92vw,420px)] rounded-xl border border-black/[0.08] bg-white p-2 shadow-[0_16px_40px_-8px_rgba(9,9,11,0.18)] outline-none dark:border-white/[0.1] dark:bg-zinc-900 dark:shadow-[0_16px_40px_-8px_rgba(0,0,0,0.72)]">
                <div className="relative mb-2">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
                  <input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing && query.trim()) {
                        e.preventDefault();
                        selectModel(query.trim());
                      }
                    }}
                    placeholder={allowedUids ? '搜索可选模型或提供商' : '搜索已发现模型，或输入自定义 endpoint/model...'}
                    autoFocus
                    className={cn(fieldBaseClass, 'h-8 pl-8 pr-2.5 text-[13px] font-mono')}
                  />
                </div>

                <div className="max-h-64 overflow-y-auto space-y-2 pr-0.5">
                  {!allowedUids && query.trim() && !byUid.has(query.trim()) && (
                    <button
                      type="button"
                      onClick={() => selectModel(query.trim())}
                      className="flex w-full items-center justify-between gap-2 rounded-lg border border-dashed border-zinc-300 bg-zinc-50 px-2.5 py-2 text-left text-[13px] hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800/50 dark:hover:bg-zinc-800 cursor-pointer"
                    >
                      <span className="truncate">
                        使用自定义模型 UID:{' '}
                        <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                          {query.trim()}
                        </span>
                      </span>
                      <Badge variant="info" size="xs">
                        手动输入
                      </Badge>
                    </button>
                  )}

                  {filteredGroups.length === 0 ? (
                    <div className="py-6 text-center text-[13px] text-zinc-400">
                      {allowedUids
                        ? (query.trim() ? '没有匹配的可选模型' : '没有其他可选模型，请检查提供商、启用状态和模型能力。')
                        : groups.length === 0
                          ? '尚未发现模型。请先在「模型提供商」探测端点，或直接上方输入 endpointId/modelId 并回车。'
                          : '无匹配模型，按回车可直接使用当前输入的自定义 UID'}
                    </div>
                  ) : (
                    filteredGroups.map((group) => (
                      <div key={group.endpointId} className="space-y-0.5">
                        <div className="flex items-center justify-between px-2 py-1 text-[12px] font-semibold uppercase tracking-wider text-zinc-400">
                          <span>{group.endpointId}</span>
                          {group.protocol && <span className="font-mono">{group.protocol}</span>}
                        </div>
                        {group.models.map((m) => {
                          const isSelected = m.uid === currentUid;
                          return (
                            <button
                              key={m.uid}
                              data-model-uid={m.uid}
                              type="button"
                              onClick={() => selectModel(m.uid)}
                              className={cn(
                                'flex w-full flex-col gap-1 rounded-lg px-2.5 py-1.5 text-left transition-colors cursor-pointer',
                                isSelected
                                  ? 'bg-zinc-900/6 text-zinc-950 dark:bg-zinc-100/10 dark:text-zinc-50'
                                  : 'hover:bg-zinc-100/80 dark:hover:bg-zinc-800/70',
                              )}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate font-mono text-[13px] font-medium">
                                  {m.modelId}
                                </span>
                                {isSelected && (
                                  <Check className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                                )}
                              </div>
                              <CapabilityBadges
                                caps={m.capabilities}
                                contextWindow={m.contextWindow}
                              />
                              {m.defaultParams?.reasoningEffort && (
                                <span className="text-[12px] text-zinc-400">
                                  默认思考：{m.defaultParams.reasoningEffort}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    ))
                  )}
                </div>

                {currentUid && (
                  <div className="mt-2 flex items-center justify-between border-t border-zinc-100 pt-2 dark:border-zinc-800">
                    <span className="text-[12px] text-zinc-400 truncate font-mono">{currentUid}</span>
                    <button
                      type="button"
                      onClick={() => selectModel('')}
                      className="text-[12px] text-zinc-500 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                    >
                      清空选择
                    </button>
                  </div>
                )}
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>

        {currentUid && !disabled && (
          <Button
            variant="ghost"
            size="icon"
            onClick={() => emitChange('', currentParams)}
            title={ariaLabel ? `清除${ariaLabel}` : '清空模型'}
            aria-label={ariaLabel ? `清除${ariaLabel}` : '清空模型'}
            className="h-9 w-8 shrink-0 text-zinc-400 hover:text-zinc-700"
          >
            <X className="size-3.5" />
          </Button>
        )}

        {showParams && (
          <Button
            variant={paramsOpen || hasCustomParams ? 'secondary' : 'outline'}
            size="sm"
            disabled={disabled}
            onClick={() => setParamsOpen((v) => !v)}
            className="h-9 gap-1.5 px-2.5 text-[13px]"
            title="微调模型推理参数"
          >
            <SlidersHorizontal className="size-3.5" />
            <span className="hidden sm:inline">参数</span>
            {hasCustomParams && <span className="size-1.5 rounded-full bg-blue-500" />}
          </Button>
        )}
      </div>

      {showParams && paramsOpen && (
        <div className="rounded-xl border border-zinc-200/90 bg-zinc-50/75 p-3 space-y-3 text-[13px] dark:border-zinc-800 dark:bg-zinc-950/60">
          <div className="flex items-center justify-between">
            <span className="font-medium text-zinc-700 dark:text-zinc-300">模型推理参数微调</span>
            {hasCustomParams && (
              <button
                type="button"
                onClick={() => emitChange(currentUid, undefined)}
                className="inline-flex items-center gap-1 text-[12px] text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 cursor-pointer"
              >
                <RotateCcw className="size-3" />
                重置默认
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {/* Reasoning Effort：快捷档 + 自定义档位（provider-specific 字符串） */}
            <div className="space-y-1 sm:col-span-2">
              <div className="flex items-center justify-between text-[12px]">
                <span className="text-zinc-500">思考程度（reasoningEffort）</span>
                <span className="font-mono text-zinc-800 dark:text-zinc-200">
                  {currentParams.reasoningEffort
                    ?? (selectedEntry?.defaultParams?.reasoningEffort
                      ? `继承默认 ${selectedEntry.defaultParams.reasoningEffort}`
                      : '默认')}
                </span>
              </div>
              <ReasoningEffortPicker
                value={currentParams.reasoningEffort}
                onChange={(next) => updateParam('reasoningEffort', next)}
                inheritedHint={
                  selectedEntry?.defaultParams?.reasoningEffort
                    ? `留空 = 继承模型目录默认 ${selectedEntry.defaultParams.reasoningEffort}`
                    : '留空 = 继承模型目录/角色默认'
                }
              />
            </div>

            {/* Temperature */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[12px]">
                <span className="text-zinc-500">Temperature（温度）</span>
                <span className="font-mono text-zinc-800 dark:text-zinc-200">
                  {currentParams.temperature ?? '默认'}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Slider
                  min={0}
                  max={2}
                  step={0.05}
                  value={currentParams.temperature ?? 0.7}
                  onValueChange={(v) => updateParam('temperature', Number(v.toFixed(2)))}
                  className="flex-1"
                />
                <Input
                  type="number"
                  inputSize="sm"
                  min={0}
                  max={2}
                  step={0.05}
                  placeholder="默认"
                  value={currentParams.temperature ?? ''}
                  onChange={(e) => {
                    const raw = e.target.value;
                    updateParam('temperature', raw === '' ? undefined : Number(raw));
                  }}
                  className="w-18 font-mono"
                />
              </div>
            </div>

            {/* Top P */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[12px]">
                <span className="text-zinc-500">Top P（核采样）</span>
                <span className="font-mono text-zinc-800 dark:text-zinc-200">
                  {currentParams.topP ?? '默认'}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Slider
                  min={0}
                  max={1}
                  step={0.05}
                  value={currentParams.topP ?? 1}
                  onValueChange={(v) => updateParam('topP', Number(v.toFixed(2)))}
                  className="flex-1"
                />
                <Input
                  type="number"
                  inputSize="sm"
                  min={0}
                  max={1}
                  step={0.05}
                  placeholder="默认"
                  value={currentParams.topP ?? ''}
                  onChange={(e) => {
                    const raw = e.target.value;
                    updateParam('topP', raw === '' ? undefined : Number(raw));
                  }}
                  className="w-18 font-mono"
                />
              </div>
            </div>

            {/* 最大输出长度 */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[12px]">
                <span className="text-zinc-500">最大输出长度</span>
                <div className="flex gap-1">
                  {[1024, 2048, 4096, 8192].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => updateParam('maxTokens', preset)}
                      className={cn(
                        'rounded px-1.5 py-0.5 font-mono text-[12px] transition-colors cursor-pointer',
                        currentParams.maxTokens === preset
                          ? 'bg-zinc-900 text-zinc-50 dark:bg-zinc-100 dark:text-zinc-950'
                          : 'bg-zinc-200/70 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-400',
                      )}
                    >
                      {preset / 1024}k
                    </button>
                  ))}
                </div>
              </div>
              <Input
                type="number"
                inputSize="sm"
                min={64}
                step={256}
                placeholder="默认 (如 2048)"
                value={currentParams.maxTokens ?? ''}
                onChange={(e) => {
                  const raw = e.target.value;
                  updateParam('maxTokens', raw === '' ? undefined : Number(raw));
                }}
                className="font-mono"
              />
            </div>

          </div>
        </div>
      )}
    </div>
  );
}
