import * as React from 'react';
import {
  MAX_REASONING_EFFORT_LENGTH,
  Modal,
  Badge,
  Button,
  Input,
  ReasoningEffortPicker,
  Select,
  Switch,
} from '../../components/ui/coss';
import { cn } from '../../lib/utils';
import type { ModelCallParams, ModelCapabilities, ModelQuirks } from '../../types';
import {
  CAPABILITY_METAS,
  MANUAL_MODEL_DEFAULT_CAPABILITIES,
  QUIRK_METAS,
  cleanParams,
} from './format';
import type { ModelEntryInput, ProviderSourceView, ProviderView } from './types';

interface ParamsDraft {
  temperature: string;
  topP: string;
  maxTokens: string;
  /** provider-specific 档位：low/medium/high 是快捷项，也允许自定义字符串。 */
  reasoningEffort: string;
}

function paramsToDraft(params?: ModelCallParams): ParamsDraft {
  return {
    temperature: params?.temperature !== undefined ? String(params.temperature) : '',
    topP: params?.topP !== undefined ? String(params.topP) : '',
    maxTokens: params?.maxTokens !== undefined ? String(params.maxTokens) : '',
    reasoningEffort: params?.reasoningEffort ?? '',
  };
}

function draftToParams(draft: ParamsDraft): ModelCallParams | undefined {
  const out: ModelCallParams = {};
  const temperature = Number(draft.temperature);
  if (draft.temperature.trim() && Number.isFinite(temperature) && temperature >= 0 && temperature <= 2) {
    out.temperature = temperature;
  }
  const topP = Number(draft.topP);
  if (draft.topP.trim() && Number.isFinite(topP) && topP >= 0 && topP <= 1) {
    out.topP = topP;
  }
  const maxTokens = Number(draft.maxTokens);
  if (draft.maxTokens.trim() && Number.isFinite(maxTokens) && maxTokens > 0) {
    out.maxTokens = Math.floor(maxTokens);
  }
  const reasoningEffort = draft.reasoningEffort.trim();
  if (reasoningEffort && reasoningEffort.length <= MAX_REASONING_EFFORT_LENGTH) {
    out.reasoningEffort = reasoningEffort;
  }
  return cleanParams(out);
}

export interface ProviderModelDialogProps {
  open: boolean;
  mode: 'add' | 'edit';
  sourceId: string;
  allowSourceChange?: boolean;
  sourceOptions?: ProviderSourceView[];
  defaultModelId?: string;
  provider?: ProviderView | null;
  initialCapabilities?: ModelCapabilities;
  initialContextWindow?: number;
  saving: boolean;
  onClose: () => void;
  onSubmit: (input: ModelEntryInput) => Promise<boolean>;
}

/**
 * 添加 / 编辑模型。
 *
 * - 新增与手动条目：保存写入 `model-catalog.json`（`manual:true`），可编辑上下文长度。
 * - 自动探测条目：能力/兼容参数/默认参数写入覆盖层，自动探测结果本身不被改写；
 *   上下文长度由探测结果决定，这里只读展示原因。
 */
