import * as React from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import {
  Button,
  Input,
  Modal,
  ModelPicker,
  ReasoningEffortPicker,
  Slider,
  Switch,
} from '../../components/ui/coss';
import { cn } from '../../lib/utils';
import type { ModelCallParams, ModelsPayload, RoleRouteConfig } from '../../types';
import type { RolesSnapshot } from './types';
import * as modelsApi from './api';
import {
  ROLE_METAS,
  backendErrorCopy,
  cleanParams,
  roleWarningText,
  sanitizeRolesForSave,
  warningForRole,
} from './format';

type Toast = (text: string, type?: 'info' | 'error' | 'success') => void;

/** 任务路由只负责对话类角色；向量绑定已拆到「向量引擎」页。 */
const TASK_ROLE_METAS = ROLE_METAS.filter(
  (meta) => meta.role !== 'embed_text' && meta.role !== 'embed_vision',
);

export interface TaskRoutingPanelProps {
  modelsData: ModelsPayload;
  snapshot: RolesSnapshot;
  onSaved: () => Promise<void>;
  showToast: Toast;
}

/**
 * 任务路由：6 个对话类角色的主 / 备用模型与角色级参数。
 *
 * 行式布局：左侧角色说明，右侧按提供商分组的模型选择；不再用等权卡片、
 * 不再显示角色代号与重复的模型徽标。保存只写 roles，保留向量引擎页的 embed 绑定。
 */
