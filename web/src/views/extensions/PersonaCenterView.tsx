import * as React from 'react';
import { BadgeCheck, BookOpen, ChevronDown, ChevronRight, Cpu, FileText, Link2, Pencil, Search, Sparkles, Star, Wrench, Plus, RefreshCw, Trash2, UserRound } from 'lucide-react';
import { Badge, Button, EmptyState, Input, Modal, Select, Textarea } from '../../components/ui/coss';
import { ScopeField } from '../../components/ScopeField';
import './persona-center.css';
import { api, errorCopy } from '../../lib/utils';
import { fetchScopes, type StudioScope } from '../../lib/studio-api';
import type { ApiError } from '../../lib/utils';
import { ExtError, ExtLoading, fmtTime } from './shared';
import { PersonaPreferences, type Preferences } from './PersonaPreferences';
import type { ModelsPayload, StatusData } from '../../types';

type PersonaMemoryMode = 'shared' | 'persona';

interface Persona {
  preferences?: Preferences;
  id: string;
  name: string;
  body: string;
  revision: number;
  memoryMode: PersonaMemoryMode;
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

interface PersonaBinding {
  scopeKey: string;
  personaId: string;
}

interface PersonaCatalog {
  longTermMode: 'full' | 'readonly' | 'off';
  personas: Persona[];
  defaultPersonaId: string | null;
  bindings: PersonaBinding[];
  toolSources: ToolSource[];
}

const PersonaPreview = React.lazy(() => import('./PersonaPreview').then(m => ({ default: m.PersonaPreview })));
type EditorPane = 'profile' | 'preview' | 'models' | 'tools';
type Decision = { title: string; detail: string; action: string; danger?: boolean; run: () => void };

type ActionResult = { ok: true } | { ok: false; error: string };

type PersonaForm = Omit<Persona, 'updatedAt' | 'revision'> & {
  revision?: number;
};

const emptyPersonaForm = (): PersonaForm => ({
  id: '', name: '', body: '', memoryMode: 'shared', beginDialogs: [], toolMode: 'all', selectedTools: [], errorReply: '',
});

function openerGroups(dialogs: Persona['beginDialogs']) {
  const groups: Array<{ start: number; messages: Persona['beginDialogs'] }> = [];
  for (let index = 0; index < dialogs.length; index++) {
    const message = dialogs[index]!;
    const reply = dialogs[index + 1];
    if (message.role === 'user' && reply?.role === 'assistant') {
      groups.push({ start: index, messages: [message, reply] });
      index++;
    } else {
      groups.push({ start: index, messages: [message] });
    }
  }
  return groups;
}

const SOURCE_LABEL = { builtin: '内置', plugin: '插件', mcp: 'MCP', skill: '技能' };

export function PersonaCenterView({ models, owners, connections }: { models: ModelsPayload; owners: string[]; connections?: StatusData['connections'] }) {
  const accounts = [{ key: 'bot:web', name: '网页聊天' }, ...(connections ?? []).map(c => ({
    name: c.name, key: `bot:${c.adapter.replace(/^onebot(?=-|$)/, 'qq')}`,
  }))];
  const [{ personas, defaultPersonaId, bindings, toolSources, longTermMode }, setCatalog] = React.useState<PersonaCatalog>({
    personas: [], defaultPersonaId: null, bindings: [], toolSources: [], longTermMode: 'off',
  });
  const [scopes, setScopes] = React.useState<StudioScope[]>([]);
  const [bindScope, setBindScope] = React.useState('');
  const [selectedId, setSelectedId] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [allBindings, setAllBindings] = React.useState(false);
  const [manual, setManual] = React.useState(false);
  const [scopeError, setScopeError] = React.useState('');
  const [scopeLoading, setScopeLoading] = React.useState(false);
  const [decision, setDecision] = React.useState<Decision | null>(null);
  const [pane, setPane] = React.useState<EditorPane>('profile');
  const [notice, setNotice] = React.useState('');
  React.useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 3500);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const selected = personas.find(p => p.id === selectedId) ?? personas.find(p => p.id === defaultPersonaId) ?? personas[0];
  const bindPersonaId = selected?.id;
  const memoryRequest = React.useRef(0);
  const [loading, setLoading] = React.useState(true);
  const loadRequest = React.useRef(0);
  const [loadError, setLoadError] = React.useState('');
  const [busy, setBusy] = React.useState('');
  const [error, setError] = React.useState('');
  const [personaModal, setPersonaModal] = React.useState<'create' | 'edit' | null>(null);
  const [personaForm, setPersonaForm] = React.useState<PersonaForm>(emptyPersonaForm);
  const initialForm = React.useRef<PersonaForm>(emptyPersonaForm());
  const dirty = Boolean(personaModal) && JSON.stringify(initialForm.current) !== JSON.stringify(personaForm);
  const [personaError, setPersonaError] = React.useState('');
  const exampleSection = React.useRef<HTMLDetailsElement>(null);
  const [expandedSources, setExpandedSources] = React.useState<Record<string, boolean>>({});
  const [deletingPersona, setDeletingPersona] = React.useState<{ persona: Persona; boundCount?: number } | null>(null);
  const [selfMemPersona, setSelfMemPersona] = React.useState<Persona | null>(null);
  const [selfMemories, setSelfMemories] = React.useState<SelfMemoryItem[]>([]);
  const [selfMemLoading, setSelfMemLoading] = React.useState(false);
  const [selfMemError, setSelfMemError] = React.useState('');
  const [selfMemContent, setSelfMemContent] = React.useState('');
  const [selfMemSubject, setSelfMemSubject] = React.useState('');

