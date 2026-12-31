import * as React from 'react';
import {
  ArrowLeft, ChartNoAxesCombined, ChevronDown, EllipsisVertical, FileText, LogOut,
  BookOpenText, Images, ContactRound, Layers3, Route, SlidersHorizontal,
  Menu, MessageCircle, MessagesSquare, Moon, PanelLeftClose, PanelLeftOpen, Pin, PinOff,
  Search, Settings, ShieldCheck, Sparkles, Sun, Workflow, type LucideIcon,
} from 'lucide-react';
import { DropdownMenu } from './ui/coss';
import { PRIMARY_NAV_ITEMS, resolveExtensionIcon, type ExtPageDescriptor, type PrimaryNavId, type ResolvedRoute, type SubTabSpec } from '../navigation';
import './studio-navigation.css';

interface NavigationProps {
  route: ResolvedRoute;
  activeExtension: string;
  title: string;
  compact: boolean;
  drawer: boolean;
  desktop: boolean;
  dark: boolean;
  version: string;
  safeMode: boolean;
  canLogout: boolean;
  badges: { pendingApprovals: number; failedPlugins: number };
  pinned: ExtPageDescriptor[];
  extensions: ExtPageDescriptor[];
  available: (id: PrimaryNavId) => boolean;
  navigate: (id: PrimaryNavId, tab?: string) => void;
  openExtension: (name: string) => void;
  pin: (name: string) => void;
  toggleSidebar: () => void;
  openSearch: () => void;
  toggleTheme: () => void;
  logout: () => void;
  returnFromChat: () => void;
}

