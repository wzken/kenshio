import type { PluginConfigSchema, PluginItem } from '../../types.ts';

export type PackageFilter = 'all' | 'disabled' | 'failed' | 'hasPage' | 'core';
export type PluginModule = PluginItem & {
  lifecycle?: { kind: 'package' | 'source' | 'bundled'; source?: string; canClearData: boolean };
  manifest?: { id?: string; repo?: string; author?: string; version?: string; description?: string; permissions?: string[] };
};

// These are the native modules' default locations, not a filesystem listing.
// Never load plugin code to render the details of an inactive extension.
const catalog = new Map<string, [string, string, ...string[]]>([
  ['ext-command-mgr', ['指令与工具治理', '管理指令、工具的可用范围和调用权限。', 'plugin-data/ext-command-mgr/policies.json']],
  ['ext-cron', ['未来任务', '按时间、关键词、入群或外部事件安排消息与工作流。', 'memory.db · ext_cron_jobs / ext_cron_runs / ext_cron_events']],
  ['ext-knowledge-base', ['知识库', '导入文档和网页，按会话与人格检索知识并查看出处。', 'memory.db · kb_bases / kb_docs / kb_chunks / fts_kb / vec_kb']],
  ['ext-maintenance', ['备份与维护', '创建和恢复备份，导出诊断信息，管理双重验证。', 'plugin-data/ext-maintenance/backups/（按版本分目录）', 'plugin-data/ext-maintenance/（维护与安全状态）']],
  ['ext-mcp-skills', ['MCP 与技能', '连接远程工具服务，管理工具授权与技能手册。', 'mcp-servers.json', 'skills.json', 'skills/（本地技能）']],
  ['ext-observability', ['用量统计与追踪', '查看模型用量、缓存命中率、耗时与请求链路。', 'memory.db · usage_metrics / obs_*', 'plugin-data/ext-observability/state.json']],
  ['ext-persona-evolve', ['人格调整与审核', '根据学习样本提出人格调整，审核后应用或回滚。', 'plugin-data/ext-persona-evolve/evolution-snapshots.json', 'memory.db · 人格与演化记录']],
  ['ext-persona-learn', ['表达习惯采样', '在允许学习的范围内采集表达样本，提取说话习惯。', 'plugin-data/ext-persona-learn/samples.json', 'plugin-data/ext-persona-learn/features.json']],
  ['ext-qq-actions', ['QQ 互动与群管', '提供消息、成员和群管理操作，记录高风险操作审批。', 'plugin-data/ext-qq-actions/audit.jsonl']],
  ['ext-qq-notify', ['QQ 申请与通知', '处理好友和群聊申请，查看 OneBot 实例的连接与能力。', 'plugin-data/ext-qq-notify/requests.json']],
  ['ext-qq-sense', ['QQ 消息感知', '识别戳一戳、撤回与成员变化，控制事件如何进入对话。', 'plugin-data/ext-qq-sense/config.json']],
  ['ext-research', ['搜索与研究', '多源搜索、精读与对照，生成带出处的研究报告。', 'memory.db · ext_research_calls / plugin_cache（按插件隔离）']],
  ['ext-sandbox', ['隔离沙箱', '在受限环境中运行脚本，读写当前会话的工作文件。', 'workspaces/（按会话分目录）']],
  ['ext-session-rules', ['会话规则', '按会话设置唤醒方式、访问权限、角色和模型。', 'governance.json（与访问治理服务共享）']],
  ['ext-subagent', ['子代理编排', '配置专职角色，分派并行任务，跟踪进度和结果。', 'agents.json', 'history.json', 'plugin-data/ext-subagent/background-tasks.json']],
  ['ext-tts', ['语音合成', '管理音色，为角色和会话配置语音回复。', 'tts-voices/', 'cache/ext-tts/（临时音频）']],
  ['ext-webchat', ['网页聊天', '直接试聊，搜索历史消息，从已有对话创建分支。', 'plugin-data/ext-webchat/sessions.json', 'plugin-data/ext-webchat/messages/', 'memory.db · 会话账本（独立于网页历史）']],
  ['ext-workspace', ['会话工作区', '按会话管理文件、预览产物和控制空间配额。', 'workspaces/（按会话分目录）']],
  ['tool-help', ['帮助与能力目录', '列出当前可用的指令和能力，提供聊天内帮助。']],
  ['tool-ops', ['运维指令', '允许管理员在会话中重载插件或确认重启服务。', 'plugin-data/tool-ops/audit.jsonl']],
]);

export function canUpdate(plugin: PluginModule) {
  if (plugin.isCore || plugin.file !== `${plugin.id}/index.ts`) return false;
  if (plugin.lifecycle) return plugin.lifecycle.kind === 'package';
  return plugin.manifest?.id === plugin.id && Array.isArray(plugin.manifest.permissions);
}

export function canSnapshot(plugin: PluginModule) {
  return !plugin.isCore && plugin.lifecycle?.kind !== 'bundled';
}

/** Never infer removal rights from a directory name or untrusted manifest. */
export function removalAction(plugin: PluginModule) {
  if (plugin.isCore || !plugin.file || typeof plugin.lifecycle?.canClearData !== 'boolean') return;
  if (plugin.lifecycle.kind === 'package' && canUpdate(plugin)) return 'uninstall';
  if (plugin.lifecycle.kind === 'source') return 'reset';
}

function nativeInfo(plugin: PluginModule) {
  return !plugin.isCore && !canUpdate(plugin) ? catalog.get(plugin.id) : undefined;
}

export function moduleLabel(plugin: PluginModule) {
  return nativeInfo(plugin)?.[0] || plugin.schema?.title || plugin.name || plugin.id;
}

export function pluginInfo(plugin: PluginModule, version?: string) {
  const info = nativeInfo(plugin);
  return {
    label: moduleLabel(plugin),
    description: plugin.manifest?.description || info?.[1] || plugin.pageTitle || plugin.file || plugin.id,
    author: plugin.manifest?.author || (info ? 'Kenshio' : undefined),
    version: plugin.manifest?.version || (info ? version : undefined),
    storage: info?.slice(2),
    native: Boolean(info),
  };
}

export function filterPlugins(plugins: PluginModule[], filter: PackageFilter, query: string, pages: ReadonlySet<string>, pins: readonly string[]) {
  const term = query.trim().toLowerCase();
  const filtered = plugins.filter(plugin => {
    if (plugin.isCore !== (filter === 'core')) return false;
    if (filter === 'disabled' && plugin.enabled) return false;
    if (filter === 'failed' && plugin.status !== 'failed') return false;
    if (filter === 'hasPage' && !pages.has(plugin.id)) return false;
    if (!term) return true;
    const info = pluginInfo(plugin);
    return [info.label, info.author, info.description, plugin.name, plugin.id, plugin.file, plugin.schema?.title, plugin.pageTitle]
      .some(value => value?.toLowerCase().includes(term));
  });
  if (filter === 'core') return filtered;
  const order = new Map(pins.map((id, i) => [id, i]));
  return filtered.sort((a, b) => (order.get(a.id) ?? pins.length) - (order.get(b.id) ?? pins.length));
}

export function changedFields(schema: PluginConfigSchema | undefined, original: Record<string, unknown>, draft: Record<string, unknown>) {
  if (!schema) return [];
  return Object.keys(schema.fields).filter((key) => JSON.stringify(original[key]) !== JSON.stringify(draft[key]));
}
