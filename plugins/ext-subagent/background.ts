import {
  createPluginJsonStore, pluginLogger, registerOwnedTaskReader, SAFE_SCOPE_KEY_RE, scopeKeyOf, snapshotToolEvent,
  type Context, type Decision, type PluginConfigSchema, type ScopeKey, type ToolInfo, type UnifiedMessageEvent, type ToolCallContext, type ToolSpec,
} from '#kenshio/sdk';
import { registerCollaboration } from './collaboration.ts';
import type { BackgroundRun, SubAgentConfig, SubAgentRunResult } from './index.ts';
import { BACKGROUND_TOOL as TOOL, isPrivilegedTool, isRecursiveTool, sendRouteError } from './tool-policy.ts';

const MAX_RECORDS = 100;
const COMMANDS = new Set(['bg_tasks_list', 'bg_task_cancel']);
const STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted'] as const;
type Status = typeof STATUSES[number];

export const backgroundSchema = {
  enableBackgroundDelegation: { type: 'boolean', label: '启用后台委托', default: false },
  backgroundTimeoutMs: { type: 'number', label: '后台委托超时 (ms)', default: 180_000, slider: { min: 15_000, max: 1_800_000, step: 1000 } },
  maxBackgroundPerSession: { type: 'number', label: '每会话在途后台委托数', default: 2, slider: { min: 1, max: 5, step: 1 } },
} satisfies PluginConfigSchema['fields'];

export interface BackgroundTaskRecord {
  /** 回推/领取的账号绑定；不是跨平台状态查询授权。 */
  ownerAccountId?: string;
  ownerBotUid?: string;
  parentJobId?: string;
  ownerThreadId?: string;
  ownerPersona?: string;
  ownerMode?: string;
  dynamic?: boolean;
  delivery?: 'pending' | 'delivered' | 'failed' | 'unknown' | 'skipped' | 'collect';
  inputCount?: number;
  jobId: string;
  agentId: string;
  agentName: string;
  label: string;
  taskPreview: string;
  ownerSessionId: string;
  ownerScopeKey: ScopeKey;
  ownerAdapterId: string;
  requestedBy: string;
  status: Status;
  progress?: string;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  turnsUsed: number;
  resultPreview?: string;
  error?: string;
  deliverablesCount: number;
  toolLog: SubAgentRunResult['toolLog'];
}

type Dependencies = {
  findAgent(id: string): SubAgentConfig | undefined;
  run(agent: SubAgentConfig, task: string, event: UnifiedMessageEvent, background: BackgroundRun, onStart: () => void): Promise<SubAgentRunResult>;
};

const isActive = (record: BackgroundTaskRecord) => record.status === 'queued' || record.status === 'running';
const oneLine = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim();
const clip = (value: string, max: number) => [...value].slice(0, max).join('');
const inRange = (input: unknown, min: number, max: number, fallback: number): number => {
  const value = Number(input);
  return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value))) : fallback;
};
const safeTool = (tool: string) => !isRecursiveTool(tool) && !isPrivilegedTool(tool) && !COMMANDS.has(tool);

function canInvoke(info: ToolInfo, event: UnifiedMessageEvent, admin: boolean): boolean {
  const scope = info.policy?.scope ?? info.spec.scope ?? 'all';
  const requiresAdmin = info.policy?.adminOnly ?? info.spec.adminOnly;
  return info.policy?.enabled !== false && (scope === 'all' || scope === event.chatType) && (!requiresAdmin || admin);
}

function asRecord(value: unknown): value is BackgroundTaskRecord {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return ['jobId', 'agentId', 'agentName', 'label', 'taskPreview', 'ownerSessionId', 'ownerScopeKey', 'ownerAdapterId', 'requestedBy'].every((key) => typeof row[key] === 'string')
    && ['ownerAccountId', 'ownerBotUid'].every(key => row[key] === undefined || (typeof row[key] === 'string' && row[key].length > 0 && row[key].trim() === row[key]))
    && (!row.ownerAccountId || !row.ownerBotUid || row.ownerAccountId === row.ownerBotUid)
    && SAFE_SCOPE_KEY_RE.test(String(row.ownerScopeKey)) && STATUSES.some((status) => status === row.status)
    && typeof row.startedAt === 'number' && Number.isFinite(row.startedAt) && Array.isArray(row.toolLog);
}

