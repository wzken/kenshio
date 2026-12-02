import * as React from 'react';
import { BookOpen, CheckCircle2, Plus, RefreshCw, Server, Trash2, Wifi, X } from 'lucide-react';
import { api, cn, errorCopy } from '../lib/utils';

interface McpTool {
  name: string;
  description?: string;
  enabled?: boolean;
}

interface McpServer {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  transport?: string;
  tools?: McpTool[];
  lastSyncAt?: number;
  lastPingAt?: number;
  lastLatencyMs?: number;
  lastError?: string;
  headersMasked?: boolean;
}

interface Skill {
  id: string;
  name: string;
  description: string;
  content: string;
  body?: string;
  enabled: boolean;
  source: 'webui' | 'disk';
  updatedAt?: number;
}

interface McpDraft {
  id: string;
  name: string;
  url: string;
  transport: 'http' | 'sse' | 'streamable-http';
}

const EMPTY_MCP: McpDraft = { id: '', name: '', url: '', transport: 'streamable-http' };
const inputClass = 'w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-[13px] outline-none focus:border-sky-400 dark:border-zinc-800 dark:bg-zinc-900';

export function McpSkillsPanel({ showToast }: { showToast: (text: string, type?: 'info' | 'error' | 'success') => void }) {
  const [tab, setTab] = React.useState<'mcp' | 'skills'>('mcp');
  const [servers, setServers] = React.useState<McpServer[]>([]);
  const [skills, setSkills] = React.useState<Skill[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState('');
  const [mcpDraft, setMcpDraft] = React.useState<McpDraft>(EMPTY_MCP);
  const [editingMcp, setEditingMcp] = React.useState(false);
  const [skillDraft, setSkillDraft] = React.useState<{ id?: string; name: string; description: string; content: string }>({ name: '', description: '', content: '' });
  const [editingSkill, setEditingSkill] = React.useState(false);

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      const [mcpData, skillData] = await Promise.all([
        api<{ servers?: McpServer[] }>('GET', '/api/ext/ext-mcp-skills/mcp'),
        api<{ skills?: Skill[] }>('GET', '/api/ext/ext-mcp-skills/skills'),
      ]);
      setServers(Array.isArray(mcpData.servers) ? mcpData.servers : []);
      setSkills(Array.isArray(skillData.skills) ? skillData.skills : []);
    } catch (err) {
      showToast(errorCopy('读取 MCP / 技能失败', '请刷新页面后重试', err), 'error');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  React.useEffect(() => { void load(); }, [load]);

  const saveMcp = async () => {
    if (!mcpDraft.name.trim() || !mcpDraft.url.trim()) {
      showToast('请填写 MCP 名称与服务地址', 'error');
      return;
    }
    setBusy('save-mcp');
    try {
      const existing = servers.find((server) => server.id === mcpDraft.id);
      const data = await api<{ ok?: boolean; error?: string }>('POST', '/api/ext/ext-mcp-skills/mcp', {
        ...(mcpDraft.id ? { id: mcpDraft.id } : {}),
        name: mcpDraft.name.trim(),
        url: mcpDraft.url.trim(),
        transport: mcpDraft.transport,
        enabled: existing?.enabled !== false,
      });
      if (data.ok === false) throw new Error(data.error || '保存失败');
      setMcpDraft(EMPTY_MCP);
      setEditingMcp(false);
      await load();
      showToast('MCP 服务已保存', 'success');
    } catch (err) {
      showToast(errorCopy('保存 MCP 失败', '请刷新页面后重试', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const ping = async (server: McpServer) => {
    setBusy(`ping:${server.id}`);
    try {
      const data = await api<{ ok?: boolean; latencyMs?: number; error?: string }>('POST', `/api/ext/ext-mcp-skills/servers/${encodeURIComponent(server.id)}/ping`);
      if (data.ok === false) throw new Error(data.error || '连接失败');
      showToast(`连接成功${data.latencyMs !== undefined ? `（${data.latencyMs}ms）` : ''}`, 'success');
      await load();
    } catch (err) {
      showToast(errorCopy('MCP 连接失败', '请刷新页面后重试', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const sync = async (server: McpServer) => {
    setBusy(`sync:${server.id}`);
    try {
      const data = await api<{
        ok?: boolean;
        server?: McpServer;
        toolsCount?: number;
        added?: number;
        removed?: number;
        error?: string;
      }>('POST', `/api/ext/ext-mcp-skills/mcp/${encodeURIComponent(server.id)}/sync`);
      if (data.ok === false) throw new Error(data.error || '同步失败');
      await load();
      const toolsCount = data.toolsCount ?? data.server?.tools?.length ?? 0;
      showToast(`工具已同步：现有 ${toolsCount} 个（新增 ${data.added ?? 0} / 移除 ${data.removed ?? 0}）`, 'success');
    } catch (err) {
      showToast(errorCopy('同步 MCP 工具失败', '请刷新页面后重试', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const removeMcp = async (server: McpServer) => {
    setBusy(`del:${server.id}`);
    try {
      await api('DELETE', `/api/ext/ext-mcp-skills/mcp/${encodeURIComponent(server.id)}`);
      await load();
      showToast('MCP 服务已删除', 'success');
    } catch (err) {
      showToast(errorCopy('删除 MCP 失败', '请刷新页面后重试', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const saveSkill = async () => {
    if (!skillDraft.name.trim() || !skillDraft.content.trim()) {
      showToast('技能名称与内容不能为空，请填写后再保存', 'error');
      return;
    }
    setBusy('save-skill');
    try {
      const existing = skills.find((skill) => skill.id === skillDraft.id);
      const data = await api<{ ok?: boolean; error?: string }>('POST', '/api/ext/ext-mcp-skills/skills', {
        ...(skillDraft.id ? { id: skillDraft.id } : {}),
        name: skillDraft.name.trim(),
        description: skillDraft.description.trim(),
        content: skillDraft.content,
        enabled: existing?.enabled !== false,
      });
      if (data.ok === false) throw new Error(data.error || '保存失败');
      setEditingSkill(false);
      setSkillDraft({ name: '', description: '', content: '' });
      await load();
      showToast('技能已保存', 'success');
    } catch (err) {
      showToast(errorCopy('保存技能失败', '请刷新页面后重试', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const removeSkill = async (skill: Skill) => {
    setBusy(`del-skill:${skill.id}`);
    try {
      await api('DELETE', `/api/ext/ext-mcp-skills/skills/${encodeURIComponent(skill.id)}`);
      await load();
      showToast('技能已删除', 'success');
    } catch (err) {
      showToast(errorCopy('删除技能失败', '请刷新页面后重试', err), 'error');
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex rounded-xl border border-zinc-200 bg-white p-0.5 text-[12px] dark:border-zinc-800 dark:bg-zinc-950">
          <button type="button" onClick={() => setTab('mcp')} className={cn('rounded-lg px-3 py-1.5', tab === 'mcp' ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-950' : 'text-zinc-500')}>MCP 服务</button>
          <button type="button" onClick={() => setTab('skills')} className={cn('rounded-lg px-3 py-1.5', tab === 'skills' ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-950' : 'text-zinc-500')}>技能库</button>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => void load()} className="rounded-lg border border-zinc-200 p-1.5 text-zinc-500 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-900" title="刷新"><RefreshCw className={cn('size-3.5', loading && 'animate-spin')} /></button>
          {tab === 'mcp' ? (
            <button type="button" onClick={() => { setEditingMcp(true); setMcpDraft(EMPTY_MCP); }} className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-2.5 py-1.5 text-[12px] text-white dark:bg-zinc-100 dark:text-zinc-950"><Plus className="size-3" />新增 MCP</button>
          ) : (
            <button type="button" onClick={() => { setEditingSkill(true); setSkillDraft({ name: '', description: '', content: '' }); }} className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-2.5 py-1.5 text-[12px] text-white dark:bg-zinc-100 dark:text-zinc-950"><Plus className="size-3" />新增技能</button>
          )}
        </div>
      </div>

      {tab === 'mcp' ? (
        <div className="space-y-2">
          {editingMcp && (
            <div className="space-y-2 rounded-2xl border border-sky-200 bg-sky-50/50 p-3 dark:border-sky-900 dark:bg-sky-950/20">
              <div className="flex items-center justify-between"><h3 className="text-[13px] font-semibold">MCP 服务配置</h3><button type="button" onClick={() => setEditingMcp(false)}><X className="size-3.5 text-zinc-400" /></button></div>
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="space-y-1"><span className="text-[12px] text-zinc-500">名称</span><input className={inputClass} value={mcpDraft.name} onChange={(event) => setMcpDraft({ ...mcpDraft, name: event.target.value })} placeholder="例如 高德地图 MCP" /></label>
                <label className="space-y-1"><span className="text-[12px] text-zinc-500">传输</span><select className={inputClass} value={mcpDraft.transport} onChange={(event) => setMcpDraft({ ...mcpDraft, transport: event.target.value as McpDraft['transport'] })}><option value="streamable-http">Streamable HTTP</option><option value="http">HTTP</option><option value="sse">SSE</option></select></label>
                <label className="space-y-1 sm:col-span-2"><span className="text-[12px] text-zinc-500">服务地址</span><input className={inputClass} value={mcpDraft.url} onChange={(event) => setMcpDraft({ ...mcpDraft, url: event.target.value })} placeholder="https://example.com/mcp" /></label>
              </div>
              <div className="flex justify-end"><button type="button" disabled={busy === 'save-mcp'} onClick={() => void saveMcp()} className="rounded-lg bg-zinc-900 px-3 py-1.5 text-[12px] text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-950">保存服务</button></div>
            </div>
          )}
          {servers.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-zinc-200 py-12 text-center text-[13px] text-zinc-400 dark:border-zinc-800">{loading ? '加载中…' : '还没有 MCP 服务；接入后模型可按需调用远程工具'}</div>
          ) : (
            servers.map((server) => (
              <div key={server.id} className="rounded-2xl border border-zinc-200/90 bg-white p-3 shadow-sm dark:border-zinc-800/90 dark:bg-zinc-950/70">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Server className="size-3.5 text-zinc-400" />
                      <span className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">{server.name}</span>
                      <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[12px] text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">{server.transport ?? 'http'}</span>
                      <span className={cn('rounded px-1.5 py-0.5 text-[12px]', server.enabled ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-950/40 dark:text-emerald-300' : 'bg-zinc-100 text-zinc-400 dark:bg-zinc-800')}>{server.enabled ? '已启用' : '已停用'}</span>
                    </div>
                    <div className="mt-1 truncate font-mono text-[12px] text-zinc-400">{server.url}</div>
                    <div className="mt-1 text-[12px] text-zinc-400">{server.tools?.length ?? 0} 个工具{server.lastPingAt ? ` · 最近连接 ${new Date(server.lastPingAt).toLocaleString()}` : ''}{server.lastLatencyMs !== undefined ? ` · ${server.lastLatencyMs}ms` : ''}</div>
                    {server.lastError && <div className="mt-1 rounded bg-red-50 px-2 py-1 text-[12px] text-red-600 dark:bg-red-950/40 dark:text-red-300">{server.lastError}</div>}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button type="button" disabled={busy === `ping:${server.id}`} onClick={() => void ping(server)} className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2 py-1 text-[12px] text-zinc-600 dark:border-zinc-800 dark:text-zinc-300"><Wifi className="size-3" />测试连接</button>
                    <button type="button" disabled={busy === `sync:${server.id}`} onClick={() => void sync(server)} className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2 py-1 text-[12px] text-zinc-600 dark:border-zinc-800 dark:text-zinc-300"><RefreshCw className={cn('size-3', busy === `sync:${server.id}` && 'animate-spin')} />同步工具</button>
                    <button type="button" onClick={() => { setEditingMcp(true); setMcpDraft({ id: server.id, name: server.name, url: server.url, transport: (server.transport as McpDraft['transport']) ?? 'streamable-http' }); }} className="rounded-lg border border-zinc-200 px-2 py-1 text-[12px] text-zinc-600 dark:border-zinc-800 dark:text-zinc-300">编辑</button>
                    <button type="button" disabled={busy === `del:${server.id}`} onClick={() => void removeMcp(server)} className="rounded-lg border border-red-200 px-1.5 py-1 text-red-500 dark:border-red-900"><Trash2 className="size-3" /></button>
                  </div>
                </div>
                {(server.tools?.length ?? 0) > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {server.tools!.slice(0, 12).map((tool) => <span key={tool.name} className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[12px] text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400" title={tool.description}>{tool.name}</span>)}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      ) : (
        <div className="grid gap-3 lg:grid-cols-[1.3fr_1fr]">
          <div className="space-y-2">
            {skills.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-zinc-200 py-12 text-center text-[13px] text-zinc-400 dark:border-zinc-800">{loading ? '加载中…' : '技能库为空；把常用步骤写成 Markdown 技能，模型会在需要时读取'}</div>
            ) : (
              skills.map((skill) => (
                <div key={skill.id} className="rounded-2xl border border-zinc-200/90 bg-white p-3 shadow-sm dark:border-zinc-800/90 dark:bg-zinc-950/70">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5"><BookOpen className="size-3.5 text-zinc-400" /><span className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">{skill.name}</span><span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[12px] text-zinc-400 dark:bg-zinc-800">{skill.source === 'disk' ? '磁盘' : 'WebUI'}</span>{skill.enabled && <CheckCircle2 className="size-3 text-emerald-500" />}</div>
                      <p className="mt-1 line-clamp-2 text-[12px] text-zinc-500 dark:text-zinc-400">{skill.description || '（无描述）'}</p>
                    </div>
                    <div className="flex gap-1.5">
                      <button type="button" onClick={() => { setEditingSkill(true); setSkillDraft({ id: skill.id, name: skill.name, description: skill.description, content: skill.content }); }} className="rounded-lg border border-zinc-200 px-2 py-1 text-[12px] text-zinc-600 dark:border-zinc-800 dark:text-zinc-300">编辑</button>
                      <button type="button" disabled={busy === `del-skill:${skill.id}`} onClick={() => void removeSkill(skill)} className="rounded-lg border border-red-200 px-1.5 py-1 text-red-500 dark:border-red-900"><Trash2 className="size-3" /></button>
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
          {editingSkill && (
            <div className="space-y-2 rounded-2xl border border-sky-200 bg-sky-50/50 p-3 dark:border-sky-900 dark:bg-sky-950/20">
              <div className="flex items-center justify-between"><h3 className="text-[13px] font-semibold">技能 Markdown</h3><button type="button" onClick={() => setEditingSkill(false)}><X className="size-3.5 text-zinc-400" /></button></div>
              <label className="space-y-1"><span className="text-[12px] text-zinc-500">名称</span><input className={inputClass} value={skillDraft.name} onChange={(event) => setSkillDraft({ ...skillDraft, name: event.target.value })} /></label>
              <label className="space-y-1"><span className="text-[12px] text-zinc-500">描述</span><input className={inputClass} value={skillDraft.description} onChange={(event) => setSkillDraft({ ...skillDraft, description: event.target.value })} /></label>
              <label className="space-y-1"><span className="text-[12px] text-zinc-500">内容（含 front matter 或纯正文）</span><textarea rows={10} className={cn(inputClass, 'font-mono text-[12px]')} value={skillDraft.content} onChange={(event) => setSkillDraft({ ...skillDraft, content: event.target.value })} placeholder={'---\nname: 画图流程\ndescription: 何时使用\n---\n步骤…'} /></label>
              <div className="flex justify-end"><button type="button" disabled={busy === 'save-skill'} onClick={() => void saveSkill()} className="rounded-lg bg-zinc-900 px-3 py-1.5 text-[12px] text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-950">保存技能</button></div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
