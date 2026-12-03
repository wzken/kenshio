import * as React from 'react';
import { BadgeCheck, BookOpen, ChevronDown, ChevronRight, FlaskConical, Pencil, Plus, RefreshCw, Sparkles, Trash2, UserRound } from 'lucide-react';
import { Badge, Button, EmptyState, Input, Modal, Select, Textarea } from '../../components/ui/coss';
import { extApi } from '../../lib/ext-api';
import { api, errorCopy } from '../../lib/utils';
import { ExtError, ExtKpi, ExtLoading, ExtPageHeader, ExtSection, fmtTime } from './shared';

type PersonaMemoryMode = 'shared' | 'persona';

interface Persona {
  id: string;
  name: string;
  body: string;
  revision: number;
  memoryMode?: PersonaMemoryMode;
  beginDialogs: Array<{ role: 'user' | 'assistant'; content: string }>;
  toolMode: 'all' | 'selected' | 'none';
  selectedTools: string[];
  errorReply: string;
  updatedAt?: number;
}

interface SelfMemoryItem {
  id: string;
  content: string;
  subjectKey?: string;
  createdAt?: number;
}

interface ToolSource {
  id: string;
  label: string;
  kind: 'builtin' | 'plugin' | 'mcp' | 'skill';
  enabled: boolean;
  tools: Array<{ name: string; description: string; enabled: boolean }>;
}

type PersonaForm = Omit<Persona, 'updatedAt' | 'revision' | 'memoryMode'> & {
  revision?: number;
  memoryMode: PersonaMemoryMode;
};

const emptyPersonaForm = (): PersonaForm => ({
  id: '', name: '', body: '', memoryMode: 'shared', beginDialogs: [], toolMode: 'all', selectedTools: [], errorReply: '',
});

const SOURCE_LABEL = { builtin: '内置', plugin: '插件', mcp: 'MCP', skill: '技能' };

interface Proposal {
  id: string;
  personaId: string;
  personaName?: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  rationale?: string;
  blockContent?: string;
  createdAt?: number;
  decidedAt?: number;
}

interface LearnedFeature {
  id: string;
  scopeKey: string;
  goal?: string;
  confidence?: number;
  generatedAt?: number;
  sampleCount?: number;
  summary?: string;
  review?: string;
}

interface LearnSummary {
  ok?: boolean;
  error?: string;
  disabled?: boolean;
  totalSamples?: number;
  byScope?: Array<{ scopeKey: string; samples: number }>;
  features?: LearnedFeature[];
}

interface ScopeRow {
  scopeKey: string;
  atoms?: number;
}

const STATUS_LABEL: Record<string, string> = {
  pending: '待审批',
  approved: '已批准',
  rejected: '已拒绝',
  cancelled: '已取消',
};

