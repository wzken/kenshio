import type { Context, ProactiveConfig, ToolCallContext, UnifiedMessageEvent } from '../../contracts.ts';
import { createActionCardBlock } from '../../plugin-kit.ts';
import { approvalDiff, approvalText, approvalValue } from '../approval/display.ts';
import { isRecord, previewValue } from './diff.ts';
import { ConfigInputError, createConfigTargets, TARGETS, type TargetInput } from './targets.ts';

export const name = 'chat-config';
export const inject = ['pipeline', 'approval', 'auth', 'cognitive', 'pluginManager', 'storage'];

export interface ChatConfigPluginOptions {
  proactiveDefaults?: Partial<ProactiveConfig>;
}

const targetProperties = {
  target: { type: 'string', enum: TARGETS },
  scopeKey: { type: 'string', description: '仅主动回复目标使用，默认当前会话作用域' },
  personaId: { type: 'string', description: '仅角色记忆目标使用，默认本轮角色' },
};

function parseTarget(args: unknown, propose = false): TargetInput {
  if (!isRecord(args)) throw new ConfigInputError('参数必须是对象');
  const allowed = propose ? [...Object.keys(targetProperties), 'patch', 'reason'] : Object.keys(targetProperties);
  if (Object.keys(args).some((key) => !allowed.includes(key))) throw new ConfigInputError('参数包含不支持的字段');
  const target = TARGETS.find((candidate) => candidate === args.target);
  if (!target) throw new ConfigInputError('未知的配置目标');
  const { scopeKey, personaId } = args;
  if (scopeKey !== undefined && (target !== 'proactive' || typeof scopeKey !== 'string')) {
    throw new ConfigInputError('scopeKey 仅用于主动回复目标，且必须是字符串');
  }
  if (personaId !== undefined && (target !== 'persona_memory' || typeof personaId !== 'string' || !personaId.trim() || personaId.length > 128)) {
    throw new ConfigInputError('personaId 仅用于角色记忆目标，且必须是 1–128 字的字符串');
  }
  return { target, scopeKey, personaId };
}

function errorText(error: unknown): string {
  return error instanceof ConfigInputError ? `配置请求已拒绝：${error.message}` : '配置目标不可用，未创建提案或更改配置。';
}

export function apply(ctx: Context, options: ChatConfigPluginOptions = {}) {
  const readTarget = createConfigTargets(ctx, options.proactiveDefaults);

  function requireAdmin(call: ToolCallContext): UnifiedMessageEvent {
    call.signal.throwIfAborted();
    if (!call.event || !ctx.auth.isAdmin(call.event)) throw new ConfigInputError('仅 Bot 管理员可以使用此工具');
    return call.event;
  }

  ctx.pipeline.registerTool({
    name: 'config_inspect',
    adminOnly: true,
    resident: false,
    triggers: ['配置', '设置', '调优', '参数', '主动回复', 'config', 'setting', 'tuning'],
    description: '查询安全可调配置的当前生效值，限主动回复、角色记忆、流水线或后台委托。',
    parameters: { type: 'object', properties: targetProperties, required: ['target'], additionalProperties: false },
    async execute(args, call) {
      try {
        const event = requireAdmin(call);
        const snapshot = readTarget(parseTarget(args), event);
        return JSON.stringify(approvalValue(snapshot.fields), null, 2);
      } catch (error) {
        return errorText(error);
      }
    },
  });

  ctx.pipeline.registerTool({
    name: 'config_propose_change',
    adminOnly: true,
    resident: false,
    triggers: ['配置', '设置', '调优', '参数', '主动回复', 'config', 'setting', 'tuning'],
    description: '为安全配置变更创建待审批提案。请告知管理员提案的差异、有效期与批准/拒绝指令。WebChat 已直接收到卡片，无需重复发送卡片。',
    parameters: {
      type: 'object',
      properties: {
        ...targetProperties,
        patch: { type: 'object', description: '只填写要变更的允许字段。主动回复支持局部嵌套改动，角色记忆只允许 memoryMode 取 shared 或 persona。流水线允许 wakePrefixes、chatWakePrefix、privateWakePrefixRequired、debounceMs、segmentedReply、replyPrefix、maxToolRounds、showThinking。后台委托允许 enableBackgroundDelegation、backgroundTimeoutMs、maxBackgroundPerSession。' },
        reason: { type: 'string', description: '可选的变更理由，勿包含密钥或个人信息', maxLength: 300 },
      },
      required: ['target', 'patch'],
      additionalProperties: false,
    },
    async execute(args, call) {
      try {
        const event = requireAdmin(call);
        const input = parseTarget(args, true);
        if (!isRecord(args.patch) || Object.keys(args.patch).length === 0) throw new ConfigInputError('patch 必须是非空对象');
        if (args.reason !== undefined && (typeof args.reason !== 'string' || args.reason.length > 300)) {
          throw new ConfigInputError('reason 必须是最多 300 字的字符串');
        }
        const snapshot = readTarget(input, event);
        const change = snapshot.propose(args.patch);
        if (change.diff.length === 0) throw new ConfigInputError('配置没有实际变化');

        const reason = approvalText(args.reason, 300).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]/gu, ' ').trim();
        const label = approvalText(snapshot.label).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]/gu, ' ');
        const summary = `${label}配置变更（${change.diff.length} 项）${reason ? `：${reason}` : ''}`;
        const diff = approvalDiff(change.diff);
        const requester = { ...event };
        const proposal = ctx.approval.registerProposal({
          action: 'config_propose_change',
          category: input.target,
          summary,
          diff,
          sessionId: event.sessionId,
          requesterId: event.senderId,
          async onApprove() {
            try {
              if (!ctx.auth.isAdmin(requester)) return { applied: false, error: '提案发起人已不具备管理员权限' };
              return await change.apply();
            } catch {
              return { applied: false, error: '配置已变更或无法保存，请重新查看后发起提案' };
            }
          },
        });
        if (!proposal.ok) return `无法创建配置提案：${proposal.error}`;

        const { requestId, expiresAt } = proposal;
        const expiresIn = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
        const text = [
          `${summary}，待管理员审批（${requestId}，${expiresIn} 秒内有效）。`,
          ...diff.map(({ field, before, after }) => `- ${field}：${previewValue(before)} → ${previewValue(after)}`),
          `批准：/approve ${requestId}`,
          `拒绝：/reject ${requestId}`,
        ].join('\n');
        if (event.platform !== 'webchat') return text;

        const card = createActionCardBlock({
          title: '确认配置变更',
          description: `审批 ${requestId}`,
          actions: [
            { label: '批准并应用', kind: 'approval', requestId, allow: true },
            { label: '拒绝变更', kind: 'approval', requestId, allow: false },
          ],
        });
        const withCard = `${text}\n\n${card}`;
        if (event.humanInput === true) await event.reply(withCard).catch(() => {});
        return withCard;
      } catch (error) {
        return errorText(error);
      }
    },
  });
}
