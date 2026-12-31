import * as React from 'react';
import {
  AlertTriangle,
  Check,
  Database,
  Image as ImageIcon,
  Info,
  RefreshCw,
  RotateCcw,
  Save,
  Sparkles,
} from 'lucide-react';
import {
  Badge,
  Button,
  Input,
  ModelPicker,
  Select,
  Switch,
} from '../../components/ui/coss';
import { cn } from '../../lib/utils';
import type { EmbedProfileEntry, ModelsPayload, RoleRouteConfig } from '../../types';
import type { RolesSnapshot } from './types';
import * as modelsApi from './api';
import {
  BUILTIN_TEXT_PROFILE,
  CUSTOM_TEXT_PROFILE,
  DEFAULT_VISION_PROFILE,
  GEMMA_TEXT_PROFILE,
  GEMMA_VISION_PROFILE,
  backendErrorCopy,
  cloneEmbedDraft,
  detectTextProfilePreset,
  sanitizeRolesForSave,
  type TextProfilePresetKey,
} from './format';

type Toast = (text: string, type?: 'info' | 'error' | 'success') => void;

const EMBED_ROLES = ['embed_text', 'embed_vision'] as const;

export interface EmbeddingEnginePanelProps {
  modelsData: ModelsPayload;
  snapshot: RolesSnapshot;
  onSaved: (snapshot: RolesSnapshot) => Promise<void>;
  showToast: Toast;
}

/**
 * 向量引擎：只负责文本向量 / 视觉向量两套 EmbedProfile 与它们的模型绑定。
 *
 * 与「任务路由」彻底解耦：本页只写 `embedProfiles` 与 `roles.embed_text / embed_vision`，
 * 保存时保留其它对话类角色的原值；「任务路由」页不再渲染任何向量配置，避免两页重复。
 */