export function StudioNavigation({ route, activeExtension, title, compact, drawer, desktop, version, dark,
  safeMode, badges, pinned, extensions, available, navigate, openExtension, pin, toggleSidebar, openSearch,
  toggleTheme, canLogout, logout, returnFromChat }: NavigationProps) {
  const [expanded, setExpanded] = React.useState(true);
  const isChat = route.nav === 'chat';
  React.useEffect(() => {
    if (!drawer) return;
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') toggleSidebar(); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [drawer, toggleSidebar]);
  const extItem = (item: ExtPageDescriptor, isPinned: boolean) => {
    const Icon = resolveExtensionIcon(item);
    return <div key={item.pluginName} className="studio-extension">
      <button type="button" className="studio-link" title={item.title} aria-label={item.title}
        aria-current={activeExtension === item.pluginName ? 'page' : undefined} onClick={() => openExtension(item.pluginName)}>
        <Icon className="size-[17px]" /><span>{item.title}</span>
      </button>
      {!compact && <button type="button" className="studio-pin" aria-pressed={isPinned}
        aria-label={`${isPinned ? '取消置顶' : '置顶'} ${item.title}`} onClick={() => pin(item.pluginName)}>
        {isPinned ? <PinOff /> : <Pin />}
      </button>}
    </div>;
  };
  const main = PRIMARY_NAV_ITEMS.filter(item => item.id !== 'chat' && available(item.id));
  const mobileLinks = main.filter(item => ['overview', 'bots', 'config', 'observability'].includes(item.id));
  return <>
    {drawer && <button type="button" className="studio-shade" onClick={toggleSidebar} aria-label="收起导航" />}
    <aside id="studio-menu" className="studio-aside" data-compact={compact} data-open={drawer} inert={!desktop && !drawer}>
      <div className="studio-identity">
        {!compact && <button type="button" onClick={() => navigate('overview')} aria-label="栞汐总览">
          <Sparkles className="studio-star" />Kenshio
        </button>}
        <button type="button" className="studio-icon" aria-label={compact ? '展开侧栏' : '收起侧栏'} onClick={toggleSidebar}>
          {compact ? <PanelLeftOpen /> : <PanelLeftClose />}
        </button>
      </div>
      <nav aria-label="主导航" className="studio-links">
        {isChat && <button type="button" className="studio-link" title="返回导航" aria-label="返回导航" data-action="back-to-navigation" onClick={returnFromChat}><ArrowLeft /><span>返回导航</span></button>}
        {!compact && <div className="studio-section-label">系统</div>}
        {main.map(({ id, icon: Icon, badgeKey, label }) => {
          const count = badgeKey ? badges[badgeKey] : 0;
          return <button type="button" className="studio-link" key={id} aria-label={label} title={label}
            aria-current={!activeExtension && route.nav === id ? 'page' : undefined} onClick={() => navigate(id)}>
            <Icon /><span>{label}</span>{count > 0 && <strong>{count}</strong>}
          </button>;
        })}
        {pinned.length > 0 && <>{!compact && <div className="studio-section-label">已置顶</div>}{pinned.map(pg => extItem(pg, true))}</>}
        {extensions.length > 0 && <>
          {compact ? <div className="studio-rule" /> : <button type="button" className="studio-section-label" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>扩展功能<ChevronDown className={expanded ? '' : '-rotate-90'} /></button>}
          {(compact || expanded) && extensions.map(pg => extItem(pg, false))}
        </>}
      </nav>
      <footer>
        <button type="button" className="studio-link" title="系统设置" aria-label="系统设置" aria-current={route.nav === 'system' && !activeExtension ? 'page' : undefined} onClick={() => navigate('system')}><Settings /><span>系统设置</span></button>
        {!compact && <div className="studio-version"><span>v{version}</span><span data-safe={safeMode}>{safeMode ? '安全模式' : '在线'}</span></div>}
      </footer>
    </aside>
    <header className="studio-toolbar">
      <button type="button" className="studio-icon lg:hidden" onClick={toggleSidebar} aria-controls="studio-menu" aria-expanded={drawer} aria-label="打开侧边栏"><Menu /></button>
      <span className="studio-current lg:hidden">{title}</span>
      <button type="button" className="studio-search" aria-label="搜索功能和配置" onClick={openSearch}><Search /><span>搜索功能和配置</span><kbd>⌘ K</kbd></button>
      {available('chat') && <button type="button" className="studio-tool" onClick={isChat ? returnFromChat : () => navigate('chat')}>
        {isChat ? <ArrowLeft /> : <MessageCircle />}{isChat ? '返回' : '聊天'}
      </button>}
      <DropdownMenu trigger={<button type="button" className="studio-tool" aria-label="选项"><EllipsisVertical /><span>选项</span></button>}
        items={[
          { id: 'theme', label: dark ? '切换浅色' : '切换深色', icon: dark ? <Sun /> : <Moon />, onClick: toggleTheme },
          { id: 'approvals', label: '待审批', icon: <ShieldCheck />, onClick: () => navigate('overview', 'approvals') },
          { id: 'settings', label: '系统设置', icon: <Settings />, onClick: () => navigate('system') },
          ...(canLogout ? [{ id: 'logout', label: '退出登录', icon: <LogOut />, destructive: true, onClick: logout }] : []),
        ]} />
    </header>
    {!isChat && <nav aria-label="移动快捷导航" className="studio-mobile-bar">
      {mobileLinks.map(({ id, icon: Icon, label }) => <button key={id} type="button" aria-current={route.nav === id ? 'page' : undefined} onClick={() => navigate(id)}>
        <Icon />{id === 'observability' ? '数据' : label}
      </button>)}
      <button type="button" onClick={toggleSidebar} aria-expanded={drawer}><Menu />更多</button>
    </nav>}
  </>;
}

const dataIcons: Record<string, LucideIcon> = { stats: ChartNoAxesCombined, conversations: MessagesSquare, logs: FileText, trace: Workflow };
const memoryTools: Record<string, [LucideIcon, string, string]> = {
  space: [BookOpenText, '记忆', '查找记忆、核对来源与星图'],
  media: [Images, '媒体', '浏览素材、整理表情包'],
  personas: [ContactRound, '人格', '编辑人格与会话绑定'],
  wm: [Layers3, '上下文', '查看工作记忆与召回结果'],
  flow: [Route, '决策', '回放处理步骤与预演'],
  memory: [SlidersHorizontal, '设置', '管理记忆与学习方式'],
};
export function StudioTabs({ items, route, select }: { items: readonly SubTabSpec[]; route: ResolvedRoute; select: (id: string) => void }) {
  const current = items.find(tab => tab.id === route.subTab) ?? items[0];
  if (items.length < 2) return null;
  if (route.nav === 'cognitive') return <nav className="memory-tools" aria-label="记忆与媒体分区">
    {items.map(({ id, label }) => {
      const [Icon, short, hint] = memoryTools[id];
      return <button type="button" key={id} data-tool={id} aria-label={label} title={hint}
        aria-current={id === current?.id ? 'page' : undefined} onClick={() => { if (id !== current?.id) select(id); }}>
        <Icon aria-hidden="true" /><span>{label}</span><span>{short}</span>
      </button>;
    })}
  </nav>;
  return <nav className="studio-tabs kenshio-no-scrollbar" aria-label="页面分区">
    {items.map(({ id, label }) => {
      const Icon = route.nav === 'observability' ? dataIcons[id] : undefined;
      return <button type="button" key={id} aria-current={id === current?.id ? 'page' : undefined} onClick={() => select(id)}>
        {Icon && <Icon />}{label}
      </button>;
    })}
  </nav>;
}
