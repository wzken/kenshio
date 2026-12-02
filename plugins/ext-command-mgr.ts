import fs from 'node:fs';
import path from 'node:path';
import {
  Context,
  writeJsonAtomic,
  type PluginConfigSchema,
  type ReplyContent,
  type ToolExecution,
  type ToolInfo,
  type ToolPolicy,
  type WebuiResponse,
} from '../src/contracts.ts';

export const name = 'ext-command-mgr';
export const inject = { required: ['pipeline', 'webui'] };

export const schema: PluginConfigSchema = {
  title: '指令与工具治理中心',
  fields: {
    hideDisabledInHelp: {
      type: 'boolean', label: '/commands 隐藏已禁用指令', default: true,
      help: '开启后 /commands 自动隐藏被禁用或当前无权执行的指令',
    },
  },
};

const safeDecode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

const MAX_STATS_ENTRIES = 300;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 120_000;

export interface ToolStat {
  calls: number;
  errors: number;
  avgMs: number;
  lastUsedAt: number | null;
}

interface MutableToolStat {
  calls: number;
  errors: number;
  totalMs: number;
  lastUsedAt: number | null;
}

class PolicyValidationError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'PolicyValidationError';
  }
}

const emptyStat = (): ToolStat => ({ calls: 0, errors: 0, avgMs: 0, lastUsedAt: null });

function sendRouteError(res: WebuiResponse | undefined, status: number, error: string): unknown {
  if (res?.writeHead) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end?.(JSON.stringify({ ok: false, error }));
    return undefined;
  }
  return { ok: false, status, error };
}

/**
 * 严格模式供 HTTP 写入使用：非法字段抛 400，不再静默丢弃。
 * 非严格模式只用于加载历史 policies.json（坏字段忽略，避免旧文件让插件起不来）。
 */
const sanitizePolicy = (raw: Record<string, unknown>, strict = false): ToolPolicy => {
  const out: ToolPolicy = {};
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') {
      if (strict) throw new PolicyValidationError('enabled 必须是布尔值');
    } else out.enabled = raw.enabled;
  }
  if (raw.slashAlias !== undefined) {
    if (typeof raw.slashAlias !== 'string') {
      if (strict) throw new PolicyValidationError('slashAlias 必须是字符串');
    } else {
      const alias = raw.slashAlias.trim().replace(/^\/+/, '');
      if (alias.length > 64) {
        if (strict) throw new PolicyValidationError('slashAlias 过长（上限 64 字符）');
      } else if (alias) out.slashAlias = alias;
    }
  }
  if (raw.scope !== undefined) {
    if (raw.scope === 'all' || raw.scope === 'group' || raw.scope === 'private') out.scope = raw.scope;
    else if (strict) throw new PolicyValidationError('scope 必须是 all / group / private');
  }
  if (raw.adminOnly !== undefined) {
    if (typeof raw.adminOnly !== 'boolean') {
      if (strict) throw new PolicyValidationError('adminOnly 必须是布尔值');
    } else out.adminOnly = raw.adminOnly;
  }
  if (raw.resident !== undefined) {
    if (typeof raw.resident !== 'boolean') {
      if (strict) throw new PolicyValidationError('resident 必须是布尔值');
    } else out.resident = raw.resident;
  }
  if (raw.triggers !== undefined) {
    if (!Array.isArray(raw.triggers)) {
      if (strict) throw new PolicyValidationError('triggers 必须是字符串数组');
    } else {
      out.triggers = raw.triggers
        .map((item) => String(item).trim())
        .filter(Boolean)
        .slice(0, 32)
        .map((item) => item.slice(0, 64));
    }
  }
  if (raw.timeoutMs !== undefined && raw.timeoutMs !== '' && raw.timeoutMs != null) {
    const ms = Number(raw.timeoutMs);
    if (!Number.isInteger(ms) || ms < MIN_TIMEOUT_MS || ms > MAX_TIMEOUT_MS) {
      if (strict) throw new PolicyValidationError(`timeoutMs 必须是 ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS} 的整数`);
    } else out.timeoutMs = ms;
  }
  return out;
};

function resultLooksLikeError(result: string | ReplyContent): boolean {
  const text = typeof result === 'string' ? result : String(result?.text ?? '');
  return /^(?:错误|失败|执行失败|工具执行失败|搜索失败|抓取失败|研究失败|超时|已取消|权限不足)|^Error\s*[:：]/i.test(text.trim());
}