export function PersonaCenterView({ pluginName }: { pluginName: string }) {
  const [proposals, setProposals] = React.useState<Proposal[]>([]);
  const [personas, setPersonas] = React.useState<Persona[]>([]);
  const [toolSources, setToolSources] = React.useState<ToolSource[]>([]);
  const [learn, setLearn] = React.useState<LearnSummary>({});
  const [scopes, setScopes] = React.useState<ScopeRow[]>([]);
  const [status, setStatus] = React.useState('pending');
  const [learnScope, setLearnScope] = React.useState('');
  const [bindScope, setBindScope] = React.useState('');
  const [bindPersonaId, setBindPersonaId] = React.useState('');
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState('');
  const [error, setError] = React.useState('');
  const [personaModal, setPersonaModal] = React.useState<'create' | 'edit' | null>(null);
  const [personaForm, setPersonaForm] = React.useState<PersonaForm>(emptyPersonaForm);
  const [personaError, setPersonaError] = React.useState('');
  const [expandedSources, setExpandedSources] = React.useState<Record<string, boolean>>({});
  const [deletingPersona, setDeletingPersona] = React.useState<{ persona: Persona; boundCount?: number } | null>(null);
  const [deciding, setDeciding] = React.useState<{ proposal: Proposal; decision: 'approve' | 'reject' } | null>(null);
  const [selfMemPersona, setSelfMemPersona] = React.useState<Persona | null>(null);
  const [selfMemories, setSelfMemories] = React.useState<SelfMemoryItem[]>([]);
  const [selfMemLoading, setSelfMemLoading] = React.useState(false);
  const [selfMemError, setSelfMemError] = React.useState('');
  const [selfMemContent, setSelfMemContent] = React.useState('');
  const [selfMemSubject, setSelfMemSubject] = React.useState('');

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      const [proposalData, personaData, scopeData, learnData] = await Promise.all([
        extApi<{ proposals?: Proposal[] }>(pluginName, 'GET', `proposals?limit=50${status ? `&status=${status}` : ''}`),
        extApi<{ personas?: Persona[]; bindings?: unknown; toolSources: ToolSource[] }>(pluginName, 'GET', 'personas'),
        api<{ scopes?: ScopeRow[] }>('GET', '/api/cognitive/scopes').catch(() => ({ scopes: [] as ScopeRow[] })),
        extApi<LearnSummary>(pluginName, 'GET', `learn/summary${learnScope ? `?scopeKey=${encodeURIComponent(learnScope)}` : ''}`).catch((err: unknown) => ({
          ok: false,
          error: errorCopy('人格学习摘要读取失败', '可稍后重试', err),
        })),
      ]);
      setProposals(Array.isArray(proposalData.proposals) ? proposalData.proposals : []);
      setPersonas(Array.isArray(personaData.personas) ? personaData.personas : []);
      setToolSources(Array.isArray(personaData.toolSources) ? personaData.toolSources : []);
      setScopes(Array.isArray(scopeData.scopes) ? scopeData.scopes : []);
      setLearn(learnData ?? {});
      setError('');
      if (!bindPersonaId && personaData.personas?.length) setBindPersonaId(personaData.personas[0]!.id);
    } catch (err) {
      setError(errorCopy('人格中心加载失败', '请刷新后重试', err));
    } finally {
      setLoading(false);
    }
  }, [bindPersonaId, learnScope, pluginName, status]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const selectedTools = new Set(personaForm.selectedTools);
  const availableTools = new Set(toolSources.flatMap((source) => source.enabled ? source.tools.filter((tool) => tool.enabled).map((tool) => tool.name) : []));
  const unavailableTools = personaForm.selectedTools.filter((name) => !availableTools.has(name));

  const toggleTools = (names: string[], checked: boolean) => {
    setPersonaForm((form) => ({
      ...form,
      selectedTools: checked ? [...new Set([...form.selectedTools, ...names])] : form.selectedTools.filter((name) => !names.includes(name)),
    }));
  };

  const decide = async () => {
    if (!deciding) return;
    setBusy(`decide-${deciding.proposal.id}`);
    try {
      const result = await extApi<{ ok?: boolean; error?: string }>(
        pluginName,
        'POST',
        `proposals/${encodeURIComponent(deciding.proposal.id)}/decide`,
        { decision: deciding.decision, note: deciding.decision === 'approve' ? 'webui approve' : 'webui reject' },
      );
      if (result.ok === false) {
        setError(result.error || '裁决失败');
        return;
      }
      setDeciding(null);
      await load();
    } catch (err) {
      setError(errorCopy('裁决失败', '请刷新提案后重试', err));
    } finally {
      setBusy('');
    }
  };

  const rollback = async (proposal: Proposal) => {
    setBusy(`rollback-${proposal.id}`);
    try {
      const result = await extApi<{ ok?: boolean; error?: string }>(
        pluginName,
        'POST',
        `proposals/${encodeURIComponent(proposal.id)}/rollback`,
        {},
      );
      if (result.ok === false) setError(result.error || '回滚失败');
      await load();
    } catch (err) {
      setError(errorCopy('回滚失败', '请刷新后重试', err));
    } finally {
      setBusy('');
    }
  };

  const savePersona = async () => {
    if (!personaForm.name.trim() || !personaForm.body.trim()) {
      setPersonaError('人格名称与正文不能为空');
      return;
    }
    if (personaForm.beginDialogs.some((dialog) => !['user', 'assistant'].includes(dialog.role) || !dialog.content.trim())) {
      setPersonaError('示例对话必须选择用户或助手角色，且内容不能为空');
      return;
    }
    setPersonaError('');
    setBusy('save-persona');
    try {
      const trimmedId = personaForm.id.trim();
      const result = await extApi<{ ok?: boolean; error?: string }>(pluginName, 'POST', 'personas', {
        ...(trimmedId ? { id: trimmedId } : {}),
        name: personaForm.name.trim(),
        body: personaForm.body,
        memoryMode: personaForm.memoryMode,
        beginDialogs: personaForm.beginDialogs,
        toolMode: personaForm.toolMode,
        selectedTools: personaForm.selectedTools,
        errorReply: personaForm.errorReply,
        ...(personaModal === 'edit' ? { expectedRevision: personaForm.revision } : {}),
      });
      if (result.ok === false) {
        setPersonaError(result.error || '保存人格失败');
        return;
      }
      setPersonaModal(null);
      await load();
    } catch (err) {
      setPersonaError(errorCopy('保存人格失败', '请检查 ID 与长度后重试', err));
    } finally {
      setBusy('');
    }
  };

  const loadSelfMemories = React.useCallback(async (persona: Persona) => {
    setSelfMemLoading(true);
    setSelfMemError('');
    try {
      const data = await extApi<{ ok?: boolean; memories?: SelfMemoryItem[]; error?: string }>(
        pluginName,
        'GET',
        `personas/${encodeURIComponent(persona.id)}/memories`,
      );
      if (data.ok === false) {
        setSelfMemError(data.error || '加载自我记忆失败，请刷新后重试');
        setSelfMemories([]);
        return;
      }
      setSelfMemories(Array.isArray(data.memories) ? data.memories : []);
    } catch (err) {
      setSelfMemError(errorCopy('加载角色自我记忆失败', '请确认人格 ID 仅含字母/数字/_/- 并刷新重试', err));
      setSelfMemories([]);
    } finally {
      setSelfMemLoading(false);
    }
  }, [pluginName]);

  const openSelfMemories = (persona: Persona) => {
    setSelfMemPersona(persona);
    setSelfMemContent('');
    setSelfMemSubject('');
    void loadSelfMemories(persona);
  };

  const addSelfMemory = async () => {
    if (!selfMemPersona) return;
    const content = selfMemContent.trim();
    if (!content) {
      setSelfMemError('请输入自我记忆正文后再添加');
      return;
    }
    if ([...content].length > 500) {
      setSelfMemError('自我记忆正文最多 500 字，请精简后重试');
      return;
    }
    setBusy('add-self-memory');
    setSelfMemError('');
    try {
      const subject = selfMemSubject.trim();
      const res = await extApi<{ ok?: boolean; error?: string }>(
        pluginName,
        'POST',
        `personas/${encodeURIComponent(selfMemPersona.id)}/memories`,
        { content, ...(subject ? { subjectKey: subject } : {}) },
      );
      if (res.ok === false) {
        setSelfMemError(res.error || '添加自我记忆失败，请检查内容后重试');
        return;
      }
      setSelfMemContent('');
      setSelfMemSubject('');
      await loadSelfMemories(selfMemPersona);
    } catch (err) {
      setSelfMemError(errorCopy('添加自我记忆失败', '请检查内容不包含私密个人标识与控制字符后重试', err));
    } finally {
      setBusy('');
    }
  };

  const removeSelfMemory = async (atomId: string) => {
    if (!selfMemPersona) return;
    setBusy(`del-self-${atomId}`);
    setSelfMemError('');
    try {
      const res = await extApi<{ ok?: boolean; error?: string }>(
        pluginName,
        'DELETE',
        `personas/${encodeURIComponent(selfMemPersona.id)}/memories/${encodeURIComponent(atomId)}`,
      );
      if (res.ok === false) {
        setSelfMemError(res.error || '删除自我记忆失败，请刷新后重试');
        return;
      }
      await loadSelfMemories(selfMemPersona);
    } catch (err) {
      setSelfMemError(errorCopy('删除自我记忆失败', '请刷新后重试', err));
    } finally {
      setBusy('');
    }
  };

  const deletePersona = async (force = false) => {
    if (!deletingPersona) return;
    setBusy('delete-persona');
    try {
      const targetId = deletingPersona.persona.id;
      const result = await extApi<{ ok?: boolean; error?: string; boundSessions?: number; affectedSessions?: number }>(
        pluginName,
        'DELETE',
        `personas/${encodeURIComponent(targetId)}${force ? '?force=1' : ''}`,
      );
      if (result.ok === false) {
        const count = result.boundSessions ?? result.affectedSessions;
        if (!force && typeof count === 'number' && count > 0) {
          setDeletingPersona({ persona: deletingPersona.persona, boundCount: count });
          return;
        }
        setError(result.error || '删除人格失败');
        setDeletingPersona(null);
        return;
      }
      setDeletingPersona(null);
      await load();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!force && /409|绑定|会话/.test(msg)) {
        setDeletingPersona({ persona: deletingPersona.persona, boundCount: deletingPersona.boundCount ?? 1 });
        return;
      }
      setError(errorCopy('删除人格失败', '默认人格或仅剩一个人格不可删除，请检查后重试', err));
      setDeletingPersona(null);
    } finally {
      setBusy('');
    }
  };

  const bind = async () => {
    if (!bindScope.trim() || !bindPersonaId) {
      setError('请选择作用域与人格');
      return;
    }
    setBusy('bind');
    try {
      const result = await extApi<{ ok?: boolean; error?: string }>(pluginName, 'POST', 'personas/bind', {
        scopeKey: bindScope.trim(),
        personaId: bindPersonaId,
        boundBy: 'persona-center-react',
      });
      if (result.ok === false) {
        setError(result.error || '绑定失败');
        return;
      }
      await load();
    } catch (err) {
      setError(errorCopy('绑定失败', '请检查作用域格式后重试', err));
    } finally {
      setBusy('');
    }
  };

  const runLearn = async () => {
    if (!learnScope) {
      setError('请选择要学习的群聊作用域');
      return;
    }
    setBusy('learn');
    try {
      const result = await extApi<{ ok?: boolean; message?: string; error?: string }>(
        pluginName,
        'POST',
        'learn',
        { scopeKey: learnScope },
      );
      if (result.ok === false) setError(result.error || result.message || '特征学习失败');
      await load();
    } catch (err) {
      setError(errorCopy('特征学习失败', '请检查模型配置或稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const propose = async (feature: LearnedFeature) => {
    setBusy(`propose-${feature.id}`);
    try {
      const result = await extApi<{ ok?: boolean; message?: string; error?: string }>(
        pluginName,
        'POST',
        'learn/propose',
        { featureId: feature.id },
      );
      if (result.ok === false) setError(result.error || result.message || '提交提案失败');
      await load();
    } catch (err) {
      setError(errorCopy('提交提案失败', '请确认人格演化插件已启用', err));
    } finally {
      setBusy('');
    }
  };

  const deleteFeature = async (feature: LearnedFeature) => {
    setBusy(`feature-${feature.id}`);
    try {
      await extApi(pluginName, 'DELETE', `learn/features/${encodeURIComponent(feature.id)}`);
      await load();
    } catch (err) {
      setError(errorCopy('删除特征失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const clearSamples = async () => {
    setBusy('clear-samples');
    try {
      await extApi(pluginName, 'POST', 'learn/samples/clear', learnScope ? { scopeKey: learnScope } : {});
      await load();
    } catch (err) {
      setError(errorCopy('清空样本失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const pendingCount = proposals.filter((proposal) => proposal.status === 'pending').length;
  const features = Array.isArray(learn.features) ? learn.features : [];

  return (
    <>
      <ExtPageHeader
        icon={<FlaskConical className="size-4.5" />}
        title="人格演化与学习"
        description="提案审批、红绿 Diff 与群聊风格学习；批准前不会修改当前人设。"
        actions={
          <>
            <Button variant="outline" size="sm" loading={loading} onClick={() => void load()}>
              <RefreshCw className="size-3.5" />
              刷新
            </Button>
            <Button
              variant="brand"
              size="sm"
              onClick={() => {
                setPersonaForm(emptyPersonaForm());
                setPersonaError('');
                setExpandedSources({});
                setPersonaModal('create');
              }}
            >
              <Plus className="size-3.5" />
              新建人格
            </Button>
          </>
        }
      />

      <ExtError message={error} onRetry={() => void load()} />

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <ExtKpi label="待审批提案" value={pendingCount} detail={`当前筛选 ${proposals.length} 条`} tone={pendingCount ? 'warning' : 'success'} />
        <ExtKpi label="已捕获特征" value={features.length} detail={`${learn.totalSamples ?? 0} 条学习样本`} tone="info" />
        <ExtKpi label="人格总数" value={personas.length} detail={`${scopes.length} 个可绑定作用域`} />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <ExtSection
          title="演化提案"
          description="批准会立即应用一次并记录回滚快照。"
          actions={
            <Select value={status} onChange={(event) => setStatus(event.target.value)} selectSize="sm" wrapperClassName="w-32">
              <option value="pending">待审批</option>
              <option value="approved">已批准</option>
              <option value="rejected">已拒绝</option>
              <option value="">全部</option>
            </Select>
          }
        >
          {loading && proposals.length === 0 ? (
            <ExtLoading />
          ) : proposals.length === 0 ? (
            <EmptyState icon={<Sparkles className="size-4.5" />} title="没有提案" description="学习特征后可生成人格演化提案。" />
          ) : (
            <div className="space-y-2">
              {proposals.map((proposal) => (
                <article key={proposal.id} className="rounded-xl border border-black/[0.07] px-3.5 py-3 dark:border-white/[0.08]">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-[11px] text-zinc-500">{proposal.id}</span>
                    <Badge
                      variant={proposal.status === 'pending' ? 'warning' : proposal.status === 'approved' ? 'success' : 'destructive'}
                    >
                      {STATUS_LABEL[proposal.status] ?? proposal.status}
                    </Badge>
                    <Badge variant="outline">{proposal.personaName || proposal.personaId}</Badge>
                    {proposal.createdAt && <span className="text-[11px] text-zinc-500">{fmtTime(proposal.createdAt)}</span>}
                  </div>
                  <p className="mt-1.5 text-[12.5px] text-zinc-600 dark:text-zinc-300">{proposal.rationale || '（无理由）'}</p>
                  {proposal.blockContent && (
                    <pre className="mt-2 max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-zinc-50 p-2 font-mono text-[11.5px] text-zinc-700 dark:bg-white/[0.03] dark:text-zinc-300">
                      {proposal.blockContent}
                    </pre>
                  )}
                  {proposal.status === 'pending' && (
                    <div className="mt-2 flex gap-1.5">
                      <Button variant="success" size="xs" loading={busy === `decide-${proposal.id}`} onClick={() => setDeciding({ proposal, decision: 'approve' })}>
                        <BadgeCheck className="size-3.5" />
                        批准
                      </Button>
                      <Button variant="outline" size="xs" onClick={() => setDeciding({ proposal, decision: 'reject' })}>
                        拒绝
                      </Button>
                    </div>
                  )}
                  {proposal.status === 'approved' && (
                    <Button variant="outline" size="xs" className="mt-2" loading={busy === `rollback-${proposal.id}`} onClick={() => void rollback(proposal)}>
                      回滚到应用前
                    </Button>
                  )}
                </article>
              ))}
            </div>
          )}
        </ExtSection>

        <div className="space-y-4">
          <ExtSection
            title="人格设定"
            description="点击编辑正文与能力；绑定后该作用域使用对应人格。"
            actions={<span className="text-[12px] tabular-nums text-zinc-500 dark:text-zinc-400">{personas.length} 个</span>}
          >
            {personas.length === 0 ? (
              <EmptyState icon={<UserRound className="size-4.5" />} title="还没有人格" description="创建一个基础人格后再绑定到会话。" />
            ) : (
              <div className="divide-y divide-black/[0.06] dark:divide-white/[0.07]">
                {personas.map((persona) => (
                  <div key={persona.id} className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-[13px] font-medium text-zinc-900 dark:text-zinc-100">{persona.name}</span>
                        <span className="text-[12px] text-teal-700 dark:text-teal-400">
                          {persona.toolMode === 'none' ? '纯对话无工具' : persona.toolMode === 'selected' ? `已选 ${persona.selectedTools.length} 个工具` : '全部工具'}
                        </span>
                        <span className="text-[12px] text-zinc-500 dark:text-zinc-400">
                          · {persona.memoryMode === 'persona' ? '独立记忆' : '共用记忆'}
                        </span>
                      </div>
                      <div className="font-mono text-[12px] text-zinc-500 dark:text-zinc-400">rev {persona.revision} · {persona.id}</div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => openSelfMemories(persona)}
                      >
                        <BookOpen className="size-3.5" />
                        自我记忆
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => {
                          setPersonaForm({
                            ...persona,
                            memoryMode: persona.memoryMode === 'persona' ? 'persona' : 'shared',
                            beginDialogs: persona.beginDialogs.map((dialog) => ({ ...dialog })),
                            selectedTools: [...persona.selectedTools],
                          });
                          setPersonaError('');
                          setExpandedSources({});
                          setPersonaModal('edit');
                        }}
                      >
                        <Pencil className="size-3.5" />
                        编辑
                      </Button>
                      {persona.id !== 'kenshio' && personas.length > 1 && (
                        <Button
                          variant="ghost"
                          size="xs"
                          aria-label={`删除人格 ${persona.name}`}
                          onClick={() => setDeletingPersona({ persona })}
                        >
                          <Trash2 className="size-3.5 text-red-500" />
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="space-y-2 border-t border-black/[0.07] pt-3.5 dark:border-white/[0.08]">
              <div className="text-[12px] font-medium text-zinc-600 dark:text-zinc-300">绑定到作用域</div>
              <Input className="font-mono" placeholder="qq:group:123456" value={bindScope} onChange={(event) => setBindScope(event.target.value)} />
              {scopes.length > 0 && (
                <Select value="" onChange={(event) => setBindScope(event.target.value)} selectSize="sm">
                  <option value="">从已授权作用域选择</option>
                  {scopes.map((scope) => <option key={scope.scopeKey} value={scope.scopeKey}>{scope.scopeKey}</option>)}
                </Select>
              )}
              <Select value={bindPersonaId} onChange={(event) => setBindPersonaId(event.target.value)} selectSize="sm">
                <option value="">选择人格</option>
                {personas.map((persona) => <option key={persona.id} value={persona.id}>{persona.name}</option>)}
              </Select>
              <Button variant="outline" size="sm" loading={busy === 'bind'} onClick={() => void bind()}>绑定人格</Button>
            </div>
          </ExtSection>

          <ExtSection
            title="风格学习"
            description={learn.disabled ? learn.error || '人格学习插件未启用。' : `已收集 ${learn.totalSamples ?? 0} 条样本`}
            actions={<span className="text-[12px] tabular-nums text-zinc-500 dark:text-zinc-400">{features.length} 条特征</span>}
          >
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-[220px] flex-1 space-y-1 text-[12px] font-medium">
                <span>学习作用域</span>
                <Select value={learnScope} onChange={(event) => setLearnScope(event.target.value)} selectSize="sm">
                  <option value="">全部 / 未指定</option>
                  {learn.byScope?.map((row) => (
                    <option key={row.scopeKey} value={row.scopeKey}>{row.scopeKey}（{row.samples}）</option>
                  ))}
                  {scopes.filter((scope) => !learn.byScope?.some((row) => row.scopeKey === scope.scopeKey)).map((scope) => (
                    <option key={scope.scopeKey} value={scope.scopeKey}>{scope.scopeKey}</option>
                  ))}
                </Select>
              </div>
              <Button variant="brand" size="sm" loading={busy === 'learn'} onClick={() => void runLearn()}>开始学习</Button>
              <Button variant="outline" size="sm" loading={busy === 'clear-samples'} onClick={() => void clearSamples()}>清空样本</Button>
            </div>
            {features.length === 0 ? (
              <p className="py-4 text-center text-[13px] text-zinc-500 dark:text-zinc-400">还没有捕获到风格特征。</p>
            ) : (
              <div className="space-y-2">
                {features.map((feature) => (
                  <article key={feature.id} className="rounded-xl border border-black/[0.06] px-3 py-2.5 dark:border-white/[0.07]">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="info" size="xs">{feature.scopeKey}</Badge>
                      <span className="text-[11px] text-zinc-500">置信度 {Number(feature.confidence ?? 0).toFixed(2)}</span>
                      <span className="text-[11px] text-zinc-500">{feature.sampleCount ?? 0} 样本</span>
                      {feature.generatedAt && <span className="text-[11px] text-zinc-500">{fmtTime(feature.generatedAt)}</span>}
                    </div>
                    <p className="mt-1 text-[12.5px] text-zinc-700 dark:text-zinc-300">{feature.summary || feature.goal || '—'}</p>
                    <div className="mt-2 flex gap-1.5">
                      <Button variant="outline" size="xs" loading={busy === `propose-${feature.id}`} onClick={() => void propose(feature)}>
                        生成提案
                      </Button>
                      <Button variant="ghost" size="xs" loading={busy === `feature-${feature.id}`} onClick={() => void deleteFeature(feature)}>
                        <Trash2 className="size-3.5 text-red-500" />
                        删除
                      </Button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </ExtSection>
        </div>
      </div>

      <Modal
        open={Boolean(personaModal)}
        onOpenChange={(open) => { if (!open) setPersonaModal(null); }}
        title={personaModal === 'edit' ? '编辑人格' : '新建人格'}
        description="人格正文会进入系统提示；建议保留受控区块结构。"
        size="2xl"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setPersonaModal(null)}>取消</Button>
            <Button variant="brand" size="sm" loading={busy === 'save-persona'} onClick={() => void savePersona()}>保存</Button>
          </>
        }
      >
        <div className="space-y-4">
          {personaError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-[13px] text-red-700 dark:bg-red-500/10 dark:text-red-300">{personaError}</p>}
          <div className="grid min-w-0 grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
          <div className="min-w-0 space-y-4 lg:max-h-[62vh] lg:overflow-y-auto lg:pr-1">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-[12px] font-medium">
              <span>人格 ID（新建可留空）</span>
              <Input className="font-mono" value={personaForm.id} readOnly={personaModal === 'edit'} onChange={(event) => setPersonaForm({ ...personaForm, id: event.target.value })} />
            </label>
            <label className="space-y-1 text-[12px] font-medium">
              <span>名称</span>
              <Input value={personaForm.name} onChange={(event) => setPersonaForm({ ...personaForm, name: event.target.value })} />
            </label>
          </div>
          <div className="space-y-1 text-[12px] font-medium">
            <span>记忆隔离模式</span>
            <Select
              selectSize="sm"
              aria-label="记忆隔离模式"
              value={personaForm.memoryMode}
              onValueChange={(next) =>
                setPersonaForm({ ...personaForm, memoryMode: next === 'persona' ? 'persona' : 'shared' })
              }
              options={[
                { value: 'shared', label: '共用大脑（默认，同会话共享记忆）' },
                { value: 'persona', label: '角色独立记忆（同会话切换角色不串戏）' },
              ]}
            />
            <p className="font-normal leading-relaxed text-zinc-500 dark:text-zinc-400">
              {personaForm.memoryMode === 'persona'
                ? '独立模式下，该角色在对话中产生和召回的长期记忆与其他角色完全隔离，互不串戏。'
                : '共用模式下，该角色读写当前会话的公共记忆池，切换角色仍能接续历史背景。'}
            </p>
          </div>
          <label className="block space-y-1 text-[12px] font-medium">
            <span>人格正文</span>
            <Textarea rows={11} className="font-mono text-[12px]" value={personaForm.body} onChange={(event) => setPersonaForm({ ...personaForm, body: event.target.value })} />
          </label>
          <label className="block space-y-1 text-[12px] font-medium">
            <span>错误回复（可选）</span>
            <Textarea rows={3} value={personaForm.errorReply} onChange={(event) => setPersonaForm({ ...personaForm, errorReply: event.target.value })} aria-describedby="persona-error-reply-help" />
            <span id="persona-error-reply-help" className="block font-normal leading-relaxed text-zinc-500 dark:text-zinc-400">当该人格的模型请求失败时优先发送此回复；留空则使用默认报错文案</span>
          </label>
          <details className="border-t border-black/[0.07] pt-3 dark:border-white/[0.08]">
            <summary className="cursor-pointer text-[13px] font-medium text-zinc-800 dark:text-zinc-100">开场预设对话（可选） · {personaForm.beginDialogs.length} 条</summary>
            <div className="mt-3 space-y-3">
              <p className="text-[12px] text-zinc-500 dark:text-zinc-400">添加用户与助手消息，展示期望的对话风格。</p>
              {personaForm.beginDialogs.map((dialog, index) => (
                <div key={index} className="space-y-2 rounded-lg bg-zinc-50 p-2.5 dark:bg-white/[0.03]">
                  <div className="flex items-center gap-2">
                    <label className="flex flex-1 items-center gap-2 text-[12px]">
                      <span>角色</span>
                      <Select value={dialog.role} selectSize="sm" onChange={(event) => {
                        const role = event.target.value;
                        if (role !== 'user' && role !== 'assistant') return;
                        setPersonaForm((form) => ({ ...form, beginDialogs: form.beginDialogs.map((item, position) => position === index ? { ...item, role } : item) }));
                      }}>
                        <option value="user">用户</option>
                        <option value="assistant">助手</option>
                      </Select>
                    </label>
                    <Button variant="ghost" size="xs" aria-label={'删除第 ' + (index + 1) + ' 条示例对话'} onClick={() => setPersonaForm((form) => ({ ...form, beginDialogs: form.beginDialogs.filter((_, position) => position !== index) }))}><Trash2 className="size-3.5" /></Button>
                  </div>
                  <Textarea rows={3} aria-label={'第 ' + (index + 1) + ' 条示例对话内容'} value={dialog.content} onChange={(event) => setPersonaForm((form) => ({ ...form, beginDialogs: form.beginDialogs.map((item, position) => position === index ? { ...item, content: event.target.value } : item) }))} />
                </div>
              ))}
              <Button variant="outline" size="sm" onClick={() => setPersonaForm((form) => ({ ...form, beginDialogs: [...form.beginDialogs, { role: 'user', content: '' }, { role: 'assistant', content: '' }] }))}><Plus className="size-3.5" />添加一对消息</Button>
            </div>
          </details>
          </div>
          <section className="flex min-w-0 flex-col border-t border-black/[0.07] pt-4 dark:border-white/[0.08] lg:max-h-[62vh] lg:border-l lg:border-t-0 lg:pl-5 lg:pt-0" aria-label="人格能力 · 工具">
            <div className="shrink-0 space-y-3 pb-3">
              <h3 className="text-[15px] font-semibold text-zinc-950 dark:text-zinc-50">人格能力 · 工具</h3>
              <fieldset className="space-y-2">
                <legend className="sr-only">工具选择模式</legend>
                {([{ value: 'all', label: '选择全部工具' }, { value: 'selected', label: '选择部分工具' }, { value: 'none', label: '不选择任何工具' }] as const).map((mode) => (
                  <label key={mode.value} className="flex cursor-pointer items-center gap-2 text-[13px]">
                    <input type="radio" name="persona-tool-mode" className="size-4 accent-teal-600" value={mode.value} checked={personaForm.toolMode === mode.value} onChange={() => setPersonaForm((form) => ({ ...form, toolMode: mode.value }))} />
                    {mode.label}
                  </label>
                ))}
              </fieldset>
              {personaForm.toolMode === 'all' && <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">使用所有当前启用的工具；新增的可用工具也会自动包含。</p>}
              {personaForm.toolMode === 'none' && <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">仅进行对话，不调用工具。</p>}
            </div>
            {personaForm.toolMode === 'selected' && <div className="min-h-0 flex-1 overflow-y-auto pr-1">
              {toolSources.length === 0 && <p className="py-3 text-[12px] text-zinc-500 dark:text-zinc-400">暂无工具来源。</p>}
              <div className="divide-y divide-black/[0.06] border-t border-black/[0.06] dark:divide-white/[0.07] dark:border-white/[0.07]">
                {toolSources.map((source) => {
                  const enabledNames = source.enabled ? source.tools.filter((tool) => tool.enabled).map((tool) => tool.name) : [];
                  const enabledCount = enabledNames.filter((name) => selectedTools.has(name)).length;
                  const selectedCount = source.tools.filter((tool) => selectedTools.has(tool.name)).length;
                  const isOpen = Boolean(expandedSources[source.id]);
                  return <div key={source.id} className="py-2.5">
                    <div className="flex items-start gap-2">
                      <input type="checkbox" aria-label={source.label + '全部可用工具'} className="mt-0.5 size-4 shrink-0 accent-teal-600 disabled:opacity-40" disabled={enabledNames.length === 0} checked={enabledNames.length > 0 && enabledCount === enabledNames.length} ref={(element) => { if (element) element.indeterminate = enabledCount > 0 && enabledCount < enabledNames.length; }} onChange={(event) => toggleTools(enabledNames, event.target.checked)} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                            <span className="break-words text-[13px] font-medium text-zinc-900 dark:text-zinc-100">{source.label}</span>
                            <span className="text-[12px] text-zinc-500 dark:text-zinc-400">{SOURCE_LABEL[source.kind]}</span>
                            {!source.enabled && <span className="text-[12px] text-amber-600 dark:text-amber-400">已关闭</span>}
                          </div>
                          <button
                            type="button"
                            aria-expanded={isOpen}
                            onClick={() => setExpandedSources((prev) => ({ ...prev, [source.id]: !prev[source.id] }))}
                            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] text-teal-700 hover:bg-black/[0.04] dark:text-teal-400 dark:hover:bg-white/[0.06]"
                          >
                            {isOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                            <span>{isOpen ? '收起' : '设置'}</span>
                          </button>
                        </div>
                        <p className="mt-0.5 text-[12px] tabular-nums text-zinc-500 dark:text-zinc-400">已选 {selectedCount}/{source.tools.length} 个工具</p>
                      </div>
                    </div>
                    {isOpen && (
                      <div className="mt-2 ml-6 divide-y divide-black/[0.05] border-l border-black/[0.08] pl-3 dark:divide-white/[0.05] dark:border-white/[0.1]">
                        {source.tools.length === 0 && <p className="py-1.5 text-[12px] text-zinc-500 dark:text-zinc-400">此来源未提供工具。</p>}
                        {source.tools.map((tool) => <label key={tool.name} className="flex cursor-pointer items-start gap-2 py-1.5 text-[12px]">
                          <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-teal-600 disabled:opacity-40" disabled={!source.enabled || !tool.enabled} checked={selectedTools.has(tool.name)} onChange={(event) => toggleTools([tool.name], event.target.checked)} />
                          <span className="min-w-0">
                            <span className="block break-all font-mono text-zinc-800 dark:text-zinc-100">{tool.name}</span>
                            <span className="block break-words text-zinc-500 dark:text-zinc-400">{tool.description || '暂无描述'}</span>
                            {(!source.enabled || !tool.enabled) && <span className="text-amber-600 dark:text-amber-400">不可用</span>}
                          </span>
                        </label>)}
                      </div>
                    )}
                  </div>;
                })}
              </div>
              {unavailableTools.length > 0 && <div className="mt-3 space-y-2 border-t border-black/[0.07] pt-3 dark:border-white/[0.08]">
                <div className="flex flex-wrap items-center justify-between gap-2"><h4 className="text-[12px] font-medium">已选但当前不可用的工具 · {unavailableTools.length}</h4><Button variant="ghost" size="xs" onClick={() => toggleTools(unavailableTools, false)}>清空全部不可用</Button></div>
                <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">这些工具已关闭或已不在目录中，保留选择不会使其恢复可用。</p>
                <div className="divide-y divide-black/[0.05] dark:divide-white/[0.06]">
                  {unavailableTools.map((name) => <div key={name} className="flex items-center justify-between gap-2 py-1.5"><span className="min-w-0 break-all font-mono text-[12px] text-zinc-700 dark:text-zinc-300">{name}</span><Button variant="ghost" size="xs" aria-label={'移除不可用工具 ' + name} onClick={() => toggleTools([name], false)}>移除</Button></div>)}
                </div>
              </div>}
            </div>}
          </section>
          </div>
        </div>
      </Modal>

      <Modal
        open={Boolean(selfMemPersona)}
        onOpenChange={(open) => { if (!open) setSelfMemPersona(null); }}
        title={selfMemPersona ? `自我记忆 · ${selfMemPersona.name}` : '角色自我记忆'}
        description="跨群聊与私聊持续可见的角色自身经历、习惯与成长记录；仅写角色本人，勿记录用户私聊隐私。"
        size="lg"
        footer={
          <Button variant="outline" size="sm" onClick={() => setSelfMemPersona(null)}>关闭</Button>
        }
      >
        <div className="space-y-4">
          {selfMemError && (
            <p role="alert" className="rounded-xl bg-red-50 p-3 text-[13px] text-red-700 dark:bg-red-500/10 dark:text-red-300">
              {selfMemError}
            </p>
          )}

          <div className="space-y-2.5 rounded-xl border border-black/[0.08] bg-zinc-50/70 p-3.5 dark:border-white/[0.08] dark:bg-white/[0.03]">
            <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_180px]">
              <Input
                inputSize="sm"
                placeholder="可选主题键，例如：爱好、近期经历、口癖"
                value={selfMemSubject}
                maxLength={128}
                onChange={(event) => setSelfMemSubject(event.target.value)}
              />
              <div className="flex items-center justify-end text-[12px] font-mono text-zinc-400">
                {[...selfMemContent.trim()].length} / 500 字
              </div>
            </div>
            <Textarea
              rows={3}
              placeholder="写下角色自己的稳定经历或设定成长，例如：最近迷上手冲浅烘咖啡，聊到咖啡会特别兴奋。"
              value={selfMemContent}
              onChange={(event) => setSelfMemContent(event.target.value)}
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] text-zinc-500 dark:text-zinc-400">
                自动参与跨会话召回（每轮最多带入 4 条活跃自传）
              </span>
              <Button
                variant="brand"
                size="xs"
                loading={busy === 'add-self-memory'}
                disabled={!selfMemContent.trim()}
                onClick={() => void addSelfMemory()}
              >
                <Plus className="size-3.5" />
                写入自传
              </Button>
            </div>
          </div>

          {selfMemLoading ? (
            <p className="py-6 text-center text-[13px] text-zinc-500">正在加载角色自我记忆…</p>
          ) : selfMemories.length === 0 ? (
            <EmptyState
              icon={<BookOpen className="size-4.5" />}
              title="还没有角色自我记忆"
              description="你可以在上方手动写入，角色也会在群聊互动中自主沉淀关于自身的经历。"
            />
          ) : (
            <div className="divide-y divide-black/[0.06] rounded-xl border border-black/[0.07] dark:divide-white/[0.07] dark:border-white/[0.08]">
              {selfMemories.map((item) => (
                <div key={item.id} className="flex items-start justify-between gap-3 px-3.5 py-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-[12px]">
                      {item.subjectKey && (
                        <span className="font-mono text-teal-700 dark:text-teal-400">{item.subjectKey}</span>
                      )}
                      {item.createdAt && (
                        <span className="text-zinc-400">{fmtTime(item.createdAt)}</span>
                      )}
                    </div>
                    <p className="break-words text-[13px] leading-relaxed text-zinc-800 dark:text-zinc-200">
                      {item.content}
                    </p>
                  </div>
                  <Button
                    variant="ghost"
                    size="xs"
                    loading={busy === `del-self-${item.id}`}
                    aria-label="删除该条自我记忆"
                    onClick={() => void removeSelfMemory(item.id)}
                  >
                    <Trash2 className="size-3.5 text-red-500" />
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      </Modal>

      <Modal
        open={Boolean(deletingPersona)}
        onOpenChange={(open) => { if (!open && busy !== 'delete-persona') setDeletingPersona(null); }}
        title={deletingPersona?.boundCount ? '该人格正被会话绑定' : '删除人格？'}
        description={deletingPersona ? `${deletingPersona.persona.name} (${deletingPersona.persona.id})` : undefined}
        size="sm"
        footer={
          <>
            <Button variant="outline" size="sm" disabled={busy === 'delete-persona'} onClick={() => setDeletingPersona(null)}>取消</Button>
            <Button
              variant="destructive"
              size="sm"
              loading={busy === 'delete-persona'}
              onClick={() => void deletePersona(Boolean(deletingPersona?.boundCount))}
            >
              {deletingPersona?.boundCount ? '解绑并删除' : '确认删除'}
            </Button>
          </>
        }
      >
        <p className="text-[13px] leading-relaxed text-zinc-600 dark:text-zinc-300">
          {deletingPersona?.boundCount
            ? `仍有会话绑定到此人格，确认后将先自动解绑并改回默认人格，再删除该人格及演化记录。`
            : '删除后该人格及其演化记录会被永久移除，且不可撤销。'}
        </p>
      </Modal>

      <Modal
        open={Boolean(deciding)}
        onOpenChange={(open) => { if (!open) setDeciding(null); }}
        title={deciding?.decision === 'approve' ? '批准并应用提案？' : '拒绝提案？'}
        description={deciding ? `${deciding.proposal.id} · ${deciding.proposal.personaName || deciding.proposal.personaId}` : undefined}
        size="sm"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setDeciding(null)}>取消</Button>
            <Button
              variant={deciding?.decision === 'approve' ? 'success' : 'destructive'}
              size="sm"
              loading={Boolean(deciding && busy === `decide-${deciding.proposal.id}`)}
              onClick={() => void decide()}
            >
              {deciding?.decision === 'approve' ? '批准并应用' : '拒绝'}
            </Button>
          </>
        }
      >
        <p className="text-[13px] leading-relaxed text-zinc-600 dark:text-zinc-300">
          {deciding?.decision === 'approve'
            ? '批准后会立即修改人格正文并保存演化前快照，可在提案列表回滚。'
            : '拒绝不会修改人格正文。'}
        </p>
      </Modal>
    </>
  );
}
