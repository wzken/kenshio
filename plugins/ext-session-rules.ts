import { definePlugin } from '#kenshio/sdk';
import fs from 'node:fs';
import path from 'node:path';
import {
  Context,
  type GovernanceRule,
  type GovernanceService,
  type ModelSlotValue,
  type PluginConfigSchema,
  type TurnRouting,
  type UnifiedMessageEvent,
} from '#kenshio/sdk';

// 安全/限流/唤醒策略由核心 governance 执行；本插件只做规则管理与回合规则覆盖。
export const { name, inject, apply, packageId } = definePlugin('ext-session-rules', {
  required: ['pipeline', 'webui', 'governance'],
  optional: ['storage', 'llm', 'cognitive'],
}, setup);

export const schema: PluginConfigSchema = {
  title: '会话配置映射与权限治理',
  fields: {},
};

export type WakeMode = 'inherit' | 'always' | 'at_only' | 'command_only';
export interface SessionRule extends GovernanceRule {
  modelOverride?: ModelSlotValue;
  personaId?: string;
  disabledPlugins?: string[];
}

const safeDecode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

const MAX_CATALOG_ITEMS = 500;

type CatalogSource = {
  listModelUids?: () => unknown;
  listModels?: () => unknown;
  modelCatalog?: unknown;
};

function asUid(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object') {
    const uid = (value as Record<string, unknown>).uid;
    return typeof uid === 'string' ? uid.trim() : '';
  }
  return '';
}

function normalizeUidList(raw: unknown): string[] {
  const values = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? Object.keys(raw as Record<string, unknown>)
      : [];
  return [...new Set(values.map(asUid).filter((uid) => uid.length > 0 && uid.length <= 512))]
    .sort((a, b) => a.localeCompare(b))
    .slice(0, MAX_CATALOG_ITEMS);
}

/** 可选服务优先；不可用时读同目录 model-catalog.json（只读、不深引内核目录）。 */
function collectModelUids(ctx: Context): string[] {
  const llm = ctx.get('llm') as CatalogSource | undefined;
  if (llm) {
    try {
      if (typeof llm.listModelUids === 'function') {
        const values = normalizeUidList(llm.listModelUids());
        if (values.length > 0) return values;
      }
      if (typeof llm.listModels === 'function') {
        const values = normalizeUidList(llm.listModels());
        if (values.length > 0) return values;
      }
      const fromCatalog = normalizeUidList(llm.modelCatalog);
      if (fromCatalog.length > 0) return fromCatalog;
    } catch {
      // 可选服务异常时继续尝试只读文件；仍失败则返回空数组
    }
  }
  try {
    const storage = ctx.get('storage');
    if (!storage?.dataDir) return [];
    const file = path.join(storage.dataDir, 'model-catalog.json');
    if (!fs.existsSync(file)) return [];
    return normalizeUidList(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return [];
  }
}

type PersonaSource = {
  personas?: { list?: () => unknown };
  listPersonas?: () => unknown;
};

function normalizePersonas(raw: unknown): Array<{ id: string; name: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ id: string; name: string }> = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    if (!id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: typeof record.name === 'string' && record.name.trim() ? record.name.trim() : id });
    if (out.length >= MAX_CATALOG_ITEMS) break;
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

function collectPersonas(ctx: Context): Array<{ id: string; name: string }> {
  const cognitive = ctx.get('cognitive') as PersonaSource | undefined;
  if (!cognitive) return [];
  try {
    const raw = typeof cognitive.personas?.list === 'function'
      ? cognitive.personas.list()
      : typeof cognitive.listPersonas === 'function'
        ? cognitive.listPersonas()
        : [];
    return normalizePersonas(raw);
  } catch {
    return [];
  }
}

/** 只解释已解析的规则，不重新计算生效值；同值覆盖也以原规则是否设置为准。 */
function ruleSources(gov: GovernanceService, rule: GovernanceRule | undefined, sessionId: string, chatType: 'private' | 'group') {
  const mixed = rule?.sessionId === sessionId && rule.inheritPolicy;
  const policy = mixed ? gov.getRule(`${chatType}:*`, chatType) : rule;
  const direct = mixed ? gov.listRules().find(item => item.sessionId === sessionId) : rule;
  const metadata = (key: 'modelOverride' | 'personaId' | 'variables') => {
    if (direct?.[key] != null) return direct.sessionId;
    return policy?.[key] != null ? policy.sessionId : null;
  };
  return {
    mode: policy?.sessionId ?? null,
    wakeMode: policy?.sessionId ?? null,
    rateLimitPerMin: policy?.rateLimitPerMin != null ? policy.sessionId : null,
    disabledPlugins: policy?.disabledPlugins != null ? policy.sessionId : null,
    modelOverride: metadata('modelOverride'),
    personaId: metadata('personaId'),
    variables: metadata('variables'),
  };
}