export function ProviderModelDialog({
  open,
  mode,
  sourceId,
  allowSourceChange = false,
  sourceOptions = [],
  defaultModelId = '',
  provider,
  initialCapabilities,
  initialContextWindow,
  saving,
  onClose,
  onSubmit,
}: ProviderModelDialogProps) {
  const [pickedSourceId, setPickedSourceId] = React.useState(sourceId);
  const [modelId, setModelId] = React.useState('');
  const [capabilities, setCapabilities] = React.useState<ModelCapabilities>(() => ({
    ...MANUAL_MODEL_DEFAULT_CAPABILITIES,
  }));
  const [contextWindow, setContextWindow] = React.useState('');
  const [params, setParams] = React.useState<ParamsDraft>(() => paramsToDraft());
  const [quirks, setQuirks] = React.useState<ModelQuirks>({});
  const [formError, setFormError] = React.useState('');

  React.useEffect(() => {
    if (!open) return;
    setFormError('');
    if (mode === 'edit' && provider) {
      setPickedSourceId(provider.sourceId);
      setModelId(provider.model);
      setCapabilities({ ...provider.effectiveCapabilities });
      setContextWindow(provider.contextWindow ? String(provider.contextWindow) : '');
      setParams(paramsToDraft(provider.defaultParams));
      setQuirks({ ...provider.quirks });
    } else {
      setPickedSourceId(sourceId);
      setModelId(defaultModelId);
      setCapabilities({ ...(initialCapabilities ?? MANUAL_MODEL_DEFAULT_CAPABILITIES) });
      setContextWindow(initialContextWindow ? String(initialContextWindow) : '');
      setParams(paramsToDraft());
      setQuirks({});
    }
  }, [open, mode, provider, sourceId, defaultModelId]);

  const isAutoEdit = mode === 'edit' && Boolean(provider) && !provider?.manual;
  const trimmedModelId = modelId.trim();
  const uid = pickedSourceId && trimmedModelId ? `${pickedSourceId}/${trimmedModelId}` : '';

  const toggleCapability = (key: keyof ModelCapabilities) => {
    setCapabilities((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const toggleQuirk = (key: keyof ModelQuirks) => {
    setQuirks((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleSubmit = async () => {
    if (!uid) {
      setFormError('请先选择提供商并填写模型 ID，再点保存');
      return;
    }
    const paramsValue = draftToParams(params);
    if (params.temperature.trim() && paramsValue?.temperature === undefined) {
      setFormError('温度需要是 0 到 2 之间的数字，请修改后再保存');
      return;
    }
    if (params.topP.trim() && paramsValue?.topP === undefined) {
      setFormError('Top P 需要是 0 到 1 之间的数字，请修改后再保存');
      return;
    }
    if (params.maxTokens.trim() && paramsValue?.maxTokens === undefined) {
      setFormError('最大输出长度需要是正整数，请修改后再保存');
      return;
    }
    let context: number | undefined;
    if (!isAutoEdit && contextWindow.trim()) {
      const parsed = Number(contextWindow);
      if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
        setFormError('上下文长度需要是正整数，请修改后再保存');
        return;
      }
      context = parsed;
    }
    setFormError('');
    const ok = await onSubmit({
      uid,
      capabilities,
      quirks,
      ...(paramsValue ? { defaultParams: paramsValue } : {}),
      ...(context !== undefined ? { contextWindow: context } : {}),
    });
    if (ok) onClose();
  };

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={mode === 'add' ? '添加模型' : '编辑模型能力'}
      description={
        isAutoEdit
          ? '该模型由上游自动探测得到：这里保存的是能力覆盖，不会改写探测结果'
          : '手动模型会写入模型库，之后可在任务路由里直接选择'
      }
      size="lg"
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button variant="default" size="sm" loading={saving} onClick={() => void handleSubmit()}>
            保存模型
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {mode === 'add' && allowSourceChange ? (
            <div className="space-y-1">
              <label className="text-[12px] font-medium text-zinc-500 dark:text-zinc-400">提供商</label>
              <Select
                selectSize="sm"
                value={pickedSourceId}
                onChange={(event) => setPickedSourceId(event.target.value)}
                options={
                  sourceOptions.length > 0
                    ? sourceOptions.map((source) => ({ value: source.id, label: source.id }))
                    : [{ value: '', label: '暂无已保存的提供商' }]
                }
              />
            </div>
          ) : (
            <div className="space-y-1">
              <span className="text-[12px] font-medium text-zinc-500 dark:text-zinc-400">提供商</span>
              <div className="rounded-lg border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 font-mono text-[13px] dark:border-zinc-800 dark:bg-zinc-950/50">
                {pickedSourceId || '—'}
              </div>
            </div>
          )}
          <div className="space-y-1">
            <label className="text-[12px] font-medium text-zinc-500 dark:text-zinc-400">
              模型 ID（上游接口里的 model 名称）
            </label>
            <Input
              inputSize="sm"
              value={modelId}
              disabled={mode === 'edit'}
              onChange={(event) => setModelId(event.target.value)}
              placeholder="例如 gpt-4o-mini / deepseek-chat"
              className="font-mono"
            />
          </div>
        </div>

        <div className="rounded-lg border border-zinc-200/80 bg-zinc-50/70 px-3 py-2 dark:border-zinc-800 dark:bg-zinc-950/50">
          <span className="text-[12px] text-zinc-400">保存后的模型标识（任务路由里显示这个）</span>
          <div className="break-all font-mono text-[13px] text-zinc-900 dark:text-zinc-100">
            {uid || '填写后显示完整模型标识'}
          </div>
        </div>

        <div className="space-y-2">
          <span className="text-[13px] font-medium text-zinc-700 dark:text-zinc-200">模型能力</span>
          <div className="flex flex-wrap gap-1.5">
            {CAPABILITY_METAS.map((capability) => {
              const active = Boolean(capabilities[capability.key]);
              return (
                <button
                  key={capability.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggleCapability(capability.key)}
                  className={cn(
                    'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[12px] font-medium transition-[background-color,border-color,color,box-shadow,opacity,transform] cursor-pointer select-none',
                    active
                      ? 'border-zinc-900/20 bg-zinc-900 text-zinc-50 dark:border-zinc-100/20 dark:bg-zinc-100 dark:text-zinc-950'
                      : 'border-zinc-200 bg-transparent text-zinc-400 hover:border-zinc-300 hover:text-zinc-600 dark:border-zinc-800 dark:text-zinc-500 dark:hover:text-zinc-300',
                  )}
                >
                  {capability.label}
                  <span className="hidden font-mono text-[12px] opacity-70 sm:inline">{capability.short}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <label className="text-[12px] font-medium text-zinc-500 dark:text-zinc-400">
              上下文长度（可留空）
            </label>
            <Input
              type="number"
              inputSize="sm"
              min={1}
              step={1024}
              value={contextWindow}
              disabled={isAutoEdit}
              onChange={(event) => setContextWindow(event.target.value)}
              placeholder={isAutoEdit ? '由自动探测结果决定' : '例如 128000'}
              className="font-mono"
            />
            {isAutoEdit && (
              <p className="text-[12px] text-zinc-400">自动探测模型的上下文长度随探测更新，不在这里手改</p>
            )}
          </div>
          <div className="space-y-1">
            <label className="text-[12px] font-medium text-zinc-500 dark:text-zinc-400">
              默认思考程度
            </label>
            <ReasoningEffortPicker
              value={params.reasoningEffort || undefined}
              onChange={(next) =>
                setParams((prev) => ({ ...prev, reasoningEffort: next ?? '' }))
              }
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="space-y-1">
            <label className="text-[12px] font-medium text-zinc-500 dark:text-zinc-400">温度</label>
            <Input
              type="number"
              inputSize="sm"
              min={0}
              max={2}
              step={0.05}
              value={params.temperature}
              onChange={(event) =>
                setParams((prev) => ({ ...prev, temperature: event.target.value }))
              }
              placeholder="默认 0.7"
              className="font-mono"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[12px] font-medium text-zinc-500 dark:text-zinc-400">Top P</label>
            <Input
              type="number"
              inputSize="sm"
              min={0}
              max={1}
              step={0.05}
              value={params.topP}
              onChange={(event) => setParams((prev) => ({ ...prev, topP: event.target.value }))}
              placeholder="默认"
              className="font-mono"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[12px] font-medium text-zinc-500 dark:text-zinc-400">
              最大输出长度
            </label>
            <Input
              type="number"
              inputSize="sm"
              min={1}
              step={256}
              value={params.maxTokens}
              onChange={(event) => setParams((prev) => ({ ...prev, maxTokens: event.target.value }))}
              placeholder="默认 2048"
              className="font-mono"
            />
          </div>
        </div>

        <details className="rounded-xl border border-zinc-200/80 bg-zinc-50/60 px-3 py-2 dark:border-zinc-800 dark:bg-zinc-950/50">
          <summary className="cursor-pointer select-none text-[12px] font-medium text-zinc-600 dark:text-zinc-300">
            兼容参数（上游返回 400 时再打开）
            <Badge variant="outline" size="xs" className="ml-2">
              高级
            </Badge>
          </summary>
          <div className="mt-2 space-y-2">
            {QUIRK_METAS.map((quirk) => (
              <div key={quirk.key} className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[12px] text-zinc-700 dark:text-zinc-200">{quirk.label}</div>
                  <div className="text-[12px] text-zinc-400">{quirk.hint}</div>
                </div>
                <Switch
                  size="sm"
                  checked={Boolean(quirks[quirk.key])}
                  onCheckedChange={() => toggleQuirk(quirk.key)}
                  aria-label={quirk.label}
                />
              </div>
            ))}
          </div>
        </details>

        {formError && <p className="text-[12px] text-red-600 dark:text-red-400">{formError}</p>}
      </div>
    </Modal>
  );
}