export function EmbeddingEnginePanel({
  modelsData,
  snapshot,
  onSaved,
  showToast,
}: EmbeddingEnginePanelProps) {
  const [embedDraft, setEmbedDraft] = React.useState<{
    text?: EmbedProfileEntry;
    vision?: EmbedProfileEntry;
  }>({});
  const [embedRoles, setEmbedRoles] = React.useState<Record<string, RoleRouteConfig>>({});
  const [dirty, setDirty] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [rebuilding, setRebuilding] = React.useState(false);
  const [rebuildResult, setRebuildResult] = React.useState<modelsApi.EmbeddingRebuildResult | null>(null);

  React.useEffect(() => {
    if (dirty) return;
    setEmbedDraft(cloneEmbedDraft(snapshot.embedProfiles));
    setEmbedRoles({
      ...(snapshot.roles.embed_text ? { embed_text: { ...snapshot.roles.embed_text } } : {}),
      ...(snapshot.roles.embed_vision ? { embed_vision: { ...snapshot.roles.embed_vision } } : {}),
    });
  }, [snapshot, dirty]);

  const touch = () => setDirty(true);

  const updateTextProfile = <K extends keyof EmbedProfileEntry>(
    key: K,
    value: EmbedProfileEntry[K],
  ) => {
    setEmbedDraft((prev) => {
      const base = prev.text ?? { ...CUSTOM_TEXT_PROFILE };
      const next: EmbedProfileEntry = { ...base, [key]: value, modality: 'text' };
      if (key === 'dim' && !next.mrl && typeof value === 'number') {
        next.hotDim = value;
        next.coldDim = value;
      }
      if (key === 'mrl' && value === false) {
        next.hotDim = next.dim;
        next.coldDim = next.dim;
      }
      return { ...prev, text: next };
    });
    touch();
  };

  const updateVisionProfile = <K extends keyof EmbedProfileEntry>(
    key: K,
    value: EmbedProfileEntry[K],
  ) => {
    setEmbedDraft((prev) => {
      const base = prev.vision ?? { ...DEFAULT_VISION_PROFILE };
      const next: EmbedProfileEntry = { ...base, [key]: value, modality: 'vision' };
      if (key === 'dim' && !next.mrl && typeof value === 'number') {
        next.hotDim = value;
        next.coldDim = value;
      }
      if (key === 'mrl' && value === false) {
        next.hotDim = next.dim;
        next.coldDim = next.dim;
      }
      return { ...prev, vision: next };
    });
    touch();
  };

  const activeTextPreset = detectTextProfilePreset(embedDraft.text);
  const textProfile: EmbedProfileEntry = embedDraft.text ?? { ...BUILTIN_TEXT_PROFILE };
  const visionProfile = embedDraft.vision;

  const selectTextPreset = (preset: TextProfilePresetKey) => {
    if (preset === activeTextPreset || (dirty && !window.confirm('切换预设将替换当前文本向量配置，继续吗？'))) return;
    setEmbedDraft((prev) => {
      const prevModelUid = prev.text?.modelUid ?? embedRoles.embed_text?.primary ?? '';
      let next: EmbedProfileEntry;
      if (preset === 'builtin') {
        next = { ...BUILTIN_TEXT_PROFILE };
      } else if (preset === 'gemma') {
        next = { ...GEMMA_TEXT_PROFILE, modelUid: prevModelUid };
      } else {
        next = {
          ...CUSTOM_TEXT_PROFILE,
          ...(prev.text && prev.text.id !== BUILTIN_TEXT_PROFILE.id ? prev.text : {}),
          id:
            prev.text?.id &&
            prev.text.id !== BUILTIN_TEXT_PROFILE.id &&
            prev.text.id !== GEMMA_TEXT_PROFILE.id
              ? prev.text.id
              : CUSTOM_TEXT_PROFILE.id,
          modality: 'text',
          modelUid: prevModelUid,
        };
      }
      return { ...prev, text: next };
    });
    touch();
  };

  const toggleVisionProfile = (enabled: boolean) => {
    if (!enabled && dirty && !window.confirm('关闭视觉向量会移除当前配置，继续吗？')) return;
    setEmbedDraft((prev) => {
      if (enabled) {
        const useGemma = activeTextPreset === 'gemma';
        const base = useGemma ? GEMMA_VISION_PROFILE : DEFAULT_VISION_PROFILE;
        return {
          ...prev,
          vision: {
            ...base,
            dim: textProfile.dim || base.dim,
            hotDim: textProfile.mrl ? textProfile.hotDim : textProfile.dim || base.dim,
            coldDim: textProfile.mrl ? textProfile.coldDim : textProfile.dim || base.dim,
            modelUid: embedRoles.embed_vision?.primary || (useGemma ? (textProfile.modelUid ?? '') : ''),
          },
        };
      }
      return { ...prev, vision: undefined };
    });
    touch();
  };

  // 自动在目录里找第一个名字含 embeddinggemma 的向量模型，一键补全图文双绑定。
  const detectedGemmaUid = React.useMemo(() => {
    const entries = Object.values(modelsData.catalog ?? {});
    const found = entries.find((item) => /embeddinggemma/i.test(`${item.uid} ${item.modelId}`));
    return found?.uid ?? '';
  }, [modelsData.catalog]);

  const effectiveTextUid = textProfile.modelUid?.trim() || embedRoles.embed_text?.primary?.trim() || '';
  const effectiveVisionUid =
    visionProfile?.modelUid?.trim() || embedRoles.embed_vision?.primary?.trim() || '';
  const isBuiltinText = activeTextPreset === 'builtin' && !effectiveTextUid;
  const visionDimMismatch = Boolean(visionProfile && visionProfile.dim !== textProfile.dim);
  const multimodalUnifiedReady = Boolean(
    visionProfile &&
      !visionDimMismatch &&
      effectiveVisionUid &&
      (effectiveTextUid || isBuiltinText),
  );

  const applyGemmaMultimodalGuide = () => {
    if (dirty && !window.confirm('应用图文预设将覆盖当前向量修改，继续吗？')) return;
    const targetUid = effectiveTextUid || effectiveVisionUid || detectedGemmaUid;
    setEmbedDraft({
      text: { ...GEMMA_TEXT_PROFILE, modelUid: targetUid },
      vision: { ...GEMMA_VISION_PROFILE, modelUid: targetUid },
    });
    setEmbedRoles((prev) => ({
      ...prev,
      embed_text: { ...(prev.embed_text ?? {}), ...(targetUid ? { primary: targetUid } : {}) },
      embed_vision: { ...(prev.embed_vision ?? {}), ...(targetUid ? { primary: targetUid } : {}) },
    }));
    touch();
    showToast(
      targetUid
        ? `已按 EmbeddingGemma 2（768 维）同步绑定图文向量：${targetUid}，保存后生效`
        : '已切至 EmbeddingGemma 2（768 维）图文预设，请选择模型标识后保存',
      'info',
    );
  };

  const alignVisionDimToText = () => {
    if (!visionProfile) return;
    setEmbedDraft((prev) => {
      if (!prev.vision) return prev;
      return {
        ...prev,
        vision: {
          ...prev.vision,
          dim: textProfile.dim,
          hotDim: prev.vision.mrl ? textProfile.hotDim : textProfile.dim,
          coldDim: prev.vision.mrl ? textProfile.coldDim : textProfile.dim,
        },
      };
    });
    touch();
    showToast(`已将视觉向量维度对齐为 ${textProfile.dim} 维，保存后生效`, 'info');
  };

  const resetDraft = () => {
    if (!window.confirm('撤销此面板的未保存修改？')) return;
    setEmbedDraft(cloneEmbedDraft(snapshot.embedProfiles));
    setEmbedRoles({
      ...(snapshot.roles.embed_text ? { embed_text: { ...snapshot.roles.embed_text } } : {}),
      ...(snapshot.roles.embed_vision ? { embed_vision: { ...snapshot.roles.embed_vision } } : {}),
    });
    setDirty(false);
  };

  const save = async () => {
    setSaving(true);
    try {
      // 只覆盖 embed 角色的绑定，其余任务角色沿用服务端最新快照，避免把路由页的改动抹掉。
      const mergedRoles: Record<string, RoleRouteConfig> = {
        ...snapshot.roles,
        ...embedRoles,
      };
      for (const role of EMBED_ROLES) {
        const binding = mergedRoles[role];
        if (binding && !binding.primary?.trim() && !binding.fallback?.trim() && !binding.params) {
          delete mergedRoles[role];
        }
      }
      const payload = sanitizeRolesForSave(mergedRoles, embedDraft);
      const saved = await modelsApi.saveRoles(payload.roles, payload.embedProfiles);
      await onSaved(saved);
      setDirty(false);
      showToast('向量引擎配置已保存并生效，索引会按新维度自动重建', 'success');
    } catch (err) {
      showToast(backendErrorCopy('保存向量引擎配置失败', '请检查模型引用后重试', err), 'error');
    } finally {
      setSaving(false);
    }
  };

  const rebuildIndex = async () => {
    setRebuilding(true);
    try {
      const result = await modelsApi.rebuildEmbeddingIndex();
      setRebuildResult(result);
      showToast(
        result.ok
          ? `记忆向量索引已重建为 ${result.dimension} 维，历史 claim 回填已触发`
          : `索引重建未生效：${result.index.reason ?? 'sqlite-vec 不可用'}。请检查 sqlite-vec 与当前向量模型配置后重试`,
        result.ok ? 'success' : 'error',
      );
    } catch (err) {
      setRebuildResult(null);
      showToast(backendErrorCopy('重建记忆向量索引失败', '请检查当前向量模型是否可用后重试', err), 'error');
    } finally {
      setRebuilding(false);
    }
  };

  const builtinModels = Object.values(modelsData.catalog ?? {}).filter((model) =>
    /bge-m3/i.test(`${model.uid} ${model.modelId}`),
  );

  return (
    <fieldset disabled={saving} data-config-dirty={dirty || saving} className="min-w-0 space-y-4">
      <div className="flex flex-col gap-2 border-b border-black/[0.07] pb-3 sm:flex-row sm:items-center sm:justify-between dark:border-white/[0.07]">
        <div className="flex items-start gap-2 text-[13px] text-zinc-600 dark:text-zinc-400">
          <Database className="mt-0.5 size-4 shrink-0" />
          <span className="leading-relaxed">
            文本向量驱动记忆与知识库检索，视觉向量驱动以文搜图；两者同维时自动打通图文混合入库。
          </span>
        </div>
        <div className="flex items-center gap-2">
          {dirty && (
            <>
              <Badge variant="warning" size="xs">
                有未保存修改
              </Badge>
              <Button variant="ghost" size="xs" onClick={resetDraft} disabled={saving}>
                <RotateCcw className="size-3.5" />
                撤销
              </Button>
            </>
          )}
          <Button variant="default" size="sm" loading={saving} disabled={!dirty} onClick={() => void save()}>
            <Save className="size-3.5" />
            保存向量引擎
          </Button>
          <Button
            variant="outline"
            size="sm"
            loading={rebuilding}
            onClick={() => void rebuildIndex()}
          >
            <RefreshCw className="size-3.5" />
            重建记忆向量索引
          </Button>
        </div>
      </div>

      {rebuildResult && (
        <div
          className={cn(
            'rounded-xl border px-3 py-2.5 text-[12px]',
            rebuildResult.ok
              ? 'border-teal-200 bg-teal-50/70 text-teal-800 dark:border-teal-900/60 dark:bg-teal-950/30 dark:text-teal-300'
              : 'border-rose-200 bg-rose-50/70 text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/30 dark:text-rose-300',
          )}
        >
          <div className="font-medium">
            {rebuildResult.ok
              ? `记忆向量索引已就绪 · ${rebuildResult.dimension} 维`
              : '记忆向量索引不可用'}
          </div>
          <div className="mt-0.5 opacity-80">
            模型 {rebuildResult.modelId || rebuildResult.profile?.modelUid || '内置'}
            {` · 热/冷表${rebuildResult.index.rebuilt ? '已重建' : rebuildResult.index.created ? '已创建' : '无需变更'}`}
            {` · 回填${rebuildResult.backfill.running ? '运行中' : '已触发'} · ${rebuildResult.latencyMs}ms`}
            {rebuildResult.index.reason ? ` · ${rebuildResult.index.reason}` : ''}
          </div>
        </div>
      )}

      {/* 文本向量 */}
      <section className="space-y-3 border-t border-black/[0.07] pt-5 dark:border-white/[0.07]">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 className="kenshio-section-title flex items-center gap-2">
              <Database className="size-4 text-zinc-400" />
              文本向量配置
            </h2>
            <p className="mt-1 text-[12px] text-zinc-500 dark:text-zinc-400">
              换模型或换维度后索引会自动重建；内置 bge-m3 开箱即用，无需外部接口
            </p>
          </div>
          <span className="font-mono text-[12px] text-zinc-400">
            {textProfile.id} · {textProfile.dim} 维
          </span>
        </div>
        <div className="space-y-4">
          <div className="border-y border-black/[0.07] dark:border-white/[0.07]">
            {[
              {
                key: 'builtin' as TextProfilePresetKey,
                title: '内置 bge-m3',
                hint: '默认 · 开箱即用 · 1024 维 · 8192 上下文',
                summary: '在本机进程内运行，本地量化存储，零外部依赖。',
              },
              {
                key: 'gemma' as TextProfilePresetKey,
                title: 'EmbeddingGemma 2',
                hint: '推荐 · 图文同空间 · 768 维 · 可截断到 512 / 256',
                summary: '支持自动截断与检索前缀，与视觉向量共用同一空间。',
              },
              {
                key: 'custom' as TextProfilePresetKey,
                title: '自定义端点',
                hint: '任意维度 · 可选截断 · 自定义前缀',
                summary: '对接 OpenAI / Gemini / Ollama 等远程或本地向量模型。',
              },
            ].map((option) => {
              const selected = activeTextPreset === option.key;
              return (
                <button
                  key={option.key}
                  type="button"
                  onClick={() => selectTextPreset(option.key)}
                  className={cn(
                    'flex w-full cursor-pointer items-start gap-3 border-b border-black/[0.06] px-1 py-3 text-left transition-colors last:border-b-0 dark:border-white/[0.06]',
                    selected ? 'bg-black/[0.02] dark:bg-white/[0.03]' : 'hover:bg-black/[0.015] dark:hover:bg-white/[0.02]',
                  )}
                >
                  <span
                    className={cn(
                      'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border',
                      selected
                        ? 'border-[var(--coss-brand)] bg-[var(--coss-brand)] text-[var(--coss-brand-btn-fg)]'
                        : 'border-zinc-300 dark:border-zinc-600',
                    )}
                  >
                    {selected && <Check className="size-2.5" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="text-[13.5px] font-semibold text-zinc-900 dark:text-zinc-100">
                        {option.title}
                      </span>
                      <span className="text-[12px] text-zinc-400">{option.hint}</span>
                    </span>
                    <span className="mt-0.5 block text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                      {option.summary}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>

          {activeTextPreset === 'builtin' ? (
            <p className="flex items-start gap-2 border-t border-black/[0.06] pt-3 text-[12px] leading-relaxed text-zinc-500 dark:border-white/[0.06] dark:text-zinc-400">
              <Check className="mt-0.5 size-3.5 shrink-0 text-[var(--coss-brand-fg)]" />
              内置引擎在本地运行，无需外部接口。模型权重随镜像提供，首次向量化时自动加载；
              {builtinModels.length > 0
                ? ` 目录中另有 ${builtinModels.length} 个同名端点模型可选。`
                : ' 可在「系统设置」配置下载加速。'}
            </p>
          ) : (
            <div className="space-y-4 border-t border-black/[0.06] pt-4 dark:border-white/[0.06]">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div className="space-y-1.5">
                  <label className="text-[12.5px] font-medium text-zinc-700 dark:text-zinc-200">
                    向量模型（留空则使用内置模型）
                  </label>
                  <ModelPicker
                    value={{ uid: textProfile.modelUid ?? '' }}
                    onChange={(value) => updateTextProfile('modelUid', value.uid)}
                    modelsData={modelsData}
                    filter={{ embedding: true }}
                    showParams={false}
                    placeholder={
                      activeTextPreset === 'gemma'
                        ? '例如 ollama/embeddinggemma 或 llamacpp/embeddinggemma'
                        : '选择或输入向量模型标识'
                    }
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-[12.5px] font-medium text-zinc-700 dark:text-zinc-200">
                    配置 ID
                  </label>
                  <Input
                    inputSize="sm"
                    value={textProfile.id}
                    disabled={activeTextPreset === 'gemma'}
                    onChange={(event) => updateTextProfile('id', event.target.value)}
                    className="font-mono"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {[
                  { label: '原始维度', key: 'dim' as const, min: 32 },
                  { label: '热表维度', key: 'hotDim' as const, min: 32 },
                  { label: '冷表维度', key: 'coldDim' as const, min: 32 },
                ].map((field) => (
                  <div key={field.key} className="space-y-1">
                    <label className="text-[12px] text-zinc-500">{field.label}</label>
                    <Input
                      type="number"
                      inputSize="sm"
                      min={field.min}
                      disabled={field.key !== 'dim' && !textProfile.mrl}
                      value={textProfile[field.key]}
                      onChange={(event) =>
                        updateTextProfile(field.key, Number(event.target.value) || textProfile.dim)
                      }
                      className="font-mono"
                    />
                  </div>
                ))}
                <div className="space-y-1">
                  <label className="text-[12px] text-zinc-500">冷表存储</label>
                  <Select
                    selectSize="sm"
                    value={textProfile.coldType}
                    onChange={(event) =>
                      updateTextProfile('coldType', event.target.value as 'int8' | 'float')
                    }
                    options={[
                      { value: 'int8', label: 'int8（省空间）' },
                      { value: 'float', label: 'float（全精度）' },
                    ]}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 items-end gap-3 md:grid-cols-3">
                <div className="flex items-center justify-between rounded-lg border border-zinc-200 bg-white px-3 py-2.5 dark:border-zinc-800 dark:bg-zinc-900">
                  <div>
                    <div className="text-[12.5px] font-medium">弹性截断</div>
                    <div className="text-[12px] text-zinc-400">允许热 / 冷表使用不同维度</div>
                  </div>
                  <Switch
                    size="sm"
                    checked={textProfile.mrl}
                    onCheckedChange={(checked) => updateTextProfile('mrl', checked)}
                    aria-label="启用弹性截断"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[12px] text-zinc-500">最大输入长度</label>
                  <Input
                    type="number"
                    inputSize="sm"
                    min={128}
                    value={textProfile.maxTokens}
                    onChange={(event) =>
                      updateTextProfile('maxTokens', Number(event.target.value) || 2048)
                    }
                    className="font-mono"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[12px] text-zinc-500">查询前缀</label>
                  <Input
                    inputSize="sm"
                    value={textProfile.queryPrefix}
                    onChange={(event) => updateTextProfile('queryPrefix', event.target.value)}
                    className="font-mono"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label className="text-[12px] text-zinc-500">文档前缀</label>
                <Input
                  inputSize="sm"
                  value={textProfile.docPrefix}
                  onChange={(event) => updateTextProfile('docPrefix', event.target.value)}
                  className="font-mono"
                />
              </div>
            </div>
          )}
        </div>
      </section>

      {/* 视觉向量 + EmbeddingGemma 2 图文同空间 */}
      <section className="space-y-3 border-t border-black/[0.07] pt-5 dark:border-white/[0.07]">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="kenshio-section-title flex items-center gap-2">
              <ImageIcon className="size-4 text-zinc-400" />
              视觉向量配置
              <span className="text-[12px] font-normal text-zinc-400">可选</span>
            </h2>
            <p className="mt-1 text-[12px] text-zinc-500 dark:text-zinc-400">
              把图片转成向量，支持以文搜图、以图搜图；与文本向量同维时打通图文混合入库
            </p>
          </div>
          <Switch
            checked={Boolean(visionProfile)}
            onCheckedChange={toggleVisionProfile}
            aria-label="启用视觉向量配置"
          />
        </div>
        <div className="space-y-4">
          {visionDimMismatch ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300/80 bg-amber-50/75 px-3.5 py-2.5 text-[12.5px] text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/35 dark:text-amber-200">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
                <div className="space-y-0.5">
                  <div className="font-medium">
                    维度不一致：文本向量 {textProfile.dim} 维，视觉向量 {visionProfile?.dim} 维
                  </div>
                  <p className="text-[12px] opacity-85">
                    图文混合入库与以文搜图要求两者处于同一维度空间；维度不同时媒体库会自动退回纯文本索引。
                  </p>
                </div>
              </div>
              <Button variant="outline" size="xs" onClick={alignVisionDimToText}>
                一键对齐 {textProfile.dim} 维
              </Button>
            </div>
          ) : multimodalUnifiedReady ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200/80 bg-emerald-50/60 px-3.5 py-2.5 text-[12.5px] text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-200">
              <div className="flex items-center gap-2">
                <Check className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <span>
                  图文同空间已就绪（{textProfile.dim} 维）：图片与配文将共同写入媒体向量索引，支持直接以文搜图。
                </span>
              </div>
              <Badge variant="success" size="xs" className="font-mono">
                {textProfile.dim}d 统一空间
              </Badge>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-200/85 bg-zinc-50/75 px-3.5 py-2.5 text-[12.5px] text-zinc-700 dark:border-zinc-800 dark:bg-zinc-900/50 dark:text-zinc-300">
              <div className="flex items-start gap-2">
                <Sparkles className="mt-0.5 size-4 shrink-0 text-teal-600 dark:text-teal-400" />
                <div className="space-y-0.5">
                  <div className="font-medium text-zinc-900 dark:text-zinc-100">
                    推荐：EmbeddingGemma 2 图文同空间配置
                  </div>
                  <p className="text-[12px] text-zinc-500 dark:text-zinc-400">
                    将文本向量与视觉向量绑定到同一模型并保持相同维度（如 768 维），即可打通图片 + 配文混合入库与跨模态检索。
                  </p>
                </div>
              </div>
              <Button variant="outline" size="xs" onClick={applyGemmaMultimodalGuide}>
                按 EmbeddingGemma 2 一键对齐
              </Button>
            </div>
          )}

          {visionProfile ? (
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div className="space-y-1.5">
                  <label className="text-[12.5px] font-medium text-zinc-700 dark:text-zinc-200">
                    视觉向量模型
                  </label>
                  <ModelPicker
                    value={{ uid: visionProfile.modelUid ?? '' }}
                    onChange={(value) => updateVisionProfile('modelUid', value.uid)}
                    modelsData={modelsData}
                    filter={{ embedding: true }}
                    showParams={false}
                    placeholder="选择视觉向量模型，如 gemini/multimodalembedding"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-[12.5px] font-medium text-zinc-700 dark:text-zinc-200">配置 ID</label>
                  <Input
                    inputSize="sm"
                    value={visionProfile.id}
                    onChange={(event) => updateVisionProfile('id', event.target.value)}
                    className="font-mono"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {[
                  { label: '维度', key: 'dim' as const },
                  { label: '热表维度', key: 'hotDim' as const },
                  { label: '冷表维度', key: 'coldDim' as const },
                ].map((field) => (
                  <div key={field.key} className="space-y-1">
                    <label className="text-[12px] text-zinc-500">{field.label}</label>
                    <Input
                      type="number"
                      inputSize="sm"
                      min={32}
                      disabled={field.key !== 'dim' && !visionProfile.mrl}
                      value={visionProfile[field.key]}
                      onChange={(event) =>
                        updateVisionProfile(field.key, Number(event.target.value) || visionProfile.dim)
                      }
                      className="font-mono"
                    />
                  </div>
                ))}
                <div className="space-y-1">
                  <label className="text-[12px] text-zinc-500">冷表存储</label>
                  <Select
                    selectSize="sm"
                    value={visionProfile.coldType}
                    onChange={(event) =>
                      updateVisionProfile('coldType', event.target.value as 'int8' | 'float')
                    }
                    options={[
                      { value: 'int8', label: 'int8' },
                      { value: 'float', label: 'float' },
                    ]}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 items-end gap-3 md:grid-cols-4">
                <div className="flex items-center justify-between rounded-lg border border-zinc-200 bg-white px-3 py-2.5 dark:border-zinc-800 dark:bg-zinc-900">
                  <span className="text-[12.5px] font-medium">弹性截断</span>
                  <Switch
                    size="sm"
                    checked={visionProfile.mrl}
                    onCheckedChange={(checked) => updateVisionProfile('mrl', checked)}
                    aria-label="启用视觉向量弹性截断"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[12px] text-zinc-500">最大输入长度</label>
                  <Input
                    type="number"
                    inputSize="sm"
                    min={128}
                    value={visionProfile.maxTokens}
                    onChange={(event) =>
                      updateVisionProfile('maxTokens', Number(event.target.value) || 2048)
                    }
                    className="font-mono"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[12px] text-zinc-500">查询前缀</label>
                  <Input
                    inputSize="sm"
                    value={visionProfile.queryPrefix}
                    onChange={(event) => updateVisionProfile('queryPrefix', event.target.value)}
                    className="font-mono"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[12px] text-zinc-500">文档前缀</label>
                  <Input
                    inputSize="sm"
                    value={visionProfile.docPrefix}
                    onChange={(event) => updateVisionProfile('docPrefix', event.target.value)}
                    className="font-mono"
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="flex items-start gap-2 rounded-xl border border-dashed border-zinc-200 px-3.5 py-3 text-[12.5px] text-zinc-500 dark:border-zinc-800">
              <Info className="mt-0.5 size-4 shrink-0" />
              视觉向量未启用：记忆星图只按文本检索。打开右上角开关并保存后，媒体库会开始为图片生成向量。
            </div>
          )}
        </div>
      </section>
    </fieldset>
  );
}
