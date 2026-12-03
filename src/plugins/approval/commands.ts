import type { ApprovalService, Context, ToolSpec } from '../../contracts.ts';
import { approvalText } from './display.ts';

const DECISION_ARGS = /^((?:apr|cfg)-[a-f0-9]{6,16})(?:\s+([\s\S]*))?$/;
const COMMAND_FLAGS = { adminOnly: true, resident: false, slashOnly: true } as const;

function inlineText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function formatValue(value: unknown): string {
  const encoded = JSON.stringify(value) ?? '未设置';
  return encoded.length > 160 ? `${encoded.slice(0, 159)}…` : encoded;
}

export function registerApprovalCommands(ctx: Context, approval: ApprovalService): void {
  ctx.pipeline.registerTool({
    ...COMMAND_FLAGS,
    name: 'approval_list',
    slashCommand: 'approvals',
    description: '列出待审批事项（仅 Bot 管理员）。',
    parameters: { type: 'object', properties: {} },
    async execute() {
      const now = Date.now();
      const pending = approval.listPending();
      if (!pending.length) return '当前没有待审批事项。';
      return pending.map((item) => {
        const remaining = item.expiresAt === undefined
          ? '' : `（剩余 ${Math.max(0, Math.ceil((item.expiresAt - now) / 1000))} 秒）`;
        const diff = item.diff?.map(({ field, before, after }) =>
          `  ${inlineText(field)}：${formatValue(before)} → ${formatValue(after)}`) ?? [];
        return [`${item.requestId} ${inlineText(item.summary)}${remaining}`, ...diff].join('\n');
      }).join('\n');
    },
  });

  for (const [slash, allow] of [['approve', true], ['reject', false]] as const) {
    const spec: ToolSpec = {
      ...COMMAND_FLAGS,
      name: allow ? 'approval_allow' : 'approval_reject',
      slashCommand: slash,
      description: `${allow ? '批准' : '拒绝'}指定待审批事项（仅 Bot 管理员）。`,
      parameters: { type: 'object', properties: { input: { type: 'string' } } },
      async execute({ input }, { event, signal }) {
        const args = typeof input === 'string' ? DECISION_ARGS.exec(input.trim()) : null;
        if (!args?.[1]) return `用法：/${slash} <审批 ID> [原因]`;
        const [, requestId, reason] = args;
        // Recheck at the decision since pre-execution handlers can wait before execute begins.
        if (!event || ctx.get('auth')?.isAdmin(event) !== true) return '仅 Bot 管理员可以裁决审批。';
        signal.throwIfAborted();
        const result = await approval.decideWithResult(requestId, allow, reason);
        if (!result.ok) return `${requestId}：${result.error ?? '审批已处理、不存在或已过期。'}`;
        if (!allow) return `已拒绝 ${requestId}。`;
        if (result.kind === 'blocking') return `已批准 ${requestId}。`;
        if (!result.applied) return `已批准 ${requestId}，变更未应用。${inlineText(approvalText(result.error))}`;
        const restart = result.requiresRestart === true ? '\n需要重启后生效。' : '';
        return `已批准并应用 ${requestId}。${inlineText(approvalText(result.summary))}${restart}`;
      },
    };
    ctx.pipeline.registerTool(spec);
  }
}