  const load = React.useCallback(async () => {
    const request = ++loadRequest.current;
    setLoading(true);
    setLoadError('');
    try {
      const data = await api<PersonaCatalog>('GET', '/api/cognitive/personas');
      if (request !== loadRequest.current) return;
      setCatalog(data);
      setSelectedId(id => data.personas.some(p => p.id === id) ? id : data.defaultPersonaId ?? data.personas[0]?.id ?? '');
    } catch (err) {
      if (request === loadRequest.current) setLoadError(errorCopy('人格加载失败', '请刷新后重试', err));
    } finally {
      if (request === loadRequest.current) setLoading(false);
    }
  }, []);

  React.useEffect(() => { void load(); }, [load]);

  const scopeRequest = React.useRef(0);
  const reloadScopes = React.useCallback(async () => {
    const request = ++scopeRequest.current;
    setScopeLoading(true);
    setScopeError('');
    try {
      const items = await fetchScopes();
      if (request === scopeRequest.current) setScopes(items);
    } catch {
      if (request === scopeRequest.current) setScopeError('空间列表加载失败，可手填或刷新。');
    } finally {
      if (request === scopeRequest.current) setScopeLoading(false);
    }
  }, []);
  React.useEffect(() => { void reloadScopes(); }, [reloadScopes]);

  const refresh = () => {
    setError('');
    setBindScope('');
    void load();
  };

  const selectedTools = new Set(personaForm.selectedTools);
  const availableTools = new Set(toolSources.flatMap((source) => source.enabled ? source.tools.filter((tool) => tool.enabled).map((tool) => tool.name) : []));
  const unavailableTools = personaForm.selectedTools.filter((name) => !availableTools.has(name));

  const toggleTools = (names: string[], checked: boolean) => {
    setPersonaForm((form) => ({
      ...form,
      selectedTools: checked ? [...new Set([...form.selectedTools, ...names])] : form.selectedTools.filter((name) => !names.includes(name)),
    }));
  };

  const savePersona = async () => {
    if (!personaForm.name.trim() || !personaForm.body.trim()) {
      setPane('profile');
      setPersonaError('人格名称与正文不能为空');
      return;
    }
    if (personaForm.beginDialogs.some((dialog) => !['user', 'assistant'].includes(dialog.role) || !dialog.content.trim())) {
      setPane('profile');
      if (exampleSection.current) exampleSection.current.open = true;
      setPersonaError('示例对话必须选择用户或助手角色，且内容不能为空');
      return;
    }
    setPersonaError('');
    setBusy('save-persona');
    setError('');
    try {
      const trimmedId = personaForm.id.trim();
      const result = await api<{ ok: boolean; persona: Persona; error?: string }>(personaModal === 'edit' ? 'PUT' : 'POST', '/api/cognitive/personas', {
        ...(trimmedId ? { id: trimmedId } : {}),
        name: personaForm.name.trim(),
        body: personaForm.body,
        memoryMode: personaForm.memoryMode,
        preferences: personaForm.preferences ?? {},
        beginDialogs: personaForm.beginDialogs,
        toolMode: personaForm.toolMode,
        selectedTools: personaForm.selectedTools,
        errorReply: personaForm.errorReply,
        expectedRevision: personaModal === 'edit' ? personaForm.revision : 0,
      });
      if (result.ok === false) {
        setPersonaError(result.error || '保存人格失败');
        return;
      }
      setPersonaModal(null);
      setNotice(personaModal === 'create' ? '人格已创建' : '人格设置已保存');
      setSelectedId(result.persona.id);
      setAllBindings(false);
      setQuery('');
      setBindScope('');
      await load();
    } catch (err) {
      setPersonaError(errorCopy('保存人格失败', '请检查 ID 与长度后重试', err));
    } finally {
      setBusy('');
    }
  };

