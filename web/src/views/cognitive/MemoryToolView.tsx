import * as React from 'react';
import { BookOpen, ChartNoAxesCombined, ChevronRight, FlaskConical, HeartHandshake, Hourglass, MessageCircleHeart, Moon, Waypoints } from 'lucide-react';
import type { MemoryTool } from '../../navigation';
import { Button } from '../../components/ui/coss';
import './memory-tools.css';

const ConnectionPanel = React.lazy(() => import('./ConnectionPanel').then(m => ({ default: m.ConnectionPanel })));
const CarePanel = React.lazy(() => import('./CarePanel').then(m => ({ default: m.CarePanel })));
const RecallLab = React.lazy(() => import('./RecallLab').then(m => ({ default: m.RecallLab })));
const DreamCenter = React.lazy(() => import('./DreamCenter').then(m => ({ default: m.DreamCenter })));
const RetentionPanel = React.lazy(() => import('./RetentionPanel').then(m => ({ default: m.RetentionPanel })));
const MemoryCost = React.lazy(() => import('./MemoryCost').then(m => ({ default: m.MemoryCost })));
const MemoryEval = React.lazy(() => import('./MemoryEval').then(m => ({ default: m.MemoryEval })));

const pages = [
  [undefined, BookOpen, '记忆浏览', '浏览', '查看画像、记忆清单、星图和审核。'],
  ['connection', HeartHandshake, '关系与经历', '经历', '选择会话后查看真实发言、收藏共同经历，或为私聊记录短期状态。'],
  ['care', MessageCircleHeart, '主动关心', '关心', '选择私聊会话，安排一次关心并核对防打扰条件。这里只做预览，不会直接发送。'],
  ['dream', Moon, '梦境整理', '整理', '查看后台学习与维护进度，检查需要核对的线索。'],
  ['retention', Hourglass, '保留与淡化', '留存', '选择会话后查看哪些长期事实正在淡化，并调整召回优先级。'],
  ['lab', Waypoints, '召回实验室', '召回', '选择会话后输入问题，比较排除记忆前后的结果。没有历史？可先做离线评测。'],
  ['eval', FlaskConical, '长期评测', '评测', '用合成数据检验长期检索，再决定是否对选定会话应用建议。'],
  ['cost', ChartNoAxesCombined, '记忆成本', '成本', '查看模型用量和预算，按单价估算整理成本。'],
] as const;

interface NavProps { tool?: MemoryTool; navigate: (next?: MemoryTool) => void }
export function MemoryToolNav({ tool, navigate }: NavProps) {
  return <nav className="memory-deck" aria-label="记忆中心">
    {pages.map(([id, Icon, title, short, hint]) => <a key={title} aria-label={title} title={hint}
      aria-current={id === tool ? 'page' : undefined} data-memory-tool={id ?? 'browse'}
      href={`#cognitive/space${id ? `/${id}` : ''}`} onClick={e => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault(); if (id !== tool) navigate(id);
      }}><Icon size={15} /><span>{title}</span><small>{short}</small></a>)}
  </nav>;
}

interface ToolProps extends NavProps {
  tool: MemoryTool;
  scopeKey: string;
  writable: boolean;
  recallAvailable: boolean;
  proactiveAvailable: boolean;
  onJump: (id: string) => void;
  onProactive: () => void;
  onReviews: () => void;
  onRetention: (seq: number) => void;
  initialSeq?: number;
  onRefresh: () => void;
  choose: () => void;
}

export function MemoryToolView(props: ToolProps) {
  const { tool, scopeKey, onJump, navigate, choose, writable } = props;
  const shared = { scopeKey, writable, onJump };
  const body = () => {
    if (tool === 'eval') return <MemoryEval scopeKey={scopeKey} writable={writable} choose={choose} onLab={() => navigate('lab')} />;
    if (tool === 'cost') return <MemoryCost scopeKey={scopeKey} />;
    if (tool === 'dream') return <DreamCenter {...shared} onReviews={props.onReviews} />;
    if (tool === 'lab' && !props.recallAvailable) return <div className="memory-panel memory-empty" role="status">
      <strong>当前未启用长期召回</strong><p>在「记忆设置」选择读写与学习或仅读取后重启。离线评测不需要打开长期学习。</p>
      <Button variant="outline" onClick={() => navigate('eval')}>查看长期评测</Button></div>;
    if (!scopeKey) {
      const [, Icon, title, , hint] = pages.find(page => page[0] === tool)!;
      return <section className="memory-panel memory-empty"><Icon /><strong>{title}</strong><p>{hint}</p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button variant="brand" onClick={choose}>选择会话 <ChevronRight size={15} /></Button>
          {tool === 'lab' && <Button variant="outline" onClick={() => navigate('eval')}>离线评测</Button>}
        </div></section>;
    }
    if (tool === 'connection') return <ConnectionPanel {...shared} onCare={() => navigate('care')} />;
    if (tool === 'care') return <CarePanel scopeKey={scopeKey} writable={writable} proactiveAvailable={props.proactiveAvailable}
      onConnection={() => navigate('connection')} onProactive={props.onProactive} />;
    if (tool === 'retention') return <RetentionPanel {...shared} onRefresh={props.onRefresh} initialSeq={props.initialSeq} />;
    return <RecallLab {...shared} onRetention={props.onRetention} />;
  };
  return <React.Suspense fallback={<p role="status" className="memory-empty">正在载入工具…</p>}>{body()}</React.Suspense>;
}
