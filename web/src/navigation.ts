/**
 * web/src/navigation.ts — Kenshio 新版主控制台导航骨架与路由映射表（参考 AstrBot 信息架构收敛）
 *
 * 设计目标：
 * 1. 将原有的 9 主菜单 + 1 系统设置 + 12 独立扩展页（22 入口）收敛为 7 + 1 一级导航 + 可置顶/折叠外部扩展区。
 * 2. 将聊天测试台（ext-webchat）提拔为一级主入口，支持 AstrBot 风格的“点击聊天时主导航收窄为左侧图标细栏”。
 * 3. 彻底消除 App.tsx 中对 9 个 ext-* 插件 ID 的硬编码，改为纯 iconToken + 元数据动态渲染。
 * 4. 完整兼容旧书签与扩展页发来的 `kenshio:navigate` 消息，自动重定向到新 `{ nav, subTab }`。
 */

import type React from 'react';
import {
  Activity,
  BarChart3,
  Blocks,
  Bot,
  BookOpen,
  Brain,
  Clock,
  Cpu,
  Database,
  FileCode2,
  FlaskConical,
  FolderOpen,
  LayoutDashboard,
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

/** 新版 7 + 1 一级导航（system 固定在侧边栏左下角） */
export type PrimaryNavId =
  | 'overview'       // 总览（含待审批快捷入口与告警）
  | 'chat'           // 聊天（原 ext-webchat 提拔；支持收窄主导航的沉浸模式）
  | 'config'         // 配置中心（原 唤醒与核心策略 + 配置文件中心 + ext-session-rules）
  | 'models'         // 模型与路由（提供商 + 嵌入 + 任务路由 + 模型库）
  | 'cognitive'      // 认知与媒体（原 认知中心 + 媒体与表情包）
  | 'extensions'     // 插件与能力（原 插件与模块 + 指令管理 + MCP/Skills）
  | 'observability'  // 数据与日志（原 实时日志 + ext-observability 统计/Trace）
  | 'system';        // 系统设置（固定左下角；含常规/外观/网络/安全2FA/维护备份）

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
  { id: 'overview', label: '总览', icon: LayoutDashboard, badgeKey: 'pendingApprovals' },
  { id: 'chat', label: '聊天', icon: MessageSquare, compactRail: true },
  { id: 'config', label: '配置中心', icon: SlidersHorizontal },
  { id: 'models', label: '模型与路由', icon: Cpu },
  { id: 'cognitive', label: '认知与媒体', icon: Brain },
  { id: 'extensions', label: '插件与能力', icon: Puzzle, badgeKey: 'failedPlugins' },
  { id: 'observability', label: '数据与日志', icon: Activity },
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
  config: [
    { id: 'ai', label: 'AI 与对话' },            // pipeline + llm-router + embed-builtin
    { id: 'platforms', label: '平台与接入' },    // adapter-onebot + adapter-telegram
    { id: 'access', label: '访问与治理' },       // governance + approval + 会话覆盖
    { id: 'system', label: '系统与存储' },       // system-settings + logging + storage + webui
    { id: 'raw-json', label: '源码配置' },       // 原 配置文件中心（可视化 <-> JSON）
  ],
  models: [
    { id: 'providers', label: '模型提供商' },
    { id: 'routing', label: '任务路由' },        // 7 种任务角色绑定 + llm-router 策略
    { id: 'embedding', label: '向量引擎' },      // embed-builtin 与外部向量配置
    { id: 'catalog', label: '模型库' },
  ],
  cognitive: [
    { id: 'space', label: '记忆星图' },
    { id: 'wm', label: '工作记忆' },
    { id: 'flow', label: '决策链路' },
    { id: 'media', label: '媒体与表情包' },
  ],
  extensions: [
    { id: 'installed', label: '插件' },
    { id: 'skills', label: '技能' },
    { id: 'mcp', label: 'MCP' },
    { id: 'commands', label: '指令与工具' },
  ],
  observability: [
    { id: 'stats', label: '统计与缓存' },
    { id: 'logs', label: '实时日志' },           // 滚到底自动跟随，上翻自动暂停
    { id: 'trace', label: '链路追踪' },
  ],
  system: [
    { id: 'general', label: '常规与网络' },      // 时区、代理、镜像、缓存上限
    { id: 'appearance', label: '外观与主题' },   // 20 套氛围色谱、亮暗双模、背景微纹理与实时演示
    { id: 'security', label: '安全与 2FA' },
    { id: 'maintenance', label: '备份与诊断' },
  ],
};

/* -------------------------------------------------------------------------- */
/* 2. 旧路由与扩展页跨页导航兼容表（平滑迁移零断链）                              */
/* -------------------------------------------------------------------------- */