  const loadSelfMemories = React.useCallback(async (persona: Persona) => {
    const request = ++memoryRequest.current;
    setSelfMemLoading(true);
    setSelfMemError('');
    try {
      const data = await api<{ ok?: boolean; memories?: SelfMemoryItem[]; error?: string }>(
        'GET',
        `/api/cognitive/personas/${encodeURIComponent(persona.id)}/memories`,
      );
      if (request !== memoryRequest.current) return;
      if (data.ok === false) {
        setSelfMemError(data.error || '加载自我记忆失败，请刷新后重试');
        setSelfMemories([]);
        return;
      }
      setSelfMemories(Array.isArray(data.memories) ? data.memories : []);
    } catch (err) {
      if (request !== memoryRequest.current) return;
      setSelfMemError(errorCopy('加载角色自我记忆失败', '请确认人格 ID 仅含字母/数字/_/- 并刷新重试', err));
      setSelfMemories([]);
    } finally {
      if (request === memoryRequest.current) setSelfMemLoading(false);
    }
  }, []);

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
      const res = await api<{ ok?: boolean; error?: string }>(
        'POST',
        `/api/cognitive/personas/${encodeURIComponent(selfMemPersona.id)}/memories`,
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
      const res = await api<{ ok?: boolean; error?: string }>(
        'DELETE',
        `/api/cognitive/personas/${encodeURIComponent(selfMemPersona.id)}/memories/${encodeURIComponent(atomId)}`,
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
    setError('');
    try {
      const targetId = deletingPersona.persona.id;
      await api(
        'DELETE',
        `/api/cognitive/personas/${encodeURIComponent(targetId)}${force ? '?force=1' : ''}`,
      );
      setDeletingPersona(null);
      setNotice('人格已删除');
      setSelectedId('');
      setBindScope('');
      setQuery('');
      await load();
    } catch (err) {
      const data = err instanceof Error ? (err as ApiError).data : undefined;
      if (!force && data?.code === 'bound_sessions' && typeof data.affectedSessions === 'number') {
        setDeletingPersona({ persona: deletingPersona.persona, boundCount: data.affectedSessions });
        return;
      }
      setError(errorCopy('删除人格失败', '请检查默认人格、会话绑定及关联记忆后重试', err));
      setDeletingPersona(null);
    } finally {
      setBusy('');
    }
  };

  const bind = async () => {
    if (!bindScope.trim() || !bindPersonaId) {
      setError('请填写会话标识并选择人格');
      return;
    }
    setBusy('bind');
    setError('');
    try {
      const result = await api<ActionResult>('POST', '/api/cognitive/personas/bind', {
        scopeKey: bindScope.trim(),
        personaId: bindPersonaId,
      });
      if (result.ok === false) {
        setError(errorCopy('设置会话人格失败', '请检查会话标识后重试', result.error));
        return;
      }
      setBindScope('');
      setAllBindings(false);
      setNotice('已绑定当前人格');
      await load();
    } catch (err) {
      setError(errorCopy('设置会话人格失败', '请检查会话标识后重试', err));
    } finally {
      setBusy('');
    }
  };

  const changeDefault = async (persona: Persona) => {
    setBusy(`default-${persona.id}`);
    setError('');
    try {
      const result = await api<ActionResult>('POST', `/api/cognitive/personas/${encodeURIComponent(persona.id)}/default`);
      if (!result.ok) throw new Error(result.error);
      setNotice('已更换默认人格');
      await load();
    } catch (err) {
      setError(errorCopy('设置默认人格失败', '请刷新后重试', err));
    } finally {
      setBusy('');
    }
  };

  const unbind = async ({ scopeKey, personaId }: PersonaBinding) => {
    setBusy(`unbind-${scopeKey}`);
    setError('');
    try {
      const result = await api<ActionResult>('POST', '/api/cognitive/personas/unbind', { scopeKey, personaId });
      if (!result.ok) throw new Error(result.error);
      setNotice('已解除绑定');
      await load();
    } catch (err) {
      setError(errorCopy('清除会话覆盖失败', '请刷新会话列表后重试', err));
    } finally {
      setBusy('');
    }
  };

  const personaNames = new Map(personas.map((persona) => [persona.id, persona.name]));
  const defaultPersona = personas.find((persona) => persona.id === defaultPersonaId);
  const openers = openerGroups(personaForm.beginDialogs);
  const visibleError = error || loadError;

  const locked = loading || Boolean(busy || loadError);
  const filtered = personas.filter(p => `${p.name} ${p.id}`.toLowerCase().includes(query.trim().toLowerCase()));
  const counts = new Map<string, number>();
  for (const binding of bindings) counts.set(binding.personaId, (counts.get(binding.personaId) ?? 0) + 1);
  const visibleBindings = allBindings ? bindings : bindings.filter(b => b.personaId === bindPersonaId);
  const previous = bindings.find(b => b.scopeKey === bindScope.trim());
  const isDefault = selected?.id === defaultPersonaId;
  const openEditor = (persona?: Persona, section: EditorPane = 'profile') => {
    initialForm.current = persona ?? emptyPersonaForm();
    setPersonaForm(initialForm.current);
    setPersonaError('');
    setExpandedSources({});
    setPane(section);
    setPersonaModal(persona ? 'edit' : 'create');
  };
  const closeEditor = () => {
    if (!dirty) setPersonaModal(null);
    else setDecision({ title: '放弃修改？', detail: '未保存的人格设置将丢失。', action: '放弃修改', danger: true, run: () => setPersonaModal(null) });
  };
  const memoryDirty = Boolean(selfMemPersona && (selfMemContent || selfMemSubject));
  const closeMemory = () => {
    if (!memoryDirty) setSelfMemPersona(null);
    else setDecision({ title: '放弃自我记忆草稿？', detail: '尚未写入的内容将丢失。', action: '放弃草稿', danger: true, run: () => setSelfMemPersona(null) });
  };

  return (
    <div data-config-dirty={dirty || memoryDirty || Boolean(busy)} className="persona-center">
      <header className="pc-line pc-heading">
        <div className="min-w-0 flex-1">
          <h2>人格管理</h2>
          <p>{defaultPersona ? `未单独指定人格时，默认使用「${defaultPersona.name}」。` : '设置对话风格、模型与工具权限。'}</p>
        </div>
        <div className="pc-actions">
          {notice && !visibleError && <span role="status" className="pc-hint">{notice}</span>}
          <Button variant="outline" size="sm" loading={loading} disabled={Boolean(busy)} onClick={refresh} aria-label="刷新人格列表" title="刷新人格列表">
            {!loading && <RefreshCw className="size-3.5" />}
          </Button>
          <Button variant="brand" size="sm" disabled={locked} onClick={() => openEditor()}><Plus className="size-4" />新建人格</Button>
        </div>
      </header>
      {visibleError && <div role="alert"><ExtError message={visibleError} onRetry={refresh} /></div>}
      {!loading && !loadError && longTermMode !== 'full' && (
        <p className="pc-note">长期记忆{longTermMode === 'readonly' ? '只读' : '已关闭'}。人格和会话绑定仍可编辑，风格采样与演化暂停。</p>
      )}
      {!selected ? loading ? <ExtLoading label="正在加载人格…" /> : !loadError && (
        <div className="pc-empty"><EmptyState icon={<UserRound className="size-5" />} title="还没有人格" description="点击「新建人格」，填写名称和正文，即可开始配置对话风格。" /></div>
      ) : (
        <div className="pc-workspace">
          <aside className="pc-directory" aria-label="人格档案列表">
            <div className="pc-line"><h3>人格档案</h3><span>{filtered.length} / {personas.length}</span></div>
            <label className="pc-search"><Search size={15} /><Input type="search" inputSize="sm" aria-label="搜索人格" placeholder="搜索名称或 ID" value={query} onChange={e => setQuery(e.target.value)} /></label>
            <div className="pc-list">
              {filtered.map(p => <button type="button" key={p.id} className="pc-row" aria-pressed={p.id === selected.id} disabled={locked}
                onClick={() => { setSelectedId(p.id); setBindScope(''); setAllBindings(false); setError(''); }}>
                <span aria-hidden="true" className="pc-initial">{Array.from(p.name)[0]}</span>
                <span className="min-w-0 flex-1"><strong className="block truncate">{p.name}</strong><small className="block truncate">{p.id}</small></span>
                <span className="pc-tail">{p.id === defaultPersonaId && <Star size={13} fill="currentColor" aria-label="默认人格" />}<small>{counts.get(p.id) ?? 0} 绑定</small></span>
              </button>)}
              {!filtered.length && <p className="pc-hint">没有匹配的人格。<Button size="xs" variant="ghost" onClick={() => setQuery('')}>清空搜索</Button></p>}
            </div>
          </aside>
          <section className="pc-detail" aria-label="人格详情">
            <div className="pc-section">
              <div className="pc-line">
                <div className="min-w-0">
                  <div className="pc-actions"><h3 className="pc-name">{selected.name}</h3>{isDefault && <Badge size="xs"><BadgeCheck size={13} />当前默认</Badge>}</div>
                  <p className="pc-hint">{selected.id} · 版本 {selected.revision}{selected.updatedAt ? ` · ${fmtTime(selected.updatedAt)} 更新` : null}</p>
                </div>
                <div className="pc-actions">
                  {!isDefault && <Button variant="outline" size="sm" disabled={locked} onClick={() => setDecision({
                    title: '更换默认人格？', detail: `未单独指定人格的会话将改用「${selected.name}」（${selected.id}）。现有绑定不变。`, action: '设为默认', run: () => void changeDefault(selected),
                  })}><Star size={14} />设为默认</Button>}
                  <Button variant="brand" size="sm" disabled={locked} onClick={() => openEditor(selected)}><Pencil size={14} />编辑人格</Button>
                </div>
              </div>
              <p className="pc-preview">{selected.body.trim().slice(0, 600)}</p>
              <div className="pc-settings">
                <button disabled={locked} onClick={() => openEditor(selected, 'models')}><Cpu size={16} /><span>对话模型</span><strong title={selected.preferences?.modelUid}>{selected.preferences?.modelUid ?? '跟随系统路由'}</strong><ChevronRight size={14} /></button>
                <button disabled={locked} onClick={() => openEditor(selected, 'tools')}><Wrench size={16} /><span>工具权限</span><strong>{selected.toolMode === 'none' ? '无工具' : selected.toolMode === 'selected' ? `已选 ${selected.selectedTools.length} 个工具` : '全部工具'}</strong><ChevronRight size={14} /></button>
                <button disabled={locked} onClick={() => openEditor(selected)}><FileText size={16} /><span>记忆模式</span><strong>{selected.memoryMode === 'persona' ? '独立记忆' : '共用记忆'}</strong><ChevronRight size={14} /></button>
              </div>
              <div className="pc-actions">
                <Button variant="outline" size="xs" disabled={locked} onClick={() => openEditor(selected, 'preview')}><Sparkles size={14} />人格预演</Button>
                {longTermMode !== 'off' && <Button variant="outline" size="xs" disabled={locked} onClick={() => openSelfMemories(selected)}><BookOpen size={14} />自我记忆</Button>}
                {selected.preferences?.knowledgeBaseIds && <span className="pc-hint">知识库 · {selected.preferences.knowledgeBaseIds.length}</span>}
                {selected.preferences?.voiceProfileId && <span className="pc-hint">专属音色</span>}
                {!isDefault && personas.length > 1 && <Button variant="ghost" size="xs" className="ml-auto text-[var(--coss-danger-fg)]" disabled={locked} aria-label={`删除人格 ${selected.name}`} onClick={() => setDeletingPersona({ persona: selected })}><Trash2 size={14} />删除人格</Button>}
              </div>
            </div>
            <div className="pc-section pc-bindings">
              <div className="pc-line">
                <h3><Link2 size={17} />机器人与会话绑定</h3>
                <Button variant="ghost" size="xs" onClick={() => setAllBindings(!allBindings)}>{allBindings ? '只看当前人格' : `查看全部绑定 (${bindings.length})`}</Button>
              </div>
              <p className="pc-hint">优先级：会话规则 › 指定会话 › 机器人 › 全局默认人格</p>
              <form onSubmit={event => {
                event.preventDefault();
                if (locked || !bindScope.trim() || previous?.personaId === selected.id) return;
                if (previous) setDecision({ title: '替换已有绑定？', detail: `${previous.scopeKey} 将从「${personaNames.get(previous.personaId) ?? previous.personaId}」切换到「${selected.name}」（${selected.id}）。`, action: '替换绑定', run: () => void bind() });
                else void bind();
              }}>
                <fieldset disabled={locked} className="min-w-0 space-y-3">
                  <div className="pc-actions"><span className="pc-hint">机器人</span>{accounts.map(account => <Button key={account.key} size="xs" variant={bindScope === account.key ? 'brand' : 'outline'} aria-pressed={bindScope === account.key} onClick={() => { setManual(false); setBindScope(account.key); }}>{account.name}</Button>)}</div>
                  <div className="pc-line">
                    <ScopeField compact scopes={scopes} value={!manual && bindScope.startsWith('bot:') ? '' : bindScope} onChange={setBindScope} manual={manual} onManualChange={next => { setManual(next); if (next) setBindScope(''); }} loading={scopeLoading} error={scopeError} onReload={() => void reloadScopes()} />
                    <Button type="submit" variant="outline" size="sm" disabled={locked || !bindScope.trim() || previous?.personaId === selected.id} loading={busy === 'bind'}><Link2 size={14} />{previous?.personaId === selected.id ? '已绑定' : previous ? '替换绑定' : '绑定当前人格'}</Button>
                  </div>
                  {bindScope && <p className="pc-hint">{bindScope} → {selected.name}（{selected.id}）</p>}
                </fieldset>
              </form>
              <ul aria-label={allBindings ? '全部绑定' : '当前人格绑定'}>
                {visibleBindings.map(binding => <li key={binding.scopeKey} className="pc-line">
                  <div className="min-w-0"><strong>{accounts.find(c => c.key === binding.scopeKey)?.name ?? binding.scopeKey}</strong><p className="pc-hint">{personaNames.get(binding.personaId) ?? binding.personaId} · {binding.personaId}</p></div>
                  <Button variant="ghost" size="xs" disabled={locked} loading={busy === `unbind-${binding.scopeKey}`} aria-label={`清除 ${binding.scopeKey} 的人格覆盖`} onClick={() => setDecision({
                    title: '解除人格绑定？', detail: `${binding.scopeKey} 将不再指定「${personaNames.get(binding.personaId) ?? binding.personaId}」，改为按会话规则和默认设置选择人格。`, action: '解除绑定', danger: true, run: () => void unbind(binding),
                  })}>解除绑定</Button>
                </li>)}
              </ul>
              {!visibleBindings.length && <p className="pc-hint">{allBindings ? '暂无绑定。' : '当前人格还没有单独绑定的机器人或会话。'}</p>}
            </div>
          </section>
        </div>
      )}

      <Modal
        open={Boolean(personaModal)}
        preventClose={busy === 'save-persona'}
        onOpenChange={(open) => { if (!open) closeEditor(); }}
        title={personaModal === 'edit' ? `编辑人格 · ${initialForm.current.name}` : '新建人格'}
        description="人格正文会进入系统提示。保存后，使用该人格的会话将应用新设置。"
        size="xl"
        className="pc-editor"
        footer={
          <div className="pc-actions w-full justify-end">
            {personaError && <p role="alert" className="mr-auto min-w-0 flex-[1_1_14rem] text-[13px] text-[var(--coss-danger-fg)]">{personaError}</p>}
            <Button variant="outline" size="sm" disabled={busy === 'save-persona'} onClick={closeEditor}>取消</Button>
            <Button variant="brand" size="sm" disabled={personaModal === 'edit' && !dirty} loading={busy === 'save-persona'} onClick={() => void savePersona()}>保存</Button>
          </div>
        }
      >
        <div className="space-y-4">
          <div className="pc-panes" role="group" aria-label="编辑分区">
            {([['profile', FileText, '人格设定'], ['preview', Sparkles, '人格预演'], ['models', Cpu, '模型与偏好'], ['tools', Wrench, '工具权限']] as const).map(([key, Icon, label]) => (
              <button key={key} type="button" aria-pressed={pane === key} onClick={() => setPane(key)}><Icon size={15} />{label}</button>
            ))}
          </div>
          <fieldset className="min-w-0" disabled={busy === 'save-persona'}>
            <div hidden={pane !== 'profile'} className="min-w-0 space-y-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="space-y-1 text-[12px] font-medium">
                  <span>名称</span>
                  <Input required maxLength={64} placeholder="例如：写作助手" value={personaForm.name} onChange={(event) => setPersonaForm({ ...personaForm, name: event.target.value })} />
                </label>
                <label className="space-y-1 text-[12px] font-medium">
                  <span>人格 ID{personaModal === 'edit' ? '（只读）' : '（可选）'}</span>
                  <Input className="font-mono" maxLength={64} placeholder="留空自动生成" value={personaForm.id} readOnly={personaModal === 'edit'} onChange={(event) => setPersonaForm({ ...personaForm, id: event.target.value })} />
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
                    { value: 'shared', label: '共用记忆（默认）' },
                    { value: 'persona', label: '独立记忆' },
                  ]}
                />
                <p className="font-normal leading-relaxed text-[var(--coss-muted)]">
                  {longTermMode === 'off' ? '长期记忆已关闭。此设置会保留，不会开启召回或学习。'
                    : personaForm.memoryMode === 'persona'
                      ? '仅使用当前人格的记忆分区。'
                      : '同一会话中的人格可使用共享记忆分区。'}
                </p>
              </div>
              <label className="block space-y-1 text-[12px] font-medium">
                <span>人格正文</span>
                <Textarea required maxLength={200000} rows={8} placeholder="描述人格的身份、语气和行为边界…" className="font-mono text-[13px]" value={personaForm.body} onChange={(event) => setPersonaForm({ ...personaForm, body: event.target.value })} />
              </label>
              <Button size="xs" variant="outline" onClick={() => setPane('preview')}><Sparkles size={14} />看看在群里会怎么表现</Button>
              <label className="block space-y-1 text-[12px] font-medium">
                <span>错误回复（可选）</span>
                <Textarea rows={3} value={personaForm.errorReply} onChange={(event) => setPersonaForm({ ...personaForm, errorReply: event.target.value })} aria-describedby="persona-error-reply-help" />
                <span id="persona-error-reply-help" className="block font-normal leading-relaxed text-[var(--coss-muted)]">当该人格的模型请求失败时优先发送此回复；留空则使用默认报错文案</span>
              </label>
              <details ref={exampleSection} className="border-t border-[var(--coss-border)] pt-3">
                <summary className="cursor-pointer text-[13px] font-medium text-[var(--coss-text)]">开场预设对话（可选） · {personaForm.beginDialogs.length} 条消息</summary>
                <div className="mt-3 space-y-3">
                  <p className="text-[12px] text-[var(--coss-muted)]">填入一条用户消息和一条助手回复，示范希望人格采用的对话风格。</p>
                  {openers.map(({ start, messages }, index) => (
                    <fieldset key={start} className="min-w-0 border-t border-[var(--coss-border)] py-2.5">
                      <legend className="px-1 text-[12px] font-medium">示例 {index + 1}</legend>
                      <div className="space-y-2">
                        {messages.map((dialog, offset) => (
                          <label key={offset} className="block space-y-1 text-[12px] font-medium">
                            <span>{dialog.role === 'user' ? '用户消息' : '助手回复'}</span>
                            <Textarea rows={2} value={dialog.content} onChange={(event) => {
                              const content = event.target.value;
                              setPersonaForm((form) => ({
                                ...form,
                                beginDialogs: form.beginDialogs.map((item, position) => position === start + offset ? { ...item, content } : item),
                              }));
                            }} />
                          </label>
                        ))}
                        <Button variant="ghost" size="xs" aria-label={`删除示例 ${index + 1}`} onClick={() => setPersonaForm((form) => ({
                          ...form,
                          beginDialogs: form.beginDialogs.filter((_, position) => position < start || position >= start + messages.length),
                        }))}>
                          <Trash2 className="size-3.5" /> 删除示例
                        </Button>
                      </div>
                    </fieldset>
                  ))}
                  <Button variant="outline" size="sm" onClick={() => setPersonaForm((form) => ({
                    ...form,
                    beginDialogs: [...form.beginDialogs, { role: 'user', content: '' }, { role: 'assistant', content: '' }],
                  }))}>
                    <Plus className="size-3.5" /> 添加一对消息
                  </Button>
                </div>
              </details>
            </div>
            {personaModal && pane === 'preview' && <React.Suspense fallback={<p role="status" className="pc-hint">正在载入本地预演…</p>}>
              <PersonaPreview name={personaForm.name} body={personaForm.body} original={initialForm.current.body}
                proactiveOff={personaForm.preferences?.proactive === 'off'} memeOff={personaForm.preferences?.memeTags?.length === 0}
                onEdit={body => setPersonaForm(form => ({ ...form, body }))} />
            </React.Suspense>}
            <div hidden={pane !== 'models'}>
              <PersonaPreferences models={models} owners={owners} personaId={personaForm.id} value={personaForm.preferences}
                onChange={preferences => setPersonaForm(form => ({ ...form, preferences }))} />
            </div>
            <section hidden={pane !== 'tools'} aria-label="人格能力 · 工具">
              <div className="shrink-0 space-y-3 pb-3">
                <h3 className="text-[15px] font-semibold text-[var(--coss-text)]">人格能力 · 工具</h3>
                <fieldset className="space-y-2">
                  <legend className="sr-only">工具选择模式</legend>
                  {([{ value: 'all', label: '选择全部工具' }, { value: 'selected', label: '选择部分工具' }, { value: 'none', label: '不选择任何工具' }] as const).map((mode) => (
                    <label key={mode.value} className="flex cursor-pointer items-center gap-2 text-[13px]">
                      <input type="radio" name="persona-tool-mode" className="size-4 accent-[var(--coss-brand)]" value={mode.value} checked={personaForm.toolMode === mode.value} onChange={() => setPersonaForm((form) => ({ ...form, toolMode: mode.value }))} />
                      {mode.label}
                    </label>
                  ))}
                </fieldset>
                {personaForm.toolMode === 'all' && <p className="text-[12px] leading-relaxed text-[var(--coss-muted)]">使用所有当前启用的工具；新增的可用工具也会自动包含。</p>}
                {personaForm.toolMode === 'none' && <p className="text-[12px] leading-relaxed text-[var(--coss-muted)]">仅进行对话，不调用工具。</p>}
              </div>
              {personaForm.toolMode === 'selected' && <div className="min-h-0 flex-1 overflow-y-auto pr-1">
                {toolSources.length === 0 && <p className="py-3 text-[12px] text-[var(--coss-muted)]">暂无工具来源。</p>}
                <div className="divide-y divide-[var(--coss-border)] border-t border-[var(--coss-border)]">
                  {toolSources.map((source) => {
                    const enabledNames = source.enabled ? source.tools.filter((tool) => tool.enabled).map((tool) => tool.name) : [];
                    const enabledCount = enabledNames.filter((name) => selectedTools.has(name)).length;
                    const selectedCount = source.tools.filter((tool) => selectedTools.has(tool.name)).length;
                    const isOpen = Boolean(expandedSources[source.id]);
                    return <div key={source.id} className="py-2.5">
                      <div className="flex items-start gap-2">
                        <input type="checkbox" aria-label={source.label + '全部可用工具'} className="mt-0.5 size-4 shrink-0 accent-[var(--coss-brand)] disabled:opacity-40" disabled={enabledNames.length === 0} checked={enabledNames.length > 0 && enabledCount === enabledNames.length} ref={(element) => { if (element) element.indeterminate = enabledCount > 0 && enabledCount < enabledNames.length; }} onChange={(event) => toggleTools(enabledNames, event.target.checked)} />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                              <span className="break-words text-[13px] font-medium text-[var(--coss-text)]">{source.label}</span>
                              <span className="text-[12px] text-[var(--coss-muted)]">{SOURCE_LABEL[source.kind]}</span>
                              {!source.enabled && <span className="text-[12px] text-[var(--coss-warning-fg)]">已关闭</span>}
                            </div>
                            <button
                              type="button"
                              aria-expanded={isOpen}
                              onClick={() => setExpandedSources((prev) => ({ ...prev, [source.id]: !prev[source.id] }))}
                              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] text-[var(--coss-brand-fg)] hover:bg-[var(--coss-brand-soft)]"
                            >
                              {isOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                              <span>{isOpen ? '收起' : '设置'}</span>
                            </button>
                          </div>
                          <p className="mt-0.5 text-[12px] tabular-nums text-[var(--coss-muted)]">已选 {selectedCount}/{source.tools.length} 个工具</p>
                        </div>
                      </div>
                      {isOpen && (
                        <div className="mt-2 ml-6 divide-y divide-[var(--coss-border)] border-l border-[var(--coss-border)] pl-3">
                          {source.tools.length === 0 && <p className="py-1.5 text-[12px] text-[var(--coss-muted)]">此来源未提供工具。</p>}
                          {source.tools.map((tool) => <label key={tool.name} className="flex cursor-pointer items-start gap-2 py-1.5 text-[12px]">
                            <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-[var(--coss-brand)] disabled:opacity-40" disabled={!source.enabled || !tool.enabled} checked={selectedTools.has(tool.name)} onChange={(event) => toggleTools([tool.name], event.target.checked)} />
                            <span className="min-w-0">
                              <span className="block break-all font-mono text-[var(--coss-text)]">{tool.name}</span>
                              <span className="block break-words text-[var(--coss-muted)]">{tool.description || '暂无描述'}</span>
                              {(!source.enabled || !tool.enabled) && <span className="text-[var(--coss-warning-fg)]">不可用</span>}
                            </span>
                          </label>)}
                        </div>
                      )}
                    </div>;
                  })}
                </div>
                {unavailableTools.length > 0 && <div className="mt-3 space-y-2 border-t border-[var(--coss-border)] pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2"><h4 className="text-[12px] font-medium">已选但当前不可用的工具 · {unavailableTools.length}</h4><Button variant="ghost" size="xs" onClick={() => toggleTools(unavailableTools, false)}>清空全部不可用</Button></div>
                  <p className="text-[12px] leading-relaxed text-[var(--coss-muted)]">这些工具已关闭或已不在目录中，保留选择不会使其恢复可用。</p>
                  <div className="divide-y divide-[var(--coss-border)]">
                    {unavailableTools.map((name) => <div key={name} className="flex items-center justify-between gap-2 py-1.5"><span className="min-w-0 break-all font-mono text-[12px] text-[var(--coss-text)]">{name}</span><Button variant="ghost" size="xs" aria-label={'移除不可用工具 ' + name} onClick={() => toggleTools([name], false)}>移除</Button></div>)}
                  </div>
                </div>}
              </div>}
            </section>
          </fieldset>
        </div>
      </Modal>

