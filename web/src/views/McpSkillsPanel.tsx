import * as React from 'react';
import { BookOpen, Download, Plus, RefreshCw, Search, Server, Trash2, Upload, Wifi, X } from 'lucide-react';
import { Modal, Switch } from '../components/ui/coss';
import { api, authHeaders, cn, errorCopy } from '../lib/utils';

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
  headers?: Record<string, string>;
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
  filePath?: string;
  updatedAt?: number;
}

interface McpDraft {
  id: string;
  name: string;
  url: string;
  transport: 'http' | 'sse' | 'streamable-http';
  headersText: string;
}

const EMPTY_MCP: McpDraft = { id: '', name: '', url: '', transport: 'streamable-http', headersText: '' };
const inputClass = 'w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-[13px] outline-none focus:border-teal-600 dark:border-zinc-800 dark:bg-zinc-900 dark:focus:border-teal-400';

function formatHeadersText(headers?: Record<string, string>): string {
  if (!headers) return '';
  return Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\n');
}

function parseHeadersText(raw: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sep = trimmed.includes(':') ? ':' : '=';
    const idx = trimmed.indexOf(sep);
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    if (key && value) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function McpSkillsPanel({ showToast }: { showToast: (text: string, type?: 'info' | 'error' | 'success') => void }) {
  const [tab, setTab] = React.useState<'mcp' | 'skills'>('mcp');
  const [servers, setServers] = React.useState<McpServer[]>([]);
  const [skills, setSkills] = React.useState<Skill[]>([]);
  const [query, setQuery] = React.useState('');
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState('');
  const [mcpDraft, setMcpDraft] = React.useState<McpDraft>(EMPTY_MCP);
  const [editingMcp, setEditingMcp] = React.useState(false);
  const [importJson, setImportJson] = React.useState('');
  const [toolsModalServer, setToolsModalServer] = React.useState<McpServer | null>(null);
  const [skillDraft, setSkillDraft] = React.useState<{ id?: string; name: string; description: string; content: string }>({ name: '', description: '', content: '' });
  const [editingSkill, setEditingSkill] = React.useState(false);
  const skillUploadRef = React.useRef<HTMLInputElement | null>(null);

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
      const headers = parseHeadersText(mcpDraft.headersText);
      const data = await api<{ ok?: boolean; error?: string }>('POST', '/api/ext/ext-mcp-skills/mcp', {
        ...(mcpDraft.id ? { id: mcpDraft.id } : {}),
        name: mcpDraft.name.trim(),
        url: mcpDraft.url.trim(),
        transport: mcpDraft.transport,
        ...(headers ? { headers } : {}),
        enabled: existing?.enabled !== false,
      });
      if (data.ok === false) throw new Error(data.error || '保存失败');
      setMcpDraft(EMPTY_MCP);
      setImportJson('');
      setEditingMcp(false);
      await load();
      showToast('MCP 服务已保存', 'success');
    } catch (err) {
      showToast(errorCopy('保存 MCP 失败', '请刷新页面后重试', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const applyImportMcpJson = () => {
    try {
      const parsed = JSON.parse(importJson) as Record<string, unknown>;
      const root = (parsed.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : parsed) as Record<string, unknown>;
      const firstEntry = Object.entries(root).find(([, value]) => value && typeof value === 'object' && ('url' in (value as Record<string, unknown>) || 'serverUrl' in (value as Record<string, unknown>)));
      if (!firstEntry) {
        showToast('未在 JSON 中找到包含服务地址的 MCP 定义，请检查后重试', 'error');
        return;
      }
      const [serverName, rawCfg] = firstEntry;
      const cfg = rawCfg as Record<string, unknown>;
      const url = String(cfg.url ?? cfg.serverUrl ?? '').trim();
      const rawType = String(cfg.transport ?? cfg.type ?? 'streamable-http').toLowerCase();
      const transport: McpDraft['transport'] = rawType === 'sse' || rawType === 'http' ? rawType : 'streamable-http';
      const headersObj = cfg.headers && typeof cfg.headers === 'object' ? (cfg.headers as Record<string, string>) : undefined;
      setMcpDraft((prev) => ({
        ...prev,
        name: serverName,
        url,
        transport,
        headersText: formatHeadersText(headersObj),
      }));
      showToast(`已从 JSON 填入「${serverName}」，核对后点击保存`, 'success');
    } catch {
      showToast('JSON 格式无效，请检查语法并粘贴标准配置后重试', 'error');
    }
  };

  const toggleMcp = async (server: McpServer, enabled: boolean) => {
    setBusy(`toggle-mcp:${server.id}`);
    try {
      const data = await api<{ ok?: boolean; error?: string }>('POST', '/api/ext/ext-mcp-skills/mcp', {
        id: server.id,
        name: server.name,
        url: server.url,
        transport: server.transport ?? 'streamable-http',
        enabled,
      });
      if (data.ok === false) throw new Error(data.error || '切换失败');
      await load();
      showToast(enabled ? `已启用 ${server.name}` : `已停用 ${server.name}`, 'success');
    } catch (err) {
      showToast(errorCopy('切换 MCP 状态失败', '请稍后重试', err), 'error');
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

  const toggleSkill = async (skill: Skill, enabled: boolean) => {
    setBusy(`toggle-skill:${skill.id}`);
    try {
      const data = await api<{ ok?: boolean; error?: string }>('POST', '/api/ext/ext-mcp-skills/skills', {
        id: skill.id,
        name: skill.name,
        description: skill.description,
        content: skill.content,
        enabled,
      });
      if (data.ok === false) throw new Error(data.error || '切换失败');
      await load();
      showToast(enabled ? `已启用技能 ${skill.name}` : `已停用技能 ${skill.name}`, 'success');
    } catch (err) {
      showToast(errorCopy('切换技能状态失败', '请稍后重试', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const uploadSkillBundle = async (file: File) => {
    setBusy('upload-skill');
    try {
      const contentBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const raw = String(reader.result ?? '');
          resolve(raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw);
        };
        reader.onerror = () => reject(new Error('文件读取失败'));
        reader.readAsDataURL(file);
      });
      const data = await api<{ ok?: boolean; error?: string; skill?: { name?: string } }>('POST', '/api/ext/ext-mcp-skills/skills/upload', {
        filename: file.name,
        contentBase64,
      });
      if (data.ok === false) throw new Error(data.error || '上传失败');
      await load();
      showToast(`技能「${data.skill?.name ?? file.name}」已导入并刷新`, 'success');
    } catch (err) {
      showToast(errorCopy('上传技能失败', '请确认文件为合法的 .md 或含 SKILL.md 的 .zip 后重试', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const exportSkillBundle = async (skill: Skill) => {
    setBusy(`export-skill:${skill.id}`);
    try {
      const res = await fetch(`/api/ext/ext-mcp-skills/skills/${encodeURIComponent(skill.id)}/export`, {
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const disposition = res.headers.get('content-disposition') ?? '';
      const nameMatch = /filename="?([^";]+)"?/i.exec(disposition);
      const filename = nameMatch?.[1] || `${skill.id}.zip`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
      showToast(`已导出技能 ${skill.name}`, 'success');
    } catch (err) {
      showToast(errorCopy('导出技能失败', '请刷新页面后重试', err), 'error');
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

  const keyword = query.trim().toLowerCase();
  const visibleServers = servers.filter((server) => !keyword || `${server.name} ${server.url} ${server.id}`.toLowerCase().includes(keyword));
  const visibleSkills = skills.filter((skill) => !keyword || `${skill.name} ${skill.description} ${skill.id}`.toLowerCase().includes(keyword));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-xl border border-zinc-200 bg-white p-0.5 text-[12px] dark:border-zinc-800 dark:bg-zinc-950">
            <button type="button" onClick={() => setTab('mcp')} className={cn('cursor-pointer rounded-lg px-3 py-1.5', tab === 'mcp' ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-950' : 'text-zinc-500')}>MCP 服务 ({servers.length})</button>
            <button type="button" onClick={() => setTab('skills')} className={cn('cursor-pointer rounded-lg px-3 py-1.5', tab === 'skills' ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-950' : 'text-zinc-500')}>技能库 ({skills.length})</button>
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={tab === 'mcp' ? '搜索 MCP 服务…' : '搜索技能名称或描述…'}
              aria-label={tab === 'mcp' ? '搜索 MCP 服务' : '搜索技能'}
              className="w-48 rounded-lg border border-zinc-200 bg-white py-1.5 pl-8 pr-2 text-[12px] outline-none focus:border-teal-600 dark:border-zinc-800 dark:bg-zinc-900 dark:focus:border-teal-400"
            />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <input
            ref={skillUploadRef}
            type="file"
            accept=".md,.zip"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void uploadSkillBundle(file);
            }}
          />
          <button type="button" onClick={() => void load()} className="cursor-pointer rounded-lg border border-zinc-200 p-1.5 text-zinc-500 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-900" title="刷新"><RefreshCw className={cn('size-3.5', loading && 'animate-spin')} /></button>
          {tab === 'mcp' ? (
            <button type="button" onClick={() => { setEditingMcp(true); setMcpDraft(EMPTY_MCP); setImportJson(''); }} className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-[#0f766e] px-2.5 py-1.5 text-[12px] text-white dark:bg-[#38b2ac] dark:text-[#051d1c]"><Plus className="size-3" />新增 MCP</button>
          ) : (
            <>
              <button type="button" disabled={busy === 'upload-skill'} onClick={() => skillUploadRef.current?.click()} className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-[12px] text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-900"><Upload className="size-3" />上传技能</button>
              <button type="button" onClick={() => { setEditingSkill(true); setSkillDraft({ name: '', description: '', content: '' }); }} className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-[#0f766e] px-2.5 py-1.5 text-[12px] text-white dark:bg-[#38b2ac] dark:text-[#051d1c]"><Plus className="size-3" />新增技能</button>
            </>
          )}
        </div>
      </div>

      {tab === 'mcp' ? (
        <div className="space-y-2">
          {editingMcp && (
            <div className="space-y-2.5 rounded-2xl border border-teal-200/80 bg-teal-50/40 p-3.5 dark:border-teal-900/60 dark:bg-teal-950/20">
              <div className="flex items-center justify-between"><h3 className="text-[13px] font-semibold">MCP 服务配置</h3><button type="button" onClick={() => setEditingMcp(false)}><X className="size-3.5 text-zinc-400" /></button></div>
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="space-y-1"><span className="text-[12px] text-zinc-500">名称</span><input className={inputClass} value={mcpDraft.name} onChange={(event) => setMcpDraft({ ...mcpDraft, name: event.target.value })} placeholder="例如 高德地图 MCP" /></label>
                <label className="space-y-1"><span className="text-[12px] text-zinc-500">传输</span><select className={inputClass} value={mcpDraft.transport} onChange={(event) => setMcpDraft({ ...mcpDraft, transport: event.target.value as McpDraft['transport'] })}><option value="streamable-http">Streamable HTTP</option><option value="http">HTTP</option><option value="sse">SSE</option></select></label>
                <label className="space-y-1 sm:col-span-2"><span className="text-[12px] text-zinc-500">服务地址</span><input className={inputClass} value={mcpDraft.url} onChange={(event) => setMcpDraft({ ...mcpDraft, url: event.target.value })} placeholder="https://example.com/mcp" /></label>
                <label className="space-y-1 sm:col-span-2"><span className="text-[12px] text-zinc-500">自定义请求头（可选，每行一条，如 Authorization: Bearer xxx）</span><textarea rows={2} className={cn(inputClass, 'font-mono text-[12px]')} value={mcpDraft.headersText} onChange={(event) => setMcpDraft({ ...mcpDraft, headersText: event.target.value })} placeholder="Authorization: Bearer your-token" /></label>
              </div>
              <details className="border-t border-black/[0.06] pt-2 dark:border-white/[0.08]">
                <summary className="cursor-pointer text-[12px] text-teal-700 dark:text-teal-400">从 Claude/Cursor mcpServers JSON 快速导入</summary>
                <div className="mt-2 space-y-1.5">
                  <textarea rows={3} className={cn(inputClass, 'font-mono text-[12px]')} value={importJson} onChange={(event) => setImportJson(event.target.value)} placeholder='{"mcpServers":{"amap":{"url":"https://...","headers":{"Authorization":"Bearer ..."}}}}' />
                  <button type="button" onClick={applyImportMcpJson} className="cursor-pointer rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-[12px] text-zinc-700 hover:bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-200">解析并填入表单</button>
                </div>
              </details>
              <div className="flex justify-end"><button type="button" disabled={busy === 'save-mcp'} onClick={() => void saveMcp()} className="cursor-pointer rounded-lg bg-[#0f766e] px-3 py-1.5 text-[12px] text-white disabled:opacity-50 dark:bg-[#38b2ac] dark:text-[#051d1c]">保存服务</button></div>
            </div>
          )}
          {visibleServers.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-zinc-200 py-12 text-center text-[13px] text-zinc-400 dark:border-zinc-800">{loading ? '加载中…' : keyword ? '没有匹配的 MCP 服务' : '还没有 MCP 服务；接入后模型可按需调用远程工具'}</div>
          ) : (
            <div className="divide-y divide-black/[0.06] border-y border-black/[0.06] dark:divide-white/[0.07] dark:border-white/[0.07]">
              {visibleServers.map((server) => (
                <div key={server.id} className="py-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Server className="size-3.5 text-zinc-400" />
                        <span className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">{server.name}</span>
                        <span className="text-[12px] text-zinc-500 dark:text-zinc-400">{server.transport ?? 'http'}</span>
                        {server.headersMasked && <span className="text-[12px] text-teal-700 dark:text-teal-400">已配鉴权头</span>}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[12px] text-zinc-500 dark:text-zinc-400">{server.url}</div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[12px] text-zinc-500 dark:text-zinc-400">
                        <span>{server.tools?.length ?? 0} 个工具</span>
                        {server.lastPingAt && <span>· 最近连接 {new Date(server.lastPingAt).toLocaleString()}</span>}
                        {server.lastLatencyMs !== undefined && <span className="tabular-nums">· {server.lastLatencyMs}ms</span>}
                        {(server.tools?.length ?? 0) > 0 && (
                          <button type="button" onClick={() => setToolsModalServer(server)} className="cursor-pointer text-teal-700 hover:underline dark:text-teal-400">
                            查看全部工具
                          </button>
                        )}
                      </div>
                      {server.lastError && <div className="mt-1.5 rounded bg-red-50 px-2 py-1 text-[12px] text-red-600 dark:bg-red-950/40 dark:text-red-300">{server.lastError}</div>}
                    </div>
                    <div className="flex items-center gap-2">
                      <Switch
                        checked={server.enabled}
                        disabled={busy === `toggle-mcp:${server.id}`}
                        onCheckedChange={(enabled) => void toggleMcp(server, enabled)}
                        aria-label={`启用 MCP ${server.name}`}
                      />
                      <button type="button" disabled={busy === `ping:${server.id}`} onClick={() => void ping(server)} className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-zinc-200 px-2 py-1 text-[12px] text-zinc-600 dark:border-zinc-800 dark:text-zinc-300"><Wifi className="size-3" />测试</button>
                      <button type="button" disabled={busy === `sync:${server.id}`} onClick={() => void sync(server)} className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-zinc-200 px-2 py-1 text-[12px] text-zinc-600 dark:border-zinc-800 dark:text-zinc-300"><RefreshCw className={cn('size-3', busy === `sync:${server.id}` && 'animate-spin')} />同步</button>
                      <button type="button" onClick={() => { setEditingMcp(true); setMcpDraft({ id: server.id, name: server.name, url: server.url, transport: (server.transport as McpDraft['transport']) ?? 'streamable-http', headersText: formatHeadersText(server.headers) }); }} className="cursor-pointer rounded-lg border border-zinc-200 px-2 py-1 text-[12px] text-zinc-600 dark:border-zinc-800 dark:text-zinc-300">编辑</button>
                      <button type="button" disabled={busy === `del:${server.id}`} onClick={() => void removeMcp(server)} className="cursor-pointer rounded-lg border border-red-200 px-1.5 py-1 text-red-500 dark:border-red-900"><Trash2 className="size-3" /></button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[1.3fr_1fr]">
          <div>
            {visibleSkills.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-zinc-200 py-12 text-center text-[13px] text-zinc-400 dark:border-zinc-800">{loading ? '加载中…' : keyword ? '没有匹配的技能' : '技能库为空；把常用步骤写成 Markdown 技能，模型会在需要时读取'}</div>
            ) : (
              <div className="divide-y divide-black/[0.06] border-y border-black/[0.06] dark:divide-white/[0.07] dark:border-white/[0.07]">
                {visibleSkills.map((skill) => (
                  <div key={skill.id} className="flex flex-wrap items-start justify-between gap-3 py-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <BookOpen className="size-3.5 text-zinc-400" />
                        <span className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">{skill.name}</span>
                        <span className="text-[12px] text-zinc-500 dark:text-zinc-400">{skill.source === 'disk' ? '磁盘技能' : 'WebUI'}</span>
                      </div>
                      <p className="mt-1 line-clamp-2 text-[12px] text-zinc-500 dark:text-zinc-400">{skill.description || '（无描述）'}</p>
                      {skill.filePath && <p className="mt-0.5 truncate font-mono text-[12px] text-zinc-400">{skill.filePath}</p>}
                    </div>
                    <div className="flex items-center gap-2">
                      <Switch
                        checked={skill.enabled}
                        disabled={busy === `toggle-skill:${skill.id}`}
                        onCheckedChange={(enabled) => void toggleSkill(skill, enabled)}
                        aria-label={`启用技能 ${skill.name}`}
                      />
                      <button type="button" disabled={busy === `export-skill:${skill.id}`} onClick={() => void exportSkillBundle(skill)} title="导出技能" aria-label={`导出技能 ${skill.name}`} className="cursor-pointer rounded-lg border border-zinc-200 px-1.5 py-1 text-zinc-600 hover:bg-zinc-50 disabled:opacity-40 dark:border-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-900"><Download className="size-3" /></button>
                      <button type="button" onClick={() => { setEditingSkill(true); setSkillDraft({ id: skill.id, name: skill.name, description: skill.description, content: skill.content }); }} className="cursor-pointer rounded-lg border border-zinc-200 px-2 py-1 text-[12px] text-zinc-600 dark:border-zinc-800 dark:text-zinc-300">编辑</button>
                      <button type="button" disabled={busy === `del-skill:${skill.id}`} onClick={() => void removeSkill(skill)} className="cursor-pointer rounded-lg border border-red-200 px-1.5 py-1 text-red-500 dark:border-red-900"><Trash2 className="size-3" /></button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
          {editingSkill && (
            <div className="space-y-2 rounded-2xl border border-teal-200/80 bg-teal-50/40 p-3.5 dark:border-teal-900/60 dark:bg-teal-950/20">
              <div className="flex items-center justify-between"><h3 className="text-[13px] font-semibold">技能 Markdown</h3><button type="button" onClick={() => setEditingSkill(false)}><X className="size-3.5 text-zinc-400" /></button></div>
              <label className="space-y-1"><span className="text-[12px] text-zinc-500">名称</span><input className={inputClass} value={skillDraft.name} onChange={(event) => setSkillDraft({ ...skillDraft, name: event.target.value })} /></label>
              <label className="space-y-1"><span className="text-[12px] text-zinc-500">描述</span><input className={inputClass} value={skillDraft.description} onChange={(event) => setSkillDraft({ ...skillDraft, description: event.target.value })} /></label>
              <label className="space-y-1"><span className="text-[12px] text-zinc-500">内容（含 front matter 或纯正文）</span><textarea rows={10} className={cn(inputClass, 'font-mono text-[12px]')} value={skillDraft.content} onChange={(event) => setSkillDraft({ ...skillDraft, content: event.target.value })} placeholder={'---\nname: 画图流程\ndescription: 何时使用\n---\n步骤…'} /></label>
              <div className="flex justify-end"><button type="button" disabled={busy === 'save-skill'} onClick={() => void saveSkill()} className="cursor-pointer rounded-lg bg-[#0f766e] px-3 py-1.5 text-[12px] text-white disabled:opacity-50 dark:bg-[#38b2ac] dark:text-[#051d1c]">保存技能</button></div>
            </div>
          )}
        </div>
      )}

      <Modal
        open={Boolean(toolsModalServer)}
        onOpenChange={(open) => { if (!open) setToolsModalServer(null); }}
        title={`${toolsModalServer?.name ?? ''} · 工具列表（${toolsModalServer?.tools?.length ?? 0}）`}
        description={toolsModalServer?.url}
        size="lg"
      >
        <div className="max-h-[60vh] divide-y divide-black/[0.06] overflow-y-auto dark:divide-white/[0.07]">
          {(toolsModalServer?.tools ?? []).map((tool) => (
            <div key={tool.name} className="py-2.5 first:pt-0 last:pb-0">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[13px] font-medium text-zinc-900 dark:text-zinc-100">{tool.name}</span>
                {tool.enabled === false && <span className="text-[12px] text-amber-600 dark:text-amber-400">已禁用</span>}
              </div>
              <p className="mt-0.5 text-[12px] text-zinc-500 dark:text-zinc-400">{tool.description || '暂无描述'}</p>
            </div>
          ))}
        </div>
      </Modal>
    </div>
  );
}
