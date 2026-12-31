import * as React from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckSquare,
  Download,
  FileText,
  Globe,
  Plus,
  RefreshCw,
  Save,
  Search,
  Server,
  Trash2,
  Upload,
  Wifi,
  Wrench,
} from 'lucide-react';
import { Button, EmptyState, Input, Modal, Select, Switch } from '../components/ui/coss';
import { api, authHeaders, cn, errorCopy } from '../lib/utils';

interface McpTool {
  name: string;
  description?: string;
  enabled?: boolean;
  pending?: 'added' | 'changed';
  reviewId?: string;
  signature?: string;
  changedFields?: string[];
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
  adminOnly?: boolean;
  scope?: string;
  triggers?: string[];
  resident?: boolean;
}

interface McpServer {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  transport: McpDraft['transport'];
  headers?: Record<string, string>;
  tools?: McpTool[];
  autoEnableFirstSync?: true;
  lastSyncAt?: number;
  lastCheckedAt?: number;
  lastOperation?: 'sync' | 'ping' | 'call';
  protocolVersion?: string;
  diff?: { added: string[]; changed: string[]; removed: string[]; truncated: boolean };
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
  revision?: number;
  version?: string;
  fingerprint?: string;
  changes?: string[];
}

interface McpDraft {
  id: string;
  name: string;
  url: string;
  transport: 'http' | 'sse' | 'streamable-http';
  headersText: string;
  autoEnableFirstSync: boolean;
}

const fieldNames: Record<string, string> = {
  inputSchema: '输入参数', outputSchema: '输出结构', annotations: '行为注解', connection: '连接设置',
  name: '名称', description: '描述', content: '手册内容', enabled: '启停状态', created: '新建',
};
const fields = (keys: string[]) => keys.map(key => fieldNames[key] ?? key).join('、');
const EMPTY_MCP: McpDraft = { id: '', name: '', url: '', transport: 'streamable-http', headersText: '', autoEnableFirstSync: true };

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

export interface McpSkillsPanelProps {
  section?: 'mcp' | 'skills';
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
}