function setup(ctx: Context, _config: Record<string, unknown> = {}): void {
  const gov = ctx.governance;

  // v2 显式回合规则：只提交受控字段，由 pipeline 按「首个写入者锁定」合并，
  // 不存在 v1 decide 的 priority 抢占；安全语义由 governance 守卫 + SafetyGate 兜底。
  ctx.pipeline.registerTurnRule({
    id: name,
    resolve(req) {
      const rule = gov.getRule(req.event.sessionId, req.event.chatType);
      if (!rule) return undefined;
      const routing: TurnRouting = {};
      if (rule.modelOverride?.uid) routing.model = rule.modelOverride;
      if (rule.personaId) routing.personaId = rule.personaId;
      if (rule.disabledPlugins?.length) {
        const blocked = new Set(rule.disabledPlugins);
        routing.allowedTools = ctx.pipeline.listTools()
          .filter((t) => !blocked.has(t.plugin))
          .map((t) => t.name);
      }
      return routing;
    },
  });

  ctx.pipeline.registerTool({
    name: 'session_sid', slashCommand: 'sid', scope: 'all', adminOnly: false,
    description: '查看当前会话 sessionId、类型及命中的映射规则（0-Token）',
    parameters: { type: 'object', properties: {} },
    async execute(_args, { event }: { event?: UnifiedMessageEvent }) {
      if (!event) return '当前无会话上下文';
      const rule = gov.getRule(event.sessionId, event.chatType);
      const label = rule
        ? `${rule.name ? `${rule.name} (${rule.sessionId})` : rule.sessionId} [${rule.mode}/${rule.wakeMode}]`
        : '无（继承全局默认）';
      return `sessionId: ${event.sessionId}\nchatType: ${event.chatType}\n命中规则: ${label}`;
    },
  });

  ctx.webui.registerRoute(name, 'GET', '/rules', () => {
    const personas = collectPersonas(ctx);
    return {
      rules: gov.listRules(),
      defaultRateLimitPerMin: gov.defaultRateLimitPerMin,
      plugins: [...new Set(ctx.pipeline.listTools().map((t) => t.plugin))].sort(),
      models: collectModelUids(ctx),
      personas: personas.map((item) => item.id),
      personaLabels: Object.fromEntries(personas.map((item) => [item.id, item.name])),
    };
  });

  ctx.webui.registerRoute(name, 'POST', '/rules', (req) => {
    const b = req.body ?? {};
    const rule = gov.upsertRule(b as Record<string, unknown>);
    return { ok: true, rule, rules: gov.listRules() };
  });

  ctx.webui.registerRoute(name, 'POST', '/simulate', (req, res) => {
    const body = req.body ?? {};
    const sessionId = String(body.sessionId ?? '').trim();
    if (!sessionId) {
      if (res?.writeHead) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end?.(JSON.stringify({ ok: false, error: 'sessionId 不能为空' }));
        return;
      }
      return { ok: false, status: 400, error: 'sessionId 不能为空' };
    }
    if (sessionId.length > 200) {
      if (res?.writeHead) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end?.(JSON.stringify({ ok: false, error: 'sessionId 过长（上限 200 字符）' }));
        return;
      }
      return { ok: false, status: 400, error: 'sessionId 过长（上限 200 字符）' };
    }
    const requestedChatType = body.chatType === 'private' ? 'private' : body.chatType === 'group' ? 'group' : '';
    const chatType: 'private' | 'group' = requestedChatType
      || (sessionId.startsWith('private:') ? 'private' : 'group');
    const rule = gov.getRule(sessionId, chatType);
    const tools = ctx.pipeline.listTools();
    const disabledPlugins = rule?.disabledPlugins ?? [];
    const blockedTools = disabledPlugins.length
      ? tools.filter((tool) => disabledPlugins.includes(tool.plugin)).map((tool) => tool.name)
      : [];
    const blocked = new Set(blockedTools);
    return {
      ok: true,
      sessionId,
      chatType,
      rule: rule ?? null,
      matchedRule: rule?.sessionId ?? null,
      sources: ruleSources(gov, rule, sessionId, chatType),
      effective: {
        mode: rule?.mode ?? 'allow',
        wakeMode: rule?.wakeMode ?? 'inherit',
        rateLimitPerMin: rule?.rateLimitPerMin ?? gov.defaultRateLimitPerMin,
        model: rule?.modelOverride ?? null,
        modelUid: rule?.modelOverride?.uid ?? null,
        personaId: rule?.personaId ?? null,
        variableCount: Object.keys(rule?.variables ?? {}).length,
        disabledPlugins,
        blockedTools,
        allowedTools: tools.filter((tool) => !blocked.has(tool.name)).map((tool) => tool.name),
      },
    };
  });

  ctx.webui.registerRoute(name, 'DELETE', '/rules/:id', (req) => {
    const key = safeDecode(String(req.params?.id ?? ''));
    const deleted = gov.deleteRule(key);
    return { ok: true, deleted, rules: gov.listRules() };
  });

  ctx.webui.registerRoute(name, 'GET', '/active', () => ({
    sessions: gov.listActive().map((s) => {
      const rule = gov.getRule(s.sessionId, s.chatType);
      return { ...s, matchedRule: rule?.sessionId ?? null, inheritPolicy: rule?.inheritPolicy === true };
    }),
  }));
}