export interface ResolvedRoute {
  nav: PrimaryNavId;
  subTab: string;
  /** 若跳转到独立外部扩展页，则填写插件 ID */
  extPlugin?: string;
}

/** 旧 CoreNavId -> 新 { nav, subTab } 自动映射 */
const LEGACY_CORE_REDIRECTS: Record<string, ResolvedRoute> = {
  overview: { nav: 'overview', subTab: 'dashboard' },
  approvals: { nav: 'overview', subTab: 'approvals' },
  rules: { nav: 'config', subTab: 'access' },
  configs: { nav: 'config', subTab: 'raw-json' },
  models: { nav: 'models', subTab: 'providers' },
  plugins: { nav: 'extensions', subTab: 'installed' },
  cognitive: { nav: 'cognitive', subTab: 'space' },
  media: { nav: 'cognitive', subTab: 'media' },
  logs: { nav: 'observability', subTab: 'logs' },
  system: { nav: 'system', subTab: 'general' },
};

/** 旧二级路由 -> 新二级路由。只保留已经存在的书签兼容，不新增额外别名。 */
const LEGACY_SUB_REDIRECTS: Record<string, ResolvedRoute> = {
  'config/sessions': { nav: 'config', subTab: 'access' },
  'config/storage': { nav: 'config', subTab: 'system' },
  'system/storage': { nav: 'config', subTab: 'system' },
};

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
  space: 'memory-system',
  wm: 'memory-system',
  flow: 'turn-runtime',
  media: 'media-studio',
};

export function cognitiveTabs(routeOwners: readonly string[]) {
  return WORKSPACE_SUB_TABS.cognitive.filter(({ id }) => {
    const owner = COGNITIVE_ROUTE_OWNERS[id];
    return owner !== undefined && routeOwners.includes(owner);
  });
}

export function resolveRoute(rawTab: string, lens?: string): ResolvedRoute {
  if (lens) {
    const legacy = LEGACY_SUB_REDIRECTS[`${rawTab}/${lens}`];
    if (legacy) return legacy;
  }
  if (rawTab.startsWith('ext:')) {
    const pluginName = rawTab.slice(4);
    if (Object.hasOwn(WORKSPACE_PLUGIN_ROUTES, pluginName)) return WORKSPACE_PLUGIN_ROUTES[pluginName]!;
    return { nav: 'extensions', subTab: 'installed', extPlugin: pluginName };
  }
  if (LEGACY_CORE_REDIRECTS[rawTab]) {
    return LEGACY_CORE_REDIRECTS[rawTab];
  }
  if (rawTab in WORKSPACE_SUB_TABS) {
    const nav = rawTab as PrimaryNavId;
    if (lens && WORKSPACE_SUB_TABS[nav].some((item) => item.id === lens)) {
      return { nav, subTab: lens };
    }
    return { nav, subTab: WORKSPACE_SUB_TABS[nav][0]?.id ?? 'default' };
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
  /** 兼容存量 emoji 图标字段 */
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

/* -------------------------------------------------------------------------- */
/* 4. App.tsx 拆解建议（把 2,587 行瘦身到 ~350 行外壳）                          */
/* -------------------------------------------------------------------------- */
/**
 * 推荐将原 web/src/App.tsx 拆为 4 个独立文件：
 *
 * 1. `web/src/navigation.ts`（本文件）
 *    - 7+1 导航定义、二级 Tab 表、旧路由重定向、零硬编码图标与置顶分组逻辑。
 *
 * 2. `web/src/views/OverviewView.tsx`（从原 App.tsx L259-L700 抽离）
 *    - 首页状态概览 + 内嵌 ApprovalsView 作为二级 Tab。
 *
 * 3. `web/src/views/ConfigCenterView.tsx`（合并原 CoreRulesView + ConfigsAndLogsView 配置区）
 *    - 左侧固定分区导航（AI / 平台 / 访问控制 / 会话规则 / 源码 JSON）+ 顶部搜索框 + 右侧独立滚动。
 *
 * 4. `web/src/App.tsx`（仅保留壳层：鉴权、全局状态轮询、双态侧边栏、Suspense 视图路由）
 *    - 当 `activeRoute.nav === 'chat'` 时自动切换 `isCompactRail = true`（宽度从 w-60 平滑收窄至 w-14，
 *      文字淡出仅留图标，左上角显示返回上一页按钮，给 ChatUI 与文件下载区最大横向空间）。
 *    - 移除右下角全局悬浮 `+`（AI 自演进工坊）菜单，改为放进 `extensions`（插件与能力）页右上角。
 *    - `observability` 页记住用户上次停留的 Tab（localStorage key: `kenshio:last-obs-tab`）。
 */
