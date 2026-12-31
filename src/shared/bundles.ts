// Product packages are independent of the internal activation order. A package
// version can be shipped as one unit without sharing permissions or state keys.
export const bundles = [
  { id: 'foundation', label: '基础服务', description: '启动、存储、权限、日志、备份与运行诊断',
    core: ['lifecycle', 'logging', 'approval', 'auth', 'storage-sqlite', 'plugin-manager', 'webui', 'user-plugin-loader', 'maintenance-runtime', 'adapter-lifecycle', 'platform-runtime'],
    modules: ['ext-maintenance', 'ext-observability', 'tool-help', 'tool-ops'] },
  { id: 'conversation', label: '基础对话', description: '对话编排、模型服务、群规则、指令与网页试聊',
    core: ['conversation-core', 'llm-router', 'embed-builtin', 'pipeline', 'governance', 'turn-runtime', 'chat-config', 'proactive-runtime'],
    modules: ['ext-webchat', 'ext-session-rules', 'ext-command-mgr'] },
  { id: 'memory', label: '认知记忆', description: '长期记忆、召回、整理与人格学习',
    core: ['memory-system'], modules: ['ext-persona-learn', 'ext-persona-evolve'] },
  { id: 'media', label: '多媒体增强', description: '图片、语音、素材收藏与表情包策略',
    core: ['media-runtime', 'media-studio'], modules: ['ext-tts'] },
  { id: 'qq', label: 'QQ 增强', description: 'OneBot 接入、群动作、消息感知与通知',
    core: ['adapter-onebot'], modules: ['ext-qq-actions', 'ext-qq-notify', 'ext-qq-sense'] },
  { id: 'telegram', label: 'Telegram', description: 'Telegram 平台接入与消息收发',
    core: ['adapter-telegram'], modules: [] },
  { id: 'agent', label: '智能体增强', description: '子代理、技能、工具服务、研究、工作区和定时任务',
    core: ['jobs', 'local-sandbox'], modules: ['ext-cron', 'ext-mcp-skills', 'ext-research', 'ext-sandbox', 'ext-subagent', 'ext-workspace'] },
  { id: 'knowledge', label: '知识库', description: '文档管理、索引与知识检索',
    core: [], modules: ['ext-knowledge-base'] },
];
export function bundleOf(id: string, core: boolean) {
  const entry = bundles.find(b => (core ? b.core : b.modules).includes(id));
  if (entry) return { id: entry.id, label: entry.label, description: entry.description };
  if (core) return { id: 'foundation', label: '基础服务', description: '宿主组件与运行诊断' };
}
