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
} from '../../components/ui/coss';
import { cn } from '../../lib/utils';
import type { ModelCallParams, ModelsPayload, RoleRouteConfig } from '../../types';
import type { RolesSnapshot, TaskRoleChanges } from './types';
import * as modelsApi from './api';
import {
  TASK_ROLE_METAS,
  backendErrorCopy,
  cleanParams,
  editTaskRole,
  taskModelOptions,
} from './format';

type Toast = (text: string, type?: 'info' | 'error' | 'success') => void;

const slots = [['primary', '主模型'], ['fallback', '备用模型']] as const;

function taskRoleIssue(config: RoleRouteConfig, allowed: ReadonlySet<string>): string {
  if (config.primary && config.primary === config.fallback) return '主模型与备用模型不能相同';
  const invalid = slots.filter(([key]) => config[key] && !allowed.has(config[key])).map(([, label]) => label);
  return invalid.length ? `${invalid.join('、')}不可用，请检查来源、启用状态和模型能力` : '';
}

export interface TaskRoutingPanelProps {
  modelsData: ModelsPayload;
  snapshot: RolesSnapshot;
  onSaved: (snapshot: RolesSnapshot) => Promise<void>;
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
  const [changes, setChanges] = React.useState<TaskRoleChanges>({});
  const dirty = Object.keys(changes).length > 0;
  const options = React.useMemo(() => taskModelOptions(modelsData), [modelsData]);
  const roleDraft = (role: string) => (changes[role] ? changes[role].next : snapshot.roles[role]) ?? {};
  const invalid = Object.keys(changes).some(role => taskRoleIssue(roleDraft(role), options[role]));
  const [saving, setSaving] = React.useState(false);
  const [expandedParams, setExpandedParams] = React.useState<Record<string, boolean>>({});
  const [clearOpen, setClearOpen] = React.useState(false);

  const updateRole = (role: string, patch: Partial<RoleRouteConfig>) => {
    setChanges(previous => editTaskRole(previous, snapshot.roles, role, patch));
  };

  const updateRoleParam = <K extends keyof ModelCallParams>(
    role: string,
    key: K,
    value: ModelCallParams[K] | undefined,
  ) => {
    const current = roleDraft(role).params ?? {};
    const next: ModelCallParams = { ...current };
    if (value === undefined) delete next[key];
    else next[key] = value;
    updateRole(role, { params: cleanParams(next) });
  };

  const resetDraft = () => {
    if (!window.confirm('撤销此面板的未保存修改？')) return;
    setChanges({});
  };