function identity(ctx: Context, event?: UnifiedMessageEvent) {
  const sessionId = event?.sessionId?.trim();
  const adapterId = event?.platform?.trim();
  const senderId = event?.senderId?.trim();
  if (!event || !sessionId || !adapterId || !senderId || senderId === 'unknown') return undefined;
  // WebChat ingress uses its stored user-message ID even though it marks events synthetic.
  if (event.synthetic && (adapterId !== 'webchat' || !event.messageId)) return undefined;
  if (event.chatType !== 'group' && event.chatType !== 'private') return undefined;
  try {
    const scopeKey = ctx.platform.scopeKeyForSession(adapterId, sessionId);
    const actor = scopeKeyOf(event);
    if (actor !== scopeKey && !(event.chatType === 'group' && actor === `${scopeKey}:${senderId}`)) return undefined;
    if (!SAFE_SCOPE_KEY_RE.test(scopeKey) || scopeKey.split(':')[1] !== event.chatType || scopeKey.endsWith(':unknown')) return undefined;
    const adapter = ctx.platform.listAdapters().find(a => a.id === adapterId && a.network === scopeKey.split(':')[0]);
    if (!adapter) return;
    if (/^(?:onebot|telegram)(?:-|$)/.test(adapterId)) {
      if (event.chatType === 'private' && scopeKey !== `${adapter.network}:private:${senderId}`) return;
      if (event.chatType === 'group' && event.groupId && scopeKey !== `${adapter.network}:group:${event.groupId}`) return;
    }
    const gate = ctx.bail('platform/delivery-gate', adapterId);
    const accountId = gate ? gate.accountId : adapter.selfId;
    if (gate?.signal.aborted || (gate && !accountId) || accountId === 'unknown' || (adapter.selfId && adapter.selfId !== accountId)
      || (event.botUid !== undefined && event.botUid !== accountId)
      || (accountId !== undefined && (!accountId.trim() || accountId.trim() !== accountId))) return;
    return { sessionId, adapterId, senderId, scopeKey, accountId, gate, registration: adapter.capabilities };
  } catch { return undefined; }
}

type Owner = NonNullable<ReturnType<typeof identity>>;

/** 只有可核对的本人私聊允许提供跨平台状态。注册账号不能代替事件来源。 */
function reportBotUid(owner: Owner, event: UnifiedMessageEvent): string | undefined {
  const { adapterId, accountId, senderId, scopeKey, sessionId } = owner;
  if (!accountId || accountId !== event.botUid || senderId === accountId || !/^[1-9]\d{0,19}$/.test(accountId)
    || !/^[1-9]\d{0,19}$/.test(senderId) || event.chatType !== 'private' || event.threadId !== undefined
    || event.synthetic || event.forwarded || event.forwardIds?.length || event.replyToId || event.quoted || !event.messageId) return;
  if (adapterId === 'telegram' && sessionId === scopeKey && scopeKey === `telegram:private:${senderId}`
    && /^[1-9]\d{0,19}$/.test(event.messageId)) return accountId;
  const raw = event.raw as Record<string, unknown> | undefined;
  const sender = raw?.sender as Record<string, unknown> | undefined;
  if (adapterId === 'onebot' && owner.gate?.ready && scopeKey === `qq:private:${senderId}` && sessionId === `private:${senderId}`
    && /^-?[1-9]\d{0,19}$/.test(event.messageId) && event.segments?.length && raw?.post_type === 'message'
    && raw.message_type === 'private' && raw.sub_type === 'friend' && raw.group_id === undefined
    && String(raw.self_id) === accountId && String(raw.user_id) === senderId && String(raw.message_id) === event.messageId
    && (sender?.user_id === undefined || String(sender.user_id) === senderId)) return accountId;
}

function finish(record: BackgroundTaskRecord, status: Exclude<Status, 'queued' | 'running'>) {
  record.status = status;
  record.finishedAt = Date.now();
  record.durationMs = Math.max(0, record.finishedAt - record.startedAt);
  delete record.progress;
}