export function apply(ctx: Context, config: Record<string, unknown> = {}) {
  const storeDir = typeof config.__dataDir === 'string'
    ? path.join(config.__dataDir, 'plugin-data', name)
    : ctx.get('storage')?.pluginDataDir(name) ?? path.resolve('data', 'plugin-data', name);
  const storePath = path.join(storeDir, 'policies.json');

  const loadPolicies = (): Record<string, ToolPolicy> => {
    try {
      if (!fs.existsSync(storePath)) return {};
      const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, ToolPolicy>;
      }
    } catch {
      // 坏文件按空策略处理，UI 会展示“未覆盖”
    }
    return {};
  };
  const savePolicies = (policies: Record<string, ToolPolicy>) => writeJsonAtomic(storePath, policies);

  // 记录当前真正写进 registry 的策略键；重载时先清理“文件里已没有”的旧键。
  const appliedKeys = new Set<string>();
  const applyAll = () => {
    const loaded = loadPolicies();
    for (const toolName of [...appliedKeys]) {
      if (!(toolName in loaded)) {
        try { ctx.pipeline.setToolPolicy(toolName, null); } catch { /* registry 已卸载 */ }
        appliedKeys.delete(toolName);
      }
    }
    for (const [toolName, policy] of Object.entries(loaded)) {
      const sanitized = sanitizePolicy((policy ?? {}) as Record<string, unknown>, false);
      ctx.pipeline.setToolPolicy(toolName, sanitized);
      appliedKeys.add(toolName);
    }
  };

  applyAll();
  ctx.on('plugin/reloaded', () => applyAll());
  ctx.effect(() => () => {
    for (const toolName of [...appliedKeys]) {
      try { ctx.pipeline.setToolPolicy(toolName, null); } catch { /* 插件已卸载 */ }
    }
    appliedKeys.clear();
    toolStats.clear();
    for (const pending of allPending) {
      clearTimeout(pending.timer);
      if (pending.signal && pending.onAbort) pending.signal.removeEventListener('abort', pending.onAbort);
    }
    allPending.clear();
  });

  const effectiveOf = (t: ToolInfo, persisted?: ToolPolicy) => {
    const pol = t.policy ?? persisted;
    return {
      enabled: pol?.enabled !== false,
      slashCommand: (pol?.slashAlias?.trim() || t.spec.slashCommand?.trim() || '').replace(/^\/+/, ''),
      triggers: pol?.triggers ?? t.spec.triggers ?? [],
      scope: pol?.scope ?? t.spec.scope ?? 'all',
      adminOnly: pol?.adminOnly ?? Boolean(t.spec.adminOnly),
      resident: pol?.resident ?? Boolean(t.spec.resident),
      timeoutMs: pol?.timeoutMs ?? t.spec.timeoutMs ?? 15_000,
    };
  };

  // 轻量有界统计：pre 记 calls/lastUsedAt，post 记耗时与结果形态。
  const toolStats = new Map<string, MutableToolStat>();
  interface PendingCall {
    stat: MutableToolStat;
    startedAt: number;
    timer: NodeJS.Timeout;
    signal?: AbortSignal;
    onAbort?: () => void;
    settled: boolean;
  }
  const allPending = new Set<PendingCall>();
  const pendingByArgs = new WeakMap<object, PendingCall>();
  const pendingByEvent = new WeakMap<object, Map<string, PendingCall>>();
  const pendingFallback = new Map<string, PendingCall[]>();

  const putPending = (exec: ToolExecution, pending: PendingCall): void => {
    allPending.add(pending);
    const args = exec.args;
    if (args && typeof args === 'object') {
      pendingByArgs.set(args, pending);
      return;
    }
    if (exec.event) {
      const byTool = pendingByEvent.get(exec.event) ?? new Map<string, PendingCall>();
      byTool.set(exec.toolName, pending);
      pendingByEvent.set(exec.event, byTool);
      return;
    }
    const queue = pendingFallback.get(exec.toolName) ?? [];
    queue.push(pending);
    if (queue.length > 200) queue.shift();
    pendingFallback.set(exec.toolName, queue);
  };
  const takePending = (exec: ToolExecution): PendingCall | undefined => {
    const args = exec.args;
    if (args && typeof args === 'object') {
      const found = pendingByArgs.get(args);
      pendingByArgs.delete(args);
      return found;
    }
    if (exec.event) {
      const byTool = pendingByEvent.get(exec.event);
      const found = byTool?.get(exec.toolName);
      byTool?.delete(exec.toolName);
      return found;
    }
    const queue = pendingFallback.get(exec.toolName);
    return queue?.shift();
  };
  const finishPending = (pending: PendingCall, failed: boolean): void => {
    if (pending.settled) return;
    pending.settled = true;
    clearTimeout(pending.timer);
    pending.signal?.removeEventListener('abort', pending.onAbort!);
    allPending.delete(pending);
    pending.stat.totalMs += Math.max(0, Date.now() - pending.startedAt);
    if (failed) pending.stat.errors += 1;
  };
  const statOf = (toolName: string): MutableToolStat => {
    const found = toolStats.get(toolName);
    if (found) return found;
    if (toolStats.size >= MAX_STATS_ENTRIES) {
      const oldest = toolStats.keys().next().value;
      if (oldest !== undefined) toolStats.delete(oldest);
    }
    const fresh: MutableToolStat = { calls: 0, errors: 0, totalMs: 0, lastUsedAt: null };
    toolStats.set(toolName, fresh);
    return fresh;
  };

  ctx.on('tools/pre-execute', (exec: ToolExecution) => {
    const stat = statOf(exec.toolName);
    stat.calls += 1;
    stat.lastUsedAt = Date.now();
    const configured = ctx.pipeline.listTools().find((tool) => tool.name === exec.toolName)?.spec.timeoutMs;
    const effectiveTimeout = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Number(configured) || 15_000));
    const pending: PendingCall = {
      stat,
      startedAt: stat.lastUsedAt,
      settled: false,
      // 拒绝/异常/超时不会触发 post-execute；到点仍未见后置钩子，按失败并统一清理。
      timer: setTimeout(() => finishPending(pending, true), effectiveTimeout + 1_500),
      ...(exec.signal ? { signal: exec.signal } : {}),
    };
    pending.onAbort = () => finishPending(pending, true);
    pending.timer.unref?.();
    exec.signal?.addEventListener('abort', pending.onAbort!, { once: true });
    if (exec.signal?.aborted) finishPending(pending, true);
    else putPending(exec, pending);
    return undefined;
  });
  ctx.on('tools/post-execute', (exec: ToolExecution, result: string | ReplyContent) => {
    const pending = takePending(exec);
    if (pending) finishPending(pending, resultLooksLikeError(result));
    return undefined;
  });

  const statsOf = (toolName: string): ToolStat => {
    const stat = toolStats.get(toolName);
    if (!stat) return emptyStat();
    return {
      calls: stat.calls,
      errors: stat.errors,
      avgMs: stat.calls > 0 ? Math.round((stat.totalMs / stat.calls) * 10) / 10 : 0,
      lastUsedAt: stat.lastUsedAt,
    };
  };

  const buildToolsView = () => {
    const persisted = loadPolicies();
    const list = ctx.pipeline.listTools();
    const aliasOwners = new Map<string, ToolInfo[]>();
    for (const t of list) {
      const eff = effectiveOf(t, persisted[t.name]);
      if (!eff.enabled || !eff.slashCommand) continue;
      const owners = aliasOwners.get(eff.slashCommand) ?? [];
      owners.push(t);
      aliasOwners.set(eff.slashCommand, owners);
    }
    return list.map((t) => {
      const eff = effectiveOf(t, persisted[t.name]);
      const owners = eff.enabled && eff.slashCommand ? aliasOwners.get(eff.slashCommand) ?? [] : [];
      const conflictOwner = owners.find((item) => item.name !== t.name) ?? null;
      const hasConflict = Boolean(t.conflictAlias || conflictOwner);
      return {
        name: t.name, plugin: t.plugin,
        spec: {
          description: t.spec.description, slashCommand: t.spec.slashCommand ?? '',
          triggers: t.spec.triggers ?? [], scope: t.spec.scope ?? 'all',
          adminOnly: Boolean(t.spec.adminOnly), resident: Boolean(t.spec.resident),
          timeoutMs: t.spec.timeoutMs ?? 15_000,
          parameters: t.spec.parameters ?? { type: 'object', properties: {} },
        },
        policy: persisted[t.name] ?? t.policy ?? null, effective: eff,
        stats: statsOf(t.name),
        conflictAlias: t.conflictAlias ?? null,
        conflictOwner: conflictOwner ? { name: conflictOwner.name, plugin: conflictOwner.plugin } : null,
        hasConflict,
      };
    });
  };

  ctx.pipeline.registerTool({
    name: 'command_help', slashCommand: 'commands', scope: 'all', adminOnly: false,
    description: '按当前会话与权限动态列出可用斜杠指令（/commands，0-Token；/help 是分组能力目录）',
    parameters: { type: 'object', properties: {} },
    async execute(_args, { event }) {
      const hideDisabled = config.hideDisabledInHelp !== false;
      const chatType = event?.chatType;
      const isAdmin = event ? Boolean(ctx.get('auth')?.isAdmin(event)) : false;
      const persisted = loadPolicies();
      const lines: string[] = [];
      for (const t of ctx.pipeline.listTools()) {
        const eff = effectiveOf(t, persisted[t.name]);
        if (!eff.slashCommand) continue;
        if (chatType && eff.scope !== 'all' && eff.scope !== chatType) continue;
        if (eff.adminOnly && !isAdmin) continue;
        if (!eff.enabled && hideDisabled) continue;
        const cmd = t.conflictAlias ? `/${t.conflictAlias} (/${eff.slashCommand})` : `/${eff.slashCommand}`;
        const tags = `${eff.adminOnly ? ' [管理员]' : ''}${!eff.enabled ? ' [已禁用]' : ''}`;
        lines.push(`- ${cmd}${tags}：${t.spec.description}`);
      }
      if (lines.length === 0) return '当前会话暂无可用指令。';
      const scene = chatType === 'group' ? '群聊' : chatType === 'private' ? '私聊' : '通用';
      return `可用指令（${scene}${isAdmin ? ' · 管理员' : ''}）：\n${lines.join('\n')}`;
    },
  });

  ctx.webui.registerRoute(name, 'GET', '/tools', () => ({ tools: buildToolsView() }));

  ctx.webui.registerRoute(name, 'POST', '/policy', (req, res) => {
    const b = req.body ?? {};
    const toolName = String(b.toolName ?? b.name ?? '').trim();
    if (!toolName) return sendRouteError(res, 400, 'toolName 不能为空');
    const tools = ctx.pipeline.listTools();
    const owner = tools.find((tool) => tool.name === toolName);
    if (!owner) return sendRouteError(res, 400, `未知工具：${toolName}`);

    const policies = loadPolicies();
    try {
      let next: ToolPolicy;
      if (b.patch && typeof b.patch === 'object' && !Array.isArray(b.patch)) {
        // 局部 patch：只合并本次提交的键，null 表示删除该覆盖字段。
        const merged: Record<string, unknown> = {
          ...sanitizePolicy((policies[toolName] ?? owner.policy ?? {}) as Record<string, unknown>, false),
        };
        for (const [key, value] of Object.entries(b.patch as Record<string, unknown>)) {
          if (value === null) delete merged[key];
          else merged[key] = value;
        }
        next = sanitizePolicy(merged, true);
      } else {
        const raw = b.policy && typeof b.policy === 'object' && !Array.isArray(b.policy)
          ? (b.policy as Record<string, unknown>)
          : b;
        next = sanitizePolicy(raw, true);
      }

      if (next.slashAlias && next.enabled !== false && b.confirmConflict !== true) {
        const conflict = tools.find((tool) => {
          if (tool.name === toolName) return false;
          const eff = effectiveOf(tool, policies[tool.name]);
          return eff.enabled && eff.slashCommand === next.slashAlias;
        });
        if (conflict) {
          return sendRouteError(
            res,
            409,
            `斜杠指令 /${next.slashAlias} 已被 ${conflict.name}（${conflict.plugin}）占用；如确认覆盖请显式确认`,
          );
        }
      }

      if (Object.keys(next).length === 0) {
        delete policies[toolName];
        ctx.pipeline.setToolPolicy(toolName, null);
        appliedKeys.delete(toolName);
      } else {
        policies[toolName] = next;
        ctx.pipeline.setToolPolicy(toolName, next);
        appliedKeys.add(toolName);
      }
      savePolicies(policies);
      return { ok: true, toolName, policy: policies[toolName] ?? null, tools: buildToolsView() };
    } catch (error) {
      if (error instanceof PolicyValidationError) return sendRouteError(res, error.status, error.message);
      throw error;
    }
  });

  ctx.webui.registerRoute(name, 'POST', '/reset/:toolName', (req, res) => {
    const toolName = safeDecode(String(req.params?.toolName ?? '')).trim();
    if (!toolName) return sendRouteError(res, 400, 'toolName 不能为空');
    const policies = loadPolicies();
    delete policies[toolName];
    savePolicies(policies);
    ctx.pipeline.setToolPolicy(toolName, null);
    appliedKeys.delete(toolName);
    return { ok: true, toolName, tools: buildToolsView() };
  });

  ctx.webui.registerRoute(name, 'POST', '/reset-plugin/:pluginName', (req, res) => {
    const pluginName = safeDecode(String(req.params?.pluginName ?? '')).trim();
    if (!pluginName) return sendRouteError(res, 400, 'pluginName 不能为空');
    const targets = ctx.pipeline.listTools().filter((tool) => tool.plugin === pluginName).map((tool) => tool.name);
    if (targets.length === 0) return sendRouteError(res, 404, `未找到来源插件：${pluginName}`);
    const policies = loadPolicies();
    for (const toolName of targets) {
      delete policies[toolName];
      ctx.pipeline.setToolPolicy(toolName, null);
      appliedKeys.delete(toolName);
    }
    savePolicies(policies);
    return { ok: true, pluginName, reset: targets, tools: buildToolsView() };
  });
}

export { sanitizePolicy };