      <Modal
        open={Boolean(selfMemPersona)}
        preventClose={Boolean(busy)}
        onOpenChange={(open) => { if (!open) closeMemory(); }}
        title={selfMemPersona ? `自我记忆 · ${selfMemPersona.name}` : '角色自我记忆'}
        description="跨群聊与私聊持续可见的角色自身经历、习惯与成长记录；仅写角色本人，勿记录用户私聊隐私。"
        size="lg"
        footer={
          <Button variant="outline" size="sm" disabled={Boolean(busy)} onClick={closeMemory}>关闭</Button>
        }
      >
        <div className="space-y-4">
          {selfMemError && (
            <p role="alert" className="rounded-xl bg-[var(--coss-danger-soft)] p-3 text-[13px] text-[var(--coss-danger-fg)]">
              {selfMemError}
            </p>
          )}

          {longTermMode === 'full' && (
            <fieldset disabled={Boolean(busy)} className="min-w-0 space-y-2.5 border-b border-[var(--coss-border)] pb-4">
              <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_180px]">
                <Input
                  inputSize="sm"
                  aria-label="自我记忆主题"
                  placeholder="可选主题键，例如：爱好、近期经历、口癖"
                  value={selfMemSubject}
                  maxLength={128}
                  onChange={(event) => setSelfMemSubject(event.target.value)}
                />
                <div className="flex items-center justify-end text-[12px] font-mono text-[var(--coss-muted)]">
                  {[...selfMemContent.trim()].length} / 500 字
                </div>
              </div>
              <Textarea
                rows={3}
                aria-label="自我记忆正文"
                placeholder="写下角色自己的稳定经历或设定成长，例如：最近迷上手冲浅烘咖啡，聊到咖啡会特别兴奋。"
                value={selfMemContent}
                onChange={(event) => setSelfMemContent(event.target.value)}
              />
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] text-[var(--coss-muted)]">
                  自动参与跨会话召回（每轮最多带入 4 条活跃自传）
                </span>
                <Button
                  variant="brand"
                  size="xs"
                  loading={busy === 'add-self-memory'}
                  disabled={Boolean(busy) || selfMemLoading || !selfMemContent.trim()}
                  onClick={() => void addSelfMemory()}
                >
                  <Plus className="size-3.5" />
                  写入自传
                </Button>
              </div>
            </fieldset>
          )}

          {selfMemLoading ? (
            <p className="py-6 text-center text-[13px] text-[var(--coss-muted)]">正在加载角色自我记忆…</p>
          ) : selfMemories.length === 0 ? (
            <EmptyState
              icon={<BookOpen className="size-4.5" />}
              title="还没有角色自我记忆"
              description={longTermMode === 'full' ? '可在上方手动写入角色经历。' : '当前为只读模式。'}
            />
          ) : (
            <div className="divide-y divide-[var(--coss-border)]">
              {selfMemories.map((item) => (
                <div key={item.id} className="flex items-start justify-between gap-3 py-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-[12px]">
                      {item.subjectKey && (
                        <span className="break-all font-mono text-[var(--coss-brand-fg)]">{item.subjectKey}</span>
                      )}
                      {item.createdAt && (
                        <span className="text-[var(--coss-muted)]">{fmtTime(item.createdAt)}</span>
                      )}
                    </div>
                    <p className="break-words text-[13px] leading-relaxed text-[var(--coss-text)]">
                      {item.content}
                    </p>
                  </div>
                  {longTermMode === 'full' && (
                    <Button
                      variant="ghost"
                      size="xs"
                      loading={busy === `del-self-${item.id}`}
                      aria-label="删除该条自我记忆"
                      disabled={Boolean(busy)}
                      onClick={() => setDecision({ title: '删除这条自我记忆？', detail: item.content, action: '确认删除', danger: true, run: () => void removeSelfMemory(item.id) })}
                    >
                      <Trash2 className="size-3.5 text-[var(--coss-danger-fg)]" />
                    </Button>
                  )}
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
        <p className="text-[13px] leading-relaxed text-[var(--coss-muted)]">
          {deletingPersona?.boundCount
            ? `仍有 ${deletingPersona.boundCount} 个会话使用此人格。确认后将清除这些覆盖并删除该人格及其演化记录。`
            : '删除后该人格及其演化记录会被永久移除，且不可撤销。'}
        </p>
      </Modal>

      <Modal open={Boolean(decision)} onOpenChange={open => { if (!open) setDecision(null); }} title={decision?.title} size="sm"
        footer={<>
          <Button variant="outline" size="sm" onClick={() => setDecision(null)}>取消</Button>
          <Button variant={decision?.danger ? 'destructive' : 'brand'} size="sm" onClick={() => { setDecision(null); decision?.run(); }}>{decision?.action}</Button>
        </>}>
        <p className="break-words text-[13px] leading-relaxed">{decision?.detail}</p>
      </Modal>
    </div>
  );
}
