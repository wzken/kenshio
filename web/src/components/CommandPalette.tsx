/**
 * web/src/components/CommandPalette.tsx — Raycast 风格全局命令面板（cmdk，Cmd/Ctrl + K）。
 */
import * as React from 'react';
import { Command } from 'cmdk';
import {
  Activity,
  Blocks,
  Brain,
  Cpu,
  Database,
  Image as ImageIcon,
  LayoutDashboard,
  MessageSquare,
  MessagesSquare,
  Moon,
  Network,
  Puzzle,
  RotateCw,
  ScrollText,
  Search,
  Settings,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Workflow,
} from 'lucide-react';
import { isStandaloneExtensionPage, resolveExtensionIcon, type PrimaryNavId } from '../navigation';
import type { ExtPageMeta } from '../types';

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  theme: 'light' | 'dark';
  pages: ExtPageMeta[];
  isWorkspaceRouteAvailable: (nav: PrimaryNavId, subTab?: string) => boolean;
  pendingApprovals: number;
  onNavigate: (nav: PrimaryNavId, subTab?: string) => void;
  onOpenExt: (pg: ExtPageMeta) => void;
  onToggleTheme: () => void;
  onRestart: () => void;
}

const NAV_COMMANDS: Array<{
  id: string;
  label: string;
  hint: string;
  keywords: string;
  nav: PrimaryNavId;
  subTab?: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'overview', label: '控制台总览', hint: '运行状态与核心指标', keywords: 'dashboard status 首页 概览', nav: 'overview', subTab: 'dashboard', icon: LayoutDashboard },
  { id: 'chat', label: '聊天测试台', hint: '直接对话与沙箱调试', keywords: 'webchat 对话 聊天 调试', nav: 'chat', icon: MessageSquare },
  { id: 'personas', label: '人格管理', hint: '管理角色、默认人格与会话绑定', keywords: 'persona 人格 角色 绑定', nav: 'cognitive', subTab: 'personas', icon: MessageSquare },
  { id: 'memory', label: '记忆设置', hint: '长期记忆读写模式与学习设置', keywords: 'memory 记忆 学习 只读', nav: 'cognitive', subTab: 'memory', icon: Brain },
  { id: 'memory-home', label: '记忆首页', hint: '运行体检、首次设置与记忆概览', keywords: '记忆管理 引导 检查 体检 状态', nav: 'cognitive', subTab: 'space', icon: Sparkles },
  { id: 'portraits', label: '人物画像', hint: '管理用户与群组的称呼和偏好', keywords: '画像管理 群画像 用户画像 成员 偏好', nav: 'cognitive', subTab: 'space/portraits', icon: MessageSquare },
  { id: 'memory-list', label: '记忆清单', hint: '搜索事实和原始对话', keywords: '来源 证据 版本 修正 遗忘', nav: 'cognitive', subTab: 'space/list', icon: Search },
  { id: 'starmap', label: '记忆星图', hint: '沿关联查看记忆来源', keywords: 'space graph 星图 图谱 证据', nav: 'cognitive', subTab: 'space/graph', icon: Network },
  { id: 'memory-reviews', label: '记忆审核', hint: '核对画像提案与事实冲突', keywords: '审核 画像 草稿', nav: 'cognitive', subTab: 'space/reviews', icon: ShieldAlert },
  { id: 'connection', label: '关系与经历', hint: '共同经历、短期状态和引用授权', keywords: '情绪 私聊 状态 事件 收藏', nav: 'cognitive', subTab: 'space/connection', icon: MessagesSquare },
  { id: 'care', label: '主动陪伴', hint: '联系时间、授权与防打扰', keywords: '主动关心 跟进 安静 频率', nav: 'cognitive', subTab: 'space/care', icon: MessageSquare },
  { id: 'proactive', label: '主动回复策略', hint: '管理会话白名单和跟进', keywords: '主动回复 免打扰 跟进', nav: 'cognitive', subTab: 'space/proactive', icon: SlidersHorizontal },
  { id: 'dream', label: '梦境整理', hint: '后台整理任务、反思与预算', keywords: '蒸馏 整合 梦境 归纳 反思', nav: 'cognitive', subTab: 'space/dream', icon: Moon },
  { id: 'retention', label: '保留与淡化', hint: '查看记忆权重和优先级', keywords: '遗忘 衰减 强化', nav: 'cognitive', subTab: 'space/retention', icon: SlidersHorizontal },
  { id: 'lab', label: '召回实验室', hint: '测试问题，对比命中与注入内容', keywords: '召回 解释 命中 对照 测试', nav: 'cognitive', subTab: 'space/lab', icon: Search },
  { id: 'eval', label: '长期评测', hint: '离线基准、留出验证与策略优化', keywords: '评测 基准 自动调优 benchmark', nav: 'cognitive', subTab: 'space/eval', icon: Activity },
  { id: 'cost', label: '记忆成本', hint: '统计整理用量和估算成本', keywords: '费用 预算 token', nav: 'cognitive', subTab: 'space/cost', icon: Database },
  { id: 'quality', label: '质量观察', hint: '核对本地样本与长期反馈', keywords: '质量 反馈 趋势 准确率', nav: 'cognitive', subTab: 'space/quality', icon: Activity },
  { id: 'memory-maintenance', label: '记忆数据维护', hint: '检查、导出或重置记忆状态', keywords: '备份 修复 数据导出 维护', nav: 'cognitive', subTab: 'space/maintenance', icon: Database },
  { id: 'wm', label: '工作记忆', hint: '分段用量、核心记忆块与主动策略', keywords: 'working memory core blocks', nav: 'cognitive', subTab: 'wm', icon: Brain },
  { id: 'flow', label: '流转回放', hint: '决策链路与预演对比', keywords: 'trace flow replay 链路 回放', nav: 'cognitive', subTab: 'flow', icon: Activity },
  { id: 'media', label: '媒体与表情包', hint: '图片分类、批量整理与审核', keywords: 'media meme vault 媒体 图片 表情包 标签 分类 上传 语音', nav: 'cognitive', subTab: 'media', icon: ImageIcon },
  { id: 'models', label: '模型与提供商', hint: '管理接口端点与模型目录', keywords: 'models providers api 模型 提供商', nav: 'models', subTab: 'providers', icon: Cpu },
  { id: 'routing', label: '任务模型路由', hint: '分配对话、视觉与图文向量角色', keywords: 'routing embed embeddinggemma 路由 向量', nav: 'models', subTab: 'routing', icon: SlidersHorizontal },
  { id: 'extensions', label: '插件与扩展', hint: '启停、重载与安装业务插件', keywords: 'plugins extensions 插件 扩展', nav: 'extensions', subTab: 'installed', icon: Puzzle },
  { id: 'capabilities', label: '能力中心', hint: '按来源查看指令、权限、耗时与失败次数', keywords: 'tools commands 工具 指令 技能 MCP 子代理 权限', nav: 'extensions', subTab: 'commands', icon: Blocks },
  { id: 'conversations', label: '对话记录', hint: '查看群聊、私聊和已保存的回复', keywords: 'history 会话 对话 群消息 聊天 上下文', nav: 'observability', subTab: 'conversations', icon: MessageSquare },
  { id: 'logs', label: '实时日志', hint: '查看系统实时输出流', keywords: 'logs console 日志 排查', nav: 'observability', subTab: 'logs', icon: ScrollText },
  { id: 'approvals', label: '待审批队列', hint: '处理高危操作人工裁决', keywords: 'approvals 审批 授权', nav: 'overview', subTab: 'approvals', icon: ShieldAlert },
  { id: 'system', label: '系统设置', hint: '代理、镜像与安全', keywords: 'system settings proxy 系统 代理', nav: 'system', subTab: 'general', icon: Settings },
  { id: 'maintenance', label: '备份与诊断', hint: '版本与更新、系统维护', keywords: 'version update 更新提醒 升级 备份 恢复', nav: 'system', subTab: 'maintenance', icon: Database },
];

