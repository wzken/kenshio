import type { ChatMessage, ToolFact } from './receipts';

const issues = {
  rejected: '未进入处理流程。请检查输入和当前会话权限。',
  blocked: '本轮被拦截。请检查会话规则或审批要求。',
  aborted: '本轮已中止。已执行的操作不会因此撤销。',
  failed: '本轮处理失败。请先核对相关任务或产物，避免重复提交。',
  unavailable: '处理服务不可用。请检查服务运行状态。',
};

function outcome(fact: ToolFact) {
  if (!fact.executed) {
    if (fact.outcome === 'denied') return '未执行 · 被拒绝';
    if (fact.outcome === 'cancelled') return '未执行 · 已取消';
    return fact.outcome === 'timeout' ? '未执行 · 等待超时' : '未执行 · 调用出错';
  }
  return { success: '已返回', denied: '执行后被拦截', error: '执行出错',
    timeout: '执行超时', cancelled: '执行中取消' }[fact.outcome];
}

export function RunDetails({ message }: { message: ChatMessage }) {
  const { run, role } = message;
  if (!run || message.snapshot || !Number.isSafeInteger(message.cursor) || message.cursor < 1
    || (role === 'user' && !message.requestId)) return null;
  const { tools, issue } = run;
  if (!tools.length && !issue) return null;
  const uncertain = tools.some(t => t.executed && (t.actionStatus === 'unknown' || t.outcome !== 'success'));
  const denied = tools.some(t => t.actionStatus === 'rejected' || (!t.executed && t.outcome === 'denied'));
  const warning = issue || uncertain || denied;
  return (
    <details className="min-w-0 max-w-full rounded-lg border border-[var(--coss-border)] text-left text-xs leading-relaxed text-[var(--coss-muted)] [overflow-wrap:anywhere]">
      <summary className="min-h-10 cursor-pointer px-3 py-2.5 font-medium text-[var(--coss-text)] focus-visible:outline-offset-2">
        运行详情{tools.length > 0 && ` · ${tools.length}${run.omitted ? '+' : ''} 条工具记录`}
        {warning && <span className="text-amber-700 dark:text-amber-300"> · 请核对</span>}
      </summary>
      <div className="space-y-2 border-t border-[var(--coss-border)] px-3 py-2">
        <p>{role === 'user' && '消息已接收 · '}{role === 'assistant' || run.delivered ? '回复已投递至本会话' : '回复投递未确认'}</p>
        {issue && <p className="text-[var(--coss-text)]">{issues[issue]}</p>}
        {tools.length > 0 && <ol className="space-y-1.5">
          {tools.map((tool, index) => (
            <li key={index} className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <code className="min-w-0 text-[var(--coss-text)]">{tool.toolName}</code>
              <span>{outcome(tool)}</span>
              <span className="whitespace-nowrap tabular-nums">{tool.durationMs === 0 ? '<1' : tool.durationMs} ms</span>
              {tool.executed && tool.actionStatus && <span>{{ confirmed: '业务已确认', rejected: '业务已拒绝', unknown: '业务结果未知' }[tool.actionStatus]}</span>}
            </li>
          ))}
        </ol>}
        {run.omitted && <p>仅展示前 {tools.length} 条记录。</p>}
        {tools.some(t => t.outcome === 'success' && !t.actionStatus) && <p>工具已返回不代表业务成功。</p>}
        {uncertain && issue !== 'failed' && <p>请先核对相关任务或产物，不要重复提交。</p>}
        {denied && <p>请检查操作权限、审批状态或输入条件。</p>}
      </div>
    </details>
  );
}
