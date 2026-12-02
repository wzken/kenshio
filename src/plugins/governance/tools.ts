import type { Context, UnifiedMessageEvent } from '../../contracts.ts';
import type { GovernanceService } from '../../contracts.ts';

const KEY_RE = /^[a-zA-Z0-9_.-]{1,64}$/;

function rawOf(args: Record<string, unknown>): string {
  return String(args?._raw ?? args?.input ?? '').trim();
}

/** /name、/set、/unset：会话级元数据，规则本身仍由核心 governance 持久化。 */
export function installSessionTools(ctx: Context, gov: GovernanceService): void {
  const ruleFor = (ev: UnifiedMessageEvent) => gov.getRule(ev.sessionId, ev.chatType) ?? ({
    sessionId: ev.sessionId,
    enabled: true,
    mode: 'allow' as const,
    wakeMode: 'inherit' as const,
  });

  ctx.pipeline.registerTool({
    name: 'session_name',
    slashCommand: 'name',
    scope: 'all',
    adminOnly: true,
    timeoutMs: 5_000,
    description: '为当前会话设置一个可读别名（仅 Bot 管理员，0-Token）',
    parameters: { type: 'object', properties: { alias: { type: 'string' } } },
    async execute(args: Record<string, unknown>, { event }) {
      if (!event) return '当前无会话上下文。';
      const alias = rawOf(args).slice(0, 64);
      if (!alias) return '用法：/name <会话别名>';
      const next = { ...ruleFor(event), name: alias };
      gov.upsertRule(next as unknown as Record<string, unknown>);
      return `已将会话 ${event.sessionId} 命名为「${alias}」。`;
    },
  });

  ctx.pipeline.registerTool({
    name: 'session_set',
    slashCommand: 'set',
    scope: 'all',
    adminOnly: true,
    timeoutMs: 5_000,
    description: '设置当前会话变量（/set key value，仅 Bot 管理员，0-Token）',
    parameters: {
      type: 'object',
      properties: { key: { type: 'string' }, value: { type: 'string' } },
    },
    async execute(args: Record<string, unknown>, { event }) {
      if (!event) return '当前无会话上下文。';
      const raw = rawOf(args);
      const splitAt = raw.search(/\s/);
      const key = (splitAt === -1 ? raw : raw.slice(0, splitAt)).trim();
      const value = splitAt === -1 ? '' : raw.slice(splitAt + 1).trim();
      if (!KEY_RE.test(key)) return '变量名只允许字母、数字、下划线、点与短横线（1–64 字符）。';
      if (value.length > 500) return '变量值过长（上限 500 字符）。';
      const rule = ruleFor(event);
      const variables = { ...(rule.variables ?? {}) };
      if (!(key in variables) && Object.keys(variables).length >= 32) {
        return '当前会话变量已达上限（32 个），请先 /unset 一些。';
      }
      variables[key] = value;
      gov.upsertRule({ ...rule, variables } as unknown as Record<string, unknown>);
      return `已设置会话变量 ${key}（${event.sessionId}）。`;
    },
  });

  ctx.pipeline.registerTool({
    name: 'session_provider',
    slashCommand: 'provider',
    scope: 'all',
    adminOnly: true,
    timeoutMs: 5_000,
    description: '查看或切换当前会话的模型槽位（/provider <model-uid>，仅 Bot 管理员，0-Token）',
    parameters: { type: 'object', properties: { modelUid: { type: 'string' } } },
    async execute(args: Record<string, unknown>, { event }) {
      if (!event) return '当前无会话上下文。';
      const uid = rawOf(args).split(/\s+/)[0] ?? '';
      const rule = ruleFor(event);
      if (!uid) {
        return `当前会话模型：${rule.modelOverride?.uid || '继承全局默认'}`;
      }
      gov.upsertRule({ ...rule, modelOverride: { uid } } as unknown as Record<string, unknown>);
      return `已将会话 ${event.sessionId} 切到模型 ${uid}。`;
    },
  });

  ctx.pipeline.registerTool({
    name: 'session_unset',
    slashCommand: 'unset',
    scope: 'all',
    adminOnly: true,
    timeoutMs: 5_000,
    description: '删除当前会话变量（/unset key，仅 Bot 管理员，0-Token）',
    parameters: { type: 'object', properties: { key: { type: 'string' } } },
    async execute(args: Record<string, unknown>, { event }) {
      if (!event) return '当前无会话上下文。';
      const key = rawOf(args);
      if (!KEY_RE.test(key)) return '变量名不合法。';
      const rule = ruleFor(event);
      if (!rule.variables || !(key in rule.variables)) return `会话变量 ${key} 不存在。`;
      const variables = { ...rule.variables };
      delete variables[key];
      gov.upsertRule({ ...rule, variables } as unknown as Record<string, unknown>);
      return `已删除会话变量 ${key}（${event.sessionId}）。`;
    },
  });
}
