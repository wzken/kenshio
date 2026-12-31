import { Input, Select, Switch, Textarea } from '../../components/ui/coss';

export interface Workflow {
  trigger: 'time' | 'keyword' | 'join' | 'external';
  keyword?: string;
  search?: { query: string; retry: boolean };
  prompt: string;
  prefix: string;
}
export function triggerLabel(flow: Workflow) {
  if (flow.trigger === 'external') return '已认证的外部事件';
  return flow.trigger === 'keyword' ? `管理员发言含「${flow.keyword ?? ''}」` : flow.trigger === 'join' ? '新成员入群' : '按时间';
}

export function WorkflowEditor({ value, change, target, when }: {
  value: Workflow; change: (next: Workflow) => void; target: string; when: string;
}) {
  const { search } = value;
  return <section className="space-y-3 text-[12px]">
    <div className="flex flex-wrap items-center gap-2">
      <Switch checked={!!search} aria-label="先搜索资料" onCheckedChange={checked => change({ ...value, search: checked ? { query: '', retry: false } : undefined })} />
      <strong>先搜索资料</strong><span className="text-zinc-500">需要研究插件允许本会话使用 web_search</span>
    </div>
    {search && <div className="space-y-2 border-l-2 border-teal-500 pl-3">
      <Input aria-label="搜索关键词" maxLength={128} placeholder="固定搜索词，例如：今天的航天新闻" value={search.query}
        onChange={e => change({ ...value, search: { ...search, query: e.target.value } })} />
      <Select aria-label="失败处理" value={search.retry ? 'retry' : 'stop'} onChange={e => change({ ...value, search: { ...search, retry: e.target.value === 'retry' } })}>
        <option value="stop">搜索失败立即停止</option><option value="retry">仅明确搜索失败时再查一次（可能额外计费）</option>
      </Select>
    </div>}
    <label className="block space-y-1"><strong>模型处理</strong>
      <Textarea rows={3} maxLength={2000} placeholder="例如：整理成三条简报，标出来源。" value={value.prompt} onChange={e => change({ ...value, prompt: e.target.value })} />
    </label>
    <label className="block space-y-1"><strong>发送到本会话</strong>
      <Input maxLength={120} placeholder="消息前缀（可选），例如：【晨报】" value={value.prefix} onChange={e => change({ ...value, prefix: e.target.value })} />
    </label>
    <div className="space-y-1 break-words rounded-xl bg-teal-500/10 p-3" aria-live="polite">
      <strong>执行预览 · 不调用工具或模型，不发送</strong>
      <p>{value.trigger === 'time' ? when || '待设置时间' : triggerLabel(value)} → {search ? `搜索「${search.query}」 → ` : ''}模型 → {target}</p>
      <p>{value.prefix}〔模型回复〕</p>
      <p>权限拒绝、模型或投递失败均停止，不自动重发。{value.trigger !== 'time' && '事件仅作信号，不转发原文；每分钟最多触发一次。'}</p>
    </div>
  </section>;
}
