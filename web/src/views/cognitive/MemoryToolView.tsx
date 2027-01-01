import * as React from 'react';
import { Activity, ChevronRight, HeartHandshake, Hourglass, MessageCircleHeart, Settings2, Waypoints } from 'lucide-react';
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
const MemoryQuality = React.lazy(() => import('./MemoryQuality').then(m => ({ default: m.MemoryQuality })));
const MemoryMaintenance = React.lazy(() => import('./MemoryMaintenance').then(m => ({ default: m.MemoryMaintenance })));
const ProactiveSettings = React.lazy(() => import('./ProactiveSettings').then(m => ({ default: m.ProactiveSettings })));

const prompts = {
  connection: [HeartHandshake, '关系与经历', '选择会话查看互动，收藏共同经历，或为私聊记录短期状态。'],
  care: [MessageCircleHeart, '主动陪伴', '选择私聊来安排一次关心，或先模拟检查防打扰条件。'],
  proactive: [Settings2, '主动策略', '选择会话后设置允许范围、跟进开关和免打扰时段。'],
  retention: [Hourglass, '保留与淡化', '选择会话后查看哪些长期事实正在淡化，并调整优先级。'],
  lab: [Waypoints, '召回实验室', '选择会话后输入问题，比较排除记忆前后的结果。没有历史？可先做离线评测。'],
  quality: [Activity, '质量观察', '选择一个私聊，查看本地反馈与趋势。'],
} as const;

export type BrowserTool = 'list' | 'portraits' | 'graph' | 'reviews';
interface ToolProps {
  tool: Exclude<MemoryTool, BrowserTool>;
  scopeKey: string;
  writable: boolean;
  recallAvailable: boolean;
  proactiveAvailable: boolean;
  onJump: (id: string) => void;
  onBackup?: () => void;
  onRetention: (seq: number) => void;
  initialSeq?: number;
  onRefresh: () => void;
  choose: () => void;
  navigate: (tool: MemoryTool) => void;
}

export function MemoryToolView(props: ToolProps) {
  const { tool, scopeKey, onJump, navigate, choose, writable } = props;
  const shared = { scopeKey, writable, onJump };
  if (tool === 'eval') return <MemoryEval scopeKey={scopeKey} writable={writable} choose={choose} onLab={() => navigate('lab')} />;
  if (tool === 'cost') return <MemoryCost scopeKey={scopeKey} />;
  if (tool === 'dream') return <DreamCenter {...shared} onReviews={() => navigate('reviews')} />;
  if (tool === 'maintenance') return <MemoryMaintenance scopeKey={scopeKey} writable={writable} onBackup={props.onBackup} />;
  if (tool === 'lab' && !props.recallAvailable) return <div className="memory-panel memory-empty" role="status">
    <strong>当前未启用长期召回</strong><p>在「记忆设置」选择读写与学习或仅读取后重启。离线评测不需要打开长期学习。</p>
    <Button variant="outline" onClick={() => navigate('eval')}>查看长期评测</Button></div>;
  if (!scopeKey) {
    const [Icon, title, hint] = prompts[tool];
    return <section className="memory-panel memory-empty"><Icon /><strong>{title}</strong><p>{hint}</p>
      <div className="flex flex-wrap justify-center gap-2">
        <Button variant="brand" onClick={choose}>选择会话 <ChevronRight size={15} /></Button>
        {tool === 'lab' && <Button variant="outline" onClick={() => navigate('eval')}>离线评测</Button>}
      </div></section>;
  }
  if (tool === 'connection') return <ConnectionPanel {...shared} onCare={() => navigate('care')} />;
  if (tool === 'care') return <CarePanel scopeKey={scopeKey} writable={writable} proactiveAvailable={props.proactiveAvailable}
    onConnection={() => navigate('connection')} onProactive={() => navigate('proactive')} />;
  if (tool === 'proactive') return <ProactiveSettings scopeKey={scopeKey} learningEnabled={writable} />;
  if (tool === 'quality') return <MemoryQuality scopeKey={scopeKey} writable={writable} />;
  if (tool === 'retention') return <RetentionPanel {...shared} onRefresh={props.onRefresh} initialSeq={props.initialSeq} />;
  return <RecallLab {...shared} onRetention={props.onRetention} />;
}
