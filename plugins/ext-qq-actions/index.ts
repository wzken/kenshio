import { definePlugin } from '#kenshio/sdk';
import fs from 'node:fs';
import path from 'node:path';
import {
  Context,
  parseScopeKey,
  pluginLogger,
  type PlatformManager,
  type ScopeKey,
  type UnifiedMessageEvent,
  type PluginConfigSchema,
} from '#kenshio/sdk';
import { createApprovalFlow, sanitizeAuditParams } from './approval.ts';
import {
  DEFAULT_PACKS,
  HIGH_RISK,
  PAGED_ACTIONS,
  PACK_DEFS,
  fmtRes,
  formatPagedResult,
  toNum,
  type AuditEntry,
} from './defs.ts';
import { createParamBuilder } from './params.ts';
import { checkPermission, createBotRoleResolver, resolveCallerRole, roleOf } from './permissions.ts';
import {
  checkMessageOwnership,
  isForwardSourceTrusted,
  messageActionKind,
  messageTargetId,
  ownershipOfMessageResult,
  resolveTarget,
  sessionRefOf,
  verifyResultBinding,
} from './target.ts';

export const { name, inject, apply, packageId } = definePlugin('ext-qq-actions', { required: ['pipeline', 'auth'], optional: ['storage', 'approval'] }, setup);

export const schema: PluginConfigSchema = {
  title: 'OneBot QQ 互动与群管动作',
  fields: {
    enabledPacks: {
      type: 'string[]',
      label: '启用的能力包',
      default: DEFAULT_PACKS,
      help: 'status / interact / message / group / request / send / friend 默认；file / account / media 需显式启用（静态固定保 KV-Cache）',
    },
    confirmTtlSec: { type: 'number', label: '高危操作审批有效期（秒）', default: 120, slider: { min: 30, max: 600, step: 10 } },
    allowGroupAdmin: { type: 'boolean', label: '允许本群管理员执行群管动作', default: true },
    allowGroupOwner: { type: 'boolean', label: '允许群主执行群主级动作（如设置管理员/头衔）', default: true },
    allowCrossGroup: { type: 'boolean', label: '允许 Bot 管理员跨群操作（默认仅本群）', default: false },
  },
};

/** Never infer a QQ account from another protocol, a stale scope or the first online adapter. */
function actionRoute(ctx: Context, event: UnifiedMessageEvent) {
  const id = event.platform;
  const instance = /^onebot-([a-z][a-z0-9_]{0,23})$/.exec(id)?.[1];
  if (!instance && !['onebot', 'milky', 'qq'].includes(id)) return;
  const network = instance ? `qq-${instance}` : 'qq';
  const adapter = ctx.get('platform')?.listAdapters().find((item) => item.id === id && item.network === network);
  if (!adapter || (event.scopeKey && parseScopeKey(event.scopeKey)?.network !== network)) return;
  if (instance) {
    const session = parseScopeKey(event.sessionId);
    if (!session || session.network !== network || session.chatType !== event.chatType
      || session.targetId !== (event.chatType === 'group' ? event.groupId : event.senderId)) return;
  } else if (!/^(?:qq:)?(?:group|private):/.test(event.sessionId)) return;
  return adapter;
}

