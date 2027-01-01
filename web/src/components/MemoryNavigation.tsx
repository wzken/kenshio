import * as React from 'react';
import {
  Activity, BookUser, ChartNoAxesCombined, ClipboardCheck, Compass, ContactRound, DatabaseBackup, FlaskConical,
  HeartHandshake, House, Hourglass, Images, Layers3, LayoutGrid, List, MessagesSquare, Moon, Route, Settings2,
  SlidersHorizontal, Waypoints,
} from 'lucide-react';
import { memoryToolEnabled, memoryToolOf, type ResolvedRoute, type SubTabSpec } from '../navigation';
import { Modal } from './ui/coss';

const primary = [
  ['space', House, '记忆首页', '首页'],
  ['space/portraits', BookUser, '人物画像', '画像'],
  ['space/list', List, '记忆清单', '清单'],
  ['space/care', HeartHandshake, '主动陪伴', '陪伴'],
  ['memory', SlidersHorizontal, '记忆设置', '设置'],
] as const;

const groups = [
  ['对话与资料', [
    ['media', Images, '媒体与表情包', '管理图片、语音和素材'],
    ['personas', ContactRound, '人格管理', '配置助手角色和会话绑定'],
    ['space/connection', MessagesSquare, '关系与经历', '查看互动、收藏和预约'],
    ['space/proactive', Settings2, '主动策略', '管理主动回复与免打扰'],
  ]],
  ['查看与整理', [
    ['space/graph', Compass, '记忆星图', '沿着连线追溯来源'],
    ['space/reviews', ClipboardCheck, '记忆审核', '核对提案与冲突'],
    ['space/dream', Moon, '梦境整理', '检查后台任务与进度'],
    ['space/retention', Hourglass, '保留与淡化', '调整事实的优先级'],
  ]],
  ['诊断与评测', [
    ['wm', Layers3, '工作记忆', '核对上下文和画像卡'],
    ['flow', Route, '决策链路', '回放处理步骤与预演'],
    ['space/lab', Waypoints, '召回实验室', '比较命中与注入内容'],
    ['space/eval', FlaskConical, '长期评测', '离线验证不同预算'],
    ['space/quality', Activity, '质量观察', '查看本地反馈与趋势'],
    ['space/cost', ChartNoAxesCombined, '记忆成本', '核对用量与估算费用'],
    ['space/maintenance', DatabaseBackup, '数据维护', '检查、导出和重置状态'],
  ]],
] as const;

export function MemoryNavigation({ items, route, select, proactive }: {
  items: readonly SubTabSpec[]; route: ResolvedRoute; select: (id: string) => void; proactive: boolean;
}) {
  const [open, setOpen] = React.useState(false);
  const tabs = new Set(items.map(item => item.id));
  const enabled = (id: string) => {
    const tool = memoryToolOf(id);
    return tool ? tabs.has('space') && memoryToolEnabled(tool, tabs.has('memory'), proactive) : tabs.has(id);
  };
  const id = route.memoryTool ? `space/${route.memoryTool}` : route.subTab;
  const page = enabled(id) ? id : tabs.has(route.subTab) ? route.subTab : items[0]?.id;
  const tools = groups.map(([title, entries]) => ({ title, entries: entries.filter(([key]) => enabled(key)) }))
    .filter(group => group.entries.length);
  const groupPage = page === 'space/connection' ? 'space/portraits'
    : page === 'space/reviews' || page === 'space/graph' ? 'space/list'
      : page === 'space/proactive' && enabled('space/care') ? 'space/care'
        : page === 'space/dream' || page === 'space/retention' ? 'memory' : page;
  const selected = primary.some(([key]) => key === groupPage) ? groupPage : 'advanced';
  const activeTool = tools.flatMap(group => group.entries).find(([key]) => key === page);
  React.useEffect(() => { setOpen(false); }, [page]);
  if (!page) return null;
  return <>
  <nav className="memory-tools" aria-label="记忆与媒体分区">
    {primary.map(([key, Icon, title, short]) => enabled(key) && <button type="button" key={key} data-tool={key}
      data-memory-tool={memoryToolOf(key) ?? (key === 'space' ? 'home' : key)} aria-label={title} title={title}
      aria-current={key === selected ? 'page' : undefined} onClick={() => { if (key !== page) select(key); }}>
      <Icon aria-hidden="true" /><span>{title}</span><span>{short}</span>
    </button>)}
    {tools.length > 0 && <button type="button" data-tool="advanced" aria-haspopup="dialog" aria-expanded={open}
      aria-label="高级工具" aria-current={selected === 'advanced' ? 'page' : undefined} onClick={() => setOpen(true)}>
      <LayoutGrid aria-hidden="true" /><span>{selected === 'advanced' && activeTool ? activeTool[2] : '高级工具'}</span><span>工具</span>
    </button>}
    {open && <Modal title="高级工具" size="lg" open onClose={() => setOpen(false)}>
      {tools.map(group => <section className="memory-tools-group" key={group.title}>
        <h3>{group.title}</h3>
        <div className="memory-tools-grid">{group.entries.map(([key, Icon, title, hint]) => <a href={`#cognitive/${key}`}
          aria-label={title} key={key} aria-current={page === key ? 'page' : undefined} data-memory-tool={memoryToolOf(key) ?? key}
          onClick={event => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault(); setOpen(false); if (key !== page) select(key);
          }}><Icon aria-hidden="true" /><span>{title}<small>{hint}</small></span></a>)}</div>
      </section>)}
    </Modal>}
  </nav>
  {selected === 'memory' && tabs.has('space') && <nav className="memory-settings-links" aria-label="学习与整理">
    {([['memory', '学习模式'], ['space/dream', '梦境整理'], ['space/retention', '保留与淡化']] as const).map(([key, title]) =>
      <button key={key} type="button" aria-current={key === page ? 'page' : undefined} onClick={() => select(key)}>{title}</button>)}
  </nav>}
  </>;
}
