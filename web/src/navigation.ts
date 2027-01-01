/** Studio 路由表。网页试聊与真实平台的只读历史是两个独立入口。 */
import type React from 'react';
import {
  BarChart3,
  Blocks,
  Bot,
  BookOpen,
  Brain,
  Clock,
  Box,
  Database,
  FileCode2,
  FlaskConical,
  FolderOpen,
  House,
  Layers,
  MessageSquare,
  Network,
  Puzzle,
  ScrollText,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  UserRound,
  Users,
  Volume2,
  Wrench,
} from 'lucide-react';

/* -------------------------------------------------------------------------- */
/* 1. 一级导航与二级工作台 Tab 定义                                             */
/* -------------------------------------------------------------------------- */

export type PrimaryNavId =
  | 'overview' | 'bots' | 'models' | 'extensions' | 'config' | 'observability'
  | 'cognitive' | 'chat' | 'system';

export interface NavItemSpec {
  id: Exclude<PrimaryNavId, 'system'>;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  /** 进入该页时，桌面端侧边栏自动收窄为图标细栏（沉浸式聊天体验） */
  compactRail?: boolean;
  /** 可选徽标来源 */
  badgeKey?: 'pendingApprovals' | 'failedPlugins';
}

export const PRIMARY_NAV_ITEMS: readonly NavItemSpec[] = [
  { id: 'overview', label: '总览', icon: House, badgeKey: 'pendingApprovals' },
  { id: 'bots', label: '机器人', icon: Bot },
  { id: 'models', label: '模型提供商', icon: Box },
  { id: 'extensions', label: '插件', icon: Puzzle, badgeKey: 'failedPlugins' },
  { id: 'config', label: '配置', icon: SlidersHorizontal },
  { id: 'observability', label: '数据与日志', icon: Database },
  { id: 'cognitive', label: '记忆与媒体', icon: Brain },
  { id: 'chat', label: '聊天', icon: MessageSquare, compactRail: true },
] as const;

export const SYSTEM_NAV_ITEM = {
  id: 'system' as const,
  label: '系统设置',
  icon: Settings,
};

export interface SubTabSpec {
  id: string;
  label: string;
}

/**
 * 每个一级工作台内部的二级 Tab 映射表。
 */
export const WORKSPACE_SUB_TABS: Record<PrimaryNavId, readonly SubTabSpec[]> = {
  overview: [
    { id: 'dashboard', label: '运行总览' },
    { id: 'approvals', label: '待审批' },
  ],
  chat: [
    { id: 'webchat', label: '对话工作台' },
  ],
  bots: [{ id: 'platforms', label: '平台与接入' }],
  config: [
    { id: 'ai', label: 'AI 与对话' },            // pipeline + llm-router + embed-builtin
    { id: 'access', label: '访问与治理' },       // governance + approval + 会话覆盖
    { id: 'system', label: '系统与存储' },       // system-settings + logging + storage + webui
  ],
  models: [
    { id: 'providers', label: '模型提供商' },
    { id: 'routing', label: '任务路由' },        // 7 种任务角色绑定 + llm-router 策略
    { id: 'embedding', label: '向量引擎' },      // embed-builtin 与外部向量配置
    { id: 'catalog', label: '模型库' },
  ],
  cognitive: [
    { id: 'space', label: '记忆首页' },
    { id: 'media', label: '媒体与表情包' },
    { id: 'personas', label: '人格管理' },
    { id: 'wm', label: '工作记忆' },
    { id: 'flow', label: '决策链路' },
    { id: 'memory', label: '记忆设置' },
  ],
  extensions: [
    { id: 'installed', label: '插件' },
    { id: 'skills', label: '技能' },
    { id: 'mcp', label: 'MCP' },
    { id: 'commands', label: '能力中心' },
  ],
  observability: [
    { id: 'stats', label: '统计' },
    { id: 'conversations', label: '对话' },
    { id: 'logs', label: '日志' },           // 滚到底自动跟随，上翻自动暂停
    { id: 'trace', label: '追踪' },
  ],
  system: [
    { id: 'general', label: '常规与网络' },      // 时区、代理、镜像、缓存上限
    { id: 'appearance', label: '外观与主题' },   // 亮暗双模、背景微纹理与实时演示
    { id: 'security', label: '安全与 2FA' },
    { id: 'maintenance', label: '备份与诊断' },
  ],
};