export function McpSkillsPanel({ section = 'mcp', showToast }: McpSkillsPanelProps) {
  const [servers, setServers] = React.useState<McpServer[]>([]);
  const [skills, setSkills] = React.useState<Skill[]>([]);
  const [query, setQuery] = React.useState('');
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState('');

  // Batch select mode
  const [selecting, setSelecting] = React.useState(false);
  const [selectedIds, setSelectedIds] = React.useState<string[]>([]);

  // Modals
  const [mcpDraft, setMcpDraft] = React.useState<McpDraft>(EMPTY_MCP);
  const [editingMcp, setEditingMcp] = React.useState(false);
  const [importJson, setImportJson] = React.useState('');
  const [reviewServerId, setReviewServerId] = React.useState('');
  const toolsModalServer = servers.find(server => server.id === reviewServerId);
  const [skillDraft, setSkillDraft] = React.useState<{ id?: string; name: string; description: string; content: string }>({ name: '', description: '', content: '' });
  const [editingSkill, setEditingSkill] = React.useState(false);
  const readOnly = skills.some(skill => skill.id === skillDraft.id && skill.source === 'disk');
  const skillUploadRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    setQuery('');
    setReviewServerId('');
    setEditingSkill(false);
    setEditingMcp(false);
    setSelecting(false);
    setSelectedIds([]);
  }, [section]);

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
      showToast('请填写 MCP 名称与服务地址后重试', 'error');
      return;
    }
    setBusy('save-mcp');
    try {
      const existing = servers.find((server) => server.id === mcpDraft.id);
      const headers = parseHeadersText(mcpDraft.headersText);
      const data = await api<{
        ok: boolean; error?: string; server?: McpServer; initialSync?: { ok: boolean; error?: string };
      }>('POST', '/api/ext/ext-mcp-skills/mcp', {
        ...(mcpDraft.id ? { id: mcpDraft.id } : { autoEnableFirstSync: mcpDraft.autoEnableFirstSync }),
        name: mcpDraft.name.trim(),
        url: mcpDraft.url.trim(),
        transport: mcpDraft.transport,
        headers: headers ?? {},
        enabled: existing?.enabled !== false,
      });
      if (!data.ok || !data.server) throw new Error(data.error || '保存失败');
      setMcpDraft(EMPTY_MCP);
      setImportJson('');
      setEditingMcp(false);
      await load();
      if (data.initialSync?.ok === false) {
        showToast(`服务已保存，首次同步失败：${data.initialSync.error || '请检查连接'}。点击「同步」重试。`, 'error');
      } else if (data.initialSync?.ok) {
        const count = data.server.tools?.length ?? 0;
        showToast(`服务已保存，首次同步${count ? `已启用 ${count} 个工具` : '未发现工具'}${data.server.diff?.truncated ? '（仅保留前 64 个）' : ''}`, 'success');
      } else {
        showToast(mcpDraft.id ? 'MCP 服务已保存' : '服务已保存，点击「同步」后逐项确认工具', 'success');
      }
    } catch (err) {
      showToast(errorCopy('保存 MCP 失败', '请检查填写项后重试', err), 'error');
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
        transport: server.transport,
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
      await load();
      if (data.ok === false) throw new Error(data.error || '连接失败');
      showToast(`连接成功${data.latencyMs !== undefined ? `（${data.latencyMs}ms）` : ''}`, 'success');
    } catch (err) {
      showToast(errorCopy('MCP 连接失败', '请检查服务地址和鉴权后重试', err), 'error');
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
        changed?: number;
        removed?: number;
        error?: string;
      }>('POST', `/api/ext/ext-mcp-skills/mcp/${encodeURIComponent(server.id)}/sync`);
      await load();
      if (data.ok === false) throw new Error(data.error || '同步失败');
      setReviewServerId(server.id);
      const toolsCount = data.toolsCount ?? data.server?.tools?.length ?? 0;
      showToast(`工具已同步：现有 ${toolsCount} 个（新增 ${data.added ?? 0} / 变更 ${data.changed ?? 0} / 移除 ${data.removed ?? 0}）`, 'success');
    } catch (err) {
      showToast(errorCopy('同步 MCP 工具失败', '请稍后重试', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const confirmTool = async (server: McpServer, tool: McpTool, enabled: boolean) => {
    setBusy(`confirm:${tool.name}`);
    try {
      const data = await api<{ ok: boolean; error?: string; server?: McpServer }>('POST',
        `/api/ext/ext-mcp-skills/mcp/${encodeURIComponent(server.id)}/confirm`,
        { name: tool.name, reviewId: tool.reviewId, signature: tool.signature, enabled });
      const updated = data.server;
      if (!data.ok || !updated) throw new Error(data.error || '确认失败');
      setServers(list => list.map(item => item.id === updated.id ? updated : item));
      showToast(`${tool.name} 已确认${enabled ? '启用' : '停用'}`, 'success');
    } catch (err) {
      await load();
      showToast(errorCopy('工具确认失败', '请核对最新变更后重试', err), 'error');
    } finally { setBusy(''); }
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
      showToast(errorCopy('保存技能失败', '请检查填写项后重试', err), 'error');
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

  const batchDelete = async () => {
    if (selectedIds.length === 0) return;
    setBusy('batch-delete');
    try {
      const endpointBase = section === 'skills' ? '/api/ext/ext-mcp-skills/skills' : '/api/ext/ext-mcp-skills/mcp';
      for (const id of selectedIds) {
        await api('DELETE', `${endpointBase}/${encodeURIComponent(id)}`);
      }
      const deletedCount = selectedIds.length;
      setSelectedIds([]);
      setSelecting(false);
      await load();
      showToast(`已删除 ${deletedCount} 项`, 'success');
    } catch (err) {
      showToast(errorCopy('批量删除失败', '请刷新页面后重试', err), 'error');
    } finally {
      setBusy('');
    }
  };

  const toggleSelectId = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const keyword = query.trim().toLowerCase();
  const visibleServers = servers.filter((server) => !keyword || `${server.name} ${server.url} ${server.id}`.toLowerCase().includes(keyword));
  const visibleSkills = skills.filter((skill) => !keyword || `${skill.name} ${skill.description} ${skill.id} ${skill.filePath ?? ''}`.toLowerCase().includes(keyword));
  const allVisibleIds = section === 'skills' ? visibleSkills.filter(s => s.source === 'webui').map((s) => s.id) : visibleServers.map((s) => s.id);
  const allSelected = allVisibleIds.length > 0 && allVisibleIds.every((id) => selectedIds.includes(id));

  return (
    <div className="space-y-5">
      {/* Page header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[19px] font-semibold text-zinc-950 dark:text-zinc-50">
            {section === 'skills' ? '技能' : 'MCP'}
          </h1>
          <p className="mt-1 text-[13px] text-zinc-500 dark:text-zinc-400">
            {section === 'skills'
              ? '按需懒加载的 Markdown 技能包，模型会在命中场景时读取执行，不占常驻上下文。'
              : '管理远程 HTTP / SSE / Streamable HTTP MCP 服务器，接入后模型可按需调用外部工具。'}
          </p>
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
          <Button variant="ghost" size="icon" loading={loading} onClick={() => void load()} title="刷新">
            <RefreshCw className="size-4" />
          </Button>
          {section === 'skills' ? (
            <>
              <Button variant="outline" size="sm" disabled={busy === 'upload-skill'} onClick={() => skillUploadRef.current?.click()}>
                <Upload className="size-3.5" />
                上传技能
              </Button>
              <Button size="sm" onClick={() => { setEditingSkill(true); setSkillDraft({ name: '', description: '', content: '' }); }}>
                <Plus className="size-3.5" />
                新增技能
              </Button>
            </>
          ) : (
            <Button size="sm" onClick={() => { setEditingMcp(true); setMcpDraft(EMPTY_MCP); setImportJson(''); }}>
              <Plus className="size-3.5" />
              新增 MCP
            </Button>
          )}
        </div>
      </div>

      {/* Sub-header toolbar: 已安装 + 搜索 + 批量选择 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-[14px] font-semibold text-zinc-900 dark:text-zinc-100">
          已安装
          <span className="ml-2 font-mono text-[13px] font-normal text-zinc-400">
            {section === 'skills' ? visibleSkills.length : visibleServers.length}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-56 sm:w-64">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
            <Input
              inputSize="sm"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={section === 'skills' ? '搜索技能…' : '搜索 MCP 服务器…'}
              aria-label={section === 'skills' ? '搜索技能' : '搜索 MCP 服务器'}
              className="pl-8"
            />
          </div>

          {selecting ? (
            <div className="flex items-center gap-1.5">
              <Button
                variant="ghost"
                size="xs"
                onClick={() => setSelectedIds(allSelected ? [] : allVisibleIds)}
              >
                {allSelected ? '取消全选' : '全选'}
              </Button>
              <Button
                variant="destructive"
                size="xs"
                disabled={selectedIds.length === 0 || busy === 'batch-delete'}
                onClick={() => void batchDelete()}
              >
                <Trash2 className="size-3.5" />
                删除所选 ({selectedIds.length})
              </Button>
              <Button variant="outline" size="xs" onClick={() => { setSelecting(false); setSelectedIds([]); }}>
                取消
              </Button>
            </div>
          ) : (
            <Button
              variant="outline"
              size="sm"
              disabled={allVisibleIds.length === 0}
              onClick={() => setSelecting(true)}
            >
              <CheckSquare className="size-3.5" />
              选择
            </Button>
          )}
        </div>
      </div>

      {/* Content grid/list */}
      {section === 'skills' ? (
        visibleSkills.length === 0 ? (
          <EmptyState
            icon={<BookOpen className="size-5" />}
            title={keyword ? '没有匹配的技能' : '暂无已安装技能'}
            description={keyword ? '尝试更换关键词。' : '点击右上角「上传技能」导入 .md / .zip，或「新增技能」在线编写。'}
          />
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {visibleSkills.map((skill) => {
              const selected = selectedIds.includes(skill.id);
              return (
                <div
                  key={skill.id}
                  onClick={() => {
                    if (selecting) { if (skill.source === 'webui') toggleSelectId(skill.id); }
                    else {
                      setEditingSkill(true);
                      setSkillDraft({ id: skill.id, name: skill.name, description: skill.description, content: skill.content });
                    }
                  }}
                  className={cn(
                    'group cursor-pointer rounded-xl border bg-[var(--coss-surface,#fdfdfd)] p-4 transition-colors dark:bg-zinc-950/60',
                    selected
                      ? 'border-teal-500/80 bg-teal-50/35 dark:border-teal-400/70 dark:bg-teal-950/25'
                      : 'border-black/[0.08] hover:border-black/[0.18] dark:border-white/[0.08] dark:hover:border-white/[0.18]',
                    !skill.enabled && 'opacity-70',
                  )}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      {selecting && skill.source === 'webui' && (
                        <input
                          type="checkbox"
                          checked={selected}
                          onChange={() => toggleSelectId(skill.id)}
                          onClick={(e) => e.stopPropagation()}
                          aria-label={`选择技能 ${skill.name}`}
                          className="mt-1 size-4 shrink-0 accent-[var(--coss-brand)]"
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-[14px] font-semibold text-zinc-950 dark:text-zinc-50">{skill.name}</span>
                          <span className="rounded-md bg-zinc-100 px-1.5 py-0.5 text-[12px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                            {skill.source === 'disk' ? '本地只读' : 'WebUI'}
                          </span>
                        </div>
                        <p className="mt-1.5 line-clamp-2 text-[12.5px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                          {skill.description || '（无描述）'}
                        </p>
                        <div className="mt-2 flex flex-wrap gap-x-2 gap-y-1 text-xs text-zinc-500">
                          {skill.version && <span>版本 {skill.version}</span>}
                          {skill.revision && <span>修订 {skill.revision}</span>}
                          {skill.fingerprint && <code title="手册内容指纹">#{skill.fingerprint}</code>}
                          {skill.updatedAt && <span>{new Date(skill.updatedAt).toLocaleString()}</span>}
                          {skill.changes?.length ? <span>最近变更：{fields(skill.changes)}</span> : null}
                        </div>
                        {skill.filePath && (
                          <div className="mt-2 flex items-center gap-1.5 font-mono text-[12px] text-zinc-400">
                            <FileText className="size-3.5 shrink-0" />
                            <span className="truncate" title={skill.filePath}>路径：{skill.filePath}</span>
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        disabled={busy === `export-skill:${skill.id}`}
                        onClick={() => void exportSkillBundle(skill)}
                        title="导出技能"
                        aria-label={`导出技能 ${skill.name}`}
                        className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                      >
                        <Download className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={skill.source === 'disk' || busy === `del-skill:${skill.id}`}
                        onClick={() => void removeSkill(skill)}
                        title="删除技能"
                        aria-label={`删除技能 ${skill.name}`}
                        className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-rose-50 hover:text-rose-600 disabled:opacity-40 dark:hover:bg-rose-950/40 dark:hover:text-rose-400"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                      <Switch
                        checked={skill.enabled}
                        disabled={skill.source === 'disk' || busy === `toggle-skill:${skill.id}`}
                        onCheckedChange={(enabled) => void toggleSkill(skill, enabled)}
                        aria-label={`启用技能 ${skill.name}`}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )
      ) : (
        visibleServers.length === 0 ? (
          <EmptyState
            icon={<Server className="size-5" />}
            title={keyword ? '没有匹配的 MCP 服务器' : '暂无已安装 MCP 服务器'}
            description={keyword ? '尝试更换关键词。' : '点击右上角「新增 MCP」接入远程服务，支持粘贴 Claude / Cursor JSON 快速导入。'}
          />
        ) : (
          <div className="space-y-3">
            {visibleServers.map((server) => {
              const selected = selectedIds.includes(server.id);
              const toolCount = server.tools?.length ?? 0;
              const isConnected = server.enabled && !server.lastError && Boolean(server.lastCheckedAt || server.lastPingAt || server.lastSyncAt);
              const pending = server.tools?.filter(tool => tool.pending).length ?? 0;
              const active = server.tools?.filter(tool => !tool.pending && tool.enabled !== false).length ?? 0;
              return (
                <div
                  key={server.id}
                  onClick={() => {
                    if (selecting) toggleSelectId(server.id);
                    else {
                      setEditingMcp(true);
                      setImportJson('');
                      setMcpDraft({
                        id: server.id,
                        name: server.name,
                        url: server.url,
                        transport: server.transport,
                        headersText: formatHeadersText(server.headers),
                        autoEnableFirstSync: false,
                      });
                    }
                  }}
                  className={cn(
                    'cursor-pointer rounded-xl border bg-[var(--coss-surface,#fdfdfd)] p-4 transition-colors dark:bg-zinc-950/60',
                    selected
                      ? 'border-teal-500/80 bg-teal-50/35 dark:border-teal-400/70 dark:bg-teal-950/25'
                      : 'border-black/[0.08] hover:border-black/[0.18] dark:border-white/[0.08] dark:hover:border-white/[0.18]',
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      {selecting && (
                        <input
                          type="checkbox"
                          checked={selected}
                          onChange={() => toggleSelectId(server.id)}
                          onClick={(e) => e.stopPropagation()}
                          aria-label={`选择 MCP ${server.name}`}
                          className="mt-1 size-4 shrink-0 accent-[var(--coss-brand)]"
                        />
                      )}
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[14px] font-semibold text-zinc-950 dark:text-zinc-50">{server.name}</span>
                          <span
                            className={cn(
                              'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[12px] font-medium',
                              server.lastError
                                ? 'bg-rose-50 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300'
                                : isConnected
                                  ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                                  : 'bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400',
                            )}
                          >
                            {!server.enabled ? '已停用' : server.lastError ? '最近检查异常' : isConnected ? '最近检查正常' : '尚未检查'}
                          </span>
                          {server.headersMasked && (
                            <span className="text-[12px] text-teal-700 dark:text-teal-400">已配鉴权头</span>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-zinc-500 dark:text-zinc-400">
                          <span className="inline-flex items-center gap-1 font-mono">
                            <Globe className="size-3.5 text-zinc-400" />
                            {server.transport}
                          </span>
                          <span className="truncate font-mono text-[12px] text-zinc-400">{server.url}</span>
                        </div>

                        <div className="flex flex-wrap gap-x-3 text-xs text-zinc-500">
                          {server.protocolVersion && <span>协议 {server.protocolVersion}</span>}
                          {server.lastCheckedAt && <span>最近{{ ping: '测试', sync: '同步', call: '调用' }[server.lastOperation ?? 'ping']} · {server.lastLatencyMs} ms · {new Date(server.lastCheckedAt).toLocaleString()}</span>}
                        </div>
                        <div className="pt-0.5" onClick={(e) => e.stopPropagation()}>
                          {toolCount > 0 || server.diff ? (
                            <button
                              type="button"
                              onClick={() => setReviewServerId(server.id)}
                              className="inline-flex cursor-pointer items-center gap-1 text-[12.5px] font-medium text-teal-700 hover:underline dark:text-teal-400"
                            >
                              <Wrench className="size-3.5" />
                              工具 {active}/{toolCount} 已启用 · {pending} 待确认 · 查看变更
                            </button>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-[12.5px] text-amber-600 dark:text-amber-400">
                              <AlertTriangle className="size-3.5" />
                              {server.autoEnableFirstSync ? '首次同步未完成，点击「同步」重试并启用全部工具' : '尚未同步，点击「同步」后逐项确认工具'}
                            </span>
                          )}
                        </div>

                        {server.lastError && (
                          <p className="mt-1 rounded-md bg-rose-50 px-2.5 py-1 text-[12px] text-rose-700 dark:bg-rose-950/40 dark:text-rose-300">
                            {server.lastError}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                      <Button variant="ghost" size="xs" disabled={busy === `ping:${server.id}`} onClick={() => void ping(server)}>
                        <Wifi className="size-3.5" />
                        测试
                      </Button>
                      <Button variant="ghost" size="xs" disabled={busy === `sync:${server.id}`} onClick={() => void sync(server)}>
                        <RefreshCw className={cn('size-3.5', busy === `sync:${server.id}` && 'animate-spin')} />
                        同步
                      </Button>
                      <button
                        type="button"
                        disabled={busy === `del:${server.id}`}
                        onClick={() => void removeMcp(server)}
                        title="删除 MCP"
                        aria-label={`删除 MCP ${server.name}`}
                        className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-rose-50 hover:text-rose-600 disabled:opacity-40 dark:hover:bg-rose-950/40 dark:hover:text-rose-400"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                      <Switch
                        checked={server.enabled}
                        disabled={busy === `toggle-mcp:${server.id}`}
                        onCheckedChange={(enabled) => void toggleMcp(server, enabled)}
                        aria-label={`启用 MCP ${server.name}`}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )
      )}

      {/* MCP Edit Modal */}
      <Modal
        open={editingMcp}
        onClose={() => busy !== 'save-mcp' && setEditingMcp(false)}
        preventClose={busy === 'save-mcp'}
        title={mcpDraft.id ? `编辑 MCP · ${mcpDraft.name}` : '新增 MCP 服务器'}
        description="推荐 Streamable HTTP。旧版 SSE 使用事件端点；免握手的 POST 服务请选择 HTTP。修改地址将清除原鉴权头，连接变更后需重新确认工具。"
        size="lg"
        footer={
          <>
            <Button variant="outline" size="sm" disabled={busy === 'save-mcp'} onClick={() => setEditingMcp(false)}>取消</Button>
            <Button size="sm" loading={busy === 'save-mcp'} onClick={() => void saveMcp()}>
              <Save className="size-3.5" />
              {!mcpDraft.id && mcpDraft.autoEnableFirstSync ? (busy === 'save-mcp' ? '正在保存并同步…' : '保存并同步') : '保存服务'}
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-[13px]">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="text-[12px] font-medium text-zinc-600 dark:text-zinc-300">名称</span>
              <Input inputSize="sm" value={mcpDraft.name} onChange={(e) => setMcpDraft({ ...mcpDraft, name: e.target.value })} placeholder="例如 高德地图 MCP" />
            </label>
            <label className="space-y-1">
              <span className="text-[12px] font-medium text-zinc-600 dark:text-zinc-300">传输协议</span>
              <Select selectSize="sm" value={mcpDraft.transport} onChange={(e) => setMcpDraft({ ...mcpDraft, transport: e.target.value as McpDraft['transport'] })}>
                <option value="streamable-http">Streamable HTTP</option>
                <option value="http">HTTP</option>
                <option value="sse">SSE</option>
              </Select>
            </label>
            <label className="space-y-1 sm:col-span-2">
              <span className="text-[12px] font-medium text-zinc-600 dark:text-zinc-300">服务地址</span>
              <Input inputSize="sm" value={mcpDraft.url} onChange={(e) => setMcpDraft({ ...mcpDraft, url: e.target.value })} placeholder="https://example.com/mcp" className="font-mono" />
            </label>
            <label className="space-y-1 sm:col-span-2">
              <span className="text-[12px] font-medium text-zinc-600 dark:text-zinc-300">自定义请求头（可选，每行一条）</span>
              <textarea
                rows={2}
                value={mcpDraft.headersText}
                onChange={(e) => setMcpDraft({ ...mcpDraft, headersText: e.target.value })}
                placeholder="Authorization: Bearer your-token"
                className="w-full rounded-lg border border-black/[0.1] bg-transparent px-2.5 py-1.5 font-mono text-[12px] outline-none focus:border-teal-600 dark:border-white/[0.12] dark:focus:border-teal-400"
              />
            </label>
          </div>
          {!mcpDraft.id && <div className="space-y-1">
            <label className="flex items-center gap-2 font-medium">
              <input type="checkbox" checked={mcpDraft.autoEnableFirstSync} disabled={busy === 'save-mcp'}
                onChange={e => setMcpDraft({ ...mcpDraft, autoEnableFirstSync: e.target.checked })} />
              首次同步后启用全部工具
            </label>
            <p className="text-xs text-zinc-500">仅对可信服务勾选。取消后需手动同步并逐项确认。后续新增或变更的工具仍需确认。</p>
          </div>}
          <details className="border-t border-black/[0.06] pt-2.5 dark:border-white/[0.08]">
            <summary className="cursor-pointer text-[12px] font-medium text-teal-700 dark:text-teal-400">从 Claude / Cursor mcpServers JSON 快速导入</summary>
            <div className="mt-2 space-y-2">
              <textarea
                rows={3}
                value={importJson}
                onChange={(e) => setImportJson(e.target.value)}
                placeholder='{"mcpServers":{"amap":{"url":"https://...","headers":{"Authorization":"Bearer ..."}}}}'
                className="w-full rounded-lg border border-black/[0.1] bg-transparent px-2.5 py-1.5 font-mono text-[12px] outline-none focus:border-teal-600 dark:border-white/[0.12] dark:focus:border-teal-400"
              />
              <Button variant="outline" size="xs" onClick={applyImportMcpJson}>解析并填入表单</Button>
            </div>
          </details>
        </div>
      </Modal>

      {/* Skill Edit Modal */}
      <Modal
        open={editingSkill}
        onClose={() => busy !== 'save-skill' && setEditingSkill(false)}
        preventClose={busy === 'save-skill'}
        title={readOnly ? `查看技能 · ${skillDraft.name}` : skillDraft.id ? `编辑技能 · ${skillDraft.name}` : '新增技能'}
        description="支持标准 SKILL.md（含 YAML front matter 或纯 Markdown 正文）。"
        size="lg"
        footer={
          <>
            <Button variant="outline" size="sm" disabled={busy === 'save-skill'} onClick={() => setEditingSkill(false)}>取消</Button>
            {!readOnly && <Button size="sm" loading={busy === 'save-skill'} onClick={() => void saveSkill()}>
              <Save className="size-3.5" />
              保存技能
            </Button>}
          </>
        }
      >
        <div className="space-y-3 text-[13px]">
          <label className="block space-y-1">
            <span className="text-[12px] font-medium text-zinc-600 dark:text-zinc-300">名称</span>
            <Input readOnly={readOnly} inputSize="sm" value={skillDraft.name} onChange={(e) => setSkillDraft({ ...skillDraft, name: e.target.value })} placeholder="例如 pdf-workflow" />
          </label>
          <label className="block space-y-1">
            <span className="text-[12px] font-medium text-zinc-600 dark:text-zinc-300">描述</span>
            <Input readOnly={readOnly} inputSize="sm" value={skillDraft.description} onChange={(e) => setSkillDraft({ ...skillDraft, description: e.target.value })} placeholder="何时触发与适用场景" />
          </label>
          <label className="block space-y-1">
            <span className="text-[12px] font-medium text-zinc-600 dark:text-zinc-300">技能正文（Markdown）</span>
            <textarea
              readOnly={readOnly}
              rows={12}
              value={skillDraft.content}
              onChange={(e) => setSkillDraft({ ...skillDraft, content: e.target.value })}
              placeholder={'---\nname: 画图流程\ndescription: 何时使用\n---\n步骤…'}
              className="w-full rounded-lg border border-black/[0.1] bg-transparent px-3 py-2 font-mono text-[12px] leading-relaxed outline-none focus:border-teal-600 dark:border-white/[0.12] dark:focus:border-teal-400"
            />
          </label>
        </div>
      </Modal>

      {/* MCP Tools List Modal */}
      <Modal
        open={Boolean(toolsModalServer)}
        onOpenChange={(open) => { if (!open) setReviewServerId(''); }}
        title={`${toolsModalServer?.name ?? ''} · 工具列表（${toolsModalServer?.tools?.length ?? 0}）`}
        description="首次同步可自动启用。后续新增或签名变更的工具需确认，请核对工具行为、参数及权限。"
        size="lg"
        footer={<Button variant="outline" size="sm" onClick={() => setReviewServerId('')}>关闭</Button>}
      >
        <div className="max-h-[60vh] divide-y divide-black/[0.06] overflow-y-auto dark:divide-white/[0.07]">
          {toolsModalServer?.diff && <div className="space-y-1 break-words pb-3 text-xs text-zinc-500">
            <div>上次同步 · {toolsModalServer.lastSyncAt && new Date(toolsModalServer.lastSyncAt).toLocaleString()}</div>
            <div>新增：{toolsModalServer.diff.added.join('、') || '无'}</div>
            <div>变更：{toolsModalServer.diff.changed.join('、') || '无'}</div>
            <div>移除：{toolsModalServer.diff.removed.join('、') || '无'}</div>
            {toolsModalServer.diff.truncated && <div className="text-amber-600">已达到上限，仅保留前 64 个工具。</div>}
          </div>}
          {(toolsModalServer?.tools ?? []).map((tool) => (
            <div key={tool.name} className="py-2.5 first:pt-0 last:pb-0">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[13px] font-medium text-zinc-900 dark:text-zinc-100">{tool.name}</span>
                <span className={cn('shrink-0 text-xs', tool.pending ? 'text-amber-600 dark:text-amber-400' : 'text-zinc-500')}>
                  {tool.pending ? `${tool.pending === 'added' ? '新增' : '签名变更'} · 待确认` : tool.enabled === false ? '已禁用' : '已启用'}
                </span>
              </div>
              <p className="mt-0.5 text-[12px] text-zinc-500 dark:text-zinc-400">{tool.description || '暂无描述'}</p>
              <p className="mt-1 text-xs text-zinc-500">{tool.adminOnly ? '仅管理员' : '按工具策略'} · {tool.scope === 'private' ? '私聊' : tool.scope === 'group' ? '群聊' : '全部会话'} · {tool.resident ? '常驻' : `触发词：${tool.triggers?.join('、') || '未设置'}`}</p>
              {tool.changedFields?.length ? <p className="mt-1 text-xs text-amber-600">变更项：{fields(tool.changedFields)}</p> : null}
              <details className="mt-2 text-xs">
                <summary className="cursor-pointer text-teal-700 dark:text-teal-400">查看工具签名</summary>
                <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify({ inputSchema: tool.inputSchema, outputSchema: tool.outputSchema, annotations: tool.annotations }, null, 2)}</pre>
              </details>
              {!tool.pending && tool.signature && toolsModalServer && <div className="mt-2">
                <Button size="xs" variant="outline" disabled={!!busy} onClick={() => void confirmTool(toolsModalServer, tool, tool.enabled === false)}>
                  {tool.enabled === false ? '启用工具' : '停用工具'}
                </Button>
              </div>}
              {tool.pending && toolsModalServer && <div className="mt-2 flex flex-wrap gap-2">
                <Button size="xs" disabled={!!busy} onClick={() => void confirmTool(toolsModalServer, tool, true)}>确认并启用</Button>
                <Button size="xs" variant="outline" disabled={!!busy} onClick={() => void confirmTool(toolsModalServer, tool, false)}>确认并停用</Button>
              </div>}
            </div>
          ))}
        </div>
      </Modal>
    </div>
  );
}