export function TaskRoutingPanel({
  modelsData,
  snapshot,
  onSaved,
  showToast,
}: TaskRoutingPanelProps) {
  const [rolesDraft, setRolesDraft] = React.useState<Record<string, RoleRouteConfig>>({});
  const [dirty, setDirty] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [expandedParams, setExpandedParams] = React.useState<Record<string, boolean>>({});
  const [showAllModels, setShowAllModels] = React.useState(false);
  const [clearOpen, setClearOpen] = React.useState(false);

  React.useEffect(() => {
    if (dirty) return;
    setRolesDraft(cloneRoleConfigs(snapshot.roles));
  }, [snapshot, dirty]);

  const updateRole = (role: string, patch: Partial<RoleRouteConfig>) => {
    setRolesDraft((prev) => {
      const current = prev[role] ?? {};
      return { ...prev, [role]: { ...current, ...patch } };
    });
    setDirty(true);
  };

  const updateRoleParam = <K extends keyof ModelCallParams>(
    role: string,
    key: K,
    value: ModelCallParams[K] | undefined,
  ) => {
    const current = rolesDraft[role]?.params ?? {};
    const next: ModelCallParams = { ...current };
    if (value === undefined) delete next[key];
    else next[key] = value;
    updateRole(role, { params: cleanParams(next) });
  };

  const resetDraft = () => {
    setRolesDraft(cloneRoleConfigs(snapshot.roles));
    setDirty(false);
  };

  const save = async () => {
    setSaving(true);
    try {
      const merged: Record<string, RoleRouteConfig> = { ...snapshot.roles };
      for (const meta of TASK_ROLE_METAS) {
        const assignment = rolesDraft[meta.role];
        if (!assignment) {
          delete merged[meta.role];
          continue;
        }
        merged[meta.role] = assignment;
      }
      const payload = sanitizeRolesForSave(merged, snapshot.embedProfiles);
      await modelsApi.saveRoles(payload.roles, payload.embedProfiles);
      setDirty(false);
      showToast('任务路由已保存并生效', 'success');
      await onSaved();
    } catch (err) {
      showToast(backendErrorCopy('保存任务路由失败', '请检查模型引用后重试', err), 'error');
    } finally {
      setSaving(false);
    }
  };

  const clearAll = async () => {
    setSaving(true);
    try {
      const remaining: Record<string, RoleRouteConfig> = { ...snapshot.roles };
      for (const meta of TASK_ROLE_METAS) delete remaining[meta.role];
      const payload = sanitizeRolesForSave(remaining, snapshot.embedProfiles);
      await modelsApi.saveRoles(payload.roles, payload.embedProfiles);
      setDirty(false);
      setClearOpen(false);
      showToast('已清空任务路由，所有角色回到默认回退链', 'success');
      await onSaved();
    } catch (err) {
      showToast(backendErrorCopy('清空任务路由失败', '请刷新页面后重试', err), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-5 shadow-[var(--coss-shadow-xs)] space-y-4">
      <div className="flex flex-col gap-2.5 border-b border-[var(--coss-border)] pb-3.5 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-[12.5px] leading-relaxed text-[var(--coss-muted)]">
          优先级：插件指定 &gt; 角色主模型 &gt; 默认回退 &gt; 备用模型
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <label className="mr-1 flex cursor-pointer items-center gap-2 text-[12px] text-[var(--coss-muted)]">
            <Switch
              size="sm"
              checked={showAllModels}
              onCheckedChange={setShowAllModels}
              aria-label="显示全部模型"
            />
            显示全部模型
          </label>
          {dirty && (
            <>
              <Button variant="ghost" size="xs" onClick={resetDraft} disabled={saving}>
                <RotateCcw className="size-3.5" />
                撤销
              </Button>
              <Button
                variant="ghost"
                size="xs"
                className="text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/40"
                onClick={() => setClearOpen(true)}
                disabled={saving}
              >
                <Trash2 className="size-3.5" />
                清空
              </Button>
            </>
          )}
          <Button variant="brand" size="sm" loading={saving} disabled={!dirty} onClick={() => void save()}>
            <Save className="size-3.5" />
            保存
          </Button>
        </div>
      </div>

      <div className="divide-y divide-[var(--coss-border)]">
        {TASK_ROLE_METAS.map((meta) => {
          const config = rolesDraft[meta.role] ?? {};
          const primaryUid = config.primary ?? '';
          const fallbackUid = config.fallback ?? '';
          const params = config.params ?? {};
          const hasParams = cleanParams(params) !== undefined;
          const paramsOpen = Boolean(expandedParams[meta.role]);
          const pickerFilter = showAllModels ? undefined : meta.defaultFilter;
          const roleWarnings = warningForRole(snapshot.warnings, meta.role);
          const isOptional = meta.role === 'asr' || meta.role === 'judge' || meta.role === 'coding';

          return (
            <div
              key={meta.role}
              className="grid grid-cols-1 gap-3 py-4 first:pt-1 last:pb-0 lg:grid-cols-[minmax(0,250px)_minmax(0,1fr)] lg:gap-6"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span
                    className={cn(
                      'size-2 shrink-0 rounded-full',
                      primaryUid ? 'bg-[var(--coss-brand)]' : 'bg-[var(--coss-border-strong)]',
                    )}
                  />
                  <h3 className="text-[13.5px] font-semibold text-[var(--coss-text)]">
                    {meta.title}
                  </h3>
                  {!primaryUid && isOptional && (
                    <span className="rounded bg-[var(--coss-surface-subtle)] px-1.5 py-0.5 text-[12px] text-[var(--coss-muted)]">可选</span>
                  )}
                </div>
                <p className="mt-1 text-[12px] leading-relaxed text-[var(--coss-muted)]">
                  {meta.description}
                </p>
                {roleWarnings.length > 0 && (
                  <p className="mt-1.5 flex items-start gap-1.5 text-[12px] leading-relaxed text-amber-700 dark:text-amber-300">
                    <AlertTriangle className="mt-0.5 size-3 shrink-0" />
                    {roleWarnings.map(roleWarningText).join('；')}
                  </p>
                )}
              </div>

              <div className="min-w-0 space-y-2.5">
                <ModelPicker
                  value={{ uid: primaryUid }}
                  onChange={(value) => updateRole(meta.role, { primary: value.uid })}
                  modelsData={modelsData}
                  filter={pickerFilter}
                  showParams={false}
                  placeholder={`选择${meta.title}的主模型`}
                />
                {meta.role === 'judge' && (
                  <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                    决策模型直接返回概率，通用模型走结构化 JSON；失败会按备用链回退。
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  {primaryUid && (
                    <div className="min-w-[220px] flex-1">
                      <ModelPicker
                        value={{ uid: fallbackUid }}
                        onChange={(value) => updateRole(meta.role, { fallback: value.uid })}
                        modelsData={modelsData}
                        filter={pickerFilter}
                        showParams={false}
                        placeholder="备用模型（可选）"
                      />
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedParams((prev) => ({ ...prev, [meta.role]: !prev[meta.role] }))
                    }
                    className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-[10px] px-2 text-[12.5px] text-zinc-500 transition-colors hover:bg-black/[0.04] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.05] dark:hover:text-zinc-100"
                  >
                    <SlidersHorizontal className="size-3.5" />
                    参数
                    {hasParams && (
                      <span className="font-mono text-[11.5px] text-[#0f766e] dark:text-[#38b2ac]">
                        {paramSummary(params)}
                      </span>
                    )}
                    {paramsOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                  </button>
                </div>

                {paramsOpen && (
                  <div className="space-y-3 rounded-xl bg-black/[0.025] p-3 text-[12.5px] dark:bg-white/[0.04]">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-zinc-600 dark:text-zinc-300">默认推理参数</span>
                      {hasParams && (
                        <button
                          type="button"
                          onClick={() => updateRole(meta.role, { params: undefined })}
                          className="inline-flex cursor-pointer items-center gap-1 text-[12px] text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200"
                        >
                          <RotateCcw className="size-3" />
                          重置
                        </button>
                      )}
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <div className="flex justify-between text-[12px]">
                          <span className="text-zinc-500">温度</span>
                          <span className="font-mono">{params.temperature ?? '默认'}</span>
                        </div>
                        <div className="flex items-center gap-2">
                          <Slider
                            min={0}
                            max={2}
                            step={0.05}
                            value={params.temperature ?? 0.7}
                            onValueChange={(value) =>
                              updateRoleParam(meta.role, 'temperature', Number(value.toFixed(2)))
                            }
                            className="flex-1"
                          />
                          <Input
                            type="number"
                            inputSize="sm"
                            min={0}
                            max={2}
                            step={0.05}
                            placeholder="默认"
                            value={params.temperature ?? ''}
                            onChange={(event) =>
                              updateRoleParam(
                                meta.role,
                                'temperature',
                                event.target.value === '' ? undefined : Number(event.target.value),
                              )
                            }
                            className="w-20 font-mono"
                          />
                        </div>
                      </div>

                      <div className="space-y-1">
                        <div className="flex justify-between text-[12px]">
                          <span className="text-zinc-500">Top P</span>
                          <span className="font-mono">{params.topP ?? '默认'}</span>
                        </div>
                        <div className="flex items-center gap-2">
                          <Slider
                            min={0}
                            max={1}
                            step={0.05}
                            value={params.topP ?? 1}
                            onValueChange={(value) =>
                              updateRoleParam(meta.role, 'topP', Number(value.toFixed(2)))
                            }
                            className="flex-1"
                          />
                          <Input
                            type="number"
                            inputSize="sm"
                            min={0}
                            max={1}
                            step={0.05}
                            placeholder="默认"
                            value={params.topP ?? ''}
                            onChange={(event) =>
                              updateRoleParam(
                                meta.role,
                                'topP',
                                event.target.value === '' ? undefined : Number(event.target.value),
                              )
                            }
                            className="w-20 font-mono"
                          />
                        </div>
                      </div>

                      <div className="space-y-1">
                        <span className="text-[12px] text-zinc-500">最大输出长度</span>
                        <Input
                          type="number"
                          inputSize="sm"
                          min={64}
                          step={256}
                          placeholder="默认"
                          value={params.maxTokens ?? ''}
                          onChange={(event) =>
                            updateRoleParam(
                              meta.role,
                              'maxTokens',
                              event.target.value === '' ? undefined : Number(event.target.value),
                            )
                          }
                          className="font-mono"
                        />
                      </div>

                      <div className="space-y-1 sm:col-span-2">
                        <span className="text-[12px] text-zinc-500">默认思考程度</span>
                        <ReasoningEffortPicker
                          value={params.reasoningEffort}
                          inheritedHint="留空 = 按模型默认"
                          onChange={(next) => updateRoleParam(meta.role, 'reasoningEffort', next)}
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <Modal
        open={clearOpen}
        onOpenChange={setClearOpen}
        title="清空任务路由"
        description={`${TASK_ROLE_METAS.length} 个角色会回到默认回退链，向量引擎绑定不受影响。`}
        size="sm"
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setClearOpen(false)} disabled={saving}>
              取消
            </Button>
            <Button variant="destructive" size="sm" loading={saving} onClick={() => void clearAll()}>
              确认清空
            </Button>
          </>
        }
      >
        <p className="text-[12.5px] leading-relaxed text-zinc-500 dark:text-zinc-400">
          已配置的提供商与模型不受影响。此操作无法撤销。
        </p>
      </Modal>
    </div>
  );
}

function cloneRoleConfigs(
  roles: Record<string, RoleRouteConfig>,
): Record<string, RoleRouteConfig> {
  const out: Record<string, RoleRouteConfig> = {};
  for (const [role, config] of Object.entries(roles)) {
    if (!config) continue;
    out[role] = {
      ...(config.primary ? { primary: config.primary } : {}),
      ...(config.fallback ? { fallback: config.fallback } : {}),
      ...(config.params ? { params: { ...config.params } } : {}),
    };
  }
  return out;
}

function paramSummary(params: ModelCallParams): string {
  return [
    params.temperature !== undefined ? `T=${params.temperature}` : '',
    params.maxTokens !== undefined ? `${params.maxTokens}` : '',
    params.topP !== undefined ? `P=${params.topP}` : '',
    params.reasoningEffort ? `${params.reasoningEffort}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}