/* -------------------------------------------------------------------------- */
/* 2. 工作台与独立扩展页路由                                                    */
/* -------------------------------------------------------------------------- */

export const MEMORY_TOOLS = ['portraits', 'list', 'graph', 'reviews', 'connection', 'care', 'proactive',
  'dream', 'retention', 'lab', 'eval', 'quality', 'cost', 'maintenance'] as const;
export type MemoryTool = typeof MEMORY_TOOLS[number];

/** Browse the ledger even if learning is absent. Never infer capability from the hash. */
export function memoryToolEnabled(tool: MemoryTool, management: boolean, proactive: boolean) {
  return tool === 'list' || tool === 'graph' || (tool === 'proactive' ? proactive : management);
}

export function memoryToolOf(subTab?: string): MemoryTool | undefined {
  return MEMORY_TOOLS.find(tool => subTab === `space/${tool}`);
}

export interface ResolvedRoute {
  nav: PrimaryNavId;
  subTab: string;
  memoryTool?: MemoryTool;
  /** 若跳转到独立外部扩展页，则填写插件 ID */
  extPlugin?: string;
}

/** 已被一级工作台吸收的内置扩展页（不再重复显示在侧边栏“扩展功能”折叠分组中） */
const WORKSPACE_PLUGIN_ROUTES: Record<string, ResolvedRoute> = {
  'ext-webchat': { nav: 'chat', subTab: 'webchat' },
  'ext-session-rules': { nav: 'config', subTab: 'access' },
  'ext-command-mgr': { nav: 'extensions', subTab: 'commands' },
  'ext-mcp-skills': { nav: 'extensions', subTab: 'mcp' },
  'ext-observability': { nav: 'observability', subTab: 'stats' },
  'ext-maintenance': { nav: 'system', subTab: 'maintenance' },
};

export const ABSORBED_BUILTIN_EXT_PLUGINS = new Set(Object.keys(WORKSPACE_PLUGIN_ROUTES));

export function isStandaloneExtensionPage(page: { pluginName: string; group?: string; hiddenInSidebar?: boolean }): boolean {
  return page.group !== 'cognitive' && !page.hiddenInSidebar && !ABSORBED_BUILTIN_EXT_PLUGINS.has(page.pluginName);
}

const COGNITIVE_ROUTE_OWNERS: Readonly<Record<string, string>> = {
  memory: 'memory-system',
  personas: 'conversation-core',
  space: 'conversation-core',
  wm: 'conversation-core',
  flow: 'turn-runtime',
  media: 'media-studio',
};

export function cognitiveTabs(routeOwners: readonly string[]) {
  return WORKSPACE_SUB_TABS.cognitive.filter(({ id }) => {
    const owner = COGNITIVE_ROUTE_OWNERS[id];
    return owner !== undefined && routeOwners.includes(owner);
  });
}

export function resolveRoute(rawTab: string, subTab?: string): ResolvedRoute {
  const memoryTool = rawTab === 'cognitive' && memoryToolOf(subTab);
  if (memoryTool) return { nav: 'cognitive', subTab: 'space', memoryTool };
  if (subTab === undefined && /^ext:[a-zA-Z0-9_.-]+$/.test(rawTab)) {
    const pluginName = rawTab.slice(4);
    if (Object.hasOwn(WORKSPACE_PLUGIN_ROUTES, pluginName)) return WORKSPACE_PLUGIN_ROUTES[pluginName]!;
    return { nav: 'extensions', subTab: 'installed', extPlugin: pluginName };
  }
  if (Object.hasOwn(WORKSPACE_SUB_TABS, rawTab)) {
    const nav = rawTab as PrimaryNavId;
    const tabs = WORKSPACE_SUB_TABS[nav];
    const tab = subTab === undefined ? tabs[0] : tabs.find(item => item.id === subTab);
    if (tab) return { nav, subTab: tab.id };
  }
  return { nav: 'overview', subTab: 'dashboard' };
}