function setup(ctx: Context, config: Record<string, unknown> = {}): void {
  const dataDir = typeof config.__dataDir === 'string' ? config.__dataDir : ctx.get('storage')?.dataDir ?? 'data';
  const storeDir = typeof config.__dataDir === 'string'
    ? path.join(config.__dataDir, 'plugin-data', name)
    : ctx.get('storage')?.pluginDataDir(name) ?? path.resolve('data', 'plugin-data', name);
  const ttlMs = Math.max(10, Number(config.confirmTtlSec) || 120) * 1000;
  const packs = new Set<string>(Array.isArray(config.enabledPacks) ? config.enabledPacks.map(String) : DEFAULT_PACKS);

  const perms = {
    allowGroupAdmin: config.allowGroupAdmin !== false,
    allowGroupOwner: config.allowGroupOwner !== false,
    // 缺失按 false（schema 默认也是 false）：跨群只在 Bot 管理员 + 显式开启时生效
    allowCrossGroup: config.allowCrossGroup === true,
  };
  const roles = new Map<string, ReturnType<typeof createBotRoleResolver>>();
  const resets: Array<() => void> = [];
  const buildParams = createParamBuilder(ctx, (reset) => resets.push(reset), { dataDir });
  const flow = createApprovalFlow(ctx, { storeDir, ttlMs });

  ctx.effect(() => {
    const t = setInterval(() => flow.prune(), 30_000);
    t.unref?.();
    return () => {
      clearInterval(t);
      flow.dispose();
      for (const reset of resets) reset();
    };
  });

  for (const def of PACK_DEFS) {
    const { pack, tool: toolName, description, actions, props } = def;
    if (!packs.has(pack)) continue;
    const allowed = new Set(actions);
    ctx.pipeline.registerTool({
      name: toolName,
      scope: 'all',
      resident: true,
      description,
      ...(def.adminOnly ? { adminOnly: true } : {}),
      parameters: { type: 'object', properties: { action: { type: 'string', enum: actions }, ...props }, required: ['action'] },
      async execute(args: Record<string, unknown>, { event, signal }: { event?: UnifiedMessageEvent; signal: AbortSignal }) {
        const action = String(args?.action ?? '');
        if (!allowed.has(action)) return `动作 ${action} 不属于 ${pack} 能力包。`;
        if (signal.aborted) throw new Error('操作已取消');
        if (!event) return '拒绝执行：缺少当前群或私聊会话，无法确定 QQ 适配器。';
        const adapter = actionRoute(ctx, event);
        if (!adapter) return '拒绝执行：当前会话没有匹配的 QQ 适配器。';
        const adapterId = adapter.id;
        // Pending approvals and audits are legacy-account facilities, not shared authority.
        if (adapter.network !== 'qq' && (HIGH_RISK.has(action) || roleOf(action) !== 'none')) {
          return '拒绝执行：附加 QQ 实例暂不开放管理及审批动作。';
        }
        let resolver = roles.get(adapterId);
        if (!resolver) {
          resolver = createBotRoleResolver(ctx, adapterId);
          roles.set(adapterId, resolver);
        }
        const { botRoleIn, memberRoleIn } = resolver;
        // 入参里的目标会话必须和当前会话绑定，权限校验不能只看 event.groupId
        const target = resolveTarget(args ?? {});
        const verdict = await checkPermission({
          ctx,
          action,
          event,
          config: perms,
          botRoleIn,
          memberRoleIn,
          target,
          args: args ?? {},
        });
        if (!verdict.ok) return verdict.reason ?? `权限不足：${action}`;
        const platform = ctx.get('platform');
        const caller = resolveCallerRole(ctx, event);
        // Bot 管理员 + allowCrossGroup 才允许触碰别的群的 message_id；其余一律要求本会话。
        const allowCrossSession = caller === 'bot_admin' && perms.allowCrossGroup === true;
        const forwardSourceTrusted = action === 'get_forward_msg' && (
          isForwardSourceTrusted(action, args ?? {}, event) || allowCrossSession
        );
        if (action === 'get_forward_msg' && !forwardSourceTrusted) {
          return '拒绝 get_forward_msg：来源未命中本轮 forwardIds，且未开启 Bot 管理员跨群操作，已按 fail-closed 拒绝。';
        }
        const readRawAction = async (targetAction: string, params: Record<string, unknown>): Promise<unknown> => {
          if (!platform) throw new Error('平台枢纽未装配，拒绝执行 QQ 动作');
          return platform.callRawAction(adapterId, targetAction, params);
        };
        // 写动作（撤回/设、取消精华/贴表情）执行前先反查 message_id 的真实归属：
        // 归属不明、跨群、私聊读群消息一律 fail-closed，绝不等协议端执行完再补救。
        if (messageActionKind(action) === 'write') {
          const targetId = messageTargetId(action, args ?? {});
          if (!targetId) return `拒绝 ${action}：缺少 message_id。`;
          let ownership: ReturnType<typeof ownershipOfMessageResult>;
          try {
            ownership = ownershipOfMessageResult(
              await readRawAction('get_msg', { message_id: toNum(targetId) ?? targetId }),
            );
          } catch {
            return `拒绝 ${action}：无法反查目标消息归属（get_msg 失败），已按 fail-closed 拒绝。`;
          }
          const deny = checkMessageOwnership({
            action,
            ownerships: ownership ? [ownership] : [],
            session: sessionRefOf(event),
            allowCrossGroup: allowCrossSession,
            allowCrossSession,
          });
          if (deny) return deny;
        }
        const params = await buildParams(action, args ?? {}, event);
        if (HIGH_RISK.has(action)) {
          const requester = { ...event };
          return flow.request(action, params, event, {
            allowCrossSession,
            async recheckRequester(executionAdapterId) {
              let current = requester;
              if (caller === 'bot_admin' && !ctx.get('auth')?.isAdmin(requester)) {
                throw new Error('请求者已失去 Bot 管理员权限');
              }
              if (caller !== 'bot_admin' && requester.chatType === 'group' && requester.groupId) {
                const membership = await memberRoleIn(requester.groupId, requester.senderId, executionAdapterId);
                current = { ...requester, senderRole: membership === 'group_owner' ? 'owner' : membership === 'group_admin' ? 'admin' : undefined };
              }
              const verdict = await checkPermission({
                ctx, action, event: current, config: perms, botRoleIn,
                memberRoleIn: (group, user) => memberRoleIn(group, user, executionAdapterId), target, args,
              });
              if (!verdict.ok) throw new Error(verdict.reason ?? '请求者权限不足');
              if (caller === 'bot_admin' && !ctx.get('auth')?.isAdmin(requester)) throw new Error('请求者已失去 Bot 管理员权限');
            },
          });
        }
        const result = await readRawAction(action, params);
        // get_msg / get_forward_msg 没有目标入参：按返回消息归属再复核一次（私聊同样复核）
        const foreign = verifyResultBinding(action, result, event, {
          allowCrossGroup: allowCrossSession,
          allowUnownedNodes: forwardSourceTrusted,
        });
        if (foreign) return foreign;
        const paged = PAGED_ACTIONS.has(action) ? formatPagedResult(action, result, args ?? {}) : undefined;
        let text = paged ?? fmtRes(result);
        if ((action === 'send_group_msg' || action === 'send_private_msg') && !platformResultFailed(result)) {
          const echoed = platform ? await readDiceRpsResult(platform, adapterId, result, args ?? {}) : undefined;
          if (echoed) text = `${text}\n${echoed}`;
          await writeCrossSessionOrigin(ctx, { action, args: args ?? {}, event, adapterId, network: adapter.network });
        }
        return text;
      },
    });
  }

  ctx.pipeline.registerTool({
    name: 'qq_admin',
    slashCommand: 'qq',
    scope: 'all',
    adminOnly: true,
    resident: false,
    description: '管理 QQ 高危操作审批与审计日志（仅真人 Bot 管理员）',
    parameters: { type: 'object', properties: { input: { type: 'string' } } },
    async execute(args: Record<string, unknown>, { event }: { event?: UnifiedMessageEvent }) {
      if (!event || event.synthetic || !ctx.auth.isAdmin(event)) return '拒绝执行：仅限真人 Bot 管理员通过聊天指令确认。';
      if (actionRoute(ctx, event)?.network !== 'qq') return '拒绝执行：当前会话无权操作默认 QQ 实例的审批和审计。';
      const [rawSub = '', arg1 = ''] = String(args?.input ?? args?._raw ?? '').trim().split(/\s+/);
      const sub = rawSub.toLowerCase();
      const id = arg1.trim();

      if (sub === 'confirm') {
        const op = flow.get(id, ctx.auth.isAdmin(event), event.sessionId);
        if (!op || op.adapterId !== event.platform) return `待审批操作 ${id || '(空)'} 不存在或已过期。`;
        return (await flow.confirm(op, event.senderId, () => ctx.get('auth')?.isAdmin(event) === true)).message;
      }
      if (sub === 'cancel') {
        const op = flow.get(id, ctx.auth.isAdmin(event), event.sessionId);
        if (!op || op.adapterId !== event.platform) return `未找到待审批操作：${id || '(空)'}`;
        return flow.cancel(op, event.senderId).message;
      }
      if (sub === 'pending') {
        const ops = flow.list().filter((op) => op.adapterId === event.platform);
        if (ops.length === 0) return '当前无待审批的 QQ 高危操作。';
        return ops
          .map((o) => `${o.id} | ${o.action} | ${JSON.stringify(o.params)} | 剩余${Math.max(1, Math.ceil((o.expiresAt - Date.now()) / 1000))}s`)
          .join('\n');
      }
      if (sub === 'audit') {
        if (!fs.existsSync(flow.auditPath)) return '暂无审计日志。';
        const rows = fs
          .readFileSync(flow.auditPath, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .slice(-Math.min(50, Math.max(1, toNum(arg1) ?? 10)));
        return (
          rows
            .map((l) => {
              try {
                const e = JSON.parse(l) as AuditEntry;
                return `${e.ts} [${e.status}] ${e.id} ${e.action} by=${e.actorId}`;
              } catch {
                return l;
              }
            })
            .join('\n') || '暂无审计日志。'
        );
      }
      return '用法：/qq confirm <id> | /qq cancel <id> | /qq pending | /qq audit [n]';
    },
  });

  // 跨插件控制面：qq-social 的“动作审计与待审”Tab 通过 qq/actions-control 读取/裁决，
  // 不 import 本插件源码；未启用时由调用方做友好降级。
  ctx.on('qq/actions-control', (req) => {
    const reply = req.reply;
    if (req.op === 'snapshot') {
      reply({
        ok: true,
        enabledPacks: [...packs],
        ttlSec: Math.round(ttlMs / 1000),
        pending: flow.list().map((op) => ({
          id: op.id,
          action: op.action,
          params: sanitizeAuditParams(op.params),
          sessionId: op.sessionId,
          requesterId: op.requesterId,
          createdAt: op.createdAt,
          expiresAt: op.expiresAt,
        })),
        auditPath: 'data/plugin-data/ext-qq-actions/audit.jsonl',
      });
      return;
    }
    if (req.op === 'audit') {
      const result = flow.audit(Number(req.limit) || 20, Number(req.offset) || 0, {
        ...(req.action ? { action: req.action } : {}),
        ...(req.groupId ? { groupId: req.groupId } : {}),
      });
      reply({ ok: true, ...result, limit: Number(req.limit) || 20, offset: Number(req.offset) || 0 });
      return;
    }
    if (req.op === 'decide') {
      // v2.1.10：裁决必须携带真实来源（已鉴权 WebUI 代理路由填写），无有效管理员上下文
      // 一律 fail-closed。此前直接 `flow.get(id, true, '')` + `flow.confirm(op,'qq-social')`
      // 让任何能 emit 控制事件的插件都能批准踢人/禁言，审计里还记不到真实的人。
      const actor = req.actor;
      if (!actor || actor.source !== 'webui' || actor.authenticated !== true || !String(actor.id ?? '').trim()) {
        reply({ ok: false, error: '拒绝执行：缺少有效的管理员裁决来源（actor），已按 fail-closed 拒绝。' });
        return;
      }
      const actorId = String(actor.id).trim().slice(0, 80);
      const id = String(req.id ?? '').trim();
      const op = flow.get(id, true, '');
      if (!op) {
        reply({ ok: false, error: '待审批记录不存在或已过期。' });
        return;
      }
      if (req.approve === true) {
        void flow.confirm(op, actorId).then((result) => reply(result.ok ? result : { ok: false, error: result.message })).catch((error: unknown) => {
          reply({ ok: false, error: error instanceof Error ? error.message : String(error) });
        });
      } else {
        const result = flow.cancel(op, actorId);
        reply(result.ok ? result : { ok: false, error: result.message });
      }
      return;
    }
    reply({ ok: false, error: '未知的 actions-control 操作。' });
  });
}

type Row = Record<string, unknown>;

function asRow(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : undefined;
}

function platformResultFailed(result: unknown): boolean {
  const record = asRow(result);
  if (!record) return false;
  if (record.status === 'failed' || record.status === 'error') return true;
  const data = asRow(record.data) ?? {};
  for (const value of [record.retcode, data.retcode]) {
    if (typeof value === 'number' && value !== 0) return true;
    if (typeof value === 'string' && value !== '' && value !== '0') return true;
  }
  return false;
}

function sentSegments(args: Record<string, unknown>): Row[] {
  if (!Array.isArray(args.message)) return [];
  return args.message.map((segment) => asRow(segment)).filter((row): row is Row => Boolean(row));
}

function extractMessageId(result: unknown): string | undefined {
  const record = asRow(result);
  if (!record) return undefined;
  const data = asRow(record.data);
  for (const value of [record.message_id, data?.message_id]) {
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function messageSegments(result: unknown): Row[] {
  const record = asRow(result);
  if (!record) return [];
  const data = asRow(record.data) ?? record;
  const raw = data.message;
  if (Array.isArray(raw)) {
    return raw.map((segment) => asRow(segment)).filter((row): row is Row => Boolean(row));
  }
  return [];
}

function diceOrRps(segments: readonly Row[]): 'dice' | 'rps' | undefined {
  for (const segment of segments) {
    const type = String(segment.type ?? '');
    if (type === 'dice' || type === 'rps') return type;
  }
  return undefined;
}

async function readDiceRpsResult(
  platform: PlatformManager,
  adapterId: string,
  result: unknown,
  args: Record<string, unknown>,
): Promise<string | undefined> {
  const sentKind = diceOrRps(sentSegments(args));
  if (!sentKind) return undefined;
  const messageId = extractMessageId(result);
  if (!messageId) return `${sentKind === 'dice' ? '骰子' : '猜拳'}已发送，但协议端未返回 message_id，无法回读点数。`;
  try {
    const echoed = await platform.callRawAction(adapterId, 'get_msg', {
      message_id: toNum(messageId) ?? messageId,
    });
    const segment = messageSegments(echoed).find((item) => String(item.type ?? '') === sentKind);
    const data = asRow(segment?.data) ?? {};
    const raw = toNum(data.result);
    if (raw === undefined) return `${sentKind === 'dice' ? '骰子' : '猜拳'}已发送，但协议端未返回点数。`;
    if (sentKind === 'dice') return `骰子点数：${raw}`;
    return `猜拳结果：${raw === 1 ? '布' : raw === 2 ? '剪刀' : raw === 3 ? '石头' : String(raw)}`;
  } catch {
    return `${sentKind === 'dice' ? '骰子' : '猜拳'}已发送，但回读点数失败。`;
  }
}

function sentSummary(args: Record<string, unknown>): string {
  const text = typeof args.text === 'string' ? args.text.replace(/\s+/g, ' ').trim() : '';
  if (text) return text.length > 300 ? `${text.slice(0, 300)}…` : text;
  const segments = sentSegments(args);
  if (segments.length > 0) return segments.map((segment) => `[${String(segment.type ?? '段')}]`).join('');
  return typeof args.image === 'string' ? '[图片]' : '[消息]';
}

function targetScopeOf(
  action: string,
  args: Record<string, unknown>,
  event: UnifiedMessageEvent | undefined,
  network: string,
): ScopeKey | undefined {
  const explicitGroup = typeof args.group_id === 'string' || typeof args.group_id === 'number'
    ? String(args.group_id)
    : event?.chatType === 'group'
      ? event.groupId
      : undefined;
  const explicitUser = typeof args.user_id === 'string' || typeof args.user_id === 'number'
    ? String(args.user_id)
    : event?.chatType === 'private'
      ? event.senderId
      : undefined;
  if (action === 'send_group_msg' && explicitGroup) return `${network}:group:${explicitGroup}`;
  if (action === 'send_private_msg' && explicitUser) return `${network}:private:${explicitUser}`;
  return undefined;
}

async function writeCrossSessionOrigin(
  ctx: Context,
  input: {
    action: string;
    args: Record<string, unknown>;
    event?: UnifiedMessageEvent;
    adapterId: string;
    network: string;
  },
): Promise<void> {
  const { action, args, event, adapterId } = input;
  if (!event) return;
  const targetScope = targetScopeOf(action, args, event, input.network);
  const originTarget = event.chatType === 'group' ? event.groupId : event.senderId;
  const originScope = event.scopeKey ?? `${input.network}:${event.chatType}:${originTarget}`;
  if (!targetScope || targetScope === originScope) return;
  const scope = parseScopeKey(targetScope);
  if (!scope) return;
  const cognitive = ctx.get('cognitive');
  if (!cognitive) return;
  const payload = JSON.stringify({
    origin: originScope,
    session: event.sessionId,
    adapter: adapterId,
    action,
    text: sentSummary(args),
  }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  try {
    cognitive.appendUtterance({
      scopeKey: targetScope,
      visibility: scope.chatType === 'group' ? 'group_shared' : 'private',
      content: `<cross_session_origin>${payload}</cross_session_origin>`,
      authorId: 'kenshio',
      authorName: 'Kenshio',
      meta: {
        source: name,
        crossSessionOrigin: true,
        originScopeKey: originScope,
        action,
      },
    });
  } catch (error) {
    pluginLogger(ctx, name).warn(
      '写入跨会话旁白记忆失败',
      error instanceof Error ? error.message : String(error),
    );
  }
}
