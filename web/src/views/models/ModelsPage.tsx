import * as React from 'react';
import { AlertTriangle, Cpu, FileJson, Layers, Plus, RefreshCw, RotateCcw, Route, Server, Trash2 } from 'lucide-react';
import {
  Badge,
  Button,
  EmptyState,
  Modal,
} from '../../components/ui/coss';
import { cn } from '../../lib/utils';
import type { ModelsPayload } from '../../types';
import { EmbeddingEnginePanel } from './EmbeddingEnginePanel';
import { ModelCatalogPanel } from './ModelCatalogPanel';
import { ModelsConfigDialog } from './ModelsConfigDialog';
import { ProviderConfigPanel } from './ProviderConfigPanel';
import { ProviderModelDialog } from './ProviderModelDialog';
import { ProviderModelsPanel } from './ProviderModelsPanel';
import { ProviderSourceDialog } from './ProviderSourceDialog';
import { ProviderSourcesPanel } from './ProviderSourcesPanel';
import { TaskRoutingPanel } from './TaskRoutingPanel';
import type {
  ModelMetadataView,
  ProviderModelView,
  ProviderTemplate,
  ProviderView,
  SourceBrandFilter,
} from './types';
import { useModelsEditor } from './useModelsEditor';

/** 外层 7+1 二级 Tab 一一对应的页面（页面内不再有第二层 Tab）。 */
export type ModelsTab = 'providers' | 'routing' | 'embedding' | 'catalog';

export interface ModelsPageProps {
  modelsData: ModelsPayload;
  onReload: () => Promise<void>;
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
  /** 由主控制台二级 Tab 驱动（providers/routing/embedding/catalog）。 */
  tab: ModelsTab;
}

interface ModelDialogState {
  mode: 'add' | 'edit';
  sourceId: string;
  allowSourceChange: boolean;
  defaultModelId?: string;
  provider?: ProviderView | null;
  initialCapabilities?: ProviderModelView['capabilities'];
  initialMetadata?: ModelMetadataView;
}

const TAB_COPY: Record<ModelsTab, { title: string; description: string }> = {
  providers: {
    title: '模型提供商',
    description: '连接模型服务，探测并添加需要的模型',
  },
  routing: {
    title: '任务路由',
    description: '为对话 / 视觉 / 语音 / 记忆整理 / 意图判断 / 代码分析绑定主模型与备用模型',
  },
  embedding: {
    title: '向量引擎',
    description: '文本向量与视觉向量：内置 bge-m3、自定义端点与 EmbeddingGemma 2 图文同空间一键对齐',
  },
  catalog: {
    title: '模型库',
    description: '模型能力与兼容参数：自动识别的结果可以手动修正',
  },
};

/**
 * 模型与路由页：完全由外层二级 Tab 驱动（providers / routing / embedding / catalog）。
 *
 * 旧实现在页面内部又渲染一层 TabsList，和外层二级栏叠成两层 Tab，且「任务路由 / 向量引擎」
 * 两个二级 Tab 指向同一份内容。现在每个 Tab 渲染独立面板、互不重复。
 */