const CONFIG_COMMANDS: Array<{
  id: string;
  label: string;
  hint: string;
  keywords: string;
  nav: PrimaryNavId;
  subTab: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'cfg-ai', label: '配置：AI 与流水线', hint: '消息流水线、模型路由与向量参数', keywords: 'pipeline router 超时 重试 防抖 唤醒', nav: 'config', subTab: 'ai', icon: Workflow },
  { id: 'bots', label: '机器人', hint: '接入与管理 OneBot、Telegram', keywords: 'onebot telegram qq ws 协议 重连 平台 接入', nav: 'bots', subTab: 'platforms', icon: Network },
  { id: 'cfg-access', label: '配置：访问与治理', hint: '会话治理、审批与专属规则', keywords: 'governance approval sessions 限流 治理 审批 会话', nav: 'config', subTab: 'access', icon: ShieldAlert },
  { id: 'cfg-system', label: '配置：系统与存储', hint: '日志、数据库归档与端口策略', keywords: 'storage logging webui system disk 存储 归档 缓存', nav: 'config', subTab: 'system', icon: Database },
];

export function CommandPalette({
  open,
  onOpenChange,
  theme,
  pages,
  isWorkspaceRouteAvailable,
  pendingApprovals,
  onNavigate,
  onOpenExt,
  onToggleTheme,
  onRestart,
}: CommandPaletteProps) {
  const [search, setSearch] = React.useState('');

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        onOpenChange(!open);
      } else if (event.key === 'Escape' && open) {
        onOpenChange(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onOpenChange]);

  React.useEffect(() => {
    if (!open) setSearch('');
  }, [open]);

  if (!open) return null;

  const runAndClose = (fn: () => void) => {
    onOpenChange(false);
    fn();
  };

  const standalonePages = pages.filter(isStandaloneExtensionPage);

  return (
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center bg-black/35 px-4 pt-[12vh] backdrop-blur-[2px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onOpenChange(false);
      }}
      role="dialog"
      aria-modal="true"
      aria-label="全局命令面板"
    >
      <Command
        className="kenshio-cmdk-panel w-full max-w-[560px] overflow-hidden rounded-2xl"
        loop
      >
        <div className="flex items-center gap-2.5 border-b border-black/[0.08] px-3.5 py-2.5 dark:border-white/[0.08]">
          <Search className="size-4 shrink-0 text-zinc-400" />
          <Command.Input
            autoFocus
            value={search}
            onValueChange={setSearch}
            placeholder="跳转页面、搜索配置项或执行快捷操作…"
            className="w-full bg-transparent text-sm text-zinc-900 placeholder:text-zinc-400 focus:outline-none dark:text-zinc-100 dark:placeholder:text-zinc-500"
          />
          <kbd className="hidden shrink-0 rounded-md border border-black/[0.09] bg-zinc-100/80 px-1.5 py-0.5 font-mono text-[12px] text-zinc-500 sm:inline-block dark:border-white/[0.1] dark:bg-white/[0.06] dark:text-zinc-400">
            ESC
          </kbd>
        </div>

        <Command.List className="max-h-[380px] overflow-y-auto p-2">
          <Command.Empty className="py-10 text-center text-[13px] text-zinc-400 dark:text-zinc-500">
            未找到匹配命令，试试输入「星图」「模型」「配置」或「主题」
          </Command.Empty>

          <Command.Group heading="工作台导航">
            {NAV_COMMANDS.filter((item) => isWorkspaceRouteAvailable(item.nav, item.subTab)).map((item) => {
              const Icon = item.icon;
              return (
                <Command.Item
                  key={item.id}
                  value={`${item.label} ${item.hint} ${item.keywords}`}
                  onSelect={() => runAndClose(() => onNavigate(item.nav, item.subTab))}
                >
                  <Icon className="size-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">{item.label}</div>
                  </div>
                  {item.id === 'approvals' && pendingApprovals > 0 && (
                    <span className="rounded-md bg-amber-500/15 px-1.5 py-0.5 font-mono text-[12px] font-medium text-amber-700 dark:text-amber-300">
                      {pendingApprovals} 待处理
                    </span>
                  )}
                  <span className="hidden shrink-0 text-[12px] text-zinc-400 sm:inline dark:text-zinc-500">
                    {item.hint}
                  </span>
                </Command.Item>
              );
            })}
          </Command.Group>

          <Command.Group heading="配置直达">
            {CONFIG_COMMANDS.map((item) => {
              const Icon = item.icon;
              return (
                <Command.Item
                  key={item.id}
                  value={`${item.label} ${item.hint} ${item.keywords}`}
                  onSelect={() => runAndClose(() => onNavigate(item.nav, item.subTab))}
                >
                  <Icon className="size-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
                  <div className="min-w-0 flex-1 truncate font-medium">{item.label}</div>
                  <span className="hidden shrink-0 text-[12px] text-zinc-400 sm:inline dark:text-zinc-500">
                    {item.hint}
                  </span>
                </Command.Item>
              );
            })}
          </Command.Group>

          {standalonePages.length > 0 && (
            <Command.Group heading="扩展工作台">
              {standalonePages.map((pg) => {
                const Icon = resolveExtensionIcon({
                  pluginName: pg.pluginName,
                  title: pg.title,
                  url: '',
                  ...(pg.icon ? { icon: pg.icon } : {}),
                });
                return (
                  <Command.Item
                    key={pg.pluginName}
                    value={`${pg.title} ${pg.pluginName} ${pg.tooltip ?? ''} 扩展工作台`}
                    onSelect={() => runAndClose(() => onOpenExt(pg))}
                  >
                    <Icon className="size-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
                    <span className="truncate font-medium">{pg.title}</span>
                    <span className="ml-auto shrink-0 font-mono text-[12px] text-zinc-400">
                      {pg.pluginName}
                    </span>
                  </Command.Item>
                );
              })}
            </Command.Group>
          )}

          <Command.Group heading="快捷操作">
            <Command.Item
              value="切换外观主题 亮色 暗色 theme dark light"
              onSelect={() => runAndClose(onToggleTheme)}
            >
              {theme === 'dark' ? (
                <Sun className="size-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
              ) : (
                <Moon className="size-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
              )}
              <span className="font-medium">
                {theme === 'dark' ? '切换为浅色外观' : '切换为深色外观'}
              </span>
            </Command.Item>
            <Command.Item
              value="整机重启 服务 restart reboot"
              onSelect={() => runAndClose(onRestart)}
            >
              <RotateCw className="size-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
              <span className="font-medium">整机重启服务</span>
            </Command.Item>
          </Command.Group>
        </Command.List>

        <div className="flex items-center justify-between border-t border-black/[0.07] bg-black/[0.02] px-3.5 py-2 text-[12px] text-zinc-400 dark:border-white/[0.07] dark:bg-white/[0.02] dark:text-zinc-500">
          <span className="inline-flex items-center gap-1.5">
            <Blocks className="size-3" />
            Kenshio 快捷命令
          </span>
          <span className="flex items-center gap-2 font-mono text-[12px]">
            <span>↑↓ 选择</span>
            <span>↵ 执行</span>
            <span>⌘K 开关</span>
          </span>
        </div>
      </Command>
    </div>
  );
}
