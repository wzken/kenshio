import { definePlugin } from '#kenshio/sdk';
import fs from 'node:fs';
import path from 'node:path';
import {
  Context,
  writeJsonAtomic,
  type PluginConfigSchema,
  type ToolInfo,
  type ToolPolicy,
  type WebuiResponse,
} from '#kenshio/sdk';

export const { name, inject, apply, packageId } = definePlugin('ext-command-mgr', { required: ['pipeline', 'webui'] }, setup);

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

function policyObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const POLICY_KEYS = new Set(['enabled', 'scope', 'adminOnly', 'resident', 'slashAlias', 'triggers', 'timeoutMs']);

function sanitizePolicy(raw: Record<string, unknown>, persisted = false): ToolPolicy {
  const out: ToolPolicy = {};
  for (const key of ['enabled', 'adminOnly', 'resident'] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') throw new PolicyValidationError(`${key} 必须是布尔值`);
    out[key] = value;
  }
  if (raw.slashAlias !== undefined) {
    if (typeof raw.slashAlias !== 'string') throw new PolicyValidationError('slashAlias 必须是字符串');
    const alias = raw.slashAlias.trim().replace(/^\/+/, '');
    if (alias.length > 64) throw new PolicyValidationError('slashAlias 过长（上限 64 字符）');
    if (alias) out.slashAlias = alias;
  }
  if (raw.scope !== undefined) {
    if (raw.scope !== 'all' && raw.scope !== 'group' && raw.scope !== 'private') {
      throw new PolicyValidationError('scope 必须是 all / group / private');
    }
    out.scope = raw.scope;
  }
  if (raw.triggers !== undefined) {
    if (!Array.isArray(raw.triggers) || raw.triggers.some((item) => typeof item !== 'string')) {
      throw new PolicyValidationError('triggers 必须是字符串数组');
    }
    out.triggers = raw.triggers.map((item: string) => item.trim()).filter(Boolean).slice(0, 32).map((item) => item.slice(0, 64));
  }
  if (raw.timeoutMs !== undefined && (persisted || (raw.timeoutMs !== '' && raw.timeoutMs != null))) {
    const ms = typeof raw.timeoutMs === 'number' ? raw.timeoutMs : !persisted && typeof raw.timeoutMs === 'string' ? Number(raw.timeoutMs) : NaN;
    if (!Number.isInteger(ms) || ms < MIN_TIMEOUT_MS || ms > MAX_TIMEOUT_MS) {
      throw new PolicyValidationError(`timeoutMs 必须是 ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS} 的整数`);
    }
    out.timeoutMs = ms;
  }
  if (persisted && Object.keys(raw).some((key) => !POLICY_KEYS.has(key))) throw new PolicyValidationError('未知策略字段');
  return out;
}

function setup(ctx: Context, config: Record<string, unknown> = {}) {
  const storeDir = typeof config.__dataDir === 'string'
    ? path.join(config.__dataDir, 'plugin-data', name)
    : ctx.get('storage')?.pluginDataDir(name) ?? path.resolve('data', 'plugin-data', name);
  const storePath = path.join(storeDir, 'policies.json');

  const knownSource = ctx.pipeline.setToolPolicySourceAvailable(name, false) !== undefined;
  const loadPolicies = (initialize = false): Record<string, ToolPolicy> => {
    try {
      let text: string;
      try {
        text = fs.readFileSync(storePath, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && initialize) {
          writeJsonAtomic(storePath, {});
          return Object.create(null) as Record<string, ToolPolicy>;
        }
        throw error;
      }
      const parsed: unknown = JSON.parse(text);
      if (!policyObject(parsed)) throw new TypeError('Expected policy records');
      const policies = Object.create(null) as Record<string, ToolPolicy>;
      for (const [toolName, policy] of Object.entries(parsed)) {
        if (!toolName.trim() || toolName.trim() !== toolName || !policyObject(policy)) throw new TypeError('Invalid policy entry');
        policies[toolName] = sanitizePolicy(policy, true);
      }
      return policies;
    } catch (error) {
      ctx.pipeline.setToolPolicySourceAvailable(name, false);
      throw new Error('Cannot load tool policies.json', { cause: error });
    }
  };
  const savePolicies = (policies: Record<string, ToolPolicy>) => writeJsonAtomic(storePath, policies);

  const appliedKeys = new Set<string>();
  const publish = (policies: Record<string, ToolPolicy>) => {
    for (const key of appliedKeys) {
      if (!Object.hasOwn(policies, key)) ctx.pipeline.setToolPolicy(key, null);
    }
    appliedKeys.clear();
    for (const [toolName, policy] of Object.entries(policies)) {
      ctx.pipeline.setToolPolicy(toolName, policy);
      appliedKeys.add(toolName);
    }
    ctx.pipeline.setToolPolicySourceAvailable(name, true);
  };

  publish(loadPolicies(!knownSource));
  ctx.on('plugin/reloaded', () => {
    try { publish(loadPolicies()); }
    catch (error) { console.error('[ext-command-mgr] Tool policies are unavailable', error); }
  });
  ctx.effect(() => () => {
    // The manager suspends this source before disposing it for replacement.
    for (const key of appliedKeys) ctx.pipeline.setToolPolicy(key, null);
    appliedKeys.clear();
    toolStats.clear();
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

  // 完成通知覆盖拒绝、超时及异常，不依赖前置/后置之间推测调用身份。
  const toolStats = new Map<string, MutableToolStat>();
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

  ctx.on('tools/settled', (completion) => {
    const stat = statOf(completion.toolName);
    stat.calls += 1;
    stat.lastUsedAt = completion.finishedAt;
    stat.totalMs += completion.durationMs;
    if (completion.outcome !== 'success') stat.errors += 1;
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
          ...(policies[toolName] ?? owner.policy ?? {}),
        };
        for (const [key, value] of Object.entries(b.patch as Record<string, unknown>)) {
          if (value === null) delete merged[key];
          else merged[key] = value;
        }
        next = sanitizePolicy(merged);
      } else {
        const raw = b.policy && typeof b.policy === 'object' && !Array.isArray(b.policy)
          ? (b.policy as Record<string, unknown>)
          : b;
        next = sanitizePolicy(raw);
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

      if (Object.keys(next).length === 0) delete policies[toolName];
      else policies[toolName] = next;
      savePolicies(policies);
      publish(policies);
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
    publish(policies);
    return { ok: true, toolName, tools: buildToolsView() };
  });

  ctx.webui.registerRoute(name, 'POST', '/reset-plugin/:pluginName', (req, res) => {
    const pluginName = safeDecode(String(req.params?.pluginName ?? '')).trim();
    if (!pluginName) return sendRouteError(res, 400, 'pluginName 不能为空');
    const targets = ctx.pipeline.listTools().filter((tool) => tool.plugin === pluginName).map((tool) => tool.name);
    if (targets.length === 0) return sendRouteError(res, 404, `未找到来源插件：${pluginName}`);
    const policies = loadPolicies();
    for (const toolName of targets) delete policies[toolName];
    savePolicies(policies);
    publish(policies);
    return { ok: true, pluginName, reset: targets, tools: buildToolsView() };
  });
}

export { sanitizePolicy };