  const save = async (clear = false) => {
    if (saving || (!clear && (!dirty || invalid))) return;
    const payload = clear ? TASK_ROLE_METAS.reduce(
      (draft, { role }) => editTaskRole(draft, snapshot.roles, role, null), changes,
    ) : changes;
    if (!Object.keys(payload).length) {
      setChanges({});
      setClearOpen(false);
      return;
    }
    setSaving(true);
    try {
      const saved = await modelsApi.patchTaskRoles(payload);
      await onSaved(saved);
      setChanges({});
      setClearOpen(false);
      showToast(clear ? '已清空任务路由' : '任务路由已保存', 'success');
    } catch (err) {
      setClearOpen(false);
      showToast(modelsApi.httpStatusOf(err) === 409
        ? '任务路由已被其他页面修改。草稿已保留，请刷新并撤销草稿后重新选择。'
        : backendErrorCopy('保存任务路由失败', '请检查模型引用后重试', err), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <fieldset disabled={saving} data-config-dirty={dirty || saving} className="min-w-0 rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-5 shadow-[var(--coss-shadow-xs)] space-y-4">
      <div className="flex flex-col gap-2.5 border-b border-[var(--coss-border)] pb-3.5 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-[12.5px] leading-relaxed text-[var(--coss-muted)]">
          单次指定优先。角色主模型失败且允许切换时，才尝试备用模型。只选备用模型时，它是该角色的首选。
        </p>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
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
          <Button variant="brand" size="sm" loading={saving} disabled={!dirty || invalid} onClick={() => void save()}>
            <Save className="size-3.5" />
            保存
          </Button>
        </div>
      </div>

      <div className="divide-y divide-[var(--coss-border)]">
        {TASK_ROLE_METAS.map((meta) => {
          const config = roleDraft(meta.role);
          const primaryUid = config.primary ?? '';
          const fallbackUid = config.fallback ?? '';
          const params = config.params ?? {};
          const hasParams = cleanParams(params) !== undefined;
          const paramsOpen = Boolean(expandedParams[meta.role]);
          const allowed = options[meta.role];
          const issue = taskRoleIssue(config, allowed);
          const status = primaryUid ? (fallbackUid ? '主备已选' : '仅主模型') : (fallbackUid ? '仅备用 · 优先使用' : meta.fallbackHint);

          return (
            <div
              key={meta.role}
              data-route-role={meta.role}
              className="grid grid-cols-1 gap-2 py-3 first:pt-1 last:pb-0 lg:grid-cols-[minmax(0,220px)_minmax(0,1fr)] lg:gap-5"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={cn(
                      'size-2 shrink-0 rounded-full',
                      issue ? 'bg-amber-500' : primaryUid || fallbackUid ? 'bg-[var(--coss-brand)]' : 'bg-[var(--coss-border-strong)]',
                    )}
                  />
                  <h3 className="text-[13.5px] font-semibold text-[var(--coss-text)]">
                    {meta.title}
                  </h3>
                  <span className="text-[12px] text-[var(--coss-muted)]">{issue ? '待检查' : status}</span>
                  {changes[meta.role] && <span className="text-[12px] text-[var(--coss-brand-fg)]">未保存</span>}
                </div>
                <p className="mt-1 text-[12px] leading-relaxed text-[var(--coss-muted)]">
                  {meta.description}
                </p>
                {issue && (
                  <p className="mt-1.5 flex items-start gap-1.5 text-[12px] leading-relaxed text-amber-700 dark:text-amber-300">
                    <AlertTriangle className="mt-0.5 size-3 shrink-0" />
                    {issue}
                  </p>
                )}
              </div>

              <div className="min-w-0 space-y-1">
                <div className="grid grid-cols-1 gap-2 md:grid-cols-2 md:gap-4">
                  {slots.map(([key, label]) => (
                    <div key={key} data-route-field={key} className="min-w-0 space-y-1">
                      <span className="block text-xs font-medium text-[var(--coss-text)]">{label}</span>
                      <ModelPicker
                        ariaLabel={`${meta.title}的${label}`}
                        value={{ uid: config[key] }}
                        onChange={({ uid }) => updateRole(meta.role, { [key]: uid })}
                        modelsData={modelsData}
                        disabled={saving}
                        allowedUids={allowed}
                        excludeUid={key === 'primary' ? fallbackUid : primaryUid}
                        showParams={false}
                        placeholder={key === 'primary' ? '选择主模型' : '选择备用模型（可选）'}
                      />
                    </div>
                  ))}
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button variant="ghost" size="xs" aria-label={`交换${meta.title}的主备模型`}
                    disabled={!primaryUid || !fallbackUid || Boolean(issue)}
                    onClick={() => updateRole(meta.role, { primary: fallbackUid, fallback: primaryUid })}>
                    交换主备
                  </Button>
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedParams((prev) => ({ ...prev, [meta.role]: !prev[meta.role] }))
                    }
                    className="inline-flex min-h-7 flex-wrap cursor-pointer items-center gap-1.5 rounded-[10px] px-2 text-[12.5px] text-zinc-500 transition-colors hover:bg-black/[0.04] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.05] dark:hover:text-zinc-100"
                  >
                    <SlidersHorizontal className="size-3.5" />
                    参数
                    {hasParams && (
                      <span className="font-mono text-[11.5px] text-[var(--coss-brand-fg)]">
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
                          onClick={() => {
                            if (!dirty || window.confirm('重置此角色的推理参数？')) updateRole(meta.role, { params: undefined });
                          }}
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
        description={`移除 ${TASK_ROLE_METAS.length} 个角色的模型绑定和参数。对话和语音转写将没有默认模型，向量引擎不受影响。`}
        size="sm"
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setClearOpen(false)} disabled={saving}>
              取消
            </Button>
            <Button variant="destructive" size="sm" loading={saving} onClick={() => void save(true)}>
              确认清空
            </Button>
          </>
        }
      >
        <p className="text-[12.5px] leading-relaxed text-zinc-500 dark:text-zinc-400">
          未保存的路由修改也将丢失。已配置的提供商与模型不受影响。此操作无法撤销。
        </p>
      </Modal>
    </fieldset>
  );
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