export function ModelsPage({ modelsData, onReload, showToast, tab }: ModelsPageProps) {
  const editor = useModelsEditor({ modelsData, onReload, showToast });
  const [brandFilter, setBrandFilter] = React.useState<SourceBrandFilter>('all');
  const [templatePickerOpen, setTemplatePickerOpen] = React.useState(false);
  const [modelDialog, setModelDialog] = React.useState<ModelDialogState | null>(null);
  const [refreshing, setRefreshing] = React.useState(false);
  const [ignoredOpen, setIgnoredOpen] = React.useState(false);
  const [probing, setProbing] = React.useState(false);
  const [configOpen, setConfigOpen] = React.useState(false);

  const copy = TAB_COPY[tab];

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await editor.refresh();
      showToast('提供商、模型与任务路由已刷新', 'info');
    } catch {
      showToast('刷新失败，请稍后重试', 'error');
    } finally {
      setRefreshing(false);
    }
  };

  /** 探测上游：必要时先保存草稿，只拉取候选列表，不批量写入模型库。 */
  const handleProbe = async () => {
    setProbing(true);
    try {
      await editor.loadCandidates();
    } finally {
      setProbing(false);
    }
  };

  const handlePickTemplate = (template: ProviderTemplate) => {
    editor.startNewSource(template);
  };

  const openAddModelForSource = () => {
    if (!editor.selectedSource) {
      showToast('请先保存提供商配置，再添加模型', 'error');
      return;
    }
    setModelDialog({
      mode: 'add',
      sourceId: editor.selectedSource.id,
      allowSourceChange: false,
    });
  };

  const openAddModelFromCatalog = () => {
    if (editor.sources.length === 0) {
      showToast('还没有提供商，请先到「模型提供商」新增并保存一个提供商', 'error');
      return;
    }
    setModelDialog({
      mode: 'add',
      sourceId: editor.sources[0]?.id ?? '',
      allowSourceChange: true,
    });
  };

  const openCandidate = (candidate: ProviderModelView) => {
    setModelDialog({
      mode: 'add',
      sourceId: candidate.sourceId,
      allowSourceChange: false,
      defaultModelId: candidate.model,
      initialCapabilities: candidate.capabilities,
      initialMetadata: {
        ...(candidate.contextLength !== undefined ? { contextLength: candidate.contextLength } : {}),
        ...(candidate.maxOutputTokens !== undefined
          ? { maxOutputTokens: candidate.maxOutputTokens }
          : {}),
        ...(candidate.supportedParameters !== undefined
          ? { supportedParameters: candidate.supportedParameters }
          : {}),
        ...(candidate.reasoningLevels !== undefined
          ? { reasoningLevels: candidate.reasoningLevels }
          : {}),
        ...(candidate.modalities !== undefined ? { modalities: candidate.modalities } : {}),
      },
    });
  };

  const openEditModel = (provider: ProviderView) => {
    setModelDialog({
      mode: 'edit',
      sourceId: provider.sourceId,
      allowSourceChange: false,
      provider,
    });
  };

  const draft = editor.sourceDraft;
  const hasSources = editor.sources.length > 0;
  const showModelsPanel = Boolean(editor.selectedSource && draft && !draft.isNew);
  const configUnavailable = Boolean(
    editor.sourceDirty || editor.savingSource || editor.deletingSourceId
    || editor.savingModel || editor.addingCandidateUid || editor.deletingModelUid
    || editor.togglingUid || editor.restoringUid,
  );

  const boundRoleCount = Object.keys(editor.rolesSnapshot.roles).filter(
    (role) => role !== 'embed_text' && role !== 'embed_vision',
  ).length;

  const headerCounts = (() => {
    if (tab === 'providers') {
      return hasSources ? (
        <span className="text-[12px] text-[var(--coss-muted)]">
          {editor.sources.length} 个来源 · {editor.providers.length} 个模型
        </span>
      ) : null;
    }
    if (tab === 'routing') {
      return <span className="text-[12px] text-[var(--coss-muted)]">{boundRoleCount}/6 已绑定</span>;
    }
    if (tab === 'embedding') {
      return (
        <span className="text-[12px] text-[var(--coss-muted)]">
          {editor.rolesSnapshot.embedProfiles.text?.dim ?? 1024} 维
        </span>
      );
    }
    return (
      <span className="text-[12px] text-[var(--coss-muted)]">{Object.keys(modelsData.catalog ?? {}).length} 个模型</span>
    );
  })();

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      {/* Header：标题随二级 Tab 变化，避免"提供商与任务路由"这种混合标题 */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="flex items-center gap-2 text-[20px] font-semibold tracking-[-0.02em] text-[var(--coss-text)]">
              {tab === 'providers' && <Server className="size-4.5 text-[var(--coss-brand-fg)]" />}
              {tab === 'routing' && <Route className="size-4.5 text-[var(--coss-brand-fg)]" />}
              {tab === 'embedding' && <Cpu className="size-4.5 text-[var(--coss-brand-fg)]" />}
              {tab === 'catalog' && <Layers className="size-4.5 text-[var(--coss-brand-fg)]" />}
              {copy.title}
            </h1>
            {headerCounts}
          </div>
          <p className="text-[13px] text-[var(--coss-muted)]">{copy.description}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {tab === 'providers' && (
            <Button
              variant="outline"
              size="sm"
              disabled={configUnavailable}
              title={editor.sourceDirty ? '请先保存或放弃提供商草稿' : undefined}
              onClick={() => setConfigOpen(true)}
            >
              <FileJson className="size-3.5" />
              高级 JSON
            </Button>
          )}
          {editor.ignoredUids.length > 0 && (
            <Button variant="outline" size="sm" onClick={() => setIgnoredOpen(true)}>
              <RotateCcw className="size-3.5" />
              忽略清单
              <Badge variant="secondary" size="xs" className="ml-0.5 font-mono">
                {editor.ignoredUids.length}
              </Badge>
            </Button>
          )}
          <Button variant="outline" size="sm" loading={refreshing} onClick={() => void handleRefresh()}>
            <RefreshCw className="size-3.5" />
            刷新
          </Button>
        </div>
      </div>

      {configOpen && (
        <ModelsConfigDialog
          onClose={() => setConfigOpen(false)}
          onSaved={async () => {
            editor.clearCandidates();
            await editor.refresh();
          }}
          showToast={showToast}
        />
      )}

      {editor.loadError && (
        <div className="flex flex-col gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-[13px] text-amber-800 sm:flex-row sm:items-center sm:justify-between dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200">
          <span className="flex items-start gap-1.5">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            {editor.loadError}
          </span>
          <Button variant="outline" size="xs" loading={refreshing} onClick={() => void handleRefresh()}>
            重新加载
          </Button>
        </div>
      )}

      {tab === 'providers' && (
        <>
          {!hasSources && !draft ? (
            editor.loading || refreshing ? (
              <p role="status" className="py-16 text-center text-[13px] text-zinc-400">正在加载模型来源…</p>
            ) : !editor.loadError && (
              <EmptyState
                icon={<Server className="size-5" />}
                title="添加第一个模型提供商"
                description="从 OpenAI、DeepSeek、Gemini、Ollama 等模板开始。保存连接后，即可探测并添加模型。"
                action={
                  <Button variant="brand" size="sm" onClick={() => setTemplatePickerOpen(true)}>
                    <Plus className="size-3.5" />
                    新增提供商
                  </Button>
                }
              />
            )
          ) : (
            <div className={cn(hasSources && 'grid grid-cols-1 gap-5 lg:grid-cols-[minmax(250px,280px)_minmax(0,1fr)] lg:gap-8')}>
              {hasSources && (
                <div className="h-fit lg:sticky lg:top-4">
                  <ProviderSourcesPanel
                    sources={editor.sources}
                    providers={editor.providers}
                    selectedId={editor.selectedSourceId}
                    brandFilter={brandFilter}
                    creatingNew={Boolean(draft?.isNew)}
                    deletingId={editor.deletingSourceId}
                    onBrandFilterChange={setBrandFilter}
                    onSelect={editor.selectSource}
                    onAdd={() => setTemplatePickerOpen(true)}
                    onDelete={editor.requestDeleteSource}
                  />
                </div>
              )}

              <div className={cn('min-w-0 space-y-5', hasSources && 'lg:border-l lg:border-black/[0.07] lg:pl-8 dark:lg:border-white/[0.07]')}>
                {draft ? (
                  <>
                    <ProviderConfigPanel
                      draft={draft}
                      dirty={editor.sourceDirty}
                      saving={editor.savingSource}
                      probing={probing || editor.candidatesLoading}
                      deleting={editor.deletingSourceId === (draft.isNew ? '' : draft.originId)}
                      onChange={editor.updateSourceDraft}
                      onSave={() => void editor.saveSource()}
                      onProbe={() => void handleProbe()}
                      onDelete={() => {
                        if (!draft.isNew) editor.requestDeleteSource(draft.originId);
                      }}
                      onDiscard={editor.discardDraft}
                    />
                    {showModelsPanel && editor.selectedSource && (
                      <ProviderModelsPanel
                        source={editor.selectedSource}
                        draftDirty={editor.sourceDirty}
                        providers={editor.sourceProviders}
                        candidates={editor.candidates}
                        candidatesLoading={editor.candidatesLoading}
                        candidateError={editor.candidateError}
                        testingUid={editor.testingUid}
                        togglingUid={editor.togglingUid}
                        addingCandidateUid={editor.addingCandidateUid}
                        deletingUid={editor.deletingModelUid}
                        onPreview={() => void editor.loadCandidates()}
                        onAddManual={openAddModelForSource}
                        onQuickAddCandidate={(candidate) => void editor.addCandidate(candidate)}
                        onOpenCandidate={openCandidate}
                        onEdit={openEditModel}
                        onDelete={(provider) => editor.requestDeleteModel(provider.uid, provider.manual)}
                        onToggle={(uid, enabled) => void editor.toggleModelEnabled(uid, enabled)}
                        onTest={(uid) => void editor.testModel(uid)}
                        onCloseCandidates={editor.clearCandidates}
                      />
                    )}
                    {draft.isNew && (
                      <p className="border-t border-black/[0.07] pt-3 text-[12.5px] leading-relaxed text-zinc-500 dark:border-white/[0.07] dark:text-zinc-400">
                        保存这份来源配置后，点「探测模型」获取上游列表，再点 + 按需添加到已启用模型。
                      </p>
                    )}
                  </>
                ) : (
                  <EmptyState
                    icon={<Server className="size-5" />}
                    title="请选择一个提供商"
                    description="选择提供商查看和修改配置，或通过来源列表新增提供商。"
                  />
                )}
              </div>
            </div>
          )}
        </>
      )}

      {tab === 'routing' && (
        <TaskRoutingPanel
          modelsData={modelsData}
          snapshot={editor.rolesSnapshot}
          onSaved={editor.refresh}
          showToast={showToast}
        />
      )}

      {tab === 'embedding' && (
        <EmbeddingEnginePanel
          modelsData={modelsData}
          snapshot={editor.rolesSnapshot}
          onSaved={editor.refresh}
          showToast={showToast}
        />
      )}

      {tab === 'catalog' && (
        <ModelCatalogPanel
          modelsData={modelsData}
          providers={editor.providers}
          sources={editor.sources}
          togglingUid={editor.togglingUid}
          testingUid={editor.testingUid}
          deletingUid={editor.deletingModelUid}
          onToggleProvider={(uid, enabled) => void editor.toggleModelEnabled(uid, enabled)}
          onTest={(uid) => void editor.testModel(uid)}
          onDeleteModel={(uid, manual) => editor.requestDeleteModel(uid, manual)}
          onEditModel={openEditModel}
          onAddManual={openAddModelFromCatalog}
          onSaved={editor.refresh}
          showToast={showToast}
        />
      )}

      <ProviderSourceDialog
        open={templatePickerOpen}
        onOpenChange={setTemplatePickerOpen}
        onPick={handlePickTemplate}
      />

      <ProviderModelDialog
        open={modelDialog !== null}
        mode={modelDialog?.mode ?? 'add'}
        sourceId={modelDialog?.sourceId ?? ''}
        allowSourceChange={modelDialog?.allowSourceChange ?? false}
        sourceOptions={editor.sources}
        defaultModelId={modelDialog?.defaultModelId ?? ''}
        provider={modelDialog?.provider ?? null}
        initialCapabilities={modelDialog?.initialCapabilities}
        initialMetadata={modelDialog?.initialMetadata}
        saving={editor.savingModel}
        onClose={() => setModelDialog(null)}
        onSubmit={(input) => editor.saveModelEntry(input)}
      />

      {/* 删除模型二次确认：auto 条目会同时加入忽略清单，探测不再复活。 */}
      <Modal
        open={editor.pendingDeleteModel !== null}
        onOpenChange={(next) => {
          if (!next) editor.cancelDeleteModel();
        }}
        title={
          editor.pendingDeleteModel
            ? `删除模型 ${editor.pendingDeleteModel.uid}`
            : '删除模型'
        }
        description={
          editor.pendingDeleteModel?.manual
            ? '手动模型删除后需要重新手动添加或从上游获取才能恢复。'
            : '自动探测模型删除后会加入忽略清单，后续探测/刷新不会再自动加回。'
        }
        size="md"
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={editor.cancelDeleteModel}>
              取消
            </Button>
            <Button
              variant="destructive"
              size="sm"
              loading={editor.deletingModelUid === editor.pendingDeleteModel?.uid}
              onClick={() => void editor.confirmDeleteModel()}
            >
              <Trash2 className="size-3.5" />
              {editor.pendingDeleteModel?.manual ? '删除模型' : '删除并忽略'}
            </Button>
          </>
        }
      >
        {editor.pendingDeleteModel && (
          <div className="space-y-2 text-[12.5px] leading-relaxed text-zinc-600 dark:text-zinc-300">
            {editor.pendingDeleteModel.manual ? (
              <p>
                这会从模型目录中移除该手动条目及其能力/参数覆盖，之后可以从上游重新获取或手动添加恢复。
                任务路由里对它的引用不会被自动清理，如仍在引用请到「任务路由」改绑。
              </p>
            ) : (
              <p>
                这会从「已配置模型」中移除它，并加入忽略清单；之后重新探测也不会自动加回。
                需要时可在页面右上角「忽略清单」里恢复，再重新探测。
              </p>
            )}
            <p className="text-[12px] text-zinc-400">此操作不会删除提供商凭据或提供商本身。</p>
          </div>
        )}
      </Modal>

      {/* 忽略清单：恢复被删除（忽略）的自动探测模型。 */}
      <Modal
        open={ignoredOpen}
        onOpenChange={setIgnoredOpen}
        title={`忽略清单（${editor.ignoredUids.length}）`}
        description="这些自动探测模型已被删除并记住不再自动加回；恢复后重新探测即可在候选列表中出现。"
        size="md"
        footer={
          <Button variant="ghost" size="sm" onClick={() => setIgnoredOpen(false)}>
            关闭
          </Button>
        }
      >
        {editor.ignoredUids.length === 0 ? (
          <p className="text-[12.5px] text-zinc-400">还没有忽略的模型。</p>
        ) : (
          <div className="max-h-72 space-y-1.5 overflow-y-auto pr-0.5">
            {editor.ignoredUids.map((uid) => (
              <div
                key={uid}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200 px-3 py-2 dark:border-zinc-800"
              >
                <span className="break-all font-mono text-[12px] text-zinc-800 dark:text-zinc-200">{uid}</span>
                <Button
                  variant="outline"
                  size="xs"
                  loading={editor.restoringUid === uid}
                  onClick={() => void editor.restoreIgnored(uid)}
                >
                  <RotateCcw className="size-3" />
                  恢复
                </Button>
              </div>
            ))}
          </div>
        )}
      </Modal>

      <Modal
        open={editor.pendingDelete !== null}
        onOpenChange={(next) => {
          if (!next) editor.cancelCascadeDelete();
        }}
        title={editor.pendingDelete ? `删除提供商 ${editor.pendingDelete.sourceId}` : '删除提供商'}
        description="这个提供商下还有模型或任务路由引用，需要确认后才能删除。"
        size="md"
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={editor.cancelCascadeDelete}>
              取消
            </Button>
            <Button
              variant="destructive"
              size="sm"
              loading={editor.deletingSourceId === editor.pendingDelete?.sourceId}
              onClick={editor.confirmCascadeDelete}
            >
              级联删除并清理引用
            </Button>
          </>
        }
      >
        {editor.pendingDelete && (
          <div className="space-y-2 text-[12.5px] text-zinc-600 dark:text-zinc-300">
            <p className="leading-relaxed">
              级联删除会同时移除该提供商下的 {editor.pendingDelete.conflict.modelCount} 个模型，并清空
              {editor.pendingDelete.conflict.roleRefs.length +
                editor.pendingDelete.conflict.embedProfileRefs.length}{' '}
              处任务路由 / 向量配置引用。此操作无法撤销。
            </p>
            {editor.pendingDelete.conflict.models.length > 0 && (
              <div className="max-h-32 overflow-y-auto rounded-lg border border-zinc-200 bg-zinc-50/70 p-2 font-mono text-[12px] dark:border-zinc-800 dark:bg-zinc-950/50">
                {editor.pendingDelete.conflict.models.map((uid) => (
                  <div key={uid}>{uid}</div>
                ))}
              </div>
            )}
            {(editor.pendingDelete.conflict.roleRefs.length > 0 ||
              editor.pendingDelete.conflict.embedProfileRefs.length > 0) && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[12px] text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
                受影响的引用：
                {[...editor.pendingDelete.conflict.roleRefs, ...editor.pendingDelete.conflict.embedProfileRefs].join(
                  '、',
                )}
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