export function setupBackground(ctx: Context, config: Record<string, unknown>, dependencies: Dependencies) {
  const name = 'ext-subagent';
  const enabled = config.enableBackgroundDelegation === true;
  const dynamic = config.enableDynamicAgent === true;
  const jobs = ctx.get('jobs');
  const backgroundTimeoutMs = inRange(config.backgroundTimeoutMs, 15_000, 1_800_000, 180_000);
  const maxBackgroundPerSession = inRange(config.maxBackgroundPerSession, 1, 5, 2);
  const log = pluginLogger(ctx, name);
  const store = createPluginJsonStore<BackgroundTaskRecord[]>(ctx, name, 'background-tasks.json', {
    defaultValue: () => [],
    validate: (value) => Array.isArray(value) && value.every(asRecord),
    ...(typeof config.dataDir === 'string' ? { dataDir: config.dataDir } : {}),
  });
  let records = store.load().sort((a, b) => b.startedAt - a.startedAt).slice(0, MAX_RECORDS);
  let disposed = false;
  const mail = new Map<string, string[]>();
  const results = new Map<string, string>();
  let notify = () => {};
  const save = () => {
    // Keep every active record in memory and prioritize it for crash recovery.
    const active = records.filter(isActive);
    const terminal = records.filter((row) => !isActive(row));
    records = [...active, ...terminal.slice(0, Math.max(0, MAX_RECORDS - active.length))]
      .sort((a, b) => b.startedAt - a.startedAt);
    for (const id of results.keys()) if (!records.some(record => record.jobId === id)) results.delete(id);
    try { store.save(records.slice(0, MAX_RECORDS)); } catch (error) { log.warn('后台任务记录保存失败', error); }
  };
  const interrupted = records.filter(isActive);
  const unconfirmed = records.filter(row => row.delivery === 'pending');
  for (const row of unconfirmed) row.delivery = 'unknown';
  for (const row of interrupted) { finish(row, 'interrupted'); row.delivery = 'skipped'; }
  if (interrupted.length || unconfirmed.length) save();

  const isAdmin = (event: UnifiedMessageEvent) => {
    try { return ctx.get('auth')?.isAdmin(event) === true; } catch { return false; }
  };
  const allowsAgent = (agent: SubAgentConfig | undefined, event: UnifiedMessageEvent) => agent?.enabled === true
    && (!agent.scope || agent.scope === 'all' || agent.scope === event.chatType)
    && (!agent.adminOnly || isAdmin(event));
  const find = (id: string) => records.find((row) => row.jobId === id);
  const activeCount = () => records.filter(isActive).length;
  const cancel = (row: BackgroundTaskRecord, reason = 'user_cancelled') => jobs?.cancel(row.jobId, reason) === true;
  const liveRecord = (row: BackgroundTaskRecord) => {
    const progress = isActive(row) ? jobs?.get(row.jobId)?.progress ?? row.progress : undefined;
    return { ...row, ...(progress ? { progress } : {}) };
  };

  const steer = (row: BackgroundTaskRecord, message: string) => {
    const queue = mail.get(row.jobId);
    if (!queue || !isActive(row) || disposed || (row.inputCount ?? 0) >= 6) return false;
    queue.push(message);
    row.inputCount = (row.inputCount ?? 0) + 1;
    save();
    return true;
  };
  const registrations = new WeakMap<BackgroundTaskRecord, Owner['registration']>();
  const requireGovernance = Boolean(ctx.get('governance'));
  const requireCognitive = Boolean(ctx.get('cognitive'));
  // 同一个判定供后台唤醒、发送、领取及已授权的只读状态查询使用。不能用原回合快照代替当前绑定。
  const access = (event: UnifiedMessageEvent) => {
    try {
      const owner = identity(ctx, event);
      const governance = ctx.get('governance');
      const store = ctx.get('cognitive')?.personas;
      if (disposed || !owner || (requireGovernance && !governance) || (requireCognitive && !store)
        || (governance && governance.permitsPendingAction?.(event, name) !== true)) return;
      const rule = governance?.getRule(owner.sessionId, event.chatType);
      const tools = ctx.pipeline.listTools();
      const dispatch = tools.find(info => info.name === TOOL);
      const admin = isAdmin(event);
      const snapshot = snapshotToolEvent(event);
      if (!dispatch || !canInvoke(dispatch, event, admin) || rule?.enabled === false || rule?.mode === 'deny'
        || rule?.disabledPlugins?.includes(name) || (snapshot.allowedTools && !snapshot.allowedTools.includes(TOOL))) return;
      let persona = snapshot.personaContext;
      if (store) {
        const current = rule?.personaId ? store.get(rule.personaId) : store.personaForSession(scopeKeyOf(event))
          ?? store.personaForSession(`bot:${owner.scopeKey.split(':')[0]}`) ?? store.getDefault() ?? store.get('kenshio') ?? store.list()[0];
        if (!current || current.toolMode === 'none' || (current.toolMode === 'selected' && !current.selectedTools.includes(TOOL))
          || (persona && (current.id !== persona.personaId || current.memoryMode !== persona.memoryMode))) return;
        persona = { personaId: current.id, memoryMode: current.memoryMode };
      }
      return { owner, rule, tools, admin, persona };
    } catch { return; }
  };
  const ownsRoute = (row: BackgroundTaskRecord, owner: Owner, event: UnifiedMessageEvent) =>
    row.ownerAdapterId === owner.adapterId && row.ownerScopeKey === owner.scopeKey && row.ownerSessionId === owner.sessionId
    && row.ownerThreadId === event.threadId && (row.ownerAccountId ?? row.ownerBotUid) === owner.accountId
    && (!registrations.has(row) || registrations.get(row) === owner.registration);
  const mine = (event: UnifiedMessageEvent) => {
    const grant = access(event);
    if (!grant || grant.owner.gate?.ready === false) return [];
    const { owner, persona } = grant;
    return records.filter(row => ownsRoute(row, owner, event) && row.requestedBy === owner.senderId
      && row.ownerPersona === persona?.personaId && row.ownerMode === persona?.memoryMode
      && (row.dynamic ? dynamic : allowsAgent(dependencies.findAgent(row.agentId), event)));
  };

  if (enabled && jobs) {
    registerOwnedTaskReader(ctx, input => {
      const row = find(input.taskId);
      if (!row || row.ownerBotUid !== input.accountId || row.ownerScopeKey !== input.scopeKey
        || row.requestedBy !== input.senderId || row.ownerAdapterId !== input.adapterId
        || row.ownerSessionId !== (input.adapterId === 'onebot' ? `private:${input.senderId}` : input.scopeKey)
        || !Number.isSafeInteger(row.startedAt) || row.startedAt < 1
        || row.ownerPersona !== input.personaId || row.ownerMode !== 'shared' || row.ownerThreadId !== undefined
        || row.startedAt > input.now || input.now - row.startedAt > 30 * 86_400_000) return;
      const event: UnifiedMessageEvent = { platform: input.adapterId, botUid: input.accountId, chatType: 'private',
        sessionId: row.ownerSessionId, senderId: input.senderId, senderName: '', isAtBot: false, isReplyToBot: false,
        text: '', reply: async () => {} };
      if (mine(event).includes(row)) return { status: row.status, delivery: row.delivery };
    });
    const dispatch: ToolSpec = {
      name: TOOL, resident: false, scope: 'all', triggers: ['后台', '异步', '稍后', 'background'],
      description: '将耗时任务交给后台子代理并立即返回任务编号。完成后自动回推到当前会话。',
      parameters: {
        type: 'object', required: ['task'], properties: {
          task: { type: 'string', minLength: 1, maxLength: 4000 },
          label: { type: 'string', minLength: 1, maxLength: 80 },
          agentId: { type: 'string', description: '已配置且启用的子代理 ID' },
          rolePrompt: { type: 'string', maxLength: 4000 },
          allowedTools: { type: 'array', items: { type: 'string' } },
          maxTurns: { type: 'integer', minimum: 1, maximum: 12 },
        },
      },
      async execute(args: Record<string, unknown>, call: ToolCallContext) {
        const id = await start({ ...args, push: true }, call);
        return `已交给后台执行「${find(id)?.label ?? '子代理'}」（${id}）。完成后尝试回推。可用 /bg-tasks ${id} 领取结果，取消请发送 /bg-cancel ${id}`;
      },
    };
    const start = async (args: Record<string, unknown>, call: ToolCallContext, previous?: BackgroundTaskRecord) => {
        call.signal.throwIfAborted();
        const owner = identity(ctx, call.event);
        if (disposed || !owner || !call.event || owner.gate?.ready === false) throw new Error('缺少可信的原会话身份，无法创建后台任务');
        const task = typeof args.task === 'string' ? args.task.trim() : '';
        if (!task || [...task].length > 4000) throw new Error('task 必须为 1–4000 字');
        const label = args.label === undefined ? clip(oneLine(task), 80) : typeof args.label === 'string' ? oneLine(args.label) : '';
        if (!label || [...label].length > 80 || (typeof args.label === 'string' && /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(args.label))) {
          throw new Error('label 必须为 1–80 字的单行标题');
        }
        if (args.rolePrompt !== undefined && (typeof args.rolePrompt !== 'string' || [...args.rolePrompt].length > 4000)) {
          throw new Error('rolePrompt 必须为不超过 4000 字的字符串');
        }
        const maxTurns = args.maxTurns;
        if (maxTurns !== undefined && (typeof maxTurns !== 'number' || !Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 12)) {
          throw new Error('maxTurns 必须为 1–12 的整数');
        }
        const requested = args.allowedTools;
        if (requested !== undefined && (!Array.isArray(requested) || !requested.every((tool) => typeof tool === 'string' && tool.length > 0))) {
          throw new Error('allowedTools 必须为工具名称数组');
        }
        const snapshot = snapshotToolEvent(call.event);
        const event = snapshot.event;
        const ownerThreadId = event.threadId;
        event.scopeKey = scopeKeyOf(call.event);
        const parentAdmin = isAdmin(event);
        const hadCognitive = Boolean(ctx.get('cognitive'));
        if (hadCognitive && !snapshot.personaContext) throw new Error('缺少原回合的人格上下文');
        if (args.agentId !== undefined && (typeof args.agentId !== 'string' || !args.agentId.trim())) throw new Error('agentId 格式非法');
        const agentId = typeof args.agentId === 'string' ? args.agentId.trim() : undefined;
        const configured = agentId ? dependencies.findAgent(agentId) : undefined;
        if (agentId && (!configured || !allowsAgent(configured, event))) throw new Error('子代理不存在、已停用或当前会话无权使用');
        if (!agentId && !dynamic) throw new Error('请指定可用的 agentId，或启用 enableDynamicAgent');
        if (agentId && args.rolePrompt !== undefined) throw new Error('rolePrompt 仅用于动态子代理');
        const agent: SubAgentConfig = configured ?? {
          id: 'dynamic', name: '动态子代理', description: '后台临时子代理',
          prompt: typeof args.rolePrompt === 'string' && args.rolePrompt.trim() ? args.rolePrompt.trim() : '只完成本次任务，输出可验证的简洁结论。',
          allowedTools: ctx.pipeline.listTools().map((tool) => tool.name), triggers: [], enabled: true,
        };
        const requestedSet = Array.isArray(requested) ? new Set(requested) : undefined;
        const inherited = snapshot.allowedTools ? new Set(snapshot.allowedTools) : undefined;
        if (inherited && !inherited.has(TOOL)) throw new Error('当前人格未允许后台委托');
        const hadGovernance = Boolean(ctx.get('governance'));
        const initialRule = ctx.get('governance')?.getRule(owner.sessionId, event.chatType);
        if (initialRule?.mode === 'deny' || initialRule?.enabled === false || initialRule?.disabledPlugins?.includes(name)) {
          throw new Error('当前会话已禁用后台委托');
        }
        const initialTools = new Set(ctx.pipeline.listTools()
          .filter((info) => safeTool(info.name) && safeTool(info.spec.name) && canInvoke(info, event, false)
            && !initialRule?.disabledPlugins?.includes(info.plugin))
          .map((info) => info.name));
        const selected: SubAgentConfig = {
          ...agent,
          ...(typeof maxTurns === 'number' ? { maxTurns: Math.min(maxTurns, agent.maxTurns ?? maxTurns) } : {}),
          allowedTools: agent.allowedTools.filter((tool) => initialTools.has(tool) && (!requestedSet || requestedSet.has(tool)) && (!inherited || inherited.has(tool))),
        };
        const active = records.filter((row) => isActive(row) && row.ownerScopeKey === owner.scopeKey);
        if (active.length >= maxBackgroundPerSession || activeCount() >= MAX_RECORDS) {
          throw new Error('后台任务额度已满。请等待当前任务结束后再试。');
        }
        const checkAccess = () => {
          const current = agentId ? dependencies.findAgent(agentId) : selected;
          const grant = access(event);
          if (!grant || !current || !allowsAgent(current, event) || grant.admin !== parentAdmin
            || grant.owner.accountId !== owner.accountId || grant.owner.gate !== owner.gate
            || (!owner.accountId && grant.owner.registration !== owner.registration)
            || grant.owner.senderId !== owner.senderId || grant.owner.adapterId !== owner.adapterId
            || grant.owner.scopeKey !== owner.scopeKey || grant.owner.sessionId !== owner.sessionId || event.threadId !== ownerThreadId
            || (hadCognitive && !ctx.get('cognitive')) || (hadGovernance && !ctx.get('governance'))
            || grant.persona?.personaId !== snapshot.personaContext?.personaId || grant.persona?.memoryMode !== snapshot.personaContext?.memoryMode
            || (grant.rule?.wakeMode ?? 'inherit') !== (initialRule?.wakeMode ?? 'inherit')) throw new Error('后台任务的会话授权已失效');
          return { current, tools: grant.tools, disabledPlugins: new Set(grant.rule?.disabledPlugins) };
        };
        const policy: BackgroundRun['policy'] = async (signal) => {
          signal.throwIfAborted();
          checkAccess();
          const decision: Decision = { decidedBy: {} };
          const halted = await ctx.pipeline.runTurnRules({ event, decision, contextSlots: {}, tools: [], history: [] }, signal);
          signal.throwIfAborted();
          if (halted || decision.abort || (decision.personaId && decision.personaId !== snapshot.personaContext?.personaId)) throw new Error('后台任务被当前会话策略拒绝');
          const { current, tools, disabledPlugins } = checkAccess();
          const personas = ctx.get('cognitive')?.personas;
          const persona = snapshot.personaContext ? personas?.get(snapshot.personaContext.personaId) : undefined;
          if ((hadCognitive || personas) && (!snapshot.personaContext || !persona
            || persona.memoryMode !== snapshot.personaContext.memoryMode)) throw new Error('原角色记忆权限已变更');
          const permitted = decision.allowedTools ? new Set(decision.allowedTools) : undefined;
          if (permitted && !permitted.has(TOOL)) throw new Error('后台委托在当前会话已禁用');
          const enabledTools = new Set(tools.filter((tool) => canInvoke(tool, event, false) && !disabledPlugins.has(tool.plugin))
            .map((tool) => tool.name));
          return new Set(selected.allowedTools.filter((tool) => enabledTools.has(tool) && current.allowedTools.includes(tool)
            && (!permitted || permitted.has(tool)) && persona?.toolMode !== 'none'
            && (persona?.toolMode !== 'selected' || persona.selectedTools.includes(tool))));
        };
        checkAccess();
        let row: BackgroundTaskRecord | undefined;
        let output: SubAgentRunResult | undefined;
        const push = args.push === true;
        const inbox: string[] = [];
        const jobId = jobs.start({
          kind: 'subagent', label, owner: owner.sessionId, ownerScopeKey: owner.scopeKey, ownerAdapterId: owner.adapterId,
          ...(event.threadId ? { ownerThreadId: event.threadId } : {}),
          maxDurationMs: Math.min(selected.timeoutMs ?? backgroundTimeoutMs, backgroundTimeoutMs),
          canDeliver() {
            if (!push || !row || row.delivery !== 'pending' || find(row.jobId) !== row) return false;
            try { checkAccess(); return true; } catch { return false; }
          },
          onDelivery(state) {
            if (!row || disposed || row.delivery !== 'pending') return;
            row.delivery = state;
            save();
            notify();
          },
          async run(job) {
            const record: BackgroundTaskRecord = row = {
              jobId: job.id, agentId: agent.id, agentName: agent.name, label, taskPreview: clip(oneLine(task), 240),
              ownerSessionId: owner.sessionId, ownerScopeKey: owner.scopeKey, ownerAdapterId: owner.adapterId,
              ownerAccountId: owner.accountId, ownerBotUid: reportBotUid(owner, event),
              requestedBy: owner.senderId, status: 'queued', startedAt: Date.now(), turnsUsed: 0, deliverablesCount: 0, toolLog: [],
              ownerThreadId: event.threadId, ownerPersona: snapshot.personaContext?.personaId, ownerMode: snapshot.personaContext?.memoryMode,
              dynamic: !configured, parentJobId: previous?.jobId, delivery: push ? 'pending' : 'collect',
            };
            if (!owner.accountId) registrations.set(record, owner.registration);
            mail.set(job.id, inbox);
            records.unshift(record);
            job.progress('等待执行');
            save();
            output = await dependencies.run(selected, task, event, {
              job, policy,
              takeInput(closing) {
                const queued = inbox.splice(0);
                if (closing) mail.delete(job.id);
                return queued;
              },
              onTurn(turn) {
                if (job.signal.aborted) return;
                record.turnsUsed = turn;
                save();
                job.progress(`第 ${turn} 轮推理完成`);
                job.append(`第 ${turn} 轮推理完成\n`);
              },
              onTool(entry) {
                if (job.signal.aborted) return;
                if (record.toolLog.length < 40) record.toolLog.push({ ...entry, output: entry.ok ? clip(entry.output, 200) : '工具调用未完成' });
                save();
                const line = `工具 ${clip(oneLine(entry.name), 80)} ${entry.ok ? '已完成' : '未完成'}`;
                job.progress(line);
                job.append(`${line}\n`);
              },
            }, () => {
              record.status = 'running';
              job.progress('正在执行');
              save();
            });
            job.signal.throwIfAborted();
            await policy(job.signal);
            return output;
          },
          deliver(result) {
            if (!row) return undefined;
            const status = disposed || result.termination === 'shutdown' ? 'interrupted'
              : result.termination === 'cancelled' ? 'cancelled'
              : result.status === 'completed' && output ? 'completed' : 'failed';
            finish(row, status);
            mail.delete(row.jobId);
            if (status === 'cancelled' || status === 'interrupted') row.delivery = 'skipped';
            if (status === 'completed' && output) {
              row.resultPreview = clip(oneLine(output.text), 500);
              results.set(row.jobId, clip(output.text, 6000));
              row.deliverablesCount = (output.images?.length ?? 0) + (output.files?.length ?? 0);
            }
            if (status === 'failed') row.error = result.termination === 'timeout' ? '任务超时' : '后台任务执行失败';
            save();
            notify();
            if (!push || status === 'cancelled' || status === 'interrupted') return undefined;
            try { checkAccess(); } catch { return undefined; }
            if (status === 'completed' && output) {
              return { text: `【后台任务完成】${label}\n${clip(output.text, 2400)}`, images: output.images, files: output.files };
            }
            return { text: `【后台任务${result.termination === 'timeout' ? '超时' : '失败'}】${label}` };
          },
        });
        return jobId;
    };
    ctx.pipeline.registerTool(dispatch);
    notify = registerCollaboration(ctx, {
      start, steer, stop: row => cancel(row), limit: maxBackgroundPerSession,
      mine,
      available(event) {
        const templates = ctx.pipeline.listTools().filter(t => t.plugin === name && t.name.startsWith('delegate_') && canInvoke(t, event, isAdmin(event)))
          .map(t => t.name.slice('delegate_'.length)).filter(id => allowsAgent(dependencies.findAgent(id), event));
        return dynamic ? [...templates, '(省略 agentId 使用临时代理)'] : templates;
      },
      describe(row) { return { progress: liveRecord(row).progress, result: results.get(row.jobId) ?? row.resultPreview }; },
    });

    ctx.pipeline.registerTool({
      name: 'bg_tasks_list', slashCommand: 'bg-tasks', resident: false,
      description: '查看本会话本人的后台任务，指定任务编号领取已有文本结果',
      parameters: { type: 'object', properties: { jobId: { type: 'string' } } },
      async execute(args, { event }) {
        if (!event || !identity(ctx, event)) return '缺少可信的会话身份。';
        const scoped = mine(event);
        const id = typeof args.jobId === 'string' ? args.jobId.trim() : typeof args._raw === 'string' ? args._raw.trim() : '';
        if (id) {
          const row = scoped.find(item => item.jobId === id);
          if (!row) return '任务不存在或无权领取。';
          const result = results.get(id) ?? row.resultPreview;
          return `${id} [${row.status} / ${row.delivery ?? 'unknown'}] ${row.label}${result ? `\n${result}` : ''}`;
        }
        const items = [...scoped.filter(isActive), ...scoped.filter((row) => !isActive(row)).slice(0, 5)];
        return items.map(row => `${row.jobId} [${row.status} / ${row.delivery ?? 'unknown'}] ${row.label}`).join('\n') || '本会话没有后台任务。';
      },
    });
    ctx.pipeline.registerTool({
      name: 'bg_task_cancel', slashCommand: 'bg-cancel', resident: false,
      description: '取消本会话中的后台任务',
      parameters: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] },
      async execute(args, { event }) {
        const owner = identity(ctx, event);
        const id = typeof args.jobId === 'string' ? args.jobId.trim() : typeof args._raw === 'string' ? args._raw.trim() : '';
        const row = find(id);
        if (!owner || !event || !row || !ownsRoute(row, owner, event) || (!isAdmin(event) && !mine(event).includes(row))) {
          return '任务不存在或无权取消。';
        }
        if (!isActive(row)) return row.delivery === 'pending' && cancel(row) ? '已停止后续回推，已发出的内容无法撤回。' : '任务已结束。';
        return cancel(row) ? `已取消 ${row.jobId}。` : '任务已结束。';
      },
    });
  }

  ctx.effect(() => () => {
    disposed = true;
    for (const row of records.filter(row => isActive(row) || row.delivery === 'pending')) cancel(row, 'plugin_unloaded');
    mail.clear(); results.clear(); notify();
  });
  ctx.webui.registerRoute(name, 'POST', '/background/:jobId/input', (req, res) => {
    const row = find(String(req.params?.jobId ?? ''));
    if (!row) return sendRouteError(res, 404, '后台任务不存在');
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!message || message.length > 1600) return sendRouteError(res, 400, '补充要求须为 1–1600 字');
    if (!steer(row, message)) return sendRouteError(res, 409, '任务正在收尾或输入已达上限，请在原会话续问');
    return { ok: true };
  });
  ctx.webui.registerRoute(name, 'GET', '/background', (req, res) => {
    const { status, limit: rawLimit } = req.query ?? {};
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RECORDS) return sendRouteError(res, 400, 'limit 必须为 1–100 的整数');
    if (status !== undefined && !STATUSES.some((value) => value === status)) return sendRouteError(res, 400, '无效的后台任务状态');
    const items = records.filter((row) => status === undefined || row.status === status).slice(0, limit).map(liveRecord);
    return { ok: true, items, activeCount: activeCount(), enabled, jobsAvailable: Boolean(jobs) };
  });
  ctx.webui.registerRoute(name, 'POST', '/background/:jobId/cancel', (req, res) => {
    const row = find(String(req.params?.jobId ?? ''));
    if (!row) return sendRouteError(res, 404, '后台任务不存在');
    if (!isActive(row) || !cancel(row)) return sendRouteError(res, 409, '后台任务已结束或无法取消');
    return { ok: true, jobId: row.jobId, status: 'cancelled' };
  });
  return () => ({ enableBackgroundDelegation: enabled, backgroundTimeoutMs, maxBackgroundPerSession, jobsAvailable: Boolean(jobs), activeBackgroundCount: activeCount() });
}