/* -------------------------------------------------------------------------- */
/* 3. 零硬编码的外部扩展图标与侧边栏分组解析                                      */
/* -------------------------------------------------------------------------- */

export interface ExtPageDescriptor {
  pluginName: string;
  title: string;
  url: string;
  /** 推荐插件在元数据里声明标准 iconToken（如 'clock' / 'book' / 'folder'），替代硬编码插件名 */
  iconToken?: string;
  /** 扩展页元数据声明的 emoji 图标 */
  icon?: string;
  /** 是否默认隐藏（例如仅需从插件页内跳转、不进入侧边栏的页面） */
  hiddenInSidebar?: boolean;
}

const ICON_TOKEN_MAP: Record<string, React.ComponentType<{ className?: string }>> = {
  chat: MessageSquare,
  book: BookOpen,
  shield: ShieldCheck,
  terminal: Terminal,
  blocks: Blocks,
  bot: Bot,
  chart: BarChart3,
  sliders: SlidersHorizontal,
  clock: Clock,
  network: Network,
  database: Database,
  layers: Layers,
  scroll: ScrollText,
  code: FileCode2,
  folder: FolderOpen,
  wrench: Wrench,
  user: UserRound,
  brain: Brain,
  volume: Volume2,
};

/**
 * 纯元数据驱动的图标解析器：彻底删除旧 App.tsx 中硬编码的 9 个 `ext-*` 插件名映射。
 */
export function resolveExtensionIcon(
  page: ExtPageDescriptor,
): React.ComponentType<{ className?: string }> {
  if (page.iconToken && ICON_TOKEN_MAP[page.iconToken]) {
    return ICON_TOKEN_MAP[page.iconToken];
  }
  const emoji = page.icon || '';
  if (emoji.includes('💬') || emoji.includes('🗨')) return MessageSquare;
  if (emoji.includes('🧠')) return Brain;
  if (emoji.includes('🧬')) return FlaskConical;
  if (emoji.includes('🎭') || emoji.includes('👤')) return UserRound;
  if (emoji.includes('🤝')) return Users;
  if (emoji.includes('🔎') || emoji.includes('🔍')) return Search;
  if (emoji.includes('📚') || emoji.includes('📖')) return BookOpen;
  if (emoji.includes('🛡')) return ShieldCheck;
  if (emoji.includes('⚡') || emoji.includes('⌨')) return Terminal;
  if (emoji.includes('🧩')) return Blocks;
  if (emoji.includes('🤖')) return Bot;
  if (emoji.includes('📊') || emoji.includes('📈')) return BarChart3;
  if (emoji.includes('🎛') || emoji.includes('🎚')) return SlidersHorizontal;
  if (emoji.includes('⏰') || emoji.includes('🕒')) return Clock;
  if (emoji.includes('📁') || emoji.includes('🗂')) return FolderOpen;
  if (emoji.includes('🔊') || emoji.includes('🎙')) return Volume2;
  return Puzzle;
}

/**
 * 过滤出应显示在侧边栏“扩展功能”折叠分组里的纯外部插件页，
 * 并按用户本地置顶列表（pinnedIds）拆分为置顶区与折叠区。
 */
export function partitionSidebarExtensions(
  pages: readonly ExtPageDescriptor[],
  pinnedPluginNames: readonly string[],
): { pinned: ExtPageDescriptor[]; collapsible: ExtPageDescriptor[] } {
  const pinnedSet = new Set(pinnedPluginNames);
  const visible = pages.filter(isStandaloneExtensionPage);
  return {
    pinned: visible.filter((p) => pinnedSet.has(p.pluginName)),
    collapsible: visible.filter((p) => !pinnedSet.has(p.pluginName)),
  };
}
