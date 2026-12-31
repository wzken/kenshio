import * as React from 'react';
import { CornerDownLeft, Network, Plus, Send } from 'lucide-react';
import { Button, Input } from '../../components/ui/coss';
import { extApi } from '../../lib/ext-api';

export const agentPresets = [
  { id: 'researcher', name: '资料研究员', description: '对照多个来源，区分已有证据和待核实信息。',
    prompt: '根据委派的问题检索资料，列出主要发现、出处与相互矛盾的证据。不可访问的来源要明确说明。', tools: ['web_search', 'web_fetch'], triggersText: '资料研究员, 查找出处' },
  { id: 'librarian', name: '知识库助手', description: '从授权文档中找原文和依据。',
    prompt: '只使用当前会话有权读取的知识库。给出带文档和段落出处的答案，没有依据时说明未找到。', tools: ['search_knowledge_base'], triggersText: '知识库助手, 查阅手册' },
  { id: 'reviewer', name: '独立复核员', description: '只读分析，不执行工具。',
    prompt: '独立审阅提供的方案，指出遗漏、证据不足和可能的反例，给出可操作的修改建议。', tools: [], triggersText: '独立复核, 检查方案' },
];

export function AgentGuide({ enabled, ids, onPick }: {
  enabled: boolean; ids: string[]; onPick: (preset: typeof agentPresets[number]) => void;
}) {
  return <section className="space-y-3 rounded-2xl border border-[var(--coss-border)] bg-[var(--coss-surface)] p-4 sm:p-5">
    <div className="flex flex-wrap items-center gap-2">
      <Network className="size-4 text-[var(--coss-brand-fg)]" /><h2 className="text-sm font-semibold">并行协作</h2>
      <span className="text-xs text-[var(--coss-muted)]">{enabled ? '可在原会话派发任务' : '后台委托未开启'}</span>
    </div>
    <p className="text-[13px] leading-relaxed text-[var(--coss-muted)]">{enabled
      ? '在聊天中说「请并行委派子代理，一位查资料，一位独立复核。等待两份结果后汇总」。可在下方追加要求或停止任务。'
      : '先选择下方模板创建角色，再点右上角「开启后台委托」。未开启时仍可使用单次委派和试跑。'}</p>
    <div className="flex flex-wrap gap-2">{agentPresets.map(item => <Button key={item.id} variant="outline" size="xs" disabled={ids.includes(item.id)}
      title={item.description} onClick={() => onPick(item)}><Plus className="size-3.5" />{item.name}{ids.includes(item.id) ? ' · 已添加' : ''}</Button>)}</div>
    <details className="text-xs leading-6 text-[var(--coss-muted)]">
      <summary className="cursor-pointer">主模型怎样调用子代理？</summary>
      <p>主模型需要支持工具调用。使用 list_agents 查角色，spawn_agent 批量启动，wait_agent 收集结果。开启推送时也会单独发回原会话。</p>
      <p>send_input 在下一轮补充要求，close_agent 取消任务。结束或中断后，可在原会话用 resume_agent 按摘要继续分析，不重放工具。子代理不能继续派单。</p>
    </details>
  </section>;
}

const deliveryLabels = { delivered: '已送达', failed: '投递失败', pending: '等待回推', skipped: '未回推', unknown: '送达未确认', collect: '由主代理收取' };
export interface TaskControl {
  jobId: string; delivery?: keyof typeof deliveryLabels; inputCount?: number; parentJobId?: string;
}
export function AgentInput({ plugin, task, active, reload }: { plugin: string; task: TaskControl; active: boolean; reload: () => Promise<void> }) {
  const [text, setText] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [feedback, setFeedback] = React.useState('');
  async function submit() {
    if (busy || !text.trim() || !active) return;
    setBusy(true);
    try {
      const result = await extApi<{ ok: boolean }>(plugin, 'POST', `background/${encodeURIComponent(task.jobId)}/input`, { message: text.trim() });
      if (!result.ok) throw new Error();
      setText(''); setFeedback('已排入下一轮'); await reload();
    } catch { setFeedback('未能追加，请刷新任务状态或在原会话续问。'); }
    finally { setBusy(false); }
  }
  return <div className="my-2 space-y-2 text-xs text-[var(--coss-muted)]">
    <div className="flex flex-wrap items-center gap-2">
      {task.delivery && <span>{deliveryLabels[task.delivery]}</span>}
      {!!task.inputCount && <span>已追加 {task.inputCount} 次</span>}
      {task.parentJobId && <span className="inline-flex min-w-0 items-center gap-1 break-all"><CornerDownLeft className="size-3" />接续 {task.parentJobId}</span>}
    </div>
    {active && <form data-config-dirty={!!text.trim()} className="flex items-center gap-2" onSubmit={e => { e.preventDefault(); void submit(); }}>
      <Input inputSize="sm" maxLength={1600} value={text} disabled={busy} placeholder="给执行中的子代理补充要求" onChange={e => setText(e.target.value)} />
      <Button type="submit" variant="outline" size="xs" disabled={!text.trim()} loading={busy}><Send className="size-3" />追加</Button>
    </form>}
    {feedback && <p role="status">{feedback}</p>}
  </div>;
}
